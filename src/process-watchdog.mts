import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { appendFileSync, closeSync, fstatSync, openSync } from "node:fs";
import { constants } from "node:os";
import { snapshotOf, sweep } from "./process-sweep.mts";
import type { Snapshot } from "./process-sweep.mts";

export type GivenUp = "" | "idle" | "max-runtime" | "interrupted";
export type Limits = { idle: number; max: number; progress: number };
type At = { cwd: string; stdout: string; stderr: string; input?: string; env?: Record<string, string> };
type Exit = { exited: boolean; code: number | null; signal: NodeJS.Signals | null; failed: boolean; done: Promise<void> };

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function close(fd: number): void {
  try { closeSync(fd); } catch {}
}

function waitAtMost(done: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    void done.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export async function runWithWatchdog(command: string[], at: At, limits: Limits, cancel: AbortSignal): Promise<{ code: number; givenUp: GivenUp }> {
  const outFd = openSync(at.stdout, "wx", 0o600);
  try {
    const errFd = openSync(at.stderr, "wx", 0o600);
    let child: ChildProcess;
    try {
      child = spawn(command[0] ?? "", command.slice(1), {
        cwd: at.cwd,
        detached: true,
        stdio: [at.input === undefined ? "ignore" : "pipe", outFd, errFd],
        env: { ...process.env, ...at.env, PWD: at.cwd },
      });
    } finally {
      close(errFd);
    }
    return await watch(child, outFd, at, limits, cancel);
  } finally {
    close(outFd);
  }
}

async function watch(child: ChildProcess, outFd: number, at: At, limits: Limits, cancel: AbortSignal): Promise<{ code: number; givenUp: GivenUp }> {
  let notify = (): void => {};
  const exit: Exit = { exited: false, code: null, signal: null, failed: false, done: new Promise<void>((resolve) => { notify = resolve; }) };
  child.on("exit", (code, signal) => {
    exit.exited = true;
    exit.code = code;
    exit.signal = signal;
    notify();
  });
  child.on("error", (error) => {
    try { appendFileSync(at.stderr, `${error.message}\n`); } catch {}
    exit.failed = true;
    exit.exited = true;
    notify();
  });
  let givenUp: GivenUp = "";
  let failure: { error: unknown } | null = null;
  let stdinError: Error | null = null;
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
    const start = performance.now();
    let active = start;
    let beat = start;
    let last = "";
    while (!exit.exited) {
      if (stdinError !== null) break;
      const size = String(fstatSync(outFd).size);
      const now = performance.now();
      if (size !== last) { last = size; active = now; }
      if (cancel.aborted) givenUp = "interrupted";
      else if (limits.max > 0 && (now - start) / 1000 >= limits.max) givenUp = "max-runtime";
      else if (limits.idle > 0 && (now - active) / 1000 >= limits.idle) givenUp = "idle";
      if (givenUp !== "") break;
      if (limits.progress > 0 && (now - beat) / 1000 >= limits.progress) {
        beat = now;
        process.stderr.write(`ds-worker: still running after ${Math.floor((now - start) / 1000)}s\n`);
      }
      await sleep(200);
    }
  } catch (error) {
    failure = { error };
  }
  if (child.pid !== undefined) await end(child.pid, exit, givenUp !== "" || failure !== null || stdinError !== null);
  if (failure !== null) throw failure.error;
  if (cancel.aborted) givenUp = "interrupted";
  if (givenUp === "interrupted") return { code: 130, givenUp };
  if (givenUp !== "") return { code: 124, givenUp };
  if (stdinError !== null) return { code: 1, givenUp };
  if (exit.failed) return { code: 127, givenUp };
  if (exit.signal !== null) return { code: 128 + (constants.signals[exit.signal] ?? 0), givenUp };
  return { code: exit.code ?? 127, givenUp };
}

async function end(pid: number, exit: Exit, forced: boolean): Promise<void> {
  let snapshot: Snapshot = new Map();
  if (forced && !exit.exited) {
    snapshot = snapshotOf(pid);
    try {
      process.kill(-pid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") {
        process.stderr.write(`ds-worker: could not send SIGTERM to process group ${pid}: EPERM\n`);
      }
    }
    for (let i = 0; i < 30 && !exit.exited; i += 1) await sleep(100);
  }
  await sweep(pid, snapshot, () => !exit.exited);
  if (!exit.exited) await waitAtMost(exit.done, 2000);
  if (!exit.exited) process.stderr.write(`ds-worker: process ${pid} did not report its end: check that it has stopped\n`);
}
