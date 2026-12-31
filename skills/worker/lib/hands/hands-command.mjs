import { readStreamBounded, waitAndSweep } from "./hands-process.mjs";
import { IS_WIN32 } from "../platform/io.mjs";
import { bwrapStatusHasChildPid, launchRefusal } from "../sandbox/sandbox.mjs";
export class HandsCommandRunner {
    child;
    ctx;
    strategy;
    streams = [];
    constructor(child, ctx, strategy) {
        this.child = child;
        this.ctx = ctx;
        this.strategy = strategy;
        if (strategy.kind !== "helper" && child.pid !== undefined) {
            ctx.leaders?.add(child.pid);
            if (IS_WIN32)
                ctx.leaderStarts?.set(child.pid, "floor:" + strategy.spawnEpochMs);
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
    wait(deadlineMs) {
        return waitAndSweep(this.child, {
            deadlineMs,
            cancel: this.ctx.cancel,
            forceFullSweep: this.strategy.kind !== "file",
            streams: this.streams,
            leaderStarts: this.strategy.kind === "helper" ? undefined : this.ctx.leaderStarts,
        });
    }
    reconcileLeader(remove) {
        const { pid } = this.child;
        if (!IS_WIN32 || pid === undefined || this.strategy.kind === "helper")
            return;
        const { leaders, leaderStarts } = this.ctx;
        if (remove) {
            leaders?.delete(pid);
            leaderStarts?.delete(pid);
        }
        else {
            const prev = leaderStarts?.get(pid);
            if (prev !== undefined && prev.split(":").length === 2) {
                leaderStarts?.set(pid, prev + ":" + Date.now());
            }
        }
    }
    static refusal(code, stderr, isBwrap, status) {
        return launchRefusal(code, stderr, process.platform, isBwrap ? { bwrapChildStarted: bwrapStatusHasChildPid(status) } : undefined);
    }
}
