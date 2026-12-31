import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, rmdirSync } from "node:fs";
import { basename, join } from "node:path";
import { RefusalError, runAgentLoop } from "../runtime/agent-loop.mjs";
import { writeLifecycle } from "../apply/apply.mjs";
import { protectedPaths } from "../config/config.mjs";
import { startProgressHeartbeat } from "../detach/detach.mjs";
import { HelperLaunchRefusal, HelperSweepError, removeRunInHelperSandboxSync, runBashInHands, runHelperInSandbox } from "../hands/hands.mjs";
import { deserializeCapture, serializeCapture } from "../workspace/capture-serial.mjs";
import { callerDir, settle } from "../platform/io.mjs";
import { allocateRunPath, prepareRunInto, removeRun } from "../workspace/isolated-copy.mjs";
import { executionOf, exitWithFailOnVerdict, outcomeOf, totalReserveMs } from "../outcome/outcome.mjs";
import { DeadlineExceeded } from "../platform/process-watchdog.mjs";
import { checkLaunches } from "../hands/hands-command.mjs";
import { finalSweep } from "../platform/process-sweep.mjs";
import { ensureMktempShim, sandboxBackendForPlatform, v3SandboxProblem } from "../sandbox/sandbox.mjs";
import { Refusal } from "./ds-worker-cli.mjs";
import { safeJson, DetachedRunFinalizer, acquireRunLock, writeV3Log, } from "./ds-worker-result.mjs";
function prepareRunIntoExisting(runDir, stateDir, dir, protectedExtra, deadlineMs) {
    const staging = join(runDir, `.prep-${randomBytes(6).toString("hex")}`);
    const staged = prepareRunInto(staging, stateDir, dir, protectedExtra, deadlineMs);
    const entries = ["base", "work", "private.git", "tmp", "home"];
    try {
        for (const name of entries) {
            renameSync(join(staging, name), join(runDir, name));
        }
        rmdirSync(staging);
    }
    catch (error) {
        try {
            removeRun(staging);
        }
        catch { }
        for (const name of entries) {
            try {
                removeRun(join(runDir, name));
            }
            catch { }
        }
        throw error;
    }
    const base = join(runDir, "base");
    const work = join(runDir, "work");
    return {
        ...staged,
        run: runDir,
        base,
        work,
        cwd: join(work, staged.prefix),
    };
}
export async function runWorkerV3(context) {
    return new WorkerRunCoordinator(context).run();
}
class WorkerRunCoordinator {
    context;
    leaders = new Set();
    leaderStarts = new Map();
    releaseWorkerLock = null;
    finalizer;
    constructor(context) {
        this.context = context;
    }
    releaseLock() {
        const release = this.releaseWorkerLock;
        this.releaseWorkerLock = null;
        try {
            release?.();
        }
        catch { }
    }
    async run() {
        const { options, stateDir, policy, validated: { redact }, detachedRunDir, lifecycle, cancelSignal } = this.context;
        const sandboxMode = policy.value === "on" ? "on" : "off";
        const sandboxBackend = sandboxBackendForPlatform(process.platform);
        if (sandboxMode === "on" && sandboxBackend === "none") {
            throw new Refusal("DS_WORKER_SANDBOX=on needs macOS (sandbox-exec) or Linux (bwrap)", 2);
        }
        let prepared = null;
        const allocated = detachedRunDir ?? allocateRunPath(stateDir);
        const logs = {
            raw: join(allocated, "raw.json"),
            err: join(allocated, "stderr.log"),
            verify: join(allocated, "worker.verify"),
        };
        try {
            this.releaseWorkerLock = await acquireRunLock(stateDir, allocated, "worker", options.deadlineMs, cancelSignal);
        }
        catch (error) {
            throw new Refusal(`could not lock worker run: ${redact(error instanceof Error ? error.message : String(error))}`, 2);
        }
        try {
            try {
                prepared = detachedRunDir !== null
                    ? prepareRunIntoExisting(allocated, stateDir, options.dir, protectedPaths(stateDir, callerDir()), options.deadlineMs)
                    : prepareRunInto(allocated, stateDir, options.dir, protectedPaths(stateDir, callerDir()), options.deadlineMs);
            }
            catch (error) {
                const msg = redact(error instanceof Error ? error.message : String(error));
                if (error instanceof DeadlineExceeded)
                    throw new Refusal(msg, 124);
                throw new Refusal(msg, 2);
            }
            lifecycle.run = prepared.run;
            const hands = this.verifySandbox(prepared, sandboxMode, sandboxBackend);
            return await this.executeLoop(prepared, hands, logs, sandboxMode, sandboxBackend);
        }
        catch (error) {
            if (prepared !== null && !this.finalizer?.finalized)
                this.cleanupOnFailure(prepared.run, sandboxMode);
            throw error;
        }
        finally {
            this.releaseLock();
        }
    }
    cleanupOnFailure(prepRun, sandboxMode) {
        const { stateDir, detachedRunDir, lifecycle, validated: { redact } } = this.context;
        try {
            if (detachedRunDir !== null) {
                const left = lifecycle.started
                    ? removeRunInHelperSandboxSync(prepRun, stateDir, "copies", sandboxMode)
                    : ["base", "work", "private.git", "tmp", "home"].flatMap((name) => removeRun(join(prepRun, name)));
                if (left.length)
                    process.stderr.write(redact(`ds-worker: warning: cleanup left ${left.join(", ")}\n`));
            }
            else {
                const left = lifecycle.started
                    ? removeRunInHelperSandboxSync(prepRun, stateDir, "contents", sandboxMode)
                    : removeRun(prepRun);
                if (left.length)
                    process.stderr.write(redact(`ds-worker: warning: cleanup left ${left.join(", ")}\n`));
            }
        }
        catch (cleanupError) {
            process.stderr.write(redact(`ds-worker: warning: cleanup failed at ${prepRun}: ${String(cleanupError)}\n`));
        }
    }
    verifySandbox(prepared, sandboxMode, sandboxBackend) {
        const { options, stateDir, snapshot, validated, cancelSignal } = this.context;
        const { netPolicy, redact } = validated;
        const fakeHome = join(prepared.run, "home");
        const tmpDir = join(prepared.run, "tmp");
        mkdirSync(fakeHome, { recursive: true, mode: 0o700 });
        mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
        if (sandboxMode === "on" && sandboxBackend !== "none") {
            let prob = null;
            try {
                const mktempShim = sandboxBackend === "seatbelt" ? ensureMktempShim(prepared.run) : undefined;
                prob = v3SandboxProblem({
                    kind: "worker",
                    stateDir,
                    runDir: prepared.run,
                    workDir: prepared.work,
                    tmpDir,
                    fakeHome,
                    cwd: prepared.cwd,
                    mktempShim,
                    verifyNetwork: netPolicy.value,
                    activeConfigPath: snapshot.path,
                }, options.deadlineMs);
            }
            catch (error) {
                if (error instanceof DeadlineExceeded) {
                    throw new Refusal(redact(error.message), 124);
                }
                throw new Refusal(`worker sandbox not applied: ${redact(error instanceof Error ? error.message : String(error))}`, 3);
            }
            if (prob !== null) {
                throw new Refusal(`worker sandbox not applied: ${redact(prob)}`, 3);
            }
        }
        writeLifecycle(prepared.run, "active");
        return {
            role: "worker",
            rootDir: prepared.work,
            cwd: prepared.cwd,
            runDir: prepared.run,
            tmpDir,
            fakeHome,
            stateDir,
            activeConfigPath: snapshot.path,
            sandbox: sandboxMode,
            verifyNetwork: netPolicy.value,
            blockProjectSecrets: validated.blockProjectSecrets,
            deadlineMs: options.deadlineMs,
            cancel: cancelSignal,
            redact,
        };
    }
    async executeLoop(prepared, hands, logs, sandboxMode, sandboxBackend) {
        const { options, lifecycle, cancelSignal, processStartMs, validated: { resolved, attachments, redact } } = this.context;
        const { leaders, leaderStarts } = this;
        const reserve = totalReserveMs(options.maxRuntime, options.verify !== "");
        const agentHands = {
            ...hands,
            leaders,
            leaderStarts,
            deadlineMs: Math.max(performance.now(), options.deadlineMs - reserve),
        };
        lifecycle.started = true;
        const stopHeartbeat = startProgressHeartbeat(options.role, options.progress, options.quiet, processStartMs);
        let loopRes;
        try {
            loopRes = await runAgentLoop({
                config: resolved,
                task: options.prompt,
                attachments,
                hands: agentHands,
                idleTimeoutMs: options.idleTimeout * 1000,
                deadlineMs: options.deadlineMs,
                totalReserveMs: reserve,
                cancel: cancelSignal,
                redact,
            });
        }
        catch (error) {
            stopHeartbeat();
            if (error instanceof RefusalError)
                throw new Refusal(redact(error.message), error.exitCode);
            throw error;
        }
        try {
            return await this.captureAndVerify(prepared, hands, logs, loopRes, sandboxMode, sandboxBackend);
        }
        finally {
            stopHeartbeat();
        }
    }
    async captureAndVerify(prepared, hands, logs, loopRes, sandboxMode, sandboxBackend) {
        const { options, cancelSignal, detachedRunDir, validated: { resolved, redact } } = this.context;
        const { leaders, leaderStarts } = this;
        if (loopRes.outcome === "SANDBOX_NOT_APPLIED") {
            throw new Refusal(loopRes.errors.join("\n") || "worker sandbox not applied", 3, loopRes.sweepOk, loopRes.survivors);
        }
        let givenUp = loopRes.outcome === "INTERRUPTED"
            ? "interrupted"
            : loopRes.outcome === "IDLE_TIMEOUT"
                ? "idle"
                : loopRes.outcome === "MAX_RUNTIME"
                    ? "max-runtime"
                    : "";
        await settle();
        if (cancelSignal.aborted) {
            givenUp = "interrupted";
        }
        else if (Number.isFinite(options.deadlineMs) && performance.now() >= options.deadlineMs && givenUp === "") {
            givenUp = "max-runtime";
        }
        const lastSweep = process.platform === "win32" ? checkLaunches(leaders) : finalSweep(leaders, leaderStarts);
        let finalSweepOk = loopRes.sweepOk && lastSweep.ok;
        let finalSurvivors = [...new Set([...loopRes.survivors, ...lastSweep.survivors])];
        const checkCaptureDeadline = () => {
            if (Number.isFinite(options.deadlineMs) && performance.now() >= options.deadlineMs) {
                throw new DeadlineExceeded("max-runtime exceeded before capture");
            }
        };
        const recordHelperFailure = (error) => {
            if (error instanceof HelperLaunchRefusal || error instanceof HelperSweepError) {
                finalSurvivors = [...new Set([...finalSurvivors, ...error.survivors])];
                if (error instanceof HelperLaunchRefusal) {
                    throw new Refusal(redact(error.message), 3, finalSweepOk && error.sweepOk, finalSurvivors);
                }
                finalSweepOk = false;
            }
        };
        let captured = null;
        let captureFailure = "";
        if (!finalSweepOk) {
            captureFailure = "capture skipped after process sweep failure";
        }
        else {
            try {
                checkCaptureDeadline();
                const capReply = await runHelperInSandbox(hands, "capture-a", {
                    run: prepared.run,
                    before: [...prepared.before],
                    excluded: prepared.excluded,
                    ignoreRules: prepared.ignoreRules,
                });
                captured = deserializeCapture(capReply.capture);
            }
            catch (error) {
                recordHelperFailure(error);
                const msg = error instanceof Error ? error.message : String(error);
                if (error instanceof DeadlineExceeded || (Number.isFinite(options.deadlineMs) && performance.now() >= options.deadlineMs)) {
                    if (givenUp === "")
                        givenUp = "max-runtime";
                }
                else if (cancelSignal.aborted) {
                    givenUp = "interrupted";
                }
                captureFailure = redact(`capture failed: ${msg}`);
            }
        }
        await settle();
        if (cancelSignal.aborted) {
            givenUp = "interrupted";
        }
        else if (Number.isFinite(options.deadlineMs) && performance.now() >= options.deadlineMs && givenUp === "") {
            givenUp = "max-runtime";
        }
        let verifyResult = null;
        let verifyChanges = null;
        let verifyRc = null;
        const errors = loopRes.errors.map((e) => redact(e));
        if (captureFailure !== "")
            errors.push(captureFailure);
        const safeVerifyCmd = redact(options.verify);
        if (captured !== null && options.verify !== "" && loopRes.exitCode === 0 && givenUp === "" && captureFailure === "" && finalSweepOk) {
            if (Number.isFinite(options.deadlineMs) && performance.now() >= options.deadlineMs) {
                verifyRc = 124;
                givenUp = "max-runtime";
                verifyResult = { command: safeVerifyCmd, exit: 124, timed_out: true, log: logs.verify };
            }
            else {
                const vRes = await runBashInHands({ ...hands, leaders, leaderStarts }, options.verify, { isVerify: true, combinedLogPath: logs.verify });
                const normVerifyExit = Number.isInteger(vRes.exitCode) && vRes.exitCode >= 0 && vRes.exitCode <= 255 ? vRes.exitCode : 125;
                verifyRc = normVerifyExit;
                const afterVerify = process.platform === "win32" ? checkLaunches(leaders) : { ok: true, survivors: [] };
                if (!vRes.sweepOk || !afterVerify.ok) {
                    errors.push("verify process cleanup unconfirmed, see verify log");
                    finalSweepOk = false;
                    finalSurvivors = [...new Set([...finalSurvivors, ...vRes.survivors, ...afterVerify.survivors])];
                }
                if (vRes.launchError)
                    errors.push(vRes.launchError);
                if (vRes.sandboxRefused) {
                    givenUp = "sandbox";
                    errors.push(redact(vRes.output.trim() || "verify sandbox not applied"));
                }
                else if (vRes.interrupted)
                    givenUp = "interrupted";
                else if (vRes.timedOut && givenUp === "")
                    givenUp = "max-runtime";
                verifyResult = {
                    command: safeVerifyCmd,
                    exit: normVerifyExit,
                    ...(vRes.timedOut ? { timed_out: true } : {}),
                    log: logs.verify,
                };
                if (vRes.ok && finalSweepOk && givenUp === "") {
                    try {
                        checkCaptureDeadline();
                        const vcReply = await runHelperInSandbox(hands, "capture-b", {
                            run: prepared.run,
                            capture: serializeCapture(captured),
                            ignoreRules: prepared.ignoreRules,
                        });
                        verifyChanges = vcReply.verifyChanges.state === "failed"
                            ? { state: "failed", dirty: null, error: redact(vcReply.verifyChanges.error) }
                            : vcReply.verifyChanges;
                    }
                    catch (error) {
                        recordHelperFailure(error);
                        if (error instanceof DeadlineExceeded && givenUp === "")
                            givenUp = "max-runtime";
                        verifyChanges = {
                            state: "failed",
                            dirty: null,
                            error: redact(error instanceof Error ? error.message : String(error)),
                        };
                    }
                    await settle();
                    if (cancelSignal.aborted) {
                        let reason = "interrupted during verify_changes scan";
                        if (verifyChanges.state === "ok" && verifyChanges.diff_path !== undefined) {
                            try {
                                rmSync(verifyChanges.diff_path, { force: true });
                            }
                            catch (rmErr) {
                                reason = `${reason} (could not remove verify.patch: ${redact(rmErr instanceof Error ? rmErr.message : String(rmErr))})`;
                            }
                        }
                        verifyChanges = { state: "failed", dirty: null, error: reason };
                        givenUp = "interrupted";
                    }
                    else if (Number.isFinite(options.deadlineMs) && performance.now() >= options.deadlineMs) {
                        let reason = "max-runtime exceeded during verify_changes scan";
                        if (verifyChanges.state === "ok" && verifyChanges.diff_path !== undefined) {
                            try {
                                rmSync(verifyChanges.diff_path, { force: true });
                            }
                            catch (rmErr) {
                                reason = `${reason} (could not remove verify.patch: ${redact(rmErr instanceof Error ? rmErr.message : String(rmErr))})`;
                            }
                        }
                        verifyChanges = { state: "failed", dirty: null, error: reason };
                        if (givenUp === "")
                            givenUp = "max-runtime";
                    }
                    if (verifyChanges.state === "failed") {
                        const redactedDetail = redact(verifyChanges.error);
                        verifyChanges = { state: "failed", dirty: null, error: redactedDetail };
                        errors.push(`verify_changes failed: ${redactedDetail}`);
                    }
                }
            }
        }
        const failureKind = loopRes.outcome === "MODEL_PROTOCOL_ERROR"
            ? "protocol"
            : loopRes.outcome === "TOKEN_BUDGET_EXCEEDED"
                ? "budget"
                : "";
        const baseOutcome = outcomeOf({
            givenUp,
            code: loopRes.outcome === "FAILED" ? 1 : 0,
            captureFailed: captureFailure !== "",
            sweepFailed: !finalSweepOk,
            verifyRc,
            verifyChangesState: verifyChanges?.state ?? null,
            verifyDirty: verifyChanges?.dirty === true,
            reportComplete: loopRes.outcome !== "FINAL_ARTIFACT_MISSING",
            errors: loopRes.outcome === "CLEAN_RESULT" && verifyChanges?.state !== "failed" && captureFailure === "" ? 0 : errors.length,
            failureKind,
        });
        const outcome = baseOutcome.outcome;
        const finalVerdict = (outcome === "CLEAN_RESULT" || outcome === "VERIFY_DIRTY" || outcome === "VERIFY_FAILED")
            ? loopRes.verdict
            : null;
        const exitCode = exitWithFailOnVerdict(options.role, baseOutcome.exit, outcome, finalVerdict, options.failOnVerdict);
        const execution = executionOf(outcome);
        const legacyStatus = (outcome === "CLEAN_RESULT" || outcome === "VERIFY_DIRTY")
            ? "completed"
            : outcome === "FINAL_ARTIFACT_MISSING"
                ? "completed_missing_final_artifact"
                : (outcome === "IDLE_TIMEOUT" || outcome === "MAX_RUNTIME")
                    ? "timed_out_unknown"
                    : "failed";
        const result = {
            schema_version: 2,
            role: options.role,
            outcome,
            execution,
            verdict: finalVerdict,
            exit: exitCode,
            status: legacyStatus,
            agent: "ds-worker-v3",
            model: resolved.model,
            dir: options.dir,
            work_dir: prepared.cwd,
            run: basename(prepared.run),
            session: null,
            tools: loopRes.toolsExecuted,
            tokens: { total: loopRes.spentTokens },
            text: redact(loopRes.finalText),
            errors,
            sweep_ok: finalSweepOk,
            survivors: finalSurvivors,
            changed_files: captured?.changed ?? null,
            excluded: captured?.excluded ?? null,
            flagged: captured?.flagged ?? null,
            ignored: captured?.ignored ?? null,
            patch: captured?.patch ?? null,
            patch_sha256: captured?.sha256 ?? null,
            raw_log: logs.raw,
            stderr_log: logs.err,
            verify: verifyResult,
            verify_changes: verifyChanges,
            sandbox: sandboxMode === "on" && sandboxBackend !== "none" ? `v3-${sandboxBackend}` : "none",
        };
        writeV3Log(logs.raw, safeJson(redact, {
            engine: "v3",
            role: options.role,
            model: resolved.model,
            turns: loopRes.turns,
            toolCallsExecuted: loopRes.toolCallsExecuted,
            spentTokens: loopRes.spentTokens,
            outcome,
            exit: exitCode,
        }));
        if (errors.length > 0 && !existsSync(logs.err)) {
            writeV3Log(logs.err, redact(`${errors.join("\n")}\n`));
        }
        const record = {
            ...result,
            target: prepared.target,
            prefix: prepared.prefix,
            base_tree: captured?.baseTree ?? null,
            work_tree: captured?.workTree ?? null,
        };
        this.finalizer = new DetachedRunFinalizer({
            runDir: prepared.run, detachedRunDir, options, redact, strictLifecycle: true,
            releaseLock: () => this.releaseLock(),
        });
        return { result: this.finalizer.finish(result, record), logs };
    }
}
