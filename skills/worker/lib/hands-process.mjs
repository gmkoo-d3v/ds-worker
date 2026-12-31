import { IS_WIN32 } from "./io.mjs";
import { killProcessTreeWin32, snapshotOf, sweep } from "./process-sweep.mjs";
import { armDeadlineTimer } from "./process-watchdog.mjs";
const STREAM_DRAIN_GRACE_MS = 500;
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
export function readStreamBounded(stream, maxBytes) {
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
                return;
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
export async function waitAndSweep(child, opts) {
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
