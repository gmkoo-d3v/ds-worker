import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { writeLifecycle } from "../apply/apply.mts";
import { canonicalPath, overlapsPi } from "../config/config.mts";
import { SAFE_ENV_NAME_RE, writeDetachedMetaAtomic } from "./detach-meta.mts";
import { isSafeRunId } from "./detach-process.mts";
import { IS_WIN32, absent, foldPath } from "../platform/io.mts";
import { runStamp, stateChild } from "../workspace/isolated-copy.mts";

export class DetachRefusalError extends Error {
  readonly code: number;
  constructor(message: string, code = 2) {
    super(message);
    this.name = "DetachRefusalError";
    this.code = code;
  }
}

type AllocationOptions = {
  dir?: string;
  failOnVerdict?: boolean;
  jsonMode?: boolean;
  scriptPath?: string;
  apiKeyEnv?: string;
  blockProjectSecrets?: boolean;
};

class DetachedRunStore {
  private readonly stateDir: string;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
  }

  resolve(arg: string, cwd: string): { run: string; runDir: string } {
    if (arg === "") throw new DetachRefusalError("no run given", 2);
    if (arg.includes("\0")) throw new DetachRefusalError("invalid run identifier", 2);
    if (arg.split(IS_WIN32 ? /[\\/]/ : "/").some((seg) => seg === "..")) {
      throw new DetachRefusalError(`run '${arg}' must not contain '..'`, 2);
    }
    if (overlapsPi(arg, cwd)) {
      throw new DetachRefusalError(`run '${arg}' overlaps ~/.pi`, 2);
    }

    let runsDir: string;
    try {
      runsDir = stateChild(this.stateDir, "runs");
    } catch (error) {
      throw new DetachRefusalError(error instanceof Error ? error.message : String(error), 2);
    }
    if (overlapsPi(runsDir, cwd)) {
      throw new DetachRefusalError(`${runsDir} overlaps ~/.pi`, 2);
    }

    let realRuns: string;
    try {
      const st = lstatSync(runsDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new DetachRefusalError(`${runsDir} is not a real directory`, 2);
      }
      realRuns = realpathSync.native(runsDir);
    } catch (error) {
      if (error instanceof DetachRefusalError) throw error;
      throw new DetachRefusalError(`no run '${arg}'`, 2);
    }

    let given: string;
    const isPathArg = arg.includes("/") || (IS_WIN32 && (arg.includes("\\") || isAbsolute(arg)));
    if (!isPathArg) {
      if (!isSafeRunId(arg)) {
        throw new DetachRefusalError(`invalid run identifier '${arg}'`, 2);
      }
      given = join(realRuns, arg);
    } else {
      given = resolve(cwd, arg);
      if (overlapsPi(given, cwd)) {
        throw new DetachRefusalError(`run '${arg}' overlaps ~/.pi`, 2);
      }
      const candCan = canonicalPath(given, cwd);
      if (overlapsPi(candCan, cwd) || foldPath(dirname(candCan)) !== foldPath(realRuns)) {
        throw new DetachRefusalError(`${arg} is not a run folder inside ${runsDir}`, 2);
      }
    }

    let lst;
    try {
      lst = lstatSync(given);
    } catch (error) {
      if (absent(error)) throw new DetachRefusalError(`no run '${arg}'`, 2);
      throw new DetachRefusalError(`cannot access run '${arg}': ${error instanceof Error ? error.message : String(error)}`, 2);
    }
    if (lst.isSymbolicLink()) {
      throw new DetachRefusalError(`run '${arg}' must not be a symlink`, 2);
    }
    if (!lst.isDirectory()) {
      throw new DetachRefusalError(`${arg} is not a run directory`, 2);
    }

    let real: string;
    try {
      real = realpathSync.native(given);
    } catch {
      throw new DetachRefusalError(`no run '${arg}'`, 2);
    }
    if (overlapsPi(real, cwd)) {
      throw new DetachRefusalError(`run '${arg}' overlaps ~/.pi`, 2);
    }
    if (foldPath(dirname(real)) !== foldPath(realRuns) || foldPath(real) === foldPath(realRuns)) {
      throw new DetachRefusalError(`${arg} escapes ${runsDir}`, 2);
    }
    const run = basename(real);
    if (!isSafeRunId(run)) {
      throw new DetachRefusalError(`invalid run directory name '${run}'`, 2);
    }
    return { run, runDir: real };
  }

  allocate(role: string, opts?: AllocationOptions): { run: string; runDir: string } {
    let runsDir: string;
    try {
      runsDir = stateChild(this.stateDir, "runs", true);
    } catch (error) {
      throw new DetachRefusalError(error instanceof Error ? error.message : String(error), 2);
    }
    const realRuns = realpathSync.native(runsDir);
    if (overlapsPi(realRuns)) {
      throw new DetachRefusalError(`${realRuns} overlaps ~/.pi`, 2);
    }

    const baseName = `${runStamp()}-${role}`;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const run = attempt === 0 ? baseName : `${baseName}-${randomBytes(3).toString("hex")}`;
      if (!isSafeRunId(run)) {
        throw new DetachRefusalError(`invalid run id '${run}'`, 2);
      }
      const runDir = join(realRuns, run);
      if (overlapsPi(runDir)) {
        throw new DetachRefusalError(`${runDir} overlaps ~/.pi`, 2);
      }
      try {
        mkdirSync(runDir, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error;
      }
      if (IS_WIN32) {
        const st = lstatSync(runDir);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new DetachRefusalError(`${runDir} is not a real directory`, 2);
        }
      } else {
        const fd = openSync(runDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try {
          fchmodSync(fd, 0o700);
        } finally {
          closeSync(fd);
        }
      }
      writeLifecycle(runDir, "active");
      writeDetachedMetaAtomic(runDir, {
        schema_version: 1,
        run,
        role,
        pid: 0,
        started_at: new Date().toISOString(),
        state: "starting",
        dir: opts?.dir ?? "",
        fail_on_verdict: opts?.failOnVerdict ?? false,
        json_mode: opts?.jsonMode ?? false,
        result_path: join(runDir, "result.json"),
        stdout_log: join(runDir, "detached.stdout.log"),
        stderr_log: join(runDir, "detached.stderr.log"),
        ...(opts?.scriptPath !== undefined && opts.scriptPath !== "" ? { script_path: opts.scriptPath } : {}),
        ...(opts?.apiKeyEnv !== undefined && SAFE_ENV_NAME_RE.test(opts.apiKeyEnv) ? { api_key_env: opts.apiKeyEnv } : {}),
        ...(typeof opts?.blockProjectSecrets === "boolean" ? { block_project_secrets: opts.blockProjectSecrets } : {}),
      });
      return { run, runDir };
    }
    throw new DetachRefusalError("could not allocate a unique run directory", 2);
  }
}

export function resolveDetachedRunDir(
  stateDir: string,
  arg: string,
  cwd: string,
): { run: string; runDir: string } {
  return new DetachedRunStore(stateDir).resolve(arg, cwd);
}

export function allocateDetachedRunDir(
  stateDir: string,
  role: string,
  opts?: AllocationOptions,
): { run: string; runDir: string } {
  return new DetachedRunStore(stateDir).allocate(role, opts);
}
