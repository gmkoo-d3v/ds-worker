import { probeModelsImpl } from "./http-models.mjs";
import { defaultTransport } from "./http-client-transport.mjs";
import { callChatCompletions as requestChat } from "./http-client-chat.mjs";
import { callAnthropicMessages as requestAnthropic } from "./http-client-anthropic.mjs";
import { callResponses as requestResponses } from "./http-client-responses.mjs";
export { MAX_PROBE_ALIASES_PER_MODEL, MAX_PROBE_MODELS, MAX_PROBE_MODEL_ID_CHARS, } from "./http-models.mjs";
export { MAX_ARGS_BYTES, MAX_BODY_BYTES, MAX_EVENTS, MAX_LINE_BYTES, ProtocolError, mergeUsage, parseChatSseStream, } from "./http-sse.mjs";
export { HttpClientError, isLoopbackHost, joinEndpointPath, validateV3Endpoint } from "./http-client-transport.mjs";
export { ANTHROPIC_API_VERSION, parseAnthropicMessageJson, parseAnthropicSseStream, } from "./http-client-anthropic.mjs";
export { parseResponsesBody } from "./http-client-responses.mjs";
export function describeV3Endpoint(parsed) {
    return `${parsed.scheme} (${parsed.loopback ? "loopback" : "remote"}, port ${parsed.port})`;
}
class HttpClient {
    transport;
    constructor(transport = defaultTransport) {
        this.transport = transport;
    }
    callChatCompletions(opts) {
        return requestChat(opts, this.transport);
    }
    callAnthropicMessages(opts) {
        return requestAnthropic(opts, this.transport);
    }
    callResponses(opts) {
        return requestResponses(opts, this.transport);
    }
    probeModels(opts) {
        return probeModelsImpl(opts, this.transport);
    }
}
const client = new HttpClient();
export function callChatCompletions(opts) {
    return client.callChatCompletions(opts);
}
export function callAnthropicMessages(opts) {
    return client.callAnthropicMessages(opts);
}
export function callResponses(opts) {
    return client.callResponses(opts);
}
export async function probeModels(opts) {
    return client.probeModels(opts);
}
