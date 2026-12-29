import { buildRedactor } from "./config.mjs";
import { MAX_PROBE_ALIASES_PER_MODEL, MAX_PROBE_MODELS, MAX_PROBE_MODEL_ID_CHARS, probeModelsImpl, } from "./http-models.mjs";
import { MAX_ARGS_BYTES, MAX_BODY_BYTES, MAX_EVENTS, MAX_LINE_BYTES, ProtocolError, mergeUsage, normalizeUsage, parseChatSseStream, parseNonStreamChatJson, } from "./http-sse.mjs";
export { MAX_ARGS_BYTES, MAX_BODY_BYTES, MAX_EVENTS, MAX_LINE_BYTES, MAX_PROBE_ALIASES_PER_MODEL, MAX_PROBE_MODELS, MAX_PROBE_MODEL_ID_CHARS, ProtocolError, mergeUsage, parseChatSseStream, };
export class HttpClientError extends Error {
    status;
    abortReason;
    constructor(message, opts = {}) {
        super(message);
        this.name = "HttpClientError";
        this.status = opts.status ?? null;
        this.abortReason = opts.abortReason ?? null;
    }
}
const CTRL_RE = /[\r\n\0]/;
const IPV4_LOOPBACK_RE = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const SENSITIVE_QUERY_KEYS = new Set([
    "api_key",
    "api-key",
    "apikey",
    "key",
    "token",
    "access_token",
    "access-token",
    "x-api-key",
    "authorization",
    "auth",
    "password",
    "credential",
    "secret",
    "sig",
]);
function isPlainObject(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}
export function isLoopbackHost(hostname) {
    const lower = hostname.toLowerCase();
    if (lower === "localhost" || lower === "[::1]" || lower === "::1")
        return true;
    return IPV4_LOOPBACK_RE.test(lower);
}
export function validateV3Endpoint(raw, hasApiKey) {
    if (raw === "" || CTRL_RE.test(raw)) {
        throw new HttpClientError("model endpoint must be a valid http:// or https:// URL without control characters");
    }
    let url;
    try {
        url = new URL(raw);
    }
    catch {
        throw new HttpClientError("model endpoint must be a valid http:// or https:// URL");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new HttpClientError("model endpoint protocol must be http:// or https://");
    }
    if (url.hostname === "" || url.port === "0") {
        throw new HttpClientError("model endpoint must have a valid host and port");
    }
    if (url.username !== "" || url.password !== "") {
        throw new HttpClientError("model endpoint must not contain userinfo");
    }
    for (const key of url.searchParams.keys()) {
        if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
            throw new HttpClientError(`model endpoint query parameter '${key}' is forbidden`);
        }
    }
    const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new HttpClientError("model endpoint must have a valid port");
    }
    const loopback = isLoopbackHost(url.hostname);
    if (hasApiKey && url.protocol === "http:" && !loopback) {
        throw new HttpClientError("refusing to send API key over non-loopback http://");
    }
    url.hash = "";
    return { url, scheme: url.protocol === "https:" ? "https" : "http", loopback, port };
}
export function joinEndpointPath(parsed, suffix) {
    const target = new URL(parsed.url.href);
    target.hash = "";
    const base = target.pathname.replace(/\/+$/, "");
    target.pathname = `${base}/${suffix.replace(/^\/+/, "")}`;
    return target.href;
}
export function describeV3Endpoint(parsed) {
    return `${parsed.scheme} (${parsed.loopback ? "loopback" : "remote"}, port ${parsed.port})`;
}
function buildHeaders(apiKey, parsedEndpoint, sessionId) {
    const headers = { "Content-Type": "application/json" };
    if (apiKey !== "") {
        if (CTRL_RE.test(apiKey)) {
            throw new HttpClientError("API key must not contain CR, LF, or NUL");
        }
        headers.Authorization = `Bearer ${apiKey}`;
    }
    if (sessionId !== undefined && sessionId !== "") {
        if (CTRL_RE.test(sessionId) || sessionId.length > 256) {
            throw new HttpClientError("session ID must be <= 256 chars without CR, LF, or NUL");
        }
        const host = parsedEndpoint?.url.hostname.toLowerCase() ?? "";
        if (host === "api.commandcode.ai") {
            headers["CommandCode-Session-Id"] = sessionId;
        }
        else if (host === "api.fireworks.ai" || host === "us.api.fireworks.ai") {
            headers["x-fireworks-session-id"] = sessionId;
        }
    }
    return headers;
}
const LOC_PREFIXES = new Set(["body", "query", "header", "path"]);
const UNSUPPORTED_PARAM_REASON_RE = /\b(?:unknown(?:_parameter|_field|_argument)?|unrecognized(?:_parameter|_argument)?|unsupported(?:_parameter|_field|_argument)?|unexpected|extra_forbidden|extra\s+inputs?(?:\s+(?:is|are)\s+not\s+(?:permitted|allowed))?|not\s+(?:a\s+)?(?:supported|allowed|permitted|recognized|accepted)|disallowed|forbidden|does\s+not\s+support|doesn'?t\s+support|cannot\s+use)\b/i;
const STREAM_REJECT_REASON_RE = /\b(?:must\s+be\s+false|only\s+false|should\s+be\s+false|false\s+is\s+supported|disabled|unsupported_value)\b/i;
const EFFORT_TARGETS = [
    "reasoning_effort",
    "reasoning.effort",
    "reasoning",
    "effort",
];
const EFFORT_REASON_WORDS = String.raw `(?:unknown(?:_parameter|_field|_argument)?|unrecognized(?:_parameter|_argument)?|unsupported(?:_parameter|_field|_argument|_value)?|unexpected|invalid(?:_value)?|disallowed|forbidden|extra_forbidden|extra\s+inputs?(?:\s+(?:is|are)\s+not\s+(?:permitted|allowed))?|not\s+(?:a\s+)?(?:supported|allowed|permitted|valid|recognized|accepted)|cannot\s+use|does\s+not\s+support|doesn'?t\s+support|rejected|must\s+be|expected|should\s+be|one\s+of|supported\s+values|literal_error|value_error|enum)`;
const EFFORT_REASON_RE = new RegExp(String.raw `\b${EFFORT_REASON_WORDS}\b`, "i");
function parseHttpErrorBody(bodyText) {
    try {
        const parsed = JSON.parse(bodyText);
        if (isPlainObject(parsed)) {
            const details = [];
            if (Array.isArray(parsed.detail)) {
                for (const entry of parsed.detail) {
                    if (typeof entry === "string") {
                        if (entry !== "")
                            details.push({ type: "", loc: [], msg: entry, raw: entry });
                        continue;
                    }
                    if (!isPlainObject(entry))
                        continue;
                    const type = typeof entry.type === "string" ? entry.type : "";
                    const loc = Array.isArray(entry.loc)
                        ? entry.loc.filter((v) => typeof v === "string" || typeof v === "number").map(String)
                        : [];
                    const msg = typeof entry.msg === "string" ? entry.msg : "";
                    const raw = [type, loc.join("."), msg].filter(Boolean).join(" ");
                    if (raw !== "")
                        details.push({ type, loc, msg, raw });
                }
            }
            if (isPlainObject(parsed.error)) {
                const message = typeof parsed.error.message === "string" ? parsed.error.message : "";
                const param = typeof parsed.error.param === "string" && parsed.error.param.trim() !== ""
                    ? parsed.error.param.trim()
                    : null;
                const code = typeof parsed.error.code === "string" ? parsed.error.code : "";
                const type = typeof parsed.error.type === "string" ? parsed.error.type : "";
                return { message, param, code, type, details };
            }
            if (typeof parsed.error === "string") {
                return { message: parsed.error, param: null, code: "", type: "", details };
            }
            if (typeof parsed.message === "string") {
                return { message: parsed.message, param: null, code: "", type: "", details };
            }
            if (typeof parsed.detail === "string") {
                return { message: parsed.detail, param: null, code: "", type: "", details };
            }
            if (details.length > 0) {
                return {
                    message: details.map((d) => d.raw).join("; "),
                    param: null,
                    code: "",
                    type: "",
                    details,
                };
            }
        }
    }
    catch {
        // Non-JSON body; inspect raw text
    }
    return { message: bodyText, param: null, code: "", type: "", details: [] };
}
function matchesStructuredPath(rawParts, targets) {
    const cleaned = rawParts.map((p) => p.trim().toLowerCase()).filter((p) => p !== "");
    const norm = cleaned.length > 1 && LOC_PREFIXES.has(cleaned[0]) ? cleaned.slice(1) : cleaned;
    if (norm.length === 0)
        return false;
    const joined = norm.join(".");
    for (const target of targets) {
        if (joined === target.toLowerCase())
            return true;
    }
    return false;
}
const PARAM_END_BOUNDARY = String.raw `(?![a-z0-9_-]|\.[a-z0-9_-])`;
const UNKNOWN_FIELD_REASON_RE = /\b(?:extra_forbidden|extra\s+inputs?(?:\s+(?:is|are)\s+not\s+(?:permitted|allowed))?|unknown(?:_(?:parameter|field|argument|key))?|unrecognized(?:_(?:parameter|field|argument|key))?|unexpected(?:_(?:parameter|field|argument|key))?|additional\s+propert(?:y|ies)\s+(?:is|are)\s+not\s+(?:allowed|permitted))\b/i;
function escapeRegex(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function isUnknownFieldReason(reason) {
    if (STREAM_REJECT_REASON_RE.test(reason))
        return false;
    if (/\b(?:unknown|unrecognized|unexpected)\s+value\b/i.test(reason))
        return false;
    return UNKNOWN_FIELD_REASON_RE.test(reason);
}
function matchesUnsupportedParamMessage(rawMessage, names) {
    const message = rawMessage.replace(/["'`]/g, "");
    const escaped = [...names].sort((a, b) => b.length - a.length).map(escapeRegex);
    const param = String.raw `(?<![a-z0-9_.-])(?:${escaped.join("|")})${PARAM_END_BOUNDARY}`;
    const listPrefix = String.raw `(?:\s*:\s*(?:[a-z0-9_.-]{1,64}\s*,\s*){0,6}|\s+(?:is\s+|are\s+)?)`;
    const before = String.raw `\b(?:unknown|unrecognized|unsupported|unexpected|disallowed|forbidden|extra_forbidden|extra)\b(?:\s+(?:request\s+)?(?:parameter|argument|field|option|input|key)s?\b)?${listPrefix}${param}`;
    const extraInputs = String.raw `\bextra\s+inputs?\s+(?:is|are)\s+not\s+(?:permitted|allowed)${listPrefix}${param}`;
    const doesNotSupport = String.raw `\b(?:does\s+not|doesn'?t)\s+support\s+(?:(?:the\s+)?(?:parameter|argument|field|option)s?\s*:?\s*)?${param}`;
    const after = String.raw `${param}\s+(?:(?:parameter|argument|field|option)\s+)?(?:(?:is|was)\s+)?(?:not\s+(?:a\s+)?(?:supported|allowed|permitted|recognized|accepted)|unsupported|unknown|unrecognized|disallowed|forbidden|extra_forbidden)\b`;
    return new RegExp(`${before}|${extraInputs}|${doesNotSupport}|${after}`, "i").test(message);
}
function isStreamRejectReason(reason) {
    return UNSUPPORTED_PARAM_REASON_RE.test(reason) || STREAM_REJECT_REASON_RE.test(reason);
}
function matchesStreamUnknownFieldMessage(rawMessage) {
    if (/(stream_options|include_usage)/i.test(rawMessage))
        return false;
    if (STREAM_REJECT_REASON_RE.test(rawMessage))
        return false;
    const message = rawMessage.replace(/["'`]/g, "");
    const param = String.raw `(?<![a-z0-9_.-])stream${PARAM_END_BOUNDARY}`;
    const listPrefix = String.raw `(?:\s*:\s*(?:[a-z0-9_.-]{1,64}\s*,\s*){0,6}|\s+(?:is\s+|are\s+)?)`;
    const before = String.raw `\b(?:unknown|unrecognized|unexpected|extra_forbidden|extra)\b(?:\s+(?:request\s+)?(?:parameter|argument|field|option|input|key|propert(?:y|ies))s?\b)?${listPrefix}${param}`;
    const extraInputs = String.raw `\bextra\s+inputs?\s+(?:is|are)\s+not\s+(?:permitted|allowed)${listPrefix}${param}`;
    const after = String.raw `${param}\s+(?:(?:parameter|argument|field|option|key|property)\s+)?(?:(?:is|was)\s+)?(?:unknown|unrecognized|unexpected|extra_forbidden|not\s+(?:a\s+)?(?:recognized|expected)\s+(?:parameter|argument|field|option|key|property))\b`;
    return new RegExp(`${before}|${extraInputs}|${after}`, "i").test(message);
}
function matchesStreamUnsupportedMessage(msg) {
    if (/(stream_options|include_usage)/i.test(msg))
        return false;
    if (matchesUnsupportedParamMessage(msg, ["stream", "streaming"]))
        return true;
    return new RegExp(String.raw `\bstream(?:ing)?${PARAM_END_BOUNDARY}[^.:\n]{0,40}\b(?:unsupport|not\s+support|disallowed|must\s+be\s+false|only\s+false|should\s+be\s+false|disabled)\w*`
        + String.raw `|\b(?:unsupport|not\s+support|disabled)\w*[^.:\n]{0,30}\bstream(?:ing)?${PARAM_END_BOUNDARY}`, "i").test(msg);
}
function classifyStreamUnsupportedError(status, bodyText, alreadyFalse = false) {
    if (status !== 400 && status !== 422)
        return null;
    const err = parseHttpErrorBody(bodyText);
    const paramLevelReject = (reason) => isUnknownFieldReason(reason)
        || (alreadyFalse && UNSUPPORTED_PARAM_REASON_RE.test(reason) && !STREAM_REJECT_REASON_RE.test(reason));
    if (err.param !== null) {
        if (!matchesStructuredPath(err.param.split("."), ["stream"]))
            return null;
        const reason = `${err.code} ${err.type} ${err.message}`;
        if (paramLevelReject(reason))
            return "omit";
        return isStreamRejectReason(reason) ? "false" : null;
    }
    if (err.details.length > 0) {
        let sawLoc = false;
        let fallback = null;
        for (const d of err.details) {
            if (d.loc.length > 0) {
                sawLoc = true;
                if (matchesStructuredPath(d.loc, ["stream"])) {
                    const reason = `${d.type} ${d.msg}`;
                    if (paramLevelReject(reason))
                        return "omit";
                    if (isStreamRejectReason(reason))
                        fallback = "false";
                }
            }
            else {
                if (matchesStreamUnknownFieldMessage(d.raw))
                    return "omit";
                if (alreadyFalse && !STREAM_REJECT_REASON_RE.test(d.raw) && matchesUnsupportedParamMessage(d.raw, ["stream"]))
                    return "omit";
                if (matchesStreamUnsupportedMessage(d.raw))
                    fallback = "false";
            }
        }
        if (fallback !== null)
            return fallback;
        if (sawLoc)
            return null;
    }
    if (matchesStreamUnknownFieldMessage(err.message))
        return "omit";
    if (alreadyFalse && !STREAM_REJECT_REASON_RE.test(err.message) && matchesUnsupportedParamMessage(err.message, ["stream"]))
        return "omit";
    return matchesStreamUnsupportedMessage(err.message) ? "false" : null;
}
function unsupportedParameter(status, bodyText, targets, messageNames = targets) {
    if (status !== 400 && status !== 422)
        return false;
    const err = parseHttpErrorBody(bodyText);
    if (err.param !== null) {
        if (!matchesStructuredPath(err.param.split("."), targets))
            return false;
        return UNSUPPORTED_PARAM_REASON_RE.test(`${err.code} ${err.type} ${err.message}`);
    }
    if (err.details.length > 0) {
        let sawLoc = false;
        for (const d of err.details) {
            if (d.loc.length > 0) {
                sawLoc = true;
                if (matchesStructuredPath(d.loc, targets) && UNSUPPORTED_PARAM_REASON_RE.test(`${d.type} ${d.msg}`)) {
                    return true;
                }
            }
            else if (matchesUnsupportedParamMessage(d.raw, messageNames)) {
                return true;
            }
        }
        if (sawLoc)
            return false;
    }
    return matchesUnsupportedParamMessage(err.message, messageNames);
}
function isStreamOptionsUnsupportedError(status, bodyText) {
    return unsupportedParameter(status, bodyText, ["stream_options.include_usage", "stream_options", "include_usage"]);
}
async function readBoundedText(res, maxBytes) {
    if (res.body === null)
        return "";
    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const parts = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            total += value.byteLength;
            if (total > maxBytes)
                throw new ProtocolError(`HTTP response exceeded ${maxBytes} bytes`);
            try {
                parts.push(decoder.decode(value, { stream: true }));
            }
            catch {
                throw new ProtocolError("invalid UTF-8 in HTTP response");
            }
        }
        try {
            parts.push(decoder.decode());
        }
        catch {
            throw new ProtocolError("invalid UTF-8 at end of HTTP response");
        }
        return parts.join("");
    }
    catch (error) {
        await reader.cancel().catch(() => { });
        throw error;
    }
}
function makeTimeoutController(parent, deadlineMs, idleTimeoutMs) {
    const controller = new AbortController();
    let reason = null;
    let deadlineTimer;
    let idleTimer;
    const fire = (why) => {
        if (reason !== null)
            return;
        reason = why;
        controller.abort(why);
    };
    const onParentAbort = () => fire("interrupted");
    if (parent !== undefined) {
        if (parent.aborted)
            fire("interrupted");
        else
            parent.addEventListener("abort", onParentAbort, { once: true });
    }
    const armDeadline = () => {
        if (deadlineMs === undefined || !Number.isFinite(deadlineMs))
            return;
        const left = deadlineMs - performance.now();
        if (left <= 0) {
            fire("max-runtime");
            return;
        }
        const wait = Math.min(Math.ceil(left), 2_147_483_647);
        deadlineTimer = setTimeout(() => {
            if (performance.now() >= deadlineMs)
                fire("max-runtime");
            else
                armDeadline();
        }, wait);
        deadlineTimer.unref();
    };
    armDeadline();
    let idleDeadlineMs;
    const armIdle = () => {
        if (idleTimer !== undefined) {
            clearTimeout(idleTimer);
            idleTimer = undefined;
        }
        if (idleDeadlineMs === undefined || !Number.isFinite(idleDeadlineMs) || reason !== null)
            return;
        const left = idleDeadlineMs - performance.now();
        if (left <= 0) {
            fire("idle");
            return;
        }
        const wait = Math.min(Math.ceil(left), 2_147_483_647);
        idleTimer = setTimeout(() => {
            idleTimer = undefined;
            if (reason !== null || idleDeadlineMs === undefined)
                return;
            if (performance.now() >= idleDeadlineMs)
                fire("idle");
            else
                armIdle();
        }, wait);
        idleTimer.unref?.();
    };
    const touch = () => {
        if (idleTimer !== undefined) {
            clearTimeout(idleTimer);
            idleTimer = undefined;
        }
        if (idleTimeoutMs === undefined || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0 || reason !== null) {
            idleDeadlineMs = undefined;
            return;
        }
        idleDeadlineMs = performance.now() + idleTimeoutMs;
        armIdle();
    };
    touch();
    const dispose = () => {
        if (deadlineTimer !== undefined)
            clearTimeout(deadlineTimer);
        if (idleTimer !== undefined)
            clearTimeout(idleTimer);
        idleDeadlineMs = undefined;
        if (parent !== undefined)
            parent.removeEventListener("abort", onParentAbort);
    };
    return { signal: controller.signal, abortReason: () => reason, touch, dispose };
}
function isMaxTokensUnsupportedError(status, bodyText) {
    return unsupportedParameter(status, bodyText, ["max_tokens"]);
}
function matchesReasoningEffortMessage(rawMessage) {
    if (rawMessage === "")
        return false;
    const cleanMessage = rawMessage.replace(/["'`]/g, "");
    // 1. Explicit reasoning_effort / reasoning.effort / "reasoning effort" reference.
    const explicitEffort = String.raw `(?<![a-z0-9_.-])(?:reasoning[._]effort|reasoning\s+effort)${PARAM_END_BOUNDARY}`;
    const beforeExplicit = String.raw `\b${EFFORT_REASON_WORDS}\b[^.\n]{0,80}${explicitEffort}`;
    const afterExplicit = String.raw `${explicitEffort}[^.\n]{0,80}\b${EFFORT_REASON_WORDS}\b`;
    if (new RegExp(`${beforeExplicit}|${afterExplicit}`, "i").test(cleanMessage))
        return true;
    // 2. Quoted 'effort' / "effort" / `effort` parameter key (excludes hyphenated model names like 'best-effort-7b').
    const quotedEffort = String.raw `["'\`]effort["'\`]`;
    const beforeQuoted = String.raw `\b${EFFORT_REASON_WORDS}\b[^.\n]{0,60}${quotedEffort}`;
    const afterQuoted = String.raw `${quotedEffort}[^.\n]{0,60}\b${EFFORT_REASON_WORDS}\b`;
    if (new RegExp(`${beforeQuoted}|${afterQuoted}`, "i").test(rawMessage))
        return true;
    // 3. Unquoted `effort` only when directly framed as a parameter/option/level/value (never "best effort" or "best-effort-7b").
    if (new RegExp(String.raw `\b(?:unknown|unrecognized|unsupported|unexpected|invalid|disallowed|forbidden|extra_forbidden)\b(?:\s+(?:request\s+)?(?:parameter|argument|field|option|key)s?\b)?(?:\s*:\s*|\s+)effort(?:\s+(?:parameter|argument|field|option|level|value|setting))?${PARAM_END_BOUNDARY}`, "i").test(cleanMessage)) {
        return true;
    }
    if (/(?<![a-z0-9_.-])(?<!\bbest\s)effort\s+(?:(?:parameter|argument|field|option|level|value|setting)\s+)?(?:(?:is|was)\s+)?(?:not\s+(?:a\s+)?(?:supported|allowed|permitted|valid|recognized)|unsupported|unknown|unrecognized|invalid|disallowed|forbidden|must\s+be|should\s+be|expected\s+to\s+be)\b/i.test(cleanMessage)) {
        return true;
    }
    if (/(?<![a-z0-9_.-])(?<!\bbest\s)effort\s+(?:parameter|argument|field|option|level|setting)\b[^.\n]{0,40}\b(?:unknown|unrecognized|unsupported|unexpected|invalid|disallowed|forbidden|not\s+(?:a\s+)?(?:supported|allowed|permitted|valid)|must\s+be|should\s+be|expected|one\s+of|supported\s+values)\b/i.test(cleanMessage)) {
        return true;
    }
    // 4. Explicit `reasoning` parameter/field/option rejection (e.g. Responses API `reasoning: { effort }`).
    if (new RegExp(String.raw `\b(?:unknown|unrecognized|unsupported|unexpected|disallowed|forbidden|extra_forbidden|extra)\b(?:\s+(?:request\s+)?(?:parameter|argument|field|option|input|key)s?\b)?(?:\s*:\s*(?:[a-z0-9_.-]{1,64}\s*,\s*){0,6}|\s+(?:is\s+|are\s+)?)reasoning${PARAM_END_BOUNDARY}`, "i").test(cleanMessage)) {
        return true;
    }
    if (new RegExp(String.raw `\bextra\s+inputs?\s+(?:is|are)\s+not\s+(?:permitted|allowed)(?:\s*:\s*(?:[a-z0-9_.-]{1,64}\s*,\s*){0,6}|\s+)reasoning${PARAM_END_BOUNDARY}`, "i").test(cleanMessage)) {
        return true;
    }
    if (/(?<![a-z0-9_.-])reasoning\s+(?:(?:parameter|argument|field|option)\s+)?(?:(?:is|was)\s+)?(?:not\s+(?:a\s+)?(?:supported|allowed|permitted|recognized|accepted)|unsupported|unknown|unrecognized|forbidden|disallowed|extra_forbidden)\b/i.test(cleanMessage)) {
        return true;
    }
    // Allow "does not support reasoning" only for the reasoning feature/parameter itself, NOT "reasoning over images/audio".
    if (/\b(?:does\s+not|doesn'?t)\s+support\s+(?:the\s+)?reasoning(?:\s+(?:effort|mode|parameter|argument|field|option|config|setting|budget))?(?=$|[.,;!?)]|\s+for\s+(?:this\s+)?(?:model|endpoint|api)\b)/i.test(cleanMessage)) {
        return true;
    }
    return false;
}
function isReasoningEffortUnsupportedError(status, bodyText) {
    if (status !== 400 && status !== 422)
        return false;
    const err = parseHttpErrorBody(bodyText);
    if (err.param !== null) {
        if (!matchesStructuredPath(err.param.split("."), EFFORT_TARGETS))
            return false;
        return EFFORT_REASON_RE.test(`${err.code} ${err.type} ${err.message}`);
    }
    if (err.details.length > 0) {
        let sawLoc = false;
        for (const d of err.details) {
            if (d.loc.length > 0) {
                sawLoc = true;
                if (matchesStructuredPath(d.loc, EFFORT_TARGETS) && EFFORT_REASON_RE.test(`${d.type} ${d.msg}`)) {
                    return true;
                }
            }
            else if (matchesReasoningEffortMessage(d.raw)) {
                return true;
            }
        }
        if (sawLoc)
            return false;
    }
    return matchesReasoningEffortMessage(err.message);
}
function normalizeRequestEffort(effort) {
    if (effort === undefined)
        return undefined;
    const trimmed = effort.trim();
    if (trimmed === "" || trimmed.toLowerCase() === "off")
        return undefined;
    return trimmed;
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
    const makeBody = (streamMode, includeUsage, useMaxCompletionTokens, activeEffort) => {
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
    const tc = makeTimeoutController(opts.signal, opts.deadlineMs, opts.idleTimeoutMs);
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
        if (normalizeRequestEffort(opts.effort)?.toLowerCase() === "max" && activeEffort?.toLowerCase() === "high") {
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
                    body: makeBody(streamMode, includeUsage, useMaxCompletionTokens, activeEffort),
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
                if (opts.maxOutputTokens !== undefined && opts.maxOutputTokens > 0 && !retriedTokenParam && isMaxTokensUnsupportedError(res.status, errText)) {
                    retriedTokenParam = true;
                    useMaxCompletionTokens = true;
                    continue;
                }
                if (streamMode === "true" && includeUsage && usageMode === "auto" && !retriedStreamOptions && isStreamOptionsUnsupportedError(res.status, errText)) {
                    retriedStreamOptions = true;
                    omitStreamOptions = true;
                    includeUsage = false;
                    continue;
                }
                if (streamMode !== "omit") {
                    const streamReject = classifyStreamUnsupportedError(res.status, errText, streamMode === "false");
                    if (streamMode === "true" && streamReject !== null) {
                        streamMode = streamReject;
                        includeUsage = false;
                        continue;
                    }
                    if (streamMode === "false" && streamReject === "omit") {
                        streamMode = "omit";
                        includeUsage = false;
                        continue;
                    }
                }
                if (allowEffortFallback && activeEffort !== undefined && isReasoningEffortUnsupportedError(res.status, errText)) {
                    if (activeEffort.toLowerCase() === "max" && !retriedEffortDowngrade) {
                        retriedEffortDowngrade = true;
                        activeEffort = "high";
                        continue;
                    }
                    if (!retriedEffortOmit) {
                        retriedEffortOmit = true;
                        activeEffort = undefined;
                        continue;
                    }
                }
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
                    usedStreamOptions: streamMode === "true" && includeUsage,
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
                    usedStreamOptions: streamMode === "true" && includeUsage,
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
export function parseResponsesBody(body, redact = (s) => s) {
    if (!isPlainObject(body))
        throw new ProtocolError("responses body must be a JSON object");
    if (body.error !== undefined && body.error !== null && body.error !== false) {
        const msg = isPlainObject(body.error) && typeof body.error.message === "string"
            ? body.error.message
            : JSON.stringify(body.error);
        throw new ProtocolError(`responses API error: ${redact(msg).slice(0, 500)}`);
    }
    if (body.status === "incomplete") {
        const incompleteReason = isPlainObject(body.incomplete_details)
            && typeof body.incomplete_details.reason === "string"
            && body.incomplete_details.reason.trim() !== ""
            ? body.incomplete_details.reason.trim()
            : undefined;
        throw new ProtocolError(`responses status not completed: incomplete${incompleteReason ? ` (${redact(incompleteReason).slice(0, 120)})` : ""}`, { code: "INCOMPLETE", incompleteReason });
    }
    if (body.status !== "completed") {
        throw new ProtocolError(`responses status not completed: ${String(body.status)}`);
    }
    if (!Array.isArray(body.output)) {
        throw new ProtocolError("responses output array missing");
    }
    const texts = [];
    const reasonings = [];
    let sawRefusal = false;
    for (const item of body.output) {
        if (!isPlainObject(item))
            throw new ProtocolError("responses output item must be an object");
        if (item.type === "reasoning") {
            if (Array.isArray(item.summary)) {
                for (const s of item.summary) {
                    if (isPlainObject(s) && typeof s.text === "string")
                        reasonings.push(s.text);
                }
            }
            continue;
        }
        if (item.type !== "message") {
            throw new ProtocolError(`unsupported responses output item type: ${String(item.type)}`);
        }
        if (item.role !== "assistant")
            throw new ProtocolError("responses message.role must be assistant");
        if (!Array.isArray(item.content)) {
            throw new ProtocolError("responses message.content must be an array");
        }
        for (const part of item.content) {
            if (!isPlainObject(part)) {
                throw new ProtocolError(`unsupported/refusal responses content type: ${typeof part}`);
            }
            if (part.type === "refusal") {
                sawRefusal = true;
                if (typeof part.refusal === "string" && part.refusal !== "") {
                    texts.push(part.refusal);
                }
                continue;
            }
            if (part.type !== "output_text" || typeof part.text !== "string") {
                throw new ProtocolError(`unsupported/refusal responses content type: ${String(part.type)}`);
            }
            texts.push(part.text);
        }
    }
    if (sawRefusal) {
        const observedCompletion = texts.join("");
        const observedOutput = `${observedCompletion}${reasonings.join("\n")}`;
        throw new ProtocolError("unsupported/refusal responses content type: refusal", {
            code: "EMPTY_OUTPUT",
            ...(observedOutput !== "" ? { observedOutput } : {}),
            ...(observedCompletion !== "" ? { observedCompletion } : {}),
        });
    }
    const content = texts.join("");
    if (content === "") {
        const observedOutput = `${texts.join("")}${reasonings.join("\n")}`;
        throw new ProtocolError("responses returned empty assistant output_text", {
            code: "EMPTY_OUTPUT",
            ...(observedOutput !== "" ? { observedOutput } : {}),
        });
    }
    return {
        content,
        reasoning: reasonings.join("\n"),
        usage: normalizeUsage(body.usage),
    };
}
export async function callResponses(opts) {
    const apiKey = opts.apiKey ?? "";
    const redact = opts.redact ?? buildRedactor(apiKey === "" ? [] : [apiKey]);
    const parsedEndpoint = validateV3Endpoint(opts.endpoint, apiKey !== "");
    const url = joinEndpointPath(parsedEndpoint, "responses");
    const headers = buildHeaders(apiKey, parsedEndpoint, opts.sessionId);
    const allowEffortFallback = opts.allowEffortFallback ?? true;
    const makeBody = (activeEffort) => {
        const body = {
            model: opts.model,
            input: opts.input,
            store: false,
        };
        if (opts.maxOutputTokens !== undefined && opts.maxOutputTokens > 0) {
            body.max_output_tokens = opts.maxOutputTokens;
        }
        if (activeEffort !== undefined) {
            body.reasoning = { effort: activeEffort };
        }
        return JSON.stringify(body);
    };
    const tc = makeTimeoutController(opts.signal, opts.deadlineMs, opts.idleTimeoutMs);
    let activeEffort = normalizeRequestEffort(opts.effort);
    let retriedEffortDowngrade = false;
    let retriedEffortOmit = false;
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
                    body: makeBody(activeEffort),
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
                if (allowEffortFallback && activeEffort !== undefined && isReasoningEffortUnsupportedError(res.status, errText)) {
                    if (activeEffort.toLowerCase() === "max" && !retriedEffortDowngrade) {
                        retriedEffortDowngrade = true;
                        activeEffort = "high";
                        continue;
                    }
                    if (!retriedEffortOmit) {
                        retriedEffortOmit = true;
                        activeEffort = undefined;
                        continue;
                    }
                }
                throw new HttpClientError(`HTTP ${res.status}: ${redact(errText).slice(0, 500) || "request failed"}`, { status: res.status });
            }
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
                throw new ProtocolError("malformed JSON in responses API reply");
            }
            try {
                return parseResponsesBody(parsed, redact);
            }
            catch (error) {
                if (error instanceof ProtocolError && isPlainObject(parsed))
                    error.usage = normalizeUsage(parsed.usage);
                throw error;
            }
        }
    }
    finally {
        tc.dispose();
    }
}
export async function probeModels(opts) {
    return probeModelsImpl(opts, {
        validateV3Endpoint,
        joinEndpointPath,
        readBoundedText,
        makeTimeoutController,
    });
}
