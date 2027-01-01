import { ProtocolError, isPlainObject } from "./http-sse-usage.mjs";
export class AnthropicBlocks {
    blocks = new Map();
    limit;
    bytes = 0;
    constructor(limit) {
        this.limit = limit;
    }
    count(text) {
        this.bytes += Buffer.byteLength(text);
        if (this.bytes > this.limit)
            throw new ProtocolError(`anthropic tool_use arguments exceeded ${this.limit} bytes`);
    }
    accept(type, frame) {
        const index = frame.index;
        if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) {
            throw new ProtocolError("invalid content block index");
        }
        const state = this.blocks.get(index);
        if (type === "content_block_start") {
            if (state)
                throw new ProtocolError(`duplicate content block index ${index}`);
            const value = frame.content_block;
            if (!isPlainObject(value) || typeof value.type !== "string")
                throw new ProtocolError("invalid content_block_start");
            for (const field of ["text", "thinking", "signature"]) {
                if (value[field] !== undefined && typeof value[field] !== "string") {
                    throw new ProtocolError(`invalid content block ${field}`);
                }
            }
            if (value.citations !== undefined && !Array.isArray(value.citations)) {
                throw new ProtocolError("invalid content block citations");
            }
            if (value.type === "tool_use" && value.input !== undefined) {
                if (!isPlainObject(value.input))
                    throw new ProtocolError("anthropic tool_use input must be a JSON object");
                if (Object.keys(value.input).length)
                    this.count(JSON.stringify(value.input));
            }
            this.blocks.set(index, { value, closed: false, json: [] });
            return true;
        }
        if (!state || state.closed)
            throw new ProtocolError(`content block ${index} is not open`);
        if (type === "content_block_stop") {
            state.closed = true;
            return false;
        }
        const { value, json } = state;
        const d = frame.delta;
        if (!isPlainObject(d))
            throw new ProtocolError("invalid content_block_delta");
        if (value.type === "tool_use" && d.type === "input_json_delta" && typeof d.partial_json === "string") {
            if (isPlainObject(value.input) && Object.keys(value.input).length)
                throw new ProtocolError("conflicting tool inputs");
            if (d.partial_json === "")
                return false;
            this.count(d.partial_json);
            json.push(d.partial_json);
            return true;
        }
        if (value.type === "text" && d.type === "citations_delta" && isPlainObject(d.citation)) {
            const citations = Array.isArray(value.citations) ? value.citations : [];
            citations.push(d.citation);
            value.citations = citations;
            return true;
        }
        const field = value.type === "text" && d.type === "text_delta" ? "text"
            : value.type === "thinking" && d.type === "thinking_delta" ? "thinking"
                : value.type === "thinking" && d.type === "signature_delta" ? "signature" : null;
        if (!field || typeof d[field] !== "string")
            throw new ProtocolError("mismatched content block delta");
        const current = value[field];
        if (current !== undefined && typeof current !== "string")
            throw new ProtocolError(`invalid content block ${field}`);
        value[field] = (current ?? "") + d[field];
        return d[field] !== "";
    }
    finish() {
        this.bytes = 0;
        return [...this.blocks.entries()].sort(([a], [b]) => a - b).map(([, { closed, value, json }]) => {
            if (!closed)
                throw new ProtocolError("missing content_block_stop");
            if (value.type === "text" && typeof value.text !== "string")
                throw new ProtocolError("missing content block text");
            if (value.type === "tool_use") {
                if (json.length) {
                    try {
                        value.input = JSON.parse(json.join(""));
                    }
                    catch {
                        throw new ProtocolError("invalid JSON arguments");
                    }
                }
                if (!isPlainObject(value.input))
                    throw new ProtocolError("anthropic tool_use input must be a JSON object");
                this.count(JSON.stringify(value.input));
            }
            return value;
        });
    }
}
