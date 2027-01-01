import { MAX_ARGS_BYTES, MAX_BODY_BYTES, MAX_EVENTS, MAX_LINE_BYTES, ProtocolError, mergeUsage, usageCountersAdvanced, } from "./http-sse-usage.mjs";
import { isPlainObject } from "./http-client-parameters.mjs";
import { parseAnthropicMessageJson, normalizeAnthropicUsage } from "./http-client-anthropic-codec.mjs";
import { AnthropicBlocks } from "./http-client-anthropic-blocks.mjs";
class AnthropicSseParser {
    opts;
    redact;
    maxLineBytes;
    maxBodyBytes;
    maxEvents;
    decoder = new TextDecoder("utf-8", { fatal: true });
    lineParts = [];
    lineBytes = 0;
    skipNextLf = false;
    totalBytes = 0;
    started = false;
    eventCount = 0;
    currentEvent = "";
    dataLines = [];
    sawDone = false;
    finishReason = null;
    usage = null;
    rawLines = [];
    blocks;
    constructor(opts) {
        this.opts = opts;
        this.redact = opts.redact ?? ((s) => s);
        this.maxLineBytes = opts.maxLineBytes ?? MAX_LINE_BYTES;
        this.maxBodyBytes = opts.maxBodyBytes ?? MAX_BODY_BYTES;
        this.maxEvents = opts.maxEvents ?? MAX_EVENTS;
        this.blocks = new AnthropicBlocks(opts.maxArgsBytes ?? MAX_ARGS_BYTES);
    }
    mergeStreamUsage(raw) {
        const next = normalizeAnthropicUsage(raw);
        if (next === null)
            return false;
        const prev = this.usage;
        const merged = mergeUsage(prev, next);
        if (merged !== null && (merged.prompt_tokens !== undefined || merged.completion_tokens !== undefined)) {
            merged.total_tokens = Math.max(merged.total_tokens ?? 0, (merged.prompt_tokens ?? 0) + (merged.completion_tokens ?? 0));
        }
        const advanced = usageCountersAdvanced(prev, merged);
        this.usage = merged;
        return advanced;
    }
    fail(message) {
        const err = new ProtocolError(message);
        err.usage = this.usage;
        throw err;
    }
    dispatchEvent() {
        const eventName = this.currentEvent;
        const lines = this.dataLines;
        this.currentEvent = "";
        this.dataLines = [];
        if (!eventName && !lines.length)
            return;
        if (++this.eventCount > this.maxEvents)
            this.fail(`SSE stream exceeded max events (${this.maxEvents})`);
        if (eventName === "ping")
            return;
        if (eventName === "error") {
            const payload = lines.join("\n").trim();
            if (payload === "")
                this.fail("SSE error event received");
            try {
                const parsed = JSON.parse(payload);
                if (isPlainObject(parsed)) {
                    this.mergeStreamUsage(parsed.usage);
                    const errObj = isPlainObject(parsed.error) ? parsed.error : null;
                    if (errObj && typeof errObj.message === "string") {
                        this.fail(`anthropic SSE error: ${this.redact(errObj.message).slice(0, 500)}`);
                    }
                }
            }
            catch (error) {
                if (error instanceof ProtocolError)
                    throw error;
            }
            this.fail(`anthropic SSE error: ${this.redact(payload).slice(0, 500)}`);
        }
        if (lines.length === 0)
            return;
        const payload = lines.join("\n");
        const trimmed = payload.trim();
        if (trimmed === "")
            return;
        let obj;
        try {
            obj = JSON.parse(payload);
        }
        catch {
            this.fail("malformed JSON in anthropic SSE data frame");
        }
        if (!isPlainObject(obj)) {
            this.fail("anthropic SSE data payload must be a JSON object");
        }
        const type = typeof obj.type === "string" ? obj.type : eventName;
        if (type === "ping")
            return;
        if (type === "error") {
            this.mergeStreamUsage(obj.usage);
            const errObj = isPlainObject(obj.error) ? obj.error : null;
            const msg = errObj && typeof errObj.message === "string" ? errObj.message : payload;
            this.fail(`anthropic SSE error: ${this.redact(msg).slice(0, 500)}`);
        }
        if (this.sawDone) {
            this.fail("unexpected SSE data after message_stop");
        }
        if (type === "message_start") {
            if (this.started)
                this.fail("duplicate message_start");
            this.started = true;
            const msg = isPlainObject(obj.message) ? obj.message : null;
            if (msg)
                this.mergeStreamUsage(msg.usage);
            this.opts.onProgress?.();
            return;
        }
        if (!this.started)
            this.fail("expected message_start");
        if (type === "content_block_start" || type === "content_block_delta" || type === "content_block_stop") {
            if (this.finishReason !== null)
                this.fail("unexpected content block after stop_reason");
            if (this.blocks.accept(type, obj))
                this.opts.onProgress?.();
            return;
        }
        if (type === "message_delta") {
            const delta = isPlainObject(obj.delta) ? obj.delta : null;
            if (delta && delta.stop_reason !== undefined && delta.stop_reason !== null) {
                const reason = typeof delta.stop_reason === "string" ? delta.stop_reason : "";
                if (reason !== "") {
                    if (this.finishReason !== null && this.finishReason !== reason) {
                        this.fail(`conflicting stop_reason in anthropic SSE stream (${this.finishReason} vs ${reason})`);
                    }
                    this.finishReason = reason;
                }
            }
            if (this.mergeStreamUsage(obj.usage))
                this.opts.onProgress?.();
            return;
        }
        if (type === "message_stop") {
            this.sawDone = true;
            this.opts.onProgress?.();
        }
    }
    processLine(line) {
        this.rawLines.push(line);
        if (line === "") {
            this.dispatchEvent();
            return;
        }
        if (line.startsWith(":"))
            return;
        if (line.startsWith("event:")) {
            this.currentEvent = line.slice(6).replace(/^ /, "").trim();
            return;
        }
        if (line.startsWith("data:")) {
            this.dataLines.push(line.slice(5).replace(/^ /, ""));
        }
    }
    pushText(text) {
        let start = 0;
        for (let i = 0; i < text.length; i += 1) {
            const ch = text.charCodeAt(i);
            if (this.skipNextLf) {
                this.skipNextLf = false;
                if (ch === 0x0a) {
                    start = i + 1;
                    continue;
                }
            }
            if (ch === 0x0d || ch === 0x0a) {
                const piece = text.slice(start, i);
                const pieceBytes = Buffer.byteLength(piece, "utf8");
                this.lineBytes += pieceBytes;
                if (this.lineBytes > this.maxLineBytes) {
                    this.fail(`SSE line exceeded max bytes (${this.maxLineBytes})`);
                }
                this.lineParts.push(piece);
                const fullLine = this.lineParts.join("");
                this.lineParts = [];
                this.lineBytes = 0;
                if (ch === 0x0d)
                    this.skipNextLf = true;
                start = i + 1;
                this.processLine(fullLine);
            }
        }
        if (start < text.length) {
            const rem = text.slice(start);
            this.lineBytes += Buffer.byteLength(rem, "utf8");
            if (this.lineBytes > this.maxLineBytes) {
                this.fail(`SSE line exceeded max bytes (${this.maxLineBytes})`);
            }
            this.lineParts.push(rem);
        }
    }
    finish(skipTail) {
        if (!skipTail) {
            let tail;
            try {
                tail = this.decoder.decode();
            }
            catch {
                this.fail("invalid UTF-8 at end of anthropic SSE stream");
            }
            if (tail !== "")
                this.pushText(tail);
        }
        if (this.lineParts.length > 0) {
            const last = this.lineParts.join("");
            this.lineParts = [];
            this.lineBytes = 0;
            this.processLine(last);
        }
        if (this.dataLines.length > 0 || this.currentEvent !== "") {
            this.dispatchEvent();
        }
    }
    async parse(stream) {
        const reader = stream.getReader();
        const DRAIN_IDLE = Symbol("anthropic-sse-drain-idle");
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
                this.totalBytes += readResult.value.byteLength;
                if (this.totalBytes > this.maxBodyBytes) {
                    this.fail(`SSE body exceeded max bytes (${this.maxBodyBytes})`);
                }
                let decoded;
                try {
                    decoded = this.decoder.decode(readResult.value, { stream: true });
                }
                catch {
                    this.fail("invalid UTF-8 in anthropic SSE stream");
                }
                this.pushText(decoded);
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
        if (!this.sawDone || this.finishReason === null) {
            this.fail("truncated anthropic SSE stream: require both message_stop and stop_reason");
        }
        try {
            const result = parseAnthropicMessageJson({
                role: "assistant", content: this.blocks.finish(), stop_reason: this.finishReason,
            });
            return { ...result, mode: "stream", usage: this.usage, rawSse: this.rawLines.join("\n") };
        }
        catch (error) {
            if (error instanceof ProtocolError)
                error.usage = this.usage;
            throw error;
        }
    }
}
export async function parseAnthropicSseStream(stream, opts = {}) {
    return new AnthropicSseParser(opts).parse(stream);
}
