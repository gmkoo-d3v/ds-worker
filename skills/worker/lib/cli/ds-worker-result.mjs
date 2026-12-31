import { FsRetry, WIN_RENAME_CHMOD_POLICY, fsyncDir } from "../platform/fs-retry.mjs";
import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fchmodSync, fsyncSync, realpathSync, renameSync, rmSync, writeFileSync, } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { LockHeldError, lock, promoteStagedResultFile, readJsonResultFile, readLifecycleDetailed, readValidStagedResult, writeLifecycle, } from "../apply/apply.mjs";
import { redactJsonValue } from "../config/config.mjs";
import { RESULT_MAX_BYTES, STAGED_RESULT_FILENAME, serializeBoundedResultJson, updateDetachedCompleted } from "../detach/detach.mjs";
import { IS_WIN32, openNoFollowSync } from "../platform/io.mjs";
import { executionOf } from "../outcome/outcome.mjs";
export function safeJson(redact, value, opts) {
    return JSON.stringify(redactJsonValue(value, redact, opts), null, 2);
}
const retry = new FsRetry();
export function stageResultAtomically(redact, runDir, record) {
    const tmp = join(runDir, `.result-${randomBytes(8).toString("hex")}`);
    const staged = join(runDir, STAGED_RESULT_FILENAME);
    const safe = serializeBoundedResultJson(record, redact, RESULT_MAX_BYTES);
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
        retry.rename(tmp, staged, WIN_RENAME_CHMOD_POLICY);
        fsyncDir(runDir);
        return { staged, serialized: safe };
    }
    catch (error) {
        rmSync(tmp, { force: true });
        throw error;
    }
}
export function syncDegradedResult(result, serialized) {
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
export function publishStagedResult(runDir, staged) {
    const final = join(runDir, "result.json");
    try {
        renameSync(staged, final);
        fsyncDir(runDir);
    }
    catch (error) {
        if (error.code === "ENOENT" && existsSync(final)) {
            return;
        }
        throw error;
    }
}
export async function acquireRunLock(stateDir, key, kind, deadlineMs, cancelSignal) {
    const maxAttempts = 8;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
            return lock(stateDir, key, key, [], kind);
        }
        catch (error) {
            if (error instanceof LockHeldError
                && error.message.includes("another gc is running")
                && attempt + 1 < maxAttempts
                && !cancelSignal.aborted
                && (!Number.isFinite(deadlineMs) || performance.now() < deadlineMs)) {
                await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
                continue;
            }
            throw error;
        }
    }
    return lock(stateDir, key, key, [], kind);
}
export function writeV3Log(path, content) {
    try {
        writeFileSync(path, content, { mode: 0o600 });
    }
    catch { }
}
export function recordDetachedFailure(ctx, redact, code, outcome, safeMsg, sweepOk, survivors) {
    if (ctx === null)
        return;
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
            stagedResult = stageResultAtomically(redact, ctx.runDir, {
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
}
export class DetachedRunFinalizer {
    context;
    finalized = false;
    constructor(context) {
        this.context = context;
    }
    finish(result, record = result) {
        const { runDir, detachedRunDir, options, redact, strictLifecycle, releaseLock } = this.context;
        const { staged, serialized } = stageResultAtomically(redact, runDir, record);
        const effective = syncDegradedResult(result, serialized);
        try {
            writeLifecycle(runDir, "finalized");
        }
        catch (error) {
            if (strictLifecycle) {
                rmSync(staged, { force: true });
                throw error;
            }
        }
        this.finalized = true;
        if (detachedRunDir !== null) {
            try {
                updateDetachedCompleted(detachedRunDir, {
                    exit: effective.exit,
                    outcome: effective.outcome,
                    verdict: effective.verdict,
                    role: options.role,
                    dir: options.dir,
                    failOnVerdict: options.failOnVerdict,
                    jsonMode: options.json,
                });
            }
            catch (error) {
                if (strictLifecycle)
                    throw error;
            }
        }
        try {
            releaseLock();
        }
        catch { }
        publishStagedResult(runDir, staged);
        return effective;
    }
}
