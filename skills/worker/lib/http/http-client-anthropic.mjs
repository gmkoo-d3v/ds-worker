import { buildRedactor } from "../config/config.mjs";
import { MAX_BODY_BYTES, ProtocolError, } from "./http-sse-usage.mjs";
import { classifyStreamUnsupportedError, isPlainObject, nextAnthropicEffortFallback, parseAnthropicMaxTokensCapError, } from "./http-client-parameters.mjs";
import { HttpClientError, defaultTransport } from "./http-client-transport.mjs";
import { ANTHROPIC_API_VERSION, buildAnthropicHeaders, convertMessagesToAnthropic, convertToolsToAnthropic, mapAnthropicEffort, mapAnthropicStopReason, normalizeAnthropicUsage, parseAnthropicMessageJson, } from "./http-client-anthropic-codec.mjs";
import { parseAnthropicSseStream } from "./http-client-anthropic-sse.mjs";
export { ANTHROPIC_API_VERSION, buildAnthropicHeaders, convertMessagesToAnthropic, convertToolsToAnthropic, mapAnthropicEffort, mapAnthropicStopReason, normalizeAnthropicUsage, parseAnthropicMessageJson, parseAnthropicSseStream, };
const DEFAULT_ANTHROPIC_MAX_TOKENS = 8192;
export async function callAnthropicMessages(opts, transport = defaultTransport) {
    const { validateV3Endpoint, joinEndpointPath, readBoundedText, makeTimeoutController } = transport;
    const apiKey = opts.apiKey ?? "";
    const redact = opts.redact ?? buildRedactor(apiKey === "" ? [] : [apiKey]);
    const parsedEndpoint = validateV3Endpoint(opts.endpoint, apiKey !== "");
    const url = joinEndpointPath(parsedEndpoint, "messages");
    const headers = buildAnthropicHeaders(apiKey);
    const tools = opts.tools ?? [];
    const allowEffortFallback = opts.allowEffortFallback ?? true;
    const converted = convertMessagesToAnthropic(opts.messages);
    const anthropicTools = tools.length > 0 ? convertToolsToAnthropic(tools) : [];
    const tc = makeTimeoutController(opts.signal, opts.deadlineMs, opts.idleTimeoutMs);
    const neg = opts.negotiated;
    let streamMode = neg?.streamMode ?? "true";
    let omitEffort = neg?.omitEffort === true;
    let activeEffort = omitEffort
        ? undefined
        : mapAnthropicEffort(neg?.effort !== undefined ? neg.effort : opts.effort);
    let activeMaxTokens = opts.maxOutputTokens !== undefined && opts.maxOutputTokens > 0
        ? opts.maxOutputTokens
        : DEFAULT_ANTHROPIC_MAX_TOKENS;
    let maxTokensCap = neg?.maxTokensCap;
    if (maxTokensCap !== undefined)
        activeMaxTokens = Math.min(activeMaxTokens, maxTokensCap);
    let maxTokensRetried = false;
    const currentNegotiated = () => {
        const out = { streamMode, omitEffort };
        if (maxTokensCap !== undefined)
            out.maxTokensCap = maxTokensCap;
        if (!omitEffort && activeEffort !== undefined)
            out.effort = activeEffort;
        return out;
    };
    const makeBody = () => {
        const body = {
            model: opts.model,
            max_tokens: activeMaxTokens,
            messages: converted.messages,
        };
        if (converted.system !== undefined)
            body.system = converted.system;
        if (streamMode === "true")
            body.stream = true;
        else if (streamMode === "false")
            body.stream = false;
        if (anthropicTools.length > 0) {
            body.tools = anthropicTools;
            if (opts.toolChoice === "none") {
                body.tool_choice = { type: "none" };
            }
        }
        if (activeEffort !== undefined) {
            body.output_config = { effort: activeEffort };
        }
        return JSON.stringify(body);
    };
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
                if (!maxTokensRetried) {
                    const capLimit = parseAnthropicMaxTokensCapError(res.status, errText, activeMaxTokens);
                    if (capLimit !== null) {
                        maxTokensCap = activeMaxTokens = capLimit;
                        maxTokensRetried = true;
                        continue;
                    }
                }
                if (allowEffortFallback && activeEffort !== undefined) {
                    const nextEffort = nextAnthropicEffortFallback(activeEffort, res.status, errText);
                    if (nextEffort !== null) {
                        activeEffort = nextEffort;
                        if (nextEffort === undefined)
                            omitEffort = true;
                        continue;
                    }
                }
                if (streamMode !== "omit") {
                    const nextStream = classifyStreamUnsupportedError(res.status, errText, streamMode === "false");
                    if (nextStream !== null && !(streamMode === "false" && nextStream !== "omit")) {
                        streamMode = nextStream;
                        continue;
                    }
                }
                const safeErr = redact(errText).slice(0, 500);
                throw new HttpClientError(`HTTP ${res.status}: ${safeErr || "request failed"}`, { status: res.status });
            }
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
                    throw error;
                }
                let parsed;
                try {
                    parsed = JSON.parse(text);
                }
                catch {
                    throw new ProtocolError("malformed JSON in anthropic messages response");
                }
                try {
                    const result = parseAnthropicMessageJson(parsed, redact);
                    return {
                        ...result,
                        mode: streamMode === "true" ? "json" : "fallback",
                        appliedMaxTokens: activeMaxTokens,
                        negotiated: currentNegotiated(),
                    };
                }
                catch (error) {
                    if (error instanceof ProtocolError) {
                        if (isPlainObject(parsed))
                            error.usage = normalizeAnthropicUsage(parsed.usage);
                    }
                    throw error;
                }
            }
            if (res.body === null) {
                throw new ProtocolError("empty response body for anthropic SSE stream");
            }
            try {
                const parsed = await parseAnthropicSseStream(res.body, {
                    redact,
                    onProgress: () => {
                        tc.touch();
                        opts.onProgress?.();
                    },
                });
                return { ...parsed, appliedMaxTokens: activeMaxTokens, negotiated: currentNegotiated() };
            }
            catch (error) {
                const why = tc.abortReason();
                if (why !== null)
                    throw new HttpClientError(`request aborted (${why})`, { abortReason: why });
                throw error;
            }
        }
    }
    catch (error) {
        if (error instanceof ProtocolError) {
            error.appliedMaxTokens = activeMaxTokens;
            error.negotiated = currentNegotiated();
        }
        throw error;
    }
    finally {
        tc.dispose();
    }
}
