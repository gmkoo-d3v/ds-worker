import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fchmodSync, fsyncSync, mkdirSync, mkdtempSync, openSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { RefusalError, estimateTokens, loadAttachmentsNoFollow, runAgentLoop } from "./agent-loop.mjs";
import { LockHeldError, applyNamed, lock, promoteStagedResultFile, readJsonResultFile, readLifecycleDetailed, readValidStagedResult, writeLifecycle } from "./apply.mjs";
import { fold } from "./capture.mjs";
import { buildRedactor, canonicalPath, collectSecretValues, configPath, detectLegacyV2Config, normalizeEffort, overlapsPi, pathsOverlap, protectedPaths, readConfigSnapshot, realHome, redactJsonValue, resolveAllowDotenv, resolveRoleConfig, resolveStateDirFromSnapshot, sandboxPolicy, shouldBlockProjectSecrets, verifyNetworkPolicy, } from "./config.mjs";
import { DEFAULT_PROGRESS_INTERVAL_SEC, DetachRefusalError, RESULT_MAX_BYTES, STAGED_RESULT_FILENAME, allocateDetachedRunDir, isSafeRunId, readDetachedMetaDetailed, resolveDetachedRunDir, runCancel, runStatus, runWait, serializeBoundedResultJson, spawnDetachedRun, startProgressHeartbeat, updateDetachedCompleted, } from "./detach.mjs";
import { DEFAULT_GC_TTL_MS, parseDurationMs, runGc } from "./gc.mjs";
import { HelperLaunchRefusal, HelperSweepError, removeRunInHelperSandboxSync, runBashInHands, runHelperInSandbox } from "./hands.mjs";
import { deserializeCapture, serializeCapture } from "./helper-runner.mjs";
import { validateV3Endpoint } from "./http-client.mjs";
import { IS_WIN32, callerDir, foldPath, headLines, insideFolder, onPath, openNoFollowSync, resolveHome, settle, stripTrailingSep, tailLines } from "./io.mjs";
import { allocateRunPath, prepareRunInto, removeRun, runStamp, stateChild, writerRefusal } from "./isolated-copy.mjs";
import { executionOf, exitWithFailOnVerdict, outcomeOf, totalReserveMs } from "./outcome.mjs";
import { DeadlineExceeded, armDeadlineTimer } from "./process-watchdog.mjs";
import { finalSweep } from "./process-sweep.mjs";
import { buildUserMessage, getRolePrompt } from "./prompts.mjs";
import { SYSTEM_DENY_ROOTS, USER_SECRET_SUBPATHS, ensureMktempShim, isOsSandboxSupportedPlatform, sandboxBackendForPlatform, v3SandboxProblem } from "./sandbox.mjs";
import { isProjectSecretPath, projectSecretBlockedMessage } from "./tools.mjs";
import { runConnect } from "./connect.mjs";
import { runMcp } from "./mcp.mjs";
import { runSetup } from "./setup.mjs";
import { runUi } from "./ui.mjs";
const PROCESS_START_MS = performance.now();
const DS_WORKER_ENTRY = fileURLToPath(import.meta.url);
const MAX_TIME_LIMIT_SEC = BigInt(Number.MAX_SAFE_INTEGER);
const USAGE = `ds-worker — standalone zero-dependency delegated subagent runner (v3).
The caller is the supervisor: what this prints is a claim to verify.

  ds-worker <role> [options] "<prompt>"        ("-" reads the prompt from stdin)
  ds-worker status <run> [--json]              inspect a detached or recorded run's status
  ds-worker wait <run> [--timeout <sec>] [--poll-ms <ms>] [--fail-on-verdict] [--json]
                                               wait for a detached run to finish (exit 7 if still running)
  ds-worker cancel <run> [--json]              cancel a running detached run via SIGTERM
  ds-worker setup [options]                    configure endpoints, presets, roles, and defaults (--gui for browser UI)
  ds-worker ui [--port <n>] [--no-open] [--config <path>]
                                               open local web control center (127.0.0.1 only)
  ds-worker mcp [--config <path>]              start zero-dependency stdio MCP bridge
  ds-worker connect [list|core|all|<tool...>] [--unlink]
                                               link ds-worker skill into coding tools (claude/codex/agy/gemini/opencode/omp/hermes)
  ds-worker connect codex --mcp [--unlink]     link Codex skill and configure [mcp_servers.ds-worker] (--unlink removes it)
  ds-worker apply <run> [--allow-flagged] [--allow-verify-dirty]
                                               write a worker run's change into its folder
  ds-worker gc [--older-than <dur>] [--dry-run] [--yes] [--include-unapplied] [--json]
                                               clean expired runs, reader logs, and dead locks

roles:
  explorer   read-only: map code, repeat a search, gather candidates
  reviewer   read-only: diagnose a log, a stack trace, a diff
  worker     make a tightly specified change in an isolated copy under DS_STATE_DIR/runs
  critic     0-tool document audit (requires --file)
  direct     0-tool single request with --file contents inlined

options:
  --file <path>              attach a file (repeatable)
  --model <name>             override model for this call
  --endpoint <url>           override OpenAI-compatible endpoint URL
  --api-key-env <VAR>        override env var name holding the API key
  --effort <level>           override reasoning effort (none|low|medium|high|max|off|minimal|xhigh)
  --variant <level>          alias for --effort
  --wire <chat|responses>    override wire protocol (responses only for critic/direct)
  --max-runtime <sec>        give the run up after this long
  --detach                   start in background and return immediately with run ID & PID
  --json                     print the result as one JSON v2 object
  --fail-on-verdict          exit 6 when worker is not DONE or critic is FIX_NEEDED
  --allow-dotenv             allow project secret files (.env, private keys) on remote endpoints
  --quiet                    suppress summary and progress heartbeats on stderr (keep errors)
  --progress-interval <sec>  periodic progress heartbeat on stderr (default 60, 0 = never)
not for direct:
  --dir <path>               where the agent works (default: the current directory)
  --idle-timeout <sec>       give the run up after this long without stream progress (0 disables idle timeout; bounded by --max-runtime)
worker only:
  --verify <command>         run this in the copy afterwards and report its real result

apply: <run> is the result's run, or its folder under DS_STATE_DIR/runs. Refuses (exit 2)
  any run that is not CLEAN_RESULT + verdict DONE (or VERIFY_DIRTY + DONE with
  --allow-verify-dirty, which applies patch A only), flagged paths without --allow-flagged,
  changed target files, unsafe or .git paths, or active locks.

exit: 0 done, 1 failed, 2 refused/not started, 3 sandbox not applied, 4 no final report,
  5 --verify failed, 6 non-passing verdict (--fail-on-verdict), 7 still running (wait --timeout),
  124 timeout, 130 cancelled
`;
class Refusal extends Error {
    code;
    sweepOk;
    survivors;
    constructor(message, code = 2, sweepOk = true, survivors = []) {
        super(message);
        this.code = code;
        this.sweepOk = sweepOk;
        this.survivors = survivors;
    }
}
let activeRedact = buildRedactor([]);
const lifecycle = { run: "", started: false };
const cancel = new AbortController();
let outputJson = false;
let activeDetachedContext = null;
function usage() {
    process.stderr.write(USAGE);
    throw new Refusal("");
}
function isOptionLikeValue(v) {
    return v.startsWith("--") || v === "-h" || v === "-q";
}
function maskFlag(arg) {
    const eq = arg.indexOf("=");
    return eq >= 0 ? `${arg.slice(0, eq)}=...` : arg;
}
function stopIfCancelled() {
    if (cancel.signal.aborted && !lifecycle.started)
        throw new Refusal("cancelled before the run started", 130);
}
function onSignal() {
    cancel.abort();
}
function safeJson(value, opts) {
    return JSON.stringify(redactJsonValue(value, activeRedact, opts), null, 2);
}
function stripDataVolumePrefix(pathStr) {
    return pathStr.replace(/^\/System\/Volumes\/Data(?=\/|$)/i, "") || "/";
}
function isSameOrInsidePath(child, parent) {
    const c = foldPath(stripTrailingSep(child));
    const p = foldPath(stripTrailingSep(parent));
    if (c === "" || p === "")
        return false;
    if (parse(p).root === p)
        return c.startsWith(p);
    return c === p || c.startsWith(`${p}${sep}`);
}
function hasGitSegment(pathStr) {
    return pathStr.split(IS_WIN32 ? /[\\/]/ : "/").some((part) => part !== "" && fold(part) === ".git");
}
function isInsidePi(pathStr, base) {
    const candidates = [resolve(base, pathStr), canonicalPath(pathStr, base)];
    const homes = new Set([realHome(), resolveHome(process.env), process.env.HOME]);
    for (const h of homes) {
        if (!h)
            continue;
        const piRaw = resolve(h, ".pi");
        const piCan = canonicalPath(piRaw);
        for (const c of candidates) {
            if (isSameOrInsidePath(c, piRaw) || isSameOrInsidePath(c, piCan))
                return true;
        }
    }
    return false;
}
function collectCliFileDeniedRoots(stateDir, base) {
    const out = new Set();
    const add = (p) => {
        if (p === "")
            return;
        out.add(p);
        const can = canonicalPath(p, base);
        out.add(can);
        const stripped = stripDataVolumePrefix(can);
        if (stripped !== can)
            out.add(stripped);
    };
    for (const prot of protectedPaths(stateDir, base))
        add(prot);
    for (const sysRoot of SYSTEM_DENY_ROOTS)
        add(sysRoot);
    add("/etc");
    add("/private/etc");
    if (process.platform === "linux") {
        add("/proc");
        add("/sys");
    }
    const homes = new Set();
    const rh = realHome();
    if (rh !== "")
        homes.add(rh);
    const envHome = resolveHome(process.env);
    if (envHome !== "")
        homes.add(envHome);
    if (typeof process.env.HOME === "string" && process.env.HOME !== "")
        homes.add(process.env.HOME);
    for (const h of homes) {
        for (const sub of USER_SECRET_SUBPATHS) {
            add(join(h, sub));
        }
    }
    if (typeof process.env.XDG_CONFIG_HOME === "string" && process.env.XDG_CONFIG_HOME !== "") {
        add(join(process.env.XDG_CONFIG_HOME, "ds-worker"));
        add(join(process.env.XDG_CONFIG_HOME, "opencode"));
    }
    return [...out];
}
function sleepSyncMs(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function renameWithWinRetry(src, dst) {
    const maxAttempts = IS_WIN32 ? 3 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
            renameSync(src, dst);
            return;
        }
        catch (error) {
            const code = error?.code;
            if (IS_WIN32 && attempt + 1 < maxAttempts && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
                if (code === "EPERM" || code === "EACCES") {
                    try {
                        chmodSync(dst, 0o666);
                    }
                    catch { }
                    try {
                        chmodSync(src, 0o666);
                    }
                    catch { }
                }
                sleepSyncMs(20);
                continue;
            }
            throw error;
        }
    }
}
function fsyncDirBestEffort(dir) {
    if (IS_WIN32)
        return;
    let dfd = null;
    try {
        dfd = openSync(dir, constants.O_RDONLY);
        fsyncSync(dfd);
    }
    catch {
    }
    finally {
        if (dfd !== null)
            try {
                closeSync(dfd);
            }
            catch { }
    }
}
function stageResultAtomically(runDir, record) {
    const tmp = join(runDir, `.result-${randomBytes(8).toString("hex")}`);
    const staged = join(runDir, STAGED_RESULT_FILENAME);
    const safe = serializeBoundedResultJson(record, activeRedact, RESULT_MAX_BYTES);
    const fd = openNoFollowSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
        if (!IS_WIN32)
            fchmodSync(fd, 0o600);
        writeFileSync(fd, safe);
        fsyncSync(fd);
    }
    catch (error) {
        try {
            closeSync(fd);
        }
        catch { }
        try {
            rmSync(tmp, { force: true });
        }
        catch { }
        throw error;
    }
    closeSync(fd);
    try {
        renameWithWinRetry(tmp, staged);
        fsyncDirBestEffort(runDir);
        return { staged, serialized: safe };
    }
    catch (error) {
        rmSync(tmp, { force: true });
        throw error;
    }
}
function syncDegradedResult(result, serialized) {
    if (result.outcome !== "FAILED" && serialized.includes("\"outcome\":\"FAILED\"")) {
        try {
            const parsed = JSON.parse(serialized);
            if (parsed.outcome === "FAILED") {
                return {
                    ...result,
                    outcome: "FAILED",
                    execution: "failed",
                    verdict: null,
                    exit: 1,
                    status: "failed",
                    text: typeof parsed.text === "string" ? parsed.text : "",
                    errors: Array.isArray(parsed.errors) ? parsed.errors.filter((e) => typeof e === "string") : ["result.json exceeded 16 MiB limit"],
                    changed_files: null,
                    excluded: null,
                    flagged: null,
                    ignored: null,
                    patch: null,
                    patch_sha256: null,
                    verify: null,
                    verify_changes: null,
                };
            }
        }
        catch { }
    }
    return result;
}
function publishStagedResult(runDir, staged) {
    const final = join(runDir, "result.json");
    try {
        renameSync(staged, final);
        fsyncDirBestEffort(runDir);
    }
    catch (error) {
        if (error.code === "ENOENT" && existsSync(final)) {
            return;
        }
        throw error;
    }
}
async function acquireRunLock(stateDir, key, kind, deadlineMs) {
    const maxAttempts = 8;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
            return lock(stateDir, key, key, [], kind);
        }
        catch (error) {
            if (error instanceof LockHeldError
                && error.message.includes("another gc is running")
                && attempt + 1 < maxAttempts
                && !cancel.signal.aborted
                && (!Number.isFinite(deadlineMs) || performance.now() < deadlineMs)) {
                await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
                continue;
            }
            throw error;
        }
    }
    return lock(stateDir, key, key, [], kind);
}
function writeV3Log(path, content) {
    try {
        writeFileSync(path, content, { mode: 0o600 });
    }
    catch { }
}
async function parseArgs(argv, snapshot) {
    if (argv.length === 0)
        usage();
    const roleArg = argv[0] ?? "";
    if (roleArg === "-h" || roleArg === "--help")
        usage();
    if (!["explorer", "reviewer", "worker", "critic", "direct"].includes(roleArg)) {
        throw new Refusal(`unknown role '${roleArg}' (expected: explorer | reviewer | worker | critic | direct)`);
    }
    const role = roleArg;
    const defaultIdle = process.env.DS_IDLE_TIMEOUT || snapshot.entries.get("DS_IDLE_TIMEOUT") || "1200";
    const defaultMax = process.env.DS_MAX_RUNTIME || snapshot.entries.get("DS_MAX_RUNTIME") || "3600";
    let model = "";
    let modelExplicit = false;
    let endpoint = "";
    let apiKeyEnv;
    let effort = "";
    let wire = "";
    let dir = "";
    let variant = "";
    let verify = "";
    let json = false;
    let failOnVerdict = false;
    let allowDotenv = false;
    let quiet = false;
    let detach = false;
    let internalDetachedRun = null;
    let progress = String(DEFAULT_PROGRESS_INTERVAL_SEC);
    const files = [];
    let prompt = "";
    let idleTimeout = defaultIdle;
    let maxRuntime = defaultMax;
    let stdinUsed = false;
    const valueFlags = new Set([
        "--file", "--model", "--endpoint", "--api-key-env", "--effort", "--wire",
        "--max-runtime", "--dir", "--variant", "--idle-timeout", "--verify", "--progress-interval",
        "--internal-detached-run",
    ]);
    let preJson = false;
    let preMaxRaw = defaultMax;
    let preMaxMissing = false;
    for (let i = 1; i < argv.length; i += 1) {
        const a = argv[i] ?? "";
        if (a === "--")
            break;
        if (a === "-h" || a === "--help")
            usage();
        if (a === "--json")
            preJson = true;
        else if (a === "--max-runtime") {
            const next = argv[i + 1] ?? "";
            if (i + 1 >= argv.length || next === "" || isOptionLikeValue(next)) {
                preMaxMissing = true;
            }
            else {
                preMaxRaw = next;
                preMaxMissing = false;
                i += 1;
            }
        }
        else if (valueFlags.has(a)) {
            const next = argv[i + 1] ?? "";
            if (i + 1 < argv.length && next !== "" && !isOptionLikeValue(next))
                i += 1;
        }
    }
    outputJson = preJson;
    if (preMaxMissing) {
        throw new Refusal("--max-runtime needs a value");
    }
    if (!/^\d+$/.test(preMaxRaw)) {
        throw new Refusal("time limits must be whole seconds");
    }
    const preMaxBig = BigInt(preMaxRaw);
    if (preMaxBig <= 0n) {
        throw new Refusal("--max-runtime must be greater than zero");
    }
    if (preMaxBig > MAX_TIME_LIMIT_SEC) {
        throw new Refusal("--max-runtime is out of range");
    }
    const preMaxSec = Number(preMaxRaw);
    const deadlineMs = PROCESS_START_MS + preMaxSec * 1000;
    if (performance.now() >= deadlineMs) {
        throw new Refusal("max-runtime exceeded during startup", 124);
    }
    let index = 1;
    while (index < argv.length) {
        const arg = argv[index] ?? "";
        const value = argv[index + 1] ?? "";
        if (arg === "--session" || arg === "--continue" || arg.startsWith("--session=")) {
            throw new Refusal("--session and --continue were removed in ds-worker v3; every run starts fresh");
        }
        if (arg === "--api-key" || arg.startsWith("--api-key=")) {
            throw new Refusal("--api-key is forbidden on argv (use --api-key-env or configure DS_API_KEY in 0600 config)");
        }
        if (arg === "--raw") {
            throw new Refusal("--raw was removed in ds-worker v3; use --json");
        }
        if (role === "direct" && ["--dir", "--idle-timeout"].includes(arg)) {
            throw new Refusal(`direct: ${arg} does not apply to 0-tool single-request calls`);
        }
        if (arg === "--verify" && role !== "worker")
            throw new Refusal(`${arg} is for the worker role`);
        if (valueFlags.has(arg) && (value === "" || isOptionLikeValue(value))) {
            throw new Refusal(`${arg} needs a value`);
        }
        switch (arg) {
            case "--file": {
                const file = IS_WIN32 ? (isAbsolute(value) ? value : resolve(callerDir(), value)) : (value.startsWith("/") ? value : `${callerDir()}/${value}`);
                let exists = false;
                try {
                    exists = statSync(file).isFile();
                }
                catch { }
                if (!exists)
                    throw new Refusal(`--file ${value} does not exist`);
                files.push(file);
                index += 1;
                break;
            }
            case "--model":
                model = value;
                modelExplicit = true;
                index += 1;
                break;
            case "--endpoint":
                endpoint = value;
                index += 1;
                break;
            case "--api-key-env":
                apiKeyEnv = value;
                index += 1;
                break;
            case "--effort": {
                try {
                    effort = normalizeEffort("--effort", value);
                }
                catch (error) {
                    throw new Refusal(error instanceof Error ? error.message : String(error));
                }
                index += 1;
                break;
            }
            case "--variant": {
                try {
                    variant = normalizeEffort("--variant", value);
                }
                catch (error) {
                    throw new Refusal(error instanceof Error ? error.message : String(error));
                }
                index += 1;
                break;
            }
            case "--wire":
                wire = value;
                index += 1;
                break;
            case "--max-runtime":
                maxRuntime = value;
                index += 1;
                break;
            case "--dir":
                dir = value;
                index += 1;
                break;
            case "--idle-timeout":
                idleTimeout = value;
                index += 1;
                break;
            case "--verify":
                verify = value;
                index += 1;
                break;
            case "--progress-interval":
                progress = value;
                index += 1;
                break;
            case "--internal-detached-run":
                internalDetachedRun = value;
                index += 1;
                break;
            case "--detach":
                detach = true;
                break;
            case "--json":
                json = true;
                outputJson = true;
                break;
            case "--fail-on-verdict":
                failOnVerdict = true;
                break;
            case "--allow-dotenv":
                allowDotenv = true;
                break;
            case "--quiet":
                quiet = true;
                break;
            case "-h":
            case "--help": usage();
            case "--": {
                const rest = argv.slice(index + 1).join(" ");
                prompt = prompt === "" ? rest : `${prompt} ${rest}`;
                index = argv.length;
                continue;
            }
            case "-": {
                if (stdinUsed)
                    throw new Refusal("no prompt given");
                stdinUsed = true;
                const fromStdin = await new Promise((resolveStdin, rejectStdin) => {
                    const chunks = [];
                    let settled = false;
                    let stopTimer = () => { };
                    const cleanup = () => {
                        stopTimer();
                        cancel.signal.removeEventListener("abort", stop);
                        process.stdin.off("data", onData);
                        process.stdin.off("error", onError);
                        process.stdin.off("end", onEnd);
                    };
                    const stop = () => {
                        if (settled)
                            return;
                        settled = true;
                        cleanup();
                        process.stdin.destroy();
                        resolveStdin("");
                    };
                    const onTimeout = () => {
                        if (settled)
                            return;
                        settled = true;
                        cleanup();
                        process.stdin.destroy();
                        rejectStdin(new Refusal("max-runtime exceeded while reading prompt from stdin", 124));
                    };
                    const onData = (chunk) => { chunks.push(chunk); };
                    const onError = (err) => {
                        if (settled)
                            return;
                        settled = true;
                        cleanup();
                        rejectStdin(new Refusal(`could not read prompt from stdin: ${err.message}`));
                    };
                    const onEnd = () => {
                        if (settled)
                            return;
                        settled = true;
                        cleanup();
                        resolveStdin(Buffer.concat(chunks).toString("utf8").replace(/\0/g, "").replace(/\n+$/, ""));
                    };
                    cancel.signal.addEventListener("abort", stop, { once: true });
                    process.stdin.on("data", onData);
                    process.stdin.on("error", onError);
                    process.stdin.on("end", onEnd);
                    stopTimer = armDeadlineTimer(deadlineMs, onTimeout);
                });
                stopIfCancelled();
                if (fromStdin !== "")
                    prompt = prompt === "" ? fromStdin : `${prompt} ${fromStdin}`;
                break;
            }
            default:
                if (arg.startsWith("-"))
                    throw new Refusal(`unknown option '${maskFlag(arg)}'`);
                prompt = prompt === "" ? arg : `${prompt} ${arg}`;
                break;
        }
        index += 1;
    }
    if (prompt === "")
        throw new Refusal("no prompt given");
    if (detach && internalDetachedRun !== null) {
        throw new Refusal("--detach cannot be combined with --internal-detached-run");
    }
    if (internalDetachedRun !== null && !isSafeRunId(internalDetachedRun)) {
        throw new Refusal("invalid --internal-detached-run identifier");
    }
    if (detach && prompt.replace(/\0/g, "").replace(/\n+$/, "") === "") {
        throw new Refusal("no prompt given");
    }
    if (!/^\d+$/.test(idleTimeout) || !/^\d+$/.test(maxRuntime) || !/^\d+$/.test(progress)) {
        throw new Refusal("time limits must be whole seconds");
    }
    const max = BigInt(maxRuntime);
    if (max <= 0n)
        throw new Refusal("--max-runtime must be greater than zero");
    if (max > MAX_TIME_LIMIT_SEC)
        throw new Refusal("--max-runtime is out of range");
    if (BigInt(idleTimeout) > MAX_TIME_LIMIT_SEC)
        throw new Refusal("--idle-timeout is out of range");
    if (BigInt(progress) > MAX_TIME_LIMIT_SEC)
        throw new Refusal("--progress-interval is out of range");
    const given = dir === "" ? "." : dir;
    dir = resolve(callerDir(), given);
    let named = "";
    let real = "";
    try {
        named = realpathSync.native(dir);
        real = realpathSync.native(IS_WIN32 ? (isAbsolute(given) ? given : resolve(process.cwd(), given)) : (given.startsWith("/") ? given : `${process.cwd()}/${given}`));
    }
    catch { }
    if (real === "" || !statSync(real).isDirectory())
        throw new Refusal("--dir does not exist");
    if (foldPath(named) !== foldPath(real))
        throw new Refusal(`--dir ${given} names ${named} here, but ${real} through the links it passes: give the folder without ..`);
    if (real.split(IS_WIN32 ? /[\\/]/ : "/").some((part) => fold(part) === ".git")) {
        throw new Refusal(`${role === "direct" ? "the current folder" : `--dir ${given}`} is inside a repository's .git folder (${real}): give the project folder`);
    }
    if (!onPath("git"))
        throw new Refusal("git not found on PATH");
    return {
        role, model, modelExplicit, endpoint, apiKeyEnv, effort, wire, dir, realDir: real, variant, verify,
        json, failOnVerdict, allowDotenv, quiet, detach, internalDetachedRun, progress: Number(progress), files, prompt,
        idleTimeout: Number(idleTimeout), maxRuntime: Number(maxRuntime), deadlineMs,
    };
}
function buildDetachedChildArgs(options, run) {
    const args = [options.role, "--internal-detached-run", run];
    for (const file of options.files) {
        args.push("--file", file);
    }
    if (options.modelExplicit)
        args.push("--model", options.model);
    if (options.endpoint !== "")
        args.push("--endpoint", options.endpoint);
    if (options.apiKeyEnv !== undefined)
        args.push("--api-key-env", options.apiKeyEnv);
    if (options.effort !== "")
        args.push("--effort", options.effort);
    if (options.variant !== "")
        args.push("--variant", options.variant);
    if (options.wire !== "")
        args.push("--wire", options.wire);
    if (options.role !== "direct") {
        args.push("--dir", options.dir);
        args.push("--idle-timeout", String(options.idleTimeout));
    }
    args.push("--max-runtime", String(options.maxRuntime));
    args.push("--progress-interval", String(options.progress));
    if (options.role === "worker" && options.verify !== "") {
        args.push("--verify", options.verify);
    }
    if (options.json)
        args.push("--json");
    if (options.failOnVerdict)
        args.push("--fail-on-verdict");
    if (options.allowDotenv)
        args.push("--allow-dotenv");
    if (options.quiet)
        args.push("--quiet");
    args.push("-");
    return args;
}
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
function validateRunInputs(options, stateDir, snapshot, policy, expectedBlockProjectSecrets) {
    if (snapshot.error !== null) {
        throw new Refusal(activeRedact(snapshot.error), 2);
    }
    const initialRedact = buildRedactor(collectSecretValues(snapshot, process.env));
    activeRedact = initialRedact;
    const roleEpKey = `DS_${options.role.toUpperCase()}_ENDPOINT`;
    const hasRoleOrBaseEndpoint = options.endpoint !== ""
        || (process.env.DS_ENDPOINT ?? "") !== ""
        || (snapshot.entries.get("DS_ENDPOINT") ?? "") !== ""
        || (process.env[roleEpKey] ?? "") !== ""
        || (snapshot.entries.get(roleEpKey) ?? "") !== "";
    const legacy = detectLegacyV2Config(snapshot, process.env);
    if (legacy.isLegacy && !hasRoleOrBaseEndpoint) {
        throw new Refusal(initialRedact(legacy.guidance), 2);
    }
    let resolved;
    try {
        resolved = resolveRoleConfig(options.role, snapshot, {
            model: options.modelExplicit ? options.model : undefined,
            endpoint: options.endpoint || undefined,
            apiKeyEnv: options.apiKeyEnv,
            effort: options.effort || undefined,
            variant: options.variant || undefined,
            wire: options.wire || undefined,
        }, process.env);
    }
    catch (error) {
        throw new Refusal(initialRedact(error instanceof Error ? error.message : String(error)), 2);
    }
    const redact = buildRedactor(collectSecretValues(snapshot, process.env, resolved.apiKey ? [resolved.apiKey] : []));
    activeRedact = redact;
    if (resolved.model === "") {
        throw new Refusal(`no model configured for role '${options.role}' (set DS_MODEL or DS_${options.role.toUpperCase()}_MODEL, or pass --model)`, 2);
    }
    if (resolved.endpoint === "") {
        throw new Refusal(`no endpoint configured for role '${options.role}' (set DS_ENDPOINT or DS_${options.role.toUpperCase()}_ENDPOINT, or pass --endpoint)`, 2);
    }
    let validatedEp;
    try {
        validatedEp = validateV3Endpoint(resolved.endpoint, resolved.apiKey !== "");
    }
    catch (error) {
        throw new Refusal(redact(error instanceof Error ? error.message : String(error)), 2);
    }
    let allowDotenvPolicy;
    try {
        allowDotenvPolicy = resolveAllowDotenv(snapshot, options.allowDotenv, process.env);
    }
    catch (error) {
        throw new Refusal(redact(error instanceof Error ? error.message : String(error)), 2);
    }
    const blockProjectSecrets = shouldBlockProjectSecrets(allowDotenvPolicy, validatedEp.loopback);
    if (expectedBlockProjectSecrets !== undefined && blockProjectSecrets !== expectedBlockProjectSecrets) {
        throw new Refusal(`DS_ALLOW_DOTENV secret-file policy drifted during detached launch (parent=${expectedBlockProjectSecrets ? "block" : "allow"}, child=${blockProjectSecrets ? "block" : "allow"}); re-run with stable configuration`, 2);
    }
    if (blockProjectSecrets) {
        for (const file of options.files) {
            let realFile = file;
            try {
                realFile = realpathSync.native(file);
            }
            catch { }
            if (isProjectSecretPath(file) || isProjectSecretPath(realFile)) {
                throw new Refusal(projectSecretBlockedMessage(file), 2);
            }
        }
    }
    const netPolicy = verifyNetworkPolicy(stateDir, snapshot);
    for (const w of netPolicy.warnings)
        process.stderr.write(`ds-worker: warning: ${redact(w)}\n`);
    if (netPolicy.error !== null) {
        throw new Refusal(redact(netPolicy.error), 2);
    }
    if (options.role === "critic" && options.files.length === 0) {
        throw new Refusal("critic role requires at least one --file attachment", 2);
    }
    let attachments;
    try {
        attachments = loadAttachmentsNoFollow(options.files);
    }
    catch (error) {
        if (error instanceof RefusalError)
            throw new Refusal(redact(error.message), error.exitCode);
        throw error;
    }
    if (options.role === "critic" || options.role === "direct") {
        if (resolved.contextWindow === null) {
            throw new Refusal(`${options.role} requires explicit DS_CONTEXT_WINDOW or DS_${options.role.toUpperCase()}_CONTEXT_WINDOW`, 2);
        }
        const roleSpec = getRolePrompt(options.role);
        const userMessage = buildUserMessage(options.role, options.prompt, { files: attachments });
        const estInput = estimateTokens(roleSpec.systemPrompt) + estimateTokens(userMessage);
        const totalEst = estInput + 256 + resolved.maxOutputTokens;
        if (totalEst > resolved.contextWindow) {
            throw new Refusal(`${options.role} input (${estInput} est tokens + ${resolved.maxOutputTokens} output) exceeds context window ${resolved.contextWindow}`, 2);
        }
    }
    if ((options.role === "worker" || options.role === "explorer" || options.role === "reviewer")
        && policy.value === "on" && !isOsSandboxSupportedPlatform(process.platform)) {
        throw new Refusal("DS_WORKER_SANDBOX=on needs macOS (sandbox-exec) or Linux (bwrap)", 2);
    }
    return { resolved, redact, netPolicy, attachments, blockProjectSecrets };
}
async function runV3(options, stateDir, snapshot, policy, validated, detachedRunDir) {
    const { resolved, redact, netPolicy, attachments } = validated;
    activeRedact = redact;
    const runsDir = stateChild(stateDir, "runs", true);
    if (options.role === "worker") {
        const sandboxMode = policy.value === "on" ? "on" : "off";
        const sandboxBackend = sandboxBackendForPlatform(process.platform);
        if (sandboxMode === "on" && sandboxBackend === "none") {
            throw new Refusal("DS_WORKER_SANDBOX=on needs macOS (sandbox-exec) or Linux (bwrap)", 2);
        }
        let prepared = null;
        let releaseWorkerLock = null;
        const allocated = detachedRunDir ?? allocateRunPath(stateDir);
        const logs = {
            raw: join(allocated, "raw.json"),
            err: join(allocated, "stderr.log"),
            verify: join(allocated, "worker.verify"),
        };
        try {
            releaseWorkerLock = await acquireRunLock(stateDir, allocated, "worker", options.deadlineMs);
        }
        catch (error) {
            throw new Refusal(`could not lock worker run: ${redact(error instanceof Error ? error.message : String(error))}`, 2);
        }
        let finalized = false;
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
            const hands = {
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
                cancel: cancel.signal,
                redact,
            };
            const reserve = totalReserveMs(options.maxRuntime, options.verify !== "");
            const leaders = new Set();
            const leaderStarts = new Map();
            const agentHands = {
                ...hands,
                leaders,
                leaderStarts,
                deadlineMs: Math.max(performance.now(), options.deadlineMs - reserve),
            };
            lifecycle.started = true;
            const stopHeartbeat = startProgressHeartbeat(options.role, options.progress, options.quiet, PROCESS_START_MS);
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
                    cancel: cancel.signal,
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
                if (cancel.signal.aborted) {
                    givenUp = "interrupted";
                }
                else if (Number.isFinite(options.deadlineMs) && performance.now() >= options.deadlineMs && givenUp === "") {
                    givenUp = "max-runtime";
                }
                const lastSweep = finalSweep(leaders, leaderStarts);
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
                        else if (cancel.signal.aborted) {
                            givenUp = "interrupted";
                        }
                        captureFailure = redact(`capture failed: ${msg}`);
                    }
                }
                await settle();
                if (cancel.signal.aborted) {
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
                        const vRes = await runBashInHands(hands, options.verify, { isVerify: true, combinedLogPath: logs.verify });
                        const normVerifyExit = Number.isInteger(vRes.exitCode) && vRes.exitCode >= 0 && vRes.exitCode <= 255 ? vRes.exitCode : 125;
                        verifyRc = normVerifyExit;
                        if (!vRes.sweepOk) {
                            finalSweepOk = false;
                            finalSurvivors = [...new Set([...finalSurvivors, ...vRes.survivors])];
                        }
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
                        if (vRes.ok && vRes.sweepOk && givenUp === "") {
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
                            if (cancel.signal.aborted) {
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
                writeV3Log(logs.raw, safeJson({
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
                // Stage .result.staged.json atomically BEFORE lifecycle/detached completion,
                // release the worker lock, then rename .result.staged.json -> result.json so
                // `wait && apply` never races the lock and mid-publish crashes remain recoverable.
                const { staged: stagedResult, serialized: stagedJson } = stageResultAtomically(prepared.run, record);
                const effectiveResult = syncDegradedResult(result, stagedJson);
                try {
                    writeLifecycle(prepared.run, "finalized");
                }
                catch (error) {
                    rmSync(stagedResult, { force: true });
                    throw error;
                }
                finalized = true;
                if (detachedRunDir !== null) {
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
                if (releaseWorkerLock !== null) {
                    const rel = releaseWorkerLock;
                    releaseWorkerLock = null;
                    try {
                        rel();
                    }
                    catch { }
                }
                publishStagedResult(prepared.run, stagedResult);
                return { result: effectiveResult, logs };
            }
            finally {
                stopHeartbeat();
            }
        }
        catch (error) {
            if (prepared !== null && !finalized) {
                const prepRun = prepared.run;
                try {
                    if (detachedRunDir !== null) {
                        // Preserve detached.json and detached.*.log inside the pre-allocated run directory.
                        const left = lifecycle.started
                            ? removeRunInHelperSandboxSync(prepRun, stateDir, "copies", sandboxMode)
                            : ["base", "work", "private.git", "tmp", "home"].flatMap((name) => removeRun(join(prepRun, name)));
                        if (left.length)
                            process.stderr.write(redact(`ds-worker: warning: cleanup left ${left.join(", ")}\n`));
                    }
                    else {
                        // Only an unstarted copy is still safe to traverse directly in Head.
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
            throw error;
        }
        finally {
            if (releaseWorkerLock !== null) {
                try {
                    releaseWorkerLock();
                }
                catch { }
            }
        }
    }
    // Reader roles: explorer, reviewer, critic, direct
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
        releaseReaderLock = await acquireRunLock(stateDir, lockKey, "reader", options.deadlineMs);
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
                cancel: cancel.signal,
                redact,
            };
        }
        lifecycle.started = true;
        const stopHeartbeat = startProgressHeartbeat(options.role, options.progress, options.quiet, PROCESS_START_MS);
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
                cancel: cancel.signal,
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
        if (cancel.signal.aborted && readerOutcome !== "SANDBOX_NOT_APPLIED") {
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
        writeV3Log(logs.raw, safeJson({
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
            const { staged: stagedResult, serialized: stagedJson } = stageResultAtomically(detachedRunDir, result);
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
function checkStatePolicy(stateDir, policy) {
    if (policy.error !== null)
        throw new Refusal(activeRedact(policy.error), 2);
    try {
        stateChild(stateDir, "runs");
        stateChild(stateDir, "locks");
    }
    catch (error) {
        throw new Refusal(activeRedact(String(error)), 2);
    }
}
function apply(args) {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
        process.on(signal, () => { });
    let run = "";
    let allowFlagged = false;
    let allowVerifyDirty = false;
    for (const arg of args) {
        if (arg === "-h" || arg === "--help")
            usage();
        else if (arg === "--allow-flagged")
            allowFlagged = true;
        else if (arg === "--allow-verify-dirty")
            allowVerifyDirty = true;
        else if (arg.startsWith("-"))
            throw new Refusal(`apply: unknown option '${maskFlag(arg)}'`);
        else if (run !== "")
            throw new Refusal("apply: give one run");
        else
            run = arg;
    }
    if (run === "")
        throw new Refusal("apply: give the run to apply: the result's run, or its folder");
    const base = callerDir();
    if (overlapsPi(configPath, base))
        throw new Refusal(`DS_CONFIG (${configPath}) overlaps ~/.pi`);
    if (process.env.DS_STATE_DIR && overlapsPi(process.env.DS_STATE_DIR, base))
        throw new Refusal(`DS_STATE_DIR (${process.env.DS_STATE_DIR}) overlaps ~/.pi`);
    const snapshot = readConfigSnapshot(configPath);
    activeRedact = buildRedactor(collectSecretValues(snapshot, process.env));
    if (snapshot.error !== null)
        throw new Refusal(activeRedact(snapshot.error), 2);
    const rawState = resolveStateDirFromSnapshot(snapshot, process.env);
    if (overlapsPi(rawState, base))
        throw new Refusal(`DS_STATE_DIR (${rawState}) overlaps ~/.pi`);
    const stateDir = resolve(base, rawState);
    if (overlapsPi(stateDir, base))
        throw new Refusal(`DS_STATE_DIR (${stateDir}) overlaps ~/.pi`);
    const policy = sandboxPolicy(stateDir, snapshot);
    for (const warning of policy.warnings)
        process.stderr.write(`ds-worker: warning: ${activeRedact(warning)}\n`);
    checkStatePolicy(stateDir, policy);
    const applied = applyNamed(stateDir, run, base, allowFlagged, allowVerifyDirty, policy.value);
    if (applied.code === 0)
        process.stdout.write(`${activeRedact(applied.message)}\n`);
    else
        process.stderr.write(`ds-worker: apply: ${activeRedact(applied.message)}\n`);
    process.exitCode = applied.code;
}
function gc(args) {
    let olderThanMs = DEFAULT_GC_TTL_MS;
    let dryRun = true;
    let includeUnapplied = false;
    let json = false;
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i] ?? "";
        if (arg === "-h" || arg === "--help")
            usage();
        else if (arg === "--dry-run")
            dryRun = true;
        else if (arg === "--yes")
            dryRun = false;
        else if (arg === "--include-unapplied")
            includeUnapplied = true;
        else if (arg === "--json")
            json = true;
        else if (arg === "--older-than") {
            const value = args[i + 1] ?? "";
            if (value === "")
                throw new Refusal("gc: --older-than needs a duration (e.g. 7d, 12h, 30m, 10s)");
            const parsed = parseDurationMs(value);
            if (parsed === null)
                throw new Refusal(`gc: invalid --older-than '${value}' (must be positive <n>s|m|h|d)`);
            olderThanMs = parsed;
            i += 1;
        }
        else {
            throw new Refusal(`gc: unknown option '${maskFlag(arg)}'`);
        }
    }
    const base = callerDir();
    if (overlapsPi(configPath, base))
        throw new Refusal(`DS_CONFIG (${configPath}) overlaps ~/.pi`);
    if (process.env.DS_STATE_DIR && overlapsPi(process.env.DS_STATE_DIR, base))
        throw new Refusal(`DS_STATE_DIR (${process.env.DS_STATE_DIR}) overlaps ~/.pi`);
    const snapshot = readConfigSnapshot(configPath);
    activeRedact = buildRedactor(collectSecretValues(snapshot, process.env));
    if (snapshot.error !== null)
        throw new Refusal(activeRedact(snapshot.error), 2);
    const rawState = resolveStateDirFromSnapshot(snapshot, process.env);
    if (overlapsPi(rawState, base))
        throw new Refusal(`DS_STATE_DIR (${rawState}) overlaps ~/.pi`);
    const stateDir = resolve(base, rawState);
    if (overlapsPi(stateDir, base))
        throw new Refusal(`DS_STATE_DIR (${stateDir}) overlaps ~/.pi`);
    const policy = sandboxPolicy(stateDir, snapshot);
    for (const warning of policy.warnings)
        process.stderr.write(`ds-worker: warning: ${activeRedact(warning)}\n`);
    checkStatePolicy(stateDir, policy);
    const res = runGc(stateDir, { olderThanMs, dryRun, includeUnapplied, sandbox: policy.value });
    if (json) {
        process.stdout.write(`${safeJson(res)}\n`);
    }
    else {
        const verb = dryRun ? "would delete" : "deleted";
        process.stdout.write(`gc (${dryRun ? "dry-run" : "apply"}): ${verb} ${res.deleted.length}, kept ${res.kept.length}, errors ${res.errors.length}\n`);
        for (const item of res.deleted)
            process.stdout.write(`  [${verb}] ${item.kind} ${item.name}: ${item.reason}\n`);
        for (const item of res.kept)
            process.stdout.write(`  [kept] ${item.kind} ${item.name}: ${item.reason}\n`);
        for (const item of res.errors)
            process.stderr.write(`  [error] ${item.kind} ${item.name}: ${item.reason}\n`);
    }
    process.exitCode = res.errors.length > 0 ? 1 : 0;
}
function resolveSubcommandState() {
    const base = callerDir();
    if (overlapsPi(configPath, base))
        throw new Refusal(`DS_CONFIG (${configPath}) overlaps ~/.pi`);
    if (process.env.DS_STATE_DIR && overlapsPi(process.env.DS_STATE_DIR, base))
        throw new Refusal(`DS_STATE_DIR (${process.env.DS_STATE_DIR}) overlaps ~/.pi`);
    const snapshot = readConfigSnapshot(configPath);
    activeRedact = buildRedactor(collectSecretValues(snapshot, process.env));
    if (snapshot.error !== null)
        throw new Refusal(activeRedact(snapshot.error), 2);
    const rawState = resolveStateDirFromSnapshot(snapshot, process.env);
    if (overlapsPi(rawState, base))
        throw new Refusal(`DS_STATE_DIR (${rawState}) overlaps ~/.pi`);
    const stateDir = resolve(base, rawState);
    if (overlapsPi(stateDir, base))
        throw new Refusal(`DS_STATE_DIR (${stateDir}) overlaps ~/.pi`);
    const policy = sandboxPolicy(stateDir, snapshot);
    for (const warning of policy.warnings)
        process.stderr.write(`ds-worker: warning: ${activeRedact(warning)}\n`);
    checkStatePolicy(stateDir, policy);
    return { base, stateDir, snapshot };
}
function statusCmd(args) {
    if (args.includes("-h") || args.includes("--help"))
        usage();
    const { base, stateDir, snapshot } = resolveSubcommandState();
    process.exitCode = runStatus(stateDir, args, { cwd: base, snapshot, onHelp: usage });
}
async function waitCmd(args) {
    const earlyAbort = new AbortController();
    const onEarlySignal = () => { earlyAbort.abort(); };
    process.on("SIGINT", onEarlySignal);
    process.on("SIGTERM", onEarlySignal);
    try {
        if (args.includes("-h") || args.includes("--help"))
            usage();
        if (earlyAbort.signal.aborted) {
            process.exitCode = 130;
            return;
        }
        const { base, stateDir, snapshot } = resolveSubcommandState();
        if (earlyAbort.signal.aborted) {
            process.exitCode = 130;
            return;
        }
        process.exitCode = await runWait(stateDir, args, {
            cwd: base,
            snapshot,
            onHelp: usage,
            signal: earlyAbort.signal,
        });
    }
    finally {
        process.off("SIGINT", onEarlySignal);
        process.off("SIGTERM", onEarlySignal);
    }
}
async function cancelCmd(args) {
    if (args.includes("-h") || args.includes("--help"))
        usage();
    const { base, stateDir, snapshot } = resolveSubcommandState();
    process.exitCode = await runCancel(stateDir, args, { cwd: base, snapshot, onHelp: usage });
}
async function main() {
    const valueFlags = new Set([
        "--file", "--model", "--endpoint", "--api-key-env", "--effort", "--wire",
        "--max-runtime", "--dir", "--variant", "--idle-timeout", "--verify", "--progress-interval", "--older-than",
        "--internal-detached-run", "--timeout", "--poll-ms", "--config",
    ]);
    const rawArgv = process.argv.slice(2);
    for (let i = 0; i < rawArgv.length; i += 1) {
        const a = rawArgv[i] ?? "";
        if (a === "--")
            break;
        if (a === "--json")
            outputJson = true;
        else if (valueFlags.has(a)) {
            const next = rawArgv[i + 1] ?? "";
            if (i + 1 < rawArgv.length && next !== "" && !isOptionLikeValue(next))
                i += 1;
        }
    }
    if (process.argv[2] === "setup") {
        process.exitCode = await runSetup(process.argv.slice(3));
        return;
    }
    if (process.argv[2] === "connect") {
        process.exitCode = await runConnect(process.argv.slice(3));
        return;
    }
    if (process.argv[2] === "ui") {
        process.exitCode = await runUi(process.argv.slice(3));
        return;
    }
    if (process.argv[2] === "mcp") {
        process.exitCode = await runMcp(process.argv.slice(3), { cwd: callerDir() });
        return;
    }
    if (process.argv[2] === "apply")
        return apply(process.argv.slice(3));
    if (process.argv[2] === "gc")
        return gc(process.argv.slice(3));
    if (process.argv[2] === "status")
        return statusCmd(process.argv.slice(3));
    if (process.argv[2] === "wait")
        return await waitCmd(process.argv.slice(3));
    if (process.argv[2] === "cancel")
        return await cancelCmd(process.argv.slice(3));
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    process.on("SIGHUP", onSignal);
    delete process.env.CDPATH;
    const base = callerDir();
    if (overlapsPi(configPath, base))
        throw new Refusal(`DS_CONFIG (${configPath}) overlaps ~/.pi`);
    if (process.env.DS_STATE_DIR && overlapsPi(process.env.DS_STATE_DIR, base))
        throw new Refusal(`DS_STATE_DIR (${process.env.DS_STATE_DIR}) overlaps ~/.pi`);
    const snapshot = readConfigSnapshot(configPath);
    activeRedact = buildRedactor(collectSecretValues(snapshot, process.env));
    const options = await parseArgs(process.argv.slice(2), snapshot);
    const rawState = resolveStateDirFromSnapshot(snapshot, process.env);
    if (overlapsPi(rawState, base))
        throw new Refusal(`DS_STATE_DIR (${rawState}) overlaps ~/.pi`);
    const stateDir = resolve(base, rawState);
    if (overlapsPi(stateDir, base))
        throw new Refusal(`DS_STATE_DIR (${stateDir}) overlaps ~/.pi`);
    const policy = sandboxPolicy(stateDir, snapshot);
    for (const warning of policy.warnings)
        process.stderr.write(`ds-worker: warning: ${activeRedact(warning)}\n`);
    checkStatePolicy(stateDir, policy);
    const isDirectNoFiles = options.role === "direct" && options.files.length === 0;
    if (isDirectNoFiles
        ? (isInsidePi(options.dir, base) || isInsidePi(options.realDir, base))
        : (overlapsPi(options.dir, base) || overlapsPi(options.realDir, base))) {
        const where = options.role === "direct" ? "the current folder" : `--dir ${options.dir}`;
        throw new Refusal(`${where} overlaps ~/.pi`);
    }
    if (!isDirectNoFiles && (writerRefusal(options.dir) || writerRefusal(options.realDir))) {
        const where = options.role === "direct" ? "the current folder" : `--dir ${options.dir}`;
        throw new Refusal(`${where} is the home folder or above it`);
    }
    const fileDeniedRoots = collectCliFileDeniedRoots(stateDir, base);
    for (const file of options.files) {
        let realFile = file;
        try {
            realFile = realpathSync.native(file);
        }
        catch { }
        const fileCan = canonicalPath(file, base);
        const realCan = canonicalPath(realFile, base);
        const fileCandidates = [
            file,
            realFile,
            fileCan,
            realCan,
            stripDataVolumePrefix(fileCan),
            stripDataVolumePrefix(realCan),
        ];
        if (fileCandidates.some((c) => hasGitSegment(c))) {
            throw new Refusal(`--file ${file} must not be inside a .git directory`);
        }
        if (fileCandidates.some((c) => overlapsPi(c, base)))
            throw new Refusal(`--file ${file} overlaps ~/.pi`);
        for (const denied of fileDeniedRoots) {
            if (fileCandidates.some((c) => pathsOverlap(c, denied))) {
                throw new Refusal(`--file ${file} overlaps protected path (${denied})`);
            }
        }
    }
    const dirCan = canonicalPath(options.realDir, base);
    const stateCan = canonicalPath(stateDir, base);
    if (insideFolder(options.realDir, stateDir) || isSameOrInsidePath(dirCan, stateCan)) {
        const where = options.role === "direct" ? "the current folder" : `--dir ${options.dir}`;
        throw new Refusal(`${where} is inside DS_STATE_DIR (${stateDir}): its files may come from a worker. Read a run's patch instead`);
    }
    const rawDirCan = canonicalPath(options.dir, base);
    const dirCandidates = [
        options.dir,
        options.realDir,
        dirCan,
        rawDirCan,
        stripDataVolumePrefix(options.dir),
        stripDataVolumePrefix(options.realDir),
        stripDataVolumePrefix(dirCan),
        stripDataVolumePrefix(rawDirCan),
    ];
    for (const denied of fileDeniedRoots) {
        const overlapsProtected = isDirectNoFiles
            ? dirCandidates.some((c) => isSameOrInsidePath(c, denied))
            : dirCandidates.some((c) => pathsOverlap(c, denied));
        if (overlapsProtected) {
            const where = options.role === "direct" ? "the current folder" : `--dir ${options.dir}`;
            throw new Refusal(`${where} overlaps protected path (${denied})`);
        }
    }
    let detachedRunDir = null;
    let expectedBlockProjectSecrets;
    if (options.internalDetachedRun !== null) {
        const resolvedDetached = resolveDetachedRunDir(stateDir, options.internalDetachedRun, base);
        if (existsSync(join(resolvedDetached.runDir, "result.json"))
            || existsSync(join(resolvedDetached.runDir, STAGED_RESULT_FILENAME))
            || existsSync(join(resolvedDetached.runDir, "work"))) {
            throw new Refusal(`detached run directory '${resolvedDetached.run}' is already populated`, 2);
        }
        detachedRunDir = resolvedDetached.runDir;
        activeDetachedContext = {
            runDir: detachedRunDir,
            run: resolvedDetached.run,
            role: options.role,
            dir: options.dir,
            failOnVerdict: options.failOnVerdict,
            jsonMode: options.json,
        };
        const metaRes = readDetachedMetaDetailed(detachedRunDir, resolvedDetached.run);
        if (metaRes.status !== "ok") {
            const detail = metaRes.status === "absent" ? "detached.json is missing" : metaRes.error;
            throw new Refusal(`detached run metadata validation failed (${metaRes.status}): ${detail}`, 2);
        }
        if (typeof metaRes.meta.block_project_secrets === "boolean") {
            expectedBlockProjectSecrets = metaRes.meta.block_project_secrets;
        }
        writeLifecycle(detachedRunDir, "active");
    }
    const validated = validateRunInputs(options, stateDir, snapshot, policy, expectedBlockProjectSecrets);
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    if (options.detach) {
        const apiKeyEnvMeta = options.apiKeyEnv || validated.resolved.apiKeyEnv || undefined;
        const { run, runDir } = allocateDetachedRunDir(stateDir, options.role, {
            dir: options.dir,
            failOnVerdict: options.failOnVerdict,
            jsonMode: options.json,
            scriptPath: DS_WORKER_ENTRY,
            apiKeyEnv: apiKeyEnvMeta,
            blockProjectSecrets: validated.blockProjectSecrets,
        });
        const safeArgs = buildDetachedChildArgs(options, run);
        const meta = await spawnDetachedRun({
            entryScript: DS_WORKER_ENTRY,
            safeArgs,
            prompt: options.prompt,
            run,
            runDir,
            role: options.role,
            dir: options.dir,
            failOnVerdict: options.failOnVerdict,
            jsonMode: options.json,
            apiKeyEnv: apiKeyEnvMeta,
            blockProjectSecrets: validated.blockProjectSecrets,
            cwd: process.cwd(),
            env: process.env,
        });
        if (options.json) {
            process.stdout.write(`${safeJson({
                schema_version: 2,
                detached: true,
                run: meta.run,
                role: meta.role,
                pid: meta.pid,
                state: "running",
                run_dir: runDir,
                result_path: meta.result_path,
                stderr_log: meta.stderr_log,
            })}\n`);
        }
        else {
            process.stdout.write(activeRedact(`detached run=${meta.run} role=${meta.role} pid=${meta.pid} state=running\n`
                + `run_dir=${runDir}\n`
                + `next:\n`
                + `  ds-worker status ${meta.run}\n`
                + `  ds-worker wait ${meta.run}\n`
                + `  ds-worker cancel ${meta.run}\n`));
        }
        process.exitCode = 0;
        return;
    }
    if (policy.value === "off") {
        process.stderr.write("ds-worker: warning: running unsandboxed. Filesystem and network restrictions are not enforced.\n");
    }
    const { result, logs } = await runV3(options, stateDir, snapshot, policy, validated, detachedRunDir);
    if (options.json) {
        process.stdout.write(`${safeJson(result)}\n`);
    }
    else {
        const text = result.text.replace(/\n+$/, "");
        if (text !== "")
            process.stdout.write(`${activeRedact(text)}\n`);
        else {
            process.stderr.write(`ds-worker: no text output\n${activeRedact(headLines(logs.err, 40))}`);
        }
        for (const error of result.errors)
            process.stderr.write(`${activeRedact(error)}\n`);
        if (result.verify !== null && result.verify.exit !== 0)
            process.stderr.write(activeRedact(tailLines(result.verify.log, 20)));
    }
    if (!options.quiet) {
        let summary = `--\nrole=${result.role} outcome=${result.outcome} exit=${result.exit} model=${result.model} session=${result.session} tools=${result.tools.length} raw_log=${result.raw_log}`;
        if (result.role === "worker") {
            summary += `\nchanged_files=${(result.changed_files ?? []).join(", ")} run=${result.run} work_dir=${result.work_dir} sandbox=${result.sandbox}`;
            if ((result.excluded?.length ?? 0) > 0)
                summary += `\nexcluded=${result.excluded.length}`;
            if ((result.flagged ?? []).length > 0)
                summary += `\nflagged=${(result.flagged ?? []).join(", ")}`;
            if ((result.ignored ?? []).length > 0)
                summary += `\nignored (not in the patch, not applied)=${(result.ignored ?? []).join(", ")}`;
            summary += `\npatch=${result.patch}`;
        }
        if (result.verify !== null)
            summary += `\nverify exit=${result.verify.exit} log=${result.verify.log}`;
        process.stderr.write(`${activeRedact(summary)}\n`);
    }
    process.exitCode = result.exit;
}
const ignoreEpipe = (error) => {
    if (error.code !== "EPIPE")
        throw error;
};
process.stdout.on("error", ignoreEpipe);
process.stderr.on("error", ignoreEpipe);
main().catch(async (thrown) => {
    await settle();
    const normalized = thrown instanceof DetachRefusalError ? new Refusal(thrown.message, thrown.code) : thrown;
    const keepHigher = normalized instanceof Refusal && normalized.code === 3;
    const error = !keepHigher && cancel.signal.aborted && !lifecycle.started ? new Refusal("cancelled before the run started", 130) : normalized;
    const recordDetachedFailure = (code, outcome, safeMsg, sweepOk, survivors) => {
        if (activeDetachedContext === null)
            return;
        const ctx = activeDetachedContext;
        let lockKey;
        try {
            lockKey = realpathSync(ctx.runDir);
        }
        catch {
            lockKey = ctx.runDir;
        }
        let release;
        try {
            release = lock(dirname(dirname(ctx.runDir)), lockKey, ctx.runDir, [], "apply");
        }
        catch {
            return;
        }
        let stagedResult = null;
        try {
            const lcRes = readLifecycleDetailed(ctx.runDir);
            if (lcRes.status === "read_error")
                return;
            if (lcRes.status === "ok" && (lcRes.record.state === "applying" || lcRes.record.state === "applied" || lcRes.record.state === "partial"))
                return;
            const existingFinal = readJsonResultFile(join(ctx.runDir, "result.json"), RESULT_MAX_BYTES, ctx.run, true);
            if (existingFinal.exists) {
                if (existingFinal.result !== null && lcRes.status === "ok" && lcRes.record.state === "active") {
                    try {
                        writeLifecycle(ctx.runDir, "finalized");
                    }
                    catch { }
                }
                return;
            }
            const existingStaged = readValidStagedResult(ctx.runDir, ctx.run, ctx.role);
            if (existingStaged.ok) {
                try {
                    promoteStagedResultFile(ctx.runDir, ctx.run, ctx.role);
                }
                catch { }
                if (lcRes.status === "absent" || (lcRes.status === "ok" && lcRes.record.state === "active")) {
                    try {
                        writeLifecycle(ctx.runDir, "finalized");
                    }
                    catch { }
                }
                return;
            }
            if (!("absent" in existingStaged))
                return;
            try {
                stagedResult = stageResultAtomically(ctx.runDir, {
                    schema_version: 2,
                    role: ctx.role,
                    outcome,
                    execution: executionOf(outcome),
                    verdict: null,
                    exit: code,
                    status: outcome === "MAX_RUNTIME" ? "timed_out_unknown" : "failed",
                    agent: ctx.role === "worker" ? "ds-worker-v3" : `ds-${ctx.role}-v3`,
                    model: null,
                    dir: ctx.dir,
                    work_dir: null,
                    run: ctx.run,
                    session: null,
                    tools: [],
                    tokens: { total: 0 },
                    text: "",
                    errors: safeMsg !== "" ? [safeMsg] : [],
                    sweep_ok: sweepOk,
                    survivors,
                    changed_files: null,
                    excluded: null,
                    flagged: null,
                    ignored: null,
                    patch: null,
                    patch_sha256: null,
                    raw_log: join(ctx.runDir, "raw.json"),
                    stderr_log: join(ctx.runDir, "stderr.log"),
                    verify: null,
                    verify_changes: null,
                    sandbox: "none",
                    ...(ctx.role === "worker"
                        ? {
                            target: resolve(ctx.dir),
                            prefix: "",
                            base_tree: null,
                            work_tree: null,
                        }
                        : {}),
                }).staged;
            }
            catch { }
            if (stagedResult !== null) {
                try {
                    publishStagedResult(ctx.runDir, stagedResult);
                }
                catch { }
                if (lcRes.status === "absent" || (lcRes.status === "ok" && lcRes.record.state === "active")) {
                    try {
                        writeLifecycle(ctx.runDir, "finalized");
                    }
                    catch { }
                }
                try {
                    updateDetachedCompleted(ctx.runDir, {
                        exit: code,
                        outcome,
                        verdict: null,
                        role: ctx.role,
                        dir: ctx.dir,
                        failOnVerdict: ctx.failOnVerdict,
                        jsonMode: ctx.jsonMode,
                    });
                }
                catch { }
            }
        }
        catch { }
        finally {
            try {
                release();
            }
            catch { }
        }
    };
    if (error instanceof Refusal) {
        const safeMsg = activeRedact(error.message);
        const outcome = error.code === 3 ? "SANDBOX_NOT_APPLIED" : error.code === 124 ? "MAX_RUNTIME" : error.code === 130 ? "INTERRUPTED" : "REFUSED";
        recordDetachedFailure(error.code, outcome, safeMsg, error.sweepOk, error.survivors);
        if (outputJson && safeMsg !== "") {
            const refusedObj = {
                schema_version: 2,
                outcome,
                execution: executionOf(outcome),
                verdict: null,
                exit: error.code,
                status: outcome === "MAX_RUNTIME" ? "timed_out_unknown" : "failed",
                sweep_ok: error.sweepOk,
                survivors: error.survivors,
                errors: [safeMsg],
            };
            process.stdout.write(`${safeJson(refusedObj)}\n`);
        }
        if (safeMsg !== "")
            process.stderr.write(`ds-worker: ${safeMsg}\n`);
        process.exitCode = error.code;
        if (error.code === 130)
            setTimeout(() => process.exit(), 2000).unref();
    }
    else {
        const message = activeRedact(error instanceof Error ? error.message : String(error));
        recordDetachedFailure(1, "FAILED", message, true, []);
        if (outputJson) {
            const failedObj = {
                schema_version: 2,
                outcome: "FAILED",
                execution: "failed",
                verdict: null,
                exit: 1,
                status: "failed",
                sweep_ok: true,
                survivors: [],
                errors: [message],
            };
            process.stdout.write(`${safeJson(failedObj)}\n`);
        }
        process.stderr.write(`ds-worker: ${message}\n`);
        process.exitCode = 1;
    }
});
