import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, statSync, } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { LockHeldError, STAGED_RESULT_FILENAME, inspectLock, isProcessAliveNonZombie, lock, readJsonResultFile, readLifecycle, readLifecycleDetailed, writeLifecycle, } from "./apply.mjs";
import { buildRedactor, canonicalPath, collectSecretValues, overlapsPi, } from "./config.mjs";
import { classifyDetachedProcess, classifyDetachedRunPsArgs, isPidAlive, isSafeRunId, matchesDetachedRunArgs, matchesDetachedRunPsArgs, parsePsStatAndField, readProcessInfo, verifyDetachedProcessIdentity, } from "./detach-process.mjs";
export { classifyDetachedRunPsArgs, isPidAlive, isSafeRunId, matchesDetachedRunArgs, matchesDetachedRunPsArgs, parsePsStatAndField, verifyDetachedProcessIdentity, };
import { RESULT_MAX_BYTES, SAFE_ENV_NAME_RE, finalizeLifecycleUnderLock, isValidDetachedResultV2, parseDetachedRoleFromRunId, readDetachedMeta, readDetachedMetaDetailed, readOrPromoteFinalizedResult, readOrPromoteFinalizedResultDetailed, readResultFile, redactStatusPayloadJson, serializeBoundedResultJson, updateDetachedCompleted, writeDetachedMetaAtomic, writeResultFileAtomicExclusive, } from "./detach-result.mjs";
export { RESULT_MAX_BYTES, readDetachedMeta, readDetachedMetaDetailed, readOrPromoteFinalizedResult, readOrPromoteFinalizedResultDetailed, readResultFile, redactStatusPayloadJson, serializeBoundedResultJson, updateDetachedCompleted, writeDetachedMetaAtomic, };
import { IS_WIN32, absent, foldPath, openNoFollowSync } from "./io.mjs";
import { removeRun, runStamp, stateChild } from "./isolated-copy.mjs";
import { exitWithFailOnVerdict } from "./outcome.mjs";
import { killProcessTreeWin32 } from "./process-sweep.mjs";
export const STILL_RUNNING_EXIT = 7;
export const DEFAULT_WAIT_TIMEOUT_SEC = 120;
export const DEFAULT_WAIT_POLL_MS = 250;
export const MIN_WAIT_POLL_MS = 50;
export const MAX_WAIT_POLL_MS = 5000;
export const CANCEL_WAIT_MS = 3000;
export const CANCEL_KILL_WAIT_MS = 2000;
export const DEFAULT_PROGRESS_INTERVAL_SEC = 60;
export { STAGED_RESULT_FILENAME };
const MAX_PID = 2_147_483_647;
const MAX_TIMER_MS = 2_147_483_647;
const STDERR_TAIL_MAX_BYTES = 32 * 1024;
const STDERR_TAIL_LINES = 20;
const STARTUP_EPERM_GRACE_MS = 3000;
const STARTING_CANCEL_WAIT_MS = 500;
export class DetachRefusalError extends Error {
    code;
    constructor(message, code = 2) {
        super(message);
        this.name = "DetachRefusalError";
        this.code = code;
    }
}
function maskFlag(arg) {
    const eq = arg.indexOf("=");
    return eq >= 0 ? `${arg.slice(0, eq)}=...` : arg;
}
function hasLiveRunLock(stateDir, runDir, env) {
    const lockInfo = inspectLock(stateDir, runDir, env);
    return lockInfo.held && lockInfo.alive && (lockInfo.kind === "worker" || lockInfo.kind === "reader");
}
function hasObservationalRunningEvidence(stateDir, runDir, pid, startedAt, env) {
    const lockInfo = inspectLock(stateDir, runDir, env);
    if (lockInfo.held
        && lockInfo.alive
        && lockInfo.pid === pid
        && (lockInfo.kind === "worker" || lockInfo.kind === "reader")) {
        return true;
    }
    const startedMs = Date.parse(startedAt);
    if (Number.isFinite(startedMs)) {
        const ageMs = Date.now() - startedMs;
        if (ageMs >= -1000 && ageMs <= STARTUP_EPERM_GRACE_MS) {
            return true;
        }
    }
    return false;
}
function inspectDetachedProcessForRead(stateDir, runDir, meta, env, timeoutMs) {
    const pid = meta.pid;
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid > MAX_PID)
        return "mismatch";
    if (pid === process.pid)
        return "mismatch";
    if (!isPidAlive(pid))
        return "dead";
    const proc = readProcessInfo(pid, env, timeoutMs);
    if (proc.ok) {
        const cls = classifyDetachedProcess(proc, meta.run, meta.script_path);
        if (cls === "match")
            return "running";
        if (cls === "mismatch")
            return "mismatch";
        if (hasObservationalRunningEvidence(stateDir, runDir, pid, meta.started_at, env)) {
            return "running";
        }
        return "unverified";
    }
    if (proc.missing) {
        return "dead";
    }
    // Read-only observational evidence when ps is unavailable or denied (e.g. EPERM or macOS
    // ps returning S+ with empty args). Never used for signalling/killing (runCancel uses strict
    // verifyDetachedProcessIdentity).
    if (isPidAlive(pid)) {
        const lockInfo = inspectLock(stateDir, runDir, env);
        if (lockInfo.held
            && lockInfo.alive
            && lockInfo.pid === pid
            && (lockInfo.kind === "worker" || lockInfo.kind === "reader")) {
            return "running";
        }
        if (proc.reason === "eperm" && hasObservationalRunningEvidence(stateDir, runDir, pid, meta.started_at, env)) {
            return "running";
        }
    }
    return "unverified";
}
function finalizeDeadActiveLifecycle(_stateDir, runDir, _env = process.env) {
    try {
        finalizeLifecycleUnderLock(runDir, false, "crashed");
    }
    catch {
        // Best-effort lifecycle transition so gc can reclaim dead detached runs.
    }
}
function isRunFinalizationComplete(stateDir, runDir, meta, env) {
    if (hasLiveRunLock(stateDir, runDir, env)) {
        return false;
    }
    const lc = readLifecycle(runDir);
    if (lc !== null && lc.state === "active") {
        if (meta !== null && inspectDetachedProcessForRead(stateDir, runDir, meta, env) === "running") {
            return false;
        }
    }
    return true;
}
const NON_WORKER_RESULT_ROLES = new Set(["explorer", "reviewer", "critic", "direct"]);
function signalDetachedProcess(pid, sig) {
    if (IS_WIN32) {
        if (sig === "SIGTERM" || sig === "SIGKILL") {
            killProcessTreeWin32(pid);
            return;
        }
        try {
            process.kill(pid, sig);
        }
        catch (error) {
            if (error.code !== "ESRCH")
                throw error;
        }
        return;
    }
    try {
        process.kill(-pid, sig);
        return;
    }
    catch (error) {
        const code = error.code;
        if (code !== "ESRCH" && code !== "EPERM") {
            throw error;
        }
    }
    try {
        process.kill(pid, sig);
    }
    catch (error) {
        const code = error.code;
        if (code !== "ESRCH") {
            throw error;
        }
    }
}
function isCancelledOutcome(data) {
    return data.outcome === "INTERRUPTED" || data.execution === "cancelled";
}
export function resolveDetachedRunDir(stateDir, arg, cwd) {
    if (arg === "")
        throw new DetachRefusalError("no run given", 2);
    if (arg.includes("\0"))
        throw new DetachRefusalError("invalid run identifier", 2);
    if (arg.split(IS_WIN32 ? /[\\/]/ : "/").some((seg) => seg === "..")) {
        throw new DetachRefusalError(`run '${arg}' must not contain '..'`, 2);
    }
    if (overlapsPi(arg, cwd)) {
        throw new DetachRefusalError(`run '${arg}' overlaps ~/.pi`, 2);
    }
    let runsDir;
    try {
        runsDir = stateChild(stateDir, "runs");
    }
    catch (error) {
        throw new DetachRefusalError(error instanceof Error ? error.message : String(error), 2);
    }
    if (overlapsPi(runsDir, cwd)) {
        throw new DetachRefusalError(`${runsDir} overlaps ~/.pi`, 2);
    }
    let realRuns;
    try {
        const st = lstatSync(runsDir);
        if (st.isSymbolicLink() || !st.isDirectory()) {
            throw new DetachRefusalError(`${runsDir} is not a real directory`, 2);
        }
        realRuns = realpathSync.native(runsDir);
    }
    catch (error) {
        if (error instanceof DetachRefusalError)
            throw error;
        throw new DetachRefusalError(`no run '${arg}'`, 2);
    }
    let given;
    const isPathArg = arg.includes("/") || (IS_WIN32 && (arg.includes("\\") || isAbsolute(arg)));
    if (!isPathArg) {
        if (!isSafeRunId(arg)) {
            throw new DetachRefusalError(`invalid run identifier '${arg}'`, 2);
        }
        given = join(realRuns, arg);
    }
    else {
        given = resolve(cwd, arg);
        if (overlapsPi(given, cwd)) {
            throw new DetachRefusalError(`run '${arg}' overlaps ~/.pi`, 2);
        }
        const candCan = canonicalPath(given, cwd);
        if (overlapsPi(candCan, cwd) || foldPath(dirname(candCan)) !== foldPath(realRuns)) {
            throw new DetachRefusalError(`${arg} is not a run folder inside ${runsDir}`, 2);
        }
    }
    let lst;
    try {
        lst = lstatSync(given);
    }
    catch (error) {
        if (absent(error))
            throw new DetachRefusalError(`no run '${arg}'`, 2);
        throw new DetachRefusalError(`cannot access run '${arg}': ${error instanceof Error ? error.message : String(error)}`, 2);
    }
    if (lst.isSymbolicLink()) {
        throw new DetachRefusalError(`run '${arg}' must not be a symlink`, 2);
    }
    if (!lst.isDirectory()) {
        throw new DetachRefusalError(`${arg} is not a run directory`, 2);
    }
    let real;
    try {
        real = realpathSync.native(given);
    }
    catch {
        throw new DetachRefusalError(`no run '${arg}'`, 2);
    }
    if (overlapsPi(real, cwd)) {
        throw new DetachRefusalError(`run '${arg}' overlaps ~/.pi`, 2);
    }
    if (foldPath(dirname(real)) !== foldPath(realRuns) || foldPath(real) === foldPath(realRuns)) {
        throw new DetachRefusalError(`${arg} escapes ${runsDir}`, 2);
    }
    const run = basename(real);
    if (!isSafeRunId(run)) {
        throw new DetachRefusalError(`invalid run directory name '${run}'`, 2);
    }
    return { run, runDir: real };
}
export function allocateDetachedRunDir(stateDir, role, opts) {
    let runsDir;
    try {
        runsDir = stateChild(stateDir, "runs", true);
    }
    catch (error) {
        throw new DetachRefusalError(error instanceof Error ? error.message : String(error), 2);
    }
    const realRuns = realpathSync.native(runsDir);
    if (overlapsPi(realRuns)) {
        throw new DetachRefusalError(`${realRuns} overlaps ~/.pi`, 2);
    }
    const baseName = `${runStamp()}-${role}`;
    for (let attempt = 0; attempt < 8; attempt += 1) {
        const run = attempt === 0 ? baseName : `${baseName}-${randomBytes(3).toString("hex")}`;
        if (!isSafeRunId(run)) {
            throw new DetachRefusalError(`invalid run id '${run}'`, 2);
        }
        const runDir = join(realRuns, run);
        if (overlapsPi(runDir)) {
            throw new DetachRefusalError(`${runDir} overlaps ~/.pi`, 2);
        }
        try {
            mkdirSync(runDir, { mode: 0o700 });
        }
        catch (error) {
            if (error.code === "EEXIST")
                continue;
            throw error;
        }
        if (IS_WIN32) {
            const st = lstatSync(runDir);
            if (st.isSymbolicLink() || !st.isDirectory()) {
                throw new DetachRefusalError(`${runDir} is not a real directory`, 2);
            }
        }
        else {
            const fd = openSync(runDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
            try {
                fchmodSync(fd, 0o700);
            }
            finally {
                closeSync(fd);
            }
        }
        writeLifecycle(runDir, "active");
        writeDetachedMetaAtomic(runDir, {
            schema_version: 1,
            run,
            role,
            pid: 0,
            started_at: new Date().toISOString(),
            state: "starting",
            dir: opts?.dir ?? "",
            fail_on_verdict: opts?.failOnVerdict ?? false,
            json_mode: opts?.jsonMode ?? false,
            result_path: join(runDir, "result.json"),
            stdout_log: join(runDir, "detached.stdout.log"),
            stderr_log: join(runDir, "detached.stderr.log"),
            ...(opts?.scriptPath !== undefined && opts.scriptPath !== "" ? { script_path: opts.scriptPath } : {}),
            ...(opts?.apiKeyEnv !== undefined && SAFE_ENV_NAME_RE.test(opts.apiKeyEnv) ? { api_key_env: opts.apiKeyEnv } : {}),
            ...(typeof opts?.blockProjectSecrets === "boolean" ? { block_project_secrets: opts.blockProjectSecrets } : {}),
        });
        return { run, runDir };
    }
    throw new DetachRefusalError("could not allocate a unique run directory", 2);
}
export function readTailNoFollow(filePath, maxLines = STDERR_TAIL_LINES, maxBytes = STDERR_TAIL_MAX_BYTES) {
    if (maxLines <= 0 || maxBytes <= 0)
        return "";
    let fd;
    try {
        fd = openNoFollowSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    }
    catch {
        return "";
    }
    try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.size === 0)
            return "";
        const toRead = Math.min(st.size, maxBytes);
        const offset = Math.max(0, st.size - toRead);
        const buf = Buffer.alloc(toRead);
        let readTotal = 0;
        while (readTotal < toRead) {
            const n = readSync(fd, buf, readTotal, toRead - readTotal, offset + readTotal);
            if (n === 0)
                break;
            readTotal += n;
        }
        const text = buf.subarray(0, readTotal).toString("utf8");
        const lines = text.split("\n");
        if (lines.length > 0 && lines[lines.length - 1] === "")
            lines.pop();
        return lines.slice(-maxLines).join("\n");
    }
    catch {
        return "";
    }
    finally {
        try {
            closeSync(fd);
        }
        catch { }
    }
}
export function startProgressHeartbeat(role, intervalSec, quiet, startMs = performance.now(), write = (line) => { process.stderr.write(line); }) {
    if (quiet || !Number.isFinite(intervalSec) || intervalSec <= 0) {
        return () => { };
    }
    const delayMs = Math.min(Math.floor(intervalSec * 1000), MAX_TIMER_MS);
    if (delayMs <= 0)
        return () => { };
    const timer = setInterval(() => {
        const elapsedSec = Math.max(1, Math.round((performance.now() - startMs) / 1000));
        write(`[ds-worker] ${role} running (${elapsedSec}s elapsed)\n`);
    }, delayMs);
    timer.unref();
    return () => {
        clearInterval(timer);
    };
}
export async function spawnDetachedRun(params) {
    const { entryScript, safeArgs, prompt, run, runDir, role, dir, failOnVerdict, jsonMode, apiKeyEnv, blockProjectSecrets, cwd, env, } = params;
    const stdoutLog = join(runDir, "detached.stdout.log");
    const stderrLog = join(runDir, "detached.stderr.log");
    const resultPath = join(runDir, "result.json");
    let stdoutFd = null;
    let stderrFd = null;
    let child = null;
    let spawnedPid = null;
    let childExited = false;
    let stdinDelivered = false;
    const waitBrieflyForExit = async (c, pid, maxWaitMs) => {
        if (childExited || c.exitCode !== null || c.signalCode !== null)
            return;
        await new Promise((resolveWait) => {
            let done = false;
            const finish = () => {
                if (done)
                    return;
                done = true;
                clearTimeout(timer);
                clearInterval(poll);
                c.off("exit", finish);
                resolveWait();
            };
            c.once("exit", finish);
            const poll = setInterval(() => {
                if (childExited || c.exitCode !== null || c.signalCode !== null || !isProcessAliveNonZombie(pid, env)) {
                    finish();
                }
            }, 25);
            poll.unref();
            const timer = setTimeout(finish, maxWaitMs);
            timer.unref();
        });
    };
    try {
        stdoutFd = openNoFollowSync(stdoutLog, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
        if (!IS_WIN32)
            fchmodSync(stdoutFd, 0o600);
        stderrFd = openNoFollowSync(stderrLog, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
        if (!IS_WIN32)
            fchmodSync(stderrFd, 0o600);
        if (readLifecycle(runDir) === null) {
            writeLifecycle(runDir, "active");
        }
        child = spawn(process.execPath, [entryScript, ...safeArgs], {
            detached: true,
            windowsHide: true,
            stdio: ["pipe", stdoutFd, stderrFd],
            cwd,
            env,
        });
        // Keep a permanent error handler on child.stdin so late async EPIPE after
        // early exit or destroy() can never become an uncaught exception.
        child.stdin?.on("error", () => { });
        child.once("exit", () => {
            childExited = true;
        });
        closeSync(stdoutFd);
        stdoutFd = null;
        closeSync(stderrFd);
        stderrFd = null;
        await new Promise((resolveSpawn, rejectSpawn) => {
            const c = child;
            const onSpawn = () => {
                c.off("error", onError);
                resolveSpawn();
            };
            const onError = (err) => {
                c.off("spawn", onSpawn);
                rejectSpawn(err);
            };
            c.once("spawn", onSpawn);
            c.once("error", onError);
        });
        const pid = child.pid;
        if (pid === undefined || !Number.isInteger(pid) || pid <= 1) {
            throw new DetachRefusalError("failed to obtain valid PID for detached worker", 1);
        }
        spawnedPid = pid;
        const meta = {
            schema_version: 1,
            run,
            role,
            pid,
            started_at: new Date().toISOString(),
            state: "running",
            dir,
            fail_on_verdict: failOnVerdict,
            json_mode: jsonMode,
            result_path: resultPath,
            stdout_log: stdoutLog,
            stderr_log: stderrLog,
            ...(entryScript !== "" ? { script_path: entryScript } : {}),
            ...(apiKeyEnv !== undefined && SAFE_ENV_NAME_RE.test(apiKeyEnv) ? { api_key_env: apiKeyEnv } : {}),
            ...(typeof blockProjectSecrets === "boolean" ? { block_project_secrets: blockProjectSecrets } : {}),
        };
        // Write detached.json BEFORE closing child.stdin so the child cannot finish
        // reading stdin and race ahead to overwrite detached.json with "completed".
        writeDetachedMetaAtomic(runDir, meta);
        await new Promise((resolveStdin, rejectStdin) => {
            const c = child;
            const stdinStream = c.stdin;
            if (!stdinStream) {
                rejectStdin(new Error("detached worker stdin stream unavailable"));
                return;
            }
            let settled = false;
            const cleanup = () => {
                stdinStream.off("error", onError);
                c.off("error", onError);
                c.off("exit", onEarlyExit);
            };
            const onFinish = (err) => {
                const streamErr = err ?? stdinStream.errored ?? null;
                if (streamErr !== null) {
                    onError(streamErr instanceof Error ? streamErr : new Error(String(streamErr)));
                    return;
                }
                if (!stdinStream.writableFinished) {
                    onError(new Error("detached worker stdin closed before prompt delivery finished"));
                    return;
                }
                if (settled)
                    return;
                settled = true;
                cleanup();
                resolveStdin();
            };
            const onError = (err) => {
                if (settled)
                    return;
                settled = true;
                cleanup();
                rejectStdin(err);
            };
            const onEarlyExit = (code, signal) => {
                if (settled)
                    return;
                settled = true;
                cleanup();
                rejectStdin(new Error(`detached worker exited before prompt delivery (code=${String(code)}, signal=${String(signal)})`));
            };
            stdinStream.once("error", onError);
            c.once("error", onError);
            c.once("exit", onEarlyExit);
            if (childExited || c.exitCode !== null || c.signalCode !== null) {
                onEarlyExit(c.exitCode, c.signalCode);
                return;
            }
            stdinStream.end(prompt, "utf8", onFinish);
        });
        stdinDelivered = true;
        child.unref();
        return meta;
    }
    catch (error) {
        if (stdoutFd !== null)
            try {
                closeSync(stdoutFd);
            }
            catch { }
        if (stderrFd !== null)
            try {
                closeSync(stderrFd);
            }
            catch { }
        if (child !== null) {
            try {
                child.stdin?.destroy();
            }
            catch { }
            if (spawnedPid !== null && !stdinDelivered && !childExited && child.exitCode === null && child.signalCode === null) {
                try {
                    signalDetachedProcess(spawnedPid, "SIGTERM");
                }
                catch { }
                try {
                    child.kill("SIGTERM");
                }
                catch { }
                await waitBrieflyForExit(child, spawnedPid, 500);
                if (!childExited && child.exitCode === null && child.signalCode === null && isProcessAliveNonZombie(spawnedPid, env)) {
                    try {
                        signalDetachedProcess(spawnedPid, "SIGKILL");
                    }
                    catch { }
                    try {
                        child.kill("SIGKILL");
                    }
                    catch { }
                    await waitBrieflyForExit(child, spawnedPid, 500);
                }
            }
            try {
                child.unref();
            }
            catch { }
        }
        if (spawnedPid === null
            || childExited
            || (child !== null && (child.exitCode !== null || child.signalCode !== null))
            || !isProcessAliveNonZombie(spawnedPid, env)) {
            try {
                removeRun(runDir);
            }
            catch { }
        }
        if (error instanceof DetachRefusalError)
            throw error;
        throw new DetachRefusalError(`failed to start detached run: ${error instanceof Error ? error.message : String(error)}`, 1);
    }
}
function computeElapsedSec(startedAt, endMs) {
    if (startedAt === null)
        return null;
    const startMs = Date.parse(startedAt);
    if (!Number.isFinite(startMs))
        return null;
    return Math.max(0, Math.round((endMs - startMs) / 1000));
}
function readStderrLines(runDir, meta, redact) {
    const detachedErr = join(runDir, "detached.stderr.log");
    const fallbackErr = join(runDir, "stderr.log");
    const primary = meta !== null ? detachedErr : fallbackErr;
    let raw = readTailNoFollow(primary);
    let chosen = primary;
    if (raw === "" && primary !== fallbackErr) {
        const fb = readTailNoFollow(fallbackErr);
        if (fb !== "") {
            raw = fb;
            chosen = fallbackErr;
        }
    }
    if (raw === "") {
        return { stderrLog: primary, lines: [], lastProgress: null };
    }
    const safe = redact(raw);
    const lines = safe.split("\n").filter((l) => l.length > 0);
    const lastProgress = lines.length > 0 ? lines[lines.length - 1] : null;
    return { stderrLog: chosen, lines, lastProgress };
}
function buildSubcommandRedactor(snapshot, env, meta) {
    const extra = [];
    if (meta?.api_key_env && SAFE_ENV_NAME_RE.test(meta.api_key_env)) {
        const val = Object.hasOwn(env, meta.api_key_env) ? env[meta.api_key_env] : undefined;
        if (typeof val === "string" && val !== "")
            extra.push(val);
    }
    return buildRedactor(collectSecretValues(snapshot, env, extra));
}
export function inspectDetachedRun(stateDir, runDir, run, snapshot, env = process.env, timeoutMs) {
    const metaRes = readDetachedMetaDetailed(runDir, run);
    if (metaRes.status === 'read_error')
        throw new DetachRefusalError(`run '${run}' could not read detached.json: ${metaRes.error}`, 1);
    if (metaRes.status === 'invalid')
        throw new DetachRefusalError(`run '${run}' has invalid or mismatched detached.json: ${metaRes.error}`, 2);
    const meta = metaRes.status === 'ok' ? metaRes.meta : null;
    const redact = buildSubcommandRedactor(snapshot, env, meta);
    const resultPath = join(runDir, "result.json");
    const buildCompleted = (resObj, freshMeta) => {
        const d = resObj.data;
        const role = typeof d.role === "string" ? d.role : (freshMeta?.role ?? "unknown");
        const outcome = typeof d.outcome === "string" ? d.outcome : "UNKNOWN";
        const verdict = (typeof d.verdict === "string" ? d.verdict : null);
        const exit = typeof d.exit === "number" && Number.isInteger(d.exit) ? d.exit : 1;
        const patch = typeof d.patch === "string" ? d.patch : null;
        const changedFiles = Array.isArray(d.changed_files)
            ? d.changed_files.filter((x) => typeof x === "string")
            : null;
        const finishedAt = freshMeta?.finished_at ?? null;
        const endMs = finishedAt !== null && Number.isFinite(Date.parse(finishedAt))
            ? Date.parse(finishedAt)
            : resObj.mtimeMs;
        const { stderrLog, lines, lastProgress } = readStderrLines(runDir, freshMeta, redact);
        return {
            state: "completed",
            run,
            runDir,
            role,
            pid: freshMeta?.pid ?? null,
            startedAt: freshMeta?.started_at ?? null,
            finishedAt,
            elapsedSec: computeElapsedSec(freshMeta?.started_at ?? null, endMs),
            outcome,
            verdict,
            exit,
            patch,
            changedFiles,
            resultPath,
            stderrLog,
            stderrTail: lines,
            lastProgress,
            meta: freshMeta,
            result: d,
        };
    };
    const readAvailableResult = (allowUnfinalizedDead) => {
        if (hasLiveRunLock(stateDir, runDir, env)) {
            const direct = readJsonResultFile(resultPath, RESULT_MAX_BYTES, run, true);
            if (direct.readError !== undefined)
                return { status: "publish_error", error: direct.readError };
            if (direct.exists && direct.result === null)
                return { status: "publish_error", error: "result.json is invalid or mismatched" };
            if (direct.result === null)
                return { status: "absent" };
            const expectedRole = readDetachedMeta(runDir)?.role ?? parseDetachedRoleFromRunId(run);
            if (!isValidDetachedResultV2(direct.result.data, run, expectedRole))
                return { status: "publish_error", error: "result.json failed schema validation" };
            return { status: "ok", result: direct.result };
        }
        return readOrPromoteFinalizedResultDetailed(runDir, run, allowUnfinalizedDead);
    };
    const buildRunning = (activeMeta, activePid, fallbackRole = "unknown", fallbackStartedAt = null) => {
        const { stderrLog, lines, lastProgress } = readStderrLines(runDir, activeMeta, redact);
        const startedAt = activeMeta?.started_at ?? fallbackStartedAt;
        return {
            state: "running",
            run,
            runDir,
            role: activeMeta?.role ?? fallbackRole,
            pid: activePid,
            startedAt,
            elapsedSec: computeElapsedSec(startedAt, Date.now()),
            resultPath,
            stderrLog,
            stderrTail: lines,
            lastProgress,
            meta: activeMeta,
        };
    };
    const firstResult = readAvailableResult(false);
    if (firstResult.status === "ok") {
        const freshMeta = readDetachedMeta(runDir) ?? meta;
        if (isRunFinalizationComplete(stateDir, runDir, freshMeta, env)) {
            return { inspection: buildCompleted(firstResult.result, freshMeta), redact };
        }
        const lockInfo = inspectLock(stateDir, runDir, env);
        const activePid = freshMeta?.pid ?? lockInfo.pid ?? 0;
        const role = freshMeta?.role ?? (typeof firstResult.result.data.role === "string" ? firstResult.result.data.role : "unknown");
        return { inspection: buildRunning(freshMeta, activePid, role), redact };
    }
    if (firstResult.status === "publish_error") {
        throw new DetachRefusalError(`run '${run}' could not finalize result: ${firstResult.error}`, 1);
    }
    if (meta !== null) {
        let activeMeta = meta;
        if (activeMeta.state === "starting" && activeMeta.pid === 0) {
            const checkStartingLockRunning = () => {
                const lockInfo = inspectLock(stateDir, runDir, env);
                if (lockInfo.held
                    && lockInfo.alive
                    && lockInfo.pid !== null
                    && lockInfo.pid > 1
                    && (lockInfo.kind === "worker" || lockInfo.kind === "reader")) {
                    const lockProcState = inspectDetachedProcessForRead(stateDir, runDir, { ...activeMeta, pid: lockInfo.pid, run }, env, timeoutMs);
                    if (lockProcState === "running") {
                        return buildRunning(activeMeta, lockInfo.pid);
                    }
                }
                return null;
            };
            const lockRunning = checkStartingLockRunning();
            if (lockRunning !== null) {
                return { inspection: lockRunning, redact };
            }
            const lateRes = readAvailableResult(false);
            if (lateRes.status === "ok") {
                const freshMeta = readDetachedMeta(runDir) ?? activeMeta;
                if (isRunFinalizationComplete(stateDir, runDir, freshMeta, env)) {
                    return { inspection: buildCompleted(lateRes.result, freshMeta), redact };
                }
                return { inspection: buildRunning(freshMeta, freshMeta.pid), redact };
            }
            if (lateRes.status === "publish_error") {
                throw new DetachRefusalError(`run '${run}' could not finalize result: ${lateRes.error}`, 1);
            }
            const lc = readLifecycle(runDir);
            if (lc !== null && lc.state === "active" && lc.pid > 1 && isProcessAliveNonZombie(lc.pid, env)) {
                return { inspection: buildRunning(activeMeta, 0), redact };
            }
            // Close the starting/pid:0 TOCTOU window: re-read detached.json before assuming launcher crashed.
            // If the launcher wrote the worker PID and exited cleanly, switch into the normal running/completed branch.
            const latestMeta = readDetachedMeta(runDir);
            if (latestMeta !== null && (latestMeta.state !== "starting" || latestMeta.pid > 1)) {
                activeMeta = latestMeta;
            }
            else {
                const lateLockRunning = checkStartingLockRunning();
                if (lateLockRunning !== null) {
                    return { inspection: lateLockRunning, redact };
                }
                const promoted = readAvailableResult(true);
                if (promoted.status === "ok") {
                    const freshMeta = readDetachedMeta(runDir) ?? activeMeta;
                    if (isRunFinalizationComplete(stateDir, runDir, freshMeta, env)) {
                        return { inspection: buildCompleted(promoted.result, freshMeta), redact };
                    }
                    return { inspection: buildRunning(freshMeta, freshMeta.pid), redact };
                }
                if (promoted.status === "publish_error") {
                    throw new DetachRefusalError(`run '${run}' could not finalize result: ${promoted.error}`, 1);
                }
                finalizeDeadActiveLifecycle(stateDir, runDir, env);
                const { stderrLog, lines, lastProgress } = readStderrLines(runDir, activeMeta, redact);
                return {
                    inspection: {
                        state: "crashed",
                        run,
                        runDir,
                        role: activeMeta.role,
                        pid: null,
                        startedAt: activeMeta.started_at,
                        elapsedSec: computeElapsedSec(activeMeta.started_at, Date.now()),
                        resultPath,
                        stderrLog,
                        stderrTail: lines,
                        lastProgress,
                        meta: activeMeta,
                    },
                    redact,
                };
            }
        }
        if (activeMeta !== meta) {
            const transitionedRes = readAvailableResult(false);
            if (transitionedRes.status === "ok") {
                const freshMeta = readDetachedMeta(runDir) ?? activeMeta;
                if (isRunFinalizationComplete(stateDir, runDir, freshMeta, env)) {
                    return { inspection: buildCompleted(transitionedRes.result, freshMeta), redact };
                }
                return { inspection: buildRunning(freshMeta, freshMeta.pid), redact };
            }
            if (transitionedRes.status === "publish_error") {
                throw new DetachRefusalError(`run '${run}' could not finalize result: ${transitionedRes.error}`, 1);
            }
        }
        const procState = inspectDetachedProcessForRead(stateDir, runDir, { ...activeMeta, run }, env, timeoutMs);
        if (procState !== "running") {
            if (procState === "unverified") {
                const liveLock = inspectLock(stateDir, runDir, env);
                if (liveLock.held
                    && liveLock.alive
                    && (liveLock.kind === "worker" || liveLock.kind === "reader")) {
                    return { inspection: buildRunning(activeMeta, liveLock.pid ?? activeMeta.pid), redact };
                }
                if (IS_WIN32 && timeoutMs !== undefined && isPidAlive(activeMeta.pid)) {
                    return { inspection: buildRunning(activeMeta, activeMeta.pid), redact };
                }
            }
            // Re-check result.json and recover any valid .result.staged.json on the FIRST call
            // once the worker is confirmed dead/mismatch and unlocked (even if lifecycle is still active).
            const deadOrMismatch = procState === "dead" || procState === "mismatch";
            const lateResult = readAvailableResult(deadOrMismatch);
            if (lateResult.status === "ok") {
                const freshMeta = readDetachedMeta(runDir) ?? activeMeta;
                if (isRunFinalizationComplete(stateDir, runDir, freshMeta, env)) {
                    return { inspection: buildCompleted(lateResult.result, freshMeta), redact };
                }
                return { inspection: buildRunning(freshMeta, freshMeta.pid), redact };
            }
            if (lateResult.status === "publish_error") {
                throw new DetachRefusalError(`run '${run}' could not finalize result: ${lateResult.error}`, 1);
            }
            if (deadOrMismatch) {
                const postLock = inspectLock(stateDir, runDir, env);
                if (postLock.held && postLock.alive && postLock.kind === 'apply') {
                    return { inspection: buildRunning(activeMeta, postLock.pid ?? activeMeta.pid), redact };
                }
                const postLockResult = readAvailableResult(true);
                if (postLockResult.status === "ok") {
                    const freshMeta = readDetachedMeta(runDir) ?? activeMeta;
                    if (isRunFinalizationComplete(stateDir, runDir, freshMeta, env)) {
                        return { inspection: buildCompleted(postLockResult.result, freshMeta), redact };
                    }
                    return { inspection: buildRunning(freshMeta, freshMeta.pid), redact };
                }
                if (postLockResult.status === "publish_error") {
                    throw new DetachRefusalError(`run '${run}' could not finalize result: ${postLockResult.error}`, 1);
                }
                finalizeDeadActiveLifecycle(stateDir, runDir, env);
            }
            const { stderrLog, lines, lastProgress } = readStderrLines(runDir, activeMeta, redact);
            return {
                inspection: {
                    state: "crashed",
                    run,
                    runDir,
                    role: activeMeta.role,
                    pid: activeMeta.pid,
                    startedAt: activeMeta.started_at,
                    elapsedSec: computeElapsedSec(activeMeta.started_at, Date.now()),
                    resultPath,
                    stderrLog,
                    stderrTail: lines,
                    lastProgress,
                    meta: activeMeta,
                },
                redact,
            };
        }
        return { inspection: buildRunning(activeMeta, activeMeta.pid), redact };
    }
    // Fallback for non-detached active run with active lock + lifecycle or dead staged result
    const lc = readLifecycle(runDir);
    const lockInfo = inspectLock(stateDir, runDir, env);
    if (lc?.state === "active" && lockInfo.held && lockInfo.alive && lockInfo.pid !== null && lockInfo.pid > 1) {
        return {
            inspection: buildRunning(null, lockInfo.pid, lockInfo.kind === "worker" ? "worker" : "reader", lc.updated_at),
            redact,
        };
    }
    if (!hasLiveRunLock(stateDir, runDir, env)
        && lc !== null
        && (lc.state === "finalized" || (lc.state === "active" && !isProcessAliveNonZombie(lc.pid, env)))) {
        const recovered = readOrPromoteFinalizedResultDetailed(runDir, run, true);
        if (recovered.status === "ok") {
            return { inspection: buildCompleted(recovered.result, readDetachedMeta(runDir)), redact };
        }
        if (recovered.status === "publish_error") {
            throw new DetachRefusalError(`run '${run}' could not finalize result: ${recovered.error}`, 1);
        }
    }
    throw new DetachRefusalError(`run '${run}' has neither result.json nor detached.json`, 2);
}
function formatJsonRedacted(value, redact) {
    return `${JSON.stringify(redactStatusPayloadJson(value, redact), null, 2)}\n`;
}
function statusPayload(insp) {
    if (insp.state === "completed") {
        return {
            schema_version: 2,
            run: insp.run,
            state: "completed",
            role: insp.role,
            pid: insp.pid,
            elapsed_sec: insp.elapsedSec,
            outcome: insp.outcome,
            verdict: insp.verdict,
            exit: insp.exit,
            patch: insp.patch,
            changed_files: insp.changedFiles,
            last_progress: insp.lastProgress,
            stderr_tail: insp.stderrTail,
            stderr_log: insp.stderrLog,
            result_path: insp.resultPath,
            result: insp.result,
        };
    }
    return {
        schema_version: 2,
        run: insp.run,
        state: insp.state,
        role: insp.role,
        pid: insp.pid,
        elapsed_sec: insp.elapsedSec,
        ...(insp.startedAt !== null ? { started_at: insp.startedAt } : {}),
        last_progress: insp.lastProgress,
        stderr_tail: insp.stderrTail,
        stderr_log: insp.stderrLog,
        result_path: insp.resultPath,
    };
}
function formatStatusText(insp, redact) {
    const lines = [];
    const elapsed = insp.elapsedSec === null ? "?" : `${insp.elapsedSec}s`;
    if (insp.state === "completed") {
        lines.push(`run=${insp.run} state=completed role=${insp.role} outcome=${insp.outcome} verdict=${insp.verdict ?? "null"} exit=${insp.exit} elapsed=${elapsed}`);
        if (insp.changedFiles !== null) {
            lines.push(`changed_files=${insp.changedFiles.join(", ")}`);
        }
        if (insp.patch !== null) {
            lines.push(`patch=${insp.patch}`);
        }
        lines.push(`result=${insp.resultPath}`);
    }
    else {
        lines.push(`run=${insp.run} state=${insp.state} role=${insp.role} pid=${insp.pid ?? "null"} elapsed=${elapsed}`);
        if (insp.lastProgress !== null) {
            lines.push(`last_progress: ${insp.lastProgress}`);
        }
    }
    if (insp.stderrTail.length > 0 && (insp.state === "crashed" || insp.state === "running")) {
        lines.push("stderr_tail:");
        for (const line of insp.stderrTail) {
            lines.push(`  ${line}`);
        }
    }
    return `${redact(lines.join("\n"))}\n`;
}
export function runStatus(stateDir, args, ctx) {
    let runArg = "";
    let json = false;
    for (const arg of args) {
        if (arg === "-h" || arg === "--help") {
            if (ctx.onHelp)
                ctx.onHelp();
            throw new DetachRefusalError("", 2);
        }
        else if (arg === "--json") {
            json = true;
        }
        else if (arg.startsWith("-")) {
            throw new DetachRefusalError(`status: unknown option '${maskFlag(arg)}'`, 2);
        }
        else if (runArg !== "") {
            throw new DetachRefusalError("status: give one run", 2);
        }
        else {
            runArg = arg;
        }
    }
    if (runArg === "") {
        throw new DetachRefusalError("status: give the run ID or path", 2);
    }
    const out = ctx.stdout ?? process.stdout;
    const env = ctx.env ?? process.env;
    const { run, runDir } = resolveDetachedRunDir(stateDir, runArg, ctx.cwd);
    const { inspection, redact } = inspectDetachedRun(stateDir, runDir, run, ctx.snapshot, env);
    if (json) {
        out.write(formatJsonRedacted(statusPayload(inspection), redact));
    }
    else {
        out.write(formatStatusText(inspection, redact));
    }
    return inspection.state === "crashed" ? 1 : 0;
}
function sleepAbortable(ms, signal) {
    if (signal.aborted || ms <= 0)
        return Promise.resolve();
    return new Promise((resolveSleep) => {
        const onAbort = () => {
            clearTimeout(timer);
            resolveSleep();
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolveSleep();
        }, Math.min(ms, MAX_TIMER_MS));
        signal.addEventListener("abort", onAbort, { once: true });
    });
}
function computeCompletedExit(insp, failOnVerdictFlag) {
    const enforce = failOnVerdictFlag || insp.meta?.fail_on_verdict === true;
    return exitWithFailOnVerdict(insp.role, insp.exit, insp.outcome, insp.verdict, enforce);
}
function emitCompletedWaitOutput(insp, finalExit, json, redact, out, err) {
    if (json) {
        const payload = finalExit === insp.exit ? insp.result : { ...insp.result, exit: finalExit };
        out.write(formatJsonRedacted(payload, redact));
        return;
    }
    const text = typeof insp.result.text === "string" ? insp.result.text.replace(/\n+$/, "") : "";
    if (text !== "") {
        out.write(`${redact(text)}\n`);
    }
    if (Array.isArray(insp.result.errors)) {
        for (const item of insp.result.errors) {
            if (typeof item === "string" && item !== "")
                err.write(`${redact(item)}\n`);
        }
    }
    let summary = `--\nrole=${insp.role} outcome=${insp.outcome} exit=${finalExit} run=${insp.run}`;
    if (insp.verdict !== null)
        summary += ` verdict=${insp.verdict}`;
    if (insp.changedFiles !== null)
        summary += `\nchanged_files=${insp.changedFiles.join(", ")}`;
    if (insp.patch !== null)
        summary += `\npatch=${insp.patch}`;
    err.write(`${redact(summary)}\n`);
}
export async function runWait(stateDir, args, ctx) {
    let runArg = "";
    let timeoutSec = DEFAULT_WAIT_TIMEOUT_SEC;
    let pollMs = DEFAULT_WAIT_POLL_MS;
    let json = false;
    let failOnVerdictFlag = false;
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i] ?? "";
        if (arg === "-h" || arg === "--help") {
            if (ctx.onHelp)
                ctx.onHelp();
            throw new DetachRefusalError("", 2);
        }
        else if (arg === "--json") {
            json = true;
        }
        else if (arg === "--fail-on-verdict") {
            failOnVerdictFlag = true;
        }
        else if (arg === "--timeout") {
            const value = args[i + 1] ?? "";
            if (!/^\d+$/.test(value)) {
                throw new DetachRefusalError("wait: --timeout must be a non-negative integer (seconds)", 2);
            }
            const n = Number(value);
            if (!Number.isSafeInteger(n) || n < 0) {
                throw new DetachRefusalError("wait: --timeout must be a valid non-negative integer", 2);
            }
            timeoutSec = n;
            i += 1;
        }
        else if (arg === "--poll-ms") {
            const value = args[i + 1] ?? "";
            if (!/^\d+$/.test(value)) {
                throw new DetachRefusalError("wait: --poll-ms must be a whole number of milliseconds", 2);
            }
            const n = Number(value);
            if (!Number.isSafeInteger(n)) {
                throw new DetachRefusalError("wait: --poll-ms is out of range", 2);
            }
            pollMs = Math.min(MAX_WAIT_POLL_MS, Math.max(MIN_WAIT_POLL_MS, n));
            i += 1;
        }
        else if (arg.startsWith("-")) {
            throw new DetachRefusalError(`wait: unknown option '${maskFlag(arg)}'`, 2);
        }
        else if (runArg !== "") {
            throw new DetachRefusalError("wait: give one run", 2);
        }
        else {
            runArg = arg;
        }
    }
    if (runArg === "") {
        throw new DetachRefusalError("wait: give the run ID or path", 2);
    }
    const out = ctx.stdout ?? process.stdout;
    const err = ctx.stderr ?? process.stderr;
    const env = ctx.env ?? process.env;
    const waitAbort = new AbortController();
    const onSignal = () => { waitAbort.abort(); };
    const onExternalAbort = () => { waitAbort.abort(); };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    if (ctx.signal !== undefined) {
        if (ctx.signal.aborted)
            waitAbort.abort();
        else
            ctx.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const deadlineMs = timeoutSec > 0 ? Date.now() + timeoutSec * 1000 : Infinity;
    try {
        if (waitAbort.signal.aborted) {
            const redact = buildSubcommandRedactor(ctx.snapshot, env, null);
            if (json) {
                out.write(formatJsonRedacted({
                    schema_version: 2,
                    run: runArg,
                    state: "running",
                    wait_cancelled: true,
                    exit: 130,
                }, redact));
            }
            else {
                err.write(`ds-worker: wait cancelled (detached run ${runArg} was not signalled)\n`);
            }
            return 130;
        }
        const { run, runDir } = resolveDetachedRunDir(stateDir, runArg, ctx.cwd);
        let winVerified = null;
        const resultPath = join(runDir, "result.json");
        const metaPath = join(runDir, "detached.json");
        for (;;) {
            let cachedResult = null;
            if (IS_WIN32 && winVerified !== null) {
                const hasResult = existsSync(resultPath);
                const curMetaMtime = statSync(metaPath, { throwIfNoEntry: false })?.mtimeMs ?? -1;
                const alive = isPidAlive(winVerified.pid);
                const nowMs = Date.now();
                const needsRefresh = nowMs - winVerified.verifiedAtMs >= 5_000
                    && (!Number.isFinite(deadlineMs) || deadlineMs - nowMs > 1500);
                if (!hasResult && alive && curMetaMtime === winVerified.metaMtimeMs && !needsRefresh) {
                    cachedResult = { inspection: winVerified.inspection, redact: winVerified.redact };
                }
                else {
                    winVerified = null;
                }
            }
            const { inspection, redact } = cachedResult ?? (() => {
                const remainingForInspect = Number.isFinite(deadlineMs) ? Math.max(1, deadlineMs - Date.now()) : undefined;
                const res = inspectDetachedRun(stateDir, runDir, run, ctx.snapshot, env, remainingForInspect);
                if (IS_WIN32 && res.inspection.state === "running" && res.inspection.pid !== null) {
                    const curMetaMtime = statSync(metaPath, { throwIfNoEntry: false })?.mtimeMs ?? -1;
                    winVerified = {
                        pid: res.inspection.pid,
                        verifiedAtMs: Date.now(),
                        metaMtimeMs: curMetaMtime,
                        inspection: res.inspection,
                        redact: res.redact,
                    };
                }
                return res;
            })();
            if (inspection.state === "completed") {
                const finalExit = computeCompletedExit(inspection, failOnVerdictFlag);
                emitCompletedWaitOutput(inspection, finalExit, json, redact, out, err);
                return finalExit;
            }
            if (inspection.state === "crashed") {
                if (json) {
                    out.write(formatJsonRedacted(statusPayload(inspection), redact));
                }
                else {
                    out.write(formatStatusText(inspection, redact));
                }
                return 1;
            }
            const refreshCached = (insp) => {
                if (cachedResult === null)
                    return insp;
                const { stderrLog, lines, lastProgress } = readStderrLines(runDir, insp.meta, redact);
                return {
                    ...insp,
                    elapsedSec: computeElapsedSec(insp.startedAt, Date.now()),
                    stderrLog,
                    stderrTail: lines,
                    lastProgress,
                };
            };
            if (waitAbort.signal.aborted) {
                const cur = refreshCached(inspection);
                if (json) {
                    out.write(formatJsonRedacted({
                        schema_version: 2,
                        run: cur.run,
                        state: "running",
                        wait_cancelled: true,
                        pid: cur.pid,
                        elapsed_sec: cur.elapsedSec,
                        last_progress: cur.lastProgress,
                        exit: 130,
                    }, redact));
                }
                else {
                    err.write(`ds-worker: wait cancelled (detached run ${cur.run} pid=${cur.pid} is still running)\n`);
                }
                return 130;
            }
            const remaining = deadlineMs - Date.now();
            if (remaining <= 0) {
                const cur = refreshCached(inspection);
                if (json) {
                    out.write(formatJsonRedacted({
                        schema_version: 2,
                        run: cur.run,
                        state: "running",
                        role: cur.role,
                        pid: cur.pid,
                        elapsed_sec: cur.elapsedSec,
                        last_progress: cur.lastProgress,
                        stderr_tail: cur.stderrTail,
                        stderr_log: cur.stderrLog,
                        result_path: cur.resultPath,
                    }, redact));
                }
                else {
                    const elapsed = cur.elapsedSec === null ? "?" : `${cur.elapsedSec}s`;
                    const progressSuffix = cur.lastProgress !== null ? ` | ${cur.lastProgress}` : "";
                    out.write(redact(`run=${cur.run} state=running pid=${cur.pid} elapsed=${elapsed}${progressSuffix}\n`));
                }
                return STILL_RUNNING_EXIT;
            }
            await sleepAbortable(Math.min(pollMs, remaining), waitAbort.signal);
        }
    }
    finally {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
        if (ctx.signal !== undefined) {
            ctx.signal.removeEventListener("abort", onExternalAbort);
        }
    }
}
export async function runCancel(stateDir, args, ctx) {
    let runArg = "";
    let json = false;
    for (const arg of args) {
        if (arg === "-h" || arg === "--help") {
            if (ctx.onHelp)
                ctx.onHelp();
            throw new DetachRefusalError("", 2);
        }
        else if (arg === "--json") {
            json = true;
        }
        else if (arg.startsWith("-")) {
            throw new DetachRefusalError(`cancel: unknown option '${maskFlag(arg)}'`, 2);
        }
        else if (runArg !== "") {
            throw new DetachRefusalError("cancel: give one run", 2);
        }
        else {
            runArg = arg;
        }
    }
    if (runArg === "") {
        throw new DetachRefusalError("cancel: give the run ID or path", 2);
    }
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
    const emitAlreadyCompleted = (resObj, opts) => {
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
    const emitPublishError = (errMsg, opts) => {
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
    const readCancelResult = (allowUnfinalizedDead) => {
        if (hasLiveRunLock(stateDir, runDir, env)) {
            const direct = readJsonResultFile(join(runDir, "result.json"), RESULT_MAX_BYTES, run, true);
            if (direct.readError !== undefined)
                return { status: "publish_error", error: direct.readError };
            if (direct.exists && direct.result === null)
                return { status: "publish_error", error: "result.json is invalid or mismatched" };
            if (direct.result === null)
                return { status: "absent" };
            const expectedRole = readDetachedMeta(runDir)?.role ?? parseDetachedRoleFromRunId(run);
            if (!isValidDetachedResultV2(direct.result.data, run, expectedRole))
                return { status: "publish_error", error: "result.json failed schema validation" };
            return { status: "ok", result: direct.result };
        }
        return readOrPromoteFinalizedResultDetailed(runDir, run, allowUnfinalizedDead);
    };
    const existingResult = readCancelResult(false);
    if (existingResult.status === "ok") {
        return emitAlreadyCompleted(existingResult.result, { signalled: false });
    }
    if (existingResult.status === "publish_error") {
        return emitPublishError(existingResult.error, { signalled: false });
    }
    let effectiveMeta = meta;
    if (effectiveMeta === null) {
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
            effectiveMeta = {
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
    else if (effectiveMeta.state === "starting" && effectiveMeta.pid === 0) {
        const startDeadline = Date.now() + STARTING_CANCEL_WAIT_MS;
        for (;;) {
            const racedRes = readCancelResult(false);
            if (racedRes.status === "ok") {
                return emitAlreadyCompleted(racedRes.result, { signalled: false });
            }
            if (racedRes.status === "publish_error") {
                return emitPublishError(racedRes.error, { signalled: false });
            }
            const freshMeta = readDetachedMeta(runDir);
            if (freshMeta !== null && freshMeta.pid > 1) {
                effectiveMeta = freshMeta;
                break;
            }
            const lockInfo = inspectLock(stateDir, runDir, env);
            if (lockInfo.held
                && lockInfo.alive
                && lockInfo.pid !== null
                && lockInfo.pid > 1
                && (lockInfo.kind === "worker" || lockInfo.kind === "reader")) {
                effectiveMeta = { ...effectiveMeta, pid: lockInfo.pid };
                break;
            }
            const lc = readLifecycle(runDir);
            const launcherAlive = lc !== null && lc.state === "active" && lc.pid > 1 && isProcessAliveNonZombie(lc.pid, env);
            if (!launcherAlive || Date.now() >= startDeadline) {
                if (!launcherAlive) {
                    // Close the starting/pid:0 TOCTOU window before reporting launcher crash:
                    // re-check finalized/staged result, detached.json (pid > 1), and lock holder.
                    const recheckMeta = readDetachedMeta(runDir);
                    if (recheckMeta !== null && recheckMeta.pid > 1) {
                        effectiveMeta = recheckMeta;
                        break;
                    }
                    const recheckLock = inspectLock(stateDir, runDir, env);
                    if (recheckLock.held
                        && recheckLock.alive
                        && recheckLock.pid !== null
                        && recheckLock.pid > 1
                        && (recheckLock.kind === "worker" || recheckLock.kind === "reader")) {
                        effectiveMeta = { ...effectiveMeta, pid: recheckLock.pid };
                        break;
                    }
                    const deadStartRes = readCancelResult(true);
                    if (deadStartRes.status === "ok") {
                        return emitAlreadyCompleted(deadStartRes.result, { signalled: false });
                    }
                    if (deadStartRes.status === "publish_error") {
                        return emitPublishError(deadStartRes.error, { signalled: false });
                    }
                    const { lines } = readStderrLines(runDir, effectiveMeta, redact);
                    finalizeDeadActiveLifecycle(stateDir, runDir, env);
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
            await new Promise((r) => setTimeout(r, 50));
        }
    }
    const pid = effectiveMeta.pid;
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid > MAX_PID) {
        throw new DetachRefusalError(`cancel: refusing invalid pid '${String(pid)}' for run '${run}'`, 2);
    }
    const identity = verifyDetachedProcessIdentity(stateDir, runDir, { ...effectiveMeta, run }, env);
    if (identity !== "match") {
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
        finalizeDeadActiveLifecycle(stateDir, runDir, env);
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
    try {
        signalDetachedProcess(pid, "SIGTERM");
    }
    catch (error) {
        throw new DetachRefusalError(`cancel: could not signal pid ${pid}: ${error instanceof Error ? error.message : String(error)}`, 1);
    }
    // Wait briefly up to CANCEL_WAIT_MS for process exit so cancel.abort() -> finalSweep() completes cleanly.
    const deadline = Date.now() + CANCEL_WAIT_MS;
    while (Date.now() < deadline) {
        if (verifyDetachedProcessIdentity(stateDir, runDir, { ...effectiveMeta, run }, env) !== "match")
            break;
        await new Promise((r) => setTimeout(r, 75));
    }
    let postIdentity = verifyDetachedProcessIdentity(stateDir, runDir, { ...effectiveMeta, run }, env);
    let afterResult = readCancelResult(postIdentity === "dead" || postIdentity === "mismatch");
    let escalatedToSigkill = false;
    const emitPostSignalResult = (resObj, currentIdentity) => {
        const { lines } = readStderrLines(runDir, effectiveMeta, redact);
        if (!isCancelledOutcome(resObj.data)) {
            return emitAlreadyCompleted(resObj, { signalled: true, pid, stderrTail: lines });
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
    if (afterResult.status === "ok") {
        return emitPostSignalResult(afterResult.result, postIdentity);
    }
    if (afterResult.status === "publish_error") {
        const { lines } = readStderrLines(runDir, effectiveMeta, redact);
        const confirmedStopped = postIdentity === "dead" || postIdentity === "mismatch";
        return emitPublishError(afterResult.error, { signalled: true, stopped: confirmedStopped, pid, stderrTail: lines });
    }
    // If the worker is still verified as matching after CANCEL_WAIT_MS (e.g. wedged / ignoring SIGTERM),
    // re-verify strictly === "match" and escalate to SIGKILL. Never send SIGKILL on "unverified"!
    if (postIdentity === "match") {
        afterResult = readCancelResult(false);
        if (afterResult.status === "ok") {
            return emitPostSignalResult(afterResult.result, postIdentity);
        }
        if (afterResult.status === "publish_error") {
            const { lines } = readStderrLines(runDir, effectiveMeta, redact);
            return emitPublishError(afterResult.error, { signalled: true, stopped: false, pid, stderrTail: lines });
        }
        postIdentity = verifyDetachedProcessIdentity(stateDir, runDir, { ...effectiveMeta, run }, env);
        if (postIdentity === "match") {
            try {
                signalDetachedProcess(pid, "SIGKILL");
                escalatedToSigkill = true;
            }
            catch {
                // Unable to deliver SIGKILL (e.g. EPERM); fall through to cancelling exit 1.
            }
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
            if (afterResult.status === "ok") {
                return emitPostSignalResult(afterResult.result, postIdentity);
            }
            if (afterResult.status === "publish_error") {
                const { lines } = readStderrLines(runDir, effectiveMeta, redact);
                const confirmedStopped = postIdentity === "dead" || postIdentity === "mismatch";
                return emitPublishError(afterResult.error, { signalled: true, stopped: confirmedStopped, pid, stderrTail: lines });
            }
        }
    }
    const { lines } = readStderrLines(runDir, effectiveMeta, redact);
    // ONLY enter the dead-process synthetic INTERRUPTED result path when process exit is verified
    // ("dead" or "mismatch"). Never synthesize INTERRUPTED/sweep_ok:true on "unverified" or "match"!
    if (postIdentity === "dead" || postIdentity === "mismatch") {
        const racedBeforeFallback = readCancelResult(true);
        if (racedBeforeFallback.status === "ok") {
            return emitPostSignalResult(racedBeforeFallback.result, postIdentity);
        }
        if (racedBeforeFallback.status === "publish_error") {
            return emitPublishError(racedBeforeFallback.error, { signalled: true, stopped: true, pid, stderrTail: lines });
        }
        const resultPath = join(runDir, "result.json");
        const cancelledRecord = {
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
                    return emitPostSignalResult(racedWhileLocked.result, postIdentity);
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
                return emitPostSignalResult(racedInside.result, postIdentity);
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
                return emitPostSignalResult(racedWinner.result, postIdentity);
            }
            if (racedWinner.status === "publish_error") {
                return emitPublishError(racedWinner.error, { signalled: true, stopped: true, pid, stderrTail: lines });
            }
        }
        // Confirm a valid result.json actually exists on disk before marking detached.json "completed"
        // or returning exit 0 (Astra #11: ENOSPC / write failure must not report success).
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
            return emitPostSignalResult(confirmedResult, postIdentity);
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
    // postIdentity === "unverified" or still "match" after SIGKILL escalation:
    // never synthesize INTERRUPTED and never exit 0 while termination is unconfirmed.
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
