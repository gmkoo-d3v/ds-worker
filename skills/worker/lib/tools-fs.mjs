import { closeSync, constants, fchmodSync, fstatSync, lstatSync, readSync, renameSync, unlinkSync, writeSync, } from "node:fs";
import { dirname, join } from "node:path";
import { IS_WIN32, absent, openNoFollowSync } from "./io.mjs";
import { MAX_WRITE_BYTES, truncateUtf8 } from "./tools-schema.mjs";
import { safeRealpath, resolveContainedPath, displayRelativePath } from "./tools-paths.mjs";
const BINARY_SNIFF_BYTES = 8 * 1024;
export class ReadFileRejectedError extends Error {
    reason;
    constructor(reason, message) {
        super(message);
        this.name = "ReadFileRejectedError";
        this.reason = reason;
    }
}
export function readRegularNoFollowFd(abs, maxBytes, rejectHardlinks) {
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
export function isBinaryBuffer(buf) {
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
export function execRead(ctx, args) {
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
export function execEdit(ctx, args) {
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
export function execWrite(ctx, args) {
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
