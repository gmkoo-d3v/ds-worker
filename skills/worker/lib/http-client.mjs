import { probeModelsImpl } from "./http-models.mjs";
import { joinEndpointPath, makeTimeoutController, readBoundedText, validateV3Endpoint, } from "./http-client-transport.mjs";
export { MAX_PROBE_ALIASES_PER_MODEL, MAX_PROBE_MODELS, MAX_PROBE_MODEL_ID_CHARS, } from "./http-models.mjs";
export { MAX_ARGS_BYTES, MAX_BODY_BYTES, MAX_EVENTS, MAX_LINE_BYTES, ProtocolError, mergeUsage, parseChatSseStream, } from "./http-sse.mjs";
export { HttpClientError, isLoopbackHost, joinEndpointPath, validateV3Endpoint } from "./http-client-transport.mjs";
export { callChatCompletions } from "./http-client-chat.mjs";
export { callResponses, parseResponsesBody } from "./http-client-responses.mjs";
export function describeV3Endpoint(parsed) {
    return `${parsed.scheme} (${parsed.loopback ? "loopback" : "remote"}, port ${parsed.port})`;
}
export async function probeModels(opts) {
    return probeModelsImpl(opts, {
        validateV3Endpoint,
        joinEndpointPath,
        readBoundedText,
        makeTimeoutController,
    });
}
