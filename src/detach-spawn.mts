import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { closeSync, constants, fchmodSync } from "node:fs";
import { join } from "node:path";
import { isProcessAliveNonZombie, readLifecycle, writeLifecycle } from "./apply.mts";
import { SAFE_ENV_NAME_RE, writeDetachedMetaAtomic } from "./detach-meta.mts";
import type { DetachedMetadata } from "./detach-meta.mts";
import { DetachRefusalError } from "./detach-runs.mts";
import { signalDetachedProcess } from "./detach-runtime.mts";
import { IS_WIN32, openNoFollowSync } from "./io.mts";
import { removeRun } from "./isolated-copy.mts";

export type SpawnDetachedParams = {
  entryScript: string;
  safeArgs: string[];
  prompt: string;
  run: string;
  runDir: string;
  role: string;
  dir: string;
  failOnVerdict: boolean;
  jsonMode: boolean;
  apiKeyEnv?: string;
  blockProjectSecrets?: boolean;
  cwd: string;
  env: NodeJS.ProcessEnv;
};

function waitForSpawn(c: ChildProcess): Promise<void> {
  return new Promise<void>((resolveSpawn, rejectSpawn) => {
    const onSpawn = (): void => {
      c.off("error", onError);
      resolveSpawn();
    };
    const onError = (err: Error): void => {
      c.off("spawn", onSpawn);
      rejectSpawn(err);
    };
    c.once("spawn", onSpawn);
    c.once("error", onError);
  });
}

function deliverPrompt(c: ChildProcess, prompt: string, hasExited: () => boolean): Promise<void> {
  return new Promise<void>((resolveStdin, rejectStdin) => {
    const stdinStream = c.stdin;
    if (!stdinStream) {
      rejectStdin(new Error("detached worker stdin stream unavailable"));
      return;
    }
    let settled = false;
    const cleanup = (): void => {
      stdinStream.off("error", onError);
      c.off("error", onError);
      c.off("exit", onEarlyExit);
    };
    const onFinish = (err?: Error | null): void => {
      const streamErr = err ?? stdinStream.errored ?? null;
      if (streamErr !== null) {
        onError(streamErr instanceof Error ? streamErr : new Error(String(streamErr)));
        return;
      }
      if (!stdinStream.writableFinished) {
        onError(new Error("detached worker stdin closed before prompt delivery finished"));
        return;
      }
      if (settled) return;
      settled = true;
      cleanup();
      resolveStdin();
    };
    const onError = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectStdin(err);
    };
    const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectStdin(new Error(`detached worker exited before prompt delivery (code=${String(code)}, signal=${String(signal)})`));
    };
    stdinStream.once("error", onError);
    c.once("error", onError);
    c.once("exit", onEarlyExit);
    if (hasExited() || c.exitCode !== null || c.signalCode !== null) {
      onEarlyExit(c.exitCode, c.signalCode);
      return;
    }
    stdinStream.end(prompt, "utf8", onFinish as () => void);
  });
}

export async function spawnDetachedRun(params: SpawnDetachedParams): Promise<DetachedMetadata> {
  const {
    entryScript,
    safeArgs,
    prompt,
    run,
    runDir,
    role,
    dir,
    failOnVerdict,
    jsonMode,
    apiKeyEnv,
    blockProjectSecrets,
    cwd,
    env,
  } = params;

  const stdoutLog = join(runDir, "detached.stdout.log");
  const stderrLog = join(runDir, "detached.stderr.log");
  const resultPath = join(runDir, "result.json");

  let stdoutFd: number | null = null;
  let stderrFd: number | null = null;
  let child: ChildProcess | null = null;
  let spawnedPid: number | null = null;
  let childExited = false;
  let stdinDelivered = false;

  const waitBrieflyForExit = async (c: ChildProcess, pid: number, maxWaitMs: number): Promise<void> => {
    if (childExited || c.exitCode !== null || c.signalCode !== null) return;
    await new Promise<void>((resolveWait) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(poll);
        c.off("exit", finish);
        resolveWait();
      };
      c.once("exit", finish);
      const poll = setInterval(() => {
        if (childExited || c.exitCode !== null || c.signalCode !== null || !isProcessAliveNonZombie(pid, env)) {
          finish();
        }
      }, 25);
      poll.unref();
      const timer = setTimeout(finish, maxWaitMs);
      timer.unref();
    });
  };

  try {
    stdoutFd = openNoFollowSync(
      stdoutLog,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );
    if (!IS_WIN32) fchmodSync(stdoutFd, 0o600);
    stderrFd = openNoFollowSync(
      stderrLog,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );
    if (!IS_WIN32) fchmodSync(stderrFd, 0o600);

    if (readLifecycle(runDir) === null) {
      writeLifecycle(runDir, "active");
    }

    child = spawn(process.execPath, [entryScript, ...safeArgs], {
      detached: true,
      windowsHide: true,
      stdio: ["pipe", stdoutFd, stderrFd],
      cwd,
      env,
    });
    child.stdin?.on("error", () => {});
    child.once("exit", () => {
      childExited = true;
    });

    closeSync(stdoutFd);
    stdoutFd = null;
    closeSync(stderrFd);
    stderrFd = null;

    await waitForSpawn(child);

    const pid = child.pid;
    if (pid === undefined || !Number.isInteger(pid) || pid <= 1) {
      throw new DetachRefusalError("failed to obtain valid PID for detached worker", 1);
    }
    spawnedPid = pid;

    const meta: DetachedMetadata = {
      schema_version: 1,
      run,
      role,
      pid,
      started_at: new Date().toISOString(),
      state: "running",
      dir,
      fail_on_verdict: failOnVerdict,
      json_mode: jsonMode,
      result_path: resultPath,
      stdout_log: stdoutLog,
      stderr_log: stderrLog,
      ...(entryScript !== "" ? { script_path: entryScript } : {}),
      ...(apiKeyEnv !== undefined && SAFE_ENV_NAME_RE.test(apiKeyEnv) ? { api_key_env: apiKeyEnv } : {}),
      ...(typeof blockProjectSecrets === "boolean" ? { block_project_secrets: blockProjectSecrets } : {}),
    };

    writeDetachedMetaAtomic(runDir, meta);

    await deliverPrompt(child, prompt, () => childExited);
    stdinDelivered = true;

    child.unref();
    return meta;
  } catch (error) {
    if (stdoutFd !== null) try { closeSync(stdoutFd); } catch {}
    if (stderrFd !== null) try { closeSync(stderrFd); } catch {}
    if (child !== null) {
      try { child.stdin?.destroy(); } catch {}
      if (spawnedPid !== null && !stdinDelivered && !childExited && child.exitCode === null && child.signalCode === null) {
        try { signalDetachedProcess(spawnedPid, "SIGTERM"); } catch {}
        try { child.kill("SIGTERM"); } catch {}
        await waitBrieflyForExit(child, spawnedPid, 500);
        if (!childExited && child.exitCode === null && child.signalCode === null && isProcessAliveNonZombie(spawnedPid, env)) {
          try { signalDetachedProcess(spawnedPid, "SIGKILL"); } catch {}
          try { child.kill("SIGKILL"); } catch {}
          await waitBrieflyForExit(child, spawnedPid, 500);
        }
      }
      try { child.unref(); } catch {}
    }
    if (
      spawnedPid === null
      || childExited
      || (child !== null && (child.exitCode !== null || child.signalCode !== null))
      || !isProcessAliveNonZombie(spawnedPid, env)
    ) {
      try { removeRun(runDir); } catch {}
    }
    if (error instanceof DetachRefusalError) throw error;
    throw new DetachRefusalError(
      `failed to start detached run: ${error instanceof Error ? error.message : String(error)}`,
      1,
    );
  }
}
