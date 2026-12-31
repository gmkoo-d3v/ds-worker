import { escapeRegExp } from "../platform/guards.mjs";
import { lstatSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fold, foldPath } from "../platform/io.mjs";
import { MAX_TOOL_OUTPUT_BYTES, truncateUtf8 } from "./tools-schema.mjs";
import { hasGitComponent, isProjectSecretSegment, isProjectSecretPath, safeRealpath, relativeWithinRoot, resolveContainedPath, displayRelativePath, } from "./tools-paths.mjs";
import { ReadFileRejectedError, readRegularNoFollowFd, isBinaryBuffer, splitFileLines } from "./tools-fs.mjs";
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
                const alts = pattern.slice(i + 1, close).split(",").map(escapeRegExp);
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
        out += escapeRegExp(ch);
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
function prepareGrepWalk(ctx, args) {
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
    return { walk, cwdReal, deadline, maxGrepMs, isSingleFile };
}
export function execGrep(ctx, args) {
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
    const search = prepareGrepWalk(ctx, args);
    if ("ok" in search)
        return search;
    const { walk, cwdReal, deadline, maxGrepMs, isSingleFile } = search;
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
export function execGlob(ctx, args) {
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
export function execList(ctx, args) {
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
