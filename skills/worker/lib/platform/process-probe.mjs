import { IS_WIN32 } from "../io.mjs";
export const MAX_PID = 2_147_483_647;
export class ProcessProbe {
    sender;
    constructor(sender = process) {
        this.sender = sender;
    }
    isAlive(pid, opts = {}) {
        const checkBounds = !opts.groupOnPosix || opts.minPid !== undefined || opts.maxPid !== undefined;
        if (checkBounds && (!Number.isSafeInteger(pid) || pid < (opts.minPid ?? 1) || pid > (opts.maxPid ?? MAX_PID))) {
            return opts.invalidReturns === "alive";
        }
        try {
            this.sender.kill(opts.groupOnPosix && !IS_WIN32 ? -pid : pid, 0);
            return true;
        }
        catch (error) {
            const code = error?.code;
            return opts.onlyEpermCountsAlive ? code === "EPERM" : code !== "ESRCH";
        }
    }
    isDead(pid, opts = {}) {
        return !this.isAlive(pid, opts);
    }
}
const probe = new ProcessProbe();
export function isPidDead(pid) {
    return probe.isDead(pid, { minPid: 1, maxPid: Number.MAX_SAFE_INTEGER, invalidReturns: "alive" });
}
export function isPidAliveStrict(pid) {
    return probe.isAlive(pid, { minPid: 2, maxPid: MAX_PID, invalidReturns: "dead" });
}
export function aliveFailClosed(pid) {
    return probe.isAlive(pid, { minPid: 1, maxPid: MAX_PID, invalidReturns: "alive" });
}
