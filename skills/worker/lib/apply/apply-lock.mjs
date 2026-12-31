import { toWin32LongPath } from "../platform/path-match.mjs";
import { MAX_PID, aliveFailClosed as alive } from "../platform/process-probe.mjs";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync, } from "node:fs";
import { basename, dirname, join } from "node:path";
import { IS_WIN32, absent, openNoFollowSync } from "../platform/io.mjs";
import { removeRun, stateChild } from "../workspace/isolated-copy.mjs";
import { Refused, text, readFdBounded, sleepSyncMs } from "./apply-common.mjs";
const LOCK_PID_MAX_BYTES = 4096;
export class LockHeldError extends Refused {
}
const WIN32_OBS_NAME_RE = /^\.obs-[a-f0-9]{64}(?:\.break)?-[1-9]\d*-[a-f0-9]+$/;
function openWin32Observer(at) {
    const dir = dirname(at);
    const base = basename(at);
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const obsPath = join(dir, `.obs-${base}-${process.pid}-${randomBytes(4).toString("hex")}`);
        try {
            const fd = openSync(toWin32LongPath(obsPath), "wx", 0o600);
            return { path: obsPath, fd };
        }
        catch (error) {
            if (error?.code === "EEXIST" && attempt < 4)
                continue;
            throw error;
        }
    }
    throw new Error(`could not create unique lock observer in ${dir}`);
}
function isWin32ObserverNotified(fd) {
    try {
        return fstatSync(fd).size > 0;
    }
    catch {
        return false;
    }
}
function cleanWin32Observer(obs, warnings) {
    try {
        closeSync(obs.fd);
    }
    catch { }
    const obsLong = toWin32LongPath(obs.path);
    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
            unlinkSync(obsLong);
            return;
        }
        catch (error) {
            if (absent(error))
                return;
            lastErr = error;
            const code = error?.code;
            if (attempt + 1 < 5 && (code === "EBUSY" || code === "EPERM" || code === "EACCES")) {
                sleepSyncMs(20);
                continue;
            }
            break;
        }
    }
    const donePath = join(dirname(obs.path), basename(obs.path).replace(/^\.obs-/, ".obs-done-"));
    try {
        renameSync(obsLong, toWin32LongPath(donePath));
    }
    catch { }
    const detail = text(lastErr);
    if (warnings !== undefined)
        warnings.push(`could not clean up lock observer ${obs.path}: ${detail}`);
    try {
        process.stderr.write(`ds-worker: warning: could not clean up lock observer ${obs.path}: ${detail}\n`);
    }
    catch { }
}
function notifyWin32Observers(at) {
    if (!IS_WIN32)
        return;
    try {
        if (!lstatSync(toWin32LongPath(at)).isDirectory())
            return;
    }
    catch {
        return;
    }
    const dir = dirname(at);
    const prefix = `.obs-${basename(at)}-`;
    let entries;
    try {
        entries = readdirSync(toWin32LongPath(dir));
    }
    catch {
        return;
    }
    const oneByte = Buffer.from("1");
    for (const name of entries) {
        if (!name.startsWith(prefix))
            continue;
        if (!WIN32_OBS_NAME_RE.test(name))
            continue;
        const obsLong = toWin32LongPath(join(dir, name));
        for (let attempt = 0; attempt < 5; attempt += 1) {
            try {
                const st = lstatSync(obsLong);
                if (st.isSymbolicLink() || !st.isFile())
                    break;
                const fd = openSync(obsLong, "r+");
                try {
                    writeSync(fd, oneByte, 0, 1, 0);
                }
                finally {
                    try {
                        closeSync(fd);
                    }
                    catch { }
                }
                break;
            }
            catch (error) {
                if (absent(error))
                    break;
                const code = error?.code;
                if (attempt + 1 < 5 && (code === "EBUSY" || code === "EPERM" || code === "EACCES")) {
                    sleepSyncMs(10);
                    continue;
                }
                break;
            }
        }
    }
}
function safeOccupancy(at) {
    try {
        lstatSync(toWin32LongPath(at));
        return "present";
    }
    catch (error) {
        return absent(error) ? "absent" : "unknown";
    }
}
function claim(locks, at, token, warnings, state) {
    let obs = null;
    let fresh = "";
    let freshCreated = false;
    let renamed = false;
    try {
        for (let i = 0; i < 5; i += 1) {
            const cand = join(locks, `.new-${process.pid}-${randomBytes(6).toString("hex")}`);
            try {
                mkdirSync(toWin32LongPath(cand), { mode: 0o700 });
                fresh = cand;
                freshCreated = true;
                break;
            }
            catch (error) {
                if (error?.code === "EEXIST" && i < 4)
                    continue;
                throw error;
            }
        }
        if (!freshCreated)
            throw new Error(`could not create unique lock staging folder in ${locks}`);
        const freshLong = toWin32LongPath(fresh);
        const pidLong = toWin32LongPath(join(fresh, "pid"));
        chmodSync(freshLong, 0o700);
        writeFileSync(pidLong, `${token}\n`, { mode: 0o600 });
        chmodSync(pidLong, 0o600);
        if (IS_WIN32)
            obs = openWin32Observer(at);
        const preOccupied = IS_WIN32 ? safeOccupancy(at) : "absent";
        try {
            renameSync(freshLong, toWin32LongPath(at));
            renamed = true;
            return true;
        }
        catch (error) {
            const code = error?.code;
            if (code === "EEXIST" || code === "ENOTEMPTY") {
                state.observedContention = true;
                return false;
            }
            if (IS_WIN32 && (code === "EPERM" || code === "EACCES" || code === "EBUSY")) {
                const postOccupied = safeOccupancy(at);
                const obsNotified = obs !== null && isWin32ObserverNotified(obs.fd);
                if (preOccupied === "present" || postOccupied === "present" || obsNotified) {
                    state.observedContention = true;
                    return false;
                }
                state.lastRenameErr = error;
                return false;
            }
            throw error;
        }
    }
    finally {
        if (obs !== null)
            cleanWin32Observer(obs, warnings);
        if (freshCreated && !renamed) {
            const left = removeRun(fresh);
            if (left.length > 0)
                warnings.push(`could not remove ${left.join(", ")}`);
        }
    }
}
function holder(path) {
    let dirStat;
    try {
        dirStat = lstatSync(toWin32LongPath(path));
    }
    catch (error) {
        if (absent(error))
            return null;
        return "";
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory())
        return "";
    let fd;
    try {
        fd = openNoFollowSync(toWin32LongPath(join(path, "pid")), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    }
    catch (error) {
        if (absent(error))
            return null;
        return "";
    }
    let closeFailed = false;
    let seen = "";
    try {
        const st = fstatSync(fd);
        if (st.isFile()) {
            const buf = readFdBounded(fd, LOCK_PID_MAX_BYTES);
            if (buf !== null)
                seen = buf.toString("utf8").trim();
        }
    }
    catch {
        seen = "";
    }
    finally {
        try {
            closeSync(fd);
        }
        catch {
            closeFailed = true;
        }
    }
    if (closeFailed)
        return "";
    return seen;
}
function atomicReleaseLockDir(path) {
    const releasing = `${path}.release-${process.pid}-${randomBytes(6).toString("hex")}`;
    const maxAttempts = IS_WIN32 ? 25 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
            if (IS_WIN32)
                notifyWin32Observers(path);
            renameSync(toWin32LongPath(path), toWin32LongPath(releasing));
            return removeRun(releasing);
        }
        catch (error) {
            if (absent(error))
                return [];
            const code = error?.code;
            if (IS_WIN32 && attempt + 1 < maxAttempts && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
                const baseMs = Math.min(50, 4 * (2 ** Math.min(attempt, 4)));
                const jitterMs = Math.floor(Math.random() * Math.max(2, Math.floor(baseMs / 2)));
                sleepSyncMs(baseMs + jitterMs);
                continue;
            }
            throw error;
        }
    }
    return [];
}
export function parsePid(raw) {
    if (raw === undefined || !/^\d+$/.test(raw))
        return null;
    const pid = Number(raw);
    if (!Number.isSafeInteger(pid) || pid < 1 || pid > MAX_PID)
        return null;
    return pid;
}
function parseLockKind(raw) {
    return raw === "worker" || raw === "gc" || raw === "reader" || raw === "apply" ? raw : "apply";
}
export function inspectLock(stateDir, key, env = process.env) {
    const path = join(stateChild(stateDir, "locks"), createHash("sha256").update(key).digest("hex"));
    const seen = holder(path);
    if (seen === null)
        return { held: false, alive: false, pid: null, kind: "apply", path };
    const parts = seen.split(" ");
    const pid = parsePid(parts[0]);
    return {
        held: true,
        alive: pid !== null ? isProcessAliveNonZombie(pid, env) : false,
        pid,
        kind: parseLockKind(parts[2]),
        path,
    };
}
class ApplyTargetLock {
    locks;
    path;
    token;
    warnings;
    constructor(stateDir, key, warnings, kind) {
        this.locks = stateChild(stateDir, "locks", true);
        this.path = join(this.locks, createHash("sha256").update(key).digest("hex"));
        this.warnings = warnings;
        this.token = `${process.pid} ${randomBytes(8).toString("hex")} ${kind}`;
    }
    release() {
        const { path, token } = this;
        if (holder(path) === token) {
            const left = atomicReleaseLockDir(path);
            if (left.length > 0)
                throw new Error(`could not remove ${left.join(", ")}`);
        }
    }
    acquire(what) {
        const { path, locks, token, warnings } = this;
        const breaker = `${path}.break`;
        const held = (at, isBreaker = false, seenKind = "apply") => {
            const label = seenKind === "worker" ? `a worker run is active for ${what}`
                : seenKind === "reader" ? `a reader run is active for ${what}`
                    : `another ${seenKind} is running for ${what}`;
            return new LockHeldError(`${label} (its lock is ${at})${isBreaker ? "; if no process is running, remove the .break lock by hand" : ""}`);
        };
        let lastSeenKind = "apply";
        const claimState = { observedContention: false };
        for (let attempt = 0; attempt < 2; attempt += 1) {
            claimState.lastRenameErr = undefined;
            if (claim(locks, path, token, warnings, claimState))
                return () => this.release();
            if (IS_WIN32) {
                const occ = safeOccupancy(path);
                if (!claimState.observedContention && occ !== "present")
                    continue;
            }
            const seen = holder(path);
            if (seen === null)
                continue;
            const parts = seen.split(" ");
            const pid = parsePid(parts[0]);
            const seenKind = parseLockKind(parts[2]);
            lastSeenKind = seenKind;
            if (pid === null || isProcessAliveNonZombie(pid))
                throw held(path, false, seenKind);
            const breakerState = { observedContention: false };
            if (!claim(locks, breaker, token, warnings, breakerState)) {
                if (IS_WIN32 && !breakerState.observedContention && breakerState.lastRenameErr !== undefined && safeOccupancy(breaker) !== "present") {
                    throw breakerState.lastRenameErr;
                }
                const bSeen = holder(breaker);
                const bKind = bSeen === null ? lastSeenKind : parseLockKind(bSeen.split(" ")[2]);
                throw held(breaker, true, bKind);
            }
            try {
                if (holder(path) === seen) {
                    const left = atomicReleaseLockDir(path);
                    if (left.length > 0)
                        warnings.push(`could not remove ${left.join(", ")}`);
                    claimState.observedContention = false;
                }
            }
            finally {
                try {
                    const left = atomicReleaseLockDir(breaker);
                    if (left.length > 0)
                        warnings.push(`could not remove ${left.join(", ")}`);
                }
                catch (error) {
                    if (!absent(error))
                        warnings.push(`could not remove ${breaker}: ${text(error)}`);
                }
            }
        }
        if (IS_WIN32 && !claimState.observedContention && claimState.lastRenameErr !== undefined && safeOccupancy(path) !== "present") {
            throw claimState.lastRenameErr;
        }
        throw held(path, false, lastSeenKind);
    }
}
export function lock(stateDir, key, what, warnings, kind = "apply") {
    return new ApplyTargetLock(stateDir, key, warnings, kind).acquire(what);
}
export { alive };
export function isProcessAliveNonZombie(pid, env = process.env) {
    if (!Number.isSafeInteger(pid) || pid < 1 || pid > MAX_PID)
        return true;
    if (!alive(pid))
        return false;
    if (pid === process.pid)
        return true;
    if (IS_WIN32)
        return true;
    if (process.platform === "linux") {
        try {
            const statText = readFileSync(`/proc/${pid}/stat`, "utf8");
            const closeParen = statText.lastIndexOf(")");
            if (closeParen >= 0 && statText.slice(closeParen + 1).trimStart().startsWith("Z")) {
                return false;
            }
            return true;
        }
        catch (error) {
            if (absent(error))
                return false;
        }
    }
    const res = spawnSync("ps", ["-p", String(pid), "-o", "stat="], {
        encoding: "utf8",
        timeout: 3000,
        windowsHide: true,
        env: { ...env, LC_ALL: "C" },
    });
    if (res.error !== undefined)
        return true;
    if (res.status !== 0 || typeof res.stdout !== "string") {
        if (res.status === 1 && (res.stderr ?? "").trim() === "" && !alive(pid))
            return false;
        return true;
    }
    const trimmed = res.stdout.trim();
    if (trimmed === "")
        return alive(pid);
    return !trimmed.startsWith("Z");
}
