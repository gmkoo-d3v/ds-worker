import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, readSync, renameSync, rmdirSync, unlinkSync, writeSync, } from "node:fs";
import { join, parse, resolve, sep } from "node:path";
import { IS_WIN32, absent, openNoFollowSync } from "./io.mjs";
import { SetupError, checkParentDirSafe } from "./setup-storage-validate.mjs";
const LOCK_STALE_MS = 60_000;
const MAX_LOCK_META_BYTES = 4096;
export function ensureConfigDir(dir) {
    const absDir = resolve(dir);
    checkParentDirSafe(absDir, true);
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
                throw new SetupError(`config parent path is not a directory: ${next}`, 2);
            }
        }
        catch (error) {
            if (error instanceof SetupError)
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
    checkParentDirSafe(absDir, false);
}
let cachedWinUserSid = null;
function currentWindowsUserSid() {
    if (cachedWinUserSid !== null)
        return cachedWinUserSid;
    const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value"], { encoding: "utf8", timeout: 10_000, windowsHide: true });
    const sid = res.status === 0 && typeof res.stdout === "string" ? res.stdout.trim() : "";
    if (!/^S-1-\d+(?:-\d+)+$/.test(sid)) {
        throw new SetupError("failed to resolve current Windows user SID for NTFS ACL hardening", 2);
    }
    cachedWinUserSid = sid;
    return sid;
}
export function hardenWindowsDirectKeyAcl(filePath) {
    const sid = currentWindowsUserSid();
    const res = spawnSync("icacls.exe", [filePath, "/inheritance:r", "/grant:r", `*${sid}:(R,W)`], {
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
    });
    if (res.error !== undefined || res.status !== 0) {
        throw new SetupError(`failed to harden NTFS ACL on ${filePath}`, 2);
    }
}
function sleepSyncMs(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
export function renameWithWinRetry(src, dst) {
    const maxAttempts = IS_WIN32 ? 3 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
            renameSync(src, dst);
            return;
        }
        catch (error) {
            const code = error?.code;
            if (IS_WIN32 && attempt + 1 < maxAttempts && (code === "EPERM" || code === "EBUSY")) {
                sleepSyncMs(20);
                continue;
            }
            throw error;
        }
    }
}
export function fsyncDirectory(dir) {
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
export function toConfigWriteError(error, absFile) {
    if (error instanceof SetupError)
        return error;
    const code = error?.code;
    if (code === "EACCES" || code === "EPERM" || code === "EROFS" || code === "EISDIR") {
        const detail = code === "EROFS"
            ? "read-only filesystem"
            : code === "EISDIR"
                ? "target path is a directory"
                : "permission denied";
        return new SetupError(`cannot write config file ${absFile}: ${detail} (${code})`, 2, code);
    }
    return error;
}
function readSmallNoFollow(file) {
    let fd = -1;
    try {
        fd = openNoFollowSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
        const st = fstatSync(fd);
        if (!st.isFile())
            return null;
        const buf = Buffer.alloc(MAX_LOCK_META_BYTES);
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
function parseLockMeta(raw) {
    const trimmed = raw.trim();
    if (trimmed === "")
        return null;
    if (trimmed.startsWith("{")) {
        try {
            const parsed = JSON.parse(trimmed);
            const pid = typeof parsed.pid === "number" ? parsed.pid : NaN;
            const createdAtMs = typeof parsed.createdAtMs === "number" ? parsed.createdAtMs : 0;
            const dev = typeof parsed.dev === "number" ? parsed.dev : undefined;
            const ino = typeof parsed.ino === "number" ? parsed.ino : undefined;
            if (Number.isSafeInteger(pid) && pid > 0) {
                return { pid, createdAtMs, dev, ino };
            }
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
            return { pid, createdAtMs: 0 };
    }
    return null;
}
export function writeLockMeta(lockMeta, lockStat) {
    let fd = -1;
    try {
        fd = openNoFollowSync(lockMeta, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
        const payload = Buffer.from(JSON.stringify({ pid: process.pid, createdAtMs: Date.now(), dev: lockStat.dev, ino: lockStat.ino }), "utf8");
        let off = 0;
        while (off < payload.length) {
            off += writeSync(fd, payload, off, payload.length - off);
        }
        return fstatSync(fd).ino;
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
export function tryRecoverStaleConfigLock(lock, lockMeta, dir) {
    let st;
    try {
        st = lstatSync(lock, { throwIfNoEntry: false });
    }
    catch {
        return false;
    }
    if (st === undefined)
        return true;
    if (st.isSymbolicLink())
        return false;
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== uid)
        return false;
    if (!st.isDirectory() && !st.isFile())
        return false;
    let ownerPid = null;
    let metaMatchesLock = false;
    if (st.isDirectory()) {
        const rawMeta = readSmallNoFollow(lockMeta);
        if (rawMeta !== null) {
            const meta = parseLockMeta(rawMeta);
            if (meta !== null && meta.dev === st.dev && meta.ino === st.ino) {
                ownerPid = meta.pid;
                metaMatchesLock = true;
            }
        }
        if (ownerPid === null) {
            const rawInside = readSmallNoFollow(join(lock, "owner"));
            if (rawInside !== null) {
                const meta = parseLockMeta(rawInside);
                if (meta !== null)
                    ownerPid = meta.pid;
            }
        }
    }
    else {
        const rawFile = readSmallNoFollow(lock);
        if (rawFile !== null) {
            const meta = parseLockMeta(rawFile);
            if (meta !== null)
                ownerPid = meta.pid;
        }
    }
    let stale = false;
    if (ownerPid !== null) {
        stale = isPidDead(ownerPid);
    }
    else {
        stale = Date.now() - st.mtimeMs >= LOCK_STALE_MS;
    }
    if (!stale)
        return false;
    let cur;
    try {
        cur = lstatSync(lock, { throwIfNoEntry: false });
    }
    catch {
        return false;
    }
    if (cur === undefined)
        return true;
    if (cur.dev !== st.dev || cur.ino !== st.ino || cur.isSymbolicLink())
        return false;
    const staleAside = join(dir, `.config.lock.stale-${process.pid.toString(36)}-${randomBytes(6).toString("hex")}`);
    try {
        renameSync(lock, staleAside);
    }
    catch (error) {
        return absent(error);
    }
    try {
        const movedSt = lstatSync(staleAside, { throwIfNoEntry: false });
        if (movedSt?.isDirectory()) {
            try {
                unlinkSync(join(staleAside, "owner"));
            }
            catch { }
            try {
                rmdirSync(staleAside);
            }
            catch { }
        }
        else if (movedSt !== undefined) {
            try {
                unlinkSync(staleAside);
            }
            catch { }
        }
    }
    catch { }
    if (metaMatchesLock) {
        try {
            const rawMetaAfter = readSmallNoFollow(lockMeta);
            const parsedAfter = rawMetaAfter === null ? null : parseLockMeta(rawMetaAfter);
            if (parsedAfter !== null && parsedAfter.dev === st.dev && parsedAfter.ino === st.ino) {
                unlinkSync(lockMeta);
            }
        }
        catch { }
    }
    return true;
}
