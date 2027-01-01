import { buildRedactor } from "../config/config.mjs";
import { MAX_BODY_BYTES, ProtocolError, normalizeUsage, parseChatSseStream, parseNonStreamChatJson, } from "./http-sse.mjs";
import { classifyStreamUnsupportedError, isMaxTokensUnsupportedError, isPlainObject, nextEffortFallback, isStreamOptionsUnsupportedError, normalizeRequestEffort, } from "./http-client-parameters.mjs";
import { buildHeaders, defaultTransport, executeNegotiatedRequest, } from "./http-client-transport.mjs";
export function targetsDeepSeek(endpoint, model) {
    const host = new URL(endpoint).hostname.replace(/\.$/, "");
    return host === "api.deepseek.com" || (host === "openrouter.ai" && /^deepseek\/.+/i.test(model));
}
function chatMessages(opts) {
    const replay = targetsDeepSeek(opts.endpoint, opts.model);
    return opts.messages.map((message) => {
        const { role, content } = message;
        if (role === "tool")
            return { role, content, tool_call_id: message.tool_call_id };
        if (role !== "assistant")
            return { role, content };
        const { tool_calls, deepSeekReasoning } = message;
        return {
            role, content, tool_calls,
            ...(replay && tool_calls?.length && deepSeekReasoning !== undefined ? { reasoning_content: deepSeekReasoning } : {}),
        };
    });
}
class ChatRequestNegotiator {
    opts;
    tools;
    usageMode;
    allowEffortFallback;
    omitStreamOptions;
    useMaxCompletionTokens;
    activeEffort;
    omitEffort;
    streamMode;
    constructor(opts, tools, usageMode, allowEffortFallback) {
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
    get usedStreamOptions() {
        return this.streamMode === "true" && (this.usageMode === "on" || (this.usageMode === "auto" && !this.omitStreamOptions));
    }
    currentNegotiated() {
        const { useMaxCompletionTokens, streamMode, omitEffort, activeEffort } = this;
        const out = { useMaxCompletionTokens, streamMode, omitEffort };
        if (!omitEffort && activeEffort !== undefined)
            out.effort = activeEffort;
        if (this.omitStreamOptions)
            out.omitStreamOptions = true;
        return out;
    }
    enrichProtocolError(error) {
        error.negotiated = this.currentNegotiated();
    }
    makeBody() {
        const { opts, streamMode, tools, activeEffort, useMaxCompletionTokens } = this;
        const body = {
            model: opts.model,
            messages: chatMessages(opts),
        };
        if (streamMode === "true")
            body.stream = true;
        else if (streamMode === "false")
            body.stream = false;
        if (opts.maxOutputTokens !== undefined && opts.maxOutputTokens > 0) {
            if (useMaxCompletionTokens)
                body.max_completion_tokens = opts.maxOutputTokens;
            else
                body.max_tokens = opts.maxOutputTokens;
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
    strategies = [
        this.retryTokenParameter,
        this.retryStreamOptions,
        this.retryStreamMode,
        this.retryEffort,
    ];
    applyFallback(status, error) {
        return this.strategies.some((strategy) => strategy.call(this, status, error));
    }
    retryTokenParameter(status, error) {
        const { maxOutputTokens } = this.opts;
        if (maxOutputTokens === undefined || !(maxOutputTokens > 0) || this.useMaxCompletionTokens)
            return false;
        if (!isMaxTokensUnsupportedError(status, error))
            return false;
        this.useMaxCompletionTokens = true;
        return true;
    }
    retryStreamOptions(status, error) {
        if (!this.usedStreamOptions || this.usageMode !== "auto" || !isStreamOptionsUnsupportedError(status, error))
            return false;
        this.omitStreamOptions = true;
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
    retryEffort(status, error) {
        if (!this.allowEffortFallback)
            return false;
        const next = nextEffortFallback(this.activeEffort, status, error);
        if (next === null)
            return false;
        this.activeEffort = next;
        this.omitEffort = next === undefined;
        return true;
    }
}
export async function callChatCompletions(opts, transport = defaultTransport) {
    const apiKey = opts.apiKey ?? "";
    const redact = opts.redact ?? buildRedactor(apiKey === "" ? [] : [apiKey]);
    const parsedEndpoint = transport.validateV3Endpoint(opts.endpoint, apiKey !== "");
    const url = transport.joinEndpointPath(parsedEndpoint, "chat/completions");
    const headers = buildHeaders(apiKey, parsedEndpoint, opts.sessionId);
    const tools = opts.tools ?? [];
    const usageMode = opts.streamOptionsUsage ?? "auto";
    const allowEffortFallback = opts.allowEffortFallback ?? true;
    const negotiation = new ChatRequestNegotiator(opts, tools, usageMode, allowEffortFallback);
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
            mode: "stream",
            ...(await parseChatSseStream(body, { redact, onProgress })),
            usedStreamOptions: negotiation.usedStreamOptions,
            negotiated: negotiation.currentNegotiated(),
        }),
    });
}
