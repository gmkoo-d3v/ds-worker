import { MAX_PID, isPidAliveStrict as isPidAlive } from "../platform/process-probe.mts";
import { readProcessInfo as readPlatformInfo, type ReadProcessInfoResult } from "../platform/process-info.mts";
import { classifyDetachedRunPsArgs, matchesDetachedRunArgs } from "./detach-process-parse.mts";

export { isPidAlive, type ReadProcessInfoResult };

export type ProcessIdentity = "match" | "mismatch" | "dead" | "unverified";
export type ReadProcessState = "running" | "dead" | "mismatch" | "unverified";

export function classifyDetachedProcess(
  proc: Extract<ReadProcessInfoResult, { ok: true }>,
  run: string,
  expectedScriptPath?: string,
): "match" | "mismatch" | "unverified" {
  return proc.kind === "tokens"
    ? (matchesDetachedRunArgs(proc.tokens, run, expectedScriptPath) ? "match" : "mismatch")
    : classifyDetachedRunPsArgs(proc.args, run, proc.comm, expectedScriptPath);
}

interface ProcessInfoReader {
  readProcessInfo: typeof readPlatformInfo;
}

class ProcessIdentityReader implements ProcessInfoReader {
  readonly readProcessInfo: typeof readPlatformInfo;

  constructor(reader: ProcessInfoReader) {
    this.readProcessInfo = reader.readProcessInfo;
  }

  verify(meta: { pid: number; run: string; script_path?: string | null }, env: NodeJS.ProcessEnv): ProcessIdentity {
    const pid = meta.pid;
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid > MAX_PID) return "mismatch";
    if (pid === process.pid) return "mismatch";
    if (!isPidAlive(pid)) return "dead";

    const proc = this.readProcessInfo(pid, env);
    if (proc.ok) {
      return classifyDetachedProcess(proc, meta.run, meta.script_path ?? undefined);
    }
    if (proc.missing) {
      return "dead";
    }
    return "unverified";
  }
}

const identity = new ProcessIdentityReader({ readProcessInfo: readPlatformInfo });

export function readProcessInfo(pid: number, env: NodeJS.ProcessEnv = process.env, timeoutMs?: number): ReadProcessInfoResult {
  return identity.readProcessInfo(pid, env, timeoutMs);
}

export function verifyDetachedProcessIdentity(
  _stateDir: string,
  _runDir: string,
  meta: { pid: number; run: string; script_path?: string | null },
  env: NodeJS.ProcessEnv = process.env,
): ProcessIdentity {
  return identity.verify(meta, env);
}
