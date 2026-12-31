import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { buildSubcommandRedactor, formatJsonRedacted, maskFlag } from "./detach-command.mjs";
import { inspectDetachedRun } from "./detach-inspect.mjs";
import { isPidAlive } from "./detach-process.mjs";
import { MAX_TIMER_MS, computeElapsedSec, readStderrLines } from "./detach-progress.mjs";
import { DetachRefusalError, resolveDetachedRunDir } from "./detach-runs.mjs";
import { formatStatusText, statusPayload } from "./detach-status.mjs";
import { IS_WIN32 } from "../platform/io.mjs";
import { exitWithFailOnVerdict } from "../outcome/outcome.mjs";
export const STILL_RUNNING_EXIT = 7;
export const DEFAULT_WAIT_TIMEOUT_SEC = 120;
export const DEFAULT_WAIT_POLL_MS = 250;
export const MIN_WAIT_POLL_MS = 50;
export const MAX_WAIT_POLL_MS = 5000;
function parseWaitArgs(args, ctx) {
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
    return { runArg, timeoutSec, pollMs, json, failOnVerdictFlag };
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
class DetachedWaitLoop {
    waitAbort = new AbortController();
    onSignal = () => { this.waitAbort.abort(); };
    onExternalAbort = () => { this.waitAbort.abort(); };
    winVerified = null;
    dispose(ctx) {
        process.off("SIGINT", this.onSignal);
        process.off("SIGTERM", this.onSignal);
        if (ctx.signal !== undefined) {
            ctx.signal.removeEventListener("abort", this.onExternalAbort);
        }
    }
    async run(stateDir, args, ctx) {
        const { runArg, timeoutSec, pollMs, json, failOnVerdictFlag } = parseWaitArgs(args, ctx);
        const out = ctx.stdout ?? process.stdout;
        const err = ctx.stderr ?? process.stderr;
        const env = ctx.env ?? process.env;
        const { waitAbort } = this;
        process.on("SIGINT", this.onSignal);
        process.on("SIGTERM", this.onSignal);
        if (ctx.signal !== undefined) {
            if (ctx.signal.aborted)
                waitAbort.abort();
            else
                ctx.signal.addEventListener("abort", this.onExternalAbort, { once: true });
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
            const resultPath = join(runDir, "result.json");
            const metaPath = join(runDir, "detached.json");
            for (;;) {
                let cachedResult = null;
                if (IS_WIN32 && this.winVerified !== null) {
                    const hasResult = existsSync(resultPath);
                    const curMetaMtime = statSync(metaPath, { throwIfNoEntry: false })?.mtimeMs ?? -1;
                    const alive = isPidAlive(this.winVerified.pid);
                    const nowMs = Date.now();
                    const needsRefresh = nowMs - this.winVerified.verifiedAtMs >= 5_000
                        && (!Number.isFinite(deadlineMs) || deadlineMs - nowMs > 1500);
                    if (!hasResult && alive && curMetaMtime === this.winVerified.metaMtimeMs && !needsRefresh) {
                        cachedResult = { inspection: this.winVerified.inspection, redact: this.winVerified.redact };
                    }
                    else {
                        this.winVerified = null;
                    }
                }
                const { inspection, redact } = cachedResult ?? (() => {
                    const remainingForInspect = Number.isFinite(deadlineMs) ? Math.max(1, deadlineMs - Date.now()) : undefined;
                    const res = inspectDetachedRun(stateDir, runDir, run, ctx.snapshot, env, remainingForInspect);
                    if (IS_WIN32 && res.inspection.state === "running" && res.inspection.pid !== null) {
                        const curMetaMtime = statSync(metaPath, { throwIfNoEntry: false })?.mtimeMs ?? -1;
                        this.winVerified = {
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
            this.dispose(ctx);
        }
    }
}
export function runWait(stateDir, args, ctx) {
    return new DetachedWaitLoop().run(stateDir, args, ctx);
}
