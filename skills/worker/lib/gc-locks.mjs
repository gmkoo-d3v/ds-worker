import { closeSync, constants, fstatSync, lstatSync, readdirSync, readFileSync, rmdirSync, unlinkSync, } from "node:fs";
import { join } from "node:path";
import { inspectLock, isProcessAliveNonZombie, parsePid } from "./apply.mjs";
import { IS_WIN32, absent, openNoFollowSync } from "./io.mjs";
const LOCK_MIN_GRACE_MS = 60_000;
function lockHolderPid(dir) {
    let fd;
    try {
        fd = openNoFollowSync(join(dir, "pid"), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    }
    catch {
        return null;
    }
    let closeFailed = false;
    let pid = null;
    try {
        const stat = fstatSync(fd);
        if (stat.isFile() && stat.size <= 4096) {
            const content = readFileSync(fd, "utf8").trim();
            pid = parsePid(content.split(" ")[0]);
        }
    }
    catch {
        pid = null;
    }
    finally {
        try {
            closeSync(fd);
        }
        catch {
            closeFailed = true;
        }
    }
    return closeFailed ? null : pid;
}
export function lockBusyMessage(stateDir, key, what) {
    const info = inspectLock(stateDir, key);
    if (!info.held)
        return null;
    if (info.pid === null || info.alive) {
        return info.kind === "worker" ? `a worker run is active for ${what}`
            : info.kind === "reader" ? `a reader run is active for ${what}`
                : `another ${info.kind} is running for ${what}`;
    }
    return null;
}
function toWin32LongPath(p) {
    if (!IS_WIN32 || p.length < 240 || p.startsWith("\\\\?\\"))
        return p;
    if (p.startsWith("\\\\"))
        return `\\\\?\\UNC\\${p.slice(2)}`;
    if (p.length >= 3 && p[1] === ":" && p[2] === "\\")
        return `\\\\?\\${p}`;
    return p;
}
function collectObserver(name, full, fullLong, obsActiveMatch, opts, now, result) {
    let stat;
    try {
        stat = lstatSync(fullLong);
    }
    catch {
        return;
    }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 1) {
        result.kept.push({ name, kind: "lock", action: "keep", reason: "unexpected lock observer entry", path: full });
        return;
    }
    if (obsActiveMatch !== null) {
        const obsPid = parsePid(obsActiveMatch[2]);
        if (obsPid === null || isProcessAliveNonZombie(obsPid))
            return;
    }
    if (now - stat.mtimeMs < opts.olderThanMs)
        return;
    if (opts.dryRun) {
        result.deleted.push({ name, kind: "lock", action: "delete", reason: "abandoned lock observer", path: full });
        return;
    }
    try {
        unlinkSync(fullLong);
        result.deleted.push({ name, kind: "lock", action: "delete", reason: "abandoned lock observer", path: full });
    }
    catch (error) {
        if (!absent(error)) {
            result.errors.push({ name, kind: "lock", action: "error", reason: `could not remove ${full}: ${error instanceof Error ? error.message : String(error)}`, path: full });
        }
    }
}
export function collectLocks(stateDir, opts, now, result) {
    const locksDir = join(stateDir, "locks");
    const locksDirLong = toWin32LongPath(locksDir);
    let lockEntries = [];
    try {
        if (lstatSync(locksDirLong).isDirectory())
            lockEntries = readdirSync(locksDirLong).sort();
    }
    catch {
        lockEntries = [];
    }
    const lockGraceMs = Math.max(opts.olderThanMs, LOCK_MIN_GRACE_MS);
    const newStageRe = /^\.new-([1-9]\d*)-[a-f0-9]+$/;
    const releaseStageRe = /^(?:[a-f0-9]{64}(?:\.break)?)?\.release-([1-9]\d*)-[a-f0-9]+$/;
    const obsActiveRe = /^\.obs-([a-f0-9]{64}(?:\.break)?)-([1-9]\d*)-([a-f0-9]+)$/;
    const obsDoneRe = /^\.obs-done-([a-f0-9]{64}(?:\.break)?)-([1-9]\d*)-([a-f0-9]+)$/;
    for (const name of lockEntries) {
        const full = join(locksDir, name);
        const fullLong = toWin32LongPath(full);
        const obsActiveMatch = obsActiveRe.exec(name);
        const obsDoneMatch = obsDoneRe.exec(name);
        if (obsActiveMatch !== null || obsDoneMatch !== null) {
            collectObserver(name, full, fullLong, obsActiveMatch, opts, now, result);
            continue;
        }
        if (!name.startsWith(".new-") && !name.startsWith(".stale-") && !name.includes(".release-") && !name.includes(".break"))
            continue;
        let stat;
        try {
            stat = lstatSync(fullLong);
        }
        catch {
            continue;
        }
        if (stat.isSymbolicLink() || !stat.isDirectory())
            continue;
        const newMatch = newStageRe.exec(name);
        const relMatch = releaseStageRe.exec(name);
        const isBreak = name.endsWith(".break");
        let inner;
        try {
            inner = readdirSync(fullLong);
        }
        catch {
            result.kept.push({ name, kind: "lock", action: "keep", reason: "unreadable/invalid lock pid", path: full });
            continue;
        }
        const shapeOk = isBreak
            ? (inner.length === 1 && inner[0] === "pid")
            : (inner.length === 0 || (inner.length === 1 && inner[0] === "pid"));
        let pidFileStat = null;
        if (shapeOk && inner.length === 1) {
            try {
                const pSt = lstatSync(toWin32LongPath(join(full, "pid")));
                if (!pSt.isSymbolicLink() && pSt.isFile())
                    pidFileStat = pSt;
            }
            catch {
                pidFileStat = null;
            }
        }
        if (!shapeOk || (inner.length === 1 && pidFileStat === null)) {
            result.kept.push({ name, kind: "lock", action: "keep", reason: "unexpected entries in lock dir", path: full });
            continue;
        }
        const pid = lockHolderPid(fullLong);
        const ageMs = now - stat.mtimeMs;
        if (pid === null) {
            if (newMatch === null && relMatch === null) {
                if (ageMs >= lockGraceMs) {
                    result.kept.push({ name, kind: "lock", action: "keep", reason: "unreadable/invalid lock pid", path: full });
                }
                continue;
            }
            if (inner.length === 1 && (pidFileStat === null || pidFileStat.size !== 0)) {
                result.kept.push({ name, kind: "lock", action: "keep", reason: "unreadable/invalid lock pid", path: full });
                continue;
            }
            const namePid = parsePid((newMatch ?? relMatch)[1]);
            const eligible = newMatch !== null
                ? (namePid !== null && !isProcessAliveNonZombie(namePid) && ageMs >= opts.olderThanMs)
                : ((namePid !== null && !isProcessAliveNonZombie(namePid) && ageMs >= opts.olderThanMs) || ageMs >= Math.max(opts.olderThanMs, 5_000));
            if (!eligible) {
                result.kept.push({ name, kind: "lock", action: "keep", reason: "lock holder still alive", path: full });
                continue;
            }
            if (opts.dryRun) {
                result.deleted.push({ name, kind: "lock", action: "delete", reason: "abandoned empty lock artifact", path: full });
                continue;
            }
            try {
                if (inner.length === 1) {
                    const pidLong = toWin32LongPath(join(full, "pid"));
                    try {
                        const pSt = lstatSync(pidLong);
                        if (!pSt.isSymbolicLink() && pSt.isFile() && pSt.size === 0)
                            unlinkSync(pidLong);
                    }
                    catch (e) {
                        if (!absent(e))
                            throw e;
                    }
                }
                rmdirSync(fullLong);
                result.deleted.push({ name, kind: "lock", action: "delete", reason: "abandoned empty lock artifact", path: full });
            }
            catch (error) {
                const code = error?.code;
                if (code === "ENOTEMPTY") {
                    result.kept.push({ name, kind: "lock", action: "keep", reason: "unexpected entries in lock dir", path: full });
                }
                else if (!absent(error)) {
                    result.errors.push({ name, kind: "lock", action: "error", reason: `could not remove ${full}: ${error instanceof Error ? error.message : String(error)}`, path: full });
                }
            }
            continue;
        }
        const minAge = newMatch !== null || relMatch !== null || isBreak ? opts.olderThanMs : lockGraceMs;
        if (ageMs < minAge)
            continue;
        if (isProcessAliveNonZombie(pid)) {
            result.kept.push({ name, kind: "lock", action: "keep", reason: "lock holder still alive", path: full });
            continue;
        }
        if (opts.dryRun) {
            result.deleted.push({ name, kind: "lock", action: "delete", reason: "expired dead-holder lock leftover", path: full });
            continue;
        }
        try {
            const pidLong = toWin32LongPath(join(full, "pid"));
            try {
                const pSt = lstatSync(pidLong);
                if (!pSt.isSymbolicLink() && pSt.isFile())
                    unlinkSync(pidLong);
            }
            catch (e) {
                if (!absent(e))
                    throw e;
            }
            rmdirSync(fullLong);
            result.deleted.push({ name, kind: "lock", action: "delete", reason: "expired dead-holder lock leftover", path: full });
        }
        catch (error) {
            const code = error?.code;
            if (code === "ENOTEMPTY") {
                result.kept.push({ name, kind: "lock", action: "keep", reason: "unexpected entries in lock dir", path: full });
            }
            else if (!absent(error)) {
                result.errors.push({ name, kind: "lock", action: "error", reason: `could not remove ${full}: ${error instanceof Error ? error.message : String(error)}`, path: full });
            }
        }
    }
}
