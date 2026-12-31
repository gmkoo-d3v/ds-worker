import { FsRetry, WIN_RENAME_BASIC_POLICY, fsyncDir, writeAllSync } from "../platform/fs-retry.mjs";
import { StaleLockRecovery } from "../platform/lock-file.mjs";
import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, } from "node:fs";
import { parse, resolve, sep } from "node:path";
import { IS_WIN32, absent, openNoFollowSync } from "../platform/io.mjs";
import { SetupError, checkParentDirSafe } from "./setup-storage-validate.mjs";
const LOCK_STALE_MS = 60_000;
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
const retry = new FsRetry();
export function renameWithWinRetry(src, dst) {
    retry.rename(src, dst, WIN_RENAME_BASIC_POLICY);
}
export function fsyncDirectory(dir) {
    fsyncDir(dir, { noFollow: true });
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
export function writeLockMeta(lockMeta, lockStat) {
    let fd = -1;
    try {
        fd = openNoFollowSync(lockMeta, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
        const payload = Buffer.from(JSON.stringify({ pid: process.pid, createdAtMs: Date.now(), dev: lockStat.dev.toString(), ino: lockStat.ino.toString() }), "utf8");
        writeAllSync(fd, payload);
        return fstatSync(fd, { bigint: true }).ino;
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
    return new StaleLockRecovery().tryRecover(lock, dir, {
        staleMs: LOCK_STALE_MS,
        allowDirectory: true,
        metaPath: lockMeta,
        staleAsidePrefix: ".config.lock.stale-",
    });
}
