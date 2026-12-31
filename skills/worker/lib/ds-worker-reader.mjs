import { chmodSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { RefusalError, runAgentLoop } from "./agent-loop.mjs";
import { writeLifecycle } from "./apply.mjs";
import { startProgressHeartbeat, updateDetachedCompleted } from "./detach.mjs";
import { settle } from "./io.mjs";
import { removeRun, runStamp } from "./isolated-copy.mjs";
import { exitWithFailOnVerdict, totalReserveMs } from "./outcome.mjs";
import { DeadlineExceeded } from "./process-watchdog.mjs";
import { sandboxBackendForPlatform, v3SandboxProblem } from "./sandbox.mjs";
import { Refusal } from "./ds-worker-cli.mjs";
import { safeJson, stageResultAtomically, syncDegradedResult, publishStagedResult, acquireRunLock, writeV3Log, } from "./ds-worker-result.mjs";
export async function runReaderV3(context, runsDir) {
    const { options, stateDir, snapshot, policy, validated, detachedRunDir, lifecycle, cancelSignal, processStartMs } = context;
    const { resolved, redact, attachments } = validated;
    const stamp = `${runStamp()}-${options.role}`;
    const logBase = join(runsDir, stamp);
    const realRuns = realpathSync.native(runsDir);
    const lockKey = detachedRunDir !== null ? realpathSync.native(detachedRunDir) : join(realRuns, stamp);
    const logs = detachedRunDir !== null
        ? {
            raw: join(detachedRunDir, "raw.json"),
            err: join(detachedRunDir, "stderr.log"),
            verify: join(detachedRunDir, "reader.verify"),
        }
        : {
            raw: `${logBase}.json`,
            err: `${logBase}.stderr`,
            verify: `${logBase}.verify`,
        };
    let releaseReaderLock = null;
    try {
        releaseReaderLock = await acquireRunLock(stateDir, lockKey, "reader", options.deadlineMs, cancelSignal);
    }
    catch (error) {
        throw new Refusal(`could not lock reader run: ${redact(error instanceof Error ? error.message : String(error))}`, 2);
    }
    let readerTemp = null;
    try {
        let hands;
        const isFileReader = options.role === "explorer" || options.role === "reviewer";
        const readerBackend = sandboxBackendForPlatform(process.platform);
        if (isFileReader) {
            const readerSandboxMode = policy.value === "on" ? "on" : "off";
            if (readerSandboxMode === "on" && readerBackend === "none") {
                throw new Refusal("DS_WORKER_SANDBOX=on needs macOS (sandbox-exec) or Linux (bwrap)", 2);
            }
            readerTemp = mkdtempSync(join(tmpdir(), "ds-v3-reader-"));
            chmodSync(readerTemp, 0o700);
            const fakeHome = join(readerTemp, "home");
            mkdirSync(fakeHome, { recursive: true, mode: 0o700 });
            if (readerSandboxMode === "on" && readerBackend !== "none") {
                let prob = null;
                try {
                    prob = v3SandboxProblem({
                        kind: "reader",
                        stateDir,
                        runDir: readerTemp,
                        workDir: options.realDir,
                        fakeHome,
                        cwd: options.realDir,
                        activeConfigPath: snapshot.path,
                    }, options.deadlineMs);
                }
                catch (error) {
                    if (error instanceof DeadlineExceeded)
                        throw new Refusal(redact(error.message), 124);
                    throw new Refusal(`reader sandbox not applied: ${redact(error instanceof Error ? error.message : String(error))}`, 3);
                }
                if (prob !== null) {
                    throw new Refusal(`reader sandbox not applied: ${redact(prob)}`, 3);
                }
            }
            hands = {
                role: options.role,
                rootDir: options.realDir,
                cwd: options.realDir,
                runDir: readerTemp,
                tmpDir: readerTemp,
                fakeHome,
                stateDir,
                activeConfigPath: snapshot.path,
                sandbox: readerSandboxMode,
                verifyNetwork: "none",
                blockProjectSecrets: validated.blockProjectSecrets,
                deadlineMs: options.deadlineMs,
                cancel: cancelSignal,
                redact,
            };
        }
        lifecycle.started = true;
        const stopHeartbeat = startProgressHeartbeat(options.role, options.progress, options.quiet, processStartMs);
        let loopRes;
        try {
            loopRes = await runAgentLoop({
                config: resolved,
                task: options.prompt,
                attachments,
                hands,
                idleTimeoutMs: options.idleTimeout * 1000,
                deadlineMs: options.deadlineMs,
                totalReserveMs: totalReserveMs(options.maxRuntime, false),
                cancel: cancelSignal,
                redact,
            });
        }
        catch (error) {
            if (error instanceof RefusalError)
                throw new Refusal(redact(error.message), error.exitCode);
            throw error;
        }
        finally {
            stopHeartbeat();
        }
        let readerOutcome = loopRes.outcome;
        let readerExec = loopRes.execution;
        let readerExit = loopRes.exitCode;
        let readerVerdict = loopRes.verdict;
        await settle();
        if (cancelSignal.aborted && readerOutcome !== "SANDBOX_NOT_APPLIED") {
            readerOutcome = "INTERRUPTED";
            readerExec = "cancelled";
            readerExit = 130;
            readerVerdict = null;
        }
        else if (Number.isFinite(options.deadlineMs) && performance.now() >= options.deadlineMs && readerOutcome === "CLEAN_RESULT") {
            readerOutcome = "MAX_RUNTIME";
            readerExec = "timed_out";
            readerExit = 124;
            readerVerdict = null;
        }
        const exitCode = readerOutcome === "CLEAN_RESULT" && options.failOnVerdict
            ? exitWithFailOnVerdict(options.role, readerExit, readerOutcome, readerVerdict, true)
            : readerExit;
        const readerStatus = readerOutcome === "CLEAN_RESULT"
            ? "completed"
            : readerOutcome === "FINAL_ARTIFACT_MISSING"
                ? "completed_missing_final_artifact"
                : (readerOutcome === "IDLE_TIMEOUT" || readerOutcome === "MAX_RUNTIME")
                    ? "timed_out_unknown"
                    : "failed";
        const result = {
            schema_version: 2,
            role: options.role,
            outcome: readerOutcome,
            execution: readerExec,
            verdict: readerVerdict,
            exit: exitCode,
            status: readerStatus,
            agent: `ds-${options.role}-v3`,
            model: resolved.model,
            dir: options.dir,
            work_dir: null,
            run: detachedRunDir !== null ? basename(detachedRunDir) : null,
            session: null,
            tools: loopRes.toolsExecuted,
            tokens: { total: loopRes.spentTokens },
            text: redact(loopRes.finalText),
            errors: loopRes.errors.map((e) => redact(e)),
            sweep_ok: loopRes.sweepOk,
            survivors: loopRes.survivors,
            changed_files: null,
            excluded: null,
            flagged: null,
            ignored: null,
            patch: null,
            patch_sha256: null,
            raw_log: logs.raw,
            stderr_log: logs.err,
            verify: null,
            verify_changes: null,
            sandbox: isFileReader && policy.value === "on" && readerBackend !== "none" ? `v3-${readerBackend}` : "none",
        };
        writeV3Log(logs.raw, safeJson(redact, {
            engine: "v3",
            role: options.role,
            model: resolved.model,
            turns: loopRes.turns,
            toolCallsExecuted: loopRes.toolCallsExecuted,
            spentTokens: loopRes.spentTokens,
            outcome: readerOutcome,
            exit: exitCode,
        }));
        if (loopRes.errors.length > 0) {
            writeV3Log(logs.err, redact(`${loopRes.errors.join("\n")}\n`));
        }
        let effectiveResult = result;
        if (detachedRunDir !== null) {
            const { staged: stagedResult, serialized: stagedJson } = stageResultAtomically(redact, detachedRunDir, result);
            effectiveResult = syncDegradedResult(result, stagedJson);
            try {
                writeLifecycle(detachedRunDir, "finalized");
            }
            catch { }
            try {
                updateDetachedCompleted(detachedRunDir, {
                    exit: effectiveResult.exit,
                    outcome: effectiveResult.outcome,
                    verdict: effectiveResult.verdict,
                    role: options.role,
                    dir: options.dir,
                    failOnVerdict: options.failOnVerdict,
                    jsonMode: options.json,
                });
            }
            catch { }
            if (releaseReaderLock !== null) {
                const rel = releaseReaderLock;
                releaseReaderLock = null;
                try {
                    rel();
                }
                catch { }
            }
            publishStagedResult(detachedRunDir, stagedResult);
        }
        return { result: effectiveResult, logs };
    }
    finally {
        if (readerTemp !== null) {
            const left = removeRun(readerTemp);
            if (left.length > 0)
                process.stderr.write(`ds-worker: could not remove ${left.join(", ")}\n`);
        }
        if (releaseReaderLock !== null) {
            try {
                releaseReaderLock();
            }
            catch { }
        }
    }
}
