import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { overlapsPi, readConfigSnapshot, resolveStateDirFromSnapshot } from "../config/config.mjs";
import { DEFAULT_PROTOCOL_VERSION, MAX_LINE_BYTES, MCP_SERVER_NAME, MCP_SERVER_VERSION, SUPPORTED_PROTOCOL_VERSIONS, StdoutJsonRpcWriter, negotiateProtocolVersion, trimIncompleteUtf8Tail, } from "./mcp-protocol.mjs";
import { MAX_ATTACHED_FILES, MCP_TOOLS } from "./mcp-validation.mjs";
import { DEFAULT_MAX_CHILD_STDOUT_BYTES, DEFAULT_MAX_CHILD_STDERR_BYTES, DEFAULT_PROGRESS_INTERVAL_MS, DEFAULT_CHILD_KILL_GRACE_MS, requestIdKey, buildMcpRedactor, clearJobTimers, resolveMcpStartupConfig, McpProcessSupervisor, } from "./mcp-process.mjs";
import { createMcpToolHandlers } from "./mcp-handlers.mjs";
import { createMcpMessageHandler, createMcpFrameReader } from "./mcp-transport.mjs";
export { DEFAULT_PROTOCOL_VERSION, MAX_LINE_BYTES, MCP_SERVER_NAME, MCP_SERVER_VERSION, SUPPORTED_PROTOCOL_VERSIONS, negotiateProtocolVersion, trimIncompleteUtf8Tail, };
export { MAX_ATTACHED_FILES, MCP_TOOLS };
export { DEFAULT_MAX_CHILD_STDOUT_BYTES, DEFAULT_MAX_CHILD_STDERR_BYTES, DEFAULT_PROGRESS_INTERVAL_MS, DEFAULT_CHILD_KILL_GRACE_MS, buildMcpRedactor, };
const SHUTDOWN_LAUNCH_WAIT_MS = 1500;
const SHUTDOWN_CANCEL_TIMEOUT_MS = 5000;
const DEFAULT_DS_WORKER_SCRIPT = fileURLToPath(new URL("../ds-worker.mjs", import.meta.url));
export async function runMcp(argv, opts = {}) {
    return new McpServer().run(argv, opts);
}
class McpServer {
    activeJobs = new Map();
    blockingRunEnvs = new Map();
    sessionRunEnvs = new Map();
    MAX_SESSION_RUN_ENVS = 256;
    activeCancelTasks = new Map();
    backgroundTasks = new Set();
    shuttingDown = false;
    rememberSessionRunEnv = (runId, env) => {
        this.sessionRunEnvs.delete(runId);
        this.sessionRunEnvs.set(runId, env);
        if (this.sessionRunEnvs.size > this.MAX_SESSION_RUN_ENVS) {
            const oldest = this.sessionRunEnvs.keys().next().value;
            if (oldest !== undefined)
                this.sessionRunEnvs.delete(oldest);
        }
    };
    resolveTrackedRunEnv = (runId) => this.blockingRunEnvs.get(runId) ?? this.sessionRunEnvs.get(runId);
    async run(argv, opts) {
        const startup = resolveMcpStartupConfig(argv, opts, DEFAULT_DS_WORKER_SCRIPT);
        if (typeof startup === "number")
            return startup;
        const { stdin, stdout, serverCwd, baseEnv, validationEnv, cfgPath, envHasExplicitStateDir, dsWorkerScript, maxLineBytes, maxChildStdoutBytes, maxChildStderrBytes, progressIntervalMs, childKillGraceMs, shutdownFlushTimeoutMs, installSignalHandlers, } = startup;
        const buildChildEnv = () => {
            if (envHasExplicitStateDir) {
                return { ok: true, env: baseEnv };
            }
            const snap = readConfigSnapshot(cfgPath);
            const rawState = resolveStateDirFromSnapshot(snap, baseEnv);
            if (rawState === "") {
                return { ok: true, env: baseEnv };
            }
            const anchoredState = resolve(serverCwd, rawState);
            if (overlapsPi(rawState, serverCwd, undefined, validationEnv) || overlapsPi(anchoredState, serverCwd, undefined, validationEnv)) {
                return { ok: false, error: `DS_STATE_DIR (${rawState}) overlaps ~/.pi` };
            }
            return { ok: true, env: { ...baseEnv, DS_STATE_DIR: anchoredState } };
        };
        const writer = new StdoutJsonRpcWriter(stdout);
        const { activeJobs, blockingRunEnvs, activeCancelTasks, backgroundTasks, rememberSessionRunEnv, resolveTrackedRunEnv } = this;
        const sendResult = (id, result) => {
            if (this.shuttingDown)
                return;
            writer.send({ jsonrpc: "2.0", id, result });
        };
        const sendError = (id, code, message) => {
            if (this.shuttingDown)
                return;
            const redact = buildMcpRedactor(cfgPath, baseEnv);
            writer.send({
                jsonrpc: "2.0",
                id,
                error: { code, message: redact(message) },
            });
        };
        const sendProgress = (token, progress, structuralPrefix, detail) => {
            if (this.shuttingDown)
                return;
            let message = structuralPrefix;
            if (detail !== undefined && detail !== "") {
                const redact = buildMcpRedactor(cfgPath, baseEnv);
                message = `${structuralPrefix} ${redact(detail)}`;
            }
            writer.send({
                jsonrpc: "2.0",
                method: "notifications/progress",
                params: {
                    progressToken: token,
                    progress,
                    message,
                },
            });
        };
        const supervisor = new McpProcessSupervisor({
            buildChildEnv, dsWorkerScript, maxChildStdoutBytes, maxChildStderrBytes,
            childKillGraceMs,
        });
        const spawnCli = supervisor.spawn;
        const trackBackground = (promise) => {
            backgroundTasks.add(promise);
            void promise.finally(() => {
                backgroundTasks.delete(promise);
            });
        };
        const runCancelDetached = (runId, allowDuringShutdown = false, envOverride) => {
            const existing = activeCancelTasks.get(runId);
            if (existing !== undefined)
                return existing;
            if (this.shuttingDown && !allowDuringShutdown)
                return Promise.resolve();
            const pinnedEnv = envOverride ?? resolveTrackedRunEnv(runId);
            const task = (async () => {
                let res = null;
                try {
                    res = await spawnCli(["cancel", runId, "--json"], {
                        cwd: serverCwd,
                        isCancel: true,
                        ...(pinnedEnv !== undefined ? { envOverride: pinnedEnv } : {}),
                    });
                }
                catch {
                }
                finally {
                    if (allowDuringShutdown || (res !== null && res.code === 0 && res.signal === null && res.spawnError === null)) {
                        blockingRunEnvs.delete(runId);
                    }
                    activeCancelTasks.delete(runId);
                }
            })();
            activeCancelTasks.set(runId, task);
            trackBackground(task);
            return task;
        };
        const handleCancelNotification = (requestId) => {
            const key = requestIdKey(requestId);
            const job = activeJobs.get(key);
            if (job === undefined || job.cancelled)
                return;
            job.cancelled = true;
            job.suppressResponse = true;
            if (job.progressTimer !== null) {
                clearInterval(job.progressTimer);
                job.progressTimer = null;
            }
            if (job.kind === "run") {
                if (job.runId !== null) {
                    if (job.currentChild !== null) {
                        void job.currentChild.terminate();
                    }
                    if (!job.cancelRunInvoked) {
                        job.cancelRunInvoked = true;
                        void runCancelDetached(job.runId, false, job.launchEnv ?? undefined);
                    }
                }
                else if (job.launchCancelTimer === null) {
                    job.launchCancelTimer = setTimeout(() => {
                        job.launchCancelTimer = null;
                        if (job.runId === null && job.currentChild !== null) {
                            void job.currentChild.terminate();
                        }
                    }, 5000);
                    job.launchCancelTimer.unref();
                }
                return;
            }
            if (job.currentChild !== null) {
                void job.currentChild.terminate();
            }
        };
        const rpc = { isShuttingDown: () => this.shuttingDown, activeJobs, sendResult, sendError };
        const toolHandlers = createMcpToolHandlers({
            ...rpc, serverCwd, cfgPath, baseEnv: validationEnv, buildChildEnv, spawnCli, blockingRunEnvs,
            rememberSessionRunEnv, resolveTrackedRunEnv, runCancelDetached, sendProgress, progressIntervalMs, maxChildStdoutBytes,
        });
        const handleMessage = createMcpMessageHandler({
            ...rpc, toolHandlers, handleCancelNotification, trackBackground,
        });
        const { feedChunk, flushOnEnd, clearOnShutdown } = createMcpFrameReader({
            isShuttingDown: rpc.isShuttingDown, sendError, maxLineBytes, handleMessage,
        });
        let resolveExit = () => { };
        const exitPromise = new Promise((res) => {
            resolveExit = res;
        });
        const shutdown = async () => {
            if (this.shuttingDown)
                return;
            this.shuttingDown = true;
            const pendingBlockingLaunchJobs = [];
            for (const job of activeJobs.values()) {
                job.suppressResponse = true;
                clearJobTimers(job);
                if (job.kind === "run" && !job.detach && job.runId === null && job.launchDone !== null) {
                    pendingBlockingLaunchJobs.push(job);
                }
            }
            const deferredLaunchChildren = new Set();
            for (const job of pendingBlockingLaunchJobs) {
                if (job.currentChild !== null)
                    deferredLaunchChildren.add(job.currentChild);
            }
            const immediateKills = supervisor.terminateNonDeferred(deferredLaunchChildren);
            if (immediateKills.length > 0) {
                await Promise.allSettled(immediateKills);
            }
            if (pendingBlockingLaunchJobs.length > 0) {
                await Promise.race([
                    Promise.allSettled(pendingBlockingLaunchJobs.map((j) => j.launchDone)),
                    new Promise((r) => {
                        const t = setTimeout(r, SHUTDOWN_LAUNCH_WAIT_MS);
                        t.unref();
                    }),
                ]);
                const remainingKills = supervisor.terminateAll();
                if (remainingKills.length > 0) {
                    await Promise.allSettled(remainingKills);
                }
            }
            const cancelDeadline = Date.now() + SHUTDOWN_CANCEL_TIMEOUT_MS;
            if (activeCancelTasks.size > 0) {
                const remaining = Math.max(0, cancelDeadline - Date.now());
                await Promise.race([
                    Promise.allSettled([...activeCancelTasks.values()]),
                    new Promise((r) => {
                        const t = setTimeout(r, remaining);
                        t.unref();
                    }),
                ]);
            }
            const retryPromises = [];
            for (const [runId, pinnedEnv] of [...blockingRunEnvs.entries()]) {
                if (!activeCancelTasks.has(runId)) {
                    retryPromises.push(runCancelDetached(runId, true, pinnedEnv));
                }
            }
            if (retryPromises.length > 0) {
                const remaining = Math.max(0, cancelDeadline - Date.now());
                await Promise.race([
                    Promise.allSettled(retryPromises),
                    new Promise((r) => {
                        const t = setTimeout(r, remaining);
                        t.unref();
                    }),
                ]);
            }
            if (supervisor.hasCancelChildren()) {
                await Promise.allSettled(supervisor.terminateCancels());
            }
            if (backgroundTasks.size > 0) {
                await Promise.race([
                    Promise.allSettled([...backgroundTasks]),
                    new Promise((r) => {
                        const t = setTimeout(r, childKillGraceMs + 500);
                        t.unref();
                    }),
                ]);
            }
            let flushTimedOut = false;
            let flushTimer = null;
            try {
                await Promise.race([
                    writer.flush(),
                    new Promise((r) => {
                        flushTimer = setTimeout(() => {
                            flushTimedOut = true;
                            r();
                        }, shutdownFlushTimeoutMs);
                        flushTimer.unref();
                    }),
                ]);
            }
            finally {
                if (flushTimer !== null) {
                    clearTimeout(flushTimer);
                    flushTimer = null;
                }
            }
            writer.dispose();
            if (flushTimedOut) {
                try {
                    stdout.destroy?.();
                }
                catch { }
            }
            resolveExit();
        };
        const onEnd = () => {
            if (this.shuttingDown)
                clearOnShutdown();
            else
                flushOnEnd();
            void shutdown();
        };
        const onStdinError = () => {
            void shutdown();
        };
        const onSignal = () => {
            void shutdown();
        };
        stdin.on("data", feedChunk);
        stdin.once("end", onEnd);
        stdin.once("close", onEnd);
        stdin.on("error", onStdinError);
        if (installSignalHandlers) {
            process.once("SIGINT", onSignal);
            process.once("SIGTERM", onSignal);
        }
        try {
            if ("readableEnded" in stdin && stdin.readableEnded === true) {
                void shutdown();
            }
            await exitPromise;
        }
        finally {
            stdin.off("data", feedChunk);
            stdin.off("end", onEnd);
            stdin.off("close", onEnd);
            stdin.off("error", onStdinError);
            if (typeof stdin.pause === "function") {
                stdin.pause();
            }
            if (typeof stdin.unref === "function") {
                stdin.unref();
            }
            if (opts.stdin === undefined && typeof stdin.destroy === "function") {
                stdin.destroy();
            }
            if (installSignalHandlers) {
                process.off("SIGINT", onSignal);
                process.off("SIGTERM", onSignal);
            }
        }
        return 0;
    }
}
