import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { lstatSync, mkdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { configPath, sandboxPolicy } from "./config.mts";
import { DeadlineExceeded } from "./process-watchdog.mts";
import {
  buildV3SandboxCommand,
  bwrapStatusHasChildPid,
  isOsSandboxSupportedPlatform,
  launchRefusal,
  sandboxBackendForPlatform,
} from "./sandbox.mts";
import { capture, captureVerifyChanges, type VerifyChanges } from "./capture.mts";
import { removeRun, type Excluded, type Scan } from "./isolated-copy.mts";
import { deserializeCapture, serializeCapture, type SerializedCapture } from "./helper-runner.mts";
import { type HandsContext, resolveBuiltModule, trustedRunnerFiles, getCachedToolchains } from "./hands-env.mts";
import { type BoundedReader, readStreamBounded, waitAndSweep } from "./hands-process.mts";

const MAX_HELPER_RES_BYTES = 16 * 1024 * 1024;

export class HelperLaunchRefusal extends Error {
  readonly sweepOk: boolean;
  readonly survivors: number[];
  constructor(message: string, sweepOk = true, survivors: number[] = []) {
    super(message);
    this.name = "HelperLaunchRefusal";
    this.sweepOk = sweepOk;
    this.survivors = survivors;
  }
}

export class HelperSweepError extends Error {
  readonly survivors: number[];
  constructor(op: string, survivors: number[]) {
    super(`helper ${op} process sweep failed; surviving PIDs: ${survivors.join(", ")}`);
    this.name = "HelperSweepError";
    this.survivors = survivors;
  }
}

function helperCommand(
  ctx: Pick<HandsContext, "stateDir" | "runDir" | "fakeHome" | "activeConfigPath">,
  op: "capture-a" | "capture-b" | "remove-run",
) {
  const tc = getCachedToolchains(ctx.stateDir, ctx.activeConfigPath);
  const isBwrap = sandboxBackendForPlatform(process.platform) === "bwrap";
  return buildV3SandboxCommand([process.execPath, resolveBuiltModule("helper-runner"), op], {
    ...tc,
    kind: "helper",
    stateDir: ctx.stateDir,
    runDir: ctx.runDir,
    fakeHome: ctx.fakeHome,
    cwd: ctx.runDir,
    activeConfigPath: ctx.activeConfigPath,
    trustedCodeFiles: trustedRunnerFiles("helper-runner"),
    verifyNetwork: "none",
    ...(isBwrap ? { jsonStatusFd: 4 } : {}),
  });
}

export function removeRunInHelperSandboxSync(
  runDir: string,
  stateDir: string,
  scope: "contents" | "copies",
  sandbox = sandboxPolicy(stateDir).value,
): string[] {
  if (!isOsSandboxSupportedPlatform(process.platform) || sandbox === "off") {
    return scope === "copies" ? ["base", "work"].flatMap((name) => removeRun(join(runDir, name))) : removeRun(runDir);
  }
  if (!lstatSync(runDir).isDirectory()) throw new Error("cleanup requires a real run directory");
  const isBwrap = sandboxBackendForPlatform(process.platform) === "bwrap";
  const built = helperCommand({ stateDir, runDir, fakeHome: runDir, activeConfigPath: configPath }, "remove-run");
  const res = spawnSync(built.command[0]!, built.command.slice(1), {
    cwd: runDir,
    env: { ...built.env, PWD: runDir },
    stdio: isBwrap ? ["pipe", "ignore", "pipe", "pipe", "pipe"] : ["pipe", "ignore", "pipe", "pipe"],
    input: JSON.stringify({ target: runDir, scope }),
    timeout: 30_000,
    killSignal: "SIGKILL",
    maxBuffer: MAX_HELPER_RES_BYTES,
  });
  if (res.error) throw res.error;
  const statusRaw = isBwrap && res.output?.[4] ? res.output[4].toString() : "";
  const refusal = launchRefusal(
    res.status,
    res.stderr?.toString() ?? "",
    process.platform,
    isBwrap ? { bwrapChildStarted: bwrapStatusHasChildPid(statusRaw) } : undefined,
  );
  if (refusal) throw new HelperLaunchRefusal(refusal);
  if (res.status !== 0 || !res.output[3]?.length) throw new Error(`remove-run helper failed (exit ${res.status ?? "?"})`);
  const reply = JSON.parse(res.output[3].toString()) as { ok: boolean; remaining?: unknown; error?: string };
  if (!reply.ok || !Array.isArray(reply.remaining) || !reply.remaining.every((p) => typeof p === "string")) {
    throw new Error(reply.error || "invalid remove-run reply");
  }
  if (scope === "contents" && reply.remaining.length === 0) rmdirSync(runDir);
  return reply.remaining;
}

export async function runHelperInSandbox<T>(
  ctx: Pick<HandsContext, "runDir" | "stateDir" | "fakeHome" | "activeConfigPath" | "sandbox" | "deadlineMs" | "cancel" | "redact">,
  op: "capture-a" | "capture-b" | "remove-run",
  payload: Record<string, unknown>,
): Promise<T> {
  const useOsSandbox = ctx.sandbox === "on" && isOsSandboxSupportedPlatform(process.platform);
  if (!useOsSandbox) {
    if (op === "capture-a") {
      const p = payload as { run: string; before: Array<[string, string]>; excluded: Excluded[]; ignoreRules: boolean };
      const c = capture(p.run, new Map(p.before) as Scan, p.excluded, p.ignoreRules, ctx.deadlineMs);
      return { ok: true, capture: serializeCapture(c) } as T;
    }
    if (op === "capture-b") {
      const p = payload as { run: string; capture: SerializedCapture; ignoreRules: boolean };
      const cap = deserializeCapture(p.capture);
      const vc: VerifyChanges = captureVerifyChanges(p.run, cap.postScan, cap, p.ignoreRules, ctx.deadlineMs, ctx.cancel);
      return { ok: true, verifyChanges: vc } as T;
    }
    const p = payload as { target: string };
    return { ok: true, remaining: removeRun(p.target) } as T;
  }

  mkdirSync(ctx.fakeHome, { recursive: true, mode: 0o700 });
  const isBwrap = sandboxBackendForPlatform(process.platform) === "bwrap";
  const built = helperCommand(ctx, op);
  if (ctx.deadlineMs !== undefined && Number.isFinite(ctx.deadlineMs) && performance.now() >= ctx.deadlineMs) {
    throw new DeadlineExceeded(`max-runtime exceeded before ${op}`);
  }
  const child: ChildProcess = spawn(built.command[0] ?? "", built.command.slice(1), {
    cwd: ctx.runDir,
    detached: true,
    stdio: isBwrap ? ["pipe", "ignore", "pipe", "pipe", "pipe"] : ["pipe", "ignore", "pipe", "pipe"],
    env: { ...built.env, PWD: ctx.runDir },
  });

  const fd3 = child.stdio[3] as NodeJS.ReadableStream | null;
  const fd4 = isBwrap ? (child.stdio[4] as NodeJS.ReadableStream | null) : null;
  const fd3Read = fd3 ? readStreamBounded(fd3, MAX_HELPER_RES_BYTES) : null;
  const fd4Read = fd4 ? readStreamBounded(fd4, 16 * 1024) : null;
  const errRead = child.stderr ? readStreamBounded(child.stderr, 64 * 1024) : null;
  const streams: BoundedReader[] = [];
  if (fd3Read) streams.push(fd3Read);
  if (fd4Read) streams.push(fd4Read);
  if (errRead) streams.push(errRead);

  if (child.stdin) {
    child.stdin.on("error", () => {});
    const remainingMs = ctx.deadlineMs === undefined ? undefined : Math.max(0, Math.floor(ctx.deadlineMs - performance.now()));
    child.stdin.end(JSON.stringify({ ...payload, deadlineMs: undefined, remainingMs }));
  }

  const waited = await waitAndSweep(child, {
    deadlineMs: ctx.deadlineMs,
    cancel: ctx.cancel,
    forceFullSweep: true,
    streams,
  });

  const errBuf = errRead ? await errRead.done : Buffer.alloc(0);
  const statusBuf = fd4Read ? await fd4Read.done : Buffer.alloc(0);
  const refusal = launchRefusal(
    waited.exitCode,
    errBuf.toString("utf8"),
    process.platform,
    isBwrap ? { bwrapChildStarted: bwrapStatusHasChildPid(statusBuf.toString("utf8")) } : undefined,
  );
  if (refusal !== null) throw new HelperLaunchRefusal(ctx.redact(refusal), waited.sweepOk, waited.survivors);
  if (!waited.sweepOk) {
    throw new HelperSweepError(op, waited.survivors);
  }
  if (waited.interrupted) throw new Error("helper interrupted");
  if (waited.timedOut) throw new DeadlineExceeded("helper timed out");
  if (!fd3Read) throw new Error("helper IPC fd 3 missing");
  const resBuf = await fd3Read.done;
  if (fd3Read.exceeded()) {
    throw new Error("helper IPC response exceeded 16 MiB");
  }
  if (resBuf.length === 0) {
    throw new Error(`helper ${op} returned empty reply (exit ${waited.exitCode ?? "?"}): ${ctx.redact(errBuf.toString("utf8").slice(0, 300))}`);
  }
  const parsed = JSON.parse(resBuf.toString("utf8")) as { ok?: boolean; error?: string; timedOut?: boolean } & T;
  if (parsed.timedOut) throw new DeadlineExceeded("helper timed out");
  if (!parsed.ok) {
    throw new Error(`helper ${op} failed: ${ctx.redact(parsed.error ?? "unknown error")}`);
  }
  return parsed;
}
