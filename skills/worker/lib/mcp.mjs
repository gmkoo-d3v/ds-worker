import { spawn } from "node:child_process";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildRedactor, collectSecretValues, configPath as defaultConfigPath, overlapsPi, readConfigSnapshot, realHome, resolveStateDirFromSnapshot, } from "./config.mjs";
import { STILL_RUNNING_EXIT, isSafeRunId } from "./detach.mjs";
import { DEFAULT_PROTOCOL_VERSION, MAX_LINE_BYTES, MCP_SERVER_NAME, MCP_SERVER_VERSION, SUPPORTED_PROTOCOL_VERSIONS, StdoutJsonRpcWriter, attachRunIdToToolOutput, decodeBoundedBuffer, extractLaunchedRunId, formatToolOutput, isTerminalWaitOutput, isTruncatedTerminalWaitPrefix, negotiateProtocolVersion, trimIncompleteUtf8Tail, } from "./mcp-protocol.mjs";
export { DEFAULT_PROTOCOL_VERSION, MAX_LINE_BYTES, MCP_SERVER_NAME, MCP_SERVER_VERSION, SUPPORTED_PROTOCOL_VERSIONS, negotiateProtocolVersion, trimIncompleteUtf8Tail, };
import { IS_WIN32, callerDir, resolveHome } from "./io.mjs";
import { killProcessTreeWin32 } from "./process-sweep.mjs";
import { CTRL_CHAR_RE, DS_CANCEL_ALLOWED_KEYS, DS_STATUS_ALLOWED_KEYS, DS_WAIT_ALLOWED_KEYS, MAX_ATTACHED_FILES, MCP_TOOLS, expandTildePath, rejectUnknownKeys, sanitizeToolArguments, validateDsRunArgs, } from "./mcp-validation.mjs";
export { MAX_ATTACHED_FILES, MCP_TOOLS };
export const DEFAULT_MAX_CHILD_STDOUT_BYTES = 256 * 1024;
export const DEFAULT_MAX_CHILD_STDERR_BYTES = 32 * 1024;
export const DEFAULT_PROGRESS_INTERVAL_MS = 5000;
export const DEFAULT_CHILD_KILL_GRACE_MS = 250;
const SHUTDOWN_LAUNCH_WAIT_MS = 1500;
const SHUTDOWN_CANCEL_TIMEOUT_MS = 5000;
const DEFAULT_DS_WORKER_SCRIPT = fileURLToPath(new URL("./ds-worker.mjs", import.meta.url));
const MCP_USAGE = `usage: ds-worker mcp [options]
  --config <path>   target config file (default: ${defaultConfigPath})
  -h, --help        show this help`;
function maskFlag(arg) {
    const eq = arg.indexOf("=");
    return eq >= 0 ? `${arg.slice(0, eq)}=...` : arg;
}
function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
function isValidRpcId(value) {
    return typeof value === "string" || (typeof value === "number" && Number.isInteger(value) && Number.isSafeInteger(value));
}
function requestIdKey(id) {
    return `${typeof id}:${String(id)}`;
}
function resolveEffectiveConfigPath(explicitConfig, env, cwd) {
    if (explicitConfig !== undefined && explicitConfig !== "") {
        return resolve(cwd, explicitConfig);
    }
    if (typeof env.DS_CONFIG === "string" && env.DS_CONFIG !== "") {
        return resolve(cwd, env.DS_CONFIG);
    }
    const home = resolveHome(env) || realHome();
    const xdg = typeof env.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME !== ""
        ? env.XDG_CONFIG_HOME
        : (home !== "" ? join(home, ".config") : "");
    return resolve(cwd, xdg !== "" ? join(xdg, "ds-worker", "config") : defaultConfigPath);
}
export function buildMcpRedactor(cfgPath, env) {
    const snapshot = readConfigSnapshot(cfgPath);
    const extraEnvSecrets = [];
    for (const key of Object.keys(env)) {
        const val = env[key];
        if (typeof val !== "string" || val.length < 8)
            continue;
        if (/_API_KEY$/i.test(key)) {
            extraEnvSecrets.push(val);
        }
    }
    const baseRedact = buildRedactor(collectSecretValues(snapshot, env, extraEnvSecrets));
    return (text) => {
        let out = baseRedact(text);
        out = out.replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}/gi, "$1[REDACTED]");
        out = out.replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]");
        out = out.replace(/\bfw_[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]");
        return out;
    };
}
function signalProcessGroup(child, sig) {
    const pid = child.pid;
    if (pid !== undefined && pid > 1) {
        if (IS_WIN32) {
            killProcessTreeWin32(pid);
            return;
        }
        try {
            process.kill(-pid, sig);
            return;
        }
        catch {
            // Fall back to direct child kill when process group is absent or unsupported.
        }
    }
    try {
        child.kill(sig);
    }
    catch { }
}
export async function runMcp(argv, opts = {}) {
    const stdin = opts.stdin ?? process.stdin;
    const stdout = opts.stdout ?? process.stdout;
    const stderr = opts.stderr ?? process.stderr;
    const serverCwd = resolve(opts.cwd ?? callerDir());
    const baseEnv = { ...(opts.env ?? process.env) };
    delete baseEnv.CDPATH;
    let explicitConfig = opts.configPath;
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === "-h" || arg === "--help") {
            stdout.write(`${MCP_USAGE}\n`);
            return 0;
        }
        if (arg === "--config") {
            const val = argv[i + 1];
            i += 1;
            if (val === undefined || val === "" || CTRL_CHAR_RE.test(val) || val.startsWith("--") || val === "-h") {
                stderr.write("ds-worker mcp: missing or invalid value for --config\n");
                return 2;
            }
            if (overlapsPi(val, serverCwd, baseEnv.HOME)) {
                stderr.write(`ds-worker mcp: --config (${val}) overlaps ~/.pi\n`);
                return 2;
            }
            explicitConfig = val;
            continue;
        }
        stderr.write(`ds-worker mcp: unknown option '${maskFlag(arg)}'\n`);
        return 2;
    }
    if (typeof baseEnv.DS_CONFIG === "string" && baseEnv.DS_CONFIG !== "" && overlapsPi(baseEnv.DS_CONFIG, serverCwd, baseEnv.HOME)) {
        stderr.write(`ds-worker mcp: DS_CONFIG (${baseEnv.DS_CONFIG}) overlaps ~/.pi\n`);
        return 2;
    }
    if (typeof baseEnv.DS_STATE_DIR === "string" && baseEnv.DS_STATE_DIR !== "" && overlapsPi(baseEnv.DS_STATE_DIR, serverCwd, baseEnv.HOME)) {
        stderr.write(`ds-worker mcp: DS_STATE_DIR (${baseEnv.DS_STATE_DIR}) overlaps ~/.pi\n`);
        return 2;
    }
    if (typeof baseEnv.XDG_CONFIG_HOME === "string"
        && baseEnv.XDG_CONFIG_HOME !== ""
        && !isAbsolute(baseEnv.XDG_CONFIG_HOME)) {
        baseEnv.XDG_CONFIG_HOME = resolve(serverCwd, baseEnv.XDG_CONFIG_HOME);
    }
    if (typeof baseEnv.XDG_STATE_HOME === "string"
        && baseEnv.XDG_STATE_HOME !== ""
        && !isAbsolute(baseEnv.XDG_STATE_HOME)
        && baseEnv.XDG_STATE_HOME !== "~"
        && !baseEnv.XDG_STATE_HOME.startsWith("~/")) {
        baseEnv.XDG_STATE_HOME = resolve(serverCwd, baseEnv.XDG_STATE_HOME);
    }
    const cfgPath = resolveEffectiveConfigPath(explicitConfig, baseEnv, serverCwd);
    if (overlapsPi(cfgPath, serverCwd, baseEnv.HOME)) {
        stderr.write(`ds-worker mcp: config path (${cfgPath}) overlaps ~/.pi\n`);
        return 2;
    }
    baseEnv.DS_CONFIG = cfgPath;
    const envHasExplicitStateDir = typeof baseEnv.DS_STATE_DIR === "string" && baseEnv.DS_STATE_DIR !== "";
    if (envHasExplicitStateDir) {
        const expandedEnvState = expandTildePath(baseEnv.DS_STATE_DIR, baseEnv);
        const resolvedEnvState = resolve(serverCwd, expandedEnvState);
        if (overlapsPi(expandedEnvState, serverCwd, baseEnv.HOME)
            || overlapsPi(resolvedEnvState, serverCwd, baseEnv.HOME)) {
            stderr.write(`ds-worker mcp: DS_STATE_DIR (${baseEnv.DS_STATE_DIR}) overlaps ~/.pi\n`);
            return 2;
        }
        baseEnv.DS_STATE_DIR = resolvedEnvState;
    }
    else {
        const startupSnapshot = readConfigSnapshot(cfgPath);
        const rawResolvedState = resolveStateDirFromSnapshot(startupSnapshot, baseEnv);
        const resolvedState = rawResolvedState !== "" ? resolve(serverCwd, rawResolvedState) : "";
        if (rawResolvedState !== ""
            && (overlapsPi(rawResolvedState, serverCwd, baseEnv.HOME) || overlapsPi(resolvedState, serverCwd, baseEnv.HOME))) {
            stderr.write(`ds-worker mcp: DS_STATE_DIR (${rawResolvedState}) overlaps ~/.pi\n`);
            return 2;
        }
    }
    const dsWorkerScript = opts.dsWorkerScript ?? DEFAULT_DS_WORKER_SCRIPT;
    const maxLineBytes = opts.maxLineBytes ?? MAX_LINE_BYTES;
    const maxChildStdoutBytes = opts.maxChildStdoutBytes ?? DEFAULT_MAX_CHILD_STDOUT_BYTES;
    const maxChildStderrBytes = opts.maxChildStderrBytes ?? DEFAULT_MAX_CHILD_STDERR_BYTES;
    const progressIntervalMs = opts.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS;
    const childKillGraceMs = opts.childKillGraceMs ?? DEFAULT_CHILD_KILL_GRACE_MS;
    const shutdownFlushTimeoutMs = opts.shutdownFlushTimeoutMs ?? 5000;
    const installSignalHandlers = opts.installSignalHandlers ?? (opts.stdin === undefined && opts.stdout === undefined);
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
        if (overlapsPi(rawState, serverCwd, baseEnv.HOME) || overlapsPi(anchoredState, serverCwd, baseEnv.HOME)) {
            return { ok: false, error: `DS_STATE_DIR (${rawState}) overlaps ~/.pi` };
        }
        return { ok: true, env: { ...baseEnv, DS_STATE_DIR: anchoredState } };
    };
    const writer = new StdoutJsonRpcWriter(stdout);
    const activeJobs = new Map();
    const activeChildren = new Set();
    const cancelChildren = new Set();
    const blockingRunEnvs = new Map();
    const sessionRunEnvs = new Map();
    const MAX_SESSION_RUN_ENVS = 256;
    const rememberSessionRunEnv = (runId, env) => {
        sessionRunEnvs.delete(runId);
        sessionRunEnvs.set(runId, env);
        if (sessionRunEnvs.size > MAX_SESSION_RUN_ENVS) {
            const oldest = sessionRunEnvs.keys().next().value;
            if (oldest !== undefined)
                sessionRunEnvs.delete(oldest);
        }
    };
    const resolveTrackedRunEnv = (runId) => blockingRunEnvs.get(runId) ?? sessionRunEnvs.get(runId);
    const activeCancelTasks = new Map();
    const backgroundTasks = new Set();
    let initialized = false;
    let shuttingDown = false;
    const sendResult = (id, result) => {
        if (shuttingDown)
            return;
        writer.send({ jsonrpc: "2.0", id, result });
    };
    const sendError = (id, code, message) => {
        if (shuttingDown)
            return;
        const redact = buildMcpRedactor(cfgPath, baseEnv);
        writer.send({
            jsonrpc: "2.0",
            id,
            error: { code, message: redact(message) },
        });
    };
    const sendProgress = (token, progress, structuralPrefix, detail) => {
        if (shuttingDown)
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
    const spawnCli = (cliArgs, spawnOpts) => {
        return new Promise((resolveSpawn) => {
            let childEnv;
            if (spawnOpts.envOverride !== undefined) {
                childEnv = spawnOpts.envOverride;
            }
            else {
                const childEnvRes = buildChildEnv();
                if (!childEnvRes.ok) {
                    resolveSpawn({
                        code: null,
                        signal: null,
                        stdout: "",
                        stderr: "",
                        stdoutTruncated: false,
                        stderrTruncated: false,
                        spawnError: childEnvRes.error,
                    });
                    return;
                }
                childEnv = childEnvRes.env;
            }
            let child;
            try {
                child = spawn(process.execPath, [dsWorkerScript, ...cliArgs], {
                    cwd: spawnOpts.cwd,
                    env: { ...childEnv, PWD: spawnOpts.cwd },
                    stdio: ["pipe", "pipe", "pipe"],
                    shell: false,
                    detached: true,
                    windowsHide: true,
                });
            }
            catch (error) {
                resolveSpawn({
                    code: null,
                    signal: null,
                    stdout: "",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    spawnError: error instanceof Error ? error.message : String(error),
                });
                return;
            }
            const outChunks = [];
            let outBytes = 0;
            let outTruncated = false;
            const errChunks = [];
            let errBytes = 0;
            let errTruncated = false;
            let settled = false;
            let exited = false;
            let killPromise = null;
            let exitWaiters = [];
            const notifyExited = () => {
                if (exited)
                    return;
                exited = true;
                const waiters = exitWaiters.splice(0);
                for (const w of waiters)
                    w();
            };
            const managed = {
                child,
                terminate: () => {
                    if (killPromise !== null)
                        return killPromise;
                    killPromise = new Promise((resolveKill) => {
                        if (exited) {
                            resolveKill();
                            return;
                        }
                        let done = false;
                        const finish = () => {
                            if (done)
                                return;
                            done = true;
                            clearTimeout(graceTimer);
                            clearTimeout(hardTimer);
                            resolveKill();
                        };
                        exitWaiters.push(finish);
                        try {
                            child.stdin?.destroy();
                        }
                        catch { }
                        signalProcessGroup(child, "SIGTERM");
                        const graceTimer = setTimeout(() => {
                            if (!exited) {
                                signalProcessGroup(child, "SIGKILL");
                                try {
                                    child.stdout?.destroy();
                                }
                                catch { }
                                try {
                                    child.stderr?.destroy();
                                }
                                catch { }
                            }
                        }, childKillGraceMs);
                        graceTimer.unref();
                        const hardTimer = setTimeout(() => {
                            finish();
                        }, childKillGraceMs + 1000);
                        hardTimer.unref();
                    });
                    return killPromise;
                },
            };
            const childBucket = spawnOpts.isCancel ? cancelChildren : activeChildren;
            childBucket.add(managed);
            if (spawnOpts.attachToJob !== undefined) {
                spawnOpts.attachToJob.currentChild = managed;
            }
            const finish = (result) => {
                if (settled)
                    return;
                settled = true;
                childBucket.delete(managed);
                if (spawnOpts.attachToJob !== undefined && spawnOpts.attachToJob.currentChild === managed) {
                    spawnOpts.attachToJob.currentChild = null;
                }
                notifyExited();
                resolveSpawn(result);
            };
            child.stdout?.on("data", (chunk) => {
                if (outTruncated)
                    return;
                const remaining = maxChildStdoutBytes - outBytes;
                if (chunk.length <= remaining) {
                    outChunks.push(chunk);
                    outBytes += chunk.length;
                }
                else {
                    if (remaining > 0) {
                        outChunks.push(Buffer.from(chunk.subarray(0, remaining)));
                        outBytes += remaining;
                    }
                    outTruncated = true;
                }
            });
            child.stdout?.on("error", () => { });
            child.stderr?.on("data", (chunk) => {
                if (errTruncated)
                    return;
                const remaining = maxChildStderrBytes - errBytes;
                if (chunk.length <= remaining) {
                    errChunks.push(chunk);
                    errBytes += chunk.length;
                }
                else {
                    if (remaining > 0) {
                        errChunks.push(Buffer.from(chunk.subarray(0, remaining)));
                        errBytes += remaining;
                    }
                    errTruncated = true;
                }
            });
            child.stderr?.on("error", () => { });
            child.stdin?.on("error", () => { });
            child.once("error", (err) => {
                finish({
                    code: null,
                    signal: null,
                    stdout: "",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    spawnError: err.message,
                });
            });
            child.once("close", (code, signal) => {
                finish({
                    code,
                    signal,
                    stdout: decodeBoundedBuffer(outChunks, outBytes, outTruncated),
                    stderr: decodeBoundedBuffer(errChunks, errBytes, errTruncated),
                    stdoutTruncated: outTruncated,
                    stderrTruncated: errTruncated,
                    spawnError: null,
                });
            });
            if (spawnOpts.stdinText !== undefined) {
                try {
                    child.stdin?.end(spawnOpts.stdinText, "utf8");
                }
                catch { }
            }
            else {
                try {
                    child.stdin?.end();
                }
                catch { }
            }
        });
    };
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
        if (shuttingDown && !allowDuringShutdown)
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
                // Best-effort cancel.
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
    const clearJobTimers = (job) => {
        if (job.progressTimer !== null) {
            clearInterval(job.progressTimer);
            job.progressTimer = null;
        }
        if (job.launchCancelTimer !== null) {
            clearTimeout(job.launchCancelTimer);
            job.launchCancelTimer = null;
        }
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
                // Launch is still in flight; allow --detach to return run_id briefly so we can
                // invoke `ds-worker cancel <run_id>`, with a bounded safety net if launch hangs.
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
        // For ds_wait / ds_status / ds_cancel: kill ONLY the helper subprocess.
        // Never cancel the detached worker on disk when ds_wait is cancelled.
        if (job.currentChild !== null) {
            void job.currentChild.terminate();
        }
    };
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
        // Resolve and pin the child environment ONCE per ds_run so config edits mid-run
        // cannot split launch, wait, and cancel/shutdown across different DS_STATE_DIRs.
        const launchEnvRes = buildChildEnv();
        if (!launchEnvRes.ok) {
            sendResult(id, makeToolError(launchEnvRes.error));
            return;
        }
        const launchEnv = launchEnvRes.env;
        // Register job slot synchronously BEFORE awaiting --detach to eliminate
        // any pre-launch cancellation race window.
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
        // NEVER pass "--" before "-": ds-worker treats "-- -" as literal prompt "-".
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
            if (shuttingDown)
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
                if (!job.suppressResponse && !shuttingDown) {
                    sendResult(id, { content: [{ type: "text", text }], isError: true });
                }
                return;
            }
            let progressSeq = 0;
            if (progressToken !== undefined && !job.cancelled && !shuttingDown) {
                progressSeq += 1;
                sendProgress(progressToken, progressSeq, `run=${runId} role=${v.role} state=running`);
            }
            if (v.detach) {
                const text = formatToolOutput(launchRes, redact, maxChildStdoutBytes);
                if (!job.suppressResponse && !shuttingDown) {
                    sendResult(id, { content: [{ type: "text", text }], isError: false });
                }
                return;
            }
            if (progressToken !== undefined && progressIntervalMs > 0 && !job.cancelled && !shuttingDown) {
                job.progressTimer = setInterval(() => {
                    if (job.cancelled || shuttingDown) {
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
            if (shuttingDown)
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
                if (!job.suppressResponse && !shuttingDown) {
                    sendResult(id, { content: [{ type: "text", text }], isError: true });
                }
                return;
            }
            blockingRunEnvs.delete(runId);
            const text = formatToolOutput(waitRes, finalRedact, maxChildStdoutBytes);
            const isError = waitRes.code !== 0;
            if (!job.suppressResponse && !shuttingDown) {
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
            if (job.suppressResponse || shuttingDown)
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
                if (job.cancelled || shuttingDown) {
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
            if (job.suppressResponse || shuttingDown)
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
            if (job.suppressResponse || shuttingDown)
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
    const toolHandlers = new Map([
        ["ds_run", executeDsRun],
        ["ds_status", (id, args) => executeDsStatus(id, args)],
        ["ds_wait", executeDsWait],
        ["ds_cancel", (id, args) => executeDsCancel(id, args)],
    ]);
    const handleMessage = (rawLine) => {
        if (shuttingDown)
            return;
        const trimmedBuf = rawLine.length > 0 && rawLine[rawLine.length - 1] === 0x0d
            ? rawLine.subarray(0, rawLine.length - 1)
            : rawLine;
        if (trimmedBuf.length === 0)
            return;
        let text;
        try {
            text = new TextDecoder("utf-8", { fatal: true }).decode(trimmedBuf);
        }
        catch {
            sendError(null, -32700, "Parse error: invalid UTF-8");
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(text);
        }
        catch {
            sendError(null, -32700, "Parse error: malformed JSON");
            return;
        }
        if (!isPlainObject(parsed)) {
            sendError(null, -32600, "Invalid Request");
            return;
        }
        const hasId = Object.hasOwn(parsed, "id");
        const rawId = hasId ? parsed.id : undefined;
        if (hasId && !isValidRpcId(rawId)) {
            sendError(null, -32600, "Invalid Request: invalid id");
            return;
        }
        const id = hasId ? rawId : null;
        if (!Object.hasOwn(parsed, "jsonrpc") || parsed.jsonrpc !== "2.0") {
            sendError(id, -32600, "Invalid Request: jsonrpc must be '2.0'");
            return;
        }
        if (!Object.hasOwn(parsed, "method") || typeof parsed.method !== "string" || parsed.method === "") {
            sendError(id, -32600, "Invalid Request: method must be a non-empty string");
            return;
        }
        if (id !== null && activeJobs.has(requestIdKey(id))) {
            sendError(id, -32600, "Invalid Request: duplicate in-flight request id");
            return;
        }
        const method = parsed.method;
        const hasParams = Object.hasOwn(parsed, "params");
        const params = hasParams ? parsed.params : undefined;
        if (method === "notifications/initialized") {
            if (id !== null)
                sendResult(id, {});
            return;
        }
        if (method === "notifications/cancelled") {
            if (isPlainObject(params) && Object.hasOwn(params, "requestId") && isValidRpcId(params.requestId)) {
                handleCancelNotification(params.requestId);
            }
            return;
        }
        if (method === "initialize") {
            if (id === null)
                return;
            if (params !== undefined && !isPlainObject(params)) {
                sendError(id, -32602, "Invalid params: initialize params must be an object");
                return;
            }
            const requestedVer = params !== undefined && Object.hasOwn(params, "protocolVersion")
                ? params.protocolVersion
                : undefined;
            const negotiatedVer = negotiateProtocolVersion(requestedVer);
            initialized = true;
            sendResult(id, {
                protocolVersion: negotiatedVer,
                capabilities: { tools: {} },
                serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
            });
            return;
        }
        if (method === "ping") {
            if (id === null)
                return;
            sendResult(id, {});
            return;
        }
        if (method === "tools/list") {
            if (id === null)
                return;
            if (!initialized) {
                sendError(id, -32002, "Server not initialized");
                return;
            }
            if (params !== undefined && !isPlainObject(params)) {
                sendError(id, -32602, "Invalid params: tools/list params must be an object");
                return;
            }
            sendResult(id, { tools: MCP_TOOLS });
            return;
        }
        if (method === "tools/call") {
            if (id === null)
                return;
            if (!initialized) {
                sendError(id, -32002, "Server not initialized");
                return;
            }
            if (!isPlainObject(params)) {
                sendError(id, -32602, "Invalid params: tools/call params must be an object");
                return;
            }
            const toolName = Object.hasOwn(params, "name") ? params.name : undefined;
            if (typeof toolName !== "string") {
                sendError(id, -32602, "Invalid params: tool name must be a string");
                return;
            }
            const handler = toolHandlers.get(toolName);
            if (handler === undefined) {
                sendError(id, -32602, `Invalid params: unknown tool '${toolName}'`);
                return;
            }
            const rawArgs = Object.hasOwn(params, "arguments") ? params.arguments : undefined;
            const sanitized = sanitizeToolArguments(rawArgs);
            if (!sanitized.ok) {
                sendError(id, -32602, sanitized.message);
                return;
            }
            let progressToken;
            if (Object.hasOwn(params, "_meta") && isPlainObject(params._meta) && Object.hasOwn(params._meta, "progressToken")) {
                const pt = params._meta.progressToken;
                if (typeof pt === "string" || (typeof pt === "number" && Number.isFinite(pt))) {
                    progressToken = pt;
                }
            }
            trackBackground((async () => {
                try {
                    await handler(id, sanitized.args, progressToken);
                }
                catch (error) {
                    if (!shuttingDown) {
                        sendError(id, -32603, `Internal error: ${error instanceof Error ? error.message : String(error)}`);
                    }
                }
            })());
            return;
        }
        // Answer -32601 immediately for unknown methods even before initialize!
        if (id !== null) {
            sendError(id, -32601, `Method not found: ${method}`);
        }
    };
    let lineChunks = [];
    let lineBytes = 0;
    let droppingOversize = false;
    const lastBufferedByte = () => {
        for (let i = lineChunks.length - 1; i >= 0; i -= 1) {
            const c = lineChunks[i];
            if (c.length > 0)
                return c[c.length - 1];
        }
        return null;
    };
    const feedChunk = (chunk) => {
        if (shuttingDown)
            return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
        let offset = 0;
        while (offset < buf.length) {
            const nl = buf.indexOf(0x0a, offset);
            if (droppingOversize) {
                if (nl === -1)
                    return;
                droppingOversize = false;
                offset = nl + 1;
                sendError(null, -32600, "Invalid Request: line exceeds maximum byte limit");
                continue;
            }
            const segEnd = nl === -1 ? buf.length : nl;
            const segLen = segEnd - offset;
            const total = lineBytes + segLen;
            if (nl === -1) {
                const lastByte = segLen > 0 ? buf[segEnd - 1] : lastBufferedByte();
                const allowTrailingCr = total === maxLineBytes + 1 && lastByte === 0x0d;
                if (total > maxLineBytes && !allowTrailingCr) {
                    lineChunks.length = 0;
                    lineBytes = 0;
                    droppingOversize = true;
                    return;
                }
                if (segLen > 0) {
                    lineChunks.push(Buffer.from(buf.subarray(offset, segEnd)));
                    lineBytes += segLen;
                }
                return;
            }
            const lastBeforeNl = segLen > 0 ? buf[segEnd - 1] : lastBufferedByte();
            const payloadLen = total - (lastBeforeNl === 0x0d ? 1 : 0);
            if (payloadLen > maxLineBytes) {
                lineChunks.length = 0;
                lineBytes = 0;
                offset = nl + 1;
                sendError(null, -32600, "Invalid Request: line exceeds maximum byte limit");
                continue;
            }
            const lineBuf = lineChunks.length === 0
                ? buf.subarray(offset, segEnd)
                : (lineChunks.push(buf.subarray(offset, segEnd)), Buffer.concat(lineChunks, total));
            lineChunks.length = 0;
            lineBytes = 0;
            offset = nl + 1;
            handleMessage(lineBuf);
        }
    };
    let resolveExit = () => { };
    const exitPromise = new Promise((res) => {
        resolveExit = res;
    });
    const shutdown = async () => {
        if (shuttingDown)
            return;
        shuttingDown = true;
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
        const immediateKills = [...activeChildren]
            .filter((child) => !deferredLaunchChildren.has(child))
            .map((child) => child.terminate());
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
            const remainingKills = [...activeChildren].map((child) => child.terminate());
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
        if (cancelChildren.size > 0) {
            await Promise.allSettled([...cancelChildren].map((c) => c.terminate()));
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
    const onData = (chunk) => {
        feedChunk(chunk);
    };
    const onEnd = () => {
        if (!shuttingDown) {
            const trailingCr = lineBytes > 0 && lastBufferedByte() === 0x0d ? 1 : 0;
            const effectiveBytes = lineBytes - trailingCr;
            if (droppingOversize || effectiveBytes > maxLineBytes) {
                lineChunks.length = 0;
                lineBytes = 0;
                droppingOversize = false;
                sendError(null, -32600, "Invalid Request: line exceeds maximum byte limit");
            }
            else if (lineBytes > 0) {
                const trailing = Buffer.concat(lineChunks, lineBytes);
                lineChunks.length = 0;
                lineBytes = 0;
                handleMessage(trailing);
            }
        }
        else {
            lineChunks.length = 0;
            lineBytes = 0;
            droppingOversize = false;
        }
        void shutdown();
    };
    const onStdinError = () => {
        void shutdown();
    };
    const onSignal = () => {
        void shutdown();
    };
    stdin.on("data", onData);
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
        stdin.off("data", onData);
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
