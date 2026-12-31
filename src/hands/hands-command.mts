import type { Win32Job, JobResult } from "../platform/win32-job.mts";
import type { ChildProcess } from "node:child_process";
import type { HandsContext } from "./hands-env.mts";
import { type BoundedReader, type WaitResult, readStreamBounded, waitAndSweep } from "./hands-process.mts";
import { IS_WIN32 } from "../platform/io.mts";
import { bwrapStatusHasChildPid, launchRefusal } from "../sandbox/sandbox.mts";

type CommandContext = Pick<HandsContext, "cancel" | "leaders" | "leaderStarts">;

type CommandLaunchStrategy =
  | { kind: "bash"; spawnEpochMs: number }
  | { kind: "file"; spawnEpochMs: number }
  | { kind: "job"; owner: Win32Job; spawnEpochMs: number }
  | { kind: "leaf"; spawnEpochMs: number }
  | { kind: "helper" };

type Generation = { pid: number; floor: number; result?: JobResult };
const generations = new WeakMap<object, Set<Generation>>();

export function registerLaunch(ctx: Pick<CommandContext, "leaders" | "leaderStarts">, pid: number, floor: number) {
  const key = ctx.leaders ?? ctx.leaderStarts ?? ctx;
  const pending = generations.get(key) ?? new Set<Generation>();
  generations.set(key, pending);
  const entry: Generation = { pid, floor };
  pending.add(entry);
  ctx.leaders?.add(pid);
  ctx.leaderStarts?.set(pid, "floor:" + floor);
  return (ok: boolean, result?: JobResult) => {
    entry.result = result;
    if (ok) pending.delete(entry);
    const other = [...pending].find(item => item.pid === pid);
    if (other) ctx.leaderStarts?.set(pid, "floor:" + other.floor);
    else {
      ctx.leaderStarts?.delete(pid);
      ctx.leaders?.delete(pid);
    }
  };
}

export function checkLaunches(leaders: Set<number>) {
  const ids = new Set(leaders);
  for (const entry of generations.get(leaders) ?? []) ids.add(entry.pid);
  return { ok: ids.size === 0, survivors: [...ids] };
}

export class HandsCommandRunner {
  readonly child: ChildProcess;
  private readonly reconcile?: ReturnType<typeof registerLaunch>;
  private readonly ctx: CommandContext;
  private readonly strategy: CommandLaunchStrategy;
  private readonly streams: BoundedReader[] = [];

  constructor(child: ChildProcess, ctx: CommandContext, strategy: CommandLaunchStrategy) {
    this.child = child;
    this.ctx = ctx;
    this.strategy = strategy;
    if (strategy.kind !== "helper" && child.pid !== undefined) {
      if (IS_WIN32) this.reconcile = registerLaunch(ctx, child.pid, strategy.spawnEpochMs);
      else ctx.leaders?.add(child.pid);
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

  async wait(deadlineMs?: number): Promise<WaitResult> {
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

  static refusal(code: number | null, stderr: string, isBwrap: boolean, status: string) {
    return launchRefusal(code, stderr, process.platform,
      isBwrap ? { bwrapChildStarted: bwrapStatusHasChildPid(status) } : undefined);
  }
}
