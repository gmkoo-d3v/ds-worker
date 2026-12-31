export const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const BARE_KEY_RE = /^[A-Za-z0-9_-]+/;
export class CodexMcpError extends Error {
    constructor(message) {
        super(message);
        this.name = "CodexMcpError";
    }
}
export function tomlBasicString(value) {
    if (CTRL_CHAR_RE.test(value)) {
        throw new CodexMcpError("TOML string value must not contain control characters or NUL");
    }
    const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `"${escaped}"`;
}
export function formatTomlKeySegment(key) {
    if (/^[A-Za-z0-9_-]+$/.test(key))
        return key;
    return tomlBasicString(key);
}
export function skipHorizontalWs(line, pos) {
    while (pos < line.length && (line[pos] === " " || line[pos] === "\t"))
        pos += 1;
    return pos;
}
function parseBasicQuotedSegment(line, start) {
    if (line[start] !== '"')
        return null;
    let i = start + 1;
    let out = "";
    while (i < line.length) {
        const ch = line[i];
        if (ch === '"')
            return { value: out, nextPos: i + 1 };
        if (ch === "\\") {
            if (i + 1 >= line.length)
                return null;
            const esc = line[i + 1];
            switch (esc) {
                case '"':
                    out += '"';
                    i += 2;
                    break;
                case "\\":
                    out += "\\";
                    i += 2;
                    break;
                case "b":
                    out += "\b";
                    i += 2;
                    break;
                case "f":
                    out += "\f";
                    i += 2;
                    break;
                case "n":
                    out += "\n";
                    i += 2;
                    break;
                case "r":
                    out += "\r";
                    i += 2;
                    break;
                case "t":
                    out += "\t";
                    i += 2;
                    break;
                case "u": {
                    const hex = line.slice(i + 2, i + 6);
                    if (!/^[0-9A-Fa-f]{4}$/.test(hex))
                        return null;
                    const cp = Number.parseInt(hex, 16);
                    if (cp >= 0xd800 && cp <= 0xdfff)
                        return null;
                    out += String.fromCodePoint(cp);
                    i += 6;
                    break;
                }
                case "U": {
                    const hex = line.slice(i + 2, i + 10);
                    if (!/^[0-9A-Fa-f]{8}$/.test(hex))
                        return null;
                    const cp = Number.parseInt(hex, 16);
                    if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff))
                        return null;
                    out += String.fromCodePoint(cp);
                    i += 10;
                    break;
                }
                default:
                    return null;
            }
            continue;
        }
        if (CTRL_CHAR_RE.test(ch) && ch !== "\t")
            return null;
        out += ch;
        i += 1;
    }
    return null;
}
function parseLiteralQuotedSegment(line, start) {
    if (line[start] !== "'")
        return null;
    const close = line.indexOf("'", start + 1);
    if (close < 0)
        return null;
    return { value: line.slice(start + 1, close), nextPos: close + 1 };
}
function parseTomlKeySegment(line, start) {
    const pos = skipHorizontalWs(line, start);
    if (pos >= line.length)
        return null;
    const ch = line[pos];
    if (ch === '"')
        return parseBasicQuotedSegment(line, pos);
    if (ch === "'")
        return parseLiteralQuotedSegment(line, pos);
    const m = BARE_KEY_RE.exec(line.slice(pos));
    if (!m)
        return null;
    return { value: m[0], nextPos: pos + m[0].length };
}
export function parseTomlDottedKey(line, start) {
    const first = parseTomlKeySegment(line, start);
    if (!first)
        return null;
    const keys = [first.value];
    let pos = skipHorizontalWs(line, first.nextPos);
    while (pos < line.length && line[pos] === ".") {
        const seg = parseTomlKeySegment(line, pos + 1);
        if (!seg)
            return null;
        keys.push(seg.value);
        pos = skipHorizontalWs(line, seg.nextPos);
    }
    return { keys, nextPos: pos };
}
export function parseTableHeader(line) {
    const start = skipHorizontalWs(line, 0);
    if (line[start] !== "[")
        return null;
    const isArray = line[start + 1] === "[";
    const parsed = parseTomlDottedKey(line, start + (isArray ? 2 : 1));
    if (!parsed)
        return null;
    let pos = skipHorizontalWs(line, parsed.nextPos);
    if (isArray) {
        if (line[pos] !== "]" || line[pos + 1] !== "]")
            return null;
        pos += 2;
    }
    else {
        if (line[pos] !== "]")
            return null;
        pos += 1;
    }
    pos = skipHorizontalWs(line, pos);
    if (pos < line.length && line[pos] !== "#")
        return null;
    return { isArray, path: parsed.keys };
}
export function scanTomlValueLine(line, startPos, state) {
    let i = startPos;
    while (i < line.length) {
        if (state.multilineString === '"""') {
            const ch = line[i];
            if (ch === "\\") {
                i += i + 1 < line.length ? 2 : 1;
                continue;
            }
            if (ch === '"') {
                let run = 1;
                while (i + run < line.length && line[i + run] === '"')
                    run += 1;
                if (run >= 6) {
                    throw new CodexMcpError("malformed TOML multi-line basic string");
                }
                if (run >= 3) {
                    state.multilineString = null;
                }
                i += run;
                continue;
            }
            i += 1;
            continue;
        }
        if (state.multilineString === "'''") {
            if (line[i] === "'") {
                let run = 1;
                while (i + run < line.length && line[i + run] === "'")
                    run += 1;
                if (run >= 6) {
                    throw new CodexMcpError("malformed TOML multi-line literal string");
                }
                if (run >= 3) {
                    state.multilineString = null;
                }
                i += run;
                continue;
            }
            i += 1;
            continue;
        }
        const ch = line[i];
        if (ch === "#")
            return;
        if (ch === '"') {
            if (line.startsWith('"""', i)) {
                state.multilineString = '"""';
                i += 3;
                continue;
            }
            i += 1;
            let closed = false;
            while (i < line.length) {
                const c = line[i];
                if (c === "\\") {
                    i += i + 1 < line.length ? 2 : 1;
                    continue;
                }
                if (c === '"') {
                    i += 1;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if (!closed) {
                throw new CodexMcpError("unterminated TOML basic string");
            }
            continue;
        }
        if (ch === "'") {
            if (line.startsWith("'''", i)) {
                state.multilineString = "'''";
                i += 3;
                continue;
            }
            const close = line.indexOf("'", i + 1);
            if (close < 0) {
                throw new CodexMcpError("unterminated TOML literal string");
            }
            i = close + 1;
            continue;
        }
        if (ch === "[") {
            state.bracketDepth += 1;
            i += 1;
            continue;
        }
        if (ch === "]") {
            if (state.bracketDepth === 0) {
                throw new CodexMcpError("unexpected ']' in TOML value");
            }
            state.bracketDepth -= 1;
            i += 1;
            continue;
        }
        if (ch === "{") {
            state.braceDepth += 1;
            i += 1;
            continue;
        }
        if (ch === "}") {
            if (state.braceDepth === 0) {
                throw new CodexMcpError("unexpected '}' in TOML value");
            }
            state.braceDepth -= 1;
            i += 1;
            continue;
        }
        i += 1;
    }
}
export function listInlineTableTopKeys(rawValue) {
    const trimmed = rawValue.trim();
    if (!trimmed.startsWith("{"))
        return null;
    const keys = [];
    let i = 1;
    const skipWsAndComments = () => {
        while (i < trimmed.length) {
            const ch = trimmed[i];
            if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
                i += 1;
                continue;
            }
            if (ch === "#") {
                while (i < trimmed.length && trimmed[i] !== "\n")
                    i += 1;
                continue;
            }
            break;
        }
    };
    skipWsAndComments();
    while (i < trimmed.length && trimmed[i] !== "}") {
        const parsed = parseTomlDottedKey(trimmed, i);
        if (!parsed)
            return null;
        keys.push(parsed.keys[0]);
        i = parsed.nextPos;
        skipWsAndComments();
        if (trimmed[i] !== "=")
            return null;
        i += 1;
        let bracket = 0;
        let brace = 0;
        while (i < trimmed.length) {
            const ch = trimmed[i];
            if (ch === '"') {
                if (trimmed.startsWith('"""', i)) {
                    i += 3;
                    while (i < trimmed.length) {
                        if (trimmed[i] === "\\") {
                            i += i + 1 < trimmed.length ? 2 : 1;
                            continue;
                        }
                        if (trimmed[i] === '"') {
                            let run = 1;
                            while (i + run < trimmed.length && trimmed[i + run] === '"')
                                run += 1;
                            if (run >= 6) {
                                throw new CodexMcpError("malformed TOML multi-line basic string");
                            }
                            i += run;
                            if (run >= 3)
                                break;
                            continue;
                        }
                        i += 1;
                    }
                    continue;
                }
                i += 1;
                while (i < trimmed.length) {
                    if (trimmed[i] === "\\") {
                        i += i + 1 < trimmed.length ? 2 : 1;
                        continue;
                    }
                    if (trimmed[i] === '"') {
                        i += 1;
                        break;
                    }
                    i += 1;
                }
                continue;
            }
            if (ch === "'") {
                if (trimmed.startsWith("'''", i)) {
                    i += 3;
                    while (i < trimmed.length) {
                        if (trimmed[i] === "'") {
                            let run = 1;
                            while (i + run < trimmed.length && trimmed[i + run] === "'")
                                run += 1;
                            if (run >= 6) {
                                throw new CodexMcpError("malformed TOML multi-line literal string");
                            }
                            i += run;
                            if (run >= 3)
                                break;
                            continue;
                        }
                        i += 1;
                    }
                    continue;
                }
                const close = trimmed.indexOf("'", i + 1);
                i = close < 0 ? trimmed.length : close + 1;
                continue;
            }
            if (ch === "#") {
                while (i < trimmed.length && trimmed[i] !== "\n")
                    i += 1;
                continue;
            }
            if (ch === "[")
                bracket += 1;
            else if (ch === "]")
                bracket = Math.max(0, bracket - 1);
            else if (ch === "{")
                brace += 1;
            else if (ch === "}") {
                if (brace === 0 && bracket === 0)
                    break;
                brace = Math.max(0, brace - 1);
            }
            else if (ch === "," && brace === 0 && bracket === 0) {
                i += 1;
                break;
            }
            i += 1;
        }
        skipWsAndComments();
    }
    return keys;
}
export function inlineTableHasKey(rawValue, targetKey) {
    const keys = listInlineTableTopKeys(rawValue);
    return keys !== null && keys.includes(targetKey);
}
