import { probeModelsImpl, type ProbeModelsOptions, type ProbeModelsResult } from "./http-models.mts";
import {
  joinEndpointPath,
  makeTimeoutController,
  readBoundedText,
  validateV3Endpoint,
  type ValidatedEndpoint,
} from "./http-client-transport.mts";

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
export { callChatCompletions, type ChatRequestOptions } from "./http-client-chat.mts";
export { callResponses, parseResponsesBody, type ResponsesRequestOptions, type ResponsesResult } from "./http-client-responses.mts";

export function describeV3Endpoint(parsed: ValidatedEndpoint): string {
  return `${parsed.scheme} (${parsed.loopback ? "loopback" : "remote"}, port ${parsed.port})`;
}

export async function probeModels(opts: ProbeModelsOptions): Promise<ProbeModelsResult> {
  return probeModelsImpl(opts, {
    validateV3Endpoint,
    joinEndpointPath,
    readBoundedText,
    makeTimeoutController,
  });
}
