import { buildRedactor, type StreamUsageMode } from "../config/config.mts";
import {
  MAX_BODY_BYTES,
  ProtocolError,
  normalizeUsage,
  parseChatSseStream,
  parseNonStreamChatJson,
  type ChatCompletionResult,
  type ChatMessage,
  type NegotiatedChatParams,
  type ToolDefinition,
} from "./http-sse.mts";
import {
  classifyStreamUnsupportedError,
  isMaxTokensUnsupportedError,
  isPlainObject,
  nextEffortFallback,
  isStreamOptionsUnsupportedError,
  normalizeRequestEffort,
} from "./http-client-parameters.mts";
import {
  buildHeaders,
  defaultTransport,
  executeNegotiatedRequest,
} from "./http-client-transport.mts";

export type ChatRequestOptions = {
  endpoint: string;
  model: string;
  apiKey?: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  toolChoice?: "auto" | "none";
  effort?: string;
  allowEffortFallback?: boolean;
  maxOutputTokens?: number;
  streamOptionsUsage?: StreamUsageMode;
  negotiated?: NegotiatedChatParams;
  deadlineMs?: number;
  idleTimeoutMs?: number;
  signal?: AbortSignal;
  redact?: (text: string) => string;
  onProgress?: () => void;
  sessionId?: string;
};

export function targetsDeepSeek(endpoint: string, model: string): boolean {
  const host = new URL(endpoint).hostname.replace(/\.$/, "");
  return host === "api.deepseek.com" || (host === "openrouter.ai" && /^deepseek\/.+/i.test(model));
}

function chatMessages(opts: ChatRequestOptions): unknown[] {
  const replay = targetsDeepSeek(opts.endpoint, opts.model);
  return opts.messages.map((message) => {
    const { role, content } = message;
    if (role === "tool") return { role, content, tool_call_id: message.tool_call_id };
    if (role !== "assistant") return { role, content };
    const { tool_calls, deepSeekReasoning } = message;
    return {
      role, content, tool_calls,
      ...(replay && tool_calls?.length && deepSeekReasoning !== undefined ? { reasoning_content: deepSeekReasoning } : {}),
    };
  });
}

class ChatRequestNegotiator {
  private readonly opts: ChatRequestOptions;
  private readonly tools: ToolDefinition[];
  private readonly usageMode: StreamUsageMode;
  private readonly allowEffortFallback: boolean;
  private omitStreamOptions: boolean;
  private useMaxCompletionTokens: boolean;
  private activeEffort: string | undefined;
  private omitEffort: boolean;
  streamMode: "true" | "false" | "omit";

  constructor(opts: ChatRequestOptions, tools: ToolDefinition[], usageMode: StreamUsageMode, allowEffortFallback: boolean) {
    this.opts = opts;
    this.tools = tools;
    this.usageMode = usageMode;
    this.allowEffortFallback = allowEffortFallback;
    const neg = opts.negotiated;
    this.streamMode = neg?.streamMode ?? "true";
    this.omitStreamOptions = neg?.omitStreamOptions === true;
    this.useMaxCompletionTokens = neg?.useMaxCompletionTokens === true;
    this.omitEffort = neg?.omitEffort === true;
    if (!this.omitEffort) {
      this.activeEffort = normalizeRequestEffort(neg?.effort !== undefined ? neg.effort : opts.effort);
    }
  }

  get usedStreamOptions(): boolean {
    return this.streamMode === "true" && (this.usageMode === "on" || (this.usageMode === "auto" && !this.omitStreamOptions));
  }

  currentNegotiated(): NegotiatedChatParams {
    const { useMaxCompletionTokens, streamMode, omitEffort, activeEffort } = this;
    const out: NegotiatedChatParams = { useMaxCompletionTokens, streamMode, omitEffort };
    if (!omitEffort && activeEffort !== undefined) out.effort = activeEffort;
    if (this.omitStreamOptions) out.omitStreamOptions = true;
    return out;
  }

  enrichProtocolError(error: ProtocolError): void {
    error.negotiated = this.currentNegotiated();
  }

  makeBody(): string {
    const { opts, streamMode, tools, activeEffort, useMaxCompletionTokens } = this;
    const body: Record<string, unknown> = {
      model: opts.model,
      messages: chatMessages(opts),
    };
    if (streamMode === "true") body.stream = true;
    else if (streamMode === "false") body.stream = false;
    if (opts.maxOutputTokens !== undefined && opts.maxOutputTokens > 0) {
      if (useMaxCompletionTokens) body.max_completion_tokens = opts.maxOutputTokens;
      else body.max_tokens = opts.maxOutputTokens;
    }
    if (tools.length > 0) {
      body.tools = tools;
      body.tool_choice = opts.toolChoice ?? "auto";
    }
    if (activeEffort !== undefined) {
      body.reasoning_effort = activeEffort;
    }
    if (this.usedStreamOptions) {
      body.stream_options = { include_usage: true };
    }
    return JSON.stringify(body);
  }

  private readonly strategies = [
    this.retryTokenParameter,
    this.retryStreamOptions,
    this.retryStreamMode,
    this.retryEffort,
  ];

  applyFallback(status: number, error: string): boolean {
    return this.strategies.some((strategy) => strategy.call(this, status, error));
  }

  private retryTokenParameter(status: number, error: string): boolean {
    const { maxOutputTokens } = this.opts;
    if (maxOutputTokens === undefined || !(maxOutputTokens > 0) || this.useMaxCompletionTokens) return false;
    if (!isMaxTokensUnsupportedError(status, error)) return false;
    this.useMaxCompletionTokens = true;
    return true;
  }

  private retryStreamOptions(status: number, error: string): boolean {
    if (!this.usedStreamOptions || this.usageMode !== "auto" || !isStreamOptionsUnsupportedError(status, error)) return false;
    this.omitStreamOptions = true;
    return true;
  }

  private retryStreamMode(status: number, error: string): boolean {
    if (this.streamMode === "omit") return false;
    const next = classifyStreamUnsupportedError(status, error, this.streamMode === "false");
    if (next === null || (this.streamMode === "false" && next !== "omit")) return false;
    this.streamMode = next;
    return true;
  }

  private retryEffort(status: number, error: string): boolean {
    if (!this.allowEffortFallback) return false;
    const next = nextEffortFallback(this.activeEffort, status, error);
    if (next === null) return false;
    this.activeEffort = next;
    this.omitEffort = next === undefined;
    return true;
  }
}

export async function callChatCompletions(opts: ChatRequestOptions, transport = defaultTransport): Promise<ChatCompletionResult> {
  const apiKey = opts.apiKey ?? "";
  const redact = opts.redact ?? buildRedactor(apiKey === "" ? [] : [apiKey]);
  const parsedEndpoint = transport.validateV3Endpoint(opts.endpoint, apiKey !== "");
  const url = transport.joinEndpointPath(parsedEndpoint, "chat/completions");
  const headers = buildHeaders(apiKey, parsedEndpoint, opts.sessionId);
  const tools = opts.tools ?? [];
  const usageMode: StreamUsageMode = opts.streamOptionsUsage ?? "auto";
  const allowEffortFallback = opts.allowEffortFallback ?? true;
  const negotiation = new ChatRequestNegotiator(opts, tools, usageMode, allowEffortFallback);

  return executeNegotiatedRequest<ChatCompletionResult>({
    transport,
    url,
    headers,
    redact,
    maxBodyBytes: MAX_BODY_BYTES,
    signal: opts.signal,
    deadlineMs: opts.deadlineMs,
    idleTimeoutMs: opts.idleTimeoutMs,
    onProgress: opts.onProgress,
    negotiator: negotiation,
    malformedJsonMessage: "malformed JSON in chat completion response",
    emptySseBodyMessage: "empty response body for SSE stream",
    extractJsonUsage: (parsed) => (isPlainObject(parsed) ? normalizeUsage(parsed.usage) : null),
    decodeJson: (parsed, mode) => ({
      mode,
      ...parseNonStreamChatJson(parsed, redact),
      rawSse: "",
      usedStreamOptions: negotiation.usedStreamOptions,
      negotiated: negotiation.currentNegotiated(),
    }),
    decodeSse: async (body, onProgress) => ({
      mode: "stream" as const,
      ...(await parseChatSseStream(body, { redact, onProgress })),
      usedStreamOptions: negotiation.usedStreamOptions,
      negotiated: negotiation.currentNegotiated(),
    }),
  });
}
