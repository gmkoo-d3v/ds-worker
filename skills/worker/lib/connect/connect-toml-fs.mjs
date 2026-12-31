import { fsyncDir, writeAllSync } from "../platform/fs-retry.mjs";
import { StaleLockRecovery } from "../platform/lock-file.mjs";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, copyFileSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, readFileSync, readSync, renameSync, unlinkSync, utimesSync, writeFileSync, } from "node:fs";
import { dirname, join, parse, resolve, sep } from "node:path";
import { overlapsPi, validateConfigDirAncestors } from "../config/config.mjs";
import { IS_WIN32, absent, openNoFollowSync } from "../platform/io.mjs";
import { CodexMcpError } from "./connect-toml-lex.mjs";
const MAX_CODEX_CONFIG_BYTES = 2 * 1024 * 1024;
const CODEX_LOCK_STALE_MS = 60_000;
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
    return a.identity.dev === b.identity.dev
        && a.identity.ino === b.identity.ino
        && a.stat.size === b.stat.size
        && a.stat.mtimeMs === b.stat.mtimeMs
        && a.stat.ctimeMs === b.stat.ctimeMs
        && a.sha256 === b.sha256;
}
function tryRecoverStaleCodexLock(lockPath, dir) {
    return new StaleLockRecovery().tryRecover(lockPath, dir, {
        staleMs: CODEX_LOCK_STALE_MS,
        allowDirectory: false,
        staleAsidePrefix: ".config.toml.lock.stale-",
    });
}
function recoverLockIdentity(fd, path) {
    try {
        return fstatSync(fd, { bigint: true });
    }
    catch { }
    try {
        const marker = randomBytes(32);
        writeAllSync(fd, marker);
        const stat = lstatSync(path, { bigint: true });
        if (stat.isFile() && stat.size === BigInt(marker.length) && readFileSync(path).equals(marker))
            return stat;
    }
    catch { }
    return null;
}
export function withCodexConfigLock(codexConfig, fn) {
    const absConfig = resolve(codexConfig);
    const dir = dirname(absConfig);
    const lockPath = `${absConfig}.lock`;
    let lockFd = -1;
    let lockStat = null;
    const release = () => {
        try {
            const cur = lstatSync(lockPath, { bigint: true, throwIfNoEntry: false });
            if (cur?.isFile() && lockStat && cur.dev === lockStat.dev && cur.ino === lockStat.ino)
                unlinkSync(lockPath);
        }
        catch { }
    };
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
        lockStat = fstatSync(lockFd, { bigint: true });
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
            lockStat ??= recoverLockIdentity(lockFd, lockPath);
            try {
                closeSync(lockFd);
            }
            catch { }
            lockFd = -1;
        }
        release();
        throw error;
    }
    try {
        return fn();
    }
    finally {
        release();
    }
}
export function checkCodexPathSafety(codexHome, codexConfig, home, env) {
    if (overlapsPi(codexHome, undefined, home, env) || overlapsPi(codexConfig, undefined, home, env)) {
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
        return { exists: true, bytes, text: bytes.toString("utf8"), stat, identity: fstatSync(fd, { bigint: true }), sha256 };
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
        fsyncDir(dir, { noFollow: true });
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
