import type { Win32Job, JobResult } from "../platform/win32-job.mts";
import type { ChildProcess } from "node:child_process";
import { IS_WIN32 } from "../platform/io.mts";
import { snapshotOf, sweep } from "../platform/process-sweep.mts";
import { armDeadlineTimer } from "../platform/process-watchdog.mts";
import { ProcessProbe } from "../platform/process-probe.mts";
import { waitAtMost } from "../platform/guards.mts";

const STREAM_DRAIN_GRACE_MS = 500;

export type BoundedReader = {
  done: Promise<Buffer>;
  exceeded: () => boolean;
  destroy: () => void;
};

class BoundedStreamReader implements BoundedReader {
  readonly done: Promise<Buffer>;
  private readonly chunks: Buffer[] = [];
  private readonly stream: NodeJS.ReadableStream;
  private remaining: number;
  private over = false;
  private settled = false;
  private finish = (): void => {};

  constructor(stream: NodeJS.ReadableStream, maxBytes: number) {
    this.stream = stream;
    this.remaining = maxBytes;
    this.done = new Promise<Buffer>((resolve) => {
      this.finish = () => {
        if (this.settled) return;
        this.settled = true;
        resolve(Buffer.concat(this.chunks));
      };
      stream.on("data", (chunk: Buffer) => this.append(chunk));
      stream.once("end", this.finish);
      stream.once("close", this.finish);
      stream.once("error", this.finish);
    });
  }

  private append(chunk: Buffer): void {
    if (this.over) return;
    if (chunk.length <= this.remaining) {
      this.chunks.push(chunk);
      this.remaining -= chunk.length;
    } else {
      if (this.remaining > 0) this.chunks.push(chunk.subarray(0, this.remaining));
      this.over = true;
    }
  }

  exceeded = (): boolean => this.over;

  destroy = (): void => {
    const { stream } = this;
    if ("destroy" in stream && typeof stream.destroy === "function") {
      try { stream.destroy(); } catch {}
    }
    this.finish();
  };
}

export function readStreamBounded(stream: NodeJS.ReadableStream, maxBytes: number): BoundedReader {
  return new BoundedStreamReader(stream, maxBytes);
}

export type WaitResult = {
  cleanup?: JobResult;
  exitCode: number | null;
  timedOut: boolean;
  interrupted: boolean;
  sweepOk: boolean;
  survivors: number[];
};

type WaitOptions = {
  windows?: { kind: "job"; owner: Win32Job } | { kind: "leaf" };
  deadlineMs?: number;
  cancel: AbortSignal;
  forceFullSweep: boolean;
  streams: BoundedReader[];
  leaderStarts?: Map<number, string>;
};

const treeOps = { snapshotOf, sweep };

class ProcessSupervisor {
  private readonly tree: typeof treeOps;
  private readonly probe = new ProcessProbe();
  private exited = false;
  private exitCode: number | null = null;

  constructor(tree = treeOps) {
    this.tree = tree;
  }

  private async conditionalSweep(
    pid: number,
    forced: boolean,
    exitPromise: Promise<void>,
    leaderStarts?: Map<number, string>,
  ): Promise<{ ok: boolean; survivors: number[] }> {
    if (IS_WIN32) return { ok: false, survivors: [pid] };
    if (!forced && this.exited && !this.probe.isAlive(pid, { groupOnPosix: true })) {
      return { ok: true, survivors: [] };
    }
    const snap = !this.exited ? this.tree.snapshotOf(pid) : new Map<number, string>();
    const exactStart = snap.get(pid);
    if (exactStart !== undefined && exactStart !== "") {
      leaderStarts?.set(pid, `exact:${exactStart}`);
    }
    if (!this.exited) {
      try { process.kill(-pid, "SIGTERM"); } catch {}
      await waitAtMost(exitPromise, 500, { unref: true });
    }
    const res = await this.tree.sweep(pid, snap, () => !this.exited);
    if (!this.exited) {
      await waitAtMost(exitPromise, 500, { unref: true });
    }
    if (!this.exited) {
      return {
        ok: false,
        survivors: res.survivors.includes(pid) ? res.survivors : [...res.survivors, pid],
      };
    }
    return res;
  }

  async wait(child: ChildProcess, opts: WaitOptions): Promise<WaitResult> {
    let timedOut = false;
    let settled = false;
    let interrupted = false;
    let resolveExit = (): void => {};
    const exitPromise = new Promise<void>((resolve) => { resolveExit = resolve; });
    let resolveWait = (): void => {};
    const waitPromise = new Promise<void>((resolve) => { resolveWait = resolve; });

    const doneWait = (): void => { settled = true; resolveWait(); };
    child.once("exit", (code) => {
      this.exited = true;
      this.exitCode = code;
      resolveExit();
      doneWait();
    });
    child.once("error", () => {
      if ((IS_WIN32 || opts.windows) && child.pid !== undefined) { doneWait(); return; }
      this.exited = true;
      this.exitCode = 127;
      resolveExit();
      doneWait();
    });

    const onAbort = (): void => {
      if (settled) return;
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
          if (settled) return;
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

    const forced = opts.forceFullSweep || timedOut || interrupted || this.exitCode !== 0 || !this.exited;
    let cleanup: JobResult | undefined;
    let sweepRes: { ok: boolean; survivors: number[] };
    if (opts.windows?.kind === "job") {
      const { owner } = opts.windows;
      cleanup = await (this.exited ? owner.completion : owner.stop());
      this.exitCode = cleanup.code;
      sweepRes = cleanup;
    } else if (IS_WIN32 && child.pid !== undefined) {
      if (opts.windows?.kind === "leaf" && !this.exited) {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill(); } catch {}
        }
        await waitAtMost(exitPromise, 2000);
        if (!this.exited) {
          child.stdin?.destroy();
          child.unref();
        }
      }
      const ok = opts.windows?.kind === "leaf" && this.exited;
      sweepRes = { ok, survivors: ok ? [] : [child.pid] };
    } else {
      sweepRes = child.pid !== undefined
        ? await this.conditionalSweep(child.pid, forced, exitPromise, opts.leaderStarts)
        : { ok: true, survivors: [] };
    }

    let sweepOk = sweepRes.ok;
    if (opts.streams.length > 0) {
      const drain = await waitAtMost(Promise.all(opts.streams.map((s) => s.done)), STREAM_DRAIN_GRACE_MS, { unref: true });
      if (drain.timedOut) {
        for (const s of opts.streams) s.destroy();
        if (!timedOut && !interrupted && child.pid !== undefined) {
          sweepOk = false;
          if (cleanup?.ok) cleanup = { ...cleanup, ok: false, survivors: [child.pid], reason: "stream-incomplete" };
        }
      }
    }

    const survivors = !sweepOk && !sweepRes.survivors.length && child.pid !== undefined ? [child.pid] : sweepRes.survivors;
    return { cleanup, exitCode: this.exitCode, timedOut, interrupted, sweepOk, survivors };
  }
}

export async function waitAndSweep(child: ChildProcess, opts: WaitOptions): Promise<WaitResult> {
  return new ProcessSupervisor().wait(child, opts);
}
