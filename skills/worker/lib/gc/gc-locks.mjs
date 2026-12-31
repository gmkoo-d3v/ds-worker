import { toWin32LongPath } from "../platform/path-match.mjs";
import { closeSync, constants, fstatSync, lstatSync, readdirSync, readFileSync, rmdirSync, unlinkSync, } from "node:fs";
import { join } from "node:path";
import { inspectLock, isProcessAliveNonZombie, parsePid } from "../apply/apply.mjs";
import { StaleLockRecovery } from "../platform/lock-file.mjs";
import { IS_WIN32, absent, openNoFollowSync } from "../platform/io.mjs";
const win = StaleLockRecovery.windows;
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
    if (IS_WIN32 && (!info.held || !info.alive)) {
        try {
            if (win.lookup(win.winGatePath(info.path)) !== undefined)
                return `lock busy for ${what}`;
        }
        catch (error) {
            if (!absent(error))
                return `cannot inspect lock for ${what}`;
        }
    }
    if (!info.held)
        return null;
    if (info.pid === null || info.alive) {
        return info.kind === "worker" ? `a worker run is active for ${what}`
            : info.kind === "reader" ? `a reader run is active for ${what}`
                : `another ${info.kind} is running for ${what}`;
    }
    return null;
}
const newStageRe = /^\.new-([1-9]\d*)-[a-f0-9]+$/;
const releaseStageRe = /^(?:[a-f0-9]{64}(?:\.break)?)?\.release-([1-9]\d*)-[a-f0-9]+$/;
const obsActiveRe = /^\.obs-([a-f0-9]{64}(?:\.break)?)-([1-9]\d*)-([a-f0-9]+)$/;
const obsDoneRe = /^\.obs-done-([a-f0-9]{64}(?:\.break)?)-([1-9]\d*)-([a-f0-9]+)$/;
function collectPosix(root, opts, now, result) {
    let names;
    try {
        if (!lstatSync(root).isDirectory())
            return;
        names = readdirSync(root).sort();
    }
    catch {
        return;
    }
    for (const name of names) {
        const path = join(root, name);
        const entry = { name, kind: "lock", path };
        const keep = (reason) => result.kept.push({ ...entry, action: "keep", reason });
        const observer = obsActiveRe.exec(name);
        const isObserver = observer !== null || obsDoneRe.test(name);
        if (!isObserver && !/^(?:\.new-|\.stale-)|\.release-|\.break/.test(name))
            continue;
        let stat;
        try {
            stat = lstatSync(path);
        }
        catch {
            continue;
        }
        const age = now - stat.mtimeMs;
        let reason = "abandoned lock observer";
        let remove = () => unlinkSync(path);
        if (isObserver) {
            if (!stat.isFile() || stat.size > 1) {
                keep("unexpected lock observer entry");
                continue;
            }
            const pid = parsePid(observer?.[2]);
            if ((observer && (pid === null || isProcessAliveNonZombie(pid))) || age < opts.olderThanMs)
                continue;
        }
        else {
            if (!stat.isDirectory())
                continue;
            const breaker = name.endsWith(".break");
            const stage = newStageRe.exec(name), release = releaseStageRe.exec(name);
            const grace = Math.max(opts.olderThanMs, LOCK_MIN_GRACE_MS);
            const pidPath = join(path, "pid");
            let inner;
            try {
                inner = readdirSync(path);
            }
            catch {
                keep("unreadable/invalid lock pid");
                continue;
            }
            let file;
            if (inner.length === 1 && inner[0] === "pid") {
                try {
                    file = lstatSync(pidPath);
                }
                catch { }
            }
            if ((inner.length || breaker) && !file?.isFile()) {
                keep("unexpected entries in lock dir");
                continue;
            }
            const pid = lockHolderPid(path);
            if (pid === null) {
                if (!stage && !release) {
                    if (age >= grace)
                        keep("unreadable/invalid lock pid");
                    continue;
                }
                if (file && file.size !== 0) {
                    keep("unreadable/invalid lock pid");
                    continue;
                }
                const owner = parsePid((stage ?? release)?.[1]);
                if (age < opts.olderThanMs || ((!release || age < 5000) && (owner === null || isProcessAliveNonZombie(owner)))) {
                    keep("lock holder still alive");
                    continue;
                }
                reason = "abandoned empty lock artifact";
            }
            else {
                if (age < (stage || release || breaker ? opts.olderThanMs : grace))
                    continue;
                if (isProcessAliveNonZombie(pid)) {
                    keep("lock holder still alive");
                    continue;
                }
                reason = "expired dead-holder lock leftover";
            }
            remove = () => {
                if (pid !== null || file) {
                    try {
                        const cur = lstatSync(pidPath);
                        if (cur.isFile() && (pid !== null || cur.size === 0))
                            unlinkSync(pidPath);
                    }
                    catch (error) {
                        if (!absent(error))
                            throw error;
                    }
                }
                rmdirSync(path);
            };
        }
        try {
            if (!opts.dryRun)
                remove();
            result.deleted.push({ ...entry, action: "delete", reason });
        }
        catch (error) {
            if (!isObserver && error?.code === "ENOTEMPTY")
                keep("unexpected entries in lock dir");
            else if (!absent(error)) {
                result.errors.push({ ...entry, action: "error", reason: `could not remove ${path}: ${error instanceof Error ? error.message : String(error)}` });
            }
        }
    }
}
function artifact(name) {
    if (/^[a-f0-9]{64}\.break$/.test(name))
        return { type: "breaker" };
    if (/^(?:\.stale-[a-f0-9]+|[a-f0-9]{64}\.release-[a-f0-9]+)$/.test(name))
        return { type: "old" };
    for (const [type, re, index] of [
        ["stage", newStageRe, 1], ["release", releaseStageRe, 1], ["wrapper", win.wrapper, 2],
        ["active", obsActiveRe, 2], ["done", obsDoneRe, 2],
    ]) {
        const match = re.exec(name);
        if (match) {
            const pid = parsePid(match[index]);
            return pid === null ? null : { type, pid };
        }
    }
    return null;
}
function classify(path, { type, pid }, now, ttl) {
    const entry = win.lookup(path);
    if (entry === undefined)
        return;
    if (type === "active" || type === "done") {
        const obs = entry?.isFile() && win.readFile(path);
        if (!obs || (obs.raw !== "" && obs.raw !== "1"))
            return null;
        if (now - Number(obs.stat.mtimeMs) < ttl || (type === "active" && isProcessAliveNonZombie(pid)))
            return null;
        return { reason: "abandoned lock observer", remove: () => win.remove(path, false, 5) };
    }
    if (!entry?.isDirectory())
        return null;
    const stat = lstatSync(toWin32LongPath(path), { bigint: true });
    const age = now - Number(stat.mtimeMs);
    if (!stat.isDirectory() || age < ttl || (type === "old" && age < LOCK_MIN_GRACE_MS))
        return null;
    if (type === "wrapper") {
        const inner = win.entries(path);
        if (inner.length === 0)
            return { reason: "empty lock wrapper", remove: () => win.remove(path, true, 5) };
        if (inner.length !== 1 || inner[0].name !== "item" || !inner[0].isDirectory())
            return null;
        const item = join(path, "item");
        const dir = win.snapshot(item);
        if (!dir || (dir.file && parsePid(win.record.exec(dir.file.raw)?.[1]) === null))
            return null;
        return { reason: "detached lock", remove() {
                win.clean(item, !!dir.file, 5);
                win.remove(path, true, 5);
            } };
    }
    const dir = win.snapshot(path);
    if (!dir)
        return null;
    if (!dir.file?.raw) {
        if (type !== "stage" && type !== "release")
            return null;
        if ((type === "stage" || age < 5000) && isProcessAliveNonZombie(pid))
            return null;
        return { reason: "abandoned empty lock artifact", remove: () => win.clean(path, !!dir.file, 5) };
    }
    const owner = parsePid(win.record.exec(dir.file.raw)?.[1]);
    if (owner === null || isProcessAliveNonZombie(owner) || (type === "stage" && isProcessAliveNonZombie(pid)))
        return null;
    return {
        reason: "expired dead-holder lock leftover",
        remove: () => type === "breaker" ? win.detach(path, dir, true) : win.clean(path, true, 5),
    };
}
export function collectLocks(stateDir, opts, now, result) {
    const root = join(stateDir, "locks");
    if (!IS_WIN32)
        return collectPosix(root, opts, now, result);
    const report = (name, path, error) => {
        const e = error;
        result.errors.push({ name, kind: "lock", action: "error", reason: String(error), path: e.path ?? path });
    };
    let names;
    try {
        if (!lstatSync(toWin32LongPath(root)).isDirectory())
            return;
        names = win.entries(root).map(e => e.name).sort();
        if (!opts.dryRun)
            win.probe(root);
    }
    catch (error) {
        if (!absent(error))
            report("locks", root, error);
        return;
    }
    for (const name of names) {
        const path = join(root, name);
        const keep = (reason) => result.kept.push({ name, kind: "lock", action: "keep", reason, path });
        if (/^\.wlk-(?:[ak]-[a-f0-9]{64}|p-[a-f0-9]{24})$/.test(name)) {
            try {
                const target = toWin32LongPath(path);
                const stat = lstatSync(target, { bigint: true });
                if (!stat.isFile() || stat.nlink !== 1n || stat.size !== 0n ||
                    now - Number(stat.mtimeMs) < Math.max(opts.olderThanMs, LOCK_MIN_GRACE_MS))
                    continue;
                if (opts.dryRun)
                    closeSync(openNoFollowSync(target, constants.O_RDONLY));
                else
                    unlinkSync(target);
                result.deleted.push({ name, kind: "lock", action: "delete", reason: "abandoned lock gate", path });
            }
            catch (error) {
                if (error.code === "EBUSY")
                    keep("lock busy");
                else if (!absent(error))
                    report(name, path, error);
            }
            continue;
        }
        const shape = artifact(name);
        if (!shape)
            continue;
        const gatePath = win.winGatePath(path);
        let close;
        try {
            if (opts.dryRun) {
                if (win.lookup(gatePath) !== undefined) {
                    keep("lock busy");
                    continue;
                }
            }
            else {
                const gate = win.tryWinGate(gatePath);
                if (!gate.acquired) {
                    keep("lock busy");
                    continue;
                }
                close = gate.close;
            }
            const inspect = () => classify(path, shape, now, opts.olderThanMs);
            const plan = opts.dryRun ? inspect() : win.retry(inspect);
            if (plan === undefined)
                continue;
            if (!plan) {
                keep("active, young or unexpected lock entry");
                continue;
            }
            if (!opts.dryRun)
                plan.remove();
            result.deleted.push({ name, kind: "lock", action: "delete", reason: plan.reason, path });
        }
        catch (error) {
            if (!absent(error))
                report(name, path, error);
        }
        finally {
            try {
                close?.();
            }
            catch (error) {
                report(name, gatePath, error);
            }
        }
    }
}
