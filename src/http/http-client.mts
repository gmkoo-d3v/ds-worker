import { probeModelsImpl, type ProbeModelsOptions, type ProbeModelsResult } from "./http-models.mts";
import { defaultTransport, type ValidatedEndpoint } from "./http-client-transport.mts";
import { callChatCompletions as requestChat, type ChatRequestOptions } from "./http-client-chat.mts";
import { callAnthropicMessages as requestAnthropic } from "./http-client-anthropic.mts";
import { callResponses as requestResponses, type ResponsesRequestOptions, type ResponsesResult } from "./http-client-responses.mts";
import type { ChatCompletionResult } from "./http-sse.mts";

export {
  MAX_PROBE_ALIASES_PER_MODEL,
  MAX_PROBE_MODELS,
  MAX_PROBE_MODEL_ID_CHARS,
} from "./http-models.mts";
export type { ProbeModelsOptions, ProbeModelsResult } from "./http-models.mts";
export {
  MAX_ARGS_BYTES,
  MAX_BODY_BYTES,
  MAX_EVENTS,
  MAX_LINE_BYTES,
  ProtocolError,
  mergeUsage,
  parseChatSseStream,
} from "./http-sse.mts";
export type {
  AssembledToolCall,
  ChatCompletionResult,
  ChatMessage,
  NegotiatedChatParams,
  ParseSseOptions,
  ProtocolErrorCode,
  TokenUsage,
  ToolDefinition,
} from "./http-sse.mts";
export { HttpClientError, isLoopbackHost, joinEndpointPath, validateV3Endpoint } from "./http-client-transport.mts";
export type { AbortReason, ValidatedEndpoint } from "./http-client-transport.mts";
export type { ChatRequestOptions } from "./http-client-chat.mts";
export {
  ANTHROPIC_API_VERSION,
  parseAnthropicMessageJson,
  parseAnthropicSseStream,
} from "./http-client-anthropic.mts";
export { parseResponsesBody, type ResponsesRequestOptions, type ResponsesResult } from "./http-client-responses.mts";

export function describeV3Endpoint(parsed: ValidatedEndpoint): string {
  return `${parsed.scheme} (${parsed.loopback ? "loopback" : "remote"}, port ${parsed.port})`;
}

class HttpClient {
  private readonly transport: typeof defaultTransport;

  constructor(transport = defaultTransport) {
    this.transport = transport;
  }

  callChatCompletions(opts: ChatRequestOptions): Promise<ChatCompletionResult> {
    return requestChat(opts, this.transport);
  }

  callAnthropicMessages(opts: ChatRequestOptions): Promise<ChatCompletionResult> {
    return requestAnthropic(opts, this.transport);
  }

  callResponses(opts: ResponsesRequestOptions): Promise<ResponsesResult> {
    return requestResponses(opts, this.transport);
  }

  probeModels(opts: ProbeModelsOptions): Promise<ProbeModelsResult> {
    return probeModelsImpl(opts, this.transport);
  }
}

const client = new HttpClient();

export function callChatCompletions(opts: ChatRequestOptions): Promise<ChatCompletionResult> {
  return client.callChatCompletions(opts);
}

export function callAnthropicMessages(opts: ChatRequestOptions): Promise<ChatCompletionResult> {
  return client.callAnthropicMessages(opts);
}

export function callResponses(opts: ResponsesRequestOptions): Promise<ResponsesResult> {
  return client.callResponses(opts);
}

export async function probeModels(opts: ProbeModelsOptions): Promise<ProbeModelsResult> {
  return client.probeModels(opts);
}
