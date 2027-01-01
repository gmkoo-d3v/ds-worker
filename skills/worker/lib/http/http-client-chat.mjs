import { buildRedactor } from "../config/config.mjs";
import { MAX_BODY_BYTES, ProtocolError, normalizeUsage, parseChatSseStream, parseNonStreamChatJson, } from "./http-sse.mjs";
import { classifyStreamUnsupportedError, isMaxTokensUnsupportedError, isPlainObject, nextEffortFallback, isStreamOptionsUnsupportedError, normalizeRequestEffort, } from "./http-client-parameters.mjs";
import { HttpClientError, buildHeaders, defaultTransport, } from "./http-client-transport.mjs";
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
    const { validateV3Endpoint, joinEndpointPath, readBoundedText, makeTimeoutController } = transport;
    const apiKey = opts.apiKey ?? "";
    const redact = opts.redact ?? buildRedactor(apiKey === "" ? [] : [apiKey]);
    const parsedEndpoint = validateV3Endpoint(opts.endpoint, apiKey !== "");
    const url = joinEndpointPath(parsedEndpoint, "chat/completions");
    const headers = buildHeaders(apiKey, parsedEndpoint, opts.sessionId);
    const tools = opts.tools ?? [];
    const usageMode = opts.streamOptionsUsage ?? "auto";
    const allowEffortFallback = opts.allowEffortFallback ?? true;
    const tc = makeTimeoutController(opts.signal, opts.deadlineMs, opts.idleTimeoutMs);
    const negotiation = new ChatRequestNegotiator(opts, tools, usageMode, allowEffortFallback);
    try {
        for (;;) {
            if (tc.abortReason() !== null) {
                const why = tc.abortReason();
                throw new HttpClientError(`request aborted (${why})`, { abortReason: why });
            }
            tc.touch();
            let res;
            try {
                res = await fetch(url, {
                    method: "POST",
                    headers,
                    body: negotiation.makeBody(),
                    redirect: "error",
                    signal: tc.signal,
                });
            }
            catch (error) {
                const why = tc.abortReason();
                if (why !== null)
                    throw new HttpClientError(`request aborted (${why})`, { abortReason: why });
                const msg = error instanceof Error ? error.message : String(error);
                throw new HttpClientError(`HTTP request failed: ${redact(msg).slice(0, 500)}`);
            }
            if (!res.ok) {
                let errText = "";
                try {
                    errText = await readBoundedText(res, 64 * 1024);
                }
                catch {
                    const why = tc.abortReason();
                    if (why !== null)
                        throw new HttpClientError(`request aborted (${why})`, { abortReason: why });
                    errText = "";
                }
                const safeErr = redact(errText).slice(0, 500);
                if (negotiation.applyFallback(res.status, errText))
                    continue;
                throw new HttpClientError(`HTTP ${res.status}: ${safeErr || "request failed"}`, { status: res.status });
            }
            const { streamMode, usedStreamOptions } = negotiation;
            const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
            const mediaType = contentType.split(";")[0]?.trim() ?? "";
            const parseAsSse = streamMode === "true"
                ? !contentType.includes("application/json")
                : streamMode === "omit" && mediaType === "text/event-stream";
            if (!parseAsSse) {
                let text;
                try {
                    text = await readBoundedText(res, MAX_BODY_BYTES);
                }
                catch (error) {
                    const why = tc.abortReason();
                    if (why !== null)
                        throw new HttpClientError(`request aborted (${why})`, { abortReason: why });
                    if (error instanceof ProtocolError)
                        error.negotiated = negotiation.currentNegotiated();
                    throw error;
                }
                let parsed;
                try {
                    parsed = JSON.parse(text);
                }
                catch {
                    const err = new ProtocolError("malformed JSON in chat completion response");
                    err.negotiated = negotiation.currentNegotiated();
                    throw err;
                }
                let result;
                try {
                    result = parseNonStreamChatJson(parsed, redact);
                }
                catch (error) {
                    if (error instanceof ProtocolError) {
                        if (isPlainObject(parsed))
                            error.usage = normalizeUsage(parsed.usage);
                        error.negotiated = negotiation.currentNegotiated();
                    }
                    throw error;
                }
                return {
                    mode: streamMode === "true" ? "json" : "fallback",
                    ...result,
                    rawSse: "",
                    usedStreamOptions,
                    negotiated: negotiation.currentNegotiated(),
                };
            }
            if (res.body === null) {
                const err = new ProtocolError("empty response body for SSE stream");
                err.negotiated = negotiation.currentNegotiated();
                throw err;
            }
            try {
                const parsed = await parseChatSseStream(res.body, {
                    redact,
                    onProgress: () => {
                        tc.touch();
                        opts.onProgress?.();
                    },
                });
                return {
                    mode: "stream",
                    ...parsed,
                    usedStreamOptions,
                    negotiated: negotiation.currentNegotiated(),
                };
            }
            catch (error) {
                const why = tc.abortReason();
                if (why !== null)
                    throw new HttpClientError(`request aborted (${why})`, { abortReason: why });
                if (error instanceof ProtocolError)
                    error.negotiated = negotiation.currentNegotiated();
                throw error;
            }
        }
    }
    finally {
        tc.dispose();
    }
}
