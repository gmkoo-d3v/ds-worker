import { dirname, join } from "node:path";
import { canonicalPath, overlapsPi, pathsOverlap, protectedPaths } from "../config/config.mjs";
import { IS_WIN32, isAbsCleanPath, realPath } from "../platform/io.mjs";
import { removeRunInHelperSandboxSync } from "../hands/hands.mjs";
import { text } from "./apply-common.mjs";
import { inspectLock, lock } from "./apply-lock.mjs";
import { writeLifecycle } from "./apply-lifecycle.mjs";
import { readRecord, resolveRun } from "./apply-record.mjs";
import { preflight } from "./apply-preflight.mjs";
import { ApplyGuard } from "./apply-guard.mjs";
import { put, remove } from "./apply-ops.mjs";
export { LockHeldError, parsePid, inspectLock, lock, alive, isProcessAliveNonZombie, } from "./apply-lock.mjs";
export { writeLifecycle, readLifecycleDetailed, readLifecycle, } from "./apply-lifecycle.mjs";
export { RECORD_MAX_BYTES, STAGED_RESULT_FILENAME, parseTimestampedRunRole, matchesExpectedRun, readJsonResultFile, isValidStagedResultV2, readValidStagedResult, promoteStagedResultFile, resolveRun, } from "./apply-record.mjs";
function listing(paths) {
    return paths.map((path) => `\n  ${path}`).join("");
}
function skipped(run) {
    let ignored;
    try {
        ignored = readRecord(run).ignored;
    }
    catch {
        return "";
    }
    if (!Array.isArray(ignored) || ignored.length === 0)
        return "";
    return `\nnot applied, because the user's ignore rules match them (the run's ignored):${listing(ignored.map(String))}`;
}
class ApplyTransaction {
    releases = [];
    warnings = [];
    written = [];
    execute(run, target, allowFlagged, stateDir, allowVerifyDirty = false, sandbox) {
        const { releases, warnings } = this;
        let result;
        try {
            if (stateDir !== undefined) {
                releases.push(lock(stateDir, realPath(target) ?? target, target, warnings, "apply"));
                releases.push(lock(stateDir, realPath(run) ?? run, run, warnings, "apply"));
            }
            result = this.applyLocked(run, target, allowFlagged, allowVerifyDirty, stateDir ?? dirname(dirname(run)), sandbox);
        }
        catch (error) {
            result = { code: 2, written: [], message: `${text(error)}; nothing was written` };
        }
        const stuck = [];
        for (const release of releases.reverse()) {
            try {
                release();
            }
            catch (error) {
                stuck.push(text(error));
            }
        }
        const notes = [
            ...(stuck.length === 0 ? [] : [`warning: a lock could not be released: ${stuck.join("; ")}`]),
            ...(warnings.length === 0 ? [] : [`warning: lock cleanup left files behind: ${warnings.join("; ")}`]),
        ];
        return notes.length === 0 ? result : { ...result, message: `${result.message}\n${notes.join("\n")}` };
    }
    applyLocked(run, target, allowFlagged, allowVerifyDirty, stateDir, sandbox) {
        let plan;
        try {
            plan = preflight(run, target, allowFlagged, allowVerifyDirty);
        }
        catch (error) {
            return { code: 2, written: [], message: `${text(error)}; nothing was written` };
        }
        let guard;
        try {
            guard = new ApplyGuard(target);
            for (const change of plan.writes)
                guard.pinExistingAncestors(change.path);
            for (const change of plan.deletes)
                guard.pinExistingAncestors(change.path);
        }
        catch (error) {
            return { code: 2, written: [], message: `${text(error)}; nothing was written` };
        }
        const ignored = skipped(run);
        const { written } = this;
        try {
            writeLifecycle(run, "applying");
        }
        catch (error) {
            return { code: 2, written: [], message: `could not record applying lifecycle state: ${text(error)}; nothing was written` };
        }
        try {
            const rescueDir = join(run, "rescue");
            const markWritten = (p) => {
                if (!written.includes(p))
                    written.push(p);
            };
            for (const change of plan.writes) {
                put(guard, change, plan.blobs, plan.hash, written, rescueDir, () => markWritten(change.path));
            }
            for (const change of plan.deletes) {
                remove(guard, change, plan.hash, written, rescueDir, () => markWritten(change.path));
            }
        }
        catch (error) {
            let lcNote = "";
            try {
                if (IS_WIN32 && written.length === 0) {
                    writeLifecycle(run, "finalized");
                }
                else {
                    writeLifecycle(run, "partial", text(error));
                }
            }
            catch (lcErr) {
                lcNote = `\nwarning: could not update lifecycle.json to partial: ${text(lcErr)}`;
            }
            return { code: 1, written, message: `failed part-way: ${text(error)}\nthe run is kept: ${run}\nwritten so far in ${target}:${written.length === 0 ? " nothing" : listing(written)}${lcNote}` };
        }
        try {
            writeLifecycle(run, "applied");
        }
        catch (error) {
            return {
                code: 1,
                written,
                message: `applied to ${target}, but could not update lifecycle.json to applied: ${text(error)}\nthe run is kept for manual recovery: ${run}\nwritten in ${target}:${written.length === 0 ? " nothing" : listing(written)}`,
            };
        }
        let left;
        try {
            left = removeRunInHelperSandboxSync(run, stateDir, "copies", sandbox);
        }
        catch (error) {
            left = [`${run} (base/work cleanup failed: ${text(error)})`];
        }
        const warning = left.length === 0 ? "" : `\nwarning: the change is applied, but these could not be removed from the run folder (remove them by hand; chflags nouchg first if one is locked):${listing(left)}`;
        const verifyNote = plan.verifyPatch === undefined ? "" : `\nverify.patch was NOT applied (patch A only): ${plan.verifyPatch}`;
        return { code: 0, written, message: `applied to ${target}:${written.length === 0 ? " nothing to change" : listing(written)}${ignored}${verifyNote}${warning}` };
    }
}
export function applyRun(run, target, allowFlagged, stateDir, allowVerifyDirty = false, sandbox) {
    return new ApplyTransaction().execute(run, target, allowFlagged, stateDir, allowVerifyDirty, sandbox);
}
export function applyNamed(stateDir, arg, cwd, allowFlagged, allowVerifyDirty = false, sandbox) {
    let run;
    let target;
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
    }
    catch (error) {
        return { code: 2, written: [], message: text(error) };
    }
    if (!isAbsCleanPath(target))
        return { code: 2, written: [], message: `${run}/result.json names no folder to apply to` };
    if (overlapsPi(target, cwd))
        return { code: 2, written: [], message: `${target} overlaps ~/.pi; nothing was written` };
    const targetCan = canonicalPath(target, cwd);
    for (const prot of protectedPaths(stateDir, cwd)) {
        if (pathsOverlap(targetCan, canonicalPath(prot, cwd)))
            return { code: 2, written: [], message: `${target} overlaps protected path (${prot}); nothing was written` };
    }
    return applyRun(run, target, allowFlagged, stateDir, allowVerifyDirty, sandbox);
}
