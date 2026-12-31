import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { parseTimestampedRunRole } from "../apply/apply.mts";
import { DETACHED_ROLES, isSafeRunId } from "./detach-process.mts";
import { fsyncDir, renameWithWinRetry } from "./detach-result-files.mts";
import { IS_WIN32, openNoFollowSync } from "../platform/io.mts";
import type { Verdict } from "../outcome/outcome.mts";

export const SAFE_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DETACHED_META_MAX_BYTES = 64 * 1024;

export type DetachedMetadata = {
  schema_version: 1;
  run: string;
  role: string;
  pid: number;
  started_at: string;
  state: "starting" | "running" | "completed";
  dir: string;
  fail_on_verdict: boolean;
  json_mode: boolean;
  result_path: string;
  stdout_log: string;
  stderr_log: string;
  script_path?: string;
  api_key_env?: string;
  block_project_secrets?: boolean;
  exit?: number;
  outcome?: string;
  verdict?: Verdict;
  finished_at?: string;
};

export function writeDetachedMetaAtomic(runDir: string, meta: DetachedMetadata): void {
  const tmp = join(runDir, `.detached-${randomBytes(8).toString("hex")}`);
  const final = join(runDir, "detached.json");
  const fd = openNoFollowSync(
    tmp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    0o600,
  );
  try {
    if (!IS_WIN32) fchmodSync(fd, 0o600);
    writeFileSync(fd, `${JSON.stringify(meta, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameWithWinRetry(tmp, final);
    fsyncDir(runDir);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

export type DetachedMetaReadResult =
  | { status: "ok"; meta: DetachedMetadata }
  | { status: "absent" }
  | { status: "invalid"; error: string }
  | { status: "read_error"; error: string };

export function readDetachedMetaDetailed(
  runDir: string,
  expectedRun = basename(runDir),
): DetachedMetaReadResult {
  let fd: number;
  try {
    fd = openNoFollowSync(join(runDir, "detached.json"), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return { status: "absent" };
    if (code === "ELOOP") return { status: "invalid", error: "detached.json must not be a symlink" };
    return { status: "read_error", error: error instanceof Error ? error.message : String(error) };
  }
  let raw: string;
  let closeError: unknown;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > DETACHED_META_MAX_BYTES) {
      return { status: "invalid", error: "detached.json is invalid or too large" };
    }
    raw = readFileSync(fd, "utf8");
  } catch (error) {
    return { status: "read_error", error: error instanceof Error ? error.message : String(error) };
  } finally {
    try {
      closeSync(fd);
    } catch (err) {
      closeError = err;
    }
  }
  if (closeError !== undefined) {
    return { status: "read_error", error: closeError instanceof Error ? closeError.message : String(closeError) };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { status: "invalid", error: "detached.json is not a JSON object" };
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.schema_version !== 1) return { status: "invalid", error: "detached.json schema_version is invalid" };
    if (typeof obj.run !== "string" || !isSafeRunId(obj.run)) {
      return { status: "invalid", error: "detached.json run is invalid" };
    }
    if (obj.run !== expectedRun) {
      return { status: "invalid", error: `detached.json run does not match expected run ${expectedRun}` };
    }
    if (typeof obj.role !== "string" || !DETACHED_ROLES.has(obj.role)) {
      return { status: "invalid", error: "detached.json role is invalid" };
    }
    if (typeof obj.pid !== "number" || !Number.isInteger(obj.pid)) {
      return { status: "invalid", error: "detached.json pid is invalid" };
    }
    if (typeof obj.started_at !== "string" || obj.started_at === "") {
      return { status: "invalid", error: "detached.json started_at is invalid" };
    }
    if (obj.state !== "starting" && obj.state !== "running" && obj.state !== "completed") {
      return { status: "invalid", error: "detached.json state is invalid" };
    }
    if (obj.state === "starting" && obj.pid < 0) {
      return { status: "invalid", error: "detached.json pid is invalid for a starting run" };
    }
    if (typeof obj.dir !== "string") return { status: "invalid", error: "detached.json dir is invalid" };
    if (typeof obj.fail_on_verdict !== "boolean") {
      return { status: "invalid", error: "detached.json fail_on_verdict is invalid" };
    }
    if (typeof obj.json_mode !== "boolean") return { status: "invalid", error: "detached.json json_mode is invalid" };
    if (typeof obj.result_path !== "string" || typeof obj.stdout_log !== "string" || typeof obj.stderr_log !== "string") {
      return { status: "invalid", error: "detached.json result_path or log paths are invalid" };
    }
    const meta: DetachedMetadata = {
      schema_version: 1,
      run: obj.run,
      role: obj.role,
      pid: obj.pid,
      started_at: obj.started_at,
      state: obj.state,
      dir: obj.dir,
      fail_on_verdict: obj.fail_on_verdict,
      json_mode: obj.json_mode,
      result_path: obj.result_path,
      stdout_log: obj.stdout_log,
      stderr_log: obj.stderr_log,
    };
    if (typeof obj.script_path === "string" && obj.script_path !== "") {
      meta.script_path = obj.script_path;
    }
    if (typeof obj.api_key_env === "string" && SAFE_ENV_NAME_RE.test(obj.api_key_env)) {
      meta.api_key_env = obj.api_key_env;
    }
    if (Object.hasOwn(obj, "block_project_secrets") && obj.block_project_secrets !== undefined) {
      if (typeof obj.block_project_secrets !== "boolean") {
        return { status: "invalid", error: "detached.json block_project_secrets must be a boolean" };
      }
      meta.block_project_secrets = obj.block_project_secrets;
    }
    if (typeof obj.exit === "number" && Number.isInteger(obj.exit)) meta.exit = obj.exit;
    if (typeof obj.outcome === "string") meta.outcome = obj.outcome;
    if (obj.verdict === null || typeof obj.verdict === "string") meta.verdict = obj.verdict as Verdict;
    if (typeof obj.finished_at === "string") meta.finished_at = obj.finished_at;
    return { status: "ok", meta };
  } catch {
    return { status: "invalid", error: "detached.json is not valid JSON" };
  }
}

export function readDetachedMeta(runDir: string, expectedRun = basename(runDir)): DetachedMetadata | null {
  const res = readDetachedMetaDetailed(runDir, expectedRun);
  return res.status === "ok" ? res.meta : null;
}

export function parseDetachedRoleFromRunId(run: string): string | null {
  return parseTimestampedRunRole(run);
}

export function updateDetachedCompleted(
  runDir: string,
  info: {
    exit: number;
    outcome: string;
    verdict: Verdict;
    role?: string;
    dir?: string;
    failOnVerdict?: boolean;
    jsonMode?: boolean;
  },
): void {
  const existing = readDetachedMeta(runDir);
  const finishedAt = new Date().toISOString();
  const meta: DetachedMetadata = existing !== null
    ? {
        ...existing,
        pid: existing.pid > 1 ? existing.pid : process.pid,
        state: "completed",
        exit: info.exit,
        outcome: info.outcome,
        verdict: info.verdict,
        finished_at: finishedAt,
      }
    : {
        schema_version: 1,
        run: basename(runDir),
        role: info.role && DETACHED_ROLES.has(info.role)
          ? info.role
          : (parseDetachedRoleFromRunId(basename(runDir)) ?? "worker"),
        pid: process.pid,
        started_at: finishedAt,
        state: "completed",
        dir: info.dir ?? "",
        fail_on_verdict: info.failOnVerdict ?? false,
        json_mode: info.jsonMode ?? false,
        result_path: join(runDir, "result.json"),
        stdout_log: join(runDir, "detached.stdout.log"),
        stderr_log: join(runDir, "detached.stderr.log"),
        exit: info.exit,
        outcome: info.outcome,
        verdict: info.verdict,
        finished_at: finishedAt,
      };
  writeDetachedMetaAtomic(runDir, meta);
}
