import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, rmdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync, } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { configPath, sandboxPolicy } from "./config.mjs";
import { DEV_NULL, foldPath, IS_WIN32, openNoFollowSync, resolveGitBashPath } from "./io.mjs";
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
        leaderStarts?.set(pid, `exact:${exactStart}`);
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
const SHORT_CWD_PENDING_DIR = "win32-hcwd-pending";
const SHORT_CWD_OWNER_FILE = ".ds-owner";
const LEDGER_RETRY_CODES = new Set(["ENOENT", "EBUSY", "EPERM", "EACCES"]);
const SHORT_CWD_LEDGER_RE = /^ds-hcwd-[^\\/]+\.json$/;
const SHORT_CWD_FAST_MS = 150;
const SHORT_CWD_SLOW_MS = 500;
const SHORT_CWD_FAST_TICKS = 20;
const SHORT_CWD_TOTAL_MS = 15_000;
const RETRYABLE_FS_CODES = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY", "EMFILE", "ENFILE", "EAGAIN"]);
const pendingShortCwdCleanups = new Map();
let shortCwdRetryTimer = null;
let shortCwdExitHookRegistered = false;
function retryTransientFs(fn) {
    const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
    let lastErr;
    for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
            return fn();
        }
        catch (error) {
            lastErr = error;
            const code = error?.code ?? "";
            if (!RETRYABLE_FS_CODES.has(code) || attempt + 1 >= 5)
                throw error;
            Atomics.wait(sleepBuf, 0, 0, 25);
        }
    }
    throw lastErr;
}
function canonicalizeWinTempRoot(p) {
    try {
        const resolved = resolve(p);
        let canon = resolved;
        try {
            canon = realpathSync.native(resolved);
        }
        catch { }
        let trimmed = canon.replace(/[\\/]+$/, "");
        if (/^[A-Za-z]:$/.test(trimmed))
            trimmed += "\\";
        return IS_WIN32 ? trimmed.toLowerCase() : trimmed;
    }
    catch {
        return null;
    }
}
function classifyShortCwdPath(record) {
    if (!isAbsolute(record.shortTmp)
        || !basename(record.shortTmp).startsWith("ds-hcwd-")
        || record.shortLink !== join(record.shortTmp, "c")) {
        return "invalid";
    }
    const recRoot = canonicalizeWinTempRoot(dirname(record.shortTmp));
    const curRoot = canonicalizeWinTempRoot(tmpdir());
    if (recRoot === null || curRoot === null)
        return "skip";
    return recRoot === curRoot ? "match" : "skip";
}
function tryRemoveShortCwdOnce(record) {
    const pathKind = classifyShortCwdPath(record);
    if (pathKind === "invalid")
        return "retired";
    if (pathKind === "skip")
        return "skip";
    let pStat;
    try {
        pStat = lstatSync(record.shortTmp, { bigint: true, throwIfNoEntry: false });
    }
    catch (error) {
        const code = error?.code;
        return code === "ENOENT" ? "removed" : "retry";
    }
    if (pStat === undefined)
        return "removed";
    if (!pStat.isDirectory())
        return "retired";
    const ownerFile = join(record.shortTmp, SHORT_CWD_OWNER_FILE);
    if (record.parentDev !== undefined && record.parentIno !== undefined) {
        if (pStat.dev !== record.parentDev || pStat.ino !== record.parentIno)
            return "retired";
    }
    else {
        if (!record.ownerToken)
            return "retired";
        let ownerSt;
        try {
            ownerSt = lstatSync(ownerFile, { throwIfNoEntry: false });
        }
        catch (error) {
            const code = error?.code;
            return RETRYABLE_FS_CODES.has(code ?? "") ? "retry" : "retired";
        }
        if (ownerSt === undefined || !ownerSt.isFile())
            return "retired";
        let actualToken;
        try {
            actualToken = readFileSync(ownerFile, "utf8");
        }
        catch (error) {
            const code = error?.code;
            return RETRYABLE_FS_CODES.has(code ?? "") ? "retry" : "retired";
        }
        if (actualToken !== record.ownerToken)
            return "retired";
        let items;
        try {
            items = readdirSync(record.shortTmp);
        }
        catch (error) {
            const code = error?.code;
            if (code === "ENOENT")
                return "removed";
            return RETRYABLE_FS_CODES.has(code ?? "") ? "retry" : "retired";
        }
        for (const item of items) {
            if (item !== SHORT_CWD_OWNER_FILE && (!record.linkCreated || item !== "c"))
                return "retired";
        }
        record.parentDev = pStat.dev;
        record.parentIno = pStat.ino;
        if (record.stateDir && pendingShortCwdCleanups.has(record.shortTmp)) {
            persistShortCwdLedger(record);
        }
    }
    let ownerLeft;
    try {
        ownerLeft = lstatSync(ownerFile, { throwIfNoEntry: false });
    }
    catch (error) {
        const code = error?.code;
        if (code !== "ENOENT")
            return "retry";
        ownerLeft = undefined;
    }
    if (ownerLeft !== undefined) {
        if (!record.ownerToken || !ownerLeft.isFile())
            return "retired";
        try {
            unlinkSync(ownerFile);
        }
        catch (error) {
            const code = error?.code;
            if (code !== "ENOENT") {
                return RETRYABLE_FS_CODES.has(code ?? "") ? "retry" : "retired";
            }
        }
    }
    let lStat;
    try {
        lStat = lstatSync(record.shortLink, { bigint: true, throwIfNoEntry: false });
    }
    catch (error) {
        const code = error?.code;
        if (code !== "ENOENT")
            return "retry";
        lStat = undefined;
    }
    if (lStat !== undefined) {
        if (!record.linkCreated
            || !lStat.isSymbolicLink()
            || record.linkDev === undefined
            || record.linkIno === undefined
            || lStat.dev !== record.linkDev
            || lStat.ino !== record.linkIno) {
            return "retired";
        }
        if (record.linkTarget !== undefined) {
            let curTarget;
            try {
                curTarget = readlinkSync(record.shortLink);
            }
            catch (error) {
                const code = error?.code;
                if (code === "ENOENT")
                    return "retry";
                return RETRYABLE_FS_CODES.has(code ?? "") ? "retry" : "retired";
            }
            if (curTarget !== record.linkTarget)
                return "retired";
        }
        else {
            if (!record.expectedTargetReal)
                return "retired";
            let curTarget;
            let curReal;
            try {
                curTarget = readlinkSync(record.shortLink);
                curReal = foldPath(realpathSync.native(record.shortLink));
            }
            catch (error) {
                const code = error?.code;
                if (code === "ENOENT")
                    return "retired";
                return RETRYABLE_FS_CODES.has(code ?? "") ? "retry" : "retired";
            }
            if (curReal !== record.expectedTargetReal)
                return "retired";
            record.linkTarget = curTarget;
        }
        try {
            rmdirSync(record.shortLink);
        }
        catch (error) {
            const code = error?.code;
            if (code !== "ENOENT") {
                return RETRYABLE_FS_CODES.has(code ?? "") ? "retry" : "retired";
            }
        }
    }
    let linkAfter;
    try {
        linkAfter = lstatSync(record.shortLink, { throwIfNoEntry: false });
    }
    catch (error) {
        const code = error?.code;
        if (code !== "ENOENT")
            return "retry";
        linkAfter = undefined;
    }
    if (linkAfter !== undefined)
        return "retry";
    let pStat2;
    try {
        pStat2 = lstatSync(record.shortTmp, { bigint: true, throwIfNoEntry: false });
    }
    catch (error) {
        const code = error?.code;
        return code === "ENOENT" ? "removed" : "retry";
    }
    if (pStat2 === undefined)
        return "removed";
    if (!pStat2.isDirectory() || pStat2.dev !== record.parentDev || pStat2.ino !== record.parentIno)
        return "retired";
    try {
        rmdirSync(record.shortTmp);
        return "removed";
    }
    catch (error) {
        const code = error?.code;
        if (code === "ENOENT")
            return "removed";
        return RETRYABLE_FS_CODES.has(code ?? "") ? "retry" : "retired";
    }
}
function persistShortCwdLedger(record, exhaustedAt) {
    if (!record.stateDir || classifyShortCwdPath(record) === "invalid")
        return null;
    const dir = join(record.stateDir, SHORT_CWD_PENDING_DIR);
    const ledgerPath = join(dir, `${basename(record.shortTmp)}.json`);
    const payload = {
        shortTmp: record.shortTmp,
        shortLink: record.shortLink,
        linkCreated: record.linkCreated,
        ownerPid: record.ownerPid,
        createdAt: record.createdAt,
    };
    if (record.parentDev !== undefined)
        payload.parentDev = record.parentDev.toString();
    if (record.parentIno !== undefined)
        payload.parentIno = record.parentIno.toString();
    if (record.linkDev !== undefined)
        payload.linkDev = record.linkDev.toString();
    if (record.linkIno !== undefined)
        payload.linkIno = record.linkIno.toString();
    if (record.linkTarget !== undefined)
        payload.linkTarget = record.linkTarget;
    if (record.expectedTargetReal !== undefined)
        payload.expectedTargetReal = record.expectedTargetReal;
    if (record.ownerToken !== undefined)
        payload.ownerToken = record.ownerToken;
    if (exhaustedAt !== undefined)
        payload.exhaustedAt = exhaustedAt;
    const serialized = `${JSON.stringify(payload)}\n`;
    const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
    for (let attempt = 0; attempt < 5; attempt += 1) {
        let tmpPath = "";
        try {
            mkdirSync(dir, { recursive: true, mode: 0o700 });
            tmpPath = join(dir, `.tmp-${basename(record.shortTmp)}-${process.pid}-${randomBytes(4).toString("hex")}`);
            writeFileSync(tmpPath, serialized, { mode: 0o600 });
            renameSync(tmpPath, ledgerPath);
            tmpPath = "";
            return ledgerPath;
        }
        catch (error) {
            if (tmpPath !== "") {
                try {
                    unlinkSync(tmpPath);
                }
                catch { }
            }
            const code = error?.code ?? "";
            if (!LEDGER_RETRY_CODES.has(code) || attempt + 1 >= 5) {
                try {
                    process.stderr.write(`ds-worker: warning: failed to persist short-cwd ledger for ${basename(record.shortTmp)}\n`);
                }
                catch { }
                return null;
            }
            Atomics.wait(sleepBuf, 0, 0, 20);
        }
    }
    return null;
}
function removeShortCwdLedger(ledgerPath) {
    if (!ledgerPath)
        return;
    try {
        unlinkSync(ledgerPath);
    }
    catch { }
    try {
        rmdirSync(dirname(ledgerPath));
    }
    catch { }
}
function detachShortCwdLifecycleIfEmpty() {
    if (pendingShortCwdCleanups.size > 0)
        return;
    if (shortCwdRetryTimer !== null) {
        clearTimeout(shortCwdRetryTimer);
        shortCwdRetryTimer = null;
    }
    if (shortCwdExitHookRegistered) {
        process.off("exit", onProcessExitShortCwdCleanup);
        shortCwdExitHookRegistered = false;
    }
}
function onProcessExitShortCwdCleanup() {
    try {
        for (const [key, entry] of Array.from(pendingShortCwdCleanups.entries())) {
            try {
                const res = tryRemoveShortCwdOnce(entry.record);
                if (res === "removed" || res === "retired") {
                    pendingShortCwdCleanups.delete(key);
                    removeShortCwdLedger(entry.ledgerPath);
                }
            }
            catch { }
        }
    }
    finally {
        detachShortCwdLifecycleIfEmpty();
    }
}
function scheduleShortCwdRetryTimer() {
    if (pendingShortCwdCleanups.size === 0 || shortCwdRetryTimer !== null)
        return;
    let delay = SHORT_CWD_SLOW_MS;
    for (const entry of pendingShortCwdCleanups.values()) {
        if (entry.fastTicksLeft > 0) {
            delay = SHORT_CWD_FAST_MS;
            break;
        }
    }
    const t = setTimeout(runShortCwdRetryTick, delay);
    t.unref();
    shortCwdRetryTimer = t;
}
function runShortCwdRetryTick() {
    shortCwdRetryTimer = null;
    const now = Date.now();
    try {
        for (const [key, entry] of Array.from(pendingShortCwdCleanups.entries())) {
            try {
                const res = tryRemoveShortCwdOnce(entry.record);
                if (res === "removed" || res === "retired") {
                    pendingShortCwdCleanups.delete(key);
                    removeShortCwdLedger(entry.ledgerPath);
                    continue;
                }
                if (entry.fastTicksLeft > 0)
                    entry.fastTicksLeft -= 1;
                if (now >= entry.deadlineAt) {
                    persistShortCwdLedger(entry.record, now);
                    pendingShortCwdCleanups.delete(key);
                }
            }
            catch {
                if (entry.fastTicksLeft > 0)
                    entry.fastTicksLeft -= 1;
                if (now >= entry.deadlineAt) {
                    persistShortCwdLedger(entry.record, now);
                    pendingShortCwdCleanups.delete(key);
                }
            }
        }
    }
    finally {
        if (pendingShortCwdCleanups.size === 0) {
            detachShortCwdLifecycleIfEmpty();
        }
        else {
            scheduleShortCwdRetryTimer();
        }
    }
}
function cleanupShortCwdAlias(record) {
    if (record === null)
        return;
    try {
        const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
        for (let attempt = 0; attempt < 5; attempt += 1) {
            const res = tryRemoveShortCwdOnce(record);
            if (res === "removed" || res === "retired")
                return;
            if (res === "skip")
                break;
            if (attempt + 1 < 5)
                Atomics.wait(sleepBuf, 0, 0, 25);
        }
        const ledgerPath = persistShortCwdLedger(record);
        pendingShortCwdCleanups.set(record.shortTmp, {
            record,
            fastTicksLeft: SHORT_CWD_FAST_TICKS,
            deadlineAt: Date.now() + SHORT_CWD_TOTAL_MS,
            ledgerPath,
        });
        if (!shortCwdExitHookRegistered) {
            process.on("exit", onProcessExitShortCwdCleanup);
            shortCwdExitHookRegistered = true;
        }
        scheduleShortCwdRetryTimer();
    }
    catch { }
}
export function sweepPendingShortCwdAliases(stateDir) {
    if (!IS_WIN32 || !stateDir)
        return 0;
    const pendingDir = join(stateDir, SHORT_CWD_PENDING_DIR);
    let files;
    try {
        files = readdirSync(pendingDir);
    }
    catch {
        return 0;
    }
    let removed = 0;
    for (const file of files) {
        if (!SHORT_CWD_LEDGER_RE.test(file))
            continue;
        const ledgerPath = join(pendingDir, file);
        let raw;
        try {
            raw = readFileSync(ledgerPath, "utf8");
        }
        catch {
            continue;
        }
        let record;
        try {
            const parsed = JSON.parse(raw);
            if (typeof parsed.shortTmp !== "string"
                || typeof parsed.shortLink !== "string"
                || typeof parsed.ownerPid !== "number"
                || typeof parsed.createdAt !== "number") {
                throw new Error("invalid ledger");
            }
            const hasParent = typeof parsed.parentDev === "string" && typeof parsed.parentIno === "string";
            const linkCreated = typeof parsed.linkCreated === "boolean" ? parsed.linkCreated : true;
            record = {
                shortTmp: parsed.shortTmp,
                shortLink: parsed.shortLink,
                linkCreated,
                ...(hasParent ? { parentDev: BigInt(parsed.parentDev), parentIno: BigInt(parsed.parentIno) } : {}),
                ...(typeof parsed.linkDev === "string" ? { linkDev: BigInt(parsed.linkDev) } : {}),
                ...(typeof parsed.linkIno === "string" ? { linkIno: BigInt(parsed.linkIno) } : {}),
                ...(typeof parsed.linkTarget === "string" ? { linkTarget: parsed.linkTarget } : {}),
                ...(typeof parsed.expectedTargetReal === "string" ? { expectedTargetReal: parsed.expectedTargetReal } : {}),
                ...(typeof parsed.ownerToken === "string" ? { ownerToken: parsed.ownerToken } : {}),
                stateDir,
                ownerPid: parsed.ownerPid,
                createdAt: parsed.createdAt,
            };
            if (classifyShortCwdPath(record) === "invalid" || `${basename(record.shortTmp)}.json` !== file) {
                throw new Error("unsafe ledger");
            }
        }
        catch {
            try {
                unlinkSync(ledgerPath);
            }
            catch { }
            continue;
        }
        if (pendingShortCwdCleanups.has(record.shortTmp))
            continue;
        let res;
        try {
            res = tryRemoveShortCwdOnce(record);
        }
        catch {
            res = "retry";
        }
        if (res === "removed") {
            removed += 1;
            try {
                unlinkSync(ledgerPath);
            }
            catch { }
        }
        else if (res === "retired") {
            try {
                unlinkSync(ledgerPath);
            }
            catch { }
        }
    }
    try {
        rmdirSync(pendingDir);
    }
    catch { }
    return removed;
}
export async function runFileToolInHands(ctx, toolName, args) {
    if (ctx.cancel.aborted) {
        return { ok: false, output: "error: interrupted", sweepOk: true, survivors: [], interrupted: true };
    }
    if (ctx.deadlineMs !== undefined && performance.now() >= ctx.deadlineMs) {
        return { ok: false, output: "error: max-runtime exceeded", sweepOk: true, survivors: [], timedOut: true };
    }
    if (IS_WIN32 && ctx.stateDir) {
        try {
            sweepPendingShortCwdAliases(ctx.stateDir);
        }
        catch { }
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
    let spawnCwd = ctx.cwd;
    let shortAlias = null;
    if (IS_WIN32 && ctx.cwd.length >= 240) {
        if (!/^\\\\/.test(ctx.cwd)) {
            let expectedTargetReal;
            try {
                expectedTargetReal = foldPath(realpathSync.native(ctx.cwd));
            }
            catch { }
            try {
                const shortTmp = mkdtempSync(join(tmpdir(), "ds-hcwd-"));
                const shortLink = join(shortTmp, "c");
                shortAlias = {
                    shortTmp,
                    shortLink,
                    linkCreated: false,
                    expectedTargetReal,
                    stateDir: ctx.stateDir,
                    ownerPid: process.pid,
                    createdAt: Date.now(),
                };
                try {
                    const parentSt = retryTransientFs(() => lstatSync(shortTmp, { bigint: true }));
                    shortAlias.parentDev = parentSt.dev;
                    shortAlias.parentIno = parentSt.ino;
                }
                catch (parentErr) {
                    try {
                        const token = randomBytes(16).toString("hex");
                        writeFileSync(join(shortTmp, SHORT_CWD_OWNER_FILE), token, { mode: 0o600 });
                        shortAlias.ownerToken = token;
                    }
                    catch { }
                    throw parentErr;
                }
                symlinkSync(ctx.cwd, shortLink, "junction");
                shortAlias.linkCreated = true;
                const linkLstat = retryTransientFs(() => lstatSync(shortLink, { bigint: true }));
                shortAlias.linkDev = linkLstat.dev;
                shortAlias.linkIno = linkLstat.ino;
                shortAlias.linkTarget = retryTransientFs(() => readlinkSync(shortLink));
                const expectedSt = lstatSync(ctx.cwd, { bigint: true });
                const linkSt = statSync(shortLink, { bigint: true });
                if (!linkSt.isDirectory()
                    || linkSt.dev !== expectedSt.dev
                    || linkSt.ino !== expectedSt.ino
                    || foldPath(realpathSync.native(shortLink)) !== foldPath(realpathSync.native(ctx.cwd))) {
                    throw new Error("junction identity mismatch");
                }
                spawnCwd = shortLink;
            }
            catch {
                cleanupShortCwdAlias(shortAlias);
                shortAlias = null;
                spawnCwd = tmpdir();
            }
        }
        else {
            spawnCwd = tmpdir();
        }
    }
    try {
        const spawnEpochMs = Date.now();
        let child;
        try {
            child = spawn(cmd[0] ?? "", cmd.slice(1), {
                cwd: spawnCwd,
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
        let spawnErr = null;
        child.once("error", (err) => {
            spawnErr = err;
        });
        if (child.pid !== undefined) {
            ctx.leaders?.add(child.pid);
            if (IS_WIN32)
                ctx.leaderStarts?.set(child.pid, `floor:${spawnEpochMs}`);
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
        if (IS_WIN32 && child.pid !== undefined) {
            if (waited.sweepOk) {
                ctx.leaders?.delete(child.pid);
                ctx.leaderStarts?.delete(child.pid);
            }
            else {
                const prev = ctx.leaderStarts?.get(child.pid);
                if (prev !== undefined && prev.split(":").length === 2) {
                    ctx.leaderStarts?.set(child.pid, `${prev}:${Date.now()}`);
                }
            }
        }
        const errBuf = stderrRead ? await stderrRead.done : Buffer.alloc(0);
        const statusBuf = fd4Read ? await fd4Read.done : Buffer.alloc(0);
        if (spawnErr !== null) {
            const errObj = spawnErr;
            return {
                ok: false,
                output: truncateUtf8(ctx.redact(`error: hands spawn failed (${errObj.code ?? errObj.message})`), MAX_TOOL_OUTPUT_BYTES),
                sweepOk: waited.sweepOk,
                survivors: waited.survivors,
            };
        }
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
    finally {
        cleanupShortCwdAlias(shortAlias);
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
const WIN32_JOB_RUNNER_CS = [
    "using System;",
    "using System.IO;",
    "using System.Runtime.InteropServices;",
    "using System.Text;",
    "public static class DsWinJobRunner {",
    "  private const uint CREATE_SUSPENDED = 0x00000004;",
    "  private const uint CREATE_NO_WINDOW = 0x08000000;",
    "  private const uint STARTF_USESTDHANDLES = 0x00000100;",
    "  private const int STD_OUTPUT_HANDLE = -11;",
    "  private const int STD_ERROR_HANDLE = -12;",
    "  private const uint INFINITE = 0xFFFFFFFF;",
    "  private const uint WAIT_OBJECT_0 = 0x00000000;",
    "  private const int JobObjectBasicProcessIdList = 3;",
    "  private const int JobObjectExtendedLimitInformation = 9;",
    "  private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;",
    "  private const uint GENERIC_READ = 0x80000000;",
    "  private const uint FILE_SHARE_READ = 1;",
    "  private const uint FILE_SHARE_WRITE = 2;",
    "  private const uint OPEN_EXISTING = 3;",
    "  private const uint GENERIC_WRITE = 0x40000000;",
    "  private const uint CREATE_ALWAYS = 2;",
    "  private const uint FILE_ATTRIBUTE_NORMAL = 0x80;",
    "  [StructLayout(LayoutKind.Sequential)] private struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public bool bInheritHandle; }",
    "  [StructLayout(LayoutKind.Sequential)] private struct JOBOBJECT_BASIC_LIMIT_INFORMATION { public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass; }",
    "  [StructLayout(LayoutKind.Sequential)] private struct IO_COUNTERS { public ulong ReadOperationCount; public ulong WriteOperationCount; public ulong OtherOperationCount; public ulong ReadTransferCount; public ulong WriteTransferCount; public ulong OtherTransferCount; }",
    "  [StructLayout(LayoutKind.Sequential)] private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION { public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation; public IO_COUNTERS IoInfo; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed; }",
    "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] private struct STARTUPINFO { public int cb; public string lpReserved; public string lpDesktop; public string lpTitle; public int dwX; public int dwY; public int dwXSize; public int dwYSize; public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute; public uint dwFlags; public short wShowWindow; public short cbReserved2; public IntPtr lpReserved2; public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError; }",
    "  [StructLayout(LayoutKind.Sequential)] private struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public uint dwProcessId; public uint dwThreadId; }",
    "  [DllImport(\"kernel32.dll\", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)] private static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)] private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)] private static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)] private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)] private static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength, out uint lpReturnLength);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)] private static extern IntPtr GetStdHandle(int nStdHandle);",
    "  [DllImport(\"kernel32.dll\", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, ref SECURITY_ATTRIBUTES lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);",
    "  [DllImport(\"kernel32.dll\", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)] private static extern bool WriteFile(IntPtr hFile, byte[] lpBuffer, uint nNumberOfBytesToWrite, out uint lpNumberOfBytesWritten, IntPtr lpOverlapped);",
    "  [DllImport(\"kernel32.dll\", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool CreateProcessW(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)] private static extern uint ResumeThread(IntPtr hThread);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)] private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)] private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)] private static extern bool CloseHandle(IntPtr hObject);",
    "  private static string QuoteArg(string a) {",
    "    StringBuilder sb = new StringBuilder();",
    "    sb.Append('\"');",
    "    int bs = 0;",
    "    for (int i = 0; i < a.Length; i++) {",
    "      char c = a[i];",
    "      if (c == '\\\\') { bs++; }",
    "      else if (c == '\"') { sb.Append('\\\\', bs * 2 + 1); sb.Append('\"'); bs = 0; }",
    "      else { if (bs > 0) { sb.Append('\\\\', bs); bs = 0; } sb.Append(c); }",
    "    }",
    "    if (bs > 0) sb.Append('\\\\', bs * 2);",
    "    sb.Append('\"');",
    "    return sb.ToString();",
    "  }",
    "  private static uint[] QueryJobPids(IntPtr hJob, out bool ok) {",
    "    ok = false; int bufSize = 4096;",
    "    for (int attempt = 0; attempt < 4; attempt++) {",
    "      IntPtr buf = Marshal.AllocHGlobal(bufSize);",
    "      try {",
    "        uint retLen;",
    "        if (QueryInformationJobObject(hJob, JobObjectBasicProcessIdList, buf, (uint)bufSize, out retLen)) {",
    "          ok = true; int inList = Marshal.ReadInt32(buf, 4); uint[] pids = new uint[inList];",
    "          for (int i = 0; i < inList; i++) { pids[i] = (uint)Marshal.ReadIntPtr(buf, 8 + i * IntPtr.Size).ToInt64(); }",
    "          return pids;",
    "        }",
    "        if (Marshal.GetLastWin32Error() == 234) { int total = Marshal.ReadInt32(buf, 0); if (total > 0) { bufSize = 8 + (total + 16) * IntPtr.Size; continue; } }",
    "        return new uint[0];",
    "      } finally { Marshal.FreeHGlobal(buf); }",
    "    }",
    "    return new uint[0];",
    "  }",
    "  private static string ToLongPath(string p) {",
    "    if (p.Length < 240 || p.StartsWith(\"\\\\\\\\?\\\\\")) return p;",
    "    if (p.StartsWith(\"\\\\\\\\\")) return \"\\\\\\\\?\\\\UNC\\\\\" + p.Substring(2);",
    "    if (p.Length >= 3 && p[1] == ':' && p[2] == '\\\\') return \"\\\\\\\\?\\\\\" + p;",
    "    return p;",
    "  }",
    "  private static void WriteStatus(string path, int exitCode, bool sweepOk, uint[] survivors, int spawnError) {",
    "    StringBuilder sb = new StringBuilder();",
    "    sb.Append(\"{\\\"exitCode\\\":\").Append(exitCode).Append(\",\\\"sweepOk\\\":\").Append(sweepOk ? \"true\" : \"false\").Append(\",\\\"survivors\\\":[\");",
    "    for (int i = 0; i < survivors.Length; i++) { if (i > 0) sb.Append(','); sb.Append(survivors[i]); }",
    "    sb.Append(\"],\\\"spawnError\\\":\").Append(spawnError).Append('}');",
    "    byte[] data = new UTF8Encoding(false).GetBytes(sb.ToString());",
    "    IntPtr h = CreateFileW(ToLongPath(path), GENERIC_WRITE, FILE_SHARE_READ, IntPtr.Zero, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);",
    "    if (h != IntPtr.Zero && h != new IntPtr(-1)) {",
    "      try { uint written; WriteFile(h, data, (uint)data.Length, out written, IntPtr.Zero); } finally { CloseHandle(h); }",
    "    }",
    "  }",
    "  public static int Main(string[] args) {",
    "    if (args.Length < 2) return 127;",
    "    string statusPath = args[0];",
    "    string exe = args[1];",
    "    StringBuilder cmd = new StringBuilder(QuoteArg(exe));",
    "    for (int i = 2; i < args.Length; i++) { cmd.Append(' ').Append(QuoteArg(args[i])); }",
    "    bool sweepOk = false; uint[] survivors = new uint[0]; int spawnError = 0; int rc = 127;",
    "    IntPtr hJob = CreateJobObjectW(IntPtr.Zero, null);",
    "    if (hJob == IntPtr.Zero) { spawnError = Marshal.GetLastWin32Error(); WriteStatus(statusPath, 127, true, survivors, spawnError); return 127; }",
    "    IntPtr hNul = IntPtr.Zero;",
    "    try {",
    "      JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();",
    "      info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;",
    "      int infoSize = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));",
    "      IntPtr infoPtr = Marshal.AllocHGlobal(infoSize);",
    "      try { Marshal.StructureToPtr(info, infoPtr, false); if (!SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, infoPtr, (uint)infoSize)) { spawnError = Marshal.GetLastWin32Error(); WriteStatus(statusPath, 127, true, survivors, spawnError); return 127; } } finally { Marshal.FreeHGlobal(infoPtr); }",
    "      SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES(); sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)); sa.bInheritHandle = true;",
    "      hNul = CreateFileW(\"NUL\", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, ref sa, OPEN_EXISTING, 0, IntPtr.Zero);",
    "      STARTUPINFO si = new STARTUPINFO(); si.cb = Marshal.SizeOf(typeof(STARTUPINFO)); si.dwFlags = STARTF_USESTDHANDLES; si.hStdInput = hNul; si.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE); si.hStdError = GetStdHandle(STD_ERROR_HANDLE);",
    "      PROCESS_INFORMATION pi;",
    "      if (!CreateProcessW(exe, cmd, IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED | CREATE_NO_WINDOW, IntPtr.Zero, Environment.CurrentDirectory, ref si, out pi)) { spawnError = Marshal.GetLastWin32Error(); WriteStatus(statusPath, 127, true, survivors, spawnError); return 127; }",
    "      try {",
    "        if (!AssignProcessToJobObject(hJob, pi.hProcess)) { spawnError = Marshal.GetLastWin32Error(); TerminateProcess(pi.hProcess, 1); TerminateJobObject(hJob, 1); WriteStatus(statusPath, 127, true, survivors, spawnError); return 127; }",
    "        ResumeThread(pi.hThread);",
    "        uint wr = WaitForSingleObject(pi.hProcess, INFINITE);",
    "        uint exitCode = 1; if (wr == WAIT_OBJECT_0) GetExitCodeProcess(pi.hProcess, out exitCode);",
    "        rc = (int)exitCode;",
    "        TerminateJobObject(hJob, 1);",
    "        for (int i = 0; i < 20; i++) { bool qOk; survivors = QueryJobPids(hJob, out qOk); if (qOk && survivors.Length == 0) { sweepOk = true; break; } System.Threading.Thread.Sleep(25); }",
    "        WriteStatus(statusPath, rc, sweepOk, survivors, 0);",
    "        return rc;",
    "      } finally { CloseHandle(pi.hThread); CloseHandle(pi.hProcess); }",
    "    } finally { if (hNul != IntPtr.Zero && hNul != new IntPtr(-1)) CloseHandle(hNul); CloseHandle(hJob); }",
    "  }",
    "}",
].join("\n");
let sessionWin32JobRunner = null;
let sessionWin32JobRunnerExitRegistered = false;
function verifyWin32JobRunnerCache(entry) {
    try {
        const st = lstatSync(entry.exePath);
        if (st.isSymbolicLink() || !st.isFile() || st.size === 0)
            return false;
        const digest = createHash("sha256").update(readFileSync(entry.exePath)).digest("hex");
        return digest === entry.sha256;
    }
    catch {
        return false;
    }
}
function ensureWin32JobRunnerExe() {
    if (sessionWin32JobRunner !== null) {
        if (verifyWin32JobRunnerCache(sessionWin32JobRunner)) {
            return { dir: sessionWin32JobRunner.dir, exePath: sessionWin32JobRunner.exePath };
        }
        const staleDir = sessionWin32JobRunner.dir;
        sessionWin32JobRunner = null;
        try {
            rmSync(staleDir, { recursive: true, force: true });
        }
        catch { }
    }
    const winDir = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
    const cscCandidates = [
        join(winDir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
        join(winDir, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
    ];
    const cscExe = cscCandidates.find((p) => existsSync(p));
    if (!cscExe) {
        throw new Error("csc.exe not found for Win32 Job Object runner");
    }
    const dir = mkdtempSync(join(tmpdir(), "ds-win-job-"));
    const csPath = join(dir, `runner-${randomBytes(8).toString("hex")}.cs`);
    const exePath = join(dir, `runner-${randomBytes(12).toString("hex")}.exe`);
    let compiled = false;
    try {
        writeFileSync(csPath, WIN32_JOB_RUNNER_CS, "utf8");
        const res = spawnSync(cscExe, ["/nologo", "/optimize+", `/out:${exePath}`, csPath], {
            encoding: "utf8",
            windowsHide: true,
            timeout: 20_000,
        });
        if (res.status !== 0 || !existsSync(exePath)) {
            throw new Error(`csc.exe failed (${res.status}): ${(res.stderr || res.stdout || "").trim()}`);
        }
        const st = lstatSync(exePath);
        if (st.isSymbolicLink() || !st.isFile() || st.size === 0) {
            throw new Error("compiled Win32 Job Object runner failed integrity check");
        }
        const sha256 = createHash("sha256").update(readFileSync(exePath)).digest("hex");
        sessionWin32JobRunner = { dir, exePath, sha256 };
        if (!sessionWin32JobRunnerExitRegistered) {
            sessionWin32JobRunnerExitRegistered = true;
            process.once("exit", () => {
                const cur = sessionWin32JobRunner;
                sessionWin32JobRunner = null;
                if (cur !== null) {
                    try {
                        rmSync(cur.dir, { recursive: true, force: true });
                    }
                    catch { }
                }
            });
        }
        compiled = true;
        return { dir, exePath };
    }
    finally {
        try {
            unlinkSync(csPath);
        }
        catch { }
        if (!compiled) {
            try {
                rmSync(dir, { recursive: true, force: true });
            }
            catch { }
        }
    }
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
    let winJobStatusPath = null;
    let readScriptFd = -1;
    let child;
    const useOsSandbox = ctx.sandbox === "on" && isOsSandboxSupportedPlatform(process.platform);
    const isBwrap = useOsSandbox && sandboxBackendForPlatform(process.platform) === "bwrap";
    let spawnEpochMs = Date.now();
    if (IS_WIN32) {
        if (ctx.cwd.length >= 258) {
            return {
                ok: false,
                exitCode: 125,
                output: formatBashToolOutput("error: working directory path exceeds Windows CreateProcessW limit (258 chars)", 125, false, false),
                sweepOk: true,
                survivors: [],
                timedOut: false,
                interrupted: false,
            };
        }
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
            const runner = ensureWin32JobRunnerExe();
            winJobStatusPath = join(runner.dir, `${id}.job.json`);
            const jobExe = runner.exePath;
            spawnEpochMs = Date.now();
            const env = buildNonSandboxEnv(ctx);
            const bashDir = dirname(bashExe);
            const winPath = env.PATH ? `${bashDir};${env.PATH}` : bashDir;
            child = spawn(jobExe, [winJobStatusPath, bashExe, "--noprofile", "--norc", scriptPath], {
                cwd: ctx.cwd,
                detached: false,
                windowsHide: true,
                stdio: ["ignore", "pipe", "pipe"],
                env: { ...env, PATH: winPath, MSYS_NO_PATHCONV: "1", PWD: ctx.cwd },
            });
        }
        catch (error) {
            try {
                unlinkSync(scriptPath);
            }
            catch { }
            if (winJobStatusPath !== null)
                try {
                    unlinkSync(winJobStatusPath);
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
            ctx.leaderStarts?.set(child.pid, `floor:${spawnEpochMs}`);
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
    let winJobStatus = null;
    try {
        waited = await waitAndSweep(child, {
            deadlineMs: effectiveDeadline,
            cancel: ctx.cancel,
            forceFullSweep: true,
            streams,
            leaderStarts: ctx.leaderStarts,
        });
        if (IS_WIN32 && winJobStatusPath !== null && existsSync(winJobStatusPath)) {
            try {
                winJobStatus = JSON.parse(readFileSync(winJobStatusPath, "utf8"));
            }
            catch { }
        }
    }
    finally {
        try {
            unlinkSync(scriptPath);
        }
        catch { }
        if (winJobStatusPath !== null)
            try {
                unlinkSync(winJobStatusPath);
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
    const rawCode = waited.interrupted ? 130 : waited.timedOut ? 124 : (waited.exitCode ?? 127);
    const code = IS_WIN32 && (rawCode < 0 || rawCode > 255) ? 125 : rawCode;
    const combinedWithRawCode = IS_WIN32 && rawCode !== code
        ? `${combined}${combined === "" || combined.endsWith("\n") ? "" : "\n"}[win32_raw_exit_code: ${rawCode}]`
        : combined;
    const refused = useOsSandbox && launchRefusal(waited.exitCode, rawErr, process.platform, isBwrap ? { bwrapChildStarted: bwrapStatusHasChildPid(statusBuf.toString("utf8")) } : undefined) !== null;
    const output = formatBashToolOutput(combinedWithRawCode, code, waited.timedOut, waited.interrupted);
    if (IS_WIN32 && winJobStatus !== null && typeof winJobStatus.spawnError === "number" && winJobStatus.spawnError !== 0 && combined === "") {
        if (IS_WIN32 && child.pid !== undefined) {
            ctx.leaders?.delete(child.pid);
            ctx.leaderStarts?.delete(child.pid);
        }
        return {
            ok: false,
            exitCode: 127,
            output: formatBashToolOutput(ctx.redact(`error: failed to spawn Git Bash (win32 error ${winJobStatus.spawnError})`), 127, false, false),
            sweepOk: true,
            survivors: [],
            timedOut: false,
            interrupted: false,
        };
    }
    let finalSweepOk = waited.sweepOk;
    let finalSurvivors = waited.survivors;
    if (IS_WIN32 && !waited.timedOut && !waited.interrupted) {
        if (winJobStatus !== null) {
            finalSweepOk = waited.sweepOk && winJobStatus.sweepOk === true;
            const extra = Array.isArray(winJobStatus.survivors)
                ? winJobStatus.survivors.filter((n) => typeof n === "number")
                : [];
            if (extra.length > 0) {
                finalSurvivors = [...new Set([...waited.survivors, ...extra])];
            }
        }
        else {
            finalSweepOk = false;
        }
    }
    if (!finalSweepOk && finalSurvivors.length === 0) {
        finalSurvivors = [child.pid !== undefined && child.pid > 0 ? child.pid : process.pid];
    }
    if (IS_WIN32 && child.pid !== undefined) {
        if (finalSweepOk && (waited.timedOut || waited.interrupted || winJobStatus?.sweepOk === true)) {
            ctx.leaders?.delete(child.pid);
            ctx.leaderStarts?.delete(child.pid);
        }
        else {
            const prev = ctx.leaderStarts?.get(child.pid);
            if (prev !== undefined && prev.split(":").length === 2) {
                ctx.leaderStarts?.set(child.pid, `${prev}:${Date.now()}`);
            }
        }
    }
    return {
        ok: !waited.interrupted && !waited.timedOut && code === 0,
        exitCode: code,
        output,
        sweepOk: finalSweepOk,
        survivors: finalSurvivors,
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
