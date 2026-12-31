import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { LockHeldError, lock, readJsonResultFile, readLifecycleDetailed, writeLifecycle } from "../apply/apply.mjs";
import { formatJsonRedacted } from "./detach-command.mjs";
import { readDetachedMeta, updateDetachedCompleted } from "./detach-meta.mjs";
import { readStderrLines } from "./detach-progress.mjs";
import { writeResultFileAtomicExclusive } from "./detach-result-files.mjs";
import { RESULT_MAX_BYTES } from "./detach-result-format.mjs";
import { finalizeLifecycleUnderLock, readOrPromoteFinalizedResultDetailed, } from "./detach-result-lifecycle.mjs";
import { createRunResultReader, hasLiveRunLock } from "./detach-runtime.mjs";
function isCancelledOutcome(data) {
    return data.outcome === "INTERRUPTED" || data.execution === "cancelled";
}
class DetachedCancelSession {
    stateDir;
    runDir;
    run;
    env;
    json;
    out;
    redact;
    readCancelResult;
    constructor(stateDir, runDir, run, env, json, out, redact) {
        this.stateDir = stateDir;
        this.runDir = runDir;
        this.run = run;
        this.env = env;
        this.json = json;
        this.out = out;
        this.redact = redact;
        this.readCancelResult = createRunResultReader(stateDir, runDir, run, env);
    }
    emitAlreadyCompleted = (resObj, opts) => {
        const { run, runDir, json, out, redact } = this;
        const outcome = typeof resObj.data.outcome === "string" ? resObj.data.outcome : "UNKNOWN";
        const verdict = (typeof resObj.data.verdict === "string" ? resObj.data.verdict : null);
        const exit = typeof resObj.data.exit === "number" && Number.isInteger(resObj.data.exit)
            ? resObj.data.exit
            : 0;
        try {
            const curMeta = readDetachedMeta(runDir);
            if (curMeta !== null && curMeta.state !== "completed") {
                updateDetachedCompleted(runDir, { exit, outcome, verdict });
            }
        }
        catch { }
        if (json) {
            out.write(formatJsonRedacted({
                schema_version: 2,
                run,
                state: "completed",
                already_completed: true,
                signalled: opts.signalled,
                stopped: false,
                ...(opts.pid !== undefined ? { pid: opts.pid } : {}),
                outcome,
                verdict,
                exit,
                ...(opts.stderrTail !== undefined ? { stderr_tail: opts.stderrTail } : {}),
                result_path: join(runDir, "result.json"),
            }, redact));
        }
        else {
            out.write(redact(`run=${run} already completed (outcome=${outcome} exit=${exit})\n`));
        }
        return 0;
    };
    emitPublishError = (errMsg, opts) => {
        const { run, json, out, redact } = this;
        if (json) {
            out.write(formatJsonRedacted({
                schema_version: 2,
                run,
                state: "error",
                signalled: opts.signalled,
                ...(opts.stopped !== undefined ? { stopped: opts.stopped } : {}),
                ...(opts.pid !== undefined ? { pid: opts.pid } : {}),
                error: `cancel: failed to publish staged result.json: ${errMsg}`,
                ...(opts.stderrTail !== undefined ? { stderr_tail: opts.stderrTail } : {}),
            }, redact));
        }
        else {
            out.write(redact(`run=${run} failed to publish staged result.json: ${errMsg}\n`));
        }
        return 1;
    };
    emitPostSignalResult = (resObj, currentIdentity, effectiveMeta) => {
        const { run, runDir, json, out, redact } = this;
        const pid = effectiveMeta.pid;
        const { lines } = readStderrLines(runDir, effectiveMeta, redact);
        if (!isCancelledOutcome(resObj.data)) {
            return this.emitAlreadyCompleted(resObj, { signalled: true, pid, stderrTail: lines });
        }
        const outcome = typeof resObj.data.outcome === "string" ? resObj.data.outcome : "INTERRUPTED";
        const verdict = (typeof resObj.data.verdict === "string" ? resObj.data.verdict : null);
        const exit = typeof resObj.data.exit === "number" && Number.isInteger(resObj.data.exit)
            ? resObj.data.exit
            : 130;
        try {
            const curMeta = readDetachedMeta(runDir);
            if (curMeta === null || curMeta.state !== "completed") {
                updateDetachedCompleted(runDir, { exit, outcome, verdict });
            }
        }
        catch { }
        const confirmedStopped = currentIdentity === "dead" || currentIdentity === "mismatch";
        if (json) {
            out.write(formatJsonRedacted({
                schema_version: 2,
                run,
                state: "cancelled",
                signalled: true,
                stopped: confirmedStopped,
                pid,
                outcome,
                verdict,
                exit,
                stderr_tail: lines,
                result_path: join(runDir, "result.json"),
            }, redact));
        }
        else {
            out.write(redact(`run=${run} cancelled (pid=${pid} outcome=${outcome} exit=${exit})\n`));
        }
        return 0;
    };
    publishStopped(effectiveMeta, postIdentity, escalatedToSigkill, lines) {
        const { stateDir, runDir, run, env, json, out, redact, readCancelResult, emitPublishError, emitPostSignalResult } = this;
        const pid = effectiveMeta.pid;
        const racedBeforeFallback = readCancelResult(true);
        if (racedBeforeFallback.status === "ok") {
            return emitPostSignalResult(racedBeforeFallback.result, postIdentity, effectiveMeta);
        }
        if (racedBeforeFallback.status === "publish_error") {
            return emitPublishError(racedBeforeFallback.error, { signalled: true, stopped: true, pid, stderrTail: lines });
        }
        const resultPath = join(runDir, "result.json");
        const cancelledRecord = cancelledResult(run, runDir, effectiveMeta, escalatedToSigkill);
        let createdFallbackResult = false;
        let writeError = null;
        let lockKey;
        try {
            lockKey = realpathSync(runDir);
        }
        catch {
            lockKey = runDir;
        }
        let releaseFallbackLock = null;
        try {
            releaseFallbackLock = lock(stateDir, lockKey, runDir, [], "apply");
        }
        catch (err) {
            if (!(err instanceof LockHeldError)) {
                writeError = err;
            }
            else {
                const racedWhileLocked = readCancelResult(true);
                if (racedWhileLocked.status === "ok") {
                    return emitPostSignalResult(racedWhileLocked.result, postIdentity, effectiveMeta);
                }
                if (racedWhileLocked.status === "publish_error") {
                    return emitPublishError(racedWhileLocked.error, { signalled: true, stopped: true, pid, stderrTail: lines });
                }
                writeError = err;
            }
        }
        let racedInside = null;
        if (releaseFallbackLock !== null) {
            try {
                const raced = hasLiveRunLock(stateDir, runDir, env)
                    ? readCancelResult(true)
                    : readOrPromoteFinalizedResultDetailed(runDir, run, true, { lockHeld: true });
                if (raced.status !== "absent") {
                    racedInside = raced;
                }
                else {
                    const curLc = readLifecycleDetailed(runDir);
                    if (curLc.status === "read_error")
                        throw new Error(curLc.error);
                    if (curLc.status === "ok"
                        && (curLc.record.state === "applied"
                            || curLc.record.state === "partial"
                            || curLc.record.state === "applying")) {
                        throw new Error(`cannot synthesize cancel result for lifecycle state '${curLc.record.state}'`);
                    }
                    createdFallbackResult = writeResultFileAtomicExclusive(runDir, cancelledRecord, redact);
                    if (createdFallbackResult
                        && (curLc.status === "absent" || (curLc.status === "ok" && curLc.record.state === "active"))) {
                        writeLifecycle(runDir, "finalized");
                    }
                }
            }
            catch (err) {
                writeError = err;
            }
            finally {
                try {
                    releaseFallbackLock();
                }
                catch (relErr) {
                    if (writeError === null)
                        writeError = relErr;
                }
            }
        }
        if (writeError === null && racedInside !== null) {
            if (racedInside.status === "ok") {
                return emitPostSignalResult(racedInside.result, postIdentity, effectiveMeta);
            }
            if (racedInside.status === "publish_error") {
                return emitPublishError(racedInside.error, { signalled: true, stopped: true, pid, stderrTail: lines });
            }
        }
        if (!createdFallbackResult && writeError === null) {
            const racedWinner = readCancelResult(true);
            if (racedWinner.status === "ok") {
                const fin = finalizeLifecycleUnderLock(runDir, false);
                if (!fin.ok && !("busy" in fin)) {
                    return emitPublishError(fin.error, { signalled: true, stopped: true, pid, stderrTail: lines });
                }
                return emitPostSignalResult(racedWinner.result, postIdentity, effectiveMeta);
            }
            if (racedWinner.status === "publish_error") {
                return emitPublishError(racedWinner.error, { signalled: true, stopped: true, pid, stderrTail: lines });
            }
        }
        const confirmedResult = readJsonResultFile(resultPath, RESULT_MAX_BYTES, run, true).result;
        if (confirmedResult === null || writeError !== null) {
            const errMsg = writeError instanceof Error
                ? writeError.message
                : (writeError !== null ? String(writeError) : "could not confirm result.json on disk");
            if (json) {
                out.write(formatJsonRedacted({
                    schema_version: 2,
                    run,
                    state: "error",
                    signalled: true,
                    stopped: true,
                    pid,
                    error: `cancel: failed to write synthetic result.json: ${errMsg}`,
                    stderr_tail: lines,
                }, redact));
            }
            else {
                out.write(redact(`run=${run} stopped (pid=${pid}) but failed to write result.json: ${errMsg}\n`));
            }
            return 1;
        }
        if (!isCancelledOutcome(confirmedResult.data)) {
            const fin = finalizeLifecycleUnderLock(runDir, false);
            if (!fin.ok && !("busy" in fin)) {
                return emitPublishError(fin.error, { signalled: true, stopped: true, pid, stderrTail: lines });
            }
            return emitPostSignalResult(confirmedResult, postIdentity, effectiveMeta);
        }
        try {
            updateDetachedCompleted(runDir, { exit: 130, outcome: "INTERRUPTED", verdict: null });
        }
        catch { }
        if (json) {
            out.write(formatJsonRedacted({
                schema_version: 2,
                run,
                state: "cancelled",
                signalled: true,
                stopped: true,
                pid,
                outcome: "INTERRUPTED",
                verdict: null,
                exit: 130,
                ...(escalatedToSigkill ? { escalated_sigkill: true } : {}),
                stderr_tail: lines,
                result_path: resultPath,
            }, redact));
        }
        else {
            out.write(redact(`run=${run} cancelled (pid=${pid} outcome=INTERRUPTED exit=130)\n`));
        }
        return 0;
    }
}
export function createCancelSession(stateDir, runDir, run, env, json, out, redact) {
    return new DetachedCancelSession(stateDir, runDir, run, env, json, out, redact);
}
function cancelledResult(run, runDir, effectiveMeta, escalatedToSigkill) {
    return {
        schema_version: 2,
        role: effectiveMeta.role,
        outcome: "INTERRUPTED",
        execution: "cancelled",
        verdict: null,
        exit: 130,
        status: "failed",
        agent: effectiveMeta.role === "worker" ? "ds-worker-v3" : `ds-${effectiveMeta.role}-v3`,
        model: null,
        dir: effectiveMeta.dir,
        work_dir: null,
        run,
        session: null,
        tools: [],
        tokens: { total: 0 },
        text: "",
        errors: [escalatedToSigkill ? "cancelled via SIGTERM (escalated to SIGKILL)" : "cancelled via SIGTERM"],
        sweep_ok: true,
        survivors: [],
        changed_files: null,
        excluded: null,
        flagged: null,
        ignored: null,
        patch: null,
        patch_sha256: null,
        raw_log: join(runDir, "raw.json"),
        stderr_log: join(runDir, "stderr.log"),
        verify: null,
        verify_changes: null,
        sandbox: "none",
        ...(effectiveMeta.role === "worker"
            ? {
                target: resolve(effectiveMeta.dir || "/"),
                prefix: "",
                base_tree: null,
                work_tree: null,
            }
            : {}),
    };
}
export function publishStoppedResult(session, effectiveMeta, postIdentity, escalatedToSigkill, lines) {
    return session.publishStopped(effectiveMeta, postIdentity, escalatedToSigkill, lines);
}
