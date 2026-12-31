import { IS_WIN32 } from "../io.mts";

export const MAX_PID = 2_147_483_647;

export interface SignalSender {
  kill(pid: number, signal: 0): void;
}

export type InvalidPidPolicy = "dead" | "alive";

export interface PidCheckOptions {
  readonly minPid?: number;
  readonly maxPid?: number;
  readonly invalidReturns?: InvalidPidPolicy;
  readonly groupOnPosix?: boolean;
  readonly onlyEpermCountsAlive?: boolean;
}

export class ProcessProbe {
  private readonly sender: SignalSender;

  constructor(sender: SignalSender = process) {
    this.sender = sender;
  }

  isAlive(pid: number, opts: PidCheckOptions = {}): boolean {
    const checkBounds = !opts.groupOnPosix || opts.minPid !== undefined || opts.maxPid !== undefined;
    if (checkBounds && (!Number.isSafeInteger(pid) || pid < (opts.minPid ?? 1) || pid > (opts.maxPid ?? MAX_PID))) {
      return opts.invalidReturns === "alive";
    }
    try {
      this.sender.kill(opts.groupOnPosix && !IS_WIN32 ? -pid : pid, 0);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      return opts.onlyEpermCountsAlive ? code === "EPERM" : code !== "ESRCH";
    }
  }

  isDead(pid: number, opts: PidCheckOptions = {}): boolean {
    return !this.isAlive(pid, opts);
  }
}

const probe = new ProcessProbe();

export function isPidDead(pid: number): boolean {
  return probe.isDead(pid, { minPid: 1, maxPid: Number.MAX_SAFE_INTEGER, invalidReturns: "alive" });
}

export function isPidAliveStrict(pid: number): boolean {
  return probe.isAlive(pid, { minPid: 2, maxPid: MAX_PID, invalidReturns: "dead" });
}

export function aliveFailClosed(pid: number): boolean {
  return probe.isAlive(pid, { minPid: 1, maxPid: MAX_PID, invalidReturns: "alive" });
}
