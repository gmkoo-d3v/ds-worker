import { spawn, type ChildProcess } from "node:child_process";
import { IS_WIN32 } from "../platform/io.mts";
import { mkdirSync } from "node:fs";
import {
  buildV3SandboxCommand,
  ensureMktempShim,
  isOsSandboxSupportedPlatform,
  sandboxBackendForPlatform,
} from "../sandbox/sandbox.mts";
import { type FileToolName, MAX_HANDS_REQ_BYTES, MAX_TOOL_OUTPUT_BYTES, truncateUtf8 } from "../tools/tools.mts";
import {
  type HandsContext,
  resolveBuiltModule,
  trustedRunnerFiles,
  getCachedToolchains,
  buildNonSandboxEnv,
  pickShortWin32SpawnCwd,
} from "./hands-env.mts";
import { HandsCommandRunner } from "./hands-command.mts";
import type { BoundedReader, WaitResult } from "./hands-process.mts";

const MAX_IPC_RES_BYTES = 1024 * 1024;

const SEARCH_TOOL_HARD_TIMEOUT_MS = 15_000;

export type HandsToolResult = {
  ok: boolean;
  output: string;
  sweepOk: boolean;
  survivors: number[];
  timedOut?: boolean;
  interrupted?: boolean;
  sandboxRefused?: boolean;
};

function fileToolCommand(ctx: HandsContext, toolName: FileToolName, useOsSandbox: boolean, isBwrap: boolean) {
  const runnerPath = resolveBuiltModule("hands-runner");
  const baseCmd = [process.execPath, runnerPath, toolName];
  let cmd = baseCmd;
  let env: Record<string, string>;

  if (useOsSandbox) {
    const kind = ctx.role === "worker" ? "worker" : "reader";
    const mktempShim = kind === "worker" && process.platform === "darwin" ? ensureMktempShim(ctx.runDir) : undefined;
    const tc = getCachedToolchains(ctx.stateDir, ctx.activeConfigPath);
    const built = buildV3SandboxCommand(baseCmd, {
      kind,
      stateDir: ctx.stateDir,
      runDir: ctx.runDir,
      workDir: ctx.rootDir,
      tmpDir: ctx.tmpDir,
      fakeHome: ctx.fakeHome,
      cwd: ctx.cwd,
      mktempShim,
      trustedCodeFiles: trustedRunnerFiles("hands-runner"),
      extraRoots: tc.extraRoots,
      resolvedBins: tc.resolvedBins,
      activeConfigPath: ctx.activeConfigPath,
      verifyNetwork: "none",
      ...(isBwrap ? { jsonStatusFd: 4 } : {}),
    });
    cmd = built.command;
    env = built.env;
  } else {
    env = buildNonSandboxEnv(ctx);
  }
  return { cmd, env };
}

export async function runFileToolInHands(
  ctx: HandsContext,
  toolName: FileToolName,
  args: Record<string, unknown>,
): Promise<HandsToolResult> {
  if (ctx.cancel.aborted) {
    return { ok: false, output: "error: interrupted", sweepOk: true, survivors: [], interrupted: true };
  }
  if (ctx.deadlineMs !== undefined && performance.now() >= ctx.deadlineMs) {
    return { ok: false, output: "error: max-runtime exceeded", sweepOk: true, survivors: [], timedOut: true };
  }
  mkdirSync(ctx.fakeHome, { recursive: true, mode: 0o700 });
  if (ctx.role === "worker") mkdirSync(ctx.tmpDir, { recursive: true, mode: 0o700 });

  const useOsSandbox = ctx.sandbox === "on" && isOsSandboxSupportedPlatform(process.platform);
  const isBwrap = useOsSandbox && sandboxBackendForPlatform(process.platform) === "bwrap";
  const { cmd, env } = fileToolCommand(ctx, toolName, useOsSandbox, isBwrap);

  const reqJson = JSON.stringify({
    role: ctx.role,
    rootDir: ctx.rootDir,
    cwd: ctx.cwd,
    rejectHardlinks: ctx.role !== "worker",
    blockProjectSecrets: ctx.blockProjectSecrets === true,
    args,
  });
  const reqBytes = Buffer.byteLength(reqJson, "utf8");
  if (reqBytes > MAX_HANDS_REQ_BYTES) {
    return {
      ok: false,
      output: `error: tool arguments exceed ${Math.floor(MAX_HANDS_REQ_BYTES / (1024 * 1024))} MiB IPC limit (${reqBytes} bytes); reduce content size`,
      sweepOk: true,
      survivors: [],
    };
  }

  const spawnCwd = pickShortWin32SpawnCwd(ctx.cwd);

  const spawnEpochMs = Date.now();
  let child: ChildProcess;
  try {
    child = spawn(cmd[0] ?? "", cmd.slice(1), {
      cwd: spawnCwd,
      detached: true,
      windowsHide: true,
      stdio: isBwrap ? ["pipe", "ignore", "pipe", "pipe", "pipe"] : ["pipe", "ignore", "pipe", "pipe"],
      env: { ...env, PWD: ctx.cwd },
    });
  } catch (error) {
    return {
      ok: false,
      output: truncateUtf8(
        ctx.redact(`error: failed to spawn hands runner: ${error instanceof Error ? error.message : String(error)}`),
        MAX_TOOL_OUTPUT_BYTES,
      ),
      sweepOk: true,
      survivors: [],
    };
  }

  let spawnErr: NodeJS.ErrnoException | null = null;
  child.once("error", (err) => {
    spawnErr = err as NodeJS.ErrnoException;
  });

  const runner = new HandsCommandRunner(child, ctx, { kind: IS_WIN32 ? "leaf" : "file", spawnEpochMs });
  const { fd3Read, fd4Read, errRead: stderrRead } = runner.readIpc(isBwrap, MAX_IPC_RES_BYTES);

  if (child.stdin) {
    child.stdin.on("error", () => {});
    child.stdin.end(reqJson);
  }

  const toolTimeoutMs = toolName === "grep" || toolName === "glob" ? SEARCH_TOOL_HARD_TIMEOUT_MS : undefined;
  const toolDeadline = toolTimeoutMs !== undefined ? performance.now() + toolTimeoutMs : undefined;
  const effectiveDeadline = ctx.deadlineMs === undefined
    ? toolDeadline
    : (toolDeadline === undefined ? ctx.deadlineMs : Math.min(ctx.deadlineMs, toolDeadline));

  const waited = await runner.wait(effectiveDeadline);

  const errBuf = stderrRead ? await stderrRead.done : Buffer.alloc(0);
  const statusBuf = fd4Read ? await fd4Read.done : Buffer.alloc(0);
  if (spawnErr !== null) {
    const errObj = spawnErr as NodeJS.ErrnoException;
    return {
      ok: false,
      output: truncateUtf8(ctx.redact(`error: hands spawn failed (${errObj.code ?? errObj.message})`), MAX_TOOL_OUTPUT_BYTES),
      sweepOk: waited.sweepOk,
      survivors: waited.survivors,
    };
  }
  const refusal = useOsSandbox
    ? HandsCommandRunner.refusal(waited.exitCode, errBuf.toString("utf8"), isBwrap, statusBuf.toString("utf8"))
    : null;
  if (refusal !== null) {
    return {
      ok: false,
      output: truncateUtf8(ctx.redact(refusal), MAX_TOOL_OUTPUT_BYTES),
      sweepOk: waited.sweepOk,
      survivors: waited.survivors,
      sandboxRefused: true,
    };
  }
  if (waited.interrupted) {
    return { ok: false, output: "error: interrupted", sweepOk: waited.sweepOk, survivors: waited.survivors, interrupted: true };
  }
  if (waited.timedOut) {
    const hitRunDeadline = ctx.deadlineMs !== undefined
      && (toolDeadline === undefined || ctx.deadlineMs <= toolDeadline || performance.now() >= ctx.deadlineMs);
    if (hitRunDeadline) {
      return { ok: false, output: "error: max-runtime exceeded", sweepOk: waited.sweepOk, survivors: waited.survivors, timedOut: true };
    }
    return {
      ok: false,
      output: `error: ${toolName} timed out after ${Math.round((toolTimeoutMs ?? SEARCH_TOOL_HARD_TIMEOUT_MS) / 1000)}s`,
      sweepOk: waited.sweepOk,
      survivors: waited.survivors,
    };
  }
  if (!fd3Read) {
    return { ok: false, output: "error: hands IPC fd 3 missing", sweepOk: waited.sweepOk, survivors: waited.survivors };
  }
  const resBuf = await fd3Read.done;
  return decodeFileToolReply(ctx, waited, fd3Read, resBuf, errBuf);
}

function decodeFileToolReply(
  ctx: HandsContext,
  waited: WaitResult,
  fd3Read: BoundedReader,
  resBuf: Buffer,
  errBuf: Buffer,
): HandsToolResult {
  if (fd3Read.exceeded()) {
    return { ok: false, output: "error: hands IPC response exceeded 1 MiB", sweepOk: waited.sweepOk, survivors: waited.survivors };
  }
  if (resBuf.length === 0) {
    const stderrText = ctx.redact(errBuf.toString("utf8").trim().slice(0, 500));
    return {
      ok: false,
      output: truncateUtf8(
        `error: hands exited with empty response (exit ${waited.exitCode ?? "?"})${stderrText ? `: ${stderrText}` : ""}`,
        MAX_TOOL_OUTPUT_BYTES,
      ),
      sweepOk: waited.sweepOk,
      survivors: waited.survivors,
    };
  }
  try {
    const parsed = JSON.parse(resBuf.toString("utf8")) as { ok?: unknown; output?: unknown };
    if (typeof parsed.ok !== "boolean" || typeof parsed.output !== "string") {
      return { ok: false, output: "error: malformed hands IPC response schema", sweepOk: waited.sweepOk, survivors: waited.survivors };
    }
    return {
      ok: parsed.ok,
      output: truncateUtf8(ctx.redact(parsed.output), MAX_TOOL_OUTPUT_BYTES),
      sweepOk: waited.sweepOk,
      survivors: waited.survivors,
    };
  } catch {
    return { ok: false, output: "error: invalid JSON in hands IPC response", sweepOk: waited.sweepOk, survivors: waited.survivors };
  }
}
