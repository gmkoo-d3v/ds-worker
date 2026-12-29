function isPlainObject(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}
export class ProtocolError extends Error {
    usage = null;
    negotiated;
    code;
    incompleteReason;
    observedOutput;
    observedCompletion;
    constructor(message, opts) {
        super(message);
        this.name = "ProtocolError";
        if (opts?.code !== undefined)
            this.code = opts.code;
        if (opts?.incompleteReason !== undefined)
            this.incompleteReason = opts.incompleteReason;
        if (opts?.observedOutput !== undefined)
            this.observedOutput = opts.observedOutput;
        if (opts?.observedCompletion !== undefined)
            this.observedCompletion = opts.observedCompletion;
    }
}
export const MAX_LINE_BYTES = 4 * 1024 * 1024;
export const MAX_BODY_BYTES = 32 * 1024 * 1024;
export const MAX_EVENTS = 100_000;
export const MAX_ARGS_BYTES = 4 * 1024 * 1024;
function isTokenCount(v) {
    return typeof v === "number" && Number.isFinite(v) && v >= 0;
}
export function normalizeUsage(raw) {
    if (!isPlainObject(raw))
        return null;
    const out = {};
    if (isTokenCount(raw.prompt_tokens))
        out.prompt_tokens = raw.prompt_tokens;
    else if (isTokenCount(raw.input_tokens))
        out.prompt_tokens = raw.input_tokens;
    if (isTokenCount(raw.completion_tokens))
        out.completion_tokens = raw.completion_tokens;
    else if (isTokenCount(raw.output_tokens))
        out.completion_tokens = raw.output_tokens;
    if (isTokenCount(raw.total_tokens)) {
        const minComp = (out.prompt_tokens ?? 0) + (out.completion_tokens ?? 0);
        const incompleteZero = raw.total_tokens === 0
            && (out.prompt_tokens === undefined || out.completion_tokens === undefined)
            && (out.prompt_tokens !== undefined || out.completion_tokens !== undefined);
        if (!incompleteZero && raw.total_tokens >= minComp) {
            out.total_tokens = raw.total_tokens;
        }
    }
    const compDetails = isPlainObject(raw.completion_tokens_details) ? raw.completion_tokens_details : null;
    const outDetails = isPlainObject(raw.output_tokens_details) ? raw.output_tokens_details : null;
    const nestedReasoning = isTokenCount(compDetails?.reasoning_tokens)
        ? compDetails.reasoning_tokens
        : isTokenCount(outDetails?.reasoning_tokens)
            ? outDetails.reasoning_tokens
            : undefined;
    if (isTokenCount(raw.reasoning_tokens)) {
        out.reasoning_tokens = raw.reasoning_tokens;
        const hasAllTotals = out.total_tokens !== undefined
            && out.prompt_tokens !== undefined
            && out.completion_tokens !== undefined;
        const totalMatchesComponents = hasAllTotals
            && out.prompt_tokens + out.completion_tokens === out.total_tokens;
        const includedByTotal = totalMatchesComponents
            && raw.reasoning_tokens <= out.completion_tokens;
        const mirroredNested = nestedReasoning !== undefined
            && nestedReasoning === raw.reasoning_tokens
            && (out.completion_tokens === undefined || raw.reasoning_tokens <= out.completion_tokens)
            && (!hasAllTotals || totalMatchesComponents);
        if (raw.reasoning_tokens > 0 && !includedByTotal && !mirroredNested) {
            out.reasoning_tokens_separate = true;
        }
    }
    else if (nestedReasoning !== undefined) {
        out.reasoning_tokens = nestedReasoning;
    }
    return Object.keys(out).length > 0 ? out : null;
}
function usageCountersAdvanced(prev, next) {
    if (next === null)
        return false;
    const grew = (before, after) => after !== undefined && after > (before ?? 0);
    return grew(prev?.prompt_tokens, next.prompt_tokens)
        || grew(prev?.completion_tokens, next.completion_tokens)
        || grew(prev?.reasoning_tokens, next.reasoning_tokens)
        || grew(prev?.total_tokens, next.total_tokens);
}
function mergeCounter(a, b) {
    if (a === undefined)
        return b;
    if (b === undefined)
        return a;
    return Math.max(a, b);
}
export function mergeUsage(prev, next) {
    if (prev === null)
        return next;
    if (next === null)
        return prev;
    const out = {};
    const prompt = mergeCounter(prev.prompt_tokens, next.prompt_tokens);
    const completion = mergeCounter(prev.completion_tokens, next.completion_tokens);
    const reasoning = mergeCounter(prev.reasoning_tokens, next.reasoning_tokens);
    const total = mergeCounter(prev.total_tokens, next.total_tokens);
    if (prompt !== undefined)
        out.prompt_tokens = prompt;
    if (completion !== undefined)
        out.completion_tokens = completion;
    if (reasoning !== undefined)
        out.reasoning_tokens = reasoning;
    if (total !== undefined)
        out.total_tokens = total;
    const includedByMergedTotal = total !== undefined
        && prompt !== undefined
        && completion !== undefined
        && prompt + completion === total
        && (reasoning === undefined || reasoning <= completion);
    const nextHasAllTotals = next.prompt_tokens !== undefined
        && next.completion_tokens !== undefined
        && next.total_tokens !== undefined;
    const nextProvesInclusion = nextHasAllTotals
        && next.prompt_tokens + next.completion_tokens === next.total_tokens
        && next.total_tokens >= (prev.total_tokens ?? 0)
        && includedByMergedTotal;
    if (reasoning !== undefined && reasoning > 0) {
        const prevSep = prev.reasoning_tokens_separate === true;
        const nextSep = next.reasoning_tokens_separate === true;
        if (prevSep && nextSep) {
            out.reasoning_tokens_separate = true;
        }
        else if (prevSep) {
            const resolvedByNext = (next.reasoning_tokens !== undefined && !nextSep && includedByMergedTotal)
                || nextProvesInclusion
                || (prev.total_tokens === undefined && next.total_tokens !== undefined && next.total_tokens === total && includedByMergedTotal);
            if (!resolvedByNext) {
                out.reasoning_tokens_separate = true;
            }
        }
        else if (nextSep) {
            if (!includedByMergedTotal) {
                out.reasoning_tokens_separate = true;
            }
        }
    }
    return Object.keys(out).length > 0 ? out : null;
}
function singleChoice(choices) {
    if (!Array.isArray(choices) || choices.length !== 1 || !isPlainObject(choices[0])) {
        throw new ProtocolError("expected exactly one chat choice");
    }
    const choice = choices[0];
    if (choice.index !== undefined && choice.index !== 0)
        throw new ProtocolError("choice.index must be 0");
    return choice;
}
function validateAssembledToolCalls(toolCalls, finishReason) {
    const valid = toolCalls.length ? ["tool_calls", "function_call"] : ["stop", "end_turn"];
    if (!valid.includes(finishReason)) {
        throw new ProtocolError(`incompatible finish_reason='${finishReason}' for ${toolCalls.length} tool calls`);
    }
    const seenIds = new Set();
    for (const tc of toolCalls) {
        if (tc.id === "")
            throw new ProtocolError(`tool_call at index ${tc.index} has empty id`);
        if (seenIds.has(tc.id))
            throw new ProtocolError(`duplicate tool_call id '${tc.id}'`);
        seenIds.add(tc.id);
        if (tc.function.name === "")
            throw new ProtocolError(`tool_call '${tc.id}' has empty function name`);
        let parsedArgs;
        try {
            parsedArgs = JSON.parse(tc.function.arguments);
        }
        catch {
            throw new ProtocolError(`tool_call '${tc.id}' has invalid JSON arguments`);
        }
        if (!isPlainObject(parsedArgs)) {
            throw new ProtocolError(`tool_call '${tc.id}' arguments must be a JSON object`);
        }
    }
}
export async function parseChatSseStream(readable, opts = {}) {
    const redact = opts.redact ?? ((s) => s);
    const maxLineBytes = opts.maxLineBytes ?? MAX_LINE_BYTES;
    const maxBodyBytes = opts.maxBodyBytes ?? MAX_BODY_BYTES;
    const maxEvents = opts.maxEvents ?? MAX_EVENTS;
    const maxArgsBytes = opts.maxArgsBytes ?? MAX_ARGS_BYTES;
    const reader = readable.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let lineParts = [];
    let lineBytes = 0;
    let skipNextLf = false;
    let totalBytes = 0;
    let totalArgsBytes = 0;
    let eventCount = 0;
    let currentEvent = "";
    let dataLines = [];
    let sawDone = false;
    let finishReason = null;
    let usage = null;
    const contentParts = [];
    const toolCallIdToIndex = new Map();
    const reasoningParts = [];
    const rawLines = [];
    const toolCallsByIndex = new Map();
    const dispatchEvent = () => {
        const eventName = currentEvent;
        const lines = dataLines;
        currentEvent = "";
        dataLines = [];
        if (eventName === "error") {
            const payload = lines.join("\n");
            const trimmed = payload.trim();
            if (trimmed === "") {
                throw new ProtocolError("SSE error event received");
            }
            try {
                const parsed = JSON.parse(payload);
                if (isPlainObject(parsed)) {
                    const norm = normalizeUsage(parsed.usage);
                    if (norm !== null)
                        usage = mergeUsage(usage, norm);
                }
            }
            catch {
                // Non-JSON / plain-text error payloads carry no structured usage.
            }
            throw new ProtocolError(`SSE error event: ${redact(trimmed).slice(0, 500)}`);
        }
        if (lines.length === 0)
            return;
        const payload = lines.join("\n");
        const trimmed = payload.trim();
        if (trimmed === "")
            return;
        if (sawDone) {
            throw new ProtocolError("unexpected SSE data after [DONE]");
        }
        eventCount += 1;
        if (eventCount > maxEvents) {
            throw new ProtocolError(`SSE stream exceeded max events (${maxEvents})`);
        }
        if (trimmed === "[DONE]") {
            sawDone = true;
            opts.onProgress?.();
            return;
        }
        let obj;
        try {
            obj = JSON.parse(payload);
        }
        catch {
            throw new ProtocolError("malformed JSON in SSE data frame");
        }
        if (!isPlainObject(obj)) {
            throw new ProtocolError("SSE data payload must be a JSON object");
        }
        // In-band errors can carry the final usage.
        const prevUsage = usage;
        const norm = normalizeUsage(obj.usage);
        if (norm !== null)
            usage = mergeUsage(usage, norm);
        if (obj.error !== undefined && obj.error !== null && obj.error !== false) {
            const msg = isPlainObject(obj.error) && typeof obj.error.message === "string"
                ? obj.error.message
                : JSON.stringify(obj.error);
            throw new ProtocolError(`in-band SSE error: ${redact(msg).slice(0, 500)}`);
        }
        const usageAdvanced = usageCountersAdvanced(prevUsage, usage);
        let sawSubstantive = usageAdvanced;
        // Empty-choices control frames (e.g. stream_options.include_usage trailing usage or
        // Azure prompt_filter_results frames) are inert; usage (if present) was already merged.
        if (Array.isArray(obj.choices) && obj.choices.length === 0) {
            if (sawSubstantive)
                opts.onProgress?.();
            return;
        }
        if (norm !== null && obj.choices === undefined) {
            if (sawSubstantive)
                opts.onProgress?.();
            return;
        }
        const choice = singleChoice(obj.choices);
        const alreadyFinished = finishReason !== null;
        if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
            if (typeof choice.finish_reason !== "string" || choice.finish_reason === "") {
                throw new ProtocolError("SSE finish_reason must be a non-empty string");
            }
            if (finishReason !== null && finishReason !== choice.finish_reason) {
                throw new ProtocolError(`conflicting SSE finish_reason: '${finishReason}' vs '${choice.finish_reason}'`);
            }
            if (finishReason === null)
                sawSubstantive = true;
            finishReason = choice.finish_reason;
        }
        const delta = choice.delta;
        if (delta === undefined || delta === null) {
            if (sawSubstantive)
                opts.onProgress?.();
            return;
        }
        if (!isPlainObject(delta)) {
            throw new ProtocolError("SSE choice.delta must be an object");
        }
        if (delta.role !== undefined && delta.role !== null && delta.role !== "assistant") {
            throw new ProtocolError("SSE delta.role must be assistant");
        }
        if (alreadyFinished && ([delta.content, delta.reasoning_content, delta.reasoning].some((v) => v !== undefined && v !== null && v !== "")
            || (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0))) {
            throw new ProtocolError("unexpected SSE delta after finish_reason");
        }
        if (delta.content != null && typeof delta.content !== "string") {
            throw new ProtocolError("SSE delta.content must be string or null");
        }
        if (typeof delta.content === "string") {
            contentParts.push(delta.content);
            if (delta.content !== "")
                sawSubstantive = true;
        }
        if (typeof delta.reasoning_content === "string") {
            reasoningParts.push(delta.reasoning_content);
            if (delta.reasoning_content !== "")
                sawSubstantive = true;
        }
        if (typeof delta.reasoning === "string") {
            reasoningParts.push(delta.reasoning);
            if (delta.reasoning !== "")
                sawSubstantive = true;
        }
        if (delta.tool_calls !== undefined && delta.tool_calls !== null) {
            if (!Array.isArray(delta.tool_calls)) {
                throw new ProtocolError("SSE delta.tool_calls must be an array");
            }
            for (const tc of delta.tool_calls) {
                if (!isPlainObject(tc)) {
                    throw new ProtocolError("SSE tool_call delta must be an object");
                }
                const idx = tc.index;
                if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0) {
                    throw new ProtocolError("SSE tool_call index must be a non-negative integer");
                }
                let cur = toolCallsByIndex.get(idx);
                if (cur === undefined) {
                    cur = { index: idx, id: "", type: "function", function: { name: "", arguments: "" } };
                    toolCallsByIndex.set(idx, cur);
                }
                if (tc.type !== undefined && tc.type !== null && tc.type !== "") {
                    if (tc.type !== "function") {
                        throw new ProtocolError(`unsupported SSE tool_call type '${String(tc.type)}'`);
                    }
                    cur.type = "function";
                }
                if (tc.id !== undefined && tc.id !== null) {
                    if (typeof tc.id !== "string")
                        throw new ProtocolError("SSE tool_call id must be a string");
                    if (tc.id !== "") {
                        if (cur.id !== "" && cur.id !== tc.id) {
                            throw new ProtocolError(`conflicting SSE tool_call id at index ${idx}`);
                        }
                        const ownerIdx = toolCallIdToIndex.get(tc.id);
                        if (ownerIdx !== undefined && ownerIdx !== idx) {
                            throw new ProtocolError(`duplicate tool_call id '${tc.id}'`);
                        }
                        toolCallIdToIndex.set(tc.id, idx);
                        if (cur.id === "")
                            sawSubstantive = true;
                        cur.id = tc.id;
                    }
                }
                if (tc.function !== undefined && tc.function !== null) {
                    if (!isPlainObject(tc.function)) {
                        throw new ProtocolError("SSE tool_call.function must be an object");
                    }
                    if (tc.function.name !== undefined && tc.function.name !== null) {
                        if (typeof tc.function.name !== "string") {
                            throw new ProtocolError("SSE tool_call function.name must be a string");
                        }
                        if (tc.function.name !== "") {
                            if (cur.function.name !== "" && cur.function.name !== tc.function.name) {
                                throw new ProtocolError(`conflicting SSE tool_call function.name at index ${idx}`);
                            }
                            if (cur.function.name === "")
                                sawSubstantive = true;
                            cur.function.name = tc.function.name;
                        }
                    }
                    if (tc.function.arguments !== undefined && tc.function.arguments !== null) {
                        if (typeof tc.function.arguments !== "string") {
                            throw new ProtocolError("SSE tool_call function.arguments must be a string");
                        }
                        totalArgsBytes += Buffer.byteLength(tc.function.arguments, "utf8");
                        if (totalArgsBytes > maxArgsBytes) {
                            throw new ProtocolError(`SSE tool_call arguments exceeded ${maxArgsBytes} bytes`);
                        }
                        cur.function.arguments += tc.function.arguments;
                        if (tc.function.arguments !== "")
                            sawSubstantive = true;
                    }
                }
            }
        }
        if (sawSubstantive)
            opts.onProgress?.();
    };
    const handleLine = (line) => {
        rawLines.push(line);
        if (line === "") {
            dispatchEvent();
            return;
        }
        if (line.startsWith(":")) {
            // SSE comment (e.g. ": keepalive") — MUST NOT call onProgress()
            return;
        }
        const colon = line.indexOf(":");
        let field;
        let value;
        if (colon === -1) {
            field = line;
            value = "";
        }
        else {
            field = line.slice(0, colon);
            value = line.slice(colon + 1);
            if (value.startsWith(" "))
                value = value.slice(1);
        }
        if (field === "event") {
            currentEvent = value.trim();
        }
        else if (field === "data") {
            dataLines.push(value);
        }
    };
    const feedText = (decoded) => {
        if (decoded.length === 0)
            return;
        let pos = 0;
        if (skipNextLf) {
            skipNextLf = false;
            if (decoded.charCodeAt(0) === 0x0a) {
                pos = 1;
            }
        }
        while (pos < decoded.length) {
            let nl = -1;
            for (let i = pos; i < decoded.length; i += 1) {
                const ch = decoded.charCodeAt(i);
                if (ch === 0x0a || ch === 0x0d) {
                    nl = i;
                    break;
                }
            }
            if (nl === -1) {
                const seg = pos === 0 ? decoded : decoded.slice(pos);
                lineBytes += Buffer.byteLength(seg, "utf8");
                if (lineBytes > maxLineBytes) {
                    throw new ProtocolError(`SSE line exceeded ${maxLineBytes} bytes`);
                }
                lineParts.push(seg);
                break;
            }
            const seg = decoded.slice(pos, nl);
            if (seg.length > 0) {
                lineBytes += Buffer.byteLength(seg, "utf8");
                if (lineBytes > maxLineBytes) {
                    throw new ProtocolError(`SSE line exceeded ${maxLineBytes} bytes`);
                }
                lineParts.push(seg);
            }
            const line = lineParts.length === 0 ? "" : lineParts.length === 1 ? lineParts[0] : lineParts.join("");
            lineParts = [];
            lineBytes = 0;
            if (decoded.charCodeAt(nl) === 0x0d) {
                if (nl + 1 < decoded.length) {
                    pos = decoded.charCodeAt(nl + 1) === 0x0a ? nl + 2 : nl + 1;
                }
                else {
                    skipNextLf = true;
                    pos = nl + 1;
                }
            }
            else {
                pos = nl + 1;
            }
            handleLine(line);
        }
    };
    const DRAIN_IDLE = Symbol("sse-drain-idle");
    let pendingRead = null;
    let finalizedEarly = false;
    try {
        for (;;) {
            let readResult;
            if (!sawDone) {
                readResult = await reader.read();
            }
            else {
                // After a complete terminal [DONE] event, drain only chunks already queued
                // in the ReadableStream (settling in microtasks before setImmediate) so any
                // trailing protocol errors already sent are caught without hanging on an
                // open keep-alive body waiting for EOF.
                pendingRead = reader.read();
                let immediate;
                const idle = new Promise((resolve) => {
                    immediate = setImmediate(() => resolve(DRAIN_IDLE));
                });
                let raced;
                try {
                    raced = await Promise.race([pendingRead, idle]);
                }
                finally {
                    if (immediate !== undefined)
                        clearImmediate(immediate);
                }
                if (raced === DRAIN_IDLE) {
                    finalizedEarly = true;
                    break;
                }
                pendingRead = null;
                readResult = raced;
            }
            if (readResult.done)
                break;
            const value = readResult.value;
            totalBytes += value.byteLength;
            if (totalBytes > maxBodyBytes) {
                throw new ProtocolError(`SSE response exceeded ${maxBodyBytes} bytes`);
            }
            let decoded;
            try {
                decoded = decoder.decode(value, { stream: true });
            }
            catch {
                throw new ProtocolError("invalid UTF-8 in SSE stream");
            }
            feedText(decoded);
        }
        if (!finalizedEarly) {
            let tail;
            try {
                tail = decoder.decode();
            }
            catch {
                throw new ProtocolError("invalid UTF-8 at end of SSE stream");
            }
            feedText(tail);
        }
        if (lineParts.length > 0) {
            if (lineBytes > maxLineBytes) {
                throw new ProtocolError(`SSE line exceeded ${maxLineBytes} bytes`);
            }
            const tailLine = lineParts.length === 1 ? lineParts[0] : lineParts.join("");
            lineParts = [];
            lineBytes = 0;
            handleLine(tailLine);
        }
        if (currentEvent === "error" || dataLines.length > 0) {
            dispatchEvent();
        }
        if (finalizedEarly) {
            pendingRead?.catch(() => { });
            await reader.cancel().catch(() => { });
        }
    }
    catch (error) {
        if (error instanceof ProtocolError)
            error.usage = usage;
        pendingRead?.catch(() => { });
        await reader.cancel().catch(() => { });
        throw error;
    }
    if (!sawDone || finishReason === null) {
        throw Object.assign(new ProtocolError("truncated SSE stream: require both [DONE] and finish_reason"), { usage });
    }
    const toolCalls = [...toolCallsByIndex.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, v]) => v);
    try {
        validateAssembledToolCalls(toolCalls, finishReason);
    }
    catch (error) {
        if (error instanceof ProtocolError)
            error.usage = usage;
        throw error;
    }
    return {
        content: contentParts.join(""),
        reasoning: reasoningParts.join(""),
        toolCalls,
        finishReason,
        usage,
        sawDone,
        rawSse: `${rawLines.join("\n")}\n`,
    };
}
export function parseNonStreamChatJson(body, redact) {
    if (!isPlainObject(body))
        throw new ProtocolError("chat JSON response must be an object");
    if (body.error !== undefined && body.error !== null && body.error !== false) {
        const msg = isPlainObject(body.error) && typeof body.error.message === "string"
            ? body.error.message
            : JSON.stringify(body.error);
        throw new ProtocolError(`chat API error: ${redact(msg).slice(0, 500)}`);
    }
    const choice = singleChoice(body.choices);
    const finishReason = choice.finish_reason;
    if (typeof finishReason !== "string" || finishReason === "") {
        throw new ProtocolError("chat JSON response missing finish_reason");
    }
    const msg = choice.message;
    if (!isPlainObject(msg))
        throw new ProtocolError("chat JSON choice.message must be an object");
    if (msg.role !== undefined && msg.role !== "assistant")
        throw new ProtocolError("chat JSON message.role must be assistant");
    const content = typeof msg.content === "string" ? msg.content : msg.content === null || msg.content === undefined ? "" : (() => {
        throw new ProtocolError("chat JSON message.content must be string or null");
    })();
    const reasoning = typeof msg.reasoning_content === "string"
        ? msg.reasoning_content
        : typeof msg.reasoning === "string"
            ? msg.reasoning
            : "";
    const toolCalls = [];
    if (msg.tool_calls !== undefined && msg.tool_calls !== null) {
        if (!Array.isArray(msg.tool_calls))
            throw new ProtocolError("chat JSON message.tool_calls must be an array");
        for (let i = 0; i < msg.tool_calls.length; i += 1) {
            const tc = msg.tool_calls[i];
            if (!isPlainObject(tc))
                throw new ProtocolError("chat JSON tool_call must be an object");
            const id = tc.id;
            const fn = tc.function;
            if (typeof id !== "string" || id === "")
                throw new ProtocolError(`chat JSON tool_call[${i}] missing id`);
            if (tc.type !== undefined && tc.type !== "function")
                throw new ProtocolError(`unsupported tool_call type '${String(tc.type)}'`);
            if (!isPlainObject(fn) || typeof fn.name !== "string" || fn.name === "" || typeof fn.arguments !== "string") {
                throw new ProtocolError(`chat JSON tool_call[${i}] malformed function`);
            }
            toolCalls.push({ index: i, id, type: "function", function: { name: fn.name, arguments: fn.arguments } });
        }
    }
    validateAssembledToolCalls(toolCalls, finishReason);
    return {
        content,
        reasoning,
        toolCalls,
        finishReason,
        usage: normalizeUsage(body.usage),
        sawDone: true,
    };
}
