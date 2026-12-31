const MARKDOWN_LINK_RE = /\[([^[\]]+)\]\([^()]+\)/g;
const EXCLUDED_SECTION_RE = /\b(?:embed(?:ding|dings)?|rerank(?:er|ing)?|image\s+gen(?:eration)?|video\s+gen(?:eration)?|audio\s+(?:transcription|generation|models|pricing)|speech(?:-to-text)?|transcrib\w*|whisper|tts|stt|asr|ocr|document[\s-]?ai|decision(?:\s+models?)?|rune|moderation|guard|fine[\s-]?tun\w*|lora|on[\s-]?demand|dedicated|gpu\s+pric\w*)\b/i;
export function parseContextWindowText(raw) {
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
export function splitMarkdownRow(line) {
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
export function isSeparatorRow(cells) {
    return cells.every((c) => /^:?-{1,}:?$/.test(c.replace(/\s+/g, "")));
}
export function extractBacktickTokens(cell) {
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
export function unwrapMarkdownToken(raw) {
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
export function normalizeDisplayBase(raw) {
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
export function detectPricingMode(labelText, modeCellText) {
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
export function updateFenceState(state, rawLine) {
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
export function updateHeadingStack(stack, line) {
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
export function isSectionExcluded(stack) {
    return stack.some((h) => h.excluded);
}
