import { IS_WIN32 } from "../platform/io.mjs";
import { join } from "node:path";
import { inspectLock, isProcessAliveNonZombie, readLifecycle } from "../apply/apply.mjs";
import { createCancelSession, publishStoppedResult } from "./detach-cancel-result.mjs";
import { buildSubcommandRedactor, formatJsonRedacted, parseRunArgs } from "./detach-command.mjs";
import { parseDetachedRoleFromRunId, readDetachedMeta, readDetachedMetaDetailed } from "./detach-meta.mjs";
import { verifyDetachedProcessIdentity } from "./detach-process.mjs";
import { readStderrLines } from "./detach-progress.mjs";
import { readOrPromoteFinalizedResultDetailed } from "./detach-result-lifecycle.mjs";
import { DetachRefusalError, resolveDetachedRunDir } from "./detach-runs.mjs";
import { MAX_PID, finalizeDeadActiveLifecycle, hasLiveRunLock, signalDetachedProcess, requestDetachedCancel, } from "./detach-runtime.mjs";
export const CANCEL_WAIT_MS = 3000;
export const CANCEL_KILL_WAIT_MS = 2000;
const STARTING_CANCEL_WAIT_MS = 500;
const NON_WORKER_RESULT_ROLES = new Set(["explorer", "reviewer", "critic", "direct"]);
function recoverCancelTarget(session) {
    const { stateDir, runDir, run, env, emitAlreadyCompleted, emitPublishError } = session;
    const lockInfo = inspectLock(stateDir, runDir, env);
    if (lockInfo.held
        && lockInfo.alive
        && lockInfo.pid !== null
        && lockInfo.pid > 1
        && (lockInfo.kind === "worker" || lockInfo.kind === "reader")
        && verifyDetachedProcessIdentity(stateDir, runDir, { pid: lockInfo.pid, run }, env) === "match") {
        const inferredRole = lockInfo.kind === "worker"
            ? "worker"
            : parseDetachedRoleFromRunId(run);
        if (inferredRole === null || (lockInfo.kind === "reader" && !NON_WORKER_RESULT_ROLES.has(inferredRole))) {
            throw new DetachRefusalError(`cancel: run '${run}' has no detached.json metadata and role cannot be recovered`, 2);
        }
        return {
            schema_version: 1,
            run,
            role: inferredRole,
            pid: lockInfo.pid,
            started_at: readLifecycle(runDir)?.updated_at ?? new Date().toISOString(),
            state: "running",
            dir: "",
            fail_on_verdict: false,
            json_mode: false,
            result_path: join(runDir, "result.json"),
            stdout_log: join(runDir, "detached.stdout.log"),
            stderr_log: join(runDir, "detached.stderr.log"),
        };
    }
    else {
        const lc = readLifecycle(runDir);
        if (!hasLiveRunLock(stateDir, runDir, env)
            && lc !== null
            && (lc.state === "finalized" || (lc.state === "active" && !isProcessAliveNonZombie(lc.pid, env)))) {
            const recovered = readOrPromoteFinalizedResultDetailed(runDir, run, true);
            if (recovered.status === "ok") {
                return emitAlreadyCompleted(recovered.result, { signalled: false });
            }
            if (recovered.status === "publish_error") {
                return emitPublishError(recovered.error, { signalled: false });
            }
        }
        throw new DetachRefusalError(`cancel: run '${run}' has no detached.json metadata`, 2);
    }
}
function readStartingTarget(session, meta) {
    const { stateDir, runDir, env } = session;
    const freshMeta = readDetachedMeta(runDir);
    if (freshMeta !== null && freshMeta.pid > 1)
        return freshMeta;
    const lockInfo = inspectLock(stateDir, runDir, env);
    if (lockInfo.held
        && lockInfo.alive
        && lockInfo.pid !== null
        && lockInfo.pid > 1
        && (lockInfo.kind === "worker" || lockInfo.kind === "reader")) {
        return { ...meta, pid: lockInfo.pid };
    }
    return null;
}
function pollStartingRun(session, effectiveMeta, startDeadline) {
    const { runDir, run, env, json, out, redact, readCancelResult, emitAlreadyCompleted, emitPublishError } = session;
    const racedRes = readCancelResult(false);
    if (racedRes.status === "ok") {
        return emitAlreadyCompleted(racedRes.result, { signalled: false });
    }
    if (racedRes.status === "publish_error") {
        return emitPublishError(racedRes.error, { signalled: false });
    }
    const target = readStartingTarget(session, effectiveMeta);
    if (target !== null)
        return target;
    const lc = readLifecycle(runDir);
    const launcherAlive = lc !== null && lc.state === "active" && lc.pid > 1 && isProcessAliveNonZombie(lc.pid, env);
    if (launcherAlive && Date.now() < startDeadline)
        return null;
    if (!launcherAlive) {
        const rechecked = readStartingTarget(session, effectiveMeta);
        if (rechecked !== null)
            return rechecked;
        const deadStartRes = readCancelResult(true);
        if (deadStartRes.status === "ok") {
            return emitAlreadyCompleted(deadStartRes.result, { signalled: false });
        }
        if (deadStartRes.status === "publish_error") {
            return emitPublishError(deadStartRes.error, { signalled: false });
        }
        const { lines } = readStderrLines(runDir, effectiveMeta, redact);
        finalizeDeadActiveLifecycle(runDir);
        if (json) {
            out.write(formatJsonRedacted({
                schema_version: 2,
                run,
                state: "crashed",
                signalled: false,
                pid: null,
                stderr_tail: lines,
            }, redact));
        }
        else {
            out.write(redact(`run=${run} is not running (launcher exited before starting worker)\n`));
        }
        return 1;
    }
    const { lines } = readStderrLines(runDir, effectiveMeta, redact);
    if (json) {
        out.write(formatJsonRedacted({
            schema_version: 2,
            run,
            state: "starting",
            signalled: false,
            stopped: false,
            pid: 0,
            stderr_tail: lines,
        }, redact));
    }
    else {
        out.write(redact(`run=${run} is still starting (no worker PID recorded yet)\n`));
    }
    return 1;
}
function handleUnmatchedProcess(session, effectiveMeta, identity) {
    const { runDir, run, json, out, redact, readCancelResult, emitAlreadyCompleted, emitPublishError } = session;
    const pid = effectiveMeta.pid;
    const deadOrMismatch = identity === "dead" || identity === "mismatch";
    const lateResult = readCancelResult(deadOrMismatch);
    if (lateResult.status === "ok") {
        return emitAlreadyCompleted(lateResult.result, { signalled: false, pid });
    }
    const { lines } = readStderrLines(runDir, effectiveMeta, redact);
    if (lateResult.status === "publish_error") {
        return emitPublishError(lateResult.error, { signalled: false, pid, stderrTail: lines });
    }
    if (identity === "unverified") {
        if (json) {
            out.write(formatJsonRedacted({
                schema_version: 2,
                run,
                state: "unverified",
                signalled: false,
                pid,
                pid_unverified: true,
                stderr_tail: lines,
            }, redact));
        }
        else {
            out.write(redact(`run=${run} refused to signal pid=${pid}: could not verify process identity (ps unavailable or denied)\n`));
        }
        return 1;
    }
    const pidMismatch = identity === "mismatch";
    finalizeDeadActiveLifecycle(runDir);
    if (json) {
        out.write(formatJsonRedacted({
            schema_version: 2,
            run,
            state: "crashed",
            signalled: false,
            pid,
            ...(pidMismatch ? { pid_mismatch: true } : {}),
            stderr_tail: lines,
        }, redact));
    }
    else if (pidMismatch) {
        out.write(redact(`run=${run} refused to signal pid=${pid}: process is not this detached ds-worker run (possible PID reuse)\n`));
    }
    else {
        out.write(redact(`run=${run} is not running (pid=${pid} already exited without result.json)\n`));
    }
    return 1;
}
function handleSignalResult(session, effectiveMeta, postIdentity, afterResult) {
    const { runDir, redact, emitPostSignalResult, emitPublishError } = session;
    const pid = effectiveMeta.pid;
    if (afterResult.status === "ok") {
        return emitPostSignalResult(afterResult.result, postIdentity, effectiveMeta);
    }
    if (afterResult.status === "publish_error") {
        const { lines } = readStderrLines(runDir, effectiveMeta, redact);
        const confirmedStopped = postIdentity === "dead" || postIdentity === "mismatch";
        return emitPublishError(afterResult.error, { signalled: true, stopped: confirmedStopped, pid, stderrTail: lines });
    }
    return null;
}
export async function runCancel(stateDir, args, ctx) {
    const { runArg, json } = parseRunArgs("cancel", args, ctx);
    const out = ctx.stdout ?? process.stdout;
    const env = ctx.env ?? process.env;
    const { run, runDir } = resolveDetachedRunDir(stateDir, runArg, ctx.cwd);
    const metaRes = readDetachedMetaDetailed(runDir, run);
    if (metaRes.status === 'read_error')
        throw new DetachRefusalError(`cancel: failed to read detached.json for run '${run}': ${metaRes.error}`, 1);
    if (metaRes.status === 'invalid')
        throw new DetachRefusalError(`cancel: run '${run}' has invalid or mismatched detached.json: ${metaRes.error}`, 2);
    const meta = metaRes.status === 'ok' ? metaRes.meta : null;
    const redact = buildSubcommandRedactor(ctx.snapshot, env, meta);
    const session = createCancelSession(stateDir, runDir, run, env, json, out, redact);
    const { readCancelResult, emitAlreadyCompleted, emitPublishError } = session;
    const existingResult = readCancelResult(false);
    if (existingResult.status === "ok") {
        return emitAlreadyCompleted(existingResult.result, { signalled: false });
    }
    if (existingResult.status === "publish_error") {
        return emitPublishError(existingResult.error, { signalled: false });
    }
    let effectiveMeta = meta;
    if (effectiveMeta === null) {
        const recovered = recoverCancelTarget(session);
        if (typeof recovered === "number")
            return recovered;
        effectiveMeta = recovered;
    }
    else if (effectiveMeta.state === "starting" && effectiveMeta.pid === 0) {
        const startDeadline = Date.now() + STARTING_CANCEL_WAIT_MS;
        for (;;) {
            const target = pollStartingRun(session, effectiveMeta, startDeadline);
            if (typeof target === "number")
                return target;
            if (target !== null) {
                effectiveMeta = target;
                break;
            }
            await new Promise((r) => setTimeout(r, 50));
        }
    }
    const pid = effectiveMeta.pid;
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid > MAX_PID) {
        throw new DetachRefusalError(`cancel: refusing invalid pid '${String(pid)}' for run '${run}'`, 2);
    }
    const identity = verifyDetachedProcessIdentity(stateDir, runDir, { ...effectiveMeta, run }, env);
    if (identity !== "match") {
        return handleUnmatchedProcess(session, effectiveMeta, identity);
    }
    if (IS_WIN32) {
        const until = performance.now() + CANCEL_WAIT_MS + 8500;
        let signalled = false;
        do {
            const ack = signalled || await requestDetachedCancel(runDir, run, pid, until);
            signalled = ack === true;
            await new Promise(resolve => setTimeout(resolve, 75));
            const state = verifyDetachedProcessIdentity(stateDir, runDir, { ...effectiveMeta, run }, env);
            if (!signalled) {
                if (state !== "match")
                    return handleUnmatchedProcess(session, effectiveMeta, state);
                const raced = readCancelResult(false);
                if (raced.status === "ok")
                    return emitAlreadyCompleted(raced.result, { signalled: false, pid });
                if (raced.status === "publish_error")
                    return emitPublishError(raced.error, { signalled: false, pid });
                if (ack === null)
                    break;
            }
            else if (state === "dead" || state === "mismatch") {
                const result = handleSignalResult(session, effectiveMeta, state, readCancelResult(true));
                if (result !== null)
                    return result;
                const { lines } = readStderrLines(runDir, effectiveMeta, redact);
                return publishStoppedResult(session, effectiveMeta, state, false, lines);
            }
        } while (performance.now() < until);
        out.write(json ? formatJsonRedacted({
            schema_version: 2, run, state: "unconfirmed", signalled, stopped: false, pid,
        }, redact) : redact("run=" + run + " cancellation unconfirmed via worker control endpoint\n"));
        return 1;
    }
    try {
        signalDetachedProcess(pid, "SIGTERM");
    }
    catch (error) {
        throw new DetachRefusalError(`cancel: could not signal pid ${pid}: ${error instanceof Error ? error.message : String(error)}`, 1);
    }
    const deadline = Date.now() + CANCEL_WAIT_MS;
    while (Date.now() < deadline) {
        if (verifyDetachedProcessIdentity(stateDir, runDir, { ...effectiveMeta, run }, env) !== "match")
            break;
        await new Promise((r) => setTimeout(r, 75));
    }
    let postIdentity = verifyDetachedProcessIdentity(stateDir, runDir, { ...effectiveMeta, run }, env);
    let afterResult = readCancelResult(postIdentity === "dead" || postIdentity === "mismatch");
    let escalatedToSigkill = false;
    let exit = handleSignalResult(session, effectiveMeta, postIdentity, afterResult);
    if (exit !== null)
        return exit;
    if (postIdentity === "match") {
        afterResult = readCancelResult(false);
        exit = handleSignalResult(session, effectiveMeta, postIdentity, afterResult);
        if (exit !== null)
            return exit;
        postIdentity = verifyDetachedProcessIdentity(stateDir, runDir, { ...effectiveMeta, run }, env);
        if (postIdentity === "match") {
            try {
                signalDetachedProcess(pid, "SIGKILL");
                escalatedToSigkill = true;
            }
            catch { }
            if (escalatedToSigkill) {
                const killDeadline = Date.now() + CANCEL_KILL_WAIT_MS;
                while (Date.now() < killDeadline) {
                    postIdentity = verifyDetachedProcessIdentity(stateDir, runDir, { ...effectiveMeta, run }, env);
                    if (postIdentity !== "match")
                        break;
                    await new Promise((r) => setTimeout(r, 50));
                }
                postIdentity = verifyDetachedProcessIdentity(stateDir, runDir, { ...effectiveMeta, run }, env);
            }
            afterResult = readCancelResult(postIdentity === "dead" || postIdentity === "mismatch");
            exit = handleSignalResult(session, effectiveMeta, postIdentity, afterResult);
            if (exit !== null)
                return exit;
        }
    }
    const { lines } = readStderrLines(runDir, effectiveMeta, redact);
    if (postIdentity === "dead" || postIdentity === "mismatch") {
        return publishStoppedResult(session, effectiveMeta, postIdentity, escalatedToSigkill, lines);
    }
    if (json) {
        out.write(formatJsonRedacted({
            schema_version: 2,
            run,
            state: "cancelling",
            signalled: true,
            stopped: false,
            pid,
            ...(postIdentity === "unverified" ? { pid_unverified: true } : {}),
            ...(escalatedToSigkill ? { escalated_sigkill: true } : {}),
            stderr_tail: lines,
        }, redact));
    }
    else if (postIdentity === "unverified") {
        out.write(redact(`run=${run} sent SIGTERM to pid=${pid} (could not verify exit; ps unavailable or denied)\n`));
    }
    else if (escalatedToSigkill) {
        out.write(redact(`run=${run} sent SIGTERM and SIGKILL to pid=${pid} (still alive)\n`));
    }
    else {
        out.write(redact(`run=${run} sent SIGTERM to pid=${pid} (still shutting down)\n`));
    }
    return 1;
}
