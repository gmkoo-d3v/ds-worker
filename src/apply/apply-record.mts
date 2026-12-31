import { closeSync, constants, fstatSync, linkSync, lstatSync, realpathSync, renameSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { IS_WIN32, absent, foldPath, openNoFollowSync } from "../platform/io.mts";
import { stateChild } from "../workspace/isolated-copy.mts";
import { validateNonWorkerResultV2, validateWorkerResultV2 } from "../outcome/outcome.mts";
import { Refused, text, readFdBounded, fsyncDir } from "./apply-common.mts";
import { isProcessAliveNonZombie } from "./apply-lock.mts";
import { writeLifecycle, readLifecycleDetailed } from "./apply-lifecycle.mts";

type Record = {
  schema_version?: unknown;
  role?: unknown;
  execution?: unknown;
  verdict?: unknown;
  sweep_ok?: unknown;
  verify?: unknown;
  verify_changes?: unknown;
  outcome: unknown;
  ignored: unknown;
  patch_sha256: unknown;
  changed_files: unknown;
  base_tree: unknown;
  work_tree: unknown;
  target: unknown;
};

export const RECORD_MAX_BYTES = 16 * 1024 * 1024;
export const STAGED_RESULT_FILENAME = ".result.staged.json";
const VALID_RESULT_ROLES = new Set<string>(["worker", "explorer", "reviewer", "critic", "direct"]);
const TIMESTAMPED_RUN_ROLE_RE = /^\d{8}-\d{6}-.*-(explorer|reviewer|worker|critic|direct)(?:-[0-9a-f]{6})?$/;

export function parseTimestampedRunRole(run: string): string | null {
  const m = TIMESTAMPED_RUN_ROLE_RE.exec(run);
  return m !== null && VALID_RESULT_ROLES.has(m[1]!) ? m[1]! : null;
}

export function matchesExpectedRun(record: globalThis.Record<string, unknown>, expectedRun: string): boolean {
  if (!Object.hasOwn(record, "run") || record.run === undefined || record.run === null) return true;
  return record.run === expectedRun;
}

export function readJsonResultFile(
  filePath: string,
  maxBytes = RECORD_MAX_BYTES,
  expectedRun?: string,
  requireRun = false,
): { exists: boolean; symlink: boolean; result: { data: globalThis.Record<string, unknown>; mtimeMs: number } | null; readError?: string } {
  let fd: number;
  try {
    fd = openNoFollowSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ELOOP") return { exists: true, symlink: true, result: null };
    return {
      exists: !absent(error),
      symlink: false,
      result: null,
      ...(absent(error) ? {} : { readError: text(error) }),
    };
  }
  let outcome: { exists: boolean; symlink: boolean; result: { data: globalThis.Record<string, unknown>; mtimeMs: number } | null; readError?: string } = {
    exists: true,
    symlink: false,
    result: null,
  };
  let closeError: unknown;
  try {
    read: {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > maxBytes) {
        outcome = { exists: true, symlink: false, result: null };
        break read;
      }
      const buf = readFdBounded(fd, maxBytes);
      if (buf === null) {
        outcome = { exists: true, symlink: false, result: null };
        break read;
      }
      const parsed: unknown = JSON.parse(buf.toString("utf8"));
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        outcome = { exists: true, symlink: false, result: null };
        break read;
      }
      const obj = parsed as globalThis.Record<string, unknown>;
      if (expectedRun !== undefined && !(requireRun ? obj.run === expectedRun : matchesExpectedRun(obj, expectedRun))) {
        outcome = { exists: true, symlink: false, result: null };
        break read;
      }
      outcome = {
        exists: true,
        symlink: false,
        result: { data: obj, mtimeMs: st.mtimeMs },
      };
    }
  } catch (error) {
    if (error instanceof SyntaxError) {
      outcome = { exists: true, symlink: false, result: null };
    } else {
      outcome = { exists: true, symlink: false, result: null, readError: text(error) };
    }
  } finally {
    try {
      closeSync(fd);
    } catch (closeErr) {
      closeError = closeErr;
    }
  }
  if (outcome.readError === undefined && closeError !== undefined) {
    return { exists: true, symlink: false, result: null, readError: text(closeError) };
  }
  return outcome;
}

export function isValidStagedResultV2(data: unknown, expectedRun: string, expectedRole?: string | null): data is globalThis.Record<string, unknown> {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return false;
  const obj = data as globalThis.Record<string, unknown>;
  if (obj.run !== expectedRun) return false;
  if (expectedRole !== undefined && expectedRole !== null && (!VALID_RESULT_ROLES.has(expectedRole) || obj.role !== expectedRole)) return false;
  if (obj.role === "worker") {
    return validateWorkerResultV2(obj).ok;
  }
  return validateNonWorkerResultV2(obj).ok;
}

export function readValidStagedResult(
  runDir: string,
  expectedRun: string,
  expectedRole?: string | null,
):
  | { ok: true; result: { data: globalThis.Record<string, unknown>; mtimeMs: number } }
  | { ok: false; absent: true }
  | { ok: false; readError: string }
  | { ok: false; corrupt: true; error: string } {
  const staged = readJsonResultFile(join(runDir, STAGED_RESULT_FILENAME), RECORD_MAX_BYTES);
  if (staged.readError !== undefined) return { ok: false, readError: staged.readError };
  if (!staged.exists) return { ok: false, absent: true };
  if (staged.symlink || staged.result === null || !isValidStagedResultV2(staged.result.data, expectedRun, expectedRole)) {
    return { ok: false, corrupt: true, error: "staged result is invalid or corrupt" };
  }
  return { ok: true, result: staged.result };
}

export type PromoteStagedResult =
  | { status: "ok"; result: { data: globalThis.Record<string, unknown>; mtimeMs: number } }
  | { status: "absent" }
  | { status: "publish_error"; error: string };

export function promoteStagedResultFile(
  runDir: string,
  expectedRun: string,
  expectedRole?: string | null,
): PromoteStagedResult {
  const stagedPath = join(runDir, STAGED_RESULT_FILENAME);
  const finalPath = join(runDir, "result.json");
  const readConcurrentWinner = (cause: unknown): PromoteStagedResult => {
    const existing = readJsonResultFile(finalPath, RECORD_MAX_BYTES, expectedRun);
    if (existing.readError !== undefined) {
      return { status: "publish_error", error: existing.readError };
    }
    if (existing.result !== null && isValidStagedResultV2(existing.result.data, expectedRun, expectedRole)) {
      try { unlinkSync(stagedPath); } catch {}
      return { status: "ok", result: existing.result };
    }
    return {
      status: "publish_error",
      error: cause instanceof Error ? cause.message : String(cause),
    };
  };

  const staged = readValidStagedResult(runDir, expectedRun, expectedRole);
  if (!staged.ok) {
    if ("readError" in staged) {
      return { status: "publish_error", error: staged.readError };
    }
    if ("corrupt" in staged) {
      return { status: "publish_error", error: staged.error };
    }
    let stagedStat: ReturnType<typeof lstatSync> | undefined;
    try {
      stagedStat = lstatSync(stagedPath, { throwIfNoEntry: false });
    } catch (error) {
      return { status: "publish_error", error: error instanceof Error ? error.message : String(error) };
    }
    if (stagedStat === undefined) {
      const existing = readJsonResultFile(finalPath, RECORD_MAX_BYTES, expectedRun, true);
      if (existing.readError !== undefined) {
        return { status: "publish_error", error: existing.readError };
      }
      if (existing.result !== null && isValidStagedResultV2(existing.result.data, expectedRun, expectedRole)) {
        return { status: "ok", result: existing.result };
      }
      if (existing.exists) {
        return { status: "publish_error", error: `existing result.json is invalid or unreadable for run '${expectedRun}'` };
      }
    }
    return { status: "absent" };
  }
  try {
    linkSync(stagedPath, finalPath);
    try { unlinkSync(stagedPath); } catch {}
    fsyncDir(runDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "EEXIST" || code === "ENOENT") {
      return readConcurrentWinner(error);
    }
    if (code === "EXDEV" || code === "ENOTSUP" || code === "EPERM" || code === "EACCES") {
      const existing = readJsonResultFile(finalPath, RECORD_MAX_BYTES, expectedRun);
      if (existing.exists) {
        if (existing.result !== null && isValidStagedResultV2(existing.result.data, expectedRun, expectedRole)) {
          try { unlinkSync(stagedPath); } catch {}
          return { status: "ok", result: existing.result };
        }
        return { status: "publish_error", error: `existing result.json is invalid or unreadable for run '${expectedRun}'` };
      }
      try {
        renameSync(stagedPath, finalPath);
        fsyncDir(runDir);
      } catch (renameErr) {
        if ((renameErr as NodeJS.ErrnoException | null)?.code === "ENOENT") {
          return readConcurrentWinner(renameErr);
        }
        return {
          status: "publish_error",
          error: renameErr instanceof Error ? renameErr.message : String(renameErr),
        };
      }
    } else {
      return {
        status: "publish_error",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  const published = readJsonResultFile(finalPath, RECORD_MAX_BYTES, expectedRun);
  if (published.result === null || !isValidStagedResultV2(published.result.data, expectedRun, expectedRole)) {
    return { status: "publish_error", error: `could not confirm published result.json for run '${expectedRun}'` };
  }
  return { status: "ok", result: published.result };
}

type DetachedExpectation = { isDetached: false } | { isDetached: true; role: string };

function readDetachedExpectationForApply(runDir: string, expectedRun: string): DetachedExpectation {
  const detachedMaxBytes = 64 * 1024;
  let fd: number;
  try {
    fd = openNoFollowSync(join(runDir, "detached.json"), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (absent(error)) return { isDetached: false };
    if (code === "ELOOP") throw new Refused(`${runDir}/detached.json must not be a symlink`);
    throw new Refused(`${runDir}/detached.json could not be read: ${text(error)}`);
  }
  let raw: string | null = null;
  let readFailure: string | null = null;
  let closeError: unknown;
  try {
    const st = fstatSync(fd);
    if (st.isFile() && st.size <= detachedMaxBytes) {
      const buf = readFdBounded(fd, detachedMaxBytes);
      raw = buf === null ? null : buf.toString("utf8");
    }
  } catch (error) {
    readFailure = text(error);
  } finally {
    try {
      closeSync(fd);
    } catch (closeErr) {
      closeError = closeErr;
    }
  }
  if (readFailure !== null) throw new Refused(`${runDir}/detached.json could not be read: ${readFailure}`);
  if (closeError !== undefined) throw new Refused(`${runDir}/detached.json could not be read: ${text(closeError)}`);
  if (raw === null) throw new Refused(`${runDir}/detached.json is invalid or mismatched`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Refused(`${runDir}/detached.json is invalid or mismatched`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Refused(`${runDir}/detached.json is invalid or mismatched`);
  }
  const obj = parsed as globalThis.Record<string, unknown>;
  if (
    obj.schema_version !== 1
    || obj.run !== expectedRun
    || typeof obj.role !== "string"
    || !VALID_RESULT_ROLES.has(obj.role)
  ) {
    throw new Refused(`${runDir}/detached.json is invalid or mismatched`);
  }
  return { isDetached: true, role: obj.role };
}

export function readRecord(
  run: string,
  opts?: { promoteStaged?: boolean; allowUnfinalizedDead?: boolean },
): Record {
  const file = join(run, "result.json");
  const expectedRun = basename(run);
  const detachedExp = readDetachedExpectationForApply(run, expectedRun);
  if (detachedExp.isDetached && detachedExp.role !== "worker") {
    throw new Refused(`${run} is a detached '${detachedExp.role}' run, not a worker run`);
  }
  const suffixRole = detachedExp.isDetached ? null : parseTimestampedRunRole(expectedRun);
  if (suffixRole !== null && suffixRole !== "worker") {
    throw new Refused(`${run} is a '${suffixRole}' run, not a worker run`);
  }
  const expectedRole = detachedExp.isDetached ? detachedExp.role : (suffixRole ?? undefined);
  const res = readJsonResultFile(file, RECORD_MAX_BYTES);
  if (res.symlink) {
    throw new Refused(`${file} must not be a symlink`);
  }
  if (res.readError !== undefined) {
    throw new Refused(`${file} could not be read: ${res.readError}`);
  }
  if (!res.exists) {
    const lcRes = readLifecycleDetailed(run);
    if (lcRes.status === "read_error") {
      throw new Refused(`${run}/lifecycle.json could not be read: ${lcRes.error}`);
    }
    const lc = lcRes.status === "ok" ? lcRes.record : null;
    const finalized = lc !== null && lc.state === "finalized";
    const deadActive = opts?.allowUnfinalizedDead === true
      && lc !== null
      && lc.state === "active"
      && !isProcessAliveNonZombie(lc.pid);
    if (finalized || deadActive) {
      const stagedPath = join(run, STAGED_RESULT_FILENAME);
      const stagedRaw = readJsonResultFile(stagedPath, RECORD_MAX_BYTES);
      if (stagedRaw.symlink) {
        throw new Refused(`${stagedPath} must not be a symlink`);
      }
      if (stagedRaw.readError !== undefined) {
        throw new Refused(`${stagedPath} could not be read: ${stagedRaw.readError}`);
      }
      if (!stagedRaw.exists) {
        const existing = readJsonResultFile(file, RECORD_MAX_BYTES, expectedRun);
        if (existing.symlink) {
          throw new Refused(`${file} must not be a symlink`);
        }
        if (existing.readError !== undefined) {
          throw new Refused(`${file} could not be read: ${existing.readError}`);
        }
        if (existing.result !== null && isValidStagedResultV2(existing.result.data, expectedRun, expectedRole)) {
          if (deadActive && opts?.promoteStaged === true) {
            writeLifecycle(run, "finalized");
          }
          return existing.result.data as unknown as Record;
        }
      }
      if (stagedRaw.result !== null && isValidStagedResultV2(stagedRaw.result.data, expectedRun, expectedRole)) {
        if (opts?.promoteStaged === true) {
          const promoted = promoteStagedResultFile(run, expectedRun, expectedRole);
          if (promoted.status !== "ok") {
            const detail = promoted.status === "publish_error" ? `: ${promoted.error}` : "";
            throw new Refused(`${run} could not promote ${STAGED_RESULT_FILENAME} to result.json${detail}`);
          }
          if (deadActive) {
            writeLifecycle(run, "finalized");
          }
          return promoted.result.data as unknown as Record;
        }
        return stagedRaw.result.data as unknown as Record;
      }
    }
    throw new Refused(`${run} has no readable result.json: the run is not complete`);
  }
  if (res.result === null) {
    throw new Refused(`${run} has no readable result.json: the run is not complete`);
  }
  const recordObj = res.result.data;
  if (detachedExp.isDetached) {
    if (recordObj.run !== expectedRun) {
      throw new Refused(`${run}/result.json run '${String(recordObj.run)}' does not match '${expectedRun}'; it is not applied`);
    }
    if (recordObj.role !== detachedExp.role) {
      throw new Refused(`${run}/result.json role '${String(recordObj.role)}' does not match detached role '${detachedExp.role}'; it is not applied`);
    }
  } else {
    if (!matchesExpectedRun(recordObj, expectedRun)) {
      throw new Refused(`${run}/result.json run '${String(recordObj.run)}' does not match '${expectedRun}'; it is not applied`);
    }
    if (suffixRole !== null && typeof recordObj.role === "string" && recordObj.role !== suffixRole) {
      throw new Refused(`${run}/result.json role '${String(recordObj.role)}' does not match run role '${suffixRole}'; it is not applied`);
    }
  }
  if (opts?.allowUnfinalizedDead === true) {
    const lcRes = readLifecycleDetailed(run);
    if (lcRes.status === "read_error") {
      throw new Refused(`${run}/lifecycle.json could not be read: ${lcRes.error}`);
    }
    const lc = lcRes.status === "ok" ? lcRes.record : null;
    if (
      lc !== null
      && lc.state === "active"
      && !isProcessAliveNonZombie(lc.pid)
      && isValidStagedResultV2(recordObj, expectedRun, expectedRole)
      && opts?.promoteStaged === true
    ) {
      writeLifecycle(run, "finalized");
    }
  }
  return recordObj as unknown as Record;
}

export function resolveRun(stateDir: string, arg: string, cwd: string): string {
  const runs = stateChild(stateDir, "runs");
  let realRuns: string;
  try {
    realRuns = realpathSync.native(runs);
  } catch {
    throw new Refused(`${runs} does not exist`);
  }
  if (arg === "") throw new Refused("no run given");
  const isPathArg = arg.includes("/") || (IS_WIN32 && (arg.includes("\\") || isAbsolute(arg)));
  const given = isPathArg ? resolve(cwd, arg) : join(realRuns, arg);
  let real: string;
  try {
    real = realpathSync.native(given);
  } catch {
    throw new Refused(`no run ${arg}`);
  }
  if (foldPath(dirname(real)) !== foldPath(realRuns) || !lstatSync(real).isDirectory()) throw new Refused(`${arg} is not a run folder in ${runs}`);
  return real;
}
