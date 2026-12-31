import { join } from "node:path";
import { inspectLock, readJsonResultFile } from "../apply/apply.mts";
import type { PromoteStagedResult } from "../apply/apply.mts";
import { parseDetachedRoleFromRunId, readDetachedMeta } from "./detach-meta.mts";
import { RESULT_MAX_BYTES, isValidDetachedResultV2 } from "./detach-result-format.mts";
import {
  finalizeLifecycleUnderLock,
  readOrPromoteFinalizedResultDetailed,
} from "./detach-result-lifecycle.mts";
import { IS_WIN32 } from "../platform/io.mts";
import { killProcessTreeWin32 } from "../platform/process-sweep.mts";

export const MAX_PID = 2_147_483_647;

export function signalDetachedProcess(pid: number, sig: NodeJS.Signals): void {
  if (IS_WIN32) {
    if (sig === "SIGTERM" || sig === "SIGKILL") {
      killProcessTreeWin32(pid);
      return;
    }
    try {
      process.kill(pid, sig);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    return;
  }
  try {
    process.kill(-pid, sig);
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EPERM") {
      throw error;
    }
  }
  try {
    process.kill(pid, sig);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH") {
      throw error;
    }
  }
}

export function hasLiveRunLock(
  stateDir: string,
  runDir: string,
  env: NodeJS.ProcessEnv,
): boolean {
  const lockInfo = inspectLock(stateDir, runDir, env);
  return lockInfo.held && lockInfo.alive && (lockInfo.kind === "worker" || lockInfo.kind === "reader");
}

export function createRunResultReader(
  stateDir: string,
  runDir: string,
  run: string,
  env: NodeJS.ProcessEnv,
  resultPath?: string,
) {
  return (allowUnfinalizedDead: boolean): PromoteStagedResult => {
    if (hasLiveRunLock(stateDir, runDir, env)) {
      const direct = readJsonResultFile(resultPath ?? join(runDir, "result.json"), RESULT_MAX_BYTES, run, true);
      if (direct.readError !== undefined) return { status: "publish_error", error: direct.readError };
      if (direct.exists && direct.result === null) return { status: "publish_error", error: "result.json is invalid or mismatched" };
      if (direct.result === null) return { status: "absent" };
      const expectedRole = readDetachedMeta(runDir)?.role ?? parseDetachedRoleFromRunId(run);
      if (!isValidDetachedResultV2(direct.result.data, run, expectedRole)) return { status: "publish_error", error: "result.json failed schema validation" };
      return { status: "ok", result: direct.result };
    }
    return readOrPromoteFinalizedResultDetailed(runDir, run, allowUnfinalizedDead);
  };
}

export function finalizeDeadActiveLifecycle(runDir: string): void {
  try {
    finalizeLifecycleUnderLock(runDir, false, "crashed");
  } catch {}
}
