export const FIREWORKS_DOCS_BASE_URL = "https://docs.fireworks.ai";
const MAX_DOCS_BYTES = 256 * 1024;
const DEFAULT_DOCS_TIMEOUT_MS = 5000;
const CTRL_RE = /[\r\n\0]/;
export const FIREWORKS_FALLBACK_MODELS = Object.freeze([
    "auto",
    "accounts/fireworks/models/deepseek-v4p1-flash-1214",
    "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
    "accounts/fireworks/models/deepseek-v4p1-flash-1017",
    "accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast",
    "accounts/fireworks/models/deepseek-v4p1-flash",
    "accounts/fireworks/models/glm-5p4",
    "accounts/fireworks/models/glm-5p3",
    "accounts/fireworks/models/glm-5p3-flash",
    "accounts/fireworks/routers/glm-5p3-flash-ultrafast",
    "accounts/fireworks/routers/glm-5p3-fast",
    "accounts/fireworks/models/kimi-k3p1-pro",
    "accounts/fireworks/routers/kimi-k3p1-pro-ultrafast",
    "accounts/fireworks/models/kimi-k3",
    "accounts/fireworks/routers/kimi-k3-fast",
    "accounts/fireworks/models/qwen4-max",
    "accounts/fireworks/models/minimax-m4",
    "accounts/fireworks/models/minimax-m3p1-flash",
    "accounts/fireworks/models/minimax-m3",
    "accounts/fireworks/models/ember-1",
    "accounts/fireworks/models/muse-spark-open",
    "deepseek-flash-latest",
    "glm-latest",
    "kimi-latest",
]);
export const FIREWORKS_US_FALLBACK_MODELS = Object.freeze([
    "auto",
    "accounts/fireworks/routers/deepseek-v4p1-flash-1214-us",
    "accounts/fireworks/routers/deepseek-v4p1-flash-1017-us",
    "accounts/fireworks/routers/deepseek-v4p1-flash-us",
    "accounts/fireworks/routers/kimi-k3p1-pro-us",
    "accounts/fireworks/routers/kimi-k3-us",
    "accounts/fireworks/routers/glm-5p3-us",
    "accounts/fireworks/routers/glm-5p3-flash-us",
    "accounts/fireworks/models/muse-spark-open",
]);
function makeContextMap(entries) {
    const map = Object.create(null);
    for (const [key, value] of entries) {
        if (Number.isSafeInteger(value) && value > 0) {
            map[key] = value;
        }
    }
    return Object.freeze(map);
}
const CONTEXT_1M = 1_048_576;
const CONTEXT_512K = 524_288;
const CONTEXT_256K = 262_144;
export const FIREWORKS_MODEL_CONTEXTS = makeContextMap([
    ["accounts/fireworks/models/deepseek-v4p1-flash-1214", CONTEXT_1M],
    ["accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast", CONTEXT_1M],
    ["accounts/fireworks/routers/deepseek-v4p1-flash-1214-fast", CONTEXT_1M],
    ["accounts/fireworks/routers/deepseek-v4p1-flash-1214-flex", CONTEXT_1M],
    ["accounts/fireworks/routers/deepseek-v4p1-flash-1214-us", CONTEXT_1M],
    ["accounts/fireworks/models/deepseek-v4p1-flash-1017", CONTEXT_1M],
    ["accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast", CONTEXT_1M],
    ["accounts/fireworks/routers/deepseek-v4p1-flash-1017-fast", CONTEXT_1M],
    ["accounts/fireworks/routers/deepseek-v4p1-flash-1017-flex", CONTEXT_1M],
    ["accounts/fireworks/routers/deepseek-v4p1-flash-1017-us", CONTEXT_1M],
    ["accounts/fireworks/models/deepseek-v4p1-flash", CONTEXT_1M],
    ["accounts/fireworks/routers/deepseek-v4p1-flash-ultrafast", CONTEXT_1M],
    ["accounts/fireworks/routers/deepseek-v4p1-flash-fast", CONTEXT_1M],
    ["accounts/fireworks/routers/deepseek-v4p1-flash-flex", CONTEXT_1M],
    ["accounts/fireworks/routers/deepseek-v4p1-flash-us", CONTEXT_1M],
    ["deepseek-flash-latest", CONTEXT_1M],
    ["accounts/fireworks/routers/deepseek-flash-latest", CONTEXT_1M],
    ["accounts/fireworks/models/glm-5p4", CONTEXT_1M],
    ["accounts/fireworks/routers/glm-5p4-ultrafast", CONTEXT_1M],
    ["accounts/fireworks/routers/glm-5p4-fast", CONTEXT_1M],
    ["accounts/fireworks/routers/glm-5p4-flex", CONTEXT_1M],
    ["accounts/fireworks/routers/glm-5p4-us", CONTEXT_1M],
    ["accounts/fireworks/models/glm-5p3", CONTEXT_1M],
    ["accounts/fireworks/routers/glm-5p3-ultrafast", CONTEXT_1M],
    ["accounts/fireworks/routers/glm-5p3-fast", CONTEXT_1M],
    ["accounts/fireworks/routers/glm-5p3-flex", CONTEXT_1M],
    ["accounts/fireworks/routers/glm-5p3-us", CONTEXT_1M],
    ["accounts/fireworks/models/glm-5p3-flash", CONTEXT_1M],
    ["accounts/fireworks/routers/glm-5p3-flash-ultrafast", CONTEXT_1M],
    ["accounts/fireworks/routers/glm-5p3-flash-fast", CONTEXT_1M],
    ["accounts/fireworks/routers/glm-5p3-flash-flex", CONTEXT_1M],
    ["accounts/fireworks/routers/glm-5p3-flash-us", CONTEXT_1M],
    ["glm-latest", CONTEXT_1M],
    ["accounts/fireworks/routers/glm-latest", CONTEXT_1M],
    ["accounts/fireworks/models/kimi-k3p1-pro", CONTEXT_1M],
    ["accounts/fireworks/routers/kimi-k3p1-pro-ultrafast", CONTEXT_1M],
    ["accounts/fireworks/routers/kimi-k3p1-pro-fast", CONTEXT_1M],
    ["accounts/fireworks/routers/kimi-k3p1-pro-flex", CONTEXT_1M],
    ["accounts/fireworks/routers/kimi-k3p1-pro-us", CONTEXT_1M],
    ["accounts/fireworks/models/kimi-k3", CONTEXT_1M],
    ["accounts/fireworks/routers/kimi-k3-ultrafast", CONTEXT_1M],
    ["accounts/fireworks/routers/kimi-k3-fast", CONTEXT_1M],
    ["accounts/fireworks/routers/kimi-k3-flex", CONTEXT_1M],
    ["accounts/fireworks/routers/kimi-k3-us", CONTEXT_1M],
    ["kimi-latest", CONTEXT_1M],
    ["accounts/fireworks/routers/kimi-latest", CONTEXT_1M],
    ["accounts/fireworks/models/qwen4-max", CONTEXT_1M],
    ["accounts/fireworks/models/minimax-m4", CONTEXT_1M],
    ["accounts/fireworks/models/minimax-m3p1-flash", CONTEXT_1M],
    ["accounts/fireworks/models/ember-1", CONTEXT_1M],
    ["accounts/fireworks/models/muse-spark-open", CONTEXT_1M],
    ["accounts/fireworks/models/minimax-m3", CONTEXT_512K],
    ["accounts/fireworks/models/hy4-flash", CONTEXT_512K],
    ["accounts/fireworks/models/qwen3p8-max", CONTEXT_256K],
    ["accounts/fireworks/models/qwen-3p8-max", CONTEXT_256K],
    ["accounts/fireworks/models/nemotron-3-ultra", CONTEXT_256K],
    ["accounts/fireworks/models/nemotron-3-ultra-nvfp4", CONTEXT_256K],
    ["accounts/fireworks/models/nemotron-3p5-lightning", CONTEXT_256K],
    ["accounts/fireworks/models/nemotron-lightning-3p5-30b-a3b", CONTEXT_256K],
]);
const US_NATIVE_MODELS = new Set([
    "accounts/fireworks/models/muse-spark-open",
]);
const CANONICAL_ID_RE = /(?<![A-Za-z0-9/.-])(?<![A-Za-z0-9]_{1,3})accounts\/fireworks\/(models|routers)\/([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)/g;
const FULL_CANONICAL_RE = /^accounts\/fireworks\/(models|routers)\/([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)$/;
const BARE_SLUG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const MODE_SUFFIX_RE = /-(ultrafast|fast|flex|us)$/i;
const CONTEXT_MODE_SUFFIX_RE = /-(ultrafast|fast|flex|us|spot)$/i;
const MARKDOWN_LINK_RE = /\[([^[\]]+)\]\([^()]+\)/g;
const APP_LINK_RE = /\[([^[\]]+)\]\((https?:\/\/(?:app\.)?fireworks\.ai\/(models|routers)\/fireworks\/([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)(?:\/|\?[^()\s]*|#[^()\s]*)?)\)/gi;
const BARE_APP_URL_RE = /https?:\/\/(?:app\.)?fireworks\.ai\/(models|routers)\/fireworks\/([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)(?:\/|\?[^\s)|]*|#[^\s)|]*)?/gi;
const EXCLUDED_SLUG_RE = /(?:^|[-_.])(?:rune|embed(?:ding|dings)?|rerank(?:er|ing)?|whisper|flux|sdxl|sd3|stable-diffusion|kontext|recraft|ideogram|playground-v\d|kandinsky|imagen|kokoro|tts|stt|asr|transcrib[a-z0-9]*|speech|audio|diffusion|inpaint|upscal[a-z0-9]*|moderation|guard|shieldgemma|ocr|document-inlining|document-ai|uae-large|bge|gte|e5|model-id|model-name|router-id|your-model|my-model|example-model|placeholder)(?:$|[-_.])/i;
const EXCLUDED_SECTION_RE = /\b(?:embed(?:ding|dings)?|rerank(?:er|ing)?|image\s+gen(?:eration)?|video\s+gen(?:eration)?|audio\s+(?:transcription|generation|models|pricing)|speech(?:-to-text)?|transcrib\w*|whisper|tts|stt|asr|ocr|document[\s-]?ai|decision(?:\s+models?)?|rune|moderation|guard|fine[\s-]?tun\w*|lora|on[\s-]?demand|dedicated|gpu\s+pric\w*)\b/i;
const EXCLUDED_LABEL_RE = /\b(?:embed(?:ding|dings)?|rerank(?:er|ing)?|whisper|speech-to-text|text-to-speech|audio\s+transcription|image\s+generation|video\s+generation|decision\s+model|moderation|ocr)\b/i;
export function isFireworksEndpoint(endpoint) {
    if (endpoint === "" || CTRL_RE.test(endpoint))
        return null;
    let url;
    try {
        url = new URL(endpoint);
    }
    catch {
        return null;
    }
    if (url.protocol !== "https:")
        return null;
    if (url.username !== "" || url.password !== "" || url.port !== "")
        return null;
    const host = url.hostname.toLowerCase();
    if (host === "api.fireworks.ai")
        return "global";
    if (host === "us.api.fireworks.ai")
        return "us";
    return null;
}
function isExcludedModelSlug(slug) {
    return EXCLUDED_SLUG_RE.test(slug);
}
function extractSlug(id) {
    const m = FULL_CANONICAL_RE.exec(id);
    return m?.[2] ?? id;
}
function stripModeSuffix(slug) {
    return slug.replace(CONTEXT_MODE_SUFFIX_RE, "");
}
export function lookupFireworksContext(id) {
    if (Object.hasOwn(FIREWORKS_MODEL_CONTEXTS, id)) {
        return FIREWORKS_MODEL_CONTEXTS[id];
    }
    const slug = extractSlug(id);
    const baseSlug = stripModeSuffix(slug).toLowerCase();
    const canonicalBase = `accounts/fireworks/models/${baseSlug}`;
    if (Object.hasOwn(FIREWORKS_MODEL_CONTEXTS, canonicalBase)) {
        return FIREWORKS_MODEL_CONTEXTS[canonicalBase];
    }
    return undefined;
}
function parseContextWindowText(raw) {
    const cleaned = raw.replace(/[,`*\s]/g, "");
    if (cleaned === "")
        return null;
    if (/^\d+$/.test(cleaned)) {
        const n = Number(cleaned);
        if (Number.isSafeInteger(n) && n >= 1024 && n <= 100_000_000) {
            return { tokens: n, exact: true };
        }
        return null;
    }
    const mMatch = /^(\d+(?:\.\d+)?)m$/i.exec(cleaned);
    if (mMatch !== null) {
        const v = Number(mMatch[1]);
        if (Number.isFinite(v) && v > 0 && v <= 100) {
            const tokens = Math.round(v * 1024 * 1024);
            if (Number.isSafeInteger(tokens) && tokens >= 1024) {
                return { tokens, exact: false };
            }
        }
        return null;
    }
    const kMatch = /^(\d+(?:\.\d+)?)k$/i.exec(cleaned);
    if (kMatch !== null) {
        const v = Number(kMatch[1]);
        if (Number.isFinite(v) && v >= 1 && v <= 100_000) {
            const tokens = Math.round(v * 1024);
            if (Number.isSafeInteger(tokens) && tokens >= 1024) {
                return { tokens, exact: false };
            }
        }
    }
    return null;
}
function splitMarkdownRow(line) {
    const trimmed = line.trim();
    if (!trimmed.includes("|"))
        return null;
    let inner = trimmed;
    if (inner.startsWith("|"))
        inner = inner.slice(1);
    if (inner.endsWith("|"))
        inner = inner.slice(0, -1);
    const cells = inner.split("|").map((c) => c.trim());
    return cells.length >= 2 ? cells : null;
}
function isSeparatorRow(cells) {
    return cells.every((c) => /^:?-{1,}:?$/.test(c.replace(/\s+/g, "")));
}
function extractBacktickTokens(cell) {
    const out = [];
    const re = /`([^`]+)`/g;
    let m;
    while ((m = re.exec(cell)) !== null) {
        const tok = (m[1] ?? "").trim();
        if (tok !== "")
            out.push(tok);
    }
    return out;
}
function unwrapMarkdownToken(raw) {
    let s = raw.trim();
    for (let depth = 0; depth < 8; depth += 1) {
        const prev = s;
        if (s.startsWith("[") && s.endsWith(")")) {
            const mid = s.indexOf("](");
            if (mid > 1) {
                const label = s.slice(1, mid);
                const url = s.slice(mid + 2, -1);
                if (!label.includes("[") && !label.includes("]") && !url.includes("(") && !url.includes(")")) {
                    s = label.trim();
                }
            }
        }
        for (const delim of ["***", "___", "**", "__", "*", "_", "`"]) {
            if (s.length > delim.length * 2 && s.startsWith(delim) && s.endsWith(delim)) {
                s = s.slice(delim.length, -delim.length).trim();
                break;
            }
        }
        if (s === prev)
            break;
    }
    return s;
}
function normalizeDisplayBase(raw) {
    return raw
        .replace(/[\u2010-\u2015]/g, "-")
        .replace(MARKDOWN_LINK_RE, "$1")
        .replace(/[*_`]/g, " ")
        .replace(/\(\s*(?:preview|beta|new|us(?:\s+only)?|priority|spot|flex|fast|ultra[\s-]?fast)\s*\)/gi, " ")
        .replace(/\b(?:ultra[\s-]?fast|fast|flex|priority|spot|standard|preview|us[\s-]only)\b/gi, " ")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
}
function detectPricingMode(labelText, modeCellText) {
    const combined = `${labelText} ${modeCellText}`.replace(/[\u2010-\u2015]/g, "-");
    if (/ultra[\s-]?fast/i.test(combined))
        return "ultrafast";
    if (/\bflex\b/i.test(combined))
        return "flex";
    if (/\(\s*us(?:\s+only)?\s*\)|\bus[\s-]only\b|\bus\s+serverless\b/i.test(combined)
        || /^\s*us(?:\s*only)?\s*$/i.test(modeCellText)) {
        return "us";
    }
    if (/\bfast\b/i.test(combined))
        return "fast";
    return null;
}
function canonicalizeBareModelId(token, isAliasColumn) {
    const trimmed = token.trim();
    if (trimmed === "" || trimmed === "-" || trimmed === "—" || trimmed === "–")
        return null;
    const lower = trimmed.toLowerCase();
    if (lower === "auto")
        return "auto";
    if (lower === "none" || lower === "n/a" || lower === "tbd")
        return null;
    const fullMatch = FULL_CANONICAL_RE.exec(trimmed);
    if (fullMatch !== null) {
        const slug = fullMatch[2];
        return isExcludedModelSlug(slug) ? null : trimmed;
    }
    if (!BARE_SLUG_RE.test(trimmed))
        return null;
    // Require a hyphen or digit so ordinary prose words cannot be mistaken for model slugs.
    if (!/[-0-9]/.test(trimmed))
        return null;
    if (isExcludedModelSlug(trimmed))
        return null;
    if (trimmed.endsWith("-latest")) {
        return trimmed;
    }
    if (MODE_SUFFIX_RE.test(trimmed)) {
        return `accounts/fireworks/routers/${trimmed}`;
    }
    if (isAliasColumn) {
        return trimmed;
    }
    return `accounts/fireworks/models/${trimmed}`;
}
function getFamily(slug) {
    const lower = slug.toLowerCase();
    if (/^deepseek(?:[-_.]|$)/.test(lower))
        return 0;
    if (/^glm(?:[-_.]|$)/.test(lower))
        return 1;
    if (/^kimi(?:[-_.]|$)/.test(lower))
        return 2;
    if (/^qwen(?:\d|[-_.]|$)/.test(lower))
        return 3;
    if (/^minimax(?:[-_.]|$)/.test(lower))
        return 4;
    return 5;
}
function getModeRank(id, slug) {
    const lower = slug.toLowerCase();
    if (lower.endsWith("-ultrafast"))
        return 1;
    if (lower.endsWith("-fast"))
        return 2;
    if (lower.endsWith("-us"))
        return 3;
    if (lower.endsWith("-flex"))
        return 4;
    if (lower.endsWith("-spot"))
        return 5;
    if (id.startsWith("accounts/fireworks/routers/"))
        return 6;
    return 0;
}
function extractSortKey(id) {
    if (id === "auto") {
        return { tier: 0, family: -1, otherPrefix: "", major: 0, minor: 0, date: 0, isFlash: 0, modeRank: 0, baseSlug: "", id };
    }
    const slug = extractSlug(id);
    const lowerSlug = slug.toLowerCase();
    const isRouter = id.startsWith("accounts/fireworks/routers/");
    let tier;
    if (lowerSlug.endsWith("-latest")) {
        tier = 3;
    }
    else if (lowerSlug.endsWith("-flex")
        || lowerSlug.endsWith("-spot")
        || (isRouter && !lowerSlug.endsWith("-ultrafast") && !lowerSlug.endsWith("-fast") && !lowerSlug.endsWith("-us"))) {
        tier = 2;
    }
    else {
        tier = 1;
    }
    const baseSlug = stripModeSuffix(lowerSlug);
    const family = getFamily(baseSlug);
    const modeRank = getModeRank(id, lowerSlug);
    let noDate = baseSlug;
    let date = 0;
    const dateMatch = /-(\d{4})$/.exec(baseSlug);
    if (dateMatch !== null) {
        const parsedDate = Number(dateMatch[1]);
        if (Number.isSafeInteger(parsedDate) && parsedDate >= 101 && parsedDate <= 2999) {
            date = parsedDate;
            noDate = baseSlug.slice(0, -5);
        }
    }
    let major = 0;
    let minor = 0;
    const pVer = /(?:^|[-_a-z])(\d{1,2})p(\d{1,2})(?=$|[-_a-z])/.exec(noDate);
    if (pVer !== null) {
        major = Number(pVer[1]);
        minor = Number(pVer[2]);
    }
    else {
        const dotVer = /(?:^|[-_a-z])(\d{1,2})\.(\d{1,2})(?=$|[-_a-z])/.exec(noDate);
        if (dotVer !== null) {
            major = Number(dotVer[1]);
            minor = Number(dotVer[2]);
        }
        else {
            const singleVer = /(?:^|[-_a-z])(\d{1,2})(?=$|[-_a-z])/.exec(noDate);
            if (singleVer !== null) {
                major = Number(singleVer[1]);
            }
        }
    }
    const isFlash = /(?:^|-)flash(?:$|-)/.test(noDate) ? 1 : 0;
    const prefixMatch = /^([a-z]+)/.exec(noDate);
    const otherPrefix = prefixMatch?.[1] ?? noDate;
    return { tier, family, otherPrefix, major, minor, date, isFlash, modeRank, baseSlug, id };
}
export function sortFireworksModels(ids) {
    const unique = [...new Set(ids)];
    const keyed = unique.map((id) => extractSortKey(id));
    keyed.sort((a, b) => {
        if (a.tier !== b.tier)
            return a.tier - b.tier;
        if (a.family !== b.family)
            return a.family - b.family;
        if (a.family === 5 && a.otherPrefix !== b.otherPrefix) {
            return a.otherPrefix < b.otherPrefix ? -1 : 1;
        }
        if (a.major !== b.major)
            return b.major - a.major;
        if (a.minor !== b.minor)
            return b.minor - a.minor;
        if (a.date !== b.date)
            return b.date - a.date;
        if (a.isFlash !== b.isFlash)
            return a.isFlash - b.isFlash;
        if (a.baseSlug !== b.baseSlug)
            return a.baseSlug < b.baseSlug ? -1 : 1;
        if (a.modeRank !== b.modeRank)
            return a.modeRank - b.modeRank;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return keyed.map((k) => k.id);
}
function updateFenceState(state, rawLine) {
    const line = rawLine.replace(/\r$/, "");
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (state.char !== "") {
        if (match && match[1][0] === state.char && match[1].length >= state.len && match[2].trim() === "") {
            state.char = "";
            state.len = 0;
            return { isFenceLine: true, inFence: false };
        }
        return { isFenceLine: false, inFence: true };
    }
    if (match) {
        const marker = match[1];
        const info = match[2];
        if (marker[0] === "`" && info.includes("`")) {
            return { isFenceLine: false, inFence: false };
        }
        state.char = marker[0];
        state.len = marker.length;
        return { isFenceLine: true, inFence: true };
    }
    return { isFenceLine: false, inFence: false };
}
function updateHeadingStack(stack, line) {
    const m = /^(#{1,6})\s+(.+)$/.exec(line.trim());
    if (m === null)
        return false;
    const level = m[1].length;
    const text = m[2].trim();
    while (stack.length > 0 && stack[stack.length - 1].level >= level) {
        stack.pop();
    }
    stack.push({ level, excluded: EXCLUDED_SECTION_RE.test(text) });
    return true;
}
function isSectionExcluded(stack) {
    return stack.some((h) => h.excluded);
}
export function parseFireworksDocsCatalog(docs, region) {
    const rawModels = new Set();
    const usColumnModels = new Set();
    const docContexts = Object.create(null);
    const baseSlugContexts = Object.create(null);
    const recordContext = (id, est) => {
        if (est === null)
            return;
        const existing = Object.hasOwn(docContexts, id) ? docContexts[id] : undefined;
        if (existing === undefined || (est.exact && !existing.exact)) {
            docContexts[id] = est;
        }
        const baseSlug = stripModeSuffix(extractSlug(id)).toLowerCase();
        const existingBase = Object.hasOwn(baseSlugContexts, baseSlug) ? baseSlugContexts[baseSlug] : undefined;
        if (existingBase === undefined || (est.exact && !existingBase.exact)) {
            baseSlugContexts[baseSlug] = est;
        }
    };
    const addModel = (id, ctx = null) => {
        if (id === "")
            return;
        if (id !== "auto") {
            const slug = extractSlug(id);
            if (isExcludedModelSlug(slug))
                return;
        }
        rawModels.add(id);
        recordContext(id, ctx);
    };
    const extractExplicitCanonicalIds = (text, respectExclusions) => {
        const stack = [];
        const fence = { char: "", len: 0 };
        for (const line of text.split(/\r?\n/)) {
            const f = updateFenceState(fence, line);
            if (f.isFenceLine)
                continue;
            if (!f.inFence && updateHeadingStack(stack, line))
                continue;
            if (respectExclusions && isSectionExcluded(stack))
                continue;
            CANONICAL_ID_RE.lastIndex = 0;
            let m;
            while ((m = CANONICAL_ID_RE.exec(line)) !== null) {
                const full = m[0];
                const slug = m[2];
                if (!isExcludedModelSlug(slug)) {
                    addModel(full);
                }
            }
        }
    };
    // 1. Parse open-models.md
    if (typeof docs.openModels === "string" && docs.openModels.trim() !== "") {
        extractExplicitCanonicalIds(docs.openModels, true);
        const lines = docs.openModels.split(/\r?\n/);
        const stack = [];
        const fence = { char: "", len: 0 };
        let modelIdCol = -1;
        let aliasesCol = -1;
        let contextCol = -1;
        let inTable = false;
        for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i];
            const f = updateFenceState(fence, line);
            if (f.isFenceLine || f.inFence) {
                inTable = false;
                continue;
            }
            if (updateHeadingStack(stack, line)) {
                inTable = false;
                continue;
            }
            const cells = splitMarkdownRow(line);
            if (cells === null) {
                inTable = false;
                continue;
            }
            if (isSectionExcluded(stack))
                continue;
            if (!inTable) {
                const nextLine = lines[i + 1];
                const nextCells = nextLine !== undefined ? splitMarkdownRow(nextLine) : null;
                if (nextCells !== null && isSeparatorRow(nextCells)) {
                    modelIdCol = cells.findIndex((c) => /^(?:model\s*id|id|router\s*id)$/i.test(c.replace(/[*_`]/g, "").trim()));
                    aliasesCol = cells.findIndex((c) => /^alias(?:es)?$/i.test(c.replace(/[*_`]/g, "").trim()));
                    contextCol = cells.findIndex((c) => /context/i.test(c));
                    inTable = modelIdCol !== -1 || aliasesCol !== -1;
                    i += 1; // skip separator row
                }
                continue;
            }
            if (isSeparatorRow(cells))
                continue;
            const ctxEst = contextCol !== -1 && cells[contextCol] !== undefined
                ? parseContextWindowText(cells[contextCol])
                : null;
            if (modelIdCol !== -1 && cells[modelIdCol] !== undefined) {
                const cell = cells[modelIdCol];
                const tokens = extractBacktickTokens(cell);
                const candidates = tokens.length > 0
                    ? tokens
                    : [unwrapMarkdownToken(cell)];
                for (const tok of candidates) {
                    const canon = canonicalizeBareModelId(tok, false);
                    if (canon !== null)
                        addModel(canon, ctxEst);
                }
            }
            if (aliasesCol !== -1 && cells[aliasesCol] !== undefined) {
                const cell = cells[aliasesCol];
                const spanRe = /`([^`]+)`/g;
                const remainderParts = [];
                let lastIdx = 0;
                let spanMatch;
                while ((spanMatch = spanRe.exec(cell)) !== null) {
                    remainderParts.push(cell.slice(lastIdx, spanMatch.index));
                    lastIdx = spanMatch.index + spanMatch[0].length;
                    for (const piece of (spanMatch[1] ?? "").split(/[,;]/)) {
                        const canon = canonicalizeBareModelId(unwrapMarkdownToken(piece), true);
                        if (canon !== null)
                            addModel(canon, ctxEst);
                    }
                }
                remainderParts.push(cell.slice(lastIdx));
                for (const piece of remainderParts.join(",").split(/[,;]/)) {
                    const canon = canonicalizeBareModelId(unwrapMarkdownToken(piece), true);
                    if (canon !== null)
                        addModel(canon, ctxEst);
                }
            }
        }
    }
    // 2. Parse serverless-modes.md
    if (typeof docs.serverlessModes === "string" && docs.serverlessModes.trim() !== "") {
        extractExplicitCanonicalIds(docs.serverlessModes, true);
        const lines = docs.serverlessModes.split(/\r?\n/);
        const stack = [];
        const fence = { char: "", len: 0 };
        let currentHeadingMode = null;
        for (const line of lines) {
            const f = updateFenceState(fence, line);
            if (f.isFenceLine || f.inFence)
                continue;
            if (updateHeadingStack(stack, line)) {
                const headingText = line.replace(/^#{1,6}\s+/, "").trim();
                currentHeadingMode = detectPricingMode(headingText, "");
                continue;
            }
            if (isSectionExcluded(stack))
                continue;
            const cells = splitMarkdownRow(line);
            if (cells === null || isSeparatorRow(cells))
                continue;
            // Skip rows that already carry explicit canonical router/model IDs.
            CANONICAL_ID_RE.lastIndex = 0;
            if (CANONICAL_ID_RE.test(line))
                continue;
            APP_LINK_RE.lastIndex = 0;
            let m;
            while ((m = APP_LINK_RE.exec(line)) !== null) {
                const label = m[1];
                const kind = m[3].toLowerCase();
                const slug = m[4].toLowerCase();
                if (isExcludedModelSlug(slug) || EXCLUDED_LABEL_RE.test(label))
                    continue;
                const rowMode = detectPricingMode(label, "") ?? currentHeadingMode;
                if (MODE_SUFFIX_RE.test(slug) || kind === "routers") {
                    addModel(`accounts/fireworks/routers/${slug}`);
                }
                else if (rowMode !== null) {
                    addModel(`accounts/fireworks/routers/${slug}-${rowMode}`);
                }
                else {
                    addModel(`accounts/fireworks/models/${slug}`);
                }
            }
        }
    }
    // 3. Parse pricing.md
    if (typeof docs.pricing === "string" && docs.pricing.trim() !== "") {
        extractExplicitCanonicalIds(docs.pricing, true);
        const lines = docs.pricing.split(/\r?\n/);
        const stack = [];
        const fence = { char: "", len: 0 };
        const displayToBaseSlug = new Map();
        const recordDisplayBaseSlug = (normName, baseSlug) => {
            if (normName === "")
                return;
            if (!displayToBaseSlug.has(normName)) {
                displayToBaseSlug.set(normName, baseSlug);
            }
            else if (displayToBaseSlug.get(normName) !== baseSlug) {
                displayToBaseSlug.set(normName, null);
            }
        };
        let modelCol = 0;
        let idCol = -1;
        let modeCol = -1;
        let contextCol = -1;
        let inTable = false;
        for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i];
            const f = updateFenceState(fence, line);
            if (f.isFenceLine || f.inFence) {
                inTable = false;
                continue;
            }
            if (updateHeadingStack(stack, line)) {
                inTable = false;
                continue;
            }
            const cells = splitMarkdownRow(line);
            if (cells === null) {
                inTable = false;
                continue;
            }
            if (isSectionExcluded(stack))
                continue;
            if (!inTable) {
                const nextLine = lines[i + 1];
                const nextCells = nextLine !== undefined ? splitMarkdownRow(nextLine) : null;
                if (nextCells !== null && isSeparatorRow(nextCells)) {
                    idCol = cells.findIndex((c) => /^(?:model\s*id|router\s*id|id)$/i.test(c.replace(/[*_`]/g, "").trim()));
                    const foundModel = cells.findIndex((c, idx) => idx !== idCol && /^model\b/i.test(c.replace(/[*_`]/g, "").trim()));
                    const fallbackModel = cells.findIndex((c) => /^model\b/i.test(c.replace(/[*_`]/g, "").trim()));
                    modelCol = foundModel !== -1 ? foundModel : (fallbackModel !== -1 ? fallbackModel : 0);
                    modeCol = cells.findIndex((c) => /^(?:mode|tier|variant|serverless\s*(?:mode|tier)|region)$/i.test(c.replace(/[*_`]/g, "").trim()));
                    contextCol = cells.findIndex((c) => /context/i.test(c));
                    inTable = true;
                    i += 1;
                }
                continue;
            }
            if (isSeparatorRow(cells))
                continue;
            const modelCell = cells[modelCol] ?? cells[0] ?? "";
            const idCell = idCol !== -1 && idCol !== modelCol ? (cells[idCol] ?? "") : "";
            const modeCell = modeCol !== -1 ? (cells[modeCol] ?? "") : "";
            const ctxEst = contextCol !== -1 && cells[contextCol] !== undefined
                ? parseContextWindowText(cells[contextCol])
                : null;
            if (EXCLUDED_LABEL_RE.test(modelCell))
                continue;
            const collectCanonicalMatches = (cell) => {
                const out = [];
                const seen = new Set();
                CANONICAL_ID_RE.lastIndex = 0;
                let canonMatch;
                while ((canonMatch = CANONICAL_ID_RE.exec(cell)) !== null) {
                    const full = canonMatch[0];
                    const slug = canonMatch[2];
                    if (isExcludedModelSlug(slug) || seen.has(full))
                        continue;
                    seen.add(full);
                    out.push({ full, kind: canonMatch[1].toLowerCase(), slug });
                }
                return out;
            };
            const idCanonicalMatches = idCell !== "" ? collectCanonicalMatches(idCell) : [];
            const modelCanonicalMatches = collectCanonicalMatches(modelCell);
            const linkMatches = [];
            APP_LINK_RE.lastIndex = 0;
            let linkMatch;
            while ((linkMatch = APP_LINK_RE.exec(modelCell)) !== null) {
                linkMatches.push({
                    linkLabel: linkMatch[1],
                    kind: linkMatch[3].toLowerCase(),
                    slug: linkMatch[4].toLowerCase(),
                });
            }
            const validLinkMatches = linkMatches.filter(({ linkLabel, slug }) => !isExcludedModelSlug(slug) && !EXCLUDED_LABEL_RE.test(linkLabel));
            const canonicalMatches = idCanonicalMatches.length > 0 ? idCanonicalMatches : modelCanonicalMatches;
            const canonicalSingle = canonicalMatches.length === 1 ? canonicalMatches[0] : null;
            const primaryCanonical = canonicalSingle !== null && (idCanonicalMatches.length === 1
                || validLinkMatches.every((l) => l.slug === canonicalSingle.slug.toLowerCase()))
                ? canonicalSingle
                : null;
            let matchedCanonical = canonicalMatches.length > 0;
            if (primaryCanonical !== null) {
                const { full, kind, slug } = primaryCanonical;
                const labelWithoutCanonical = modelCell.replace(CANONICAL_ID_RE, " ");
                const normName = normalizeDisplayBase(labelWithoutCanonical);
                const rowMode = detectPricingMode(labelWithoutCanonical, modeCell);
                addModel(full, ctxEst);
                recordDisplayBaseSlug(normName, stripModeSuffix(slug));
                if (kind === "models" && !MODE_SUFFIX_RE.test(slug) && rowMode !== null) {
                    addModel(`accounts/fireworks/routers/${slug}-${rowMode}`, ctxEst);
                }
            }
            let matchedLink = idCanonicalMatches.length === 0 && linkMatches.length > 0;
            if (idCanonicalMatches.length === 0) {
                for (const { linkLabel, kind, slug } of validLinkMatches) {
                    const baseSlug = stripModeSuffix(slug);
                    const normName = normalizeDisplayBase(linkLabel);
                    recordDisplayBaseSlug(normName, baseSlug);
                    const modeSource = linkMatches.length === 1 ? modelCell : linkLabel;
                    const mode = detectPricingMode(modeSource, modeCell);
                    if (MODE_SUFFIX_RE.test(slug)) {
                        addModel(`accounts/fireworks/routers/${slug}`, ctxEst);
                    }
                    else if (mode !== null) {
                        addModel(`accounts/fireworks/routers/${slug}-${mode}`, ctxEst);
                    }
                    else if (kind === "routers") {
                        addModel(`accounts/fireworks/routers/${slug}`, ctxEst);
                    }
                    else {
                        addModel(`accounts/fireworks/models/${slug}`, ctxEst);
                    }
                }
            }
            if (!matchedLink && idCanonicalMatches.length === 0) {
                BARE_APP_URL_RE.lastIndex = 0;
                let bareMatch;
                while ((bareMatch = BARE_APP_URL_RE.exec(modelCell)) !== null) {
                    matchedLink = true;
                    const kind = bareMatch[1].toLowerCase();
                    const slug = bareMatch[2].toLowerCase();
                    if (isExcludedModelSlug(slug))
                        continue;
                    const mode = detectPricingMode(modelCell, modeCell);
                    if (MODE_SUFFIX_RE.test(slug)) {
                        addModel(`accounts/fireworks/routers/${slug}`, ctxEst);
                    }
                    else if (mode !== null) {
                        addModel(`accounts/fireworks/routers/${slug}-${mode}`, ctxEst);
                    }
                    else if (kind === "routers") {
                        addModel(`accounts/fireworks/routers/${slug}`, ctxEst);
                    }
                    else {
                        addModel(`accounts/fireworks/models/${slug}`, ctxEst);
                    }
                }
            }
            // Support unlinked mode sub-rows whose base display name matched a prior linked row.
            if (!matchedLink && !matchedCanonical) {
                const mode = detectPricingMode(modelCell, modeCell);
                if (mode !== null) {
                    const normName = normalizeDisplayBase(modelCell);
                    const knownBase = displayToBaseSlug.get(normName);
                    if (knownBase !== undefined && knownBase !== null && !isExcludedModelSlug(knownBase)) {
                        addModel(`accounts/fireworks/routers/${knownBase}-${mode}`, ctxEst);
                    }
                }
            }
        }
    }
    // 4. Parse us-only-serverless.md
    if (typeof docs.usOnly === "string" && docs.usOnly.trim() !== "") {
        const lines = docs.usOnly.split(/\r?\n/);
        const stack = [];
        const fence = { char: "", len: 0 };
        let usIdCols = [];
        let globalIdCols = [];
        let contextCol = -1;
        let inTable = false;
        for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i];
            const f = updateFenceState(fence, line);
            if (f.isFenceLine) {
                inTable = false;
                continue;
            }
            if (f.inFence) {
                inTable = false;
                if (!isSectionExcluded(stack)) {
                    CANONICAL_ID_RE.lastIndex = 0;
                    let m;
                    while ((m = CANONICAL_ID_RE.exec(line)) !== null) {
                        const full = m[0];
                        const slug = m[2];
                        if (isExcludedModelSlug(slug))
                            continue;
                        addModel(full);
                        if (slug.toLowerCase().endsWith("-us") || US_NATIVE_MODELS.has(full)) {
                            usColumnModels.add(full);
                        }
                    }
                }
                continue;
            }
            if (updateHeadingStack(stack, line)) {
                inTable = false;
                continue;
            }
            if (isSectionExcluded(stack))
                continue;
            const cells = splitMarkdownRow(line);
            if (cells === null) {
                inTable = false;
                // Extract explicit canonical IDs in prose outside tables
                CANONICAL_ID_RE.lastIndex = 0;
                let m;
                while ((m = CANONICAL_ID_RE.exec(line)) !== null) {
                    const full = m[0];
                    const slug = m[2];
                    if (isExcludedModelSlug(slug))
                        continue;
                    addModel(full);
                    if (slug.toLowerCase().endsWith("-us") || US_NATIVE_MODELS.has(full)) {
                        usColumnModels.add(full);
                    }
                }
                for (const tok of extractBacktickTokens(line)) {
                    const lower = tok.toLowerCase();
                    if (lower.endsWith("-us") && /\d/.test(lower) && BARE_SLUG_RE.test(lower) && !isExcludedModelSlug(lower)) {
                        const id = `accounts/fireworks/routers/${lower}`;
                        addModel(id);
                        usColumnModels.add(id);
                    }
                }
                continue;
            }
            if (!inTable) {
                const nextLine = lines[i + 1];
                const nextCells = nextLine !== undefined ? splitMarkdownRow(nextLine) : null;
                if (nextCells !== null && isSeparatorRow(nextCells)) {
                    usIdCols = [];
                    globalIdCols = [];
                    contextCol = -1;
                    for (let c = 0; c < cells.length; c += 1) {
                        const h = cells[c].replace(/[*_`]/g, "").trim();
                        if (/context/i.test(h)) {
                            contextCol = c;
                        }
                        else if (/\b(?:global|standard)\b/i.test(h) && !/\bus\b/i.test(h)) {
                            globalIdCols.push(c);
                        }
                        else if (/\bus\b/i.test(h) || /\b(?:router|model\s*id|id)\b/i.test(h)) {
                            usIdCols.push(c);
                        }
                    }
                    inTable = true;
                    i += 1;
                }
                continue;
            }
            if (isSeparatorRow(cells))
                continue;
            const ctxEst = contextCol !== -1 && cells[contextCol] !== undefined
                ? parseContextWindowText(cells[contextCol])
                : null;
            for (let c = 0; c < cells.length; c += 1) {
                if (globalIdCols.includes(c))
                    continue;
                const cell = cells[c];
                const isTargetCol = usIdCols.length === 0 || usIdCols.includes(c);
                CANONICAL_ID_RE.lastIndex = 0;
                let m;
                let foundCanonical = false;
                while ((m = CANONICAL_ID_RE.exec(cell)) !== null) {
                    foundCanonical = true;
                    const full = m[0];
                    const slug = m[2];
                    if (isExcludedModelSlug(slug))
                        continue;
                    addModel(full, ctxEst);
                    if (isTargetCol)
                        usColumnModels.add(full);
                }
                if (!foundCanonical && isTargetCol) {
                    for (const tok of extractBacktickTokens(cell)) {
                        const lower = tok.toLowerCase();
                        if (lower.endsWith("-us") && BARE_SLUG_RE.test(lower) && !isExcludedModelSlug(lower)) {
                            const id = `accounts/fireworks/routers/${lower}`;
                            addModel(id, ctxEst);
                            usColumnModels.add(id);
                        }
                    }
                }
            }
        }
    }
    // Filter by region
    const usRouterBaseSlugs = new Set();
    for (const id of rawModels) {
        const slug = extractSlug(id).toLowerCase();
        if (slug.endsWith("-us")) {
            usRouterBaseSlugs.add(slug.slice(0, -3));
        }
    }
    const filtered = new Set();
    for (const id of rawModels) {
        if (id === "auto")
            continue;
        const slug = extractSlug(id).toLowerCase();
        if (region === "us") {
            if (slug.endsWith("-us")) {
                filtered.add(id);
            }
            else if (US_NATIVE_MODELS.has(id)) {
                filtered.add(id);
            }
            else if (usColumnModels.has(id) && !usRouterBaseSlugs.has(slug)) {
                filtered.add(id);
            }
        }
        else {
            if (slug.endsWith("-us"))
                continue;
            filtered.add(id);
        }
    }
    const modelContexts = Object.create(null);
    if (filtered.size === 0) {
        return { models: [], modelContexts };
    }
    filtered.add("auto");
    const sorted = sortFireworksModels(filtered);
    for (const id of sorted) {
        if (id === "auto")
            continue;
        const directDoc = Object.hasOwn(docContexts, id) ? docContexts[id] : undefined;
        const baseSlug = stripModeSuffix(extractSlug(id)).toLowerCase();
        const baseDoc = Object.hasOwn(baseSlugContexts, baseSlug) ? baseSlugContexts[baseSlug] : undefined;
        const verified = lookupFireworksContext(id);
        let resolved;
        if (directDoc?.exact) {
            resolved = directDoc.tokens;
        }
        else if (verified !== undefined) {
            resolved = verified;
        }
        else if (directDoc !== undefined) {
            resolved = directDoc.tokens;
        }
        else if (baseDoc !== undefined) {
            resolved = baseDoc.tokens;
        }
        if (resolved !== undefined && Number.isSafeInteger(resolved) && resolved > 0) {
            modelContexts[id] = resolved;
        }
    }
    return { models: sorted, modelContexts };
}
function validateDocsBaseUrl(raw) {
    if (raw === "" || CTRL_RE.test(raw)) {
        throw new Error("Fireworks docs base URL must be a valid http:// or https:// URL without control characters");
    }
    let url;
    try {
        url = new URL(raw);
    }
    catch {
        throw new Error("Fireworks docs base URL must be a valid http:// or https:// URL");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error("Fireworks docs base URL protocol must be http:// or https://");
    }
    if (url.hostname === "" || url.port === "0") {
        throw new Error("Fireworks docs base URL must have a valid host and port");
    }
    if (url.username !== "" || url.password !== "") {
        throw new Error("Fireworks docs base URL must not contain userinfo");
    }
    url.hash = "";
    return url;
}
function joinDocsUrl(base, relPath) {
    const target = new URL(base.href);
    target.hash = "";
    target.search = "";
    const prefix = target.pathname.replace(/\/+$/, "");
    target.pathname = `${prefix}/${relPath.replace(/^\/+/, "")}`;
    return target.href;
}
async function readBoundedDocsText(res, maxBytes) {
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
            if (total > maxBytes) {
                throw new Error(`Fireworks docs response exceeded ${maxBytes} bytes`);
            }
            try {
                parts.push(decoder.decode(value, { stream: true }));
            }
            catch {
                throw new Error("invalid UTF-8 in Fireworks docs response");
            }
        }
        try {
            parts.push(decoder.decode());
        }
        catch {
            throw new Error("invalid UTF-8 at end of Fireworks docs response");
        }
        return parts.join("");
    }
    catch (error) {
        await reader.cancel().catch(() => { });
        throw error;
    }
}
export async function fetchFireworksDocsCatalog(opts) {
    const redact = opts.redact ?? ((s) => s);
    const emptyContexts = () => Object.create(null);
    let baseUrl;
    try {
        baseUrl = validateDocsBaseUrl(opts.docsBaseUrl ?? FIREWORKS_DOCS_BASE_URL);
    }
    catch (error) {
        return {
            ok: false,
            models: [],
            modelContexts: emptyContexts(),
            error: redact(error instanceof Error ? error.message : String(error)).slice(0, 300),
        };
    }
    const timeoutMs = opts.timeoutMs ?? DEFAULT_DOCS_TIMEOUT_MS;
    const controller = new AbortController();
    let abortWhy = null;
    let timer;
    const fireAbort = (why) => {
        if (abortWhy !== null)
            return;
        abortWhy = why;
        controller.abort(why);
    };
    const onParentAbort = () => fireAbort("interrupted");
    if (opts.signal !== undefined) {
        if (opts.signal.aborted)
            fireAbort("interrupted");
        else
            opts.signal.addEventListener("abort", onParentAbort, { once: true });
    }
    if (Number.isFinite(timeoutMs)) {
        if (timeoutMs <= 0) {
            fireAbort("timeout");
        }
        else {
            timer = setTimeout(() => fireAbort("timeout"), Math.min(Math.ceil(timeoutMs), 2_147_483_647));
            timer.unref();
        }
    }
    const targets = opts.region === "us"
        ? [
            { key: "usOnly", path: "serverless/us-only-serverless.md" },
            { key: "pricing", path: "serverless/pricing.md" },
        ]
        : [
            { key: "openModels", path: "nexus/open-models.md" },
            { key: "serverlessModes", path: "serverless/serverless-modes.md" },
            { key: "pricing", path: "serverless/pricing.md" },
        ];
    try {
        const settled = await Promise.allSettled(targets.map(async (target) => {
            if (abortWhy !== null) {
                throw new Error(`request aborted (${abortWhy})`);
            }
            const url = joinDocsUrl(baseUrl, target.path);
            const res = await fetch(url, {
                method: "GET",
                // Public official Fireworks docs: NEVER send Authorization or any API key header.
                headers: { Accept: "text/markdown, text/plain" },
                redirect: "error",
                signal: controller.signal,
            });
            if (!res.ok) {
                await res.body?.cancel().catch(() => { });
                throw new Error(`HTTP ${res.status}`);
            }
            const text = await readBoundedDocsText(res, MAX_DOCS_BYTES);
            return { key: target.key, text };
        }));
        const fetchedDocs = {};
        const errors = [];
        for (const outcome of settled) {
            if (outcome.status === "fulfilled") {
                fetchedDocs[outcome.value.key] = outcome.value.text;
            }
            else {
                const msg = abortWhy !== null
                    ? `request aborted (${abortWhy})`
                    : outcome.reason instanceof Error
                        ? outcome.reason.message
                        : String(outcome.reason);
                errors.push(redact(msg));
            }
        }
        const parsed = parseFireworksDocsCatalog(fetchedDocs, opts.region);
        if (parsed.models.length > 0) {
            return {
                ok: true,
                models: parsed.models,
                modelContexts: parsed.modelContexts,
                error: null,
            };
        }
        const errMsg = abortWhy !== null
            ? `request aborted (${abortWhy})`
            : errors[0] ?? "Fireworks docs returned no models";
        return {
            ok: false,
            models: [],
            modelContexts: emptyContexts(),
            error: redact(errMsg).slice(0, 300),
        };
    }
    finally {
        if (timer !== undefined)
            clearTimeout(timer);
        if (opts.signal !== undefined)
            opts.signal.removeEventListener("abort", onParentAbort);
    }
}
