import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, readdirSync, readSync, realpathSync, renameSync, unlinkSync, writeSync, } from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { IS_WIN32, absent, canonicalPath, fold, foldPath, openNoFollowSync } from "./io.mjs";
export const TOOL_NAMES_READER = ["read", "grep", "glob", "list"];
export const TOOL_NAMES_WORKER = ["read", "grep", "glob", "list", "edit", "write", "bash"];
export const MAX_TOOL_OUTPUT_BYTES = 32 * 1024;
export const MAX_WRITE_BYTES = 4 * 1024 * 1024;
// 52 MiB JSON-encoded IPC envelope (>= 2 * 6 * MAX_WRITE_BYTES for worst-case JSON \uXXXX escaping of edit oldText+newText + envelope).
export const MAX_HANDS_REQ_BYTES = 52 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;
const MAX_GREP_FILES = 5000;
export const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
const MAX_GREP_MATCHES = 500;
export const MAX_GREP_MATCH_BYTES = MAX_TOOL_OUTPUT_BYTES * 4;
export const MAX_GREP_LINE_CHARS = 8192;
const MAX_GREP_PATTERN_CHARS = 512;
const MAX_GREP_MS = 10_000;
const MAX_GLOB_WALK = 20_000;
const MAX_GLOB_RESULTS = 1000;
export const MAX_GLOB_MS = 10_000;
export const MAX_GLOB_PATH_CHARS = 4096;
const MAX_LIST_DEPTH = 5;
const MAX_LIST_ENTRIES = 1000;
export function allowedToolsForRole(role) {
    if (role === "worker")
        return TOOL_NAMES_WORKER;
    if (role === "explorer" || role === "reviewer")
        return TOOL_NAMES_READER;
    return [];
}
export function getToolDefinitions(role) {
    const allowed = new Set(allowedToolsForRole(role));
    if (allowed.size === 0)
        return [];
    const all = [
        {
            type: "function",
            function: {
                name: "read",
                description: "Read a UTF-8 text file with optional 1-indexed offset and line limit.",
                parameters: {
                    type: "object",
                    properties: {
                        path: { type: "string", description: "Path relative to workspace cwd or inside workspace root." },
                        offset: { type: "integer", description: "1-indexed start line (default 1)." },
                        limit: { type: "integer", description: "Maximum number of lines to return (default 400)." },
                    },
                    required: ["path"],
                    additionalProperties: false,
                },
            },
        },
        {
            type: "function",
            function: {
                name: "grep",
                description: "Search files for a literal string or regular expression.",
                parameters: {
                    type: "object",
                    properties: {
                        pattern: { type: "string", description: "Search pattern (max 512 chars)." },
                        path: { type: "string", description: "Optional directory or file path (default cwd)." },
                        regex: { type: "boolean", description: "Treat pattern as RegExp (default false)." },
                        ignoreCase: { type: "boolean", description: "Case-insensitive match (default false)." },
                    },
                    required: ["pattern"],
                    additionalProperties: false,
                },
            },
        },
        {
            type: "function",
            function: {
                name: "glob",
                description: "Find files matching a glob pattern (e.g. '**/*.ts').",
                parameters: {
                    type: "object",
                    properties: {
                        pattern: { type: "string", description: "Glob pattern." },
                        path: { type: "string", description: "Optional base directory (default cwd)." },
                    },
                    required: ["pattern"],
                    additionalProperties: false,
                },
            },
        },
        {
            type: "function",
            function: {
                name: "list",
                description: "List directory entries up to a bounded depth.",
                parameters: {
                    type: "object",
                    properties: {
                        path: { type: "string", description: "Optional directory path (default cwd)." },
                        depth: { type: "integer", description: "Max recursion depth (default 2, max 5)." },
                    },
                    additionalProperties: false,
                },
            },
        },
        {
            type: "function",
            function: {
                name: "edit",
                description: "Replace exactly one exact occurrence of oldText with newText in a UTF-8 text file.",
                parameters: {
                    type: "object",
                    properties: {
                        path: { type: "string", description: "Target file path." },
                        oldText: { type: "string", description: "Exact non-empty text to replace (must match exactly once)." },
                        newText: { type: "string", description: "Replacement text." },
                    },
                    required: ["path", "oldText", "newText"],
                    additionalProperties: false,
                },
            },
        },
        {
            type: "function",
            function: {
                name: "write",
                description: "Write a complete UTF-8 file atomically (creates parent directories inside workspace).",
                parameters: {
                    type: "object",
                    properties: {
                        path: { type: "string", description: "Target file path." },
                        content: { type: "string", description: "Full file content." },
                    },
                    required: ["path", "content"],
                    additionalProperties: false,
                },
            },
        },
        {
            type: "function",
            function: {
                name: "bash",
                description: "Run a shell command inside the isolated workspace copy with stdin=/dev/null.",
                parameters: {
                    type: "object",
                    properties: {
                        command: { type: "string", description: "Shell command to run." },
                        timeoutSec: { type: "integer", description: "Optional timeout in seconds." },
                    },
                    required: ["command"],
                    additionalProperties: false,
                },
            },
        },
    ];
    return all.filter((t) => allowed.has(t.function.name));
}
function isPlainObject(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}
export function validateToolCallArgs(role, name, rawArgs) {
    const allowed = allowedToolsForRole(role);
    if (!allowed.includes(name)) {
        return { ok: false, error: `tool '${name}' is not allowed for role '${role}'` };
    }
    if (!isPlainObject(rawArgs)) {
        return { ok: false, error: `tool '${name}' arguments must be a JSON object` };
    }
    const hasStr = (k, allowEmpty = false) => typeof rawArgs[k] === "string" && (allowEmpty || rawArgs[k].length > 0);
    const optStr = (k) => rawArgs[k] === undefined || typeof rawArgs[k] === "string";
    const optInt = (k, min = 1) => rawArgs[k] === undefined || (typeof rawArgs[k] === "number" && Number.isSafeInteger(rawArgs[k]) && rawArgs[k] >= min);
    const optBool = (k) => rawArgs[k] === undefined || typeof rawArgs[k] === "boolean";
    const onlyKeys = (allowedKeys) => {
        for (const k of Object.keys(rawArgs)) {
            if (!allowedKeys.includes(k))
                return false;
        }
        return true;
    };
    switch (name) {
        case "read":
            if (!onlyKeys(["path", "offset", "limit"]) || !hasStr("path") || !optInt("offset", 1) || !optInt("limit", 1)) {
                return { ok: false, error: "read requires non-empty string path and optional positive integer offset/limit (no extra keys)" };
            }
            return { ok: true, args: rawArgs };
        case "grep":
            if (!onlyKeys(["pattern", "path", "regex", "ignoreCase"]) || !hasStr("pattern") || !optStr("path") || !optBool("regex") || !optBool("ignoreCase")) {
                return { ok: false, error: "grep requires non-empty string pattern (no extra keys)" };
            }
            return { ok: true, args: rawArgs };
        case "glob":
            if (!onlyKeys(["pattern", "path"]) || !hasStr("pattern") || !optStr("path")) {
                return { ok: false, error: "glob requires non-empty string pattern (no extra keys)" };
            }
            return { ok: true, args: rawArgs };
        case "list":
            if (!onlyKeys(["path", "depth"]) || !optStr("path") || !optInt("depth", 1)) {
                return { ok: false, error: "list accepts optional string path and positive integer depth (no extra keys)" };
            }
            return { ok: true, args: rawArgs };
        case "edit":
            if (!onlyKeys(["path", "oldText", "newText"]) || !hasStr("path") || !hasStr("oldText") || !hasStr("newText", true)) {
                return { ok: false, error: "edit requires non-empty path, non-empty oldText, and string newText (no extra keys)" };
            }
            return { ok: true, args: rawArgs };
        case "write":
            if (!onlyKeys(["path", "content"]) || !hasStr("path") || !hasStr("content", true)) {
                return { ok: false, error: "write requires non-empty path and string content (no extra keys)" };
            }
            return { ok: true, args: rawArgs };
        case "bash":
            if (!onlyKeys(["command", "timeoutSec"]) || !hasStr("command") || !optInt("timeoutSec", 1)) {
                return { ok: false, error: "bash requires non-empty command and optional positive integer timeoutSec (no extra keys)" };
            }
            return { ok: true, args: rawArgs };
        default:
            return { ok: false, error: `unknown tool '${name}'` };
    }
}
export function truncateUtf8(text, maxBytes = MAX_TOOL_OUTPUT_BYTES, notice = "\n...[truncated at 32 KiB; continue reading with offset/limit]") {
    const buf = Buffer.from(text, "utf8");
    if (buf.length <= maxBytes)
        return text;
    const noticeBuf = Buffer.from(notice, "utf8");
    const useNotice = maxBytes > noticeBuf.length;
    const budget = useNotice ? maxBytes - noticeBuf.length : Math.max(0, maxBytes);
    let end = budget;
    // Walk back while pointing at a UTF-8 continuation byte (0b10xxxxxx)
    while (end > 0 && (buf[end] & 0xc0) === 0x80)
        end -= 1;
    // Ensure we didn't stop inside a multi-byte sequence whose lead byte needs more bytes than remaining
    if (end > 0) {
        const lead = buf[end];
        if (lead >= 0xc0) {
            const seqLen = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : 2;
            if (end + seqLen <= budget) {
                end += seqLen;
            }
        }
    }
    const sliced = buf.subarray(0, end).toString("utf8");
    return useNotice ? `${sliced}${notice}` : sliced;
}
function normalizeWin32Seg(seg) {
    return IS_WIN32 ? seg.split(":")[0].replace(/[. ]+$/, "") : seg;
}
export function hasGitComponent(relPath) {
    return relPath.split(IS_WIN32 ? /[\\/]/ : "/").some((seg) => seg !== "" && fold(normalizeWin32Seg(seg)) === ".git");
}
const ALLOWED_DOTENV_TEMPLATES = new Set([
    ".env.example",
    ".env.sample",
    ".env.template",
    ".env.dist",
    ".env.defaults",
]);
const SECRET_EXACT_NAMES = new Set([
    "id_rsa",
    "id_ed25519",
    "id_ecdsa",
    "id_dsa",
    ".netrc",
    ".npmrc",
    ".pypirc",
]);
const SECRET_EXTENSIONS = [
    ".pem",
    ".key",
    ".p12",
    ".pfx",
    ".jks",
    ".keystore",
    ".kdbx",
];
function isProjectSecretSegment(seg) {
    const lowered = fold(normalizeWin32Seg(seg));
    if (lowered === "")
        return false;
    if (lowered === ".env")
        return true;
    if (lowered.startsWith(".env.")) {
        return !ALLOWED_DOTENV_TEMPLATES.has(lowered);
    }
    if (SECRET_EXACT_NAMES.has(lowered))
        return true;
    for (const ext of SECRET_EXTENSIONS) {
        if (lowered.endsWith(ext))
            return true;
    }
    return false;
}
export function isProjectSecretPath(relPath) {
    return relPath.split(IS_WIN32 ? /[\\/]/ : "/").some((seg) => seg !== "" && isProjectSecretSegment(seg));
}
export function projectSecretBlockedMessage(displayPath) {
    return `access to project secret file '${displayPath}' is blocked (pass --allow-dotenv or set DS_ALLOW_DOTENV=1 to opt in)`;
}
function safeRealpath(path) {
    try {
        return realpathSync.native(path);
    }
    catch {
        return canonicalPath(path);
    }
}
function relativeWithinRoot(target, root) {
    const tRoot = parse(target).root;
    const rRoot = parse(root).root;
    const t = target.length > Math.max(1, tRoot.length) && target.endsWith(sep) ? target.slice(0, -1) : target;
    const r = root.length > Math.max(1, rRoot.length) && root.endsWith(sep) ? root.slice(0, -1) : root;
    const ft = foldPath(t);
    const fr = foldPath(r);
    if (IS_WIN32 && tRoot !== "" && rRoot !== "" && foldPath(tRoot) !== foldPath(rRoot)) {
        return null;
    }
    const fRoot = foldPath(rRoot);
    if (fr === sep || (IS_WIN32 && fRoot !== "" && fr === fRoot)) {
        if (!ft.startsWith(fr))
            return null;
        return t.slice(r.length).split(IS_WIN32 ? /[\\/]/ : sep).filter(Boolean).join("/");
    }
    if (ft === fr)
        return "";
    if (!ft.startsWith(`${fr}${sep}`))
        return null;
    const rSegs = r.slice(rRoot.length).split(IS_WIN32 ? /[\\/]/ : sep).filter(Boolean);
    const tSegs = t.slice(tRoot.length).split(IS_WIN32 ? /[\\/]/ : sep).filter(Boolean);
    return tSegs.slice(rSegs.length).join("/");
}
export function resolveContainedPath(rootDir, cwd, rawPath, opts = {}) {
    if (rawPath === "" || rawPath.includes("\0")) {
        throw new Error("path must be non-empty and must not contain NUL bytes");
    }
    if (IS_WIN32) {
        let checkRaw = rawPath.startsWith("\\\\?\\") ? rawPath.slice(4) : rawPath;
        if (/^[A-Za-z]:/.test(checkRaw))
            checkRaw = checkRaw.slice(2);
        if (checkRaw.includes(":")) {
            throw new Error(`path must not contain ':' on Windows: ${rawPath}`);
        }
        const rawSegs = checkRaw.split(/[\\/]/).filter(Boolean);
        for (const seg of rawSegs) {
            if (seg !== "." && seg !== ".." && /^\.{1,2}[. ]+$/.test(seg)) {
                throw new Error(`invalid Windows path segment: ${rawPath}`);
            }
            if (opts.allowMissingLeaf || opts.createParents) {
                if (/[. ]$/.test(seg) && seg !== "." && seg !== "..") {
                    throw new Error(`Windows path segment cannot end with dot or space: ${rawPath}`);
                }
                if (/^(con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9\u00b9\u00b2\u00b3])(?:\..*)?$/i.test(seg)) {
                    throw new Error(`reserved Windows device name not allowed: ${rawPath}`);
                }
            }
        }
    }
    const rootReal = safeRealpath(rootDir);
    const cwdReal = safeRealpath(cwd);
    if (relativeWithinRoot(cwdReal, rootReal) === null) {
        throw new Error(`working directory escapes workspace root: ${cwd}`);
    }
    let rel;
    if (isAbsolute(rawPath)) {
        const absCandidate = resolve(rawPath);
        rel = relativeWithinRoot(absCandidate, rootReal);
        if (rel === null) {
            rel = relativeWithinRoot(absCandidate, resolve(rootDir));
        }
        if (rel === null) {
            const relFromRawCwd = relativeWithinRoot(absCandidate, resolve(cwd));
            if (relFromRawCwd !== null) {
                const rebased = resolve(cwdReal, relFromRawCwd);
                rel = relativeWithinRoot(rebased, rootReal);
            }
        }
    }
    else {
        const absCandidate = resolve(cwdReal, rawPath);
        rel = relativeWithinRoot(absCandidate, rootReal);
    }
    if (rel === null || rel.split("/").some((seg) => seg === "..")) {
        throw new Error(`path escapes workspace root: ${rawPath}`);
    }
    if (IS_WIN32 && rel.split("/").some((seg) => seg.includes(":"))) {
        throw new Error(`path must not contain ':' on Windows: ${rawPath}`);
    }
    if (hasGitComponent(rel)) {
        throw new Error(`access to .git path is forbidden: ${rawPath}`);
    }
    if (opts.blockProjectSecrets && isProjectSecretPath(rel)) {
        throw new Error(projectSecretBlockedMessage(rawPath));
    }
    const segs = rel === "" ? [] : rel.split("/").filter(Boolean);
    let cur = rootReal;
    for (let i = 0; i < segs.length; i += 1) {
        const seg = segs[i];
        const isLeaf = i === segs.length - 1;
        const next = join(cur, seg);
        let st;
        try {
            st = lstatSync(next);
        }
        catch (error) {
            if (absent(error)) {
                if (isLeaf && opts.allowMissingLeaf) {
                    cur = next;
                    break;
                }
                if (!isLeaf && opts.createParents) {
                    mkdirSync(next, { mode: 0o755 });
                    cur = next;
                    continue;
                }
                if (opts.allowMissingLeaf && opts.createParents) {
                    cur = next;
                    continue;
                }
            }
            throw new Error(`path not accessible: ${rawPath}`);
        }
        if (st.isSymbolicLink()) {
            if (opts.blockProjectSecrets) {
                const targetReal = safeRealpath(next);
                const targetRel = relativeWithinRoot(targetReal, rootReal);
                if (isProjectSecretPath(targetRel ?? targetReal)) {
                    throw new Error(projectSecretBlockedMessage(rawPath));
                }
            }
            throw new Error(`symlink traversal refused: ${rawPath}`);
        }
        if (!isLeaf && !st.isDirectory()) {
            throw new Error(`non-directory parent component: ${rawPath}`);
        }
        cur = next;
    }
    const parentToCheck = segs.length === 0 ? rootReal : dirname(cur);
    const parentReal = safeRealpath(parentToCheck);
    if (relativeWithinRoot(parentReal, rootReal) === null) {
        throw new Error(`resolved parent escapes workspace root: ${rawPath}`);
    }
    const finalReal = safeRealpath(cur);
    const finalRel = relativeWithinRoot(finalReal, rootReal);
    if (finalRel !== null && hasGitComponent(finalRel)) {
        throw new Error(`access to .git path is forbidden: ${rawPath}`);
    }
    if (opts.blockProjectSecrets && finalRel !== null && isProjectSecretPath(finalRel)) {
        throw new Error(projectSecretBlockedMessage(rawPath));
    }
    return { abs: cur, rel };
}
class ReadFileRejectedError extends Error {
    reason;
    constructor(reason, message) {
        super(message);
        this.name = "ReadFileRejectedError";
        this.reason = reason;
    }
}
function displayRelativePath(cwdReal, abs) {
    const rel = relative(cwdReal, abs).split(sep).join("/");
    return rel === "" ? "." : rel;
}
function readRegularNoFollowFd(abs, maxBytes, rejectHardlinks) {
    const fd = openNoFollowSync(abs, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
        const st = fstatSync(fd);
        if (!st.isFile()) {
            throw new ReadFileRejectedError("not_regular", "not a regular file");
        }
        if (rejectHardlinks && st.nlink > 1) {
            throw new ReadFileRejectedError("hardlink", "hard-linked file (nlink > 1) refused");
        }
        if (st.size > maxBytes) {
            throw new ReadFileRejectedError("oversize", `file exceeds ${maxBytes} bytes limit`);
        }
        const parts = [];
        const chunk = Buffer.alloc(64 * 1024);
        let total = 0;
        const limit = maxBytes + 1;
        while (total < limit) {
            const n = readSync(fd, chunk, 0, Math.min(chunk.length, limit - total), null);
            if (n === 0)
                break;
            parts.push(Buffer.from(chunk.subarray(0, n)));
            total += n;
        }
        if (total > maxBytes) {
            throw new ReadFileRejectedError("oversize", `file exceeds ${maxBytes} bytes limit`);
        }
        return { buf: Buffer.concat(parts), mode: st.mode & 0o777 };
    }
    finally {
        closeSync(fd);
    }
}
function isBinaryBuffer(buf) {
    const end = Math.min(buf.length, BINARY_SNIFF_BYTES);
    for (let i = 0; i < end; i += 1) {
        if (buf[i] === 0)
            return true;
    }
    return false;
}
function sleepSyncMs(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function atomicWriteFile(abs, data, mode) {
    const dir = dirname(abs);
    let tmp = "";
    let fd = -1;
    for (let attempt = 0; attempt < 16; attempt += 1) {
        tmp = join(dir, `.ds-tmp-${process.pid.toString(36)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
        try {
            fd = openNoFollowSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
            break;
        }
        catch (error) {
            if (error?.code !== "EEXIST")
                throw error;
        }
    }
    if (fd < 0)
        throw new Error("failed to create unique temp file");
    try {
        let off = 0;
        while (off < data.length) {
            off += writeSync(fd, data, off, data.length - off);
        }
        if (!IS_WIN32)
            fchmodSync(fd, mode);
    }
    catch (error) {
        closeSync(fd);
        try {
            unlinkSync(tmp);
        }
        catch { }
        throw error;
    }
    closeSync(fd);
    const maxAttempts = IS_WIN32 ? 3 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
            renameSync(tmp, abs);
            return;
        }
        catch (error) {
            const code = error?.code;
            if (IS_WIN32 && attempt + 1 < maxAttempts && (code === "EPERM" || code === "EBUSY")) {
                sleepSyncMs(20);
                continue;
            }
            try {
                unlinkSync(tmp);
            }
            catch { }
            throw error;
        }
    }
}
export function splitFileLines(text) {
    if (text === "")
        return [];
    const lines = text.split(/\r?\n/);
    if (text.endsWith("\n"))
        lines.pop();
    return lines;
}
function execRead(ctx, args) {
    const { abs } = resolveContainedPath(ctx.rootDir, ctx.cwd, args.path, {
        blockProjectSecrets: ctx.blockProjectSecrets,
    });
    const { buf } = readRegularNoFollowFd(abs, MAX_WRITE_BYTES, ctx.rejectHardlinks);
    if (isBinaryBuffer(buf))
        return { ok: false, output: "error: binary file refused (contains NUL byte)" };
    const text = buf.toString("utf8");
    const lines = splitFileLines(text);
    const offset = typeof args.offset === "number" ? args.offset : 1;
    const limit = typeof args.limit === "number" ? args.limit : 400;
    const startIdx = Math.max(0, offset - 1);
    if (startIdx >= lines.length) {
        return { ok: true, output: `(EOF; total ${lines.length} lines)` };
    }
    const endIdx = Math.min(lines.length, startIdx + limit);
    const slice = lines.slice(startIdx, endIdx).map((line, i) => `${startIdx + i + 1}: ${line}`);
    const header = `[lines ${startIdx + 1}-${endIdx} of ${lines.length}]\n`;
    return { ok: true, output: truncateUtf8(`${header}${slice.join("\n")}`) };
}
function normalizeGlobPattern(pattern) {
    let p = pattern.replace(/\*{3,}/g, "**");
    let prev = "";
    while (p !== prev) {
        prev = p;
        p = p.replace(/(?:\*\*\/){2,}/g, "**/");
        p = p.replace(/\*\*\/\*\*(?!\/)/g, "**");
    }
    return p;
}
export function globToRegex(rawPattern) {
    const pattern = normalizeGlobPattern(rawPattern);
    let out = "^";
    let i = 0;
    while (i < pattern.length) {
        const ch = pattern[i];
        if (ch === "*") {
            if (pattern[i + 1] === "*") {
                if (pattern[i + 2] === "/") {
                    out += "(?:.*/)?";
                    i += 3;
                }
                else {
                    out += ".*";
                    i += 2;
                }
            }
            else {
                out += "[^/]*";
                i += 1;
            }
            continue;
        }
        if (ch === "?") {
            out += "[^/]";
            i += 1;
            continue;
        }
        if (ch === "{") {
            const close = pattern.indexOf("}", i + 1);
            if (close > i) {
                const alts = pattern.slice(i + 1, close).split(",").map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
                out += `(?:${alts.join("|")})`;
                i = close + 1;
                continue;
            }
        }
        if (ch === "[") {
            const close = pattern.indexOf("]", i + 1);
            if (close > i) {
                out += pattern.slice(i, close + 1);
                i = close + 1;
                continue;
            }
        }
        out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        i += 1;
    }
    out += "$";
    return new RegExp(out);
}
export function walkFiles(startAbs, rootReal, maxFiles, maxWalk = Math.max(MAX_GLOB_WALK, maxFiles), deadline, blockProjectSecrets = false) {
    const files = [];
    let walked = 0;
    let truncated = false;
    let timedOut = false;
    let limit = maxFiles;
    let unit = "files";
    const visit = (absDir) => {
        if (truncated || timedOut)
            return;
        if (deadline !== undefined && performance.now() >= deadline) {
            timedOut = true;
            return;
        }
        let names;
        try {
            names = readdirSync(absDir).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
        }
        catch {
            return;
        }
        for (const name of names) {
            if (truncated || timedOut)
                return;
            if (deadline !== undefined && (walked & 63) === 0 && performance.now() >= deadline) {
                timedOut = true;
                return;
            }
            if (fold(name) === ".git")
                continue;
            if (walked >= maxWalk) {
                truncated = true;
                if (files.length >= maxFiles) {
                    limit = maxFiles;
                    unit = "files";
                }
                else {
                    limit = maxWalk;
                    unit = "entries";
                }
                return;
            }
            walked += 1;
            const full = join(absDir, name);
            let st;
            try {
                st = lstatSync(full);
            }
            catch {
                continue;
            }
            if (st.isSymbolicLink())
                continue;
            if (st.isDirectory()) {
                if (blockProjectSecrets && isProjectSecretSegment(name))
                    continue;
                visit(full);
            }
            else if (st.isFile()) {
                const rel = relative(rootReal, full).split(sep).join("/");
                if (!hasGitComponent(rel) && !(blockProjectSecrets && isProjectSecretPath(rel))) {
                    if (files.length >= maxFiles) {
                        truncated = true;
                        limit = maxFiles;
                        unit = "files";
                        return;
                    }
                    files.push(full);
                }
            }
        }
    };
    let topSt;
    try {
        topSt = lstatSync(startAbs);
    }
    catch {
        return { files, truncated: false, timedOut: false, limit: maxFiles, unit: "files" };
    }
    if (topSt.isSymbolicLink())
        return { files, truncated: false, timedOut: false, limit: maxFiles, unit: "files" };
    if (topSt.isFile()) {
        if (maxFiles <= 0)
            return { files: [], truncated: true, timedOut: false, limit: maxFiles, unit: "files" };
        return { files: [startAbs], truncated: false, timedOut: false, limit: maxFiles, unit: "files" };
    }
    if (topSt.isDirectory())
        visit(startAbs);
    return { files, truncated, timedOut, limit, unit };
}
function appendTruncationSuffix(body, suffix) {
    if (suffix === "")
        return truncateUtf8(body);
    const budget = Math.max(0, MAX_TOOL_OUTPUT_BYTES - Buffer.byteLength(suffix, "utf8"));
    return `${truncateUtf8(body, budget)}${suffix}`;
}
function execGrep(ctx, args) {
    const pattern = args.pattern;
    if (pattern.length > MAX_GREP_PATTERN_CHARS) {
        return { ok: false, output: `error: grep pattern exceeds ${MAX_GREP_PATTERN_CHARS} chars` };
    }
    const useRegex = args.regex === true;
    const ignoreCase = args.ignoreCase === true;
    let re = null;
    if (useRegex) {
        try {
            re = new RegExp(pattern, ignoreCase ? "i" : "");
        }
        catch (error) {
            return { ok: false, output: `error: invalid regex: ${error instanceof Error ? error.message : String(error)}` };
        }
    }
    const needle = ignoreCase ? pattern.toLowerCase() : pattern;
    const rootReal = safeRealpath(ctx.rootDir);
    const cwdReal = safeRealpath(ctx.cwd);
    const rawPath = args.path || ".";
    const start = resolveContainedPath(ctx.rootDir, ctx.cwd, rawPath, {
        blockProjectSecrets: ctx.blockProjectSecrets,
    }).abs;
    let startSt;
    try {
        startSt = lstatSync(start);
    }
    catch (error) {
        const code = error?.code;
        return { ok: false, output: `error: path not accessible (${code ?? "error"}): ${rawPath}` };
    }
    if (startSt.isSymbolicLink()) {
        return { ok: false, output: `error: symlink traversal refused: ${rawPath}` };
    }
    if (!startSt.isFile() && !startSt.isDirectory()) {
        return { ok: false, output: `error: not a regular file or directory: ${rawPath}` };
    }
    const isSingleFile = startSt.isFile();
    const maxGrepMs = ctx.maxGrepMs ?? MAX_GREP_MS;
    const deadline = performance.now() + maxGrepMs;
    const maxFiles = ctx.maxGrepFiles ?? MAX_GREP_FILES;
    const maxWalk = ctx.maxWalkEntries ?? Math.max(MAX_GLOB_WALK, maxFiles);
    const walk = isSingleFile
        ? { files: [start], truncated: false, timedOut: false, limit: maxFiles, unit: "files" }
        : walkFiles(start, rootReal, maxFiles, maxWalk, deadline, ctx.blockProjectSecrets === true);
    const matches = [];
    let matchBytes = 0;
    let capTruncated = walk.timedOut === true;
    let byteCapTruncated = false;
    let skippedOversize = 0;
    let skippedUnreadable = 0;
    let truncatedLines = 0;
    let skippedLongLines = 0;
    for (const abs of walk.files) {
        if (capTruncated || performance.now() >= deadline || matches.length >= MAX_GREP_MATCHES || matchBytes >= MAX_GREP_MATCH_BYTES) {
            capTruncated = true;
            break;
        }
        let read;
        try {
            read = readRegularNoFollowFd(abs, MAX_GREP_FILE_BYTES, ctx.rejectHardlinks);
        }
        catch (error) {
            if (isSingleFile) {
                const msg = error instanceof Error ? error.message : String(error);
                return { ok: false, output: `error: cannot grep ${displayRelativePath(cwdReal, abs)}: ${msg}` };
            }
            if (error instanceof ReadFileRejectedError) {
                if (error.reason === "oversize")
                    skippedOversize += 1;
            }
            else {
                skippedUnreadable += 1;
            }
            continue;
        }
        if (isBinaryBuffer(read.buf)) {
            if (isSingleFile) {
                return { ok: false, output: `error: binary file refused for grep: ${displayRelativePath(cwdReal, abs)}` };
            }
            continue;
        }
        const rel = displayRelativePath(cwdReal, abs);
        const lines = splitFileLines(read.buf.toString("utf8"));
        for (let i = 0; i < lines.length; i += 1) {
            if ((i & 255) === 0 && performance.now() >= deadline) {
                capTruncated = true;
                break;
            }
            const line = lines[i];
            const lineTruncated = line.length > MAX_GREP_LINE_CHARS;
            if (lineTruncated && re !== null) {
                // Do not apply regexes to a prefix-truncated line (synthesizes fake `$` / boundary matches).
                skippedLongLines += 1;
                continue;
            }
            const searchLine = lineTruncated ? line.slice(0, MAX_GREP_LINE_CHARS) : line;
            if (lineTruncated)
                truncatedLines += 1;
            const hit = re !== null
                ? re.test(searchLine)
                : (ignoreCase ? searchLine.toLowerCase().includes(needle) : searchLine.includes(needle));
            if (hit) {
                const displayLine = lineTruncated ? `${searchLine}...[line truncated]` : searchLine;
                const entry = `${rel}:${i + 1}: ${displayLine}`;
                const entryBytes = Buffer.byteLength(entry, "utf8") + (matches.length > 0 ? 1 : 0);
                if (matches.length > 0 && matchBytes + entryBytes > MAX_GREP_MATCH_BYTES) {
                    capTruncated = true;
                    byteCapTruncated = true;
                    break;
                }
                matches.push(entry);
                matchBytes += entryBytes;
                if (matches.length >= MAX_GREP_MATCHES || matchBytes >= MAX_GREP_MATCH_BYTES) {
                    capTruncated = true;
                    if (matchBytes >= MAX_GREP_MATCH_BYTES)
                        byteCapTruncated = true;
                    break;
                }
            }
        }
        if (capTruncated)
            break;
    }
    const notices = [];
    if (walk.truncated) {
        notices.push(`search truncated at ${walk.limit} ${walk.unit}; narrow path/glob to search remaining files`);
    }
    if (capTruncated) {
        if (byteCapTruncated) {
            notices.push(`grep stopped at cap: ${Math.floor(MAX_GREP_MATCH_BYTES / 1024)} KiB match byte budget / ${MAX_GREP_MATCHES} matches / ${maxGrepMs}ms`);
        }
        else {
            notices.push(`grep stopped at cap: ${MAX_GREP_MATCHES} matches / ${maxGrepMs}ms`);
        }
    }
    if (skippedOversize > 0) {
        notices.push(`skipped ${skippedOversize} oversize file(s) (> ${Math.floor(MAX_GREP_FILE_BYTES / (1024 * 1024))} MiB)`);
    }
    if (skippedUnreadable > 0) {
        notices.push(`skipped ${skippedUnreadable} unreadable file(s)`);
    }
    if (skippedLongLines > 0) {
        notices.push(`skipped ${skippedLongLines} long line(s) (> ${MAX_GREP_LINE_CHARS} chars)`);
    }
    if (truncatedLines > 0) {
        notices.push(`${truncatedLines} long line(s) truncated at ${MAX_GREP_LINE_CHARS} chars`);
    }
    if (matches.length === 0) {
        if (notices.length > 0) {
            return { ok: true, output: `no matches (${notices.join("; ")})` };
        }
        return { ok: true, output: "(no matches)" };
    }
    const suffix = notices.length > 0 ? `\n[${notices.join("; ")}]` : "";
    return { ok: true, output: appendTruncationSuffix(matches.join("\n"), suffix) };
}
function execGlob(ctx, args) {
    const pattern = args.pattern;
    const rootReal = safeRealpath(ctx.rootDir);
    const cwdReal = safeRealpath(ctx.cwd);
    const baseAbs = resolveContainedPath(ctx.rootDir, ctx.cwd, args.path || ".", {
        blockProjectSecrets: ctx.blockProjectSecrets,
    }).abs;
    const regex = globToRegex(pattern);
    const maxGlobMs = ctx.maxGlobMs ?? MAX_GLOB_MS;
    const deadline = performance.now() + maxGlobMs;
    const maxFiles = ctx.maxGlobFiles ?? MAX_GLOB_WALK;
    const maxWalk = ctx.maxWalkEntries ?? Math.max(MAX_GLOB_WALK, maxFiles);
    const walk = walkFiles(baseAbs, rootReal, maxFiles, maxWalk, deadline, ctx.blockProjectSecrets === true);
    const baseWithinCwd = relativeWithinRoot(baseAbs, cwdReal) !== null;
    const baseEqualsCwd = foldPath(baseAbs) === foldPath(cwdReal);
    const matched = [];
    let resultsTruncated = false;
    let timedOut = walk.timedOut === true;
    let skippedLongPaths = 0;
    for (let i = 0; i < walk.files.length; i += 1) {
        if (timedOut || performance.now() >= deadline) {
            timedOut = true;
            break;
        }
        const abs = walk.files[i];
        const relFromCwd = displayRelativePath(cwdReal, abs);
        const relFromBase = baseEqualsCwd ? relFromCwd : displayRelativePath(baseAbs, abs);
        const baseTooLong = relFromBase.length > MAX_GLOB_PATH_CHARS;
        const cwdTooLong = relFromCwd.length > MAX_GLOB_PATH_CHARS;
        const checkCwd = !baseEqualsCwd && (baseWithinCwd || relFromCwd.startsWith("../"));
        if (baseTooLong && (!checkCwd || cwdTooLong)) {
            skippedLongPaths += 1;
            continue;
        }
        const hit = (!baseTooLong && regex.test(relFromBase))
            || (checkCwd && !cwdTooLong && regex.test(relFromCwd));
        if (hit) {
            if (matched.length >= MAX_GLOB_RESULTS) {
                resultsTruncated = true;
                break;
            }
            matched.push(relFromCwd);
        }
    }
    matched.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    const notices = [];
    if (walk.truncated) {
        notices.push(`search truncated at ${walk.limit} ${walk.unit}; narrow path/glob to search remaining files`);
    }
    if (timedOut) {
        notices.push(`glob stopped at cap: ${maxGlobMs}ms`);
    }
    if (resultsTruncated) {
        notices.push(`glob results capped at ${MAX_GLOB_RESULTS} files`);
    }
    if (skippedLongPaths > 0) {
        notices.push(`skipped ${skippedLongPaths} path(s) exceeding ${MAX_GLOB_PATH_CHARS} chars`);
    }
    if (matched.length === 0) {
        if (notices.length > 0) {
            return { ok: true, output: `no files matched (${notices.join("; ")})` };
        }
        return { ok: true, output: "(no files matched)" };
    }
    const suffix = notices.length > 0 ? `\n[${notices.join("; ")}]` : "";
    return { ok: true, output: appendTruncationSuffix(matched.join("\n"), suffix) };
}
function execList(ctx, args) {
    const maxDepth = Math.min(MAX_LIST_DEPTH, typeof args.depth === "number" ? args.depth : 2);
    const rootReal = safeRealpath(ctx.rootDir);
    const cwdReal = safeRealpath(ctx.cwd);
    const rawPath = args.path || ".";
    const startAbs = resolveContainedPath(ctx.rootDir, ctx.cwd, rawPath, {
        blockProjectSecrets: ctx.blockProjectSecrets,
    }).abs;
    let rootSt;
    try {
        rootSt = lstatSync(startAbs);
    }
    catch (error) {
        const code = error?.code;
        return { ok: false, output: `error: path not accessible (${code ?? "error"}): ${rawPath}` };
    }
    if (rootSt.isSymbolicLink()) {
        return { ok: false, output: `error: symlink traversal refused: ${rawPath}` };
    }
    if (!rootSt.isDirectory()) {
        return { ok: false, output: `error: not a directory: ${rawPath}` };
    }
    let rootNames;
    try {
        rootNames = readdirSync(startAbs).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    }
    catch (error) {
        const code = error?.code;
        return { ok: false, output: `error: cannot list directory (${code ?? (error instanceof Error ? error.message : String(error))}): ${rawPath}` };
    }
    const entries = [];
    let truncated = false;
    const visit = (absDir, depth, preReadNames) => {
        if (entries.length >= MAX_LIST_ENTRIES) {
            truncated = true;
            return;
        }
        let names;
        if (preReadNames !== undefined) {
            names = preReadNames;
        }
        else {
            try {
                names = readdirSync(absDir).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
            }
            catch {
                return;
            }
        }
        for (const name of names) {
            if (entries.length >= MAX_LIST_ENTRIES) {
                truncated = true;
                return;
            }
            if (fold(name) === ".git") {
                entries.push(`${displayRelativePath(cwdReal, join(absDir, name))}/ [hidden]`);
                continue;
            }
            const full = join(absDir, name);
            if (ctx.blockProjectSecrets) {
                const rootRel = relative(rootReal, full).split(sep).join("/");
                if (isProjectSecretPath(rootRel))
                    continue;
            }
            let st;
            try {
                st = lstatSync(full);
            }
            catch {
                continue;
            }
            const rel = displayRelativePath(cwdReal, full);
            if (st.isSymbolicLink()) {
                if (ctx.blockProjectSecrets) {
                    const targetReal = safeRealpath(full);
                    const targetRel = relativeWithinRoot(targetReal, rootReal);
                    if (isProjectSecretPath(targetRel ?? targetReal))
                        continue;
                }
                entries.push(`${rel} [symlink]`);
            }
            else if (st.isDirectory()) {
                entries.push(`${rel}/`);
                if (depth < maxDepth)
                    visit(full, depth + 1);
            }
            else {
                entries.push(rel);
            }
        }
    };
    visit(startAbs, 1, rootNames);
    if (entries.length === 0)
        return { ok: true, output: "(empty directory)" };
    const suffix = truncated ? `\n...[list capped at ${MAX_LIST_ENTRIES} entries]` : "";
    return { ok: true, output: appendTruncationSuffix(entries.join("\n"), suffix) };
}
function countOverlapping(haystack, needle) {
    let count = 0;
    let pos = 0;
    while (pos <= haystack.length - needle.length) {
        const idx = haystack.indexOf(needle, pos);
        if (idx < 0)
            break;
        count += 1;
        if (count >= 2)
            break;
        pos = idx + 1;
    }
    return count;
}
function normalizeCrlfWithMap(raw) {
    const chunks = [];
    const toRaw = new Int32Array(raw.length + 1);
    let normLen = 0;
    let segStart = 0;
    for (let i = 0; i < raw.length; i += 1) {
        if (raw.charCodeAt(i) === 0x0d && i + 1 < raw.length && raw.charCodeAt(i + 1) === 0x0a) {
            if (i > segStart)
                chunks.push(raw.slice(segStart, i));
            chunks.push("\n");
            toRaw[normLen++] = i;
            i += 1;
            segStart = i + 1;
        }
        else {
            toRaw[normLen++] = i;
        }
    }
    if (segStart < raw.length)
        chunks.push(raw.slice(segStart));
    toRaw[normLen] = raw.length;
    return { text: chunks.join(""), toRaw };
}
function execEdit(ctx, args) {
    const oldText = args.oldText;
    const newText = args.newText;
    if (oldText === "")
        return { ok: false, output: "error: oldText must not be empty" };
    if (oldText === newText)
        return { ok: false, output: "error: oldText and newText are identical" };
    const cwdReal = safeRealpath(ctx.cwd);
    const { abs } = resolveContainedPath(ctx.rootDir, ctx.cwd, args.path, {
        blockProjectSecrets: ctx.blockProjectSecrets,
    });
    const displayPath = displayRelativePath(cwdReal, abs);
    const { buf, mode } = readRegularNoFollowFd(abs, MAX_WRITE_BYTES, false);
    if (isBinaryBuffer(buf))
        return { ok: false, output: "error: binary file refused for edit" };
    const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
    const payloadBuf = hasBom ? buf.subarray(3) : buf;
    let rawText;
    try {
        rawText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(payloadBuf);
    }
    catch {
        return { ok: false, output: `error: invalid UTF-8 file refused for edit: ${displayPath}` };
    }
    const usesCrlf = rawText.includes("\r\n");
    let updated;
    if (usesCrlf) {
        const { text: normText, toRaw } = normalizeCrlfWithMap(rawText);
        const normOld = oldText.replace(/\r\n/g, "\n");
        const count = countOverlapping(normText, normOld);
        if (count === 0) {
            return { ok: false, output: `error: oldText not found in ${displayPath}` };
        }
        if (count > 1) {
            return { ok: false, output: `error: oldText matched ${count} times (including overlaps) in ${displayPath}; provide more context so it matches exactly once` };
        }
        const normIdx = normText.indexOf(normOld);
        const rawStart = toRaw[normIdx];
        const rawEnd = toRaw[normIdx + normOld.length];
        const rawMatched = rawText.slice(rawStart, rawEnd);
        const useCrlfForReplacement = rawMatched.includes("\r\n") || !rawMatched.includes("\n");
        const normNew = newText.replace(/\r\n/g, "\n");
        const replacement = useCrlfForReplacement ? normNew.replace(/\n/g, "\r\n") : normNew;
        updated = `${rawText.slice(0, rawStart)}${replacement}${rawText.slice(rawEnd)}`;
    }
    else {
        const count = countOverlapping(rawText, oldText);
        if (count === 0) {
            return { ok: false, output: `error: oldText not found in ${displayPath}` };
        }
        if (count > 1) {
            return { ok: false, output: `error: oldText matched ${count} times (including overlaps) in ${displayPath}; provide more context so it matches exactly once` };
        }
        const idx = rawText.indexOf(oldText);
        updated = `${rawText.slice(0, idx)}${newText}${rawText.slice(idx + oldText.length)}`;
    }
    const outBuf = hasBom
        ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(updated, "utf8")])
        : Buffer.from(updated, "utf8");
    if (outBuf.equals(buf)) {
        return { ok: false, output: `error: edit produced no changes in ${displayPath}` };
    }
    if (outBuf.length > MAX_WRITE_BYTES) {
        return { ok: false, output: `error: resulting file exceeds ${MAX_WRITE_BYTES} bytes` };
    }
    atomicWriteFile(abs, outBuf, mode);
    return { ok: true, output: `edited ${displayPath} (1 replacement, ${outBuf.length} bytes)` };
}
function execWrite(ctx, args) {
    const rawPath = args.path;
    if (rawPath.endsWith("/") || (IS_WIN32 && rawPath.endsWith("\\"))) {
        return { ok: false, output: rawPath.endsWith("/") ? "error: write path must not end with '/'" : "error: write path must not end with '\\'" };
    }
    const content = args.content;
    const outBuf = Buffer.from(content, "utf8");
    if (outBuf.length > MAX_WRITE_BYTES) {
        return { ok: false, output: `error: content exceeds ${MAX_WRITE_BYTES} bytes` };
    }
    const cwdReal = safeRealpath(ctx.cwd);
    const { abs } = resolveContainedPath(ctx.rootDir, ctx.cwd, rawPath, {
        allowMissingLeaf: true,
        createParents: true,
        blockProjectSecrets: ctx.blockProjectSecrets,
    });
    const displayPath = displayRelativePath(cwdReal, abs);
    let mode = 0o644;
    try {
        const st = lstatSync(abs);
        if (st.isSymbolicLink())
            return { ok: false, output: `error: refusing to overwrite symlink ${displayPath}` };
        if (st.isDirectory())
            return { ok: false, output: `error: target is a directory ${displayPath}` };
        if (!st.isFile())
            return { ok: false, output: `error: refusing to overwrite non-regular file ${displayPath}` };
        mode = st.mode & 0o777;
    }
    catch (error) {
        if (!absent(error))
            throw error;
    }
    atomicWriteFile(abs, outBuf, mode);
    return { ok: true, output: `wrote ${displayPath} (${outBuf.length} bytes)` };
}
export function executeFileTool(ctx, name, args) {
    const check = validateToolCallArgs(ctx.role, name, args);
    if (!check.ok)
        return { ok: false, output: `error: ${check.error}` };
    try {
        switch (name) {
            case "read": return execRead(ctx, check.args);
            case "grep": return execGrep(ctx, check.args);
            case "glob": return execGlob(ctx, check.args);
            case "list": return execList(ctx, check.args);
            case "edit": return execEdit(ctx, check.args);
            case "write": return execWrite(ctx, check.args);
            default: return { ok: false, output: `error: tool '${name}' is not a file tool` };
        }
    }
    catch (error) {
        return { ok: false, output: `error: ${error instanceof Error ? error.message : String(error)}` };
    }
}
