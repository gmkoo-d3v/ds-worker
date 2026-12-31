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
import { createConnection, createServer } from "node:net";
import { lstatSync, readFileSync } from "node:fs";

export const MAX_PID = 2_147_483_647;

function controlPipe(nonce: string): string {
  return "\\\\.\\pipe\\ds-worker-" + nonce;
}

function serveCancellation(): void {
  const nonce = process.env.DS_INTERNAL_CANCEL_NONCE;
  delete process.env.DS_INTERNAL_CANCEL_NONCE;
  const run = process.argv[4];
  if (!nonce || !/^[a-f0-9]{64}$/.test(nonce) || process.argv[3] !== "--internal-detached-run" || !run) return;
  const server = createServer(socket => {
    socket.on("error", () => socket.destroy());
    socket.setTimeout(1000, () => socket.destroy());
    socket.once("data", bytes => {
      if (bytes.toString() !== run + ":" + process.pid || !process.listenerCount("SIGTERM")) {
        socket.destroy();
        return;
      }
      process.emit("SIGTERM", "SIGTERM");
      socket.end("aborted");
    });
  });
  server.on("error", () => {});
  server.listen(controlPipe(nonce));
  server.unref();
}

if (IS_WIN32) serveCancellation();

export async function requestDetachedCancel(runDir: string, run: string, pid: number, until: number): Promise<boolean | null> {
  const file = join(runDir, ".cancel-" + pid);
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== 64) return null;
    const nonce = readFileSync(file, "utf8");
    if (!/^[a-f0-9]{64}$/.test(nonce)) return null;
    return await new Promise<boolean>(resolve => {
      const socket = createConnection(controlPipe(nonce), () => socket.write(run + ":" + pid));
      const timer = setTimeout(() => socket.destroy(), Math.min(1500, until - performance.now()));
      socket.once("error", () => resolve(false));
      socket.once("close", () => { clearTimeout(timer); resolve(false); });
      socket.once("data", bytes => {
        resolve(bytes.toString() === "aborted");
        socket.destroy();
      });
    });
  } catch { return null; }
}

export function signalDetachedProcess(pid: number, sig: NodeJS.Signals): void {
  if (IS_WIN32) throw new Error("Windows cancellation requires a run endpoint");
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
