/**
 * Generic incremental previewer for streaming tool calls consumed into message text
 * (e.g., presets using SPreset OutputPreprocessing with `consumeToolCalls: true`).
 *
 * Design principles:
 * - Zero hardcoded preset/tool/field names: delegates formatting to the active preset's
 *   own `toolCallFormatter` (or SPreset's generic default unwrapping when disabled).
 * - External/passthrough tool safety: if the preset's formatter throws for a tool call,
 *   that call is silently skipped so native SillyTavern ToolManager execution is unaffected.
 * - Anti-flicker tag handling: completed JSON fields are formatted in full (so collapsible
 *   or HTML/iframe blocks stabilize once closed), while the single currently-streaming
 *   string field strips any synthetic closing tag appended by the formatter until that
 *   field's JSON string closes.
 */

const FIELD_PROBE_SENTINEL = '__ST_STREAM_FIELD_PROBE_9f3c7a__';
const DEFAULT_TEXT_ARGUMENT_KEYS = new Set([
    'content',
    'text',
    'output',
    'answer',
    'message',
    'response',
]);

/**
 * Checks whether a value is a plain non-array object.
 * @param {any} value Value to test
 * @returns {boolean} True if plain object
 */
function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Checks whether a character is JSON whitespace.
 * @param {string} ch Single character
 * @returns {boolean} True if JSON whitespace
 */
function isJsonWhitespace(ch) {
    return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
}

/**
 * Advances past JSON whitespace starting at `pos`.
 * @param {string} str Input string
 * @param {number} pos Starting index
 * @returns {number} First non-whitespace index
 */
function skipWhitespace(str, pos) {
    let i = pos;
    while (i < str.length && isJsonWhitespace(str[i])) {
        i++;
    }
    return i;
}

/**
 * Scans a JSON string literal starting at the opening double-quote `startPos`.
 * Supports incomplete (streaming) strings cleanly: trailing incomplete escapes
 * (such as `\` or `\u12`) and unpaired trailing UTF-16 high surrogates are omitted
 * until the remaining bytes arrive.
 * @param {string} str Input JSON string
 * @param {number} startPos Index of opening `"`
 * @returns {{ value: string, nextPos: number, closed: boolean }} Scan result
 */
function scanJsonString(str, startPos) {
    let i = startPos + 1;
    const len = str.length;
    let out = '';

    while (i < len) {
        const ch = str[i];
        if (ch === '"') {
            return { value: out, nextPos: i + 1, closed: true };
        }
        if (ch === '\\') {
            if (i + 1 >= len) {
                break;
            }
            const esc = str[i + 1];
            switch (esc) {
                case '"':
                    out += '"';
                    i += 2;
                    break;
                case '\\':
                    out += '\\';
                    i += 2;
                    break;
                case '/':
                    out += '/';
                    i += 2;
                    break;
                case 'b':
                    out += '\b';
                    i += 2;
                    break;
                case 'f':
                    out += '\f';
                    i += 2;
                    break;
                case 'n':
                    out += '\n';
                    i += 2;
                    break;
                case 'r':
                    out += '\r';
                    i += 2;
                    break;
                case 't':
                    out += '\t';
                    i += 2;
                    break;
                case 'u': {
                    if (i + 5 >= len) {
                        i = len;
                        break;
                    }
                    const hex = str.slice(i + 2, i + 6);
                    if (/^[0-9a-fA-F]{4}$/.test(hex)) {
                        out += String.fromCharCode(parseInt(hex, 16));
                        i += 6;
                    } else {
                        out += 'u';
                        i += 2;
                    }
                    break;
                }
                default:
                    out += esc;
                    i += 2;
                    break;
            }
            continue;
        }
        out += ch;
        i++;
    }

    // Avoid exposing a dangling high surrogate while waiting for its low surrogate pair
    if (out.length > 0) {
        const lastCode = out.charCodeAt(out.length - 1);
        if (lastCode >= 0xD800 && lastCode <= 0xDBFF) {
            out = out.slice(0, -1);
        }
    }

    return { value: out, nextPos: len, closed: false };
}

/**
 * Scans a balanced composite JSON value (`{...}` or `[...]`) starting at `startPos`.
 * @param {string} str Input JSON string
 * @param {number} startPos Index of opening `{` or `[`
 * @returns {{ endPos: number, closed: boolean }} Scan result
 */
function scanBalancedComposite(str, startPos) {
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = startPos; i < str.length; i++) {
        const ch = str[i];
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
            continue;
        }
        if (ch === '{' || ch === '[') {
            depth++;
        } else if (ch === '}' || ch === ']') {
            depth--;
            if (depth === 0) {
                return { endPos: i + 1, closed: true };
            }
        }
    }

    return { endPos: str.length, closed: false };
}

/**
 * Incrementally parses a partial or complete top-level JSON object string into:
 * - `completed`: map of all top-level keys whose JSON values are fully closed
 * - `active`: the single currently-streaming unclosed top-level string field (if any)
 * - `order`: arrival order of discovered top-level keys
 * - `isComplete`: whether the full JSON object is closed
 * @param {string} raw Partial or complete JSON text
 * @returns {{ completed: Record<string, any>, active: { key: string, value: string } | null, order: string[], isComplete: boolean }}
 */
export function parseStreamingJsonObject(raw) {
    const text = typeof raw === 'string' ? raw : '';
    const trimmed = text.trim();
    if (!trimmed) {
        return { completed: {}, active: null, order: [], isComplete: false };
    }

    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
            const parsed = JSON.parse(trimmed);
            if (isPlainObject(parsed)) {
                return {
                    completed: parsed,
                    active: null,
                    order: Object.keys(parsed),
                    isComplete: true,
                };
            }
        } catch {
            // Fall through to incremental scanner
        }
    }

    const completed = {};
    const order = [];
    let active = null;
    let isComplete = false;

    let pos = skipWhitespace(text, 0);
    if (pos >= text.length || text[pos] !== '{') {
        return { completed, active, order, isComplete };
    }
    pos++;

    while (pos < text.length) {
        pos = skipWhitespace(text, pos);
        if (pos >= text.length) {
            break;
        }
        if (text[pos] === '}') {
            isComplete = true;
            break;
        }
        if (text[pos] !== '"') {
            break;
        }

        const keyRes = scanJsonString(text, pos);
        if (!keyRes.closed) {
            break;
        }
        const key = keyRes.value;
        pos = skipWhitespace(text, keyRes.nextPos);
        if (pos >= text.length || text[pos] !== ':') {
            break;
        }
        pos = skipWhitespace(text, pos + 1);
        if (pos >= text.length) {
            break;
        }

        const valStart = text[pos];
        if (valStart === '"') {
            const valRes = scanJsonString(text, pos);
            order.push(key);
            if (valRes.closed) {
                completed[key] = valRes.value;
                pos = valRes.nextPos;
            } else {
                active = { key, value: valRes.value };
                break;
            }
        } else if (valStart === '{' || valStart === '[') {
            const compRes = scanBalancedComposite(text, pos);
            if (!compRes.closed) {
                break;
            }
            try {
                completed[key] = JSON.parse(text.slice(pos, compRes.endPos));
                order.push(key);
            } catch {
                break;
            }
            pos = compRes.endPos;
        } else {
            let end = pos;
            while (end < text.length && !isJsonWhitespace(text[end]) && text[end] !== ',' && text[end] !== '}') {
                end++;
            }
            const after = skipWhitespace(text, end);
            if (after >= text.length || (text[after] !== ',' && text[after] !== '}')) {
                break;
            }
            try {
                completed[key] = JSON.parse(text.slice(pos, end));
                order.push(key);
            } catch {
                break;
            }
            pos = after;
        }

        pos = skipWhitespace(text, pos);
        if (pos >= text.length) {
            break;
        }
        if (text[pos] === ',') {
            pos++;
            continue;
        }
        if (text[pos] === '}') {
            isComplete = true;
            break;
        }
        break;
    }

    return { completed, active, order, isComplete };
}

/**
 * Extracts normalized streaming tool call entries from SillyTavern's `toolCalls` array
 * across Gemini, OpenAI-compatible, and Claude streaming formats.
 * @param {any} streamingToolCalls Cumulative `toolCalls` structure from `openai.js`
 * @returns {Array<{ id: string, name: string, signature: string, rawPartialArgs: string, completeArgs: any }>}
 */
export function extractStreamingToolCallEntries(streamingToolCalls) {
    if (!Array.isArray(streamingToolCalls) || streamingToolCalls.length === 0) {
        return [];
    }

    const firstList = Array.isArray(streamingToolCalls[0]) ? streamingToolCalls[0] : streamingToolCalls;
    const entries = [];

    for (const call of firstList) {
        if (!call || typeof call !== 'object') {
            continue;
        }

        // Gemini streaming (`__partialArgs`) or complete (`args`)
        if (Object.hasOwn(call, '__partialArgs') || (Object.hasOwn(call, 'args') && (call.name || call.id))) {
            entries.push({
                id: String(call.id ?? ''),
                name: String(call.name ?? ''),
                signature: String(call.thoughtSignature ?? call.signature ?? ''),
                rawPartialArgs: typeof call.__partialArgs === 'string' ? call.__partialArgs : '',
                completeArgs: call.args !== undefined ? call.args : undefined,
            });
            continue;
        }

        // OpenAI / DeepSeek / OpenRouter streaming (`function.arguments`)
        if (call.function && typeof call.function === 'object' && Object.hasOwn(call.function, 'arguments')) {
            const rawArgs = call.function.arguments;
            entries.push({
                id: String(call.id ?? ''),
                name: String(call.function.name ?? call.name ?? ''),
                signature: String(call.signature ?? call.thoughtSignature ?? ''),
                rawPartialArgs: typeof rawArgs === 'string' ? rawArgs : '',
                completeArgs: isPlainObject(rawArgs) ? rawArgs : undefined,
            });
            continue;
        }

        // Claude streaming (`__input_json_delta`) or complete (`input`)
        if (Object.hasOwn(call, '__input_json_delta') || (call.type === 'tool_use' && Object.hasOwn(call, 'input'))) {
            const hasDelta = typeof call.__input_json_delta === 'string' && call.__input_json_delta.length > 0;
            entries.push({
                id: String(call.id ?? ''),
                name: String(call.name ?? ''),
                signature: String(call.signature ?? ''),
                rawPartialArgs: hasDelta ? call.__input_json_delta : '',
                completeArgs: !hasDelta && isPlainObject(call.input) ? call.input : undefined,
            });
        }
    }

    return entries;
}

/**
 * Resolves the active SPreset `OutputPreprocessing` settings object from SillyTavern's `oai_settings`.
 * Checks both `oai_settings.extensions.SPreset.OutputPreprocessing` and the fallback `SPresetSettings` prompt entry.
 * @param {object} oaiSettings Chat completion settings (`oai_settings`)
 * @returns {object | null} Normalized OutputPreprocessing config or null
 */
export function resolveOutputPreprocessingSettings(oaiSettings) {
    if (!oaiSettings || typeof oaiSettings !== 'object') {
        return null;
    }

    const direct = oaiSettings?.extensions?.SPreset?.OutputPreprocessing;
    if (isPlainObject(direct)) {
        return direct;
    }

    if (Array.isArray(oaiSettings.prompts)) {
        const promptEntry = oaiSettings.prompts.find(p => p?.identifier === 'SPresetSettings' && typeof p.content === 'string');
        if (promptEntry) {
            try {
                const parsed = JSON.parse(promptEntry.content);
                if (isPlainObject(parsed?.OutputPreprocessing)) {
                    return parsed.OutputPreprocessing;
                }
            } catch {
                // Ignore malformed prompt JSON
            }
        }
    }

    return null;
}

/**
 * Compiles a preset JS function expression using the same contract as SPreset.
 * @param {string} script Function expression source code
 * @returns {Function | null} Compiled function or null on failure
 */
function compileExpression(script) {
    const source = String(script || '').trim().replace(/;+\s*$/, '');
    if (!source) {
        return null;
    }
    try {
        const fn = Function('console', `"use strict"; return (\n${source}\n);`)(console);
        return typeof fn === 'function' ? fn : null;
    } catch {
        return null;
    }
}

/**
 * Normalizes a toolCallFormatter return value to string (matches SPreset contract).
 * @param {any} result Formatter output
 * @returns {string} Normalized string
 */
function normalizeFormatterResult(result) {
    if (typeof result === 'string') {
        return result;
    }
    if (isPlainObject(result)) {
        const output = Object.hasOwn(result, 'output')
            ? result.output
            : Object.hasOwn(result, 'text')
                ? result.text
                : result.content;
        if (output !== undefined) {
            return output == null ? '' : String(output);
        }
    }
    throw new TypeError('Unsupported toolCallFormatter return value');
}

/**
 * Generic fallback argument stringifier when a preset enables `consumeToolCalls`
 * without a custom `toolCallFormatter` script.
 * @param {any} args Parsed arguments object or primitive
 * @returns {string} Display text
 */
function formatDefaultArguments(args) {
    if (typeof args === 'string') {
        return args;
    }
    if (isPlainObject(args)) {
        const keys = Object.keys(args);
        if (keys.length === 1) {
            const onlyKey = keys[0];
            const onlyValue = args[onlyKey];
            if (DEFAULT_TEXT_ARGUMENT_KEYS.has(onlyKey) || typeof onlyValue === 'string') {
                return typeof onlyValue === 'string' ? onlyValue : JSON.stringify(onlyValue);
            }
        }
        const stringParts = keys
            .map(k => args[k])
            .filter(v => typeof v === 'string' && v.trim().length > 0);
        if (stringParts.length > 0) {
            return stringParts.join('\n');
        }
    }
    try {
        return JSON.stringify(args) ?? '';
    } catch {
        return '';
    }
}

/**
 * Creates a stateful per-generation tool-call stream previewer.
 * Returns `null` if `OutputPreprocessing` or `consumeToolCalls` is disabled.
 * @param {object} outputPreprocessingSettings SPreset `OutputPreprocessing` settings
 * @param {object} [options] Optional context
 * @param {object} [options.provider] Current provider metadata ({ source, model })
 * @returns {{ format: (streamingToolCalls: any) => Promise<string> } | null} Previewer instance
 */
export function createToolCallStreamPreviewer(outputPreprocessingSettings, { provider = {} } = {}) {
    if (!isPlainObject(outputPreprocessingSettings) || !outputPreprocessingSettings.enabled || !outputPreprocessingSettings.consumeToolCalls) {
        return null;
    }

    const formatterConfig = isPlainObject(outputPreprocessingSettings.toolCallFormatter)
        ? outputPreprocessingSettings.toolCallFormatter
        : { enabled: false, script: '' };

    const useCustomFormatter = Boolean(formatterConfig.enabled && formatterConfig.script);
    const compiledFormatter = useCustomFormatter ? compileExpression(formatterConfig.script) : null;
    if (useCustomFormatter && !compiledFormatter) {
        return null;
    }

    const compiledPreprocessor = compileExpression(outputPreprocessingSettings.script);
    const fieldProbeCache = new Map();
    const rejectedCallNames = new Set();

    let lastFingerprint = '';
    let lastPreview = '';

    /**
     * Probes how the preset's formatter wraps a given `(callName, fieldKey)` pair once per generation.
     * Detects rejected external tools, ignored metadata fields, and synthetic closing tags without
     * hardcoding any preset-specific field names.
     * @param {{ id: string, name: string, signature: string }} call Tool call metadata
     * @param {string} fieldKey Top-level JSON field name
     * @returns {Promise<{ accepted: boolean, ignored: boolean, openPrefix: string, closeSuffix: string, hasClosingTag: boolean }>}
     */
    async function probeField(call, fieldKey) {
        const cacheKey = `${call.name}\0${fieldKey}`;
        if (fieldProbeCache.has(cacheKey)) {
            return fieldProbeCache.get(cacheKey);
        }

        let meta;
        try {
            const rawResult = await compiledFormatter({
                calls: [{
                    id: call.id,
                    name: call.name,
                    arguments: { [fieldKey]: FIELD_PROBE_SENTINEL },
                    signature: call.signature,
                }],
                defaultText: FIELD_PROBE_SENTINEL,
                provider,
                stream: true,
                final: false,
                channel: 'main',
            });
            const output = normalizeFormatterResult(rawResult);
            const sentinelIdx = output.indexOf(FIELD_PROBE_SENTINEL);
            if (sentinelIdx === -1) {
                meta = {
                    accepted: true,
                    ignored: true,
                    openPrefix: '',
                    closeSuffix: '',
                    hasClosingTag: false,
                };
            } else {
                const openPrefix = output.slice(0, sentinelIdx);
                const closeSuffix = output.slice(sentinelIdx + FIELD_PROBE_SENTINEL.length);
                meta = {
                    accepted: true,
                    ignored: false,
                    openPrefix,
                    closeSuffix,
                    hasClosingTag: /<\/[a-zA-Z0-9_-]+\s*>/.test(closeSuffix),
                };
            }
        } catch {
            meta = {
                accepted: false,
                ignored: false,
                openPrefix: '',
                closeSuffix: '',
                hasClosingTag: false,
            };
        }

        fieldProbeCache.set(cacheKey, meta);
        return meta;
    }

    /**
     * Formats one tool call entry from its completed and currently-streaming fields.
     * @param {{ id: string, name: string, signature: string, rawPartialArgs: string, completeArgs: any }} call Normalized entry
     * @returns {Promise<string>} Formatted preview string (or '' if rejected/empty)
     */
    async function formatSingleCall(call) {
        if (call.name && rejectedCallNames.has(call.name)) {
            return '';
        }

        let completed;
        let active = null;

        if (isPlainObject(call.completeArgs)) {
            completed = call.completeArgs;
        } else if (call.rawPartialArgs) {
            const parsed = parseStreamingJsonObject(call.rawPartialArgs);
            completed = parsed.completed;
            active = parsed.active;
        } else {
            return '';
        }

        const completedKeys = Object.keys(completed);
        if (completedKeys.length === 0 && !active) {
            return '';
        }

        const sections = [];

        // 1. Format all fully closed fields verbatim via the preset's own formatter
        if (completedKeys.length > 0) {
            if (compiledFormatter) {
                try {
                    const rawCompleted = await compiledFormatter({
                        calls: [{
                            id: call.id,
                            name: call.name,
                            arguments: completed,
                            signature: call.signature,
                        }],
                        defaultText: formatDefaultArguments(completed),
                        provider,
                        stream: true,
                        final: false,
                        channel: 'main',
                    });
                    const completedText = normalizeFormatterResult(rawCompleted);
                    if (completedText) {
                        sections.push(completedText);
                    }
                } catch {
                    if (call.name) {
                        rejectedCallNames.add(call.name);
                    }
                    return '';
                }
            } else {
                const completedText = formatDefaultArguments(completed);
                if (completedText) {
                    sections.push(completedText);
                }
            }
        }

        // 2. Format the single in-progress (unclosed) string field without premature closing tags
        if (active && active.value.trim().length > 0) {
            if (compiledFormatter) {
                const meta = await probeField(call, active.key);
                if (!meta.accepted) {
                    if (call.name) {
                        rejectedCallNames.add(call.name);
                    }
                    return '';
                }
                if (!meta.ignored) {
                    try {
                        const rawActive = await compiledFormatter({
                            calls: [{
                                id: call.id,
                                name: call.name,
                                arguments: { [active.key]: active.value },
                                signature: call.signature,
                            }],
                            defaultText: active.value,
                            provider,
                            stream: true,
                            final: false,
                            channel: 'main',
                        });
                        let activeText = normalizeFormatterResult(rawActive);
                        if (
                            meta.hasClosingTag
                            && meta.closeSuffix
                            && activeText.endsWith(meta.closeSuffix)
                            && !active.value.trimEnd().endsWith(meta.closeSuffix.trim())
                        ) {
                            activeText = activeText.slice(0, -meta.closeSuffix.length);
                            // If the formatter added a synthetic outer opening tag around an active
                            // value that already begins with that same opening tag, drop the duplicate
                            // outer wrapper while the tag is still unclosed.
                            const openTagMatch = meta.openPrefix.trim().match(/^<([a-zA-Z0-9_-]+)\b[^>]*>$/);
                            if (
                                openTagMatch
                                && activeText.startsWith(meta.openPrefix)
                                && new RegExp(`^<${openTagMatch[1]}[\\s>]`, 'i').test(active.value.trimStart())
                            ) {
                                activeText = activeText.slice(meta.openPrefix.length);
                            }
                        }
                        if (activeText) {
                            sections.push(activeText);
                        }
                    } catch {
                        // Fall back to keeping already-completed sections
                    }
                }
            } else {
                sections.push(active.value);
            }
        }

        return sections.filter(Boolean).join('\n');
    }

    /**
     * Produces the live streaming preview text for the current cumulative `streamingToolCalls`.
     * @param {any} streamingToolCalls Cumulative `toolCalls` structure
     * @returns {Promise<string>} Formatted streaming text (empty string if not applicable)
     */
    async function format(streamingToolCalls) {
        const entries = extractStreamingToolCallEntries(streamingToolCalls);
        if (entries.length === 0) {
            return '';
        }

        const fingerprint = entries
            .map(e => `${e.id}\0${e.name}\0${e.rawPartialArgs.length}\0${e.completeArgs !== undefined ? 1 : 0}`)
            .join('\x1e');

        if (fingerprint === lastFingerprint) {
            return lastPreview;
        }

        const formattedCalls = [];
        for (const entry of entries) {
            const text = await formatSingleCall(entry);
            if (text) {
                formattedCalls.push(text);
            }
        }

        let combined = formattedCalls.join('\n\n');

        if (combined && compiledPreprocessor) {
            try {
                const preResult = await compiledPreprocessor({
                    buffer: combined,
                    chunk: combined,
                    final: false,
                    state: {},
                    provider,
                    stream: true,
                    channel: 'main',
                });
                if (typeof preResult === 'string') {
                    combined = preResult;
                } else if (isPlainObject(preResult) && typeof preResult.output === 'string') {
                    combined = preResult.output;
                }
            } catch {
                // Keep unpreprocessed preview text on script error
            }
        }

        lastFingerprint = fingerprint;
        lastPreview = combined;
        return combined;
    }

    return { format };
}
