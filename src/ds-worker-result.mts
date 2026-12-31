import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fsyncSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  LockHeldError,
  lock,
  promoteStagedResultFile,
  readJsonResultFile,
  readLifecycleDetailed,
  readValidStagedResult,
  writeLifecycle,
} from "./apply.mts";
import { redactJsonValue } from "./config.mts";
import { RESULT_MAX_BYTES, STAGED_RESULT_FILENAME, serializeBoundedResultJson, updateDetachedCompleted } from "./detach.mts";
import { IS_WIN32, openNoFollowSync } from "./io.mts";
import { executionOf } from "./outcome.mts";
import type { Result, Redact, ActiveDetachedContext } from "./ds-worker-cli.mts";

export function safeJson(redact: Redact, value: unknown, opts?: { preserveApplyPaths?: boolean }): string {
  return JSON.stringify(redactJsonValue(value, redact, opts), null, 2);
}

function sleepSyncMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function renameWithWinRetry(src: string, dst: string): void {
  const maxAttempts = IS_WIN32 ? 3 : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      renameSync(src, dst);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (IS_WIN32 && attempt + 1 < maxAttempts && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
        if (code === "EPERM" || code === "EACCES") {
          try { chmodSync(dst, 0o666); } catch {}
          try { chmodSync(src, 0o666); } catch {}
        }
        sleepSyncMs(20);
        continue;
      }
      throw error;
    }
  }
}

function fsyncDirBestEffort(dir: string): void {
  if (IS_WIN32) return;
  let dfd: number | null = null;
  try {
    dfd = openSync(dir, constants.O_RDONLY);
    fsyncSync(dfd);
  } catch {
  } finally {
    if (dfd !== null) try { closeSync(dfd); } catch {}
  }
}

export function stageResultAtomically(redact: Redact, runDir: string, record: Record<string, unknown>): { staged: string; serialized: string } {
  const tmp = join(runDir, `.result-${randomBytes(8).toString("hex")}`);
  const staged = join(runDir, STAGED_RESULT_FILENAME);
  const safe = serializeBoundedResultJson(record, redact, RESULT_MAX_BYTES);
  const fd = openNoFollowSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    if (!IS_WIN32) fchmodSync(fd, 0o600);
    writeFileSync(fd, safe);
    fsyncSync(fd);
  } catch (error) {
    try { closeSync(fd); } catch {}
    try { rmSync(tmp, { force: true }); } catch {}
    throw error;
  }
  closeSync(fd);
  try {
    renameWithWinRetry(tmp, staged);
    fsyncDirBestEffort(runDir);
    return { staged, serialized: safe };
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

export function syncDegradedResult(result: Result, serialized: string): Result {
  if (result.outcome !== "FAILED" && serialized.includes("\"outcome\":\"FAILED\"")) {
    try {
      const parsed = JSON.parse(serialized) as Record<string, unknown>;
      if (parsed.outcome === "FAILED") {
        return {
          ...result,
          outcome: "FAILED",
          execution: "failed",
          verdict: null,
          exit: 1,
          status: "failed",
          text: typeof parsed.text === "string" ? parsed.text : "",
          errors: Array.isArray(parsed.errors) ? parsed.errors.filter((e): e is string => typeof e === "string") : ["result.json exceeded 16 MiB limit"],
          changed_files: null,
          excluded: null,
          flagged: null,
          ignored: null,
          patch: null,
          patch_sha256: null,
          verify: null,
          verify_changes: null,
        };
      }
    } catch {}
  }
  return result;
}

export function publishStagedResult(runDir: string, staged: string): void {
  const final = join(runDir, "result.json");
  try {
    renameSync(staged, final);
    fsyncDirBestEffort(runDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && existsSync(final)) {
      return;
    }
    throw error;
  }
}

export async function acquireRunLock(
  stateDir: string,
  key: string,
  kind: "worker" | "reader",
  deadlineMs: number,
  cancelSignal: AbortSignal,
): Promise<() => void> {
  const maxAttempts = 8;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return lock(stateDir, key, key, [], kind);
    } catch (error) {
      if (
        error instanceof LockHeldError
        && error.message.includes("another gc is running")
        && attempt + 1 < maxAttempts
        && !cancelSignal.aborted
        && (!Number.isFinite(deadlineMs) || performance.now() < deadlineMs)
      ) {
        await new Promise<void>((r) => setTimeout(r, 25 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }
  return lock(stateDir, key, key, [], kind);
}

export function writeV3Log(path: string, content: string): void {
  try {
    writeFileSync(path, content, { mode: 0o600 });
  } catch {}
}

export function recordDetachedFailure(
  ctx: ActiveDetachedContext | null,
  redact: Redact,
  code: number,
  outcome: string,
  safeMsg: string,
  sweepOk: boolean,
  survivors: number[],
): void {
  if (ctx === null) return;
  let lockKey: string;
  try { lockKey = realpathSync(ctx.runDir); } catch { lockKey = ctx.runDir; }
  let release: () => void;
  try { release = lock(dirname(dirname(ctx.runDir)), lockKey, ctx.runDir, [], "apply"); } catch { return; }
  let stagedResult: string | null = null;
  try {
    const lcRes = readLifecycleDetailed(ctx.runDir);
    if (lcRes.status === "read_error") return;
    if (lcRes.status === "ok" && (lcRes.record.state === "applying" || lcRes.record.state === "applied" || lcRes.record.state === "partial")) return;
    const existingFinal = readJsonResultFile(join(ctx.runDir, "result.json"), RESULT_MAX_BYTES, ctx.run, true);
    if (existingFinal.exists) {
      if (existingFinal.result !== null && lcRes.status === "ok" && lcRes.record.state === "active") {
        try { writeLifecycle(ctx.runDir, "finalized"); } catch {}
      }
      return;
    }
    const existingStaged = readValidStagedResult(ctx.runDir, ctx.run, ctx.role);
    if (existingStaged.ok) {
      try { promoteStagedResultFile(ctx.runDir, ctx.run, ctx.role); } catch {}
      if (lcRes.status === "absent" || (lcRes.status === "ok" && lcRes.record.state === "active")) {
        try { writeLifecycle(ctx.runDir, "finalized"); } catch {}
      }
      return;
    }
    if (!("absent" in existingStaged)) return;
    try {
      stagedResult = stageResultAtomically(redact, ctx.runDir, {
        schema_version: 2,
        role: ctx.role,
        outcome,
        execution: executionOf(outcome),
        verdict: null,
        exit: code,
        status: outcome === "MAX_RUNTIME" ? "timed_out_unknown" : "failed",
        agent: ctx.role === "worker" ? "ds-worker-v3" : `ds-${ctx.role}-v3`,
        model: null,
        dir: ctx.dir,
        work_dir: null,
        run: ctx.run,
        session: null,
        tools: [],
        tokens: { total: 0 },
        text: "",
        errors: safeMsg !== "" ? [safeMsg] : [],
        sweep_ok: sweepOk,
        survivors,
        changed_files: null,
        excluded: null,
        flagged: null,
        ignored: null,
        patch: null,
        patch_sha256: null,
        raw_log: join(ctx.runDir, "raw.json"),
        stderr_log: join(ctx.runDir, "stderr.log"),
        verify: null,
        verify_changes: null,
        sandbox: "none",
        ...(ctx.role === "worker"
          ? {
              target: resolve(ctx.dir),
              prefix: "",
              base_tree: null,
              work_tree: null,
            }
          : {}),
      }).staged;
    } catch {}
    if (stagedResult !== null) {
      try { publishStagedResult(ctx.runDir, stagedResult); } catch {}
      if (lcRes.status === "absent" || (lcRes.status === "ok" && lcRes.record.state === "active")) {
        try { writeLifecycle(ctx.runDir, "finalized"); } catch {}
      }
      try {
        updateDetachedCompleted(ctx.runDir, {
          exit: code,
          outcome,
          verdict: null,
          role: ctx.role,
          dir: ctx.dir,
          failOnVerdict: ctx.failOnVerdict,
          jsonMode: ctx.jsonMode,
        });
      } catch {}
    }
  } catch {} finally { try { release(); } catch {} }
}
