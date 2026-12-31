import { readStreamBounded, waitAndSweep } from "./hands-process.mjs";
import { IS_WIN32 } from "../platform/io.mjs";
import { bwrapStatusHasChildPid, launchRefusal } from "../sandbox/sandbox.mjs";
const generations = new WeakMap();
export function registerLaunch(ctx, pid, floor) {
    const key = ctx.leaders ?? ctx.leaderStarts ?? ctx;
    const pending = generations.get(key) ?? new Set();
    generations.set(key, pending);
    const entry = { pid, floor };
    pending.add(entry);
    ctx.leaders?.add(pid);
    ctx.leaderStarts?.set(pid, "floor:" + floor);
    return (ok, result) => {
        entry.result = result;
        if (ok)
            pending.delete(entry);
        const other = [...pending].find(item => item.pid === pid);
        if (other)
            ctx.leaderStarts?.set(pid, "floor:" + other.floor);
        else {
            ctx.leaderStarts?.delete(pid);
            ctx.leaders?.delete(pid);
        }
    };
}
export function checkLaunches(leaders) {
    const ids = new Set(leaders);
    for (const entry of generations.get(leaders) ?? [])
        ids.add(entry.pid);
    return { ok: ids.size === 0, survivors: [...ids] };
}
export class HandsCommandRunner {
    child;
    reconcile;
    ctx;
    strategy;
    streams = [];
    constructor(child, ctx, strategy) {
        this.child = child;
        this.ctx = ctx;
        this.strategy = strategy;
        if (strategy.kind !== "helper" && child.pid !== undefined) {
            if (IS_WIN32)
                this.reconcile = registerLaunch(ctx, child.pid, strategy.spawnEpochMs);
            else
                ctx.leaders?.add(child.pid);
        }
    }
    read(stream, limit) {
        if (!stream)
            return null;
        const reader = readStreamBounded(stream, limit);
        this.streams.push(reader);
        return reader;
    }
    readStatus(isBwrap) {
        return isBwrap ? this.read(this.child.stdio[4], 16 * 1024) : null;
    }
    readIpc(isBwrap, limit) {
        const fd3Read = this.read(this.child.stdio[3], limit);
        const fd4Read = this.readStatus(isBwrap);
        const errRead = this.read(this.child.stderr, 64 * 1024);
        return { fd3Read, fd4Read, errRead };
    }
    async wait(deadlineMs) {
        const result = await waitAndSweep(this.child, {
            windows: this.strategy.kind === "job" || this.strategy.kind === "leaf" ? this.strategy : undefined,
            deadlineMs,
            cancel: this.ctx.cancel,
            forceFullSweep: this.strategy.kind !== "file",
            streams: this.streams,
            leaderStarts: this.strategy.kind === "helper" ? undefined : this.ctx.leaderStarts,
        });
        this.reconcile?.(result.sweepOk, result.cleanup);
        return result;
    }
    static refusal(code, stderr, isBwrap, status) {
        return launchRefusal(code, stderr, process.platform, isBwrap ? { bwrapChildStarted: bwrapStatusHasChildPid(status) } : undefined);
    }
}
