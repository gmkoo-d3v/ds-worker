import { STILL_RUNNING_EXIT, isSafeRunId } from "./detach.mjs";
import { attachRunIdToToolOutput, extractLaunchedRunId, formatToolOutput, isTerminalWaitOutput, isTruncatedTerminalWaitPrefix, } from "./mcp-protocol.mjs";
import { DS_CANCEL_ALLOWED_KEYS, DS_STATUS_ALLOWED_KEYS, DS_WAIT_ALLOWED_KEYS, rejectUnknownKeys, validateDsRunArgs, } from "./mcp-validation.mjs";
import { requestIdKey, buildMcpRedactor, clearJobTimers } from "./mcp-process.mjs";
export function createMcpToolHandlers({ isShuttingDown, activeJobs, sendResult, sendError, serverCwd, cfgPath, baseEnv, buildChildEnv, spawnCli, blockingRunEnvs, rememberSessionRunEnv, resolveTrackedRunEnv, runCancelDetached, sendProgress, progressIntervalMs, maxChildStdoutBytes, }) {
    const makeToolError = (msg) => {
        const redact = buildMcpRedactor(cfgPath, baseEnv);
        return {
            content: [{ type: "text", text: redact(msg) }],
            isError: true,
        };
    };
    const executeDsRun = async (id, args, progressToken) => {
        const key = requestIdKey(id);
        if (activeJobs.has(key)) {
            sendError(id, -32600, "Invalid Request: duplicate in-flight request id");
            return;
        }
        const validated = validateDsRunArgs(args, serverCwd, cfgPath, baseEnv);
        if (!validated.ok) {
            sendResult(id, makeToolError(validated.error));
            return;
        }
        const v = validated.value;
        const launchEnvRes = buildChildEnv();
        if (!launchEnvRes.ok) {
            sendResult(id, makeToolError(launchEnvRes.error));
            return;
        }
        const launchEnv = launchEnvRes.env;
        let resolveLaunchDone = () => { };
        const launchDone = new Promise((r) => {
            resolveLaunchDone = r;
        });
        const job = {
            key,
            kind: "run",
            detach: v.detach,
            cancelled: false,
            suppressResponse: false,
            runId: null,
            launchEnv,
            cancelRunInvoked: false,
            currentChild: null,
            launchDone,
            progressTimer: null,
            launchCancelTimer: null,
        };
        activeJobs.set(key, job);
        const launchArgs = [v.role, "--detach", "--json", "--quiet"];
        for (const f of v.files)
            launchArgs.push("--file", f);
        if (v.model !== undefined)
            launchArgs.push("--model", v.model);
        if (v.effort !== undefined)
            launchArgs.push("--effort", v.effort);
        if (v.wire !== undefined)
            launchArgs.push("--wire", v.wire);
        if (v.maxRuntime !== undefined)
            launchArgs.push("--max-runtime", String(v.maxRuntime));
        if (v.role !== "direct") {
            launchArgs.push("--dir", v.realRoot);
            if (v.idleTimeout !== undefined)
                launchArgs.push("--idle-timeout", String(v.idleTimeout));
        }
        if (v.role === "worker" && v.verify !== undefined)
            launchArgs.push("--verify", v.verify);
        if (v.failOnVerdict)
            launchArgs.push("--fail-on-verdict");
        if (v.allowDotenv)
            launchArgs.push("--allow-dotenv");
        launchArgs.push("-");
        const startMs = performance.now();
        try {
            const launchRes = await spawnCli(launchArgs, {
                cwd: v.realRoot,
                stdinText: v.prompt,
                attachToJob: job,
                envOverride: launchEnv,
            });
            if (job.launchCancelTimer !== null) {
                clearTimeout(job.launchCancelTimer);
                job.launchCancelTimer = null;
            }
            const runId = extractLaunchedRunId(launchRes.stdout);
            job.runId = runId;
            if (runId !== null) {
                rememberSessionRunEnv(runId, launchEnv);
                if (!v.detach) {
                    blockingRunEnvs.set(runId, launchEnv);
                }
            }
            resolveLaunchDone();
            if (isShuttingDown())
                return;
            if (job.cancelled) {
                if (runId !== null && !job.cancelRunInvoked) {
                    job.cancelRunInvoked = true;
                    void runCancelDetached(runId, false, launchEnv);
                }
                return;
            }
            const redact = buildMcpRedactor(cfgPath, launchEnv);
            if (launchRes.code !== 0 || launchRes.signal !== null || launchRes.spawnError !== null || runId === null) {
                if (runId !== null && !v.detach) {
                    if (!job.cancelRunInvoked) {
                        job.cancelRunInvoked = true;
                        void runCancelDetached(runId, false, launchEnv);
                    }
                }
                else if (runId !== null) {
                    blockingRunEnvs.delete(runId);
                }
                const baseText = formatToolOutput(launchRes, redact, maxChildStdoutBytes);
                const text = attachRunIdToToolOutput(baseText, runId);
                if (!job.suppressResponse && !isShuttingDown()) {
                    sendResult(id, { content: [{ type: "text", text }], isError: true });
                }
                return;
            }
            let progressSeq = 0;
            if (progressToken !== undefined && !job.cancelled && !isShuttingDown()) {
                progressSeq += 1;
                sendProgress(progressToken, progressSeq, `run=${runId} role=${v.role} state=running`);
            }
            if (v.detach) {
                const text = formatToolOutput(launchRes, redact, maxChildStdoutBytes);
                if (!job.suppressResponse && !isShuttingDown()) {
                    sendResult(id, { content: [{ type: "text", text }], isError: false });
                }
                return;
            }
            if (progressToken !== undefined && progressIntervalMs > 0 && !job.cancelled && !isShuttingDown()) {
                job.progressTimer = setInterval(() => {
                    if (job.cancelled || isShuttingDown()) {
                        clearJobTimers(job);
                        return;
                    }
                    progressSeq += 1;
                    const elapsedSec = Math.max(1, Math.round((performance.now() - startMs) / 1000));
                    sendProgress(progressToken, progressSeq, `run=${runId} role=${v.role} state=running (${elapsedSec}s elapsed)`);
                }, progressIntervalMs);
                job.progressTimer.unref();
            }
            const waitArgs = ["wait", runId, "--timeout", "0", "--json"];
            if (v.failOnVerdict)
                waitArgs.push("--fail-on-verdict");
            const waitRes = await spawnCli(waitArgs, {
                cwd: v.realRoot,
                attachToJob: job,
                envOverride: launchEnv,
            });
            clearJobTimers(job);
            if (isShuttingDown())
                return;
            if (job.cancelled) {
                if (!job.cancelRunInvoked) {
                    job.cancelRunInvoked = true;
                    void runCancelDetached(runId, false, launchEnv);
                }
                return;
            }
            const finalRedact = buildMcpRedactor(cfgPath, launchEnv);
            const abnormalWaitFailure = waitRes.signal !== null
                || waitRes.spawnError !== null
                || waitRes.code === STILL_RUNNING_EXIT
                || (waitRes.code !== 0 && (waitRes.code === 2 || (waitRes.stdoutTruncated ? !isTruncatedTerminalWaitPrefix(waitRes.stdout, runId) : !isTerminalWaitOutput(waitRes.stdout, runId))));
            if (abnormalWaitFailure) {
                if (!job.cancelRunInvoked) {
                    job.cancelRunInvoked = true;
                    void runCancelDetached(runId, false, launchEnv);
                }
                const baseText = formatToolOutput(waitRes, finalRedact, maxChildStdoutBytes);
                const text = attachRunIdToToolOutput(baseText, runId);
                if (!job.suppressResponse && !isShuttingDown()) {
                    sendResult(id, { content: [{ type: "text", text }], isError: true });
                }
                return;
            }
            blockingRunEnvs.delete(runId);
            const text = formatToolOutput(waitRes, finalRedact, maxChildStdoutBytes);
            const isError = waitRes.code !== 0;
            if (!job.suppressResponse && !isShuttingDown()) {
                sendResult(id, { content: [{ type: "text", text }], isError });
            }
        }
        finally {
            resolveLaunchDone();
            clearJobTimers(job);
            activeJobs.delete(key);
        }
    };
    const executeDsStatus = async (id, args) => {
        const key = requestIdKey(id);
        if (activeJobs.has(key)) {
            sendError(id, -32600, "Invalid Request: duplicate in-flight request id");
            return;
        }
        const unknownErr = rejectUnknownKeys(args, DS_STATUS_ALLOWED_KEYS);
        if (unknownErr !== null) {
            sendResult(id, makeToolError(unknownErr));
            return;
        }
        if (typeof args.run !== "string" || args.run.startsWith("-") || !isSafeRunId(args.run)) {
            sendResult(id, makeToolError("run must be a valid run identifier"));
            return;
        }
        const job = {
            key,
            kind: "status",
            detach: false,
            cancelled: false,
            suppressResponse: false,
            runId: args.run,
            launchEnv: null,
            cancelRunInvoked: false,
            currentChild: null,
            launchDone: null,
            progressTimer: null,
            launchCancelTimer: null,
        };
        activeJobs.set(key, job);
        try {
            const pinnedEnv = resolveTrackedRunEnv(args.run);
            const res = await spawnCli(["status", args.run, "--json"], {
                cwd: serverCwd,
                attachToJob: job,
                ...(pinnedEnv !== undefined ? { envOverride: pinnedEnv } : {}),
            });
            if (job.suppressResponse || isShuttingDown())
                return;
            const redact = buildMcpRedactor(cfgPath, pinnedEnv ?? baseEnv);
            const text = formatToolOutput(res, redact, maxChildStdoutBytes);
            const isError = res.code !== 0 || res.signal !== null || res.spawnError !== null;
            sendResult(id, { content: [{ type: "text", text }], isError });
        }
        finally {
            clearJobTimers(job);
            activeJobs.delete(key);
        }
    };
    const executeDsWait = async (id, args, progressToken) => {
        const key = requestIdKey(id);
        if (activeJobs.has(key)) {
            sendError(id, -32600, "Invalid Request: duplicate in-flight request id");
            return;
        }
        const unknownErr = rejectUnknownKeys(args, DS_WAIT_ALLOWED_KEYS);
        if (unknownErr !== null) {
            sendResult(id, makeToolError(unknownErr));
            return;
        }
        if (typeof args.run !== "string" || args.run.startsWith("-") || !isSafeRunId(args.run)) {
            sendResult(id, makeToolError("run must be a valid run identifier"));
            return;
        }
        let timeout = 0;
        if (args.timeout !== undefined) {
            if (typeof args.timeout !== "number" || !Number.isInteger(args.timeout) || args.timeout < 0 || args.timeout > 86400) {
                sendResult(id, makeToolError("timeout must be an integer between 0 and 86400"));
                return;
            }
            timeout = args.timeout;
        }
        let failOnVerdict = false;
        if (args.fail_on_verdict !== undefined) {
            if (typeof args.fail_on_verdict !== "boolean") {
                sendResult(id, makeToolError("fail_on_verdict must be a boolean"));
                return;
            }
            failOnVerdict = args.fail_on_verdict;
        }
        const job = {
            key,
            kind: "wait",
            detach: false,
            cancelled: false,
            suppressResponse: false,
            runId: args.run,
            launchEnv: null,
            cancelRunInvoked: false,
            currentChild: null,
            launchDone: null,
            progressTimer: null,
            launchCancelTimer: null,
        };
        activeJobs.set(key, job);
        const startMs = performance.now();
        let progressSeq = 0;
        if (progressToken !== undefined && progressIntervalMs > 0) {
            job.progressTimer = setInterval(() => {
                if (job.cancelled || isShuttingDown()) {
                    clearJobTimers(job);
                    return;
                }
                progressSeq += 1;
                const elapsedSec = Math.max(1, Math.round((performance.now() - startMs) / 1000));
                sendProgress(progressToken, progressSeq, `run=${args.run} state=waiting (${elapsedSec}s elapsed)`);
            }, progressIntervalMs);
            job.progressTimer.unref();
        }
        try {
            const pinnedEnv = resolveTrackedRunEnv(args.run);
            const waitArgs = ["wait", args.run, "--timeout", String(timeout), "--json"];
            if (failOnVerdict)
                waitArgs.push("--fail-on-verdict");
            const res = await spawnCli(waitArgs, {
                cwd: serverCwd,
                attachToJob: job,
                ...(pinnedEnv !== undefined ? { envOverride: pinnedEnv } : {}),
            });
            clearJobTimers(job);
            if (job.suppressResponse || isShuttingDown())
                return;
            const redact = buildMcpRedactor(cfgPath, pinnedEnv ?? baseEnv);
            const text = formatToolOutput(res, redact, maxChildStdoutBytes);
            const isOkExit = res.code === 0 || (timeout > 0 && res.code === STILL_RUNNING_EXIT);
            const isError = !isOkExit || res.signal !== null || res.spawnError !== null;
            sendResult(id, { content: [{ type: "text", text }], isError });
        }
        finally {
            clearJobTimers(job);
            activeJobs.delete(key);
        }
    };
    const executeDsCancel = async (id, args) => {
        const key = requestIdKey(id);
        if (activeJobs.has(key)) {
            sendError(id, -32600, "Invalid Request: duplicate in-flight request id");
            return;
        }
        const unknownErr = rejectUnknownKeys(args, DS_CANCEL_ALLOWED_KEYS);
        if (unknownErr !== null) {
            sendResult(id, makeToolError(unknownErr));
            return;
        }
        if (typeof args.run !== "string" || args.run.startsWith("-") || !isSafeRunId(args.run)) {
            sendResult(id, makeToolError("run must be a valid run identifier"));
            return;
        }
        const job = {
            key,
            kind: "cancel",
            detach: false,
            cancelled: false,
            suppressResponse: false,
            runId: args.run,
            launchEnv: null,
            cancelRunInvoked: false,
            currentChild: null,
            launchDone: null,
            progressTimer: null,
            launchCancelTimer: null,
        };
        activeJobs.set(key, job);
        try {
            const pinnedEnv = resolveTrackedRunEnv(args.run);
            const res = await spawnCli(["cancel", args.run, "--json"], {
                cwd: serverCwd,
                attachToJob: job,
                ...(pinnedEnv !== undefined ? { envOverride: pinnedEnv } : {}),
            });
            if (job.suppressResponse || isShuttingDown())
                return;
            const redact = buildMcpRedactor(cfgPath, pinnedEnv ?? baseEnv);
            const text = formatToolOutput(res, redact, maxChildStdoutBytes);
            const isError = res.code !== 0 || res.signal !== null || res.spawnError !== null;
            if (!isError) {
                blockingRunEnvs.delete(args.run);
            }
            sendResult(id, { content: [{ type: "text", text }], isError });
        }
        finally {
            clearJobTimers(job);
            activeJobs.delete(key);
        }
    };
    return new Map([
        ["ds_run", executeDsRun],
        ["ds_status", (id, args) => executeDsStatus(id, args)],
        ["ds_wait", executeDsWait],
        ["ds_cancel", (id, args) => executeDsCancel(id, args)],
    ]);
}
