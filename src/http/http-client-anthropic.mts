import { buildRedactor } from "../config/config.mts";
import {
  MAX_BODY_BYTES,
  type ChatCompletionResult,
  type NegotiatedChatParams,
  type ProtocolError,
} from "./http-sse-usage.mts";
import {
  classifyStreamUnsupportedError,
  isPlainObject,
  nextAnthropicEffortFallback,
  parseAnthropicMaxTokensCapError,
} from "./http-client-parameters.mts";
import {
  defaultTransport,
  executeNegotiatedRequest,
  type NegotiatedRequestState,
} from "./http-client-transport.mts";
import type { ChatRequestOptions } from "./http-client-chat.mts";
import {
  ANTHROPIC_API_VERSION,
  buildAnthropicHeaders,
  convertMessagesToAnthropic,
  convertToolsToAnthropic,
  mapAnthropicEffort,
  mapAnthropicStopReason,
  normalizeAnthropicUsage,
  parseAnthropicMessageJson,
  type AnthropicMessage,
} from "./http-client-anthropic-codec.mts";
import { parseAnthropicSseStream } from "./http-client-anthropic-sse.mts";

export {
  ANTHROPIC_API_VERSION,
  buildAnthropicHeaders,
  convertMessagesToAnthropic,
  convertToolsToAnthropic,
  mapAnthropicEffort,
  mapAnthropicStopReason,
  normalizeAnthropicUsage,
  parseAnthropicMessageJson,
  parseAnthropicSseStream,
};

const DEFAULT_ANTHROPIC_MAX_TOKENS = 8192;

class AnthropicRequestNegotiator implements NegotiatedRequestState {
  streamMode: "true" | "false" | "omit";
  activeMaxTokens: number;
  private readonly model: string;
  private readonly converted: { system?: string; messages: AnthropicMessage[] };
  private readonly anthropicTools: ReturnType<typeof convertToolsToAnthropic>;
  private readonly toolChoice: ChatRequestOptions["toolChoice"];
  private readonly allowEffortFallback: boolean;
  private omitEffort: boolean;
  private activeEffort: "low" | "medium" | "high" | "xhigh" | "max" | undefined;
  private maxTokensCap: number | undefined;
  private maxTokensRetried = false;

  constructor(
    opts: ChatRequestOptions,
    converted: { system?: string; messages: AnthropicMessage[] },
    anthropicTools: ReturnType<typeof convertToolsToAnthropic>,
  ) {
    this.model = opts.model;
    this.converted = converted;
    this.anthropicTools = anthropicTools;
    this.toolChoice = opts.toolChoice;
    this.allowEffortFallback = opts.allowEffortFallback ?? true;

    const neg = opts.negotiated;
    this.streamMode = neg?.streamMode ?? "true";
    this.omitEffort = neg?.omitEffort === true;
    this.activeEffort = this.omitEffort
      ? undefined
      : mapAnthropicEffort(neg?.effort !== undefined ? neg.effort : opts.effort);
    this.activeMaxTokens = opts.maxOutputTokens !== undefined && opts.maxOutputTokens > 0
      ? opts.maxOutputTokens
      : DEFAULT_ANTHROPIC_MAX_TOKENS;
    this.maxTokensCap = neg?.maxTokensCap;
    if (this.maxTokensCap !== undefined) {
      this.activeMaxTokens = Math.min(this.activeMaxTokens, this.maxTokensCap);
    }
  }

  currentNegotiated(): NegotiatedChatParams {
    const out: NegotiatedChatParams = { streamMode: this.streamMode, omitEffort: this.omitEffort };
    if (this.maxTokensCap !== undefined) out.maxTokensCap = this.maxTokensCap;
    if (!this.omitEffort && this.activeEffort !== undefined) out.effort = this.activeEffort;
    return out;
  }

  enrichProtocolError(error: ProtocolError): void {
    error.appliedMaxTokens = this.activeMaxTokens;
    error.negotiated = this.currentNegotiated();
  }

  makeBody(): string {
    const body: Record<string, unknown> = {
      model: this.model,
      max_tokens: this.activeMaxTokens,
      messages: this.converted.messages,
    };
    if (this.converted.system !== undefined) body.system = this.converted.system;
    if (this.streamMode === "true") body.stream = true;
    else if (this.streamMode === "false") body.stream = false;
    if (this.anthropicTools.length > 0) {
      body.tools = this.anthropicTools;
      if (this.toolChoice === "none") {
        body.tool_choice = { type: "none" };
      }
    }
    if (this.activeEffort !== undefined) {
      body.output_config = { effort: this.activeEffort };
    }
    return JSON.stringify(body);
  }

  private readonly strategies = [
    this.retryMaxTokensCap,
    this.retryEffort,
    this.retryStreamMode,
  ];

  applyFallback(status: number, error: string): boolean {
    return this.strategies.some((strategy) => strategy.call(this, status, error));
  }

  private retryMaxTokensCap(status: number, error: string): boolean {
    if (this.maxTokensRetried) return false;
    const capLimit = parseAnthropicMaxTokensCapError(status, error, this.activeMaxTokens);
    if (capLimit === null) return false;
    this.maxTokensCap = this.activeMaxTokens = capLimit;
    this.maxTokensRetried = true;
    return true;
  }

  private retryEffort(status: number, error: string): boolean {
    if (!this.allowEffortFallback || this.activeEffort === undefined) return false;
    const next = nextAnthropicEffortFallback(this.activeEffort, status, error);
    if (next === null) return false;
    this.activeEffort = next;
    if (next === undefined) this.omitEffort = true;
    return true;
  }

  private retryStreamMode(status: number, error: string): boolean {
    if (this.streamMode === "omit") return false;
    const next = classifyStreamUnsupportedError(status, error, this.streamMode === "false");
    if (next === null || (this.streamMode === "false" && next !== "omit")) return false;
    this.streamMode = next;
    return true;
  }
}

export async function callAnthropicMessages(
  opts: ChatRequestOptions,
  transport = defaultTransport,
): Promise<ChatCompletionResult> {
  const apiKey = opts.apiKey ?? "";
  const redact = opts.redact ?? buildRedactor(apiKey === "" ? [] : [apiKey]);
  const parsedEndpoint = transport.validateV3Endpoint(opts.endpoint, apiKey !== "");
  const url = transport.joinEndpointPath(parsedEndpoint, "messages");
  const headers = buildAnthropicHeaders(apiKey);
  const tools = opts.tools ?? [];
  const converted = convertMessagesToAnthropic(opts.messages);
  const anthropicTools = tools.length > 0 ? convertToolsToAnthropic(tools) : [];
  const negotiator = new AnthropicRequestNegotiator(opts, converted, anthropicTools);

  return executeNegotiatedRequest({
    transport,
    url,
    headers,
    redact,
    maxBodyBytes: MAX_BODY_BYTES,
    signal: opts.signal,
    deadlineMs: opts.deadlineMs,
    idleTimeoutMs: opts.idleTimeoutMs,
    onProgress: opts.onProgress,
    negotiator,
    malformedJsonMessage: "malformed JSON in anthropic messages response",
    emptySseBodyMessage: "empty response body for anthropic SSE stream",
    extractJsonUsage: (parsed) => (isPlainObject(parsed) ? normalizeAnthropicUsage(parsed.usage) : null),
    decodeJson: (parsed, mode) => ({
      ...parseAnthropicMessageJson(parsed, redact),
      mode,
      appliedMaxTokens: negotiator.activeMaxTokens,
      negotiated: negotiator.currentNegotiated(),
    }),
    decodeSse: async (body, onProgress) => ({
      ...(await parseAnthropicSseStream(body, { redact, onProgress })),
      appliedMaxTokens: negotiator.activeMaxTokens,
      negotiated: negotiator.currentNegotiated(),
    }),
  });
}
