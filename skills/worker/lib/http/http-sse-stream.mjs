import { isPlainObject, ProtocolError, MAX_LINE_BYTES, MAX_BODY_BYTES, MAX_EVENTS, MAX_ARGS_BYTES, normalizeUsage, usageCountersAdvanced, mergeUsage, singleChoice, validateAssembledToolCalls, } from "./http-sse-usage.mjs";
class SseStreamParser {
    opts;
    redact;
    maxLineBytes;
    maxBodyBytes;
    maxEvents;
    maxArgsBytes;
    decoder = new TextDecoder("utf-8", { fatal: true });
    lineParts = [];
    lineBytes = 0;
    skipNextLf = false;
    totalBytes = 0;
    totalArgsBytes = 0;
    eventCount = 0;
    currentEvent = "";
    dataLines = [];
    sawDone = false;
    finishReason = null;
    usage = null;
    contentParts = [];
    toolCallIdToIndex = new Map();
    reasoningContent = [];
    reasoningParts = [];
    rawLines = [];
    toolCallsByIndex = new Map();
    constructor(opts) {
        this.opts = opts;
        this.redact = opts.redact ?? ((s) => s);
        this.maxLineBytes = opts.maxLineBytes ?? MAX_LINE_BYTES;
        this.maxBodyBytes = opts.maxBodyBytes ?? MAX_BODY_BYTES;
        this.maxEvents = opts.maxEvents ?? MAX_EVENTS;
        this.maxArgsBytes = opts.maxArgsBytes ?? MAX_ARGS_BYTES;
    }
    dispatchEvent() {
        const { redact } = this;
        const eventName = this.currentEvent;
        const lines = this.dataLines;
        this.currentEvent = "";
        this.dataLines = [];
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
                        this.usage = mergeUsage(this.usage, norm);
                }
            }
            catch {
            }
            throw new ProtocolError(`SSE error event: ${redact(trimmed).slice(0, 500)}`);
        }
        if (lines.length === 0)
            return;
        const payload = lines.join("\n");
        const trimmed = payload.trim();
        if (trimmed === "")
            return;
        if (this.sawDone) {
            throw new ProtocolError("unexpected SSE data after [DONE]");
        }
        this.eventCount += 1;
        if (this.eventCount > this.maxEvents) {
            throw new ProtocolError(`SSE stream exceeded max events (${this.maxEvents})`);
        }
        if (trimmed === "[DONE]") {
            this.sawDone = true;
            this.opts.onProgress?.();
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
        const prevUsage = this.usage;
        const norm = normalizeUsage(obj.usage);
        if (norm !== null)
            this.usage = mergeUsage(this.usage, norm);
        if (obj.error !== undefined && obj.error !== null && obj.error !== false) {
            const msg = isPlainObject(obj.error) && typeof obj.error.message === "string"
                ? obj.error.message
                : JSON.stringify(obj.error);
            throw new ProtocolError(`in-band SSE error: ${redact(msg).slice(0, 500)}`);
        }
        const usageAdvanced = usageCountersAdvanced(prevUsage, this.usage);
        let sawSubstantive = usageAdvanced;
        if (Array.isArray(obj.choices) && obj.choices.length === 0) {
            if (sawSubstantive)
                this.opts.onProgress?.();
            return;
        }
        if (norm !== null && obj.choices === undefined) {
            if (sawSubstantive)
                this.opts.onProgress?.();
            return;
        }
        const choice = singleChoice(obj.choices);
        const alreadyFinished = this.finishReason !== null;
        if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
            if (typeof choice.finish_reason !== "string" || choice.finish_reason === "") {
                throw new ProtocolError("SSE finish_reason must be a non-empty string");
            }
            if (this.finishReason !== null && this.finishReason !== choice.finish_reason) {
                throw new ProtocolError(`conflicting SSE finish_reason: '${this.finishReason}' vs '${choice.finish_reason}'`);
            }
            if (this.finishReason === null)
                sawSubstantive = true;
            this.finishReason = choice.finish_reason;
        }
        const delta = choice.delta;
        if (delta === undefined || delta === null) {
            if (sawSubstantive)
                this.opts.onProgress?.();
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
            this.contentParts.push(delta.content);
            if (delta.content !== "")
                sawSubstantive = true;
        }
        if (typeof delta.reasoning_content === "string") {
            this.reasoningContent.push(delta.reasoning_content);
            this.reasoningParts.push(delta.reasoning_content);
            if (delta.reasoning_content !== "")
                sawSubstantive = true;
        }
        if (typeof delta.reasoning === "string") {
            this.reasoningParts.push(delta.reasoning);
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
                let cur = this.toolCallsByIndex.get(idx);
                if (cur === undefined) {
                    cur = { index: idx, id: "", type: "function", function: { name: "", arguments: "" } };
                    this.toolCallsByIndex.set(idx, cur);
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
                        const ownerIdx = this.toolCallIdToIndex.get(tc.id);
                        if (ownerIdx !== undefined && ownerIdx !== idx) {
                            throw new ProtocolError(`duplicate tool_call id '${tc.id}'`);
                        }
                        this.toolCallIdToIndex.set(tc.id, idx);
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
                        this.totalArgsBytes += Buffer.byteLength(tc.function.arguments, "utf8");
                        if (this.totalArgsBytes > this.maxArgsBytes) {
                            throw new ProtocolError(`SSE tool_call arguments exceeded ${this.maxArgsBytes} bytes`);
                        }
                        cur.function.arguments += tc.function.arguments;
                        if (tc.function.arguments !== "")
                            sawSubstantive = true;
                    }
                }
            }
        }
        if (sawSubstantive)
            this.opts.onProgress?.();
    }
    handleLine(line) {
        this.rawLines.push(line);
        if (line === "") {
            this.dispatchEvent();
            return;
        }
        if (line.startsWith(":")) {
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
            this.currentEvent = value.trim();
        }
        else if (field === "data") {
            this.dataLines.push(value);
        }
    }
    feedText(decoded) {
        if (decoded.length === 0)
            return;
        let pos = 0;
        if (this.skipNextLf) {
            this.skipNextLf = false;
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
                this.lineBytes += Buffer.byteLength(seg, "utf8");
                if (this.lineBytes > this.maxLineBytes) {
                    throw new ProtocolError(`SSE line exceeded ${this.maxLineBytes} bytes`);
                }
                this.lineParts.push(seg);
                break;
            }
            const seg = decoded.slice(pos, nl);
            if (seg.length > 0) {
                this.lineBytes += Buffer.byteLength(seg, "utf8");
                if (this.lineBytes > this.maxLineBytes) {
                    throw new ProtocolError(`SSE line exceeded ${this.maxLineBytes} bytes`);
                }
                this.lineParts.push(seg);
            }
            const line = this.lineParts.length === 0 ? "" : this.lineParts.length === 1 ? this.lineParts[0] : this.lineParts.join("");
            this.lineParts = [];
            this.lineBytes = 0;
            if (decoded.charCodeAt(nl) === 0x0d) {
                if (nl + 1 < decoded.length) {
                    pos = decoded.charCodeAt(nl + 1) === 0x0a ? nl + 2 : nl + 1;
                }
                else {
                    this.skipNextLf = true;
                    pos = nl + 1;
                }
            }
            else {
                pos = nl + 1;
            }
            this.handleLine(line);
        }
    }
    feed(value) {
        this.totalBytes += value.byteLength;
        if (this.totalBytes > this.maxBodyBytes) {
            throw new ProtocolError(`SSE response exceeded ${this.maxBodyBytes} bytes`);
        }
        let decoded;
        try {
            decoded = this.decoder.decode(value, { stream: true });
        }
        catch {
            throw new ProtocolError("invalid UTF-8 in SSE stream");
        }
        this.feedText(decoded);
    }
    finish(finalizedEarly = false) {
        if (!finalizedEarly) {
            let tail;
            try {
                tail = this.decoder.decode();
            }
            catch {
                throw new ProtocolError("invalid UTF-8 at end of SSE stream");
            }
            this.feedText(tail);
        }
        if (this.lineParts.length > 0) {
            if (this.lineBytes > this.maxLineBytes) {
                throw new ProtocolError(`SSE line exceeded ${this.maxLineBytes} bytes`);
            }
            const tailLine = this.lineParts.length === 1 ? this.lineParts[0] : this.lineParts.join("");
            this.lineParts = [];
            this.lineBytes = 0;
            this.handleLine(tailLine);
        }
        if (this.currentEvent === "error" || this.dataLines.length > 0) {
            this.dispatchEvent();
        }
    }
    async parse(readable) {
        const reader = readable.getReader();
        const DRAIN_IDLE = Symbol("sse-drain-idle");
        let pendingRead = null;
        let finalizedEarly = false;
        try {
            for (;;) {
                let readResult;
                if (!this.sawDone) {
                    readResult = await reader.read();
                }
                else {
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
                this.feed(readResult.value);
            }
            this.finish(finalizedEarly);
        }
        catch (error) {
            if (error instanceof ProtocolError)
                error.usage = this.usage;
            throw error;
        }
        finally {
            void pendingRead?.catch(() => { });
            void reader.cancel().catch(() => { });
            reader.releaseLock();
        }
        const { sawDone, finishReason, usage, toolCallsByIndex, contentParts, reasoningParts, rawLines } = this;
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
            ...(this.reasoningContent.length ? { reasoningContent: this.reasoningContent.join("") } : {}),
            toolCalls,
            finishReason,
            usage,
            sawDone,
            rawSse: `${rawLines.join("\n")}\n`,
        };
    }
}
export async function parseChatSseStream(readable, opts = {}) {
    return new SseStreamParser(opts).parse(readable);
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
        ...(typeof msg.reasoning_content === "string" ? { reasoningContent: msg.reasoning_content } : {}),
        toolCalls,
        finishReason,
        usage: normalizeUsage(body.usage),
        sawDone: true,
    };
}
