import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, rmdirSync, openSync, realpathSync, unlinkSync, writeFileSync, writeSync, } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { configPath, sandboxPolicy } from "./config.mjs";
import { DEV_NULL, IS_WIN32, openNoFollowSync, resolveGitBashPath } from "./io.mjs";
import { killProcessTreeWin32, snapshotOf, sweep } from "./process-sweep.mjs";
import { DeadlineExceeded, armDeadlineTimer } from "./process-watchdog.mjs";
import { buildSanitizedPath, buildV3SandboxCommand, bwrapStatusHasChildPid, deriveToolchains, ensureMktempShim, isOsSandboxSupportedPlatform, launchRefusal, sandboxBackendForPlatform, } from "./sandbox.mjs";
import { MAX_HANDS_REQ_BYTES, MAX_TOOL_OUTPUT_BYTES, truncateUtf8 } from "./tools.mjs";
import { capture, captureVerifyChanges } from "./capture.mjs";
import { removeRun } from "./isolated-copy.mjs";
import { deserializeCapture, serializeCapture } from "./helper-runner.mjs";
const MAX_IPC_RES_BYTES = 1024 * 1024;
const MAX_HELPER_RES_BYTES = 16 * 1024 * 1024;
const MAX_BASH_LOG_READ_BYTES = 2 * 1024 * 1024;
const STREAM_DRAIN_GRACE_MS = 500;
const SEARCH_TOOL_HARD_TIMEOUT_MS = 15_000;
export class HelperLaunchRefusal extends Error {
    sweepOk;
    survivors;
    constructor(message, sweepOk = true, survivors = []) {
        super(message);
        this.name = "HelperLaunchRefusal";
        this.sweepOk = sweepOk;
        this.survivors = survivors;
    }
}
export class HelperSweepError extends Error {
    survivors;
    constructor(op, survivors) {
        super(`helper ${op} process sweep failed; surviving PIDs: ${survivors.join(", ")}`);
        this.name = "HelperSweepError";
        this.survivors = survivors;
    }
}
const resolvedModuleCache = new Map();
const trustedFilesCache = new Map();
const toolchainCache = new Map();
function resolveBuiltModule(name) {
    const cached = resolvedModuleCache.get(name);
    if (cached !== undefined)
        return cached;
    const candidates = [
        `./${name}.mjs`,
        `../skills/worker/lib/${name}.mjs`,
        `../../../skills/worker/lib/${name}.mjs`,
        `../../../../skills/worker/lib/${name}.mjs`,
    ];
    for (const rel of candidates) {
        const p = fileURLToPath(new URL(rel, import.meta.url));
        if (existsSync(p)) {
            const real = realpathSync.native(p);
            resolvedModuleCache.set(name, real);
            return real;
        }
    }
    return fileURLToPath(new URL(`./${name}.mjs`, import.meta.url));
}
function trustedRunnerFiles(entry) {
    const cached = trustedFilesCache.get(entry);
    if (cached !== undefined)
        return cached;
    const names = entry === "hands-runner"
        ? ["hands-runner", "tools", "io"]
        : ["helper-runner", "capture", "isolated-copy", "io", "process-watchdog", "process-sweep", "config"];
    const files = [];
    for (const n of names) {
        const p = resolveBuiltModule(n);
        if (existsSync(p))
            files.push(p);
    }
    const result = [...new Set(files)];
    trustedFilesCache.set(entry, result);
    return result;
}
function getCachedToolchains(stateDir, activeConfigPath, platform = process.platform) {
    const key = `${platform}\0${stateDir}\0${activeConfigPath ?? ""}\0${process.env.PATH ?? ""}\0${process.execPath}`;
    const cached = toolchainCache.get(key);
    if (cached !== undefined)
        return cached;
    const tc = deriveToolchains({ stateDir, activeConfigPath, platform });
    toolchainCache.set(key, tc);
    return tc;
}
function isGroupAlive(pid) {
    try {
        process.kill(IS_WIN32 ? pid : -pid, 0);
        return true;
    }
    catch (error) {
        return error?.code !== "ESRCH";
    }
}
function waitAtMost(p, ms) {
    return new Promise((resolve) => {
        const t = setTimeout(() => resolve({ timedOut: true }), Math.max(1, ms));
        t.unref();
        p.then(() => { clearTimeout(t); resolve({ timedOut: false }); }, () => { clearTimeout(t); resolve({ timedOut: false }); });
    });
}
async function conditionalSweep(pid, forced, exited, exitPromise, leaderStarts) {
    if (!forced && exited() && !isGroupAlive(pid)) {
        return { ok: true, survivors: [] };
    }
    const snap = !exited() ? snapshotOf(pid) : new Map();
    const exactStart = snap.get(pid);
    if (exactStart !== undefined && exactStart !== "") {
        leaderStarts?.set(pid, exactStart);
    }
    if (!exited()) {
        if (IS_WIN32) {
            killProcessTreeWin32(pid);
        }
        else {
            try {
                process.kill(-pid, "SIGTERM");
            }
            catch { }
        }
        await waitAtMost(exitPromise, 500);
    }
    const res = await sweep(pid, snap, () => !exited());
    if (!exited()) {
        await waitAtMost(exitPromise, 500);
    }
    if (!exited()) {
        return {
            ok: false,
            survivors: res.survivors.includes(pid) ? res.survivors : [...res.survivors, pid],
        };
    }
    return res;
}
function readStreamBounded(stream, maxBytes) {
    const chunks = [];
    let total = 0;
    let over = false;
    let settled = false;
    let finish = () => { };
    const done = new Promise((resolve) => {
        finish = () => {
            if (settled)
                return;
            settled = true;
            resolve(Buffer.concat(chunks));
        };
        stream.on("data", (chunk) => {
            if (over)
                return; // keep draining so child never blocks on pipe backpressure
            const remaining = maxBytes - total;
            if (chunk.length <= remaining) {
                chunks.push(chunk);
                total += chunk.length;
            }
            else {
                if (remaining > 0) {
                    chunks.push(chunk.subarray(0, remaining));
                    total += remaining;
                }
                over = true;
            }
        });
        stream.once("end", finish);
        stream.once("close", finish);
        stream.once("error", finish);
    });
    const destroy = () => {
        if ("destroy" in stream && typeof stream.destroy === "function") {
            try {
                stream.destroy();
            }
            catch { }
        }
        finish();
    };
    return { done, exceeded: () => over, destroy };
}
async function waitAndSweep(child, opts) {
    let exited = false;
    let exitCode = null;
    let timedOut = false;
    let interrupted = false;
    let resolveExit = () => { };
    const exitPromise = new Promise((resolve) => { resolveExit = resolve; });
    let resolveWait = () => { };
    const waitPromise = new Promise((resolve) => { resolveWait = resolve; });
    const doneWait = () => resolveWait();
    child.once("exit", (code) => {
        exited = true;
        exitCode = code;
        resolveExit();
        doneWait();
    });
    child.once("error", () => {
        exited = true;
        exitCode = 127;
        resolveExit();
        doneWait();
    });
    const onAbort = () => {
        interrupted = true;
        doneWait();
    };
    if (opts.cancel.aborted) {
        interrupted = true;
        doneWait();
    }
    else {
        opts.cancel.addEventListener("abort", onAbort, { once: true });
    }
    const stopTimer = opts.deadlineMs !== undefined
        ? armDeadlineTimer(opts.deadlineMs, () => {
            timedOut = true;
            doneWait();
        })
        : () => { };
    try {
        await waitPromise;
    }
    finally {
        stopTimer();
        opts.cancel.removeEventListener("abort", onAbort);
    }
    const forced = opts.forceFullSweep || timedOut || interrupted || exitCode !== 0 || !exited;
    const sweepRes = child.pid !== undefined
        ? await conditionalSweep(child.pid, forced, () => exited, exitPromise, opts.leaderStarts)
        : { ok: true, survivors: [] };
    let sweepOk = sweepRes.ok;
    if (opts.streams.length > 0) {
        const drain = await waitAtMost(Promise.all(opts.streams.map((s) => s.done)), STREAM_DRAIN_GRACE_MS);
        if (drain.timedOut) {
            for (const s of opts.streams)
                s.destroy();
            if (!timedOut && !interrupted)
                sweepOk = false;
        }
    }
    const survivors = !sweepOk && !sweepRes.survivors.length && child.pid !== undefined ? [child.pid] : sweepRes.survivors;
    return { exitCode, timedOut, interrupted, sweepOk, survivors };
}
function buildNonSandboxEnv(ctx) {
    if (IS_WIN32) {
        const tc = getCachedToolchains(ctx.stateDir, ctx.activeConfigPath, "win32");
        const pathVal = buildSanitizedPath({
            resolvedBins: tc.resolvedBins,
            extraRoots: tc.extraRoots,
            workDir: ctx.rootDir,
            tmpDir: ctx.tmpDir,
            fakeHome: ctx.fakeHome,
            seatbeltActive: false,
            platform: "win32",
        });
        const sysRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
        const tmpTarget = ctx.role === "explorer" || ctx.role === "reviewer" ? ctx.fakeHome : ctx.tmpDir;
        return {
            PATH: pathVal,
            SystemRoot: sysRoot,
            WINDIR: process.env.WINDIR || sysRoot,
            COMSPEC: process.env.COMSPEC || join(sysRoot, "System32", "cmd.exe"),
            PATHEXT: process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD",
            OS: process.env.OS || "Windows_NT",
            PROCESSOR_ARCHITECTURE: process.env.PROCESSOR_ARCHITECTURE || "AMD64",
            NUMBER_OF_PROCESSORS: process.env.NUMBER_OF_PROCESSORS || "1",
            HOME: ctx.fakeHome,
            USERPROFILE: ctx.fakeHome,
            APPDATA: join(ctx.fakeHome, "AppData", "Roaming"),
            LOCALAPPDATA: join(ctx.fakeHome, "AppData", "Local"),
            TEMP: tmpTarget,
            TMP: tmpTarget,
            TMPDIR: tmpTarget,
            MSYS_NO_PATHCONV: "1",
            GIT_CONFIG_GLOBAL: DEV_NULL,
            GIT_CONFIG_SYSTEM: DEV_NULL,
            GIT_CONFIG_NOSYSTEM: "1",
            OPENSSL_CONF: DEV_NULL,
            ...(ctx.role === "worker"
                ? {
                    XDG_CACHE_HOME: join(ctx.tmpDir, "cache"),
                    npm_config_cache: join(ctx.tmpDir, "npm-cache"),
                }
                : {}),
        };
    }
    const tc = getCachedToolchains(ctx.stateDir, ctx.activeConfigPath, "linux");
    const pathVal = buildSanitizedPath({
        resolvedBins: tc.resolvedBins,
        extraRoots: tc.extraRoots,
        workDir: ctx.rootDir,
        tmpDir: ctx.tmpDir,
        fakeHome: ctx.fakeHome,
        seatbeltActive: false,
    });
    return {
        PATH: pathVal,
        HOME: ctx.fakeHome,
        XDG_CONFIG_HOME: join(ctx.fakeHome, ".config"),
        TMPDIR: ctx.role === "explorer" || ctx.role === "reviewer" ? ctx.fakeHome : ctx.tmpDir,
        LANG: process.env.LANG || "C.UTF-8",
        GIT_CONFIG_NOSYSTEM: "1",
        OPENSSL_CONF: "/dev/null",
        ...(ctx.role === "worker"
            ? {
                XDG_CACHE_HOME: join(ctx.tmpDir, "cache"),
                npm_config_cache: join(ctx.tmpDir, "npm-cache"),
            }
            : {}),
    };
}
export async function runFileToolInHands(ctx, toolName, args) {
    if (ctx.cancel.aborted) {
        return { ok: false, output: "error: interrupted", sweepOk: true, survivors: [], interrupted: true };
    }
    if (ctx.deadlineMs !== undefined && performance.now() >= ctx.deadlineMs) {
        return { ok: false, output: "error: max-runtime exceeded", sweepOk: true, survivors: [], timedOut: true };
    }
    mkdirSync(ctx.fakeHome, { recursive: true, mode: 0o700 });
    if (ctx.role === "worker")
        mkdirSync(ctx.tmpDir, { recursive: true, mode: 0o700 });
    const useOsSandbox = ctx.sandbox === "on" && isOsSandboxSupportedPlatform(process.platform);
    const isBwrap = useOsSandbox && sandboxBackendForPlatform(process.platform) === "bwrap";
    const runnerPath = resolveBuiltModule("hands-runner");
    const baseCmd = [process.execPath, runnerPath, toolName];
    let cmd = baseCmd;
    let env;
    if (useOsSandbox) {
        const kind = ctx.role === "worker" ? "worker" : "reader";
        const mktempShim = kind === "worker" && process.platform === "darwin" ? ensureMktempShim(ctx.runDir) : undefined;
        const tc = getCachedToolchains(ctx.stateDir, ctx.activeConfigPath);
        const built = buildV3SandboxCommand(baseCmd, {
            kind,
            stateDir: ctx.stateDir,
            runDir: ctx.runDir,
            workDir: ctx.rootDir,
            tmpDir: ctx.tmpDir,
            fakeHome: ctx.fakeHome,
            cwd: ctx.cwd,
            mktempShim,
            trustedCodeFiles: trustedRunnerFiles("hands-runner"),
            extraRoots: tc.extraRoots,
            resolvedBins: tc.resolvedBins,
            activeConfigPath: ctx.activeConfigPath,
            verifyNetwork: "none",
            ...(isBwrap ? { jsonStatusFd: 4 } : {}),
        });
        cmd = built.command;
        env = built.env;
    }
    else {
        env = buildNonSandboxEnv(ctx);
    }
    const reqJson = JSON.stringify({
        role: ctx.role,
        rootDir: ctx.rootDir,
        cwd: ctx.cwd,
        rejectHardlinks: ctx.role !== "worker",
        blockProjectSecrets: ctx.blockProjectSecrets === true,
        args,
    });
    const reqBytes = Buffer.byteLength(reqJson, "utf8");
    if (reqBytes > MAX_HANDS_REQ_BYTES) {
        return {
            ok: false,
            output: `error: tool arguments exceed ${Math.floor(MAX_HANDS_REQ_BYTES / (1024 * 1024))} MiB IPC limit (${reqBytes} bytes); reduce content size`,
            sweepOk: true,
            survivors: [],
        };
    }
    const spawnEpochMs = Date.now();
    let child;
    try {
        child = spawn(cmd[0] ?? "", cmd.slice(1), {
            cwd: ctx.cwd,
            detached: true,
            windowsHide: true,
            stdio: isBwrap ? ["pipe", "ignore", "pipe", "pipe", "pipe"] : ["pipe", "ignore", "pipe", "pipe"],
            env: { ...env, PWD: ctx.cwd },
        });
    }
    catch (error) {
        return {
            ok: false,
            output: truncateUtf8(ctx.redact(`error: failed to spawn hands runner: ${error instanceof Error ? error.message : String(error)}`), MAX_TOOL_OUTPUT_BYTES),
            sweepOk: true,
            survivors: [],
        };
    }
    if (child.pid !== undefined) {
        ctx.leaders?.add(child.pid);
        if (IS_WIN32)
            ctx.leaderStarts?.set(child.pid, String(spawnEpochMs));
    }
    const fd3 = child.stdio[3];
    const fd4 = isBwrap ? child.stdio[4] : null;
    const fd3Read = fd3 ? readStreamBounded(fd3, MAX_IPC_RES_BYTES) : null;
    const fd4Read = fd4 ? readStreamBounded(fd4, 16 * 1024) : null;
    const stderrRead = child.stderr ? readStreamBounded(child.stderr, 64 * 1024) : null;
    const streams = [];
    if (fd3Read)
        streams.push(fd3Read);
    if (fd4Read)
        streams.push(fd4Read);
    if (stderrRead)
        streams.push(stderrRead);
    if (child.stdin) {
        child.stdin.on("error", () => { });
        child.stdin.end(reqJson);
    }
    const toolTimeoutMs = toolName === "grep" || toolName === "glob" ? SEARCH_TOOL_HARD_TIMEOUT_MS : undefined;
    const toolDeadline = toolTimeoutMs !== undefined ? performance.now() + toolTimeoutMs : undefined;
    const effectiveDeadline = ctx.deadlineMs === undefined
        ? toolDeadline
        : (toolDeadline === undefined ? ctx.deadlineMs : Math.min(ctx.deadlineMs, toolDeadline));
    const waited = await waitAndSweep(child, {
        deadlineMs: effectiveDeadline,
        cancel: ctx.cancel,
        forceFullSweep: false,
        streams,
        leaderStarts: ctx.leaderStarts,
    });
    const errBuf = stderrRead ? await stderrRead.done : Buffer.alloc(0);
    const statusBuf = fd4Read ? await fd4Read.done : Buffer.alloc(0);
    const refusal = useOsSandbox
        ? launchRefusal(waited.exitCode, errBuf.toString("utf8"), process.platform, isBwrap ? { bwrapChildStarted: bwrapStatusHasChildPid(statusBuf.toString("utf8")) } : undefined)
        : null;
    if (refusal !== null) {
        return {
            ok: false,
            output: truncateUtf8(ctx.redact(refusal), MAX_TOOL_OUTPUT_BYTES),
            sweepOk: waited.sweepOk,
            survivors: waited.survivors,
            sandboxRefused: true,
        };
    }
    if (waited.interrupted) {
        return { ok: false, output: "error: interrupted", sweepOk: waited.sweepOk, survivors: waited.survivors, interrupted: true };
    }
    if (waited.timedOut) {
        const hitRunDeadline = ctx.deadlineMs !== undefined
            && (toolDeadline === undefined || ctx.deadlineMs <= toolDeadline || performance.now() >= ctx.deadlineMs);
        if (hitRunDeadline) {
            return { ok: false, output: "error: max-runtime exceeded", sweepOk: waited.sweepOk, survivors: waited.survivors, timedOut: true };
        }
        return {
            ok: false,
            output: `error: ${toolName} timed out after ${Math.round((toolTimeoutMs ?? SEARCH_TOOL_HARD_TIMEOUT_MS) / 1000)}s`,
            sweepOk: waited.sweepOk,
            survivors: waited.survivors,
        };
    }
    if (!fd3Read) {
        return { ok: false, output: "error: hands IPC fd 3 missing", sweepOk: waited.sweepOk, survivors: waited.survivors };
    }
    const resBuf = await fd3Read.done;
    if (fd3Read.exceeded()) {
        return { ok: false, output: "error: hands IPC response exceeded 1 MiB", sweepOk: waited.sweepOk, survivors: waited.survivors };
    }
    if (resBuf.length === 0) {
        const stderrText = ctx.redact(errBuf.toString("utf8").trim().slice(0, 500));
        return {
            ok: false,
            output: truncateUtf8(`error: hands exited with empty response (exit ${waited.exitCode ?? "?"})${stderrText ? `: ${stderrText}` : ""}`, MAX_TOOL_OUTPUT_BYTES),
            sweepOk: waited.sweepOk,
            survivors: waited.survivors,
        };
    }
    try {
        const parsed = JSON.parse(resBuf.toString("utf8"));
        if (typeof parsed.ok !== "boolean" || typeof parsed.output !== "string") {
            return { ok: false, output: "error: malformed hands IPC response schema", sweepOk: waited.sweepOk, survivors: waited.survivors };
        }
        return {
            ok: parsed.ok,
            output: truncateUtf8(ctx.redact(parsed.output), MAX_TOOL_OUTPUT_BYTES),
            sweepOk: waited.sweepOk,
            survivors: waited.survivors,
        };
    }
    catch {
        return { ok: false, output: "error: invalid JSON in hands IPC response", sweepOk: waited.sweepOk, survivors: waited.survivors };
    }
}
export function formatBashToolOutput(combined, exitCode, timedOut, interrupted) {
    const statusParts = [];
    if (interrupted)
        statusParts.push("command interrupted");
    if (timedOut)
        statusParts.push("command timed out");
    statusParts.push(`exit_code: ${exitCode}`);
    statusParts.push(`timed_out: ${timedOut}`);
    statusParts.push(`interrupted: ${interrupted}`);
    const statusLine = `[${statusParts.join("; ")}]`;
    if (combined === "") {
        return `(no output)\n${statusLine}`;
    }
    const footerBytes = Buffer.byteLength(`\n${statusLine}`, "utf8");
    const bodyBudget = Math.max(0, MAX_TOOL_OUTPUT_BYTES - footerBytes);
    const safeBody = truncateUtf8(combined, bodyBudget, "\n...[output truncated at 32 KiB]");
    const joiner = safeBody.endsWith("\n") ? "" : "\n";
    return `${safeBody}${joiner}${statusLine}`;
}
export async function runBashInHands(ctx, command, opts = {}) {
    if (ctx.cancel.aborted) {
        return {
            ok: false,
            exitCode: 130,
            output: formatBashToolOutput("error: interrupted", 130, false, true),
            sweepOk: true,
            survivors: [],
            timedOut: false,
            interrupted: true,
        };
    }
    if (ctx.deadlineMs !== undefined && performance.now() >= ctx.deadlineMs) {
        return {
            ok: false,
            exitCode: 124,
            output: formatBashToolOutput("error: max-runtime exceeded", 124, true, false),
            sweepOk: true,
            survivors: [],
            timedOut: true,
            interrupted: false,
        };
    }
    mkdirSync(ctx.fakeHome, { recursive: true, mode: 0o700 });
    mkdirSync(ctx.tmpDir, { recursive: true, mode: 0o700 });
    const scriptsDir = join(ctx.runDir, "scripts");
    mkdirSync(scriptsDir, { recursive: true, mode: 0o700 });
    const id = randomBytes(8).toString("hex");
    const scriptPath = join(scriptsDir, `${id}.sh`);
    let readScriptFd = -1;
    let child;
    const useOsSandbox = ctx.sandbox === "on" && isOsSandboxSupportedPlatform(process.platform);
    const isBwrap = useOsSandbox && sandboxBackendForPlatform(process.platform) === "bwrap";
    const spawnEpochMs = Date.now();
    if (IS_WIN32) {
        const bashExe = resolveGitBashPath();
        if (bashExe === null) {
            return {
                ok: false,
                exitCode: 127,
                output: formatBashToolOutput("error: Git Bash not found; install Git for Windows or set DS_GIT_BASH", 127, false, false),
                sweepOk: true,
                survivors: [],
                timedOut: false,
                interrupted: false,
            };
        }
        try {
            const sFd = openNoFollowSync(scriptPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
            try {
                const buf = Buffer.from(command, "utf8");
                let off = 0;
                while (off < buf.length)
                    off += writeSync(sFd, buf, off, buf.length - off);
            }
            finally {
                closeSync(sFd);
            }
            const env = buildNonSandboxEnv(ctx);
            child = spawn(bashExe, ["--noprofile", "--norc", scriptPath], {
                cwd: ctx.cwd,
                detached: true,
                windowsHide: true,
                stdio: ["ignore", "pipe", "pipe"],
                env: { ...env, MSYS_NO_PATHCONV: "1", PWD: ctx.cwd },
            });
        }
        catch (error) {
            try {
                unlinkSync(scriptPath);
            }
            catch { }
            const msg = ctx.redact(`error: failed to spawn Git Bash: ${error instanceof Error ? error.message : String(error)}`);
            return {
                ok: false,
                exitCode: 127,
                output: formatBashToolOutput(msg, 127, false, false),
                sweepOk: true,
                survivors: [],
                timedOut: false,
                interrupted: false,
            };
        }
    }
    else {
        try {
            const sFd = openSync(scriptPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
            try {
                const buf = Buffer.from(command, "utf8");
                let off = 0;
                while (off < buf.length)
                    off += writeSync(sFd, buf, off, buf.length - off);
            }
            finally {
                closeSync(sFd);
            }
            readScriptFd = openSync(scriptPath, constants.O_RDONLY | constants.O_NOFOLLOW);
            const baseCmd = ["/bin/bash", "/dev/fd/3"];
            let cmd = baseCmd;
            let env;
            if (useOsSandbox) {
                const mktempShim = process.platform === "darwin" ? ensureMktempShim(ctx.runDir) : undefined;
                const tc = getCachedToolchains(ctx.stateDir, ctx.activeConfigPath);
                const built = buildV3SandboxCommand(baseCmd, {
                    kind: "worker",
                    stateDir: ctx.stateDir,
                    runDir: ctx.runDir,
                    workDir: ctx.rootDir,
                    tmpDir: ctx.tmpDir,
                    fakeHome: ctx.fakeHome,
                    cwd: ctx.cwd,
                    mktempShim,
                    stagedScript: scriptPath,
                    extraRoots: tc.extraRoots,
                    resolvedBins: tc.resolvedBins,
                    activeConfigPath: ctx.activeConfigPath,
                    verifyNetwork: opts.isVerify ? (ctx.verifyNetwork ?? "none") : "none",
                    ...(isBwrap ? { jsonStatusFd: 4 } : {}),
                });
                cmd = built.command;
                env = built.env;
            }
            else {
                env = buildNonSandboxEnv(ctx);
            }
            child = spawn(cmd[0] ?? "", cmd.slice(1), {
                cwd: ctx.cwd,
                detached: true,
                stdio: isBwrap ? ["ignore", "pipe", "pipe", readScriptFd, "pipe"] : ["ignore", "pipe", "pipe", readScriptFd],
                env: { ...env, PWD: ctx.cwd },
            });
        }
        catch (error) {
            try {
                unlinkSync(scriptPath);
            }
            catch { }
            throw error;
        }
        finally {
            if (readScriptFd >= 0) {
                try {
                    closeSync(readScriptFd);
                }
                catch { }
            }
        }
    }
    if (child.pid !== undefined) {
        ctx.leaders?.add(child.pid);
        if (IS_WIN32)
            ctx.leaderStarts?.set(child.pid, String(spawnEpochMs));
    }
    let effectiveDeadline = ctx.deadlineMs;
    if (opts.timeoutSec !== undefined && opts.timeoutSec > 0) {
        const toolDeadline = performance.now() + opts.timeoutSec * 1000;
        effectiveDeadline = effectiveDeadline === undefined ? toolDeadline : Math.min(effectiveDeadline, toolDeadline);
    }
    const outRead = child.stdout ? readStreamBounded(child.stdout, MAX_BASH_LOG_READ_BYTES) : null;
    const errRead = child.stderr ? readStreamBounded(child.stderr, MAX_BASH_LOG_READ_BYTES) : null;
    const fd4 = isBwrap ? child.stdio[4] : null;
    const fd4Read = fd4 ? readStreamBounded(fd4, 16 * 1024) : null;
    const streams = [];
    if (outRead)
        streams.push(outRead);
    if (errRead)
        streams.push(errRead);
    if (fd4Read)
        streams.push(fd4Read);
    let waited;
    try {
        waited = await waitAndSweep(child, {
            deadlineMs: effectiveDeadline,
            cancel: ctx.cancel,
            forceFullSweep: true,
            streams,
            leaderStarts: ctx.leaderStarts,
        });
    }
    finally {
        try {
            unlinkSync(scriptPath);
        }
        catch { }
    }
    const outBuf = outRead ? await outRead.done : Buffer.alloc(0);
    const errBuf = errRead ? await errRead.done : Buffer.alloc(0);
    const statusBuf = fd4Read ? await fd4Read.done : Buffer.alloc(0);
    const rawOut = `${outBuf.toString("utf8")}${outRead?.exceeded() ? "\n...[stdout truncated]" : ""}`;
    const rawErr = `${errBuf.toString("utf8")}${errRead?.exceeded() ? "\n...[stderr truncated]" : ""}`;
    const safeOut = ctx.redact(rawOut);
    const safeErr = ctx.redact(rawErr);
    if (opts.stdoutLogPath) {
        mkdirSync(dirname(opts.stdoutLogPath), { recursive: true, mode: 0o700 });
        writeFileSync(opts.stdoutLogPath, safeOut, { mode: 0o600 });
    }
    if (opts.stderrLogPath) {
        mkdirSync(dirname(opts.stderrLogPath), { recursive: true, mode: 0o700 });
        writeFileSync(opts.stderrLogPath, safeErr, { mode: 0o600 });
    }
    const combined = safeErr !== ""
        ? `${safeOut}${safeOut.endsWith("\n") || safeOut === "" ? "" : "\n"}[stderr]\n${safeErr}`
        : safeOut;
    if (opts.combinedLogPath) {
        mkdirSync(dirname(opts.combinedLogPath), { recursive: true, mode: 0o700 });
        writeFileSync(opts.combinedLogPath, combined.endsWith("\n") || combined === "" ? combined : `${combined}\n`, { mode: 0o600 });
    }
    const code = waited.interrupted ? 130 : waited.timedOut ? 124 : (waited.exitCode ?? 127);
    const refused = useOsSandbox && launchRefusal(waited.exitCode, rawErr, process.platform, isBwrap ? { bwrapChildStarted: bwrapStatusHasChildPid(statusBuf.toString("utf8")) } : undefined) !== null;
    const output = formatBashToolOutput(combined, code, waited.timedOut, waited.interrupted);
    return {
        ok: !waited.interrupted && !waited.timedOut && code === 0,
        exitCode: code,
        output,
        sweepOk: waited.sweepOk,
        survivors: waited.survivors,
        timedOut: waited.timedOut,
        interrupted: waited.interrupted,
        sandboxRefused: refused,
        stdoutPath: opts.stdoutLogPath,
        stderrPath: opts.stderrLogPath,
    };
}
function helperCommand(ctx, op) {
    const tc = getCachedToolchains(ctx.stateDir, ctx.activeConfigPath);
    const isBwrap = sandboxBackendForPlatform(process.platform) === "bwrap";
    return buildV3SandboxCommand([process.execPath, resolveBuiltModule("helper-runner"), op], {
        ...tc,
        kind: "helper",
        stateDir: ctx.stateDir,
        runDir: ctx.runDir,
        fakeHome: ctx.fakeHome,
        cwd: ctx.runDir,
        activeConfigPath: ctx.activeConfigPath,
        trustedCodeFiles: trustedRunnerFiles("helper-runner"),
        verifyNetwork: "none",
        ...(isBwrap ? { jsonStatusFd: 4 } : {}),
    });
}
// Keep cleanup synchronous for apply/gc locks. Never retry a failed helper in Head.
export function removeRunInHelperSandboxSync(runDir, stateDir, scope, sandbox = sandboxPolicy(stateDir).value) {
    if (!isOsSandboxSupportedPlatform(process.platform) || sandbox === "off") {
        return scope === "copies" ? ["base", "work"].flatMap((name) => removeRun(join(runDir, name))) : removeRun(runDir);
    }
    if (!lstatSync(runDir).isDirectory())
        throw new Error("cleanup requires a real run directory");
    const isBwrap = sandboxBackendForPlatform(process.platform) === "bwrap";
    const built = helperCommand({ stateDir, runDir, fakeHome: runDir, activeConfigPath: configPath }, "remove-run");
    const res = spawnSync(built.command[0], built.command.slice(1), {
        cwd: runDir,
        env: { ...built.env, PWD: runDir },
        stdio: isBwrap ? ["pipe", "ignore", "pipe", "pipe", "pipe"] : ["pipe", "ignore", "pipe", "pipe"],
        input: JSON.stringify({ target: runDir, scope }),
        timeout: 30_000,
        killSignal: "SIGKILL",
        maxBuffer: MAX_HELPER_RES_BYTES,
    });
    if (res.error)
        throw res.error;
    const statusRaw = isBwrap && res.output?.[4] ? res.output[4].toString() : "";
    const refusal = launchRefusal(res.status, res.stderr?.toString() ?? "", process.platform, isBwrap ? { bwrapChildStarted: bwrapStatusHasChildPid(statusRaw) } : undefined);
    if (refusal)
        throw new HelperLaunchRefusal(refusal);
    if (res.status !== 0 || !res.output[3]?.length)
        throw new Error(`remove-run helper failed (exit ${res.status ?? "?"})`);
    const reply = JSON.parse(res.output[3].toString());
    if (!reply.ok || !Array.isArray(reply.remaining) || !reply.remaining.every((p) => typeof p === "string")) {
        throw new Error(reply.error || "invalid remove-run reply");
    }
    if (scope === "contents" && reply.remaining.length === 0)
        rmdirSync(runDir);
    return reply.remaining;
}
export async function runHelperInSandbox(ctx, op, payload) {
    const useOsSandbox = ctx.sandbox === "on" && isOsSandboxSupportedPlatform(process.platform);
    if (!useOsSandbox) {
        if (op === "capture-a") {
            const p = payload;
            const c = capture(p.run, new Map(p.before), p.excluded, p.ignoreRules, ctx.deadlineMs);
            return { ok: true, capture: serializeCapture(c) };
        }
        if (op === "capture-b") {
            const p = payload;
            const cap = deserializeCapture(p.capture);
            const vc = captureVerifyChanges(p.run, cap.postScan, cap, p.ignoreRules, ctx.deadlineMs, ctx.cancel);
            return { ok: true, verifyChanges: vc };
        }
        const p = payload;
        return { ok: true, remaining: removeRun(p.target) };
    }
    mkdirSync(ctx.fakeHome, { recursive: true, mode: 0o700 });
    const isBwrap = sandboxBackendForPlatform(process.platform) === "bwrap";
    const built = helperCommand(ctx, op);
    if (ctx.deadlineMs !== undefined && Number.isFinite(ctx.deadlineMs) && performance.now() >= ctx.deadlineMs) {
        throw new DeadlineExceeded(`max-runtime exceeded before ${op}`);
    }
    const child = spawn(built.command[0] ?? "", built.command.slice(1), {
        cwd: ctx.runDir,
        detached: true,
        stdio: isBwrap ? ["pipe", "ignore", "pipe", "pipe", "pipe"] : ["pipe", "ignore", "pipe", "pipe"],
        env: { ...built.env, PWD: ctx.runDir },
    });
    const fd3 = child.stdio[3];
    const fd4 = isBwrap ? child.stdio[4] : null;
    const fd3Read = fd3 ? readStreamBounded(fd3, MAX_HELPER_RES_BYTES) : null;
    const fd4Read = fd4 ? readStreamBounded(fd4, 16 * 1024) : null;
    const errRead = child.stderr ? readStreamBounded(child.stderr, 64 * 1024) : null;
    const streams = [];
    if (fd3Read)
        streams.push(fd3Read);
    if (fd4Read)
        streams.push(fd4Read);
    if (errRead)
        streams.push(errRead);
    if (child.stdin) {
        child.stdin.on("error", () => { });
        const remainingMs = ctx.deadlineMs === undefined ? undefined : Math.max(0, Math.floor(ctx.deadlineMs - performance.now()));
        child.stdin.end(JSON.stringify({ ...payload, deadlineMs: undefined, remainingMs }));
    }
    const waited = await waitAndSweep(child, {
        deadlineMs: ctx.deadlineMs,
        cancel: ctx.cancel,
        forceFullSweep: true,
        streams,
    });
    const errBuf = errRead ? await errRead.done : Buffer.alloc(0);
    const statusBuf = fd4Read ? await fd4Read.done : Buffer.alloc(0);
    const refusal = launchRefusal(waited.exitCode, errBuf.toString("utf8"), process.platform, isBwrap ? { bwrapChildStarted: bwrapStatusHasChildPid(statusBuf.toString("utf8")) } : undefined);
    if (refusal !== null)
        throw new HelperLaunchRefusal(ctx.redact(refusal), waited.sweepOk, waited.survivors);
    if (!waited.sweepOk) {
        throw new HelperSweepError(op, waited.survivors);
    }
    if (waited.interrupted)
        throw new Error("helper interrupted");
    if (waited.timedOut)
        throw new DeadlineExceeded("helper timed out");
    if (!fd3Read)
        throw new Error("helper IPC fd 3 missing");
    const resBuf = await fd3Read.done;
    if (fd3Read.exceeded()) {
        throw new Error("helper IPC response exceeded 16 MiB");
    }
    if (resBuf.length === 0) {
        throw new Error(`helper ${op} returned empty reply (exit ${waited.exitCode ?? "?"}): ${ctx.redact(errBuf.toString("utf8").slice(0, 300))}`);
    }
    const parsed = JSON.parse(resBuf.toString("utf8"));
    if (parsed.timedOut)
        throw new DeadlineExceeded("helper timed out");
    if (!parsed.ok) {
        throw new Error(`helper ${op} failed: ${ctx.redact(parsed.error ?? "unknown error")}`);
    }
    return parsed;
}
