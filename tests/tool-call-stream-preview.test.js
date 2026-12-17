import {
    parseStreamingJsonObject,
    extractStreamingToolCallEntries,
    resolveOutputPreprocessingSettings,
    createToolCallStreamPreviewer,
} from '../public/scripts/tool-call-stream-preview.js';

describe('parseStreamingJsonObject', () => {
    test('extracts active unclosed string field and cleanly handles JSON escapes', () => {
        const res = parseStreamingJsonObject('{"story":"Line 1\\n\\"Quoted\\" \\u4f60\\u597d');
        expect(res.completed).toEqual({});
        expect(res.active).toEqual({ key: 'story', value: 'Line 1\n"Quoted" 你好' });
        expect(res.order).toEqual(['story']);
        expect(res.isComplete).toBe(false);
    });

    test('omits incomplete trailing escape sequences and dangling high surrogates', () => {
        const trailingSlash = parseStreamingJsonObject('{"body":"hello\\');
        expect(trailingSlash.active).toEqual({ key: 'body', value: 'hello' });

        const partialUnicode = parseStreamingJsonObject('{"body":"hello\\u4f');
        expect(partialUnicode.active).toEqual({ key: 'body', value: 'hello' });

        const danglingSurrogate = parseStreamingJsonObject('{"body":"cat \\uD83D');
        expect(danglingSurrogate.active).toEqual({ key: 'body', value: 'cat ' });

        const fullSurrogate = parseStreamingJsonObject('{"body":"cat \\uD83D\\uDE3A');
        expect(fullSurrogate.active).toEqual({ key: 'body', value: 'cat 😺' });
    });

    test('separates closed fields from currently streaming field in arbitrary order', () => {
        const res = parseStreamingJsonObject(
            '{"meta":{"v":1},"count":3,"section_a":"Done!","section_b":"In progress',
        );
        expect(res.completed).toEqual({
            meta: { v: 1 },
            count: 3,
            section_a: 'Done!',
        });
        expect(res.active).toEqual({ key: 'section_b', value: 'In progress' });
        expect(res.order).toEqual(['meta', 'count', 'section_a', 'section_b']);
        expect(res.isComplete).toBe(false);
    });

    test('does not prematurely commit incomplete primitives or nested objects', () => {
        const halfNumber = parseStreamingJsonObject('{"n":12');
        expect(halfNumber.completed).toEqual({});
        expect(halfNumber.active).toBeNull();

        const halfArray = parseStreamingJsonObject('{"items":[{"op":"add"');
        expect(halfArray.completed).toEqual({});
        expect(halfArray.active).toBeNull();
    });

    test('parses complete JSON objects via fast path', () => {
        const res = parseStreamingJsonObject('{"a":"hello","b":"world"}');
        expect(res.completed).toEqual({ a: 'hello', b: 'world' });
        expect(res.active).toBeNull();
        expect(res.isComplete).toBe(true);
    });
});

describe('extractStreamingToolCallEntries', () => {
    test('normalizes Gemini, OpenAI, and Claude streaming tool calls', () => {
        expect(extractStreamingToolCallEntries([[
            { id: 'g1', name: 'reply', thoughtSignature: 'sig1', __partialArgs: '{"a":"x' },
        ]])).toEqual([
            { id: 'g1', name: 'reply', signature: 'sig1', rawPartialArgs: '{"a":"x', completeArgs: undefined },
        ]);

        expect(extractStreamingToolCallEntries([[
            { id: 'o1', function: { name: 'reply', arguments: '{"b":"y' } },
        ]])).toEqual([
            { id: 'o1', name: 'reply', signature: '', rawPartialArgs: '{"b":"y', completeArgs: undefined },
        ]);

        expect(extractStreamingToolCallEntries([[
            { id: 'c1', type: 'tool_use', name: 'reply', __input_json_delta: '{"c":"z' },
        ]])).toEqual([
            { id: 'c1', name: 'reply', signature: '', rawPartialArgs: '{"c":"z', completeArgs: undefined },
        ]);
    });
});

describe('resolveOutputPreprocessingSettings', () => {
    test('reads direct SPreset extension settings and falls back to SPresetSettings prompt', () => {
        const direct = resolveOutputPreprocessingSettings({
            extensions: { SPreset: { OutputPreprocessing: { enabled: true, consumeToolCalls: true } } },
        });
        expect(direct).toEqual({ enabled: true, consumeToolCalls: true });

        const fromPrompt = resolveOutputPreprocessingSettings({
            prompts: [
                {
                    identifier: 'SPresetSettings',
                    content: JSON.stringify({ OutputPreprocessing: { enabled: true, consumeToolCalls: false } }),
                },
            ],
        });
        expect(fromPrompt).toEqual({ enabled: true, consumeToolCalls: false });
    });
});

describe('createToolCallStreamPreviewer', () => {
    const customFormatterScript = `({ calls }) => {
        const names = calls.map(c => c.name);
        if (names.every(n => n !== 'custom_reply')) {
            throw new Error('External tool passthrough');
        }
        return calls.map(c => {
            const args = c.arguments || {};
            const out = [];
            if (args.notes) out.push('<notes>\\n' + args.notes + '\\n</notes><!--end-->');
            if (args.prose) {
                const v = String(args.prose);
                out.push(/<scene>[\\s\\S]*<\\/scene>/.test(v) ? v : '<scene>\\n' + v + '\\n</scene>');
            }
            return out.join('\\n');
        }).join('\\n\\n');
    }`;

    test('returns null when disabled or consumeToolCalls is false', () => {
        expect(createToolCallStreamPreviewer({ enabled: false, consumeToolCalls: true })).toBeNull();
        expect(createToolCallStreamPreviewer({ enabled: true, consumeToolCalls: false })).toBeNull();
    });

    test('strips synthetic closing tag while streaming and closes once field finishes', async () => {
        const previewer = createToolCallStreamPreviewer({
            enabled: true,
            consumeToolCalls: true,
            script: '({ buffer }) => ({ output: buffer, hold: "" })',
            toolCallFormatter: { enabled: true, script: customFormatterScript },
        });

        // 1. While notes is still unclosed, synthetic closing tag must be stripped (prevents iframe flicker)
        const step1 = await previewer.format([[
            { id: 'c1', name: 'custom_reply', __partialArgs: '{"notes":"Thinking step 1' },
        ]]);
        expect(step1).toBe('<notes>\nThinking step 1');
        expect(step1).not.toContain('</notes>');

        // 2. Once notes closes and prose starts streaming, notes gets its full closing tag while prose stays open
        const step2 = await previewer.format([[
            { id: 'c1', name: 'custom_reply', __partialArgs: '{"notes":"Thinking step 1","prose":"Rain fell softly' },
        ]]);
        expect(step2).toBe('<notes>\nThinking step 1\n</notes><!--end-->\n<scene>\nRain fell softly');
        expect(step2).not.toContain('</scene>');

        // 3. When prose already starts with the formatter's own wrapper tag (still unclosed), avoid duplicating the opening tag
        const step2b = await previewer.format([[
            { id: 'c1', name: 'custom_reply', __partialArgs: '{"notes":"Thinking step 1","prose":"<scene>Rain fell softly' },
        ]]);
        expect(step2b).toBe('<notes>\nThinking step 1\n</notes><!--end-->\n<scene>Rain fell softly');

        // 4. When prose itself contains real closed tags plus trailing custom blocks, preserve them verbatim
        const step3 = await previewer.format([[
            { id: 'c1', name: 'custom_reply', __partialArgs: '{"notes":"Thinking step 1","prose":"<scene>Rain fell</scene>\\n<status>HP:100</status>' },
        ]]);
        expect(step3).toBe('<notes>\nThinking step 1\n</notes><!--end-->\n<scene>Rain fell</scene>\n<status>HP:100</status>');
    });

    test('suppresses ignored metadata fields and skips external passthrough tools automatically', async () => {
        const previewer = createToolCallStreamPreviewer({
            enabled: true,
            consumeToolCalls: true,
            script: '',
            toolCallFormatter: { enabled: true, script: customFormatterScript },
        });

        // Ignored field (formatter does not emit it) produces empty preview
        const ignoredOnly = await previewer.format([[
            { id: 'c1', name: 'custom_reply', __partialArgs: '{"ignored_flag":"secret' },
        ]]);
        expect(ignoredOnly).toBe('');

        // External tool causes formatter to throw -> previewer silently skips it
        const externalTool = await previewer.format([[
            { id: 'c2', name: 'mvu_VariableUpdate_1', __partialArgs: '{"json_patch":"test' },
        ]]);
        expect(externalTool).toBe('');
    });

    test('works generically when toolCallFormatter is disabled', async () => {
        const previewer = createToolCallStreamPreviewer({
            enabled: true,
            consumeToolCalls: true,
            script: '',
            toolCallFormatter: { enabled: false, script: '' },
        });

        const step1 = await previewer.format([[
            { id: 'c1', name: 'any_tool', __partialArgs: '{"answer":"Hello world' },
        ]]);
        expect(step1).toBe('Hello world');

        const step2 = await previewer.format([[
            { id: 'c1', name: 'any_tool', __partialArgs: '{"first":"Alpha","second":"Beta' },
        ]]);
        expect(step2).toBe('Alpha\nBeta');
    });
});
