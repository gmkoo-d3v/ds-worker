import {
  MAX_ARGS_BYTES,
  MAX_BODY_BYTES,
  MAX_EVENTS,
  MAX_LINE_BYTES,
  ProtocolError,
  mergeUsage,
  usageCountersAdvanced,
  type ChatCompletionResult,
  type TokenUsage,
} from "./http-sse-usage.mts";
import type { ParseSseOptions } from "./http-sse-stream.mts";
import { isPlainObject } from "./http-client-parameters.mts";
import { parseAnthropicMessageJson, normalizeAnthropicUsage } from "./http-client-anthropic-codec.mts";
import { AnthropicBlocks } from "./http-client-anthropic-blocks.mts";

class AnthropicSseParser {
  private readonly opts: ParseSseOptions;
  private readonly redact: (text: string) => string;
  private readonly maxLineBytes: number;
  private readonly maxBodyBytes: number;
  private readonly maxEvents: number;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private lineParts: string[] = [];
  private lineBytes = 0;
  private skipNextLf = false;
  private totalBytes = 0;
  private started = false;
  private eventCount = 0;
  private currentEvent = "";
  private dataLines: string[] = [];
  private sawDone = false;
  private finishReason: string | null = null;
  private usage: TokenUsage | null = null;
  private readonly rawLines: string[] = [];
  private readonly blocks: AnthropicBlocks;

  constructor(opts: ParseSseOptions) {
    this.opts = opts;
    this.redact = opts.redact ?? ((s: string) => s);
    this.maxLineBytes = opts.maxLineBytes ?? MAX_LINE_BYTES;
    this.maxBodyBytes = opts.maxBodyBytes ?? MAX_BODY_BYTES;
    this.maxEvents = opts.maxEvents ?? MAX_EVENTS;
    this.blocks = new AnthropicBlocks(opts.maxArgsBytes ?? MAX_ARGS_BYTES);
  }

  private mergeStreamUsage(raw: unknown): boolean {
    const next = normalizeAnthropicUsage(raw);
    if (next === null) return false;
    const prev = this.usage;
    const merged = mergeUsage(prev, next);
    if (merged !== null && (merged.prompt_tokens !== undefined || merged.completion_tokens !== undefined)) {
      merged.total_tokens = Math.max(merged.total_tokens ?? 0, (merged.prompt_tokens ?? 0) + (merged.completion_tokens ?? 0));
    }
    const advanced = usageCountersAdvanced(prev, merged);
    this.usage = merged;
    return advanced;
  }

  private fail(message: string): never {
    const err = new ProtocolError(message);
    err.usage = this.usage;
    throw err;
  }

  private dispatchEvent(): void {
    const eventName = this.currentEvent;
    const lines = this.dataLines;
    this.currentEvent = "";
    this.dataLines = [];

    if (!eventName && !lines.length) return;
    if (++this.eventCount > this.maxEvents) this.fail(`SSE stream exceeded max events (${this.maxEvents})`);
    if (eventName === "ping") return;
    if (eventName === "error") {
      const payload = lines.join("\n").trim();
      if (payload === "") this.fail("SSE error event received");
      try {
        const parsed: unknown = JSON.parse(payload);
        if (isPlainObject(parsed)) {
          this.mergeStreamUsage(parsed.usage);
          const errObj = isPlainObject(parsed.error) ? parsed.error : null;
          if (errObj && typeof errObj.message === "string") {
            this.fail(`anthropic SSE error: ${this.redact(errObj.message).slice(0, 500)}`);
          }
        }
      } catch (error) {
        if (error instanceof ProtocolError) throw error;
      }
      this.fail(`anthropic SSE error: ${this.redact(payload).slice(0, 500)}`);
    }

    if (lines.length === 0) return;
    const payload = lines.join("\n");
    const trimmed = payload.trim();
    if (trimmed === "") return;

    let obj: unknown;
    try {
      obj = JSON.parse(payload);
    } catch {
      this.fail("malformed JSON in anthropic SSE data frame");
    }
    if (!isPlainObject(obj)) {
      this.fail("anthropic SSE data payload must be a JSON object");
    }
    const type = typeof obj.type === "string" ? obj.type : eventName;
    if (type === "ping") return;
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
      if (this.started) this.fail("duplicate message_start");
      this.started = true;
      const msg = isPlainObject(obj.message) ? obj.message : null;
      if (msg) this.mergeStreamUsage(msg.usage);
      this.opts.onProgress?.();
      return;
    }

    if (!this.started) this.fail("expected message_start");
    if (type === "content_block_start" || type === "content_block_delta" || type === "content_block_stop") {
      if (this.finishReason !== null) this.fail("unexpected content block after stop_reason");
      if (this.blocks.accept(type, obj)) this.opts.onProgress?.();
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
      if (this.mergeStreamUsage(obj.usage)) this.opts.onProgress?.();
      return;
    }

    if (type === "message_stop") {
      this.sawDone = true;
      this.opts.onProgress?.();
    }
  }

  private processLine(line: string): void {
    this.rawLines.push(line);
    if (line === "") {
      this.dispatchEvent();
      return;
    }
    if (line.startsWith(":")) return;
    if (line.startsWith("event:")) {
      this.currentEvent = line.slice(6).replace(/^ /, "").trim();
      return;
    }
    if (line.startsWith("data:")) {
      this.dataLines.push(line.slice(5).replace(/^ /, ""));
    }
  }

  private pushText(text: string): void {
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
        if (ch === 0x0d) this.skipNextLf = true;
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

  private finish(skipTail: boolean): void {
    if (!skipTail) {
      let tail: string;
      try {
        tail = this.decoder.decode();
      } catch {
        this.fail("invalid UTF-8 at end of anthropic SSE stream");
      }
      if (tail !== "") this.pushText(tail);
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

  async parse(stream: ReadableStream<Uint8Array>): Promise<ChatCompletionResult> {
    const reader = stream.getReader();
    const DRAIN_IDLE = Symbol("anthropic-sse-drain-idle");
    let pendingRead: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
    let finalizedEarly = false;

    try {
      for (;;) {
        let readResult: ReadableStreamReadResult<Uint8Array>;
        if (!this.sawDone) {
          readResult = await reader.read();
        } else {
          pendingRead = reader.read();
          let immediate: NodeJS.Immediate | undefined;
          const idle = new Promise<typeof DRAIN_IDLE>((resolve) => {
            immediate = setImmediate(() => resolve(DRAIN_IDLE));
          });
          let raced: ReadableStreamReadResult<Uint8Array> | typeof DRAIN_IDLE;
          try {
            raced = await Promise.race([pendingRead, idle]);
          } finally {
            if (immediate !== undefined) clearImmediate(immediate);
          }
          if (raced === DRAIN_IDLE) {
            finalizedEarly = true;
            break;
          }
          pendingRead = null;
          readResult = raced;
        }
        if (readResult.done) break;
        this.totalBytes += readResult.value.byteLength;
        if (this.totalBytes > this.maxBodyBytes) {
          this.fail(`SSE body exceeded max bytes (${this.maxBodyBytes})`);
        }
        let decoded: string;
        try {
          decoded = this.decoder.decode(readResult.value, { stream: true });
        } catch {
          this.fail("invalid UTF-8 in anthropic SSE stream");
        }
        this.pushText(decoded);
      }
      this.finish(finalizedEarly);
    } catch (error) {
      if (error instanceof ProtocolError) error.usage = this.usage;
      throw error;
    } finally {
      void pendingRead?.catch(() => {});
      void reader.cancel().catch(() => {});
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
    } catch (error) {
      if (error instanceof ProtocolError) error.usage = this.usage;
      throw error;
    }
  }
}

export async function parseAnthropicSseStream(
  stream: ReadableStream<Uint8Array>,
  opts: ParseSseOptions = {},
): Promise<ChatCompletionResult> {
  return new AnthropicSseParser(opts).parse(stream);
}
