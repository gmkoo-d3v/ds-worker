import { toWin32LongPath } from "../platform/path-match.mjs";
import { MAX_PID, aliveFailClosed as alive } from "../platform/process-probe.mjs";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync, } from "node:fs";
import { StaleLockRecovery } from "../platform/lock-file.mjs";
import { join } from "node:path";
import { IS_WIN32, absent, openNoFollowSync } from "../platform/io.mjs";
import { removeRun, stateChild } from "../workspace/isolated-copy.mjs";
import { Refused, text, readFdBounded } from "./apply-common.mjs";
const LOCK_PID_MAX_BYTES = 4096;
export class LockHeldError extends Refused {
    retryable;
    constructor(message, retryable = false) {
        super(message);
        this.retryable = retryable;
    }
}
function claim(locks, at, token, warnings) {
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
        try {
            renameSync(freshLong, toWin32LongPath(at));
            renamed = true;
            return true;
        }
        catch (error) {
            const code = error?.code;
            if (code === "EEXIST" || code === "ENOTEMPTY")
                return false;
            throw error;
        }
    }
    finally {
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
    try {
        renameSync(path, releasing);
        return removeRun(releasing);
    }
    catch (error) {
        if (absent(error))
            return [];
        throw error;
    }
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
const win = StaleLockRecovery.windows;
function claimWindows(locks, path, token, warnings, held) {
    win.probe(locks);
    const warn = (error) => warnings.push(`lock cleanup failed: ${text(error)}`);
    const stage = win.reserve(join(locks, ".new-"), "stage", warn);
    const pid = toWin32LongPath(join(stage.path, "pid"));
    let written = false;
    let published = false;
    let closeKey;
    try {
        chmodSync(toWin32LongPath(stage.path), 0o700);
        written = true;
        writeFileSync(pid, token + "\n", { flag: "wx", mode: 0o600 });
        chmodSync(pid, 0o600);
        const owner = win.snapshot(stage.path);
        if (owner?.file?.raw !== token + "\n")
            throw new Error("invalid staged lock at " + stage.path);
        const key = win.tryWinGate(win.winGatePath(path));
        if (!key.acquired) {
            const current = holder(path);
            if (current === null)
                throw new LockHeldError(`lock gate busy at ${path}`, true);
            throw held(path, false, parseLockKind(current.split(" ")[2]));
        }
        closeKey = key.close;
        const dead = (at) => {
            const entry = win.lookup(at);
            if (entry === undefined)
                return;
            const dir = entry?.isDirectory() ? win.snapshot(at) : null;
            const match = dir?.file && win.record.exec(dir.file.raw);
            const ownerPid = parsePid(match?.[1]);
            if (!dir || ownerPid === null || isProcessAliveNonZombie(ownerPid)) {
                throw held(at, at !== path, parseLockKind(match?.[2]));
            }
            return dir;
        };
        const stale = dead(path);
        if (stale) {
            try {
                dead(path + ".break");
            }
            catch (error) {
                throw error instanceof LockHeldError ? error : held(path + ".break", true);
            }
            win.detach(path, stale, true);
        }
        let released = false;
        const release = () => {
            if (released)
                return;
            released = true;
            try {
                win.detach(path, owner);
            }
            finally {
                key.close();
            }
        };
        win.retry(() => renameSync(toWin32LongPath(stage.path), toWin32LongPath(path)));
        published = true;
        return release;
    }
    finally {
        if (!published) {
            try {
                closeKey?.();
            }
            catch (error) {
                warn(error);
            }
            try {
                win.clean(stage.path, written, 5, true);
            }
            catch (error) {
                warn(error);
            }
        }
        try {
            stage.close?.();
        }
        catch (error) {
            warn(error);
        }
    }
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
            return new LockHeldError(`${label} (its lock is ${at})${isBreaker ? "; if no process is running, remove the .break lock by hand" : ""}`, seenKind === "gc");
        };
        if (IS_WIN32)
            return claimWindows(locks, path, token, warnings, held);
        let lastSeenKind = "apply";
        for (let attempt = 0; attempt < 2; attempt += 1) {
            if (claim(locks, path, token, warnings))
                return () => this.release();
            const seen = holder(path);
            if (seen === null)
                continue;
            const parts = seen.split(" ");
            const pid = parsePid(parts[0]);
            const seenKind = parseLockKind(parts[2]);
            lastSeenKind = seenKind;
            if (pid === null || isProcessAliveNonZombie(pid))
                throw held(path, false, seenKind);
            if (!claim(locks, breaker, token, warnings)) {
                const bSeen = holder(breaker);
                const bKind = bSeen === null ? lastSeenKind : parseLockKind(bSeen.split(" ")[2]);
                throw held(breaker, true, bKind);
            }
            try {
                if (holder(path) === seen) {
                    const left = atomicReleaseLockDir(path);
                    if (left.length > 0)
                        warnings.push(`could not remove ${left.join(", ")}`);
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
