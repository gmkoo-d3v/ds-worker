import { dirname, join } from "node:path";
import { canonicalPath, overlapsPi, pathsOverlap, protectedPaths } from "../config/config.mts";
import { IS_WIN32, isAbsCleanPath, realPath } from "../platform/io.mts";
import { removeRunInHelperSandboxSync } from "../hands/hands.mts";
import { text } from "./apply-common.mts";
import { inspectLock, lock } from "./apply-lock.mts";
import { writeLifecycle } from "./apply-lifecycle.mts";
import { readRecord, resolveRun } from "./apply-record.mts";
import { type Plan, preflight } from "./apply-preflight.mts";
import { ApplyGuard } from "./apply-guard.mts";
import { put, remove } from "./apply-ops.mts";

export {
  type LockKind,
  type LockInfo,
  LockHeldError,
  parsePid,
  inspectLock,
  lock,
  alive,
  isProcessAliveNonZombie,
} from "./apply-lock.mts";
export {
  type LifecycleState,
  type LifecycleRecord,
  writeLifecycle,
  type LifecycleReadResult,
  readLifecycleDetailed,
  readLifecycle,
} from "./apply-lifecycle.mts";
export {
  RECORD_MAX_BYTES,
  STAGED_RESULT_FILENAME,
  parseTimestampedRunRole,
  matchesExpectedRun,
  readJsonResultFile,
  isValidStagedResultV2,
  readValidStagedResult,
  type PromoteStagedResult,
  promoteStagedResultFile,
  resolveRun,
} from "./apply-record.mts";

export type Applied = { code: 0 | 1 | 2; written: string[]; message: string };

function listing(paths: string[]): string {
  return paths.map((path) => `\n  ${path}`).join("");
}

function skipped(run: string): string {
  let ignored: unknown;
  try {
    ignored = readRecord(run).ignored;
  } catch {
    return "";
  }
  if (!Array.isArray(ignored) || ignored.length === 0) return "";
  return `\nnot applied, because the user's ignore rules match them (the run's ignored):${listing(ignored.map(String))}`;
}

class ApplyTransaction {
  private readonly releases: Array<() => void> = [];
  private readonly warnings: string[] = [];
  private readonly written: string[] = [];

  execute(run: string, target: string, allowFlagged: boolean, stateDir?: string, allowVerifyDirty = false, sandbox?: string): Applied {
    const { releases, warnings } = this;
    let result: Applied;
    try {
      if (stateDir !== undefined) {
        releases.push(lock(stateDir, realPath(target) ?? target, target, warnings, "apply"));
        releases.push(lock(stateDir, realPath(run) ?? run, run, warnings, "apply"));
      }
      result = this.applyLocked(run, target, allowFlagged, allowVerifyDirty, stateDir ?? dirname(dirname(run)), sandbox);
    } catch (error) {
      result = { code: 2, written: [], message: `${text(error)}; nothing was written` };
    }
    const stuck: string[] = [];
    for (const release of releases.reverse()) {
      try {
        release();
      } catch (error) {
        stuck.push(text(error));
      }
    }
    const notes = [
      ...(stuck.length === 0 ? [] : [`warning: a lock could not be released: ${stuck.join("; ")}`]),
      ...(warnings.length === 0 ? [] : [`warning: lock cleanup left files behind: ${warnings.join("; ")}`]),
    ];
    return notes.length === 0 ? result : { ...result, message: `${result.message}\n${notes.join("\n")}` };
  }

  private applyLocked(run: string, target: string, allowFlagged: boolean, allowVerifyDirty: boolean, stateDir: string, sandbox?: string): Applied {
    let plan: Plan;
    try {
      plan = preflight(run, target, allowFlagged, allowVerifyDirty);
    } catch (error) {
      return { code: 2, written: [], message: `${text(error)}; nothing was written` };
    }
    let guard: ApplyGuard;
    try {
      guard = new ApplyGuard(target);
      for (const change of plan.writes) guard.pinExistingAncestors(change.path);
      for (const change of plan.deletes) guard.pinExistingAncestors(change.path);
    } catch (error) {
      return { code: 2, written: [], message: `${text(error)}; nothing was written` };
    }
    const ignored = skipped(run);
    const { written } = this;
    try {
      writeLifecycle(run, "applying");
    } catch (error) {
      return { code: 2, written: [], message: `could not record applying lifecycle state: ${text(error)}; nothing was written` };
    }
    try {
      const rescueDir = join(run, "rescue");
      const markWritten = (p: string): void => {
        if (!written.includes(p)) written.push(p);
      };
      for (const change of plan.writes) {
        put(guard, change, plan.blobs, plan.hash, written, rescueDir, () => markWritten(change.path));
      }
      for (const change of plan.deletes) {
        remove(guard, change, plan.hash, written, rescueDir, () => markWritten(change.path));
      }
    } catch (error) {
      let lcNote = "";
      try {
        if (IS_WIN32 && written.length === 0) {
          writeLifecycle(run, "finalized");
        } else {
          writeLifecycle(run, "partial", text(error));
        }
      } catch (lcErr) { lcNote = `\nwarning: could not update lifecycle.json to partial: ${text(lcErr)}`; }
      return { code: 1, written, message: `failed part-way: ${text(error)}\nthe run is kept: ${run}\nwritten so far in ${target}:${written.length === 0 ? " nothing" : listing(written)}${lcNote}` };
    }
    try {
      writeLifecycle(run, "applied");
    } catch (error) {
      return {
        code: 1,
        written,
        message: `applied to ${target}, but could not update lifecycle.json to applied: ${text(error)}\nthe run is kept for manual recovery: ${run}\nwritten in ${target}:${written.length === 0 ? " nothing" : listing(written)}`,
      };
    }
    let left: string[];
    try {
      left = removeRunInHelperSandboxSync(run, stateDir, "copies", sandbox);
    } catch (error) {
      left = [`${run} (base/work cleanup failed: ${text(error)})`];
    }
    const warning = left.length === 0 ? "" : `\nwarning: the change is applied, but these could not be removed from the run folder (remove them by hand; chflags nouchg first if one is locked):${listing(left)}`;
    const verifyNote = plan.verifyPatch === undefined ? "" : `\nverify.patch was NOT applied (patch A only): ${plan.verifyPatch}`;
    return { code: 0, written, message: `applied to ${target}:${written.length === 0 ? " nothing to change" : listing(written)}${ignored}${verifyNote}${warning}` };
  }
}

export function applyRun(run: string, target: string, allowFlagged: boolean, stateDir?: string, allowVerifyDirty = false, sandbox?: string): Applied {
  return new ApplyTransaction().execute(run, target, allowFlagged, stateDir, allowVerifyDirty, sandbox);
}

export function applyNamed(stateDir: string, arg: string, cwd: string, allowFlagged: boolean, allowVerifyDirty = false, sandbox?: string): Applied {
  let run: string;
  let target: unknown;
  try {
    run = resolveRun(stateDir, arg, cwd);
    const info = inspectLock(stateDir, realPath(run) ?? run);
    if (info.held && info.alive && info.kind === "worker") {
      return { code: 2, written: [], message: `a worker run is active for ${run} (its lock is ${info.path}); nothing was written` };
    }
    target = readRecord(run, {
      promoteStaged: false,
      allowUnfinalizedDead: !info.held || !info.alive,
    }).target;
  } catch (error) {
    return { code: 2, written: [], message: text(error) };
  }
  if (!isAbsCleanPath(target)) return { code: 2, written: [], message: `${run}/result.json names no folder to apply to` };
  if (overlapsPi(target, cwd)) return { code: 2, written: [], message: `${target} overlaps ~/.pi; nothing was written` };
  const targetCan = canonicalPath(target, cwd);
  for (const prot of protectedPaths(stateDir, cwd)) {
    if (pathsOverlap(targetCan, canonicalPath(prot, cwd))) return { code: 2, written: [], message: `${target} overlaps protected path (${prot}); nothing was written` };
  }
  return applyRun(run, target, allowFlagged, stateDir, allowVerifyDirty, sandbox);
}
