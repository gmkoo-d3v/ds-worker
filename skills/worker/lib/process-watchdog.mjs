import { spawn } from "node:child_process";
import { appendFileSync, closeSync, fstatSync, openSync } from "node:fs";
import { constants } from "node:os";
import { IS_WIN32 } from "./io.mjs";
import { killProcessTreeWin32, snapshotOf, sweep } from "./process-sweep.mjs";
export class DeadlineExceeded extends Error {
}
const MAX_TIMEOUT_MS = 2_147_483_647;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export function armDeadlineTimer(deadlineMs, onExpire) {
    if (!Number.isFinite(deadlineMs))
        return () => { };
    let cancelled = false;
    let timer;
    const schedule = () => {
        if (cancelled)
            return;
        const left = deadlineMs - performance.now();
        if (left <= 0) {
            cancelled = true;
            onExpire();
            return;
        }
        const hop = Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.ceil(left)));
        timer = setTimeout(() => {
            timer = undefined;
            if (cancelled)
                return;
            if (performance.now() >= deadlineMs) {
                cancelled = true;
                onExpire();
            }
            else {
                schedule();
            }
        }, hop);
    };
    schedule();
    return () => {
        cancelled = true;
        if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
        }
    };
}
function close(fd) {
    try {
        closeSync(fd);
    }
    catch { }
}
function waitAtMost(done, ms) {
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.floor(ms))));
        void done.then(() => {
            clearTimeout(timer);
            resolve();
        });
    });
}
export async function runWithWatchdog(command, at, limits, cancel) {
    if (limits.deadlineMs !== undefined && performance.now() >= limits.deadlineMs) {
        return { code: 124, rawCode: null, givenUp: "max-runtime", sweepOk: true, survivors: [] };
    }
    const outFd = openSync(at.stdout, "wx", 0o600);
    try {
        const errFd = openSync(at.stderr, "wx", 0o600);
        let child;
        try {
            child = spawn(command[0] ?? "", command.slice(1), {
                cwd: at.cwd,
                detached: true,
                windowsHide: true,
                stdio: [at.input === undefined ? "ignore" : "pipe", outFd, errFd],
                env: at.exactEnv ? { ...(at.env ?? {}), PWD: at.cwd } : { ...process.env, ...at.env, PWD: at.cwd },
            });
        }
        finally {
            close(errFd);
        }
        return await watch(child, outFd, at, limits, cancel);
    }
    finally {
        close(outFd);
    }
}
async function watch(child, outFd, at, limits, cancel) {
    let notify = () => { };
    let notifyWake = () => { };
    const exit = { exited: false, code: null, signal: null, failed: false, exitTime: null, done: new Promise((resolve) => { notify = resolve; }) };
    child.on("exit", (code, signal) => {
        exit.exited = true;
        exit.code = code;
        exit.signal = signal;
        exit.exitTime = performance.now();
        notify();
        notifyWake();
    });
    child.on("error", (error) => {
        try {
            appendFileSync(at.stderr, `${error.message}\n`);
        }
        catch { }
        exit.failed = true;
        exit.exited = true;
        exit.exitTime = performance.now();
        notify();
        notifyWake();
    });
    let givenUp = "";
    let failure = null;
    let stdinError = null;
    const start = performance.now();
    const effectiveDeadlineMs = Math.min(limits.deadlineMs ?? Number.POSITIVE_INFINITY, limits.max > 0 ? start + limits.max * 1000 : Number.POSITIVE_INFINITY);
    const stopDeadlineTimer = armDeadlineTimer(effectiveDeadlineMs, () => {
        if (!exit.exited && givenUp === "")
            givenUp = "max-runtime";
        notifyWake();
    });
    try {
        if (at.input !== undefined && child.stdin) {
            child.stdin.on("error", (error) => {
                if (error.code !== "EPIPE") {
                    stdinError = error;
                    try {
                        appendFileSync(at.stderr, `${error.message}\n`);
                    }
                    catch { }
                }
            });
            child.stdin.end(at.input);
        }
        let active = start;
        let beat = start;
        let last = "";
        while (!exit.exited) {
            if (stdinError !== null)
                break;
            const size = String(fstatSync(outFd).size);
            const now = performance.now();
            if (size !== last) {
                last = size;
                active = now;
            }
            if (cancel.aborted)
                givenUp = "interrupted";
            else if (Number.isFinite(effectiveDeadlineMs) && now >= effectiveDeadlineMs)
                givenUp = "max-runtime";
            else if (limits.idle > 0 && (now - active) / 1000 >= limits.idle)
                givenUp = "idle";
            if (givenUp !== "")
                break;
            if (limits.progress > 0 && (now - beat) / 1000 >= limits.progress) {
                beat = now;
                process.stderr.write(`ds-worker: still running after ${Math.floor((now - start) / 1000)}s\n`);
            }
            const sleepMs = Number.isFinite(effectiveDeadlineMs)
                ? Math.min(200, Math.max(1, Math.floor(effectiveDeadlineMs - now)))
                : 200;
            const wake = new Promise((resolve) => { notifyWake = resolve; });
            await waitAtMost(wake, sleepMs);
        }
    }
    catch (error) {
        failure = { error };
    }
    finally {
        stopDeadlineTimer();
    }
    if (givenUp === "" && !cancel.aborted && Number.isFinite(effectiveDeadlineMs) && (exit.exitTime ?? performance.now()) >= effectiveDeadlineMs) {
        givenUp = "max-runtime";
    }
    const sweepResult = child.pid !== undefined
        ? await end(child.pid, exit, givenUp !== "" || failure !== null || stdinError !== null)
        : { ok: true, survivors: [] };
    if (failure !== null)
        throw failure.error;
    if (cancel.aborted)
        givenUp = "interrupted";
    else if (givenUp === "" && Number.isFinite(effectiveDeadlineMs) && performance.now() >= effectiveDeadlineMs) {
        givenUp = "max-runtime";
    }
    const rawCode = exit.exited ? exit.code : null;
    if (givenUp === "interrupted")
        return { code: 130, rawCode, givenUp, sweepOk: sweepResult.ok, survivors: sweepResult.survivors };
    if (givenUp !== "")
        return { code: 124, rawCode, givenUp, sweepOk: sweepResult.ok, survivors: sweepResult.survivors };
    if (stdinError !== null)
        return { code: 1, rawCode, givenUp, sweepOk: sweepResult.ok, survivors: sweepResult.survivors };
    if (exit.failed)
        return { code: 127, rawCode, givenUp, sweepOk: sweepResult.ok, survivors: sweepResult.survivors };
    if (exit.signal !== null)
        return { code: 128 + (constants.signals[exit.signal] ?? 0), rawCode, givenUp, sweepOk: sweepResult.ok, survivors: sweepResult.survivors };
    return { code: exit.code ?? 127, rawCode, givenUp, sweepOk: sweepResult.ok, survivors: sweepResult.survivors };
}
async function end(pid, exit, forced) {
    let snapshot = new Map();
    if (forced && !exit.exited) {
        snapshot = snapshotOf(pid);
        if (IS_WIN32) {
            killProcessTreeWin32(pid);
        }
        else {
            try {
                process.kill(-pid, "SIGTERM");
            }
            catch (error) {
                if (error.code === "EPERM") {
                    process.stderr.write(`ds-worker: could not send SIGTERM to process group ${pid}: EPERM\n`);
                }
            }
        }
        for (let i = 0; i < 30 && !exit.exited; i += 1)
            await sleep(100);
    }
    const result = await sweep(pid, snapshot, () => !exit.exited);
    if (!exit.exited)
        await waitAtMost(exit.done, 2000);
    if (!exit.exited) {
        process.stderr.write(`ds-worker: process ${pid} did not report its end: check that it has stopped\n`);
        return {
            ok: false,
            survivors: result.survivors.includes(pid) ? result.survivors : [...result.survivors, pid],
        };
    }
    return result;
}
