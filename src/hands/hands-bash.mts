import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { IS_WIN32, openNoFollowSync, resolveGitBashPath } from "../platform/io.mts";
import {
  buildV3SandboxCommand,
  ensureMktempShim,
  isOsSandboxSupportedPlatform,
  sandboxBackendForPlatform,
} from "../sandbox/sandbox.mts";
import { MAX_TOOL_OUTPUT_BYTES, truncateUtf8 } from "../tools/tools.mts";
import { type HandsContext, getCachedToolchains, buildNonSandboxEnv } from "./hands-env.mts";
import { HandsCommandRunner } from "./hands-command.mts";
import type { WaitResult } from "./hands-process.mts";
import { writeAllSync } from "../platform/fs-retry.mts";
import { ensureWin32JobRunnerExe } from "./hands-win32-job.mts";

const MAX_BASH_LOG_READ_BYTES = 2 * 1024 * 1024;

export type BashToolResult = {
  ok: boolean;
  exitCode: number;
  output: string;
  sweepOk: boolean;
  survivors: number[];
  timedOut: boolean;
  interrupted: boolean;
  sandboxRefused?: boolean;
  stdoutPath?: string;
  stderrPath?: string;
};

export function formatBashToolOutput(
  combined: string,
  exitCode: number,
  timedOut: boolean,
  interrupted: boolean,
): string {
  const statusParts: string[] = [];
  if (interrupted) statusParts.push("command interrupted");
  if (timedOut) statusParts.push("command timed out");
  statusParts.push(`exit_code: ${exitCode}`);
  statusParts.push(`timed_out: ${timedOut}`);
  statusParts.push(`interrupted: ${interrupted}`);
  const statusLine = `[${statusParts.join("; ")}]`;

  if (combined === "") {
    return `(no output)\n${statusLine}`;
  }
  const footerBytes = Buffer.byteLength(`\n${statusLine}`, "utf8");
  const bodyBudget = Math.max(0, MAX_TOOL_OUTPUT_BYTES - footerBytes);
  const safeBody = truncateUtf8(combined, bodyBudget, "\n...[output truncated at 32 KiB]");
  const joiner = safeBody.endsWith("\n") ? "" : "\n";
  return `${safeBody}${joiner}${statusLine}`;
}

type BashOptions = {
  timeoutSec?: number;
  isVerify?: boolean;
  stdoutLogPath?: string;
  stderrLogPath?: string;
  combinedLogPath?: string;
};

type WinJobStatus = { exitCode?: number; sweepOk?: boolean; survivors?: number[]; spawnError?: number };

type BashStart = {
  child: ChildProcess;
  winJobStatusPath: string | null;
  spawnEpochMs: number;
};

function writeScript(fd: number, command: string): void {
  try {
    const buf = Buffer.from(command, "utf8");
    writeAllSync(fd, buf);
  } finally {
    closeSync(fd);
  }
}

function startWin32Bash(ctx: HandsContext, command: string, scriptPath: string, id: string): BashStart | BashToolResult {
  let winJobStatusPath: string | null = null;
  let spawnEpochMs = Date.now();
  if (ctx.cwd.length >= 258) {
    return {
      ok: false,
      exitCode: 125,
      output: formatBashToolOutput("error: working directory path exceeds Windows CreateProcessW limit (258 chars)", 125, false, false),
      sweepOk: true,
      survivors: [],
      timedOut: false,
      interrupted: false,
    };
  }
  const bashExe = resolveGitBashPath();
  if (bashExe === null) {
    return {
      ok: false,
      exitCode: 127,
      output: formatBashToolOutput("error: Git Bash not found; install Git for Windows or set DS_GIT_BASH", 127, false, false),
      sweepOk: true,
      survivors: [],
      timedOut: false,
      interrupted: false,
    };
  }
  try {
    const sFd = openNoFollowSync(scriptPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    writeScript(sFd, command);
    const runner = ensureWin32JobRunnerExe();
    winJobStatusPath = join(runner.dir, `${id}.job.json`);
    const jobExe = runner.exePath;
    spawnEpochMs = Date.now();
    const env = buildNonSandboxEnv(ctx);
    const bashDir = dirname(bashExe);
    const winPath = env.PATH ? `${bashDir};${env.PATH}` : bashDir;
    const child = spawn(
      jobExe,
      [winJobStatusPath, bashExe, "--noprofile", "--norc", scriptPath],
      {
        cwd: ctx.cwd,
        detached: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...env, PATH: winPath, MSYS_NO_PATHCONV: "1", PWD: ctx.cwd },
      },
    );
    return { child, winJobStatusPath, spawnEpochMs };
  } catch (error) {
    try { unlinkSync(scriptPath); } catch {}
    if (winJobStatusPath !== null) try { unlinkSync(winJobStatusPath); } catch {}
    const msg = ctx.redact(`error: failed to spawn Git Bash: ${error instanceof Error ? error.message : String(error)}`);
    return {
      ok: false,
      exitCode: 127,
      output: formatBashToolOutput(msg, 127, false, false),
      sweepOk: true,
      survivors: [],
      timedOut: false,
      interrupted: false,
    };
  }
}

function startPosixBash(
  ctx: HandsContext,
  command: string,
  scriptPath: string,
  opts: BashOptions,
  useOsSandbox: boolean,
  isBwrap: boolean,
): BashStart {
  let readScriptFd = -1;
  const spawnEpochMs = Date.now();
  try {
    const sFd = openSync(scriptPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeScript(sFd, command);

    readScriptFd = openSync(scriptPath, constants.O_RDONLY | constants.O_NOFOLLOW);

    const baseCmd = ["/bin/bash", "/dev/fd/3"];
    let cmd = baseCmd;
    let env: Record<string, string>;

    if (useOsSandbox) {
      const mktempShim = process.platform === "darwin" ? ensureMktempShim(ctx.runDir) : undefined;
      const tc = getCachedToolchains(ctx.stateDir, ctx.activeConfigPath);
      const built = buildV3SandboxCommand(baseCmd, {
        kind: "worker",
        stateDir: ctx.stateDir,
        runDir: ctx.runDir,
        workDir: ctx.rootDir,
        tmpDir: ctx.tmpDir,
        fakeHome: ctx.fakeHome,
        cwd: ctx.cwd,
        mktempShim,
        stagedScript: scriptPath,
        extraRoots: tc.extraRoots,
        resolvedBins: tc.resolvedBins,
        activeConfigPath: ctx.activeConfigPath,
        verifyNetwork: opts.isVerify ? (ctx.verifyNetwork ?? "none") : "none",
        ...(isBwrap ? { jsonStatusFd: 4 } : {}),
      });
      cmd = built.command;
      env = built.env;
    } else {
      env = buildNonSandboxEnv(ctx);
    }

    const child = spawn(cmd[0] ?? "", cmd.slice(1), {
      cwd: ctx.cwd,
      detached: true,
      stdio: isBwrap ? ["ignore", "pipe", "pipe", readScriptFd, "pipe"] : ["ignore", "pipe", "pipe", readScriptFd],
      env: { ...env, PWD: ctx.cwd },
    });
    return { child, winJobStatusPath: null, spawnEpochMs };
  } catch (error) {
    try { unlinkSync(scriptPath); } catch {}
    throw error;
  } finally {
    if (readScriptFd >= 0) {
      try { closeSync(readScriptFd); } catch {}
    }
  }
}

function writeBashLogs(ctx: HandsContext, opts: BashOptions, rawOut: string, rawErr: string): string {
  const safeOut = ctx.redact(rawOut);
  const safeErr = ctx.redact(rawErr);

  if (opts.stdoutLogPath) {
    mkdirSync(dirname(opts.stdoutLogPath), { recursive: true, mode: 0o700 });
    writeFileSync(opts.stdoutLogPath, safeOut, { mode: 0o600 });
  }
  if (opts.stderrLogPath) {
    mkdirSync(dirname(opts.stderrLogPath), { recursive: true, mode: 0o700 });
    writeFileSync(opts.stderrLogPath, safeErr, { mode: 0o600 });
  }

  const combined = safeErr !== ""
    ? `${safeOut}${safeOut.endsWith("\n") || safeOut === "" ? "" : "\n"}[stderr]\n${safeErr}`
    : safeOut;
  if (opts.combinedLogPath) {
    mkdirSync(dirname(opts.combinedLogPath), { recursive: true, mode: 0o700 });
    writeFileSync(opts.combinedLogPath, combined.endsWith("\n") || combined === "" ? combined : `${combined}\n`, { mode: 0o600 });
  }
  return combined;
}

export async function runBashInHands(
  ctx: HandsContext,
  command: string,
  opts: BashOptions = {},
): Promise<BashToolResult> {
  if (ctx.cancel.aborted) {
    return {
      ok: false,
      exitCode: 130,
      output: formatBashToolOutput("error: interrupted", 130, false, true),
      sweepOk: true,
      survivors: [],
      timedOut: false,
      interrupted: true,
    };
  }
  if (ctx.deadlineMs !== undefined && performance.now() >= ctx.deadlineMs) {
    return {
      ok: false,
      exitCode: 124,
      output: formatBashToolOutput("error: max-runtime exceeded", 124, true, false),
      sweepOk: true,
      survivors: [],
      timedOut: true,
      interrupted: false,
    };
  }

  mkdirSync(ctx.fakeHome, { recursive: true, mode: 0o700 });
  mkdirSync(ctx.tmpDir, { recursive: true, mode: 0o700 });
  const scriptsDir = join(ctx.runDir, "scripts");
  mkdirSync(scriptsDir, { recursive: true, mode: 0o700 });
  const id = randomBytes(8).toString("hex");
  const scriptPath = join(scriptsDir, `${id}.sh`);
  const useOsSandbox = ctx.sandbox === "on" && isOsSandboxSupportedPlatform(process.platform);
  const isBwrap = useOsSandbox && sandboxBackendForPlatform(process.platform) === "bwrap";
  const start = IS_WIN32
    ? startWin32Bash(ctx, command, scriptPath, id)
    : startPosixBash(ctx, command, scriptPath, opts, useOsSandbox, isBwrap);
  if ("ok" in start) return start;
  const { child, winJobStatusPath, spawnEpochMs } = start;

  const runner = new HandsCommandRunner(child, ctx, { kind: "bash", spawnEpochMs });
  let effectiveDeadline = ctx.deadlineMs;
  if (opts.timeoutSec !== undefined && opts.timeoutSec > 0) {
    const toolDeadline = performance.now() + opts.timeoutSec * 1000;
    effectiveDeadline = effectiveDeadline === undefined ? toolDeadline : Math.min(effectiveDeadline, toolDeadline);
  }

  const outRead = runner.read(child.stdout, MAX_BASH_LOG_READ_BYTES);
  const errRead = runner.read(child.stderr, MAX_BASH_LOG_READ_BYTES);
  const fd4Read = runner.readStatus(isBwrap);

  let waited: WaitResult;
  let winJobStatus: WinJobStatus | null = null;
  try {
    waited = await runner.wait(effectiveDeadline);
    if (IS_WIN32 && winJobStatusPath !== null && existsSync(winJobStatusPath)) {
      try {
        winJobStatus = JSON.parse(readFileSync(winJobStatusPath, "utf8")) as WinJobStatus;
      } catch {}
    }
  } finally {
    try { unlinkSync(scriptPath); } catch {}
    if (winJobStatusPath !== null) try { unlinkSync(winJobStatusPath); } catch {}
  }

  const outBuf = outRead ? await outRead.done : Buffer.alloc(0);
  const errBuf = errRead ? await errRead.done : Buffer.alloc(0);
  const statusBuf = fd4Read ? await fd4Read.done : Buffer.alloc(0);
  const rawOut = `${outBuf.toString("utf8")}${outRead?.exceeded() ? "\n...[stdout truncated]" : ""}`;
  const rawErr = `${errBuf.toString("utf8")}${errRead?.exceeded() ? "\n...[stderr truncated]" : ""}`;
  const combined = writeBashLogs(ctx, opts, rawOut, rawErr);
  const rawCode: number = waited.interrupted ? 130 : waited.timedOut ? 124 : (waited.exitCode ?? 127);
  const code: number = IS_WIN32 && (rawCode < 0 || rawCode > 255) ? 125 : rawCode;
  const combinedWithRawCode = IS_WIN32 && rawCode !== code
    ? `${combined}${combined === "" || combined.endsWith("\n") ? "" : "\n"}[win32_raw_exit_code: ${rawCode}]`
    : combined;
  const refused = useOsSandbox && HandsCommandRunner.refusal(waited.exitCode, rawErr, isBwrap, statusBuf.toString("utf8")) !== null;
  const output = formatBashToolOutput(combinedWithRawCode, code, waited.timedOut, waited.interrupted);

  if (IS_WIN32 && winJobStatus !== null && typeof winJobStatus.spawnError === "number" && winJobStatus.spawnError !== 0 && combined === "") {
    runner.reconcileLeader(true);
    return {
      ok: false,
      exitCode: 127,
      output: formatBashToolOutput(ctx.redact(`error: failed to spawn Git Bash (win32 error ${winJobStatus.spawnError})`), 127, false, false),
      sweepOk: true,
      survivors: [],
      timedOut: false,
      interrupted: false,
    };
  }
  const { sweepOk, survivors } = reconcileBashSweep(runner, waited, winJobStatus);
  return {
    ok: !waited.interrupted && !waited.timedOut && code === 0,
    exitCode: code,
    output,
    sweepOk,
    survivors,
    timedOut: waited.timedOut,
    interrupted: waited.interrupted,
    sandboxRefused: refused,
    stdoutPath: opts.stdoutLogPath,
    stderrPath: opts.stderrLogPath,
  };
}

function reconcileBashSweep(
  runner: HandsCommandRunner,
  waited: WaitResult,
  winJobStatus: WinJobStatus | null,
): { sweepOk: boolean; survivors: number[] } {
  const { child } = runner;
  let finalSweepOk = waited.sweepOk;
  let finalSurvivors = waited.survivors;
  if (IS_WIN32 && !waited.timedOut && !waited.interrupted) {
    if (winJobStatus !== null) {
      finalSweepOk = waited.sweepOk && winJobStatus.sweepOk === true;
      const extra = Array.isArray(winJobStatus.survivors)
        ? winJobStatus.survivors.filter((n): n is number => typeof n === "number")
        : [];
      if (extra.length > 0) {
        finalSurvivors = [...new Set([...waited.survivors, ...extra])];
      }
    } else {
      finalSweepOk = false;
    }
  }
  if (!finalSweepOk && finalSurvivors.length === 0) {
    finalSurvivors = [child.pid !== undefined && child.pid > 0 ? child.pid : process.pid];
  }
  runner.reconcileLeader(finalSweepOk && (waited.timedOut || waited.interrupted || winJobStatus?.sweepOk === true));

  return { sweepOk: finalSweepOk, survivors: finalSurvivors };
}
