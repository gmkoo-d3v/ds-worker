import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { appendFileSync, closeSync, fstatSync, openSync } from "node:fs";
import { constants } from "node:os";
import { IS_WIN32 } from "./io.mts";
import { killProcessTreeWin32, snapshotOf, sweep } from "./process-sweep.mts";
import type { Snapshot, SweepResult } from "./process-sweep.mts";

export type GivenUp = "" | "idle" | "max-runtime" | "interrupted";
export type Limits = { idle: number; max: number; progress: number; deadlineMs?: number };
export type WatchdogResult = { code: number; rawCode: number | null; givenUp: GivenUp; sweepOk: boolean; survivors: number[] };
type At = { cwd: string; stdout: string; stderr: string; input?: string; env?: Record<string, string>; exactEnv?: boolean };
type Exit = { exited: boolean; code: number | null; signal: NodeJS.Signals | null; failed: boolean; exitTime: number | null; done: Promise<void> };

export class DeadlineExceeded extends Error {}

const MAX_TIMEOUT_MS = 2_147_483_647;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function armDeadlineTimer(deadlineMs: number, onExpire: () => void): () => void {
  if (!Number.isFinite(deadlineMs)) return () => {};
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = (): void => {
    if (cancelled) return;
    const left = deadlineMs - performance.now();
    if (left <= 0) {
      cancelled = true;
      onExpire();
      return;
    }
    const hop = Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.ceil(left)));
    timer = setTimeout(() => {
      timer = undefined;
      if (cancelled) return;
      if (performance.now() >= deadlineMs) {
        cancelled = true;
        onExpire();
      } else {
        schedule();
      }
    }, hop);
  };
  schedule();
  return () => {
    cancelled = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
}

function close(fd: number): void {
  try { closeSync(fd); } catch {}
}

function waitAtMost(done: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.floor(ms))));
    void done.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export async function runWithWatchdog(command: string[], at: At, limits: Limits, cancel: AbortSignal): Promise<WatchdogResult> {
  if (limits.deadlineMs !== undefined && performance.now() >= limits.deadlineMs) {
    return { code: 124, rawCode: null, givenUp: "max-runtime", sweepOk: true, survivors: [] };
  }
  const outFd = openSync(at.stdout, "wx", 0o600);
  try {
    const errFd = openSync(at.stderr, "wx", 0o600);
    let child: ChildProcess;
    try {
      child = spawn(command[0] ?? "", command.slice(1), {
        cwd: at.cwd,
        detached: true,
        windowsHide: true,
        stdio: [at.input === undefined ? "ignore" : "pipe", outFd, errFd],
        env: at.exactEnv ? { ...(at.env ?? {}), PWD: at.cwd } : { ...process.env, ...at.env, PWD: at.cwd },
      });
    } finally {
      close(errFd);
    }
    return await watch(child, outFd, at, limits, cancel);
  } finally {
    close(outFd);
  }
}

async function watch(child: ChildProcess, outFd: number, at: At, limits: Limits, cancel: AbortSignal): Promise<WatchdogResult> {
  let notify = (): void => {};
  let notifyWake = (): void => {};
  const exit: Exit = { exited: false, code: null, signal: null, failed: false, exitTime: null, done: new Promise<void>((resolve) => { notify = resolve; }) };
  child.on("exit", (code, signal) => {
    exit.exited = true;
    exit.code = code;
    exit.signal = signal;
    exit.exitTime = performance.now();
    notify();
    notifyWake();
  });
  child.on("error", (error) => {
    try { appendFileSync(at.stderr, `${error.message}\n`); } catch {}
    exit.failed = true;
    exit.exited = true;
    exit.exitTime = performance.now();
    notify();
    notifyWake();
  });
  let givenUp: GivenUp = "";
  let failure: { error: unknown } | null = null;
  let stdinError: Error | null = null;
  const start = performance.now();
  const effectiveDeadlineMs = Math.min(
    limits.deadlineMs ?? Number.POSITIVE_INFINITY,
    limits.max > 0 ? start + limits.max * 1000 : Number.POSITIVE_INFINITY,
  );
  const stopDeadlineTimer = armDeadlineTimer(effectiveDeadlineMs, () => {
    if (!exit.exited && givenUp === "") givenUp = "max-runtime";
    notifyWake();
  });
  try {
    if (at.input !== undefined && child.stdin) {
      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") {
          stdinError = error;
          try { appendFileSync(at.stderr, `${error.message}\n`); } catch {}
        }
      });
      child.stdin.end(at.input);
    }
    let active = start;
    let beat = start;
    let last = "";
    while (!exit.exited) {
      if (stdinError !== null) break;
      const size = String(fstatSync(outFd).size);
      const now = performance.now();
      if (size !== last) { last = size; active = now; }
      if (cancel.aborted) givenUp = "interrupted";
      else if (Number.isFinite(effectiveDeadlineMs) && now >= effectiveDeadlineMs) givenUp = "max-runtime";
      else if (limits.idle > 0 && (now - active) / 1000 >= limits.idle) givenUp = "idle";
      if (givenUp !== "") break;
      if (limits.progress > 0 && (now - beat) / 1000 >= limits.progress) {
        beat = now;
        process.stderr.write(`ds-worker: still running after ${Math.floor((now - start) / 1000)}s\n`);
      }
      const sleepMs = Number.isFinite(effectiveDeadlineMs)
        ? Math.min(200, Math.max(1, Math.floor(effectiveDeadlineMs - now)))
        : 200;
      const wake = new Promise<void>((resolve) => { notifyWake = resolve; });
      await waitAtMost(wake, sleepMs);
    }
  } catch (error) {
    failure = { error };
  } finally {
    stopDeadlineTimer();
  }
  if (givenUp === "" && !cancel.aborted && Number.isFinite(effectiveDeadlineMs) && (exit.exitTime ?? performance.now()) >= effectiveDeadlineMs) {
    givenUp = "max-runtime";
  }
  const sweepResult: SweepResult = child.pid !== undefined
    ? await end(child.pid, exit, givenUp !== "" || failure !== null || stdinError !== null)
    : { ok: true, survivors: [] };
  if (failure !== null) throw failure.error;
  if (cancel.aborted) givenUp = "interrupted";
  else if (givenUp === "" && Number.isFinite(effectiveDeadlineMs) && performance.now() >= effectiveDeadlineMs) {
    givenUp = "max-runtime";
  }
  const rawCode = exit.exited ? exit.code : null;
  if (givenUp === "interrupted") return { code: 130, rawCode, givenUp, sweepOk: sweepResult.ok, survivors: sweepResult.survivors };
  if (givenUp !== "") return { code: 124, rawCode, givenUp, sweepOk: sweepResult.ok, survivors: sweepResult.survivors };
  if (stdinError !== null) return { code: 1, rawCode, givenUp, sweepOk: sweepResult.ok, survivors: sweepResult.survivors };
  if (exit.failed) return { code: 127, rawCode, givenUp, sweepOk: sweepResult.ok, survivors: sweepResult.survivors };
  if (exit.signal !== null) return { code: 128 + (constants.signals[exit.signal] ?? 0), rawCode, givenUp, sweepOk: sweepResult.ok, survivors: sweepResult.survivors };
  return { code: exit.code ?? 127, rawCode, givenUp, sweepOk: sweepResult.ok, survivors: sweepResult.survivors };
}

async function end(pid: number, exit: Exit, forced: boolean): Promise<SweepResult> {
  let snapshot: Snapshot = new Map();
  if (forced && !exit.exited) {
    snapshot = snapshotOf(pid);
    if (IS_WIN32) {
      killProcessTreeWin32(pid);
    } else {
      try {
        process.kill(-pid, "SIGTERM");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EPERM") {
          process.stderr.write(`ds-worker: could not send SIGTERM to process group ${pid}: EPERM\n`);
        }
      }
    }
    for (let i = 0; i < 30 && !exit.exited; i += 1) await sleep(100);
  }
  const result = await sweep(pid, snapshot, () => !exit.exited);
  if (!exit.exited) await waitAtMost(exit.done, 2000);
  if (!exit.exited) {
    process.stderr.write(`ds-worker: process ${pid} did not report its end: check that it has stopped\n`);
    return {
      ok: false,
      survivors: result.survivors.includes(pid) ? result.survivors : [...result.survivors, pid],
    };
  }
  return result;
}
