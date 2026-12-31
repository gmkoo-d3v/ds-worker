import type { ChildProcess } from "node:child_process";
import { IS_WIN32 } from "./io.mts";
import { killProcessTreeWin32, snapshotOf, sweep } from "./process-sweep.mts";
import { armDeadlineTimer } from "./process-watchdog.mts";

const STREAM_DRAIN_GRACE_MS = 500;

function isGroupAlive(pid: number): boolean {
  try {
    process.kill(IS_WIN32 ? pid : -pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code !== "ESRCH";
  }
}

function waitAtMost<T>(p: Promise<T>, ms: number): Promise<{ timedOut: boolean }> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve({ timedOut: true }), Math.max(1, ms));
    t.unref();
    p.then(
      () => { clearTimeout(t); resolve({ timedOut: false }); },
      () => { clearTimeout(t); resolve({ timedOut: false }); },
    );
  });
}

async function conditionalSweep(
  pid: number,
  forced: boolean,
  exited: () => boolean,
  exitPromise: Promise<void>,
  leaderStarts?: Map<number, string>,
): Promise<{ ok: boolean; survivors: number[] }> {
  if (!forced && exited() && !isGroupAlive(pid)) {
    return { ok: true, survivors: [] };
  }
  const snap = !exited() ? snapshotOf(pid) : new Map<number, string>();
  const exactStart = snap.get(pid);
  if (exactStart !== undefined && exactStart !== "") {
    leaderStarts?.set(pid, `exact:${exactStart}`);
  }
  if (!exited()) {
    if (IS_WIN32) {
      killProcessTreeWin32(pid);
    } else {
      try { process.kill(-pid, "SIGTERM"); } catch {}
    }
    await waitAtMost(exitPromise, 500);
  }
  const res = await sweep(pid, snap, () => !exited());
  if (!exited()) {
    await waitAtMost(exitPromise, 500);
  }
  if (!exited()) {
    return {
      ok: false,
      survivors: res.survivors.includes(pid) ? res.survivors : [...res.survivors, pid],
    };
  }
  return res;
}

export type BoundedReader = {
  done: Promise<Buffer>;
  exceeded: () => boolean;
  destroy: () => void;
};

export function readStreamBounded(stream: NodeJS.ReadableStream, maxBytes: number): BoundedReader {
  const chunks: Buffer[] = [];
  let total = 0;
  let over = false;
  let settled = false;
  let finish = (): void => {};
  const done = new Promise<Buffer>((resolve) => {
    finish = () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    };
    stream.on("data", (chunk: Buffer) => {
      if (over) return;
      const remaining = maxBytes - total;
      if (chunk.length <= remaining) {
        chunks.push(chunk);
        total += chunk.length;
      } else {
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining));
          total += remaining;
        }
        over = true;
      }
    });
    stream.once("end", finish);
    stream.once("close", finish);
    stream.once("error", finish);
  });
  const destroy = (): void => {
    if ("destroy" in stream && typeof stream.destroy === "function") {
      try { stream.destroy(); } catch {}
    }
    finish();
  };
  return { done, exceeded: () => over, destroy };
}

export type WaitResult = {
  exitCode: number | null;
  timedOut: boolean;
  interrupted: boolean;
  sweepOk: boolean;
  survivors: number[];
};

export async function waitAndSweep(
  child: ChildProcess,
  opts: {
    deadlineMs?: number;
    cancel: AbortSignal;
    forceFullSweep: boolean;
    streams: BoundedReader[];
    leaderStarts?: Map<number, string>;
  },
): Promise<WaitResult> {
  let exited = false;
  let exitCode: number | null = null;
  let timedOut = false;
  let interrupted = false;

  let resolveExit = (): void => {};
  const exitPromise = new Promise<void>((resolve) => { resolveExit = resolve; });
  let resolveWait = (): void => {};
  const waitPromise = new Promise<void>((resolve) => { resolveWait = resolve; });

  const doneWait = (): void => resolveWait();
  child.once("exit", (code) => {
    exited = true;
    exitCode = code;
    resolveExit();
    doneWait();
  });
  child.once("error", () => {
    exited = true;
    exitCode = 127;
    resolveExit();
    doneWait();
  });

  const onAbort = (): void => {
    interrupted = true;
    doneWait();
  };
  if (opts.cancel.aborted) {
    interrupted = true;
    doneWait();
  } else {
    opts.cancel.addEventListener("abort", onAbort, { once: true });
  }

  const stopTimer = opts.deadlineMs !== undefined
    ? armDeadlineTimer(opts.deadlineMs, () => {
        timedOut = true;
        doneWait();
      })
    : () => {};

  try {
    await waitPromise;
  } finally {
    stopTimer();
    opts.cancel.removeEventListener("abort", onAbort);
  }

  const forced = opts.forceFullSweep || timedOut || interrupted || exitCode !== 0 || !exited;
  const sweepRes = child.pid !== undefined
    ? await conditionalSweep(child.pid, forced, () => exited, exitPromise, opts.leaderStarts)
    : { ok: true, survivors: [] };

  let sweepOk = sweepRes.ok;
  if (opts.streams.length > 0) {
    const drain = await waitAtMost(Promise.all(opts.streams.map((s) => s.done)), STREAM_DRAIN_GRACE_MS);
    if (drain.timedOut) {
      for (const s of opts.streams) s.destroy();
      if (!timedOut && !interrupted) sweepOk = false;
    }
  }

  const survivors = !sweepOk && !sweepRes.survivors.length && child.pid !== undefined ? [child.pid] : sweepRes.survivors;
  return { exitCode, timedOut, interrupted, sweepOk, survivors };
}
