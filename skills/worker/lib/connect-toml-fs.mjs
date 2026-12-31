import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, copyFileSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, readSync, renameSync, unlinkSync, utimesSync, writeFileSync, writeSync, } from "node:fs";
import { dirname, join, parse, resolve, sep } from "node:path";
import { overlapsPi, validateConfigDirAncestors } from "./config.mjs";
import { IS_WIN32, absent, openNoFollowSync } from "./io.mjs";
import { CodexMcpError } from "./connect-toml-lex.mjs";
const MAX_CODEX_CONFIG_BYTES = 2 * 1024 * 1024;
const CODEX_LOCK_STALE_MS = 60_000;
const MAX_CODEX_LOCK_META_BYTES = 4096;
function writeAllSync(fd, data) {
    let off = 0;
    while (off < data.length) {
        off += writeSync(fd, data, off, data.length - off);
    }
}
export function backupFile(file, stdout, snapshot) {
    const stat = snapshot?.stat ?? lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new CodexMcpError(`refused to back up non-regular file: ${file}`);
    }
    const mode = (stat.mode & 0o777) || 0o600;
    for (;;) {
        const copy = `${file}.bak.${randomBytes(6).toString("base64url").slice(0, 6)}`;
        let fd = -1;
        try {
            if (snapshot !== undefined) {
                fd = openNoFollowSync(copy, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
                writeAllSync(fd, snapshot.bytes);
                fchmodSync(fd, mode);
                fsyncSync(fd);
                closeSync(fd);
                fd = -1;
                utimesSync(copy, stat.atime, stat.mtime);
            }
            else {
                writeFileSync(copy, "", { flag: "wx", mode: 0o600 });
                copyFileSync(file, copy);
                chmodSync(copy, mode);
                utimesSync(copy, stat.atime, stat.mtime);
            }
            stdout.write(`backed up ${file} -> ${copy}\n`);
            return;
        }
        catch (error) {
            if (fd >= 0) {
                try {
                    closeSync(fd);
                }
                catch { }
            }
            if (error.code !== "EEXIST")
                throw error;
        }
    }
}
export function sameCodexSnapshot(a, b) {
    if (!a.exists && !b.exists)
        return true;
    if (!a.exists || !b.exists)
        return false;
    return a.stat.dev === b.stat.dev
        && a.stat.ino === b.stat.ino
        && a.stat.size === b.stat.size
        && a.stat.mtimeMs === b.stat.mtimeMs
        && a.stat.ctimeMs === b.stat.ctimeMs
        && a.sha256 === b.sha256;
}
function isPidDead(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return false;
    }
    catch (error) {
        return error?.code === "ESRCH";
    }
}
function parseCodexLockPid(raw) {
    const trimmed = raw.trim();
    if (trimmed === "")
        return null;
    if (trimmed.startsWith("{")) {
        try {
            const parsed = JSON.parse(trimmed);
            const pid = typeof parsed.pid === "number" ? parsed.pid : NaN;
            if (Number.isSafeInteger(pid) && pid > 0)
                return pid;
        }
        catch {
            return null;
        }
        return null;
    }
    const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? "";
    if (/^\d+$/.test(firstLine)) {
        const pid = Number(firstLine);
        if (Number.isSafeInteger(pid) && pid > 0)
            return pid;
    }
    return null;
}
function readSmallCodexLockFile(file, expectedDev, expectedIno) {
    let fd = -1;
    try {
        fd = openNoFollowSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
        const st = fstatSync(fd);
        if (!st.isFile() || st.dev !== expectedDev || st.ino !== expectedIno)
            return null;
        const buf = Buffer.alloc(MAX_CODEX_LOCK_META_BYTES);
        const n = readSync(fd, buf, 0, buf.length, 0);
        return buf.subarray(0, n).toString("utf8");
    }
    catch {
        return null;
    }
    finally {
        if (fd >= 0) {
            try {
                closeSync(fd);
            }
            catch { }
        }
    }
}
function tryRecoverStaleCodexLock(lockPath, dir) {
    let st;
    try {
        st = lstatSync(lockPath, { throwIfNoEntry: false });
    }
    catch {
        return false;
    }
    if (st === undefined)
        return true;
    if (st.isSymbolicLink() || !st.isFile())
        return false;
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== uid)
        return false;
    const raw = readSmallCodexLockFile(lockPath, st.dev, st.ino);
    const ownerPid = raw !== null ? parseCodexLockPid(raw) : null;
    const stale = ownerPid !== null
        ? isPidDead(ownerPid)
        : (Date.now() - st.mtimeMs >= CODEX_LOCK_STALE_MS);
    if (!stale)
        return false;
    let cur;
    try {
        cur = lstatSync(lockPath, { throwIfNoEntry: false });
    }
    catch {
        return false;
    }
    if (cur === undefined)
        return true;
    if (cur.isSymbolicLink() || !cur.isFile() || cur.dev !== st.dev || cur.ino !== st.ino)
        return false;
    const staleAside = join(dir, `.config.toml.lock.stale-${process.pid.toString(36)}-${randomBytes(6).toString("hex")}`);
    try {
        renameSync(lockPath, staleAside);
    }
    catch (error) {
        return absent(error);
    }
    try {
        unlinkSync(staleAside);
    }
    catch { }
    return true;
}
export function withCodexConfigLock(codexConfig, fn) {
    const absConfig = resolve(codexConfig);
    const dir = dirname(absConfig);
    const lockPath = `${absConfig}.lock`;
    let lockFd = -1;
    let lockStat = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            lockFd = openNoFollowSync(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
            break;
        }
        catch (error) {
            const code = error?.code;
            if (code === "ELOOP") {
                throw new CodexMcpError(`refused codex mcp: lock file must not be a symlink (${lockPath})`);
            }
            if (code === "EEXIST") {
                if (attempt === 0 && tryRecoverStaleCodexLock(lockPath, dir)) {
                    continue;
                }
                throw new CodexMcpError(`concurrent Codex config update or leftover lock at ${lockPath}; aborting write`);
            }
            throw new CodexMcpError(`cannot acquire lock ${lockPath}: ${code ?? (error instanceof Error ? error.message : String(error))}`);
        }
    }
    if (lockFd < 0) {
        throw new CodexMcpError(`concurrent Codex config update or leftover lock at ${lockPath}; aborting write`);
    }
    try {
        lockStat = fstatSync(lockFd);
        const meta = Buffer.from(JSON.stringify({ pid: process.pid, createdAtMs: Date.now() }) + "\n", "utf8");
        writeAllSync(lockFd, meta);
        fchmodSync(lockFd, 0o600);
        try {
            fsyncSync(lockFd);
        }
        catch { }
        closeSync(lockFd);
        lockFd = -1;
    }
    catch (error) {
        if (lockFd >= 0) {
            try {
                closeSync(lockFd);
            }
            catch { }
            lockFd = -1;
        }
        if (lockStat !== null) {
            try {
                const cur = lstatSync(lockPath, { throwIfNoEntry: false });
                if (cur !== undefined && !cur.isSymbolicLink() && cur.isFile() && cur.dev === lockStat.dev && cur.ino === lockStat.ino) {
                    unlinkSync(lockPath);
                }
            }
            catch { }
        }
        else {
            try {
                unlinkSync(lockPath);
            }
            catch { }
        }
        throw error;
    }
    try {
        return fn();
    }
    finally {
        try {
            const cur = lstatSync(lockPath, { throwIfNoEntry: false });
            if (cur !== undefined && !cur.isSymbolicLink() && cur.isFile() && cur.dev === lockStat.dev && cur.ino === lockStat.ino) {
                unlinkSync(lockPath);
            }
        }
        catch { }
    }
}
export function checkCodexPathSafety(codexHome, codexConfig, home) {
    if (overlapsPi(codexHome, undefined, home) || overlapsPi(codexConfig, undefined, home)) {
        throw new CodexMcpError(`refused codex mcp: path (${codexConfig}) overlaps ~/.pi`);
    }
    const parentErr = validateConfigDirAncestors(dirname(resolve(codexConfig)), { allowMissing: true });
    if (parentErr !== null) {
        throw new CodexMcpError(`refused codex mcp: ${parentErr} (${dirname(resolve(codexConfig))})`);
    }
}
export function readCodexConfigNoFollow(codexConfig) {
    const ls = lstatSync(codexConfig, { throwIfNoEntry: false });
    if (ls !== undefined) {
        if (ls.isSymbolicLink()) {
            throw new CodexMcpError(`refused codex mcp: config file must not be a symlink (${codexConfig})`);
        }
        if (!ls.isFile()) {
            throw new CodexMcpError(`refused codex mcp: config path is not a regular file (${codexConfig})`);
        }
    }
    let fd;
    try {
        fd = openNoFollowSync(codexConfig, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    }
    catch (error) {
        if (absent(error)) {
            return { exists: false, bytes: Buffer.alloc(0), text: "", stat: null, sha256: "" };
        }
        const code = error?.code;
        if (code === "ELOOP") {
            throw new CodexMcpError(`refused codex mcp: config file must not be a symlink (${codexConfig})`);
        }
        throw new CodexMcpError(`cannot open ${codexConfig}: ${code ?? (error instanceof Error ? error.message : String(error))}`);
    }
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) {
            throw new CodexMcpError(`refused codex mcp: config path is not a regular file (${codexConfig})`);
        }
        const parts = [];
        const chunk = Buffer.alloc(64 * 1024);
        let total = 0;
        const limit = MAX_CODEX_CONFIG_BYTES + 1;
        while (total < limit) {
            const n = readSync(fd, chunk, 0, Math.min(chunk.length, limit - total), null);
            if (n === 0)
                break;
            parts.push(Buffer.from(chunk.subarray(0, n)));
            total += n;
        }
        if (total > MAX_CODEX_CONFIG_BYTES) {
            throw new CodexMcpError(`refused codex mcp: ${codexConfig} exceeds 2 MiB limit`);
        }
        const bytes = Buffer.concat(parts);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        return { exists: true, bytes, text: bytes.toString("utf8"), stat, sha256 };
    }
    finally {
        closeSync(fd);
    }
}
export function ensureCodexDirSafe(dir) {
    const absDir = resolve(dir);
    const preErr = validateConfigDirAncestors(absDir, { allowMissing: true });
    if (preErr !== null) {
        throw new CodexMcpError(`refused codex mcp: ${preErr} (${absDir})`);
    }
    const root = parse(absDir).root || sep;
    const rest = absDir.slice(root.length);
    const segs = rest.split(IS_WIN32 ? /[\\/]/ : "/").filter(Boolean);
    let cur = root;
    for (const seg of segs) {
        const next = cur === root ? `${root}${seg}` : `${cur}${sep}${seg}`;
        try {
            const st = lstatSync(next);
            if (st.isSymbolicLink()) {
                cur = next;
                continue;
            }
            if (!st.isDirectory()) {
                throw new CodexMcpError(`refused codex mcp: parent path is not a directory (${next})`);
            }
        }
        catch (error) {
            if (error instanceof CodexMcpError)
                throw error;
            if (!absent(error))
                throw error;
            mkdirSync(next, { mode: 0o700 });
            if (!IS_WIN32) {
                try {
                    const createdSt = lstatSync(next);
                    if (!createdSt.isSymbolicLink() && createdSt.isDirectory()) {
                        chmodSync(next, 0o700);
                    }
                }
                catch { }
            }
        }
        cur = next;
    }
    const postErr = validateConfigDirAncestors(absDir, { allowMissing: false });
    if (postErr !== null) {
        throw new CodexMcpError(`refused codex mcp: ${postErr} (${absDir})`);
    }
}
function fsyncDirectory(dir) {
    if (IS_WIN32)
        return;
    let fd = -1;
    try {
        fd = openNoFollowSync(dir, constants.O_RDONLY);
        fsyncSync(fd);
    }
    catch {
    }
    finally {
        if (fd >= 0)
            closeSync(fd);
    }
}
export function writeCodexConfigAtomic(codexConfig, nextText, mode, expected) {
    const dir = dirname(resolve(codexConfig));
    const data = Buffer.from(nextText, "utf8");
    if (data.length > MAX_CODEX_CONFIG_BYTES) {
        throw new CodexMcpError(`refused codex mcp: resulting ${codexConfig} exceeds 2 MiB limit`);
    }
    let tmpPath = "";
    let fd = -1;
    for (let attempt = 0; attempt < 16; attempt += 1) {
        tmpPath = join(dir, `.config.toml.tmp-${process.pid.toString(36)}-${randomBytes(6).toString("hex")}`);
        try {
            fd = openNoFollowSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
            break;
        }
        catch (error) {
            if (error?.code !== "EEXIST")
                throw error;
        }
    }
    if (fd < 0) {
        throw new CodexMcpError("failed to create unique temporary file for Codex config");
    }
    try {
        writeAllSync(fd, data);
        fchmodSync(fd, mode);
        fsyncSync(fd);
        closeSync(fd);
        fd = -1;
        const latest = readCodexConfigNoFollow(codexConfig);
        if (!sameCodexSnapshot(latest, expected)) {
            throw new CodexMcpError(`refused codex mcp: ${codexConfig} was modified concurrently; aborting write`);
        }
        renameSync(tmpPath, codexConfig);
        tmpPath = "";
        fsyncDirectory(dir);
    }
    finally {
        if (fd >= 0) {
            try {
                closeSync(fd);
            }
            catch { }
        }
        if (tmpPath !== "") {
            try {
                unlinkSync(tmpPath);
            }
            catch { }
        }
    }
}
