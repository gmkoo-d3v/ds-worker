import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { LockHeldError, inspectLock, lock, promoteStagedResultFile, readJsonResultFile, readLifecycleDetailed, writeLifecycle, } from "../apply/apply.mjs";
import { parseDetachedRoleFromRunId, readDetachedMetaDetailed, updateDetachedCompleted, } from "./detach-meta.mjs";
import { RESULT_MAX_BYTES, isValidDetachedResultV2, isValidResultV2Schema } from "./detach-result-format.mjs";
export function finalizeLifecycleUnderLock(runDir, allowMissing, note) {
    const stateDir = dirname(dirname(runDir));
    let lockKey;
    try {
        lockKey = realpathSync(runDir);
    }
    catch {
        lockKey = runDir;
    }
    let release;
    try {
        release = lock(stateDir, lockKey, runDir, [], "apply");
    }
    catch (err) {
        if (err instanceof LockHeldError) {
            return { ok: false, busy: true };
        }
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    let outcome = { ok: true };
    try {
        const cur = readLifecycleDetailed(runDir);
        if (cur.status === "read_error") {
            outcome = { ok: false, error: cur.error };
        }
        else if ((cur.status === "ok" && cur.record.state === "active")
            || (allowMissing && cur.status === "absent")) {
            try {
                writeLifecycle(runDir, "finalized", note);
            }
            catch (err) {
                outcome = { ok: false, error: err instanceof Error ? err.message : String(err) };
            }
        }
    }
    finally {
        try {
            release();
        }
        catch (err) {
            if (outcome.ok)
                outcome = { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
    }
    return outcome;
}
export function readOrPromoteFinalizedResultDetailed(runDir, run, allowUnfinalizedDead = false, opts) {
    const direct = readJsonResultFile(join(runDir, "result.json"), RESULT_MAX_BYTES, run, true);
    const metaRes = readDetachedMetaDetailed(runDir, run);
    if (metaRes.status === "read_error") {
        return { status: "publish_error", error: `detached.json could not be read: ${metaRes.error}` };
    }
    if (metaRes.status === "invalid") {
        return { status: "publish_error", error: `detached.json is invalid or mismatched: ${metaRes.error}` };
    }
    const meta = metaRes.status === "ok" ? metaRes.meta : null;
    const expectedRole = meta?.role ?? parseDetachedRoleFromRunId(run);
    const lcRes = readLifecycleDetailed(runDir);
    if (lcRes.status === "read_error") {
        return { status: "publish_error", error: lcRes.error };
    }
    const lc = lcRes.status === "ok" ? lcRes.record : null;
    const finalizeLifecycleHere = (allowMissing) => {
        if (opts?.lockHeld === true) {
            const cur = readLifecycleDetailed(runDir);
            if (cur.status === "read_error")
                return { ok: false, error: cur.error };
            if ((cur.status === "ok" && cur.record.state === "active")
                || (allowMissing && cur.status === "absent")) {
                try {
                    writeLifecycle(runDir, "finalized");
                }
                catch (err) {
                    return { ok: false, error: err instanceof Error ? err.message : String(err) };
                }
            }
            return { ok: true };
        }
        return finalizeLifecycleUnderLock(runDir, allowMissing);
    };
    if (direct.readError !== undefined) {
        return { status: "publish_error", error: direct.readError };
    }
    if (direct.result !== null) {
        if (!isValidResultV2Schema(direct.result.data)) {
            return { status: "publish_error", error: "result.json failed schema validation" };
        }
        if (!isValidDetachedResultV2(direct.result.data, run, expectedRole)) {
            return { status: "publish_error", error: "result.json is invalid or mismatched" };
        }
        if (lc !== null && lc.state === "active") {
            if (!allowUnfinalizedDead && meta?.state !== "completed") {
                return { status: "absent" };
            }
            const fin = finalizeLifecycleHere(false);
            if (!fin.ok) {
                if ("busy" in fin) {
                    let lockKey;
                    try {
                        lockKey = realpathSync(runDir);
                    }
                    catch {
                        lockKey = runDir;
                    }
                    const lockInfo = inspectLock(dirname(dirname(runDir)), lockKey);
                    if (lockInfo.held
                        && lockInfo.alive
                        && (lockInfo.kind === "worker" || lockInfo.kind === "reader")) {
                        return { status: "absent" };
                    }
                }
                else {
                    return { status: "publish_error", error: fin.error };
                }
            }
        }
        if (meta !== null
            && meta.state !== "completed"
            && (allowUnfinalizedDead || lcRes.status === "absent" || (lc !== null && lc.state !== "active"))) {
            const outcome = typeof direct.result.data.outcome === "string" ? direct.result.data.outcome : "UNKNOWN";
            const verdict = (typeof direct.result.data.verdict === "string" ? direct.result.data.verdict : null);
            const exit = typeof direct.result.data.exit === "number" && Number.isInteger(direct.result.data.exit)
                ? direct.result.data.exit
                : 1;
            try {
                updateDetachedCompleted(runDir, { exit, outcome, verdict });
            }
            catch { }
        }
        return { status: "ok", result: direct.result };
    }
    if (direct.exists && direct.result === null) {
        return { status: "publish_error", error: "result.json is invalid or mismatched" };
    }
    const canPromote = allowUnfinalizedDead
        || meta?.state === "completed"
        || lc?.state === "finalized";
    if (!canPromote)
        return { status: "absent" };
    const expectedRun = meta?.run ?? run;
    if (expectedRun !== run)
        return { status: "absent" };
    const promoted = promoteStagedResultFile(runDir, expectedRun, expectedRole);
    if (promoted.status !== "ok")
        return promoted;
    if (!isValidDetachedResultV2(promoted.result.data, run, expectedRole)) {
        return { status: "publish_error", error: "result.json is invalid or mismatched" };
    }
    if (lcRes.status === "absent" || (lc !== null && lc.state === "active")) {
        const fin = finalizeLifecycleHere(true);
        if (!fin.ok && (opts?.lockHeld === true || !("busy" in fin))) {
            return { status: "publish_error", error: "error" in fin ? fin.error : "run lock busy" };
        }
    }
    if (meta !== null && meta.state !== "completed") {
        const outcome = typeof promoted.result.data.outcome === "string" ? promoted.result.data.outcome : "UNKNOWN";
        const verdict = (typeof promoted.result.data.verdict === "string" ? promoted.result.data.verdict : null);
        const exit = typeof promoted.result.data.exit === "number" && Number.isInteger(promoted.result.data.exit)
            ? promoted.result.data.exit
            : 1;
        try {
            updateDetachedCompleted(runDir, { exit, outcome, verdict });
        }
        catch { }
    }
    return promoted;
}
export function readOrPromoteFinalizedResult(runDir, run, allowUnfinalizedDead = false) {
    const res = readOrPromoteFinalizedResultDetailed(runDir, run, allowUnfinalizedDead);
    return res.status === "ok" ? res.result : null;
}
export function readResultFile(runDir) {
    return readOrPromoteFinalizedResult(runDir, basename(runDir), false);
}
