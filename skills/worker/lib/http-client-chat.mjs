import { buildRedactor } from "./config.mjs";
import { MAX_BODY_BYTES, ProtocolError, normalizeUsage, parseChatSseStream, parseNonStreamChatJson, } from "./http-sse.mjs";
import { classifyStreamUnsupportedError, isMaxTokensUnsupportedError, isPlainObject, isReasoningEffortUnsupportedError, isStreamOptionsUnsupportedError, normalizeRequestEffort, } from "./http-client-parameters.mjs";
import { HttpClientError, buildHeaders, joinEndpointPath, makeTimeoutController, readBoundedText, validateV3Endpoint, } from "./http-client-transport.mjs";
function createChatNegotiation(opts, tools, usageMode, allowEffortFallback) {
    const neg = opts.negotiated;
    let streamMode = neg?.streamMode ?? "true";
    let omitStreamOptions = neg?.omitStreamOptions === true;
    let includeUsage = streamMode === "true" && (usageMode === "on" || (usageMode === "auto" && !omitStreamOptions));
    let retriedStreamOptions = omitStreamOptions;
    let useMaxCompletionTokens = neg?.useMaxCompletionTokens === true;
    let retriedTokenParam = useMaxCompletionTokens;
    let activeEffort;
    let retriedEffortDowngrade = false;
    let retriedEffortOmit = false;
    if (neg?.omitEffort === true) {
        activeEffort = undefined;
        retriedEffortOmit = true;
        retriedEffortDowngrade = true;
    }
    else if (neg?.effort !== undefined) {
        activeEffort = normalizeRequestEffort(neg.effort);
        const origEffort = normalizeRequestEffort(opts.effort)?.toLowerCase();
        if ((origEffort === "max" || origEffort === "xhigh") && activeEffort?.toLowerCase() === "high") {
            retriedEffortDowngrade = true;
        }
    }
    else {
        activeEffort = normalizeRequestEffort(opts.effort);
    }
    const currentNegotiated = () => {
        const out = {
            useMaxCompletionTokens,
            streamMode,
            omitEffort: retriedEffortOmit,
        };
        if (!retriedEffortOmit && activeEffort !== undefined) {
            out.effort = activeEffort;
        }
        if (omitStreamOptions) {
            out.omitStreamOptions = true;
        }
        return out;
    };
    const makeBody = () => {
        const body = {
            model: opts.model,
            messages: opts.messages,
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
            body.tool_choice = "auto";
        }
        if (activeEffort !== undefined) {
            body.reasoning_effort = activeEffort;
        }
        if (streamMode === "true" && includeUsage) {
            body.stream_options = { include_usage: true };
        }
        return JSON.stringify(body);
    };
    const applyFallback = (res, errText) => {
        if (opts.maxOutputTokens !== undefined && opts.maxOutputTokens > 0 && !retriedTokenParam && isMaxTokensUnsupportedError(res.status, errText)) {
            retriedTokenParam = true;
            useMaxCompletionTokens = true;
            return true;
        }
        if (streamMode === "true" && includeUsage && usageMode === "auto" && !retriedStreamOptions && isStreamOptionsUnsupportedError(res.status, errText)) {
            retriedStreamOptions = true;
            omitStreamOptions = true;
            includeUsage = false;
            return true;
        }
        if (streamMode !== "omit") {
            const streamReject = classifyStreamUnsupportedError(res.status, errText, streamMode === "false");
            if (streamMode === "true" && streamReject !== null) {
                streamMode = streamReject;
                includeUsage = false;
                return true;
            }
            if (streamMode === "false" && streamReject === "omit") {
                streamMode = "omit";
                includeUsage = false;
                return true;
            }
        }
        if (allowEffortFallback && activeEffort !== undefined && isReasoningEffortUnsupportedError(res.status, errText)) {
            const lowerEffort = activeEffort.toLowerCase();
            if ((lowerEffort === "max" || lowerEffort === "xhigh") && !retriedEffortDowngrade) {
                retriedEffortDowngrade = true;
                activeEffort = "high";
                return true;
            }
            if (!retriedEffortOmit) {
                retriedEffortOmit = true;
                activeEffort = undefined;
                return true;
            }
        }
        return false;
    };
    return {
        makeBody,
        applyFallback,
        currentNegotiated,
        get streamMode() { return streamMode; },
        get usedStreamOptions() { return streamMode === "true" && includeUsage; },
    };
}
export async function callChatCompletions(opts) {
    const apiKey = opts.apiKey ?? "";
    const redact = opts.redact ?? buildRedactor(apiKey === "" ? [] : [apiKey]);
    const parsedEndpoint = validateV3Endpoint(opts.endpoint, apiKey !== "");
    const url = joinEndpointPath(parsedEndpoint, "chat/completions");
    const headers = buildHeaders(apiKey, parsedEndpoint, opts.sessionId);
    const tools = opts.tools ?? [];
    const usageMode = opts.streamOptionsUsage ?? "auto";
    const allowEffortFallback = opts.allowEffortFallback ?? true;
    const tc = makeTimeoutController(opts.signal, opts.deadlineMs, opts.idleTimeoutMs);
    const negotiation = createChatNegotiation(opts, tools, usageMode, allowEffortFallback);
    const { makeBody, applyFallback, currentNegotiated } = negotiation;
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
                    body: makeBody(),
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
                if (applyFallback(res, errText))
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
                        error.negotiated = currentNegotiated();
                    throw error;
                }
                let parsed;
                try {
                    parsed = JSON.parse(text);
                }
                catch {
                    const err = new ProtocolError("malformed JSON in chat completion response");
                    err.negotiated = currentNegotiated();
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
                        error.negotiated = currentNegotiated();
                    }
                    throw error;
                }
                return {
                    mode: streamMode === "true" ? "json" : "fallback",
                    ...result,
                    rawSse: "",
                    usedStreamOptions,
                    negotiated: currentNegotiated(),
                };
            }
            if (res.body === null) {
                const err = new ProtocolError("empty response body for SSE stream");
                err.negotiated = currentNegotiated();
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
                    negotiated: currentNegotiated(),
                };
            }
            catch (error) {
                const why = tc.abortReason();
                if (why !== null)
                    throw new HttpClientError(`request aborted (${why})`, { abortReason: why });
                if (error instanceof ProtocolError)
                    error.negotiated = currentNegotiated();
                throw error;
            }
        }
    }
    finally {
        tc.dispose();
    }
}
