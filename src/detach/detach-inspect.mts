import { join } from "node:path";
import { inspectLock, isProcessAliveNonZombie, readLifecycle } from "../apply/apply.mts";
import type { ConfigSnapshot } from "../config/config.mts";
import { buildSubcommandRedactor } from "./detach-command.mts";
import { readDetachedMeta, readDetachedMetaDetailed } from "./detach-meta.mts";
import type { DetachedMetadata } from "./detach-meta.mts";
import { classifyDetachedProcess, isPidAlive, readProcessInfo } from "./detach-process.mts";
import type { ReadProcessState } from "./detach-process.mts";
import { computeElapsedSec, readStderrLines } from "./detach-progress.mts";
import { readOrPromoteFinalizedResultDetailed } from "./detach-result-lifecycle.mts";
import { DetachRefusalError } from "./detach-runs.mts";
import {
  MAX_PID,
  createRunResultReader,
  finalizeDeadActiveLifecycle,
  hasLiveRunLock,
} from "./detach-runtime.mts";
import { IS_WIN32 } from "../platform/io.mts";
import type { Verdict } from "../outcome/outcome.mts";

const STARTUP_EPERM_GRACE_MS = 3000;

export type RunInspection =
  | {
      state: "completed";
      run: string;
      runDir: string;
      role: string;
      pid: number | null;
      startedAt: string | null;
      finishedAt: string | null;
      elapsedSec: number | null;
      outcome: string;
      verdict: Verdict;
      exit: number;
      patch: string | null;
      changedFiles: string[] | null;
      resultPath: string;
      stderrLog: string;
      stderrTail: string[];
      lastProgress: string | null;
      meta: DetachedMetadata | null;
      result: Record<string, unknown>;
    }
  | {
      state: "running";
      run: string;
      runDir: string;
      role: string;
      pid: number;
      startedAt: string | null;
      elapsedSec: number | null;
      resultPath: string;
      stderrLog: string;
      stderrTail: string[];
      lastProgress: string | null;
      meta: DetachedMetadata | null;
    }
  | {
      state: "crashed";
      run: string;
      runDir: string;
      role: string;
      pid: number | null;
      startedAt: string | null;
      elapsedSec: number | null;
      resultPath: string;
      stderrLog: string;
      stderrTail: string[];
      lastProgress: string | null;
      meta: DetachedMetadata;
    };

function hasObservationalRunningEvidence(
  stateDir: string,
  runDir: string,
  pid: number,
  startedAt: string,
  env: NodeJS.ProcessEnv,
): boolean {
  const lockInfo = inspectLock(stateDir, runDir, env);
  if (
    lockInfo.held
    && lockInfo.alive
    && lockInfo.pid === pid
    && (lockInfo.kind === "worker" || lockInfo.kind === "reader")
  ) {
    return true;
  }
  const startedMs = Date.parse(startedAt);
  if (Number.isFinite(startedMs)) {
    const ageMs = Date.now() - startedMs;
    if (ageMs >= -1000 && ageMs <= STARTUP_EPERM_GRACE_MS) {
      return true;
    }
  }
  return false;
}

function inspectDetachedProcessForRead(
  stateDir: string,
  runDir: string,
  meta: Pick<DetachedMetadata, "pid" | "run" | "started_at" | "script_path">,
  env: NodeJS.ProcessEnv,
  timeoutMs?: number,
): ReadProcessState {
  const pid = meta.pid;
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > MAX_PID) return "mismatch";
  if (pid === process.pid) return "mismatch";
  if (!isPidAlive(pid)) return "dead";

  const proc = readProcessInfo(pid, env, timeoutMs);
  if (proc.ok) {
    const cls = classifyDetachedProcess(proc, meta.run, meta.script_path);
    if (cls === "match") return "running";
    if (cls === "mismatch") return "mismatch";
    if (hasObservationalRunningEvidence(stateDir, runDir, pid, meta.started_at, env)) {
      return "running";
    }
    return "unverified";
  }
  if (proc.missing) {
    return "dead";
  }
  if (isPidAlive(pid)) {
    const lockInfo = inspectLock(stateDir, runDir, env);
    if (
      lockInfo.held
      && lockInfo.alive
      && lockInfo.pid === pid
      && (lockInfo.kind === "worker" || lockInfo.kind === "reader")
    ) {
      return "running";
    }
    if (proc.reason === "eperm" && hasObservationalRunningEvidence(stateDir, runDir, pid, meta.started_at, env)) {
      return "running";
    }
  }
  return "unverified";
}

function isRunFinalizationComplete(
  stateDir: string,
  runDir: string,
  meta: DetachedMetadata | null,
  env: NodeJS.ProcessEnv,
): boolean {
  if (hasLiveRunLock(stateDir, runDir, env)) {
    return false;
  }
  const lc = readLifecycle(runDir);
  if (lc !== null && lc.state === "active") {
    if (meta !== null && inspectDetachedProcessForRead(stateDir, runDir, meta, env) === "running") {
      return false;
    }
  }
  return true;
}

class DetachedRunInspector {
  private readonly run: string;
  private readonly runDir: string;
  private readonly resultPath: string;
  private readonly meta: DetachedMetadata | null;
  private readonly redact: (s: string) => string;

  constructor(run: string, runDir: string, snapshot: ConfigSnapshot, env: NodeJS.ProcessEnv) {
    this.run = run;
    this.runDir = runDir;
    const metaRes = readDetachedMetaDetailed(runDir, run);
    if (metaRes.status === 'read_error') throw new DetachRefusalError(`run '${run}' could not read detached.json: ${metaRes.error}`, 1);
    if (metaRes.status === 'invalid') throw new DetachRefusalError(`run '${run}' has invalid or mismatched detached.json: ${metaRes.error}`, 2);
    this.meta = metaRes.status === 'ok' ? metaRes.meta : null;
    this.redact = buildSubcommandRedactor(snapshot, env, this.meta);
    this.resultPath = join(runDir, "result.json");
  }

  private buildCompleted(
    resObj: { data: Record<string, unknown>; mtimeMs: number },
    freshMeta: DetachedMetadata | null,
  ): RunInspection {
    const { run, runDir, redact, resultPath } = this;
    const d = resObj.data;
    const role = typeof d.role === "string" ? d.role : (freshMeta?.role ?? "unknown");
    const outcome = typeof d.outcome === "string" ? d.outcome : "UNKNOWN";
    const verdict = (typeof d.verdict === "string" ? d.verdict : null) as Verdict;
    const exit = typeof d.exit === "number" && Number.isInteger(d.exit) ? d.exit : 1;
    const patch = typeof d.patch === "string" ? d.patch : null;
    const changedFiles = Array.isArray(d.changed_files)
      ? d.changed_files.filter((x): x is string => typeof x === "string")
      : null;
    const finishedAt = freshMeta?.finished_at ?? null;
    const endMs = finishedAt !== null && Number.isFinite(Date.parse(finishedAt))
      ? Date.parse(finishedAt)
      : resObj.mtimeMs;
    const { stderrLog, lines, lastProgress } = readStderrLines(runDir, freshMeta, redact);
    return {
      state: "completed",
      run,
      runDir,
      role,
      pid: freshMeta?.pid ?? null,
      startedAt: freshMeta?.started_at ?? null,
      finishedAt,
      elapsedSec: computeElapsedSec(freshMeta?.started_at ?? null, endMs),
      outcome,
      verdict,
      exit,
      patch,
      changedFiles,
      resultPath,
      stderrLog,
      stderrTail: lines,
      lastProgress,
      meta: freshMeta,
      result: d,
    };
  }

  private buildRunning(
    activeMeta: DetachedMetadata | null,
    activePid: number,
    fallbackRole = "unknown",
    fallbackStartedAt: string | null = null,
  ): RunInspection {
    const { run, runDir, redact, resultPath } = this;
    const { stderrLog, lines, lastProgress } = readStderrLines(runDir, activeMeta, redact);
    const startedAt = activeMeta?.started_at ?? fallbackStartedAt;
    return {
      state: "running",
      run,
      runDir,
      role: activeMeta?.role ?? fallbackRole,
      pid: activePid,
      startedAt,
      elapsedSec: computeElapsedSec(startedAt, Date.now()),
      resultPath,
      stderrLog,
      stderrTail: lines,
      lastProgress,
      meta: activeMeta,
    };
  }

  private buildCrashed(activeMeta: DetachedMetadata, pid: number | null): RunInspection {
    const { run, runDir, redact, resultPath } = this;
    const { stderrLog, lines, lastProgress } = readStderrLines(runDir, activeMeta, redact);
    return {
      state: "crashed",
      run,
      runDir,
      role: activeMeta.role,
      pid,
      startedAt: activeMeta.started_at,
      elapsedSec: computeElapsedSec(activeMeta.started_at, Date.now()),
      resultPath,
      stderrLog,
      stderrTail: lines,
      lastProgress,
      meta: activeMeta,
    };
  }

  inspect(stateDir: string, env: NodeJS.ProcessEnv, timeoutMs?: number): { inspection: RunInspection; redact: (s: string) => string } {
    const { run, runDir, meta, redact, resultPath } = this;
    const readAvailableResult = createRunResultReader(stateDir, runDir, run, env, resultPath);

    const inspectLateResult = (activeMeta: DetachedMetadata, allowUnfinalizedDead: boolean): RunInspection | null => {
      const lateRes = readAvailableResult(allowUnfinalizedDead);
      if (lateRes.status === "ok") {
        const freshMeta = readDetachedMeta(runDir) ?? activeMeta;
        if (isRunFinalizationComplete(stateDir, runDir, freshMeta, env)) {
          return this.buildCompleted(lateRes.result, freshMeta);
        }
        return this.buildRunning(freshMeta, freshMeta.pid);
      }
      if (lateRes.status === "publish_error") {
        throw new DetachRefusalError(`run '${run}' could not finalize result: ${lateRes.error}`, 1);
      }
      return null;
    };

    const firstResult = readAvailableResult(false);
    if (firstResult.status === "ok") {
      const freshMeta = readDetachedMeta(runDir) ?? meta;
      if (isRunFinalizationComplete(stateDir, runDir, freshMeta, env)) {
        return { inspection: this.buildCompleted(firstResult.result, freshMeta), redact };
      }
      const lockInfo = inspectLock(stateDir, runDir, env);
      const activePid = freshMeta?.pid ?? lockInfo.pid ?? 0;
      const role = freshMeta?.role ?? (typeof firstResult.result.data.role === "string" ? firstResult.result.data.role : "unknown");
      return { inspection: this.buildRunning(freshMeta, activePid, role), redact };
    }
    if (firstResult.status === "publish_error") {
      throw new DetachRefusalError(`run '${run}' could not finalize result: ${firstResult.error}`, 1);
    }

    if (meta !== null) {
      let activeMeta: DetachedMetadata = meta;

      if (activeMeta.state === "starting" && activeMeta.pid === 0) {
        const checkStartingLockRunning = (): RunInspection | null => {
          const lockInfo = inspectLock(stateDir, runDir, env);
          if (
            lockInfo.held
            && lockInfo.alive
            && lockInfo.pid !== null
            && lockInfo.pid > 1
            && (lockInfo.kind === "worker" || lockInfo.kind === "reader")
          ) {
            const lockProcState = inspectDetachedProcessForRead(
              stateDir,
              runDir,
              { ...activeMeta, pid: lockInfo.pid, run },
              env,
              timeoutMs,
            );
            if (lockProcState === "running") {
              return this.buildRunning(activeMeta, lockInfo.pid);
            }
          }
          return null;
        };

        const lockRunning = checkStartingLockRunning();
        if (lockRunning !== null) {
          return { inspection: lockRunning, redact };
        }

        const late = inspectLateResult(activeMeta, false);
        if (late !== null) return { inspection: late, redact };

        const lc = readLifecycle(runDir);
        if (lc !== null && lc.state === "active" && lc.pid > 1 && isProcessAliveNonZombie(lc.pid, env)) {
          return { inspection: this.buildRunning(activeMeta, 0), redact };
        }

        const latestMeta = readDetachedMeta(runDir);
        if (latestMeta !== null && (latestMeta.state !== "starting" || latestMeta.pid > 1)) {
          activeMeta = latestMeta;
        } else {
          const lateLockRunning = checkStartingLockRunning();
          if (lateLockRunning !== null) {
            return { inspection: lateLockRunning, redact };
          }

          const promoted = inspectLateResult(activeMeta, true);
          if (promoted !== null) return { inspection: promoted, redact };

          finalizeDeadActiveLifecycle(runDir);
          return { inspection: this.buildCrashed(activeMeta, null), redact };
        }
      }

      if (activeMeta !== meta) {
        const transitioned = inspectLateResult(activeMeta, false);
        if (transitioned !== null) return { inspection: transitioned, redact };
      }

      const procState = inspectDetachedProcessForRead(stateDir, runDir, { ...activeMeta, run }, env, timeoutMs);
      if (procState !== "running") {
        if (procState === "unverified") {
          const liveLock = inspectLock(stateDir, runDir, env);
          if (
            liveLock.held
            && liveLock.alive
            && (liveLock.kind === "worker" || liveLock.kind === "reader")
          ) {
            return { inspection: this.buildRunning(activeMeta, liveLock.pid ?? activeMeta.pid), redact };
          }
          if (IS_WIN32 && timeoutMs !== undefined && isPidAlive(activeMeta.pid)) {
            return { inspection: this.buildRunning(activeMeta, activeMeta.pid), redact };
          }
        }
        const deadOrMismatch = procState === "dead" || procState === "mismatch";
        const late = inspectLateResult(activeMeta, deadOrMismatch);
        if (late !== null) return { inspection: late, redact };
        if (deadOrMismatch) {
          const postLock = inspectLock(stateDir, runDir, env);
          if (postLock.held && postLock.alive && postLock.kind === 'apply') {
            return { inspection: this.buildRunning(activeMeta, postLock.pid ?? activeMeta.pid), redact };
          }
          const postLockInspection = inspectLateResult(activeMeta, true);
          if (postLockInspection !== null) return { inspection: postLockInspection, redact };
          finalizeDeadActiveLifecycle(runDir);
        }
        return { inspection: this.buildCrashed(activeMeta, activeMeta.pid), redact };
      }

      return { inspection: this.buildRunning(activeMeta, activeMeta.pid), redact };
    }

    const lc = readLifecycle(runDir);
    const lockInfo = inspectLock(stateDir, runDir, env);
    if (lc?.state === "active" && lockInfo.held && lockInfo.alive && lockInfo.pid !== null && lockInfo.pid > 1) {
      return {
        inspection: this.buildRunning(null, lockInfo.pid, lockInfo.kind === "worker" ? "worker" : "reader", lc.updated_at),
        redact,
      };
    }
    if (
      !hasLiveRunLock(stateDir, runDir, env)
      && lc !== null
      && (lc.state === "finalized" || (lc.state === "active" && !isProcessAliveNonZombie(lc.pid, env)))
    ) {
      const recovered = readOrPromoteFinalizedResultDetailed(runDir, run, true);
      if (recovered.status === "ok") {
        return { inspection: this.buildCompleted(recovered.result, readDetachedMeta(runDir)), redact };
      }
      if (recovered.status === "publish_error") {
        throw new DetachRefusalError(`run '${run}' could not finalize result: ${recovered.error}`, 1);
      }
    }

    throw new DetachRefusalError(`run '${run}' has neither result.json nor detached.json`, 2);
  }
}

export function inspectDetachedRun(
  stateDir: string,
  runDir: string,
  run: string,
  snapshot: ConfigSnapshot,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs?: number,
): { inspection: RunInspection; redact: (s: string) => string } {
  return new DetachedRunInspector(run, runDir, snapshot, env).inspect(stateDir, env, timeoutMs);
}
