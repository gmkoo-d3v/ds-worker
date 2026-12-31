import type { ChildProcess } from "node:child_process";
import type { HandsContext } from "./hands-env.mts";
import { type BoundedReader, type WaitResult, readStreamBounded, waitAndSweep } from "./hands-process.mts";
import { IS_WIN32 } from "../platform/io.mts";
import { bwrapStatusHasChildPid, launchRefusal } from "../sandbox/sandbox.mts";

type CommandContext = Pick<HandsContext, "cancel" | "leaders" | "leaderStarts">;

type CommandLaunchStrategy =
  | { kind: "bash"; spawnEpochMs: number }
  | { kind: "file"; spawnEpochMs: number }
  | { kind: "helper" };

export class HandsCommandRunner {
  readonly child: ChildProcess;
  private readonly ctx: CommandContext;
  private readonly strategy: CommandLaunchStrategy;
  private readonly streams: BoundedReader[] = [];

  constructor(child: ChildProcess, ctx: CommandContext, strategy: CommandLaunchStrategy) {
    this.child = child;
    this.ctx = ctx;
    this.strategy = strategy;
    if (strategy.kind !== "helper" && child.pid !== undefined) {
      ctx.leaders?.add(child.pid);
      if (IS_WIN32) ctx.leaderStarts?.set(child.pid, "floor:" + strategy.spawnEpochMs);
    }
  }

  read(stream: NodeJS.ReadableStream | null, limit: number): BoundedReader | null {
    if (!stream) return null;
    const reader = readStreamBounded(stream, limit);
    this.streams.push(reader);
    return reader;
  }

  readStatus(isBwrap: boolean): BoundedReader | null {
    return isBwrap ? this.read(this.child.stdio[4] as NodeJS.ReadableStream | null, 16 * 1024) : null;
  }

  readIpc(isBwrap: boolean, limit: number) {
    const fd3Read = this.read(this.child.stdio[3] as NodeJS.ReadableStream | null, limit);
    const fd4Read = this.readStatus(isBwrap);
    const errRead = this.read(this.child.stderr, 64 * 1024);
    return { fd3Read, fd4Read, errRead };
  }

  wait(deadlineMs?: number): Promise<WaitResult> {
    return waitAndSweep(this.child, {
      deadlineMs,
      cancel: this.ctx.cancel,
      forceFullSweep: this.strategy.kind !== "file",
      streams: this.streams,
      leaderStarts: this.strategy.kind === "helper" ? undefined : this.ctx.leaderStarts,
    });
  }

  reconcileLeader(remove: boolean): void {
    const { pid } = this.child;
    if (!IS_WIN32 || pid === undefined || this.strategy.kind === "helper") return;
    const { leaders, leaderStarts } = this.ctx;
    if (remove) {
      leaders?.delete(pid);
      leaderStarts?.delete(pid);
    } else {
      const prev = leaderStarts?.get(pid);
      if (prev !== undefined && prev.split(":").length === 2) {
        leaderStarts?.set(pid, prev + ":" + Date.now());
      }
    }
  }

  static refusal(code: number | null, stderr: string, isBwrap: boolean, status: string) {
    return launchRefusal(code, stderr, process.platform,
      isBwrap ? { bwrapChildStarted: bwrapStatusHasChildPid(status) } : undefined);
  }
}
