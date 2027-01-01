import { buildRedactor } from "../config/config.mjs";
import { MAX_BODY_BYTES, } from "./http-sse-usage.mjs";
import { classifyStreamUnsupportedError, isPlainObject, nextAnthropicEffortFallback, parseAnthropicMaxTokensCapError, } from "./http-client-parameters.mjs";
import { defaultTransport, executeNegotiatedRequest, } from "./http-client-transport.mjs";
import { ANTHROPIC_API_VERSION, buildAnthropicHeaders, convertMessagesToAnthropic, convertToolsToAnthropic, mapAnthropicEffort, mapAnthropicStopReason, normalizeAnthropicUsage, parseAnthropicMessageJson, } from "./http-client-anthropic-codec.mjs";
import { parseAnthropicSseStream } from "./http-client-anthropic-sse.mjs";
export { ANTHROPIC_API_VERSION, buildAnthropicHeaders, convertMessagesToAnthropic, convertToolsToAnthropic, mapAnthropicEffort, mapAnthropicStopReason, normalizeAnthropicUsage, parseAnthropicMessageJson, parseAnthropicSseStream, };
const DEFAULT_ANTHROPIC_MAX_TOKENS = 8192;
class AnthropicRequestNegotiator {
    streamMode;
    activeMaxTokens;
    model;
    converted;
    anthropicTools;
    toolChoice;
    allowEffortFallback;
    omitEffort;
    activeEffort;
    maxTokensCap;
    maxTokensRetried = false;
    constructor(opts, converted, anthropicTools) {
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
    currentNegotiated() {
        const out = { streamMode: this.streamMode, omitEffort: this.omitEffort };
        if (this.maxTokensCap !== undefined)
            out.maxTokensCap = this.maxTokensCap;
        if (!this.omitEffort && this.activeEffort !== undefined)
            out.effort = this.activeEffort;
        return out;
    }
    enrichProtocolError(error) {
        error.appliedMaxTokens = this.activeMaxTokens;
        error.negotiated = this.currentNegotiated();
    }
    makeBody() {
        const body = {
            model: this.model,
            max_tokens: this.activeMaxTokens,
            messages: this.converted.messages,
        };
        if (this.converted.system !== undefined)
            body.system = this.converted.system;
        if (this.streamMode === "true")
            body.stream = true;
        else if (this.streamMode === "false")
            body.stream = false;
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
    strategies = [
        this.retryMaxTokensCap,
        this.retryEffort,
        this.retryStreamMode,
    ];
    applyFallback(status, error) {
        return this.strategies.some((strategy) => strategy.call(this, status, error));
    }
    retryMaxTokensCap(status, error) {
        if (this.maxTokensRetried)
            return false;
        const capLimit = parseAnthropicMaxTokensCapError(status, error, this.activeMaxTokens);
        if (capLimit === null)
            return false;
        this.maxTokensCap = this.activeMaxTokens = capLimit;
        this.maxTokensRetried = true;
        return true;
    }
    retryEffort(status, error) {
        if (!this.allowEffortFallback || this.activeEffort === undefined)
            return false;
        const next = nextAnthropicEffortFallback(this.activeEffort, status, error);
        if (next === null)
            return false;
        this.activeEffort = next;
        if (next === undefined)
            this.omitEffort = true;
        return true;
    }
    retryStreamMode(status, error) {
        if (this.streamMode === "omit")
            return false;
        const next = classifyStreamUnsupportedError(status, error, this.streamMode === "false");
        if (next === null || (this.streamMode === "false" && next !== "omit"))
            return false;
        this.streamMode = next;
        return true;
    }
}
export async function callAnthropicMessages(opts, transport = defaultTransport) {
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
