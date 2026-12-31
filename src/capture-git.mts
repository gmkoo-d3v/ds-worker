import { spawnSync } from "node:child_process";
import { mkdtempSync, rmdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { DEV_NULL, IS_WIN32 } from "./io.mts";
import { DeadlineExceeded } from "./process-watchdog.mts";

type GitOptions = { input?: string | Buffer; env?: Record<string, string>; cwd?: string; timeoutMs?: number };

export function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  return {
    ...env,
    GIT_CONFIG_GLOBAL: DEV_NULL,
    ...(IS_WIN32 ? { GIT_CONFIG_SYSTEM: DEV_NULL } : {}),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "0",
    GIT_ATTR_NOSYSTEM: "1",
  };
}

function withWin32ShortCwd<T>(cwd: string, mountParent: boolean, fn: (shortCwd: string) => T): T {
  if (!IS_WIN32 || cwd.length < 248 || /^\\\\/.test(cwd)) return fn(cwd);
  const targetDir = mountParent ? dirname(cwd) : cwd;
  let tmpDir: string | null = null;
  let juncPath: string | null = null;
  try {
    tmpDir = mkdtempSync(join(tmpdir(), "ds-cwd-"));
    juncPath = join(tmpDir, "d");
    symlinkSync(targetDir, juncPath, "junction");
  } catch {
    if (tmpDir !== null) {
      try { rmdirSync(tmpDir); } catch {}
    }
    return fn(cwd);
  }
  try {
    return fn(mountParent ? join(juncPath, basename(cwd)) : juncPath);
  } finally {
    try { rmdirSync(juncPath); } catch {}
    try { rmdirSync(tmpDir); } catch {}
  }
}

export function gitRaw(gitDir: string, args: string[], opts: GitOptions = {}): { status: number; stdout: Buffer; stderr: string; timedOut?: boolean } {
  const dir = resolve(gitDir);
  const effectiveCwd = opts.cwd ?? dirname(dir);
  let gitDirArg = dir;
  if (IS_WIN32) {
    const relDir = relative(effectiveCwd, dir);
    if (relDir === "") {
      gitDirArg = ".";
    } else if (!isAbsolute(relDir) && relDir.length < dir.length) {
      gitDirArg = relDir;
    }
  }
  const timeout = opts.timeoutMs === undefined ? undefined : Math.max(1, Math.floor(opts.timeoutMs));
  const mountParent = IS_WIN32 && (gitDirArg.startsWith("..\\") || gitDirArg === "..");
  const r = withWin32ShortCwd(effectiveCwd, mountParent, (shortCwd) => {
    const mappedArgs = shortCwd === effectiveCwd
      ? args
      : args.map((a) => (a === `--work-tree=${effectiveCwd}` ? "--work-tree=." : a));
    return spawnSync("git", [`--git-dir=${gitDirArg}`, "-c", `core.hooksPath=${DEV_NULL}`, "-c", "core.fsmonitor=false", "-c", `core.attributesFile=${DEV_NULL}`, ...(IS_WIN32 ? ["-c", "core.longpaths=true"] : []), ...mappedArgs], {
      cwd: shortCwd,
      env: { ...cleanGitEnv(), ...opts.env },
      input: opts.input,
      maxBuffer: Infinity,
      windowsHide: true,
      ...(timeout === undefined ? {} : { timeout, killSignal: "SIGKILL" }),
    });
  });
  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const stderr = `${r.stderr?.toString("utf8") ?? ""}${r.error ? r.error.message : ""}`;
  return { status: r.status ?? 1, stdout: r.stdout ?? Buffer.alloc(0), stderr, ...(timedOut ? { timedOut: true } : {}) };
}

export function git(gitDir: string, args: string[], opts: GitOptions = {}): { status: number; stdout: string; stderr: string } {
  const r = gitRaw(gitDir, args, opts);
  return { status: r.status, stdout: r.stdout.toString("utf8"), stderr: r.stderr };
}

export function must(gitDir: string, args: string[], opts: GitOptions = {}): Buffer {
  const r = gitRaw(gitDir, args, opts);
  if (r.timedOut) throw new DeadlineExceeded(`git ${args[0]} timed out`);
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim()}`);
  return r.stdout;
}

export function remainingMs(deadlineMs?: number): number | undefined {
  if (deadlineMs === undefined) return undefined;
  const left = deadlineMs - performance.now();
  if (left <= 0) throw new DeadlineExceeded("max-runtime exceeded during capture");
  return Math.max(1, Math.floor(left));
}
