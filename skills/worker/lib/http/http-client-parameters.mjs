import { escapeRegExp, isPlainObject } from "../platform/guards.mjs";
export { isPlainObject };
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
function isUnknownFieldReason(reason) {
    if (STREAM_REJECT_REASON_RE.test(reason))
        return false;
    if (/\b(?:unknown|unrecognized|unexpected)\s+value\b/i.test(reason))
        return false;
    return UNKNOWN_FIELD_REASON_RE.test(reason);
}
function matchesUnsupportedParamMessage(rawMessage, names) {
    const message = rawMessage.replace(/["'`]/g, "");
    const escaped = [...names].sort((a, b) => b.length - a.length).map(escapeRegExp);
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
export function classifyStreamUnsupportedError(status, bodyText, alreadyFalse = false) {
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
export function isStreamOptionsUnsupportedError(status, bodyText) {
    return unsupportedParameter(status, bodyText, ["stream_options.include_usage", "stream_options", "include_usage"]);
}
export function isMaxTokensUnsupportedError(status, bodyText) {
    return unsupportedParameter(status, bodyText, ["max_tokens"]);
}
function matchesReasoningEffortMessage(rawMessage) {
    if (rawMessage === "")
        return false;
    const cleanMessage = rawMessage.replace(/["'`]/g, "");
    const explicitEffort = String.raw `(?<![a-z0-9_.-])(?:reasoning[._]effort|reasoning\s+effort)${PARAM_END_BOUNDARY}`;
    const beforeExplicit = String.raw `\b${EFFORT_REASON_WORDS}\b[^.;\n]{0,80}${explicitEffort}`;
    const afterExplicit = String.raw `${explicitEffort}[^.;\n]{0,80}\b${EFFORT_REASON_WORDS}\b`;
    if (new RegExp(`${beforeExplicit}|${afterExplicit}`, "i").test(cleanMessage))
        return true;
    const quotedEffort = String.raw `["'\`]effort["'\`]`;
    const beforeQuoted = String.raw `\b${EFFORT_REASON_WORDS}\b[^.;\n]{0,60}${quotedEffort}`;
    const afterQuoted = String.raw `${quotedEffort}[^.;\n]{0,60}\b${EFFORT_REASON_WORDS}\b`;
    if (new RegExp(`${beforeQuoted}|${afterQuoted}`, "i").test(rawMessage))
        return true;
    if (new RegExp(String.raw `\b(?:unknown|unrecognized|unsupported|unexpected|invalid|disallowed|forbidden|extra_forbidden)\b(?:\s+(?:request\s+)?(?:parameter|argument|field|option|key)s?\b)?(?:\s*:\s*|\s+)effort(?:\s+(?:parameter|argument|field|option|level|value|setting))?${PARAM_END_BOUNDARY}`, "i").test(cleanMessage)) {
        return true;
    }
    if (/(?<![a-z0-9_.-])(?<!\bbest\s)effort\s+(?:(?:parameter|argument|field|option|level|value|setting)\s+)?(?:(?:is|was)\s+)?(?:not\s+(?:a\s+)?(?:supported|allowed|permitted|valid|recognized)|unsupported|unknown|unrecognized|invalid|disallowed|forbidden|must\s+be|should\s+be|expected\s+to\s+be)\b/i.test(cleanMessage)) {
        return true;
    }
    if (/(?<![a-z0-9_.-])(?<!\bbest\s)effort\s+(?:parameter|argument|field|option|level|setting)\b[^.\n]{0,40}\b(?:unknown|unrecognized|unsupported|unexpected|invalid|disallowed|forbidden|not\s+(?:a\s+)?(?:supported|allowed|permitted|valid)|must\s+be|should\s+be|expected|one\s+of|supported\s+values)\b/i.test(cleanMessage)) {
        return true;
    }
    if (new RegExp(String.raw `\b(?:unknown|unrecognized|unsupported|unexpected|disallowed|forbidden|extra_forbidden|extra)\b(?:\s+(?:request\s+)?(?:parameter|argument|field|option|input|key)s?\b)?(?:\s*:\s*(?:[a-z0-9_.-]{1,64}\s*,\s*){0,6}|\s+(?:is\s+|are\s+)?)reasoning${PARAM_END_BOUNDARY}`, "i").test(cleanMessage)) {
        return true;
    }
    if (new RegExp(String.raw `\bextra\s+inputs?\s+(?:is|are)\s+not\s+(?:permitted|allowed)(?:\s*:\s*(?:[a-z0-9_.-]{1,64}\s*,\s*){0,6}|\s+)reasoning${PARAM_END_BOUNDARY}`, "i").test(cleanMessage)) {
        return true;
    }
    if (/(?<![a-z0-9_.-])reasoning\s+(?:(?:parameter|argument|field|option)\s+)?(?:(?:is|was)\s+)?(?:not\s+(?:a\s+)?(?:supported|allowed|permitted|recognized|accepted)|unsupported|unknown|unrecognized|forbidden|disallowed|extra_forbidden)\b/i.test(cleanMessage)) {
        return true;
    }
    if (/\b(?:does\s+not|doesn'?t)\s+support\s+(?:the\s+)?reasoning(?:\s+(?:effort|mode|parameter|argument|field|option|config|setting|budget))?(?=$|[.,;!?)]|\s+for\s+(?:this\s+)?(?:model|endpoint|api)\b)/i.test(cleanMessage)) {
        return true;
    }
    return false;
}
export function isReasoningEffortUnsupportedError(status, bodyText) {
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
export function normalizeRequestEffort(effort) {
    if (effort === undefined)
        return undefined;
    const trimmed = effort.trim();
    if (trimmed === "" || trimmed.toLowerCase() === "off")
        return undefined;
    return trimmed;
}
export function nextEffortFallback(active, status, error) {
    if (active === undefined || !isReasoningEffortUnsupportedError(status, error))
        return null;
    const lower = active.toLowerCase();
    return lower === "max" || lower === "xhigh" ? "high" : undefined;
}
const ANTHROPIC_EFFORT_TARGETS = ["output_config.effort", "output_config"];
function matchesAnthropicEffortMessage(rawMessage) {
    if (rawMessage === "")
        return false;
    const cleanMessage = rawMessage.replace(/["'`]/g, "");
    if (/\b(?:does\s+not|doesn'?t)\s+support\s+(?:the\s+)?effort(?![\w-])/i.test(cleanMessage))
        return true;
    const target = String.raw `(?<![a-z0-9_.-])output_config(?:\.effort)?${PARAM_END_BOUNDARY}`;
    const before = String.raw `\b${EFFORT_REASON_WORDS}\b[^.;\n]{0,80}${target}`;
    const after = String.raw `${target}[^.;\n]{0,80}\b${EFFORT_REASON_WORDS}\b`;
    return new RegExp(`${before}|${after}`, "i").test(cleanMessage);
}
export function isAnthropicEffortUnsupportedError(status, bodyText) {
    if (status !== 400 && status !== 422)
        return false;
    if (unsupportedParameter(status, bodyText, ANTHROPIC_EFFORT_TARGETS))
        return true;
    const err = parseHttpErrorBody(bodyText);
    if (err.param !== null) {
        if (matchesStructuredPath(err.param.split("."), ANTHROPIC_EFFORT_TARGETS)) {
            return EFFORT_REASON_RE.test(`${err.code} ${err.type} ${err.message}`);
        }
        return isReasoningEffortUnsupportedError(status, bodyText);
    }
    if (err.details.length > 0) {
        let sawLoc = false;
        for (const d of err.details) {
            if (d.loc.length > 0) {
                sawLoc = true;
                if (matchesStructuredPath(d.loc, ANTHROPIC_EFFORT_TARGETS) && EFFORT_REASON_RE.test(`${d.type} ${d.msg}`)) {
                    return true;
                }
            }
            else if (matchesAnthropicEffortMessage(d.raw)) {
                return true;
            }
        }
        if (sawLoc)
            return isReasoningEffortUnsupportedError(status, bodyText);
    }
    return matchesAnthropicEffortMessage(err.message) || isReasoningEffortUnsupportedError(status, bodyText);
}
export function nextAnthropicEffortFallback(active, status, bodyText) {
    if (active === undefined || !isAnthropicEffortUnsupportedError(status, bodyText))
        return null;
    return active === "max" || active === "xhigh" ? "high" : undefined;
}
const OUTPUT_LIMIT = /^(?:must be\s*)?(<=?|less than(?: or equal to)?|at most|maximum(?: is| of)?|exceeds?(?: the)? maximum(?: of)?)\s*/i;
const TOKEN_COUNT = /^(\d{1,3}(?:,\d{3})+|\d+)(?!\d|[,.]\d)/;
export function parseAnthropicMaxTokensCapError(status, bodyText, requestedMaxTokens) {
    if (status !== 400 && status !== 422)
        return null;
    const message = parseHttpErrorBody(bodyText).message || bodyText;
    if (/\b(?:context|input|prompt|remaining)(?:\b|_)/i.test(message))
        return null;
    const suffix = /\bmax_tokens\b\s*:?\s*([^\n]+)/i.exec(message)?.[1];
    if (!suffix)
        return null;
    const comparison = /^([\d,]+)\s*>\s*/.exec(suffix);
    if (comparison && Number(comparison[1].replaceAll(",", "")) !== requestedMaxTokens)
        return null;
    const operator = comparison ?? OUTPUT_LIMIT.exec(suffix);
    if (!operator)
        return null;
    const digits = TOKEN_COUNT.exec(suffix.slice(operator[0].length))?.[1];
    if (!digits)
        return null;
    const strict = /^(?:<|less than)$/i.test(operator[1]);
    const limit = Number(digits.replaceAll(",", "")) - Number(strict);
    return Number.isSafeInteger(limit) && limit >= 1 && limit < requestedMaxTokens ? limit : null;
}
