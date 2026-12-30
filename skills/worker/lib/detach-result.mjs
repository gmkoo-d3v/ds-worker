import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, } from "node:fs";
import { basename, dirname, join } from "node:path";
import { inspectLock, LockHeldError, lock, parseTimestampedRunRole, promoteStagedResultFile, readJsonResultFile, readLifecycleDetailed, writeLifecycle, } from "./apply.mjs";
import { redactJsonValue } from "./config.mjs";
import { DETACHED_ROLES, isSafeRunId } from "./detach-process.mjs";
import { IS_WIN32, isAbsCleanPath, openNoFollowSync } from "./io.mjs";
import { validateNonWorkerResultV2, validateWorkerResultV2 } from "./outcome.mjs";
const NON_WORKER_RESULT_ROLES = new Set(["explorer", "reviewer", "critic", "direct"]);
export const RESULT_MAX_BYTES = 16 * 1024 * 1024;
export const SAFE_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DETACHED_META_MAX_BYTES = 64 * 1024;
const RESULT_TRUNCATION_NOTICE = "\n...[truncated: result.json exceeded 16 MiB limit]";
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
export function fsyncDir(dir) {
    if (IS_WIN32)
        return;
    let fd = null;
    try {
        fd = openSync(dir, constants.O_RDONLY);
        fsyncSync(fd);
    }
    catch {
    }
    finally {
        if (fd !== null)
            try {
                closeSync(fd);
            }
            catch { }
    }
}
export function isValidResultV2Schema(obj) {
    if (obj.schema_version !== 2 || typeof obj.role !== "string")
        return false;
    if (obj.role === "worker")
        return validateWorkerResultV2(obj).ok;
    if (NON_WORKER_RESULT_ROLES.has(obj.role))
        return validateNonWorkerResultV2(obj).ok;
    return false;
}
export function isValidDetachedResultV2(data, expectedRun, expectedRole) {
    return isValidResultV2Schema(data)
        && data.run === expectedRun
        && (!(expectedRole !== undefined && expectedRole !== null && expectedRole !== "")
            || (DETACHED_ROLES.has(expectedRole) && data.role === expectedRole));
}
function safeCleanAbsPath(v, maxLen = 4096) {
    const fallback = IS_WIN32 ? "C:\\" : "/";
    return isAbsCleanPath(v, maxLen) ? v : fallback;
}
function buildCompactFailedFallback(redacted, maxBytes) {
    const isWorker = redacted.role === "worker";
    const role = typeof redacted.role === "string" && (isWorker || NON_WORKER_RESULT_ROLES.has(redacted.role))
        ? redacted.role
        : "worker";
    const rawSurvivors = Array.isArray(redacted.survivors)
        ? redacted.survivors.filter((s) => typeof s === "number" && Number.isInteger(s) && s > 0).slice(0, 64)
        : [];
    const sweepOk = redacted.sweep_ok === false && rawSurvivors.length > 0 ? false : true;
    const survivors = sweepOk ? [] : rawSurvivors;
    const run = typeof redacted.run === "string" && redacted.run.length <= 256 ? redacted.run : null;
    const target = safeCleanAbsPath(redacted.target);
    const shortStr = (v, fallback, cap = 512) => typeof v === "string" && v.length <= cap ? v : fallback;
    const base = {
        schema_version: 2,
        role,
        outcome: "FAILED",
        execution: "failed",
        verdict: null,
        exit: 1,
        status: "failed",
        agent: shortStr(redacted.agent, role === "worker" ? "ds-worker-v3" : `ds-${role}-v3`),
        model: typeof redacted.model === "string" && redacted.model.length <= 256 ? redacted.model : null,
        dir: shortStr(redacted.dir, isWorker ? target : ""),
        work_dir: null,
        run,
        session: null,
        tools: [],
        tokens: { total: 0 },
        text: "",
        errors: ["result.json exceeded 16 MiB limit"],
        sweep_ok: sweepOk,
        survivors,
        changed_files: null,
        excluded: null,
        flagged: null,
        ignored: null,
        patch: null,
        patch_sha256: null,
        raw_log: shortStr(redacted.raw_log, ""),
        stderr_log: shortStr(redacted.stderr_log, ""),
        verify: null,
        verify_changes: null,
        sandbox: shortStr(redacted.sandbox, "none", 64),
        ...(role === "worker"
            ? {
                target,
                prefix: "",
                base_tree: null,
                work_tree: null,
            }
            : {}),
    };
    let serialized = `${JSON.stringify(base)}\n`;
    if (Buffer.byteLength(serialized, "utf8") <= maxBytes)
        return serialized;
    // Ultra-minimal schema-valid fallback for tight custom maxBytes budgets.
    const minimal = {
        schema_version: 2,
        role,
        outcome: "FAILED",
        execution: "failed",
        verdict: null,
        exit: 1,
        status: "failed",
        sweep_ok: true,
        survivors: [],
        errors: ["result.json exceeded 16 MiB limit"],
        changed_files: null,
        patch: null,
        patch_sha256: null,
        verify: null,
        verify_changes: null,
        ...(run !== null ? { run } : {}),
        ...(role === "worker"
            ? { target: IS_WIN32 ? "C:\\" : "/", base_tree: null, work_tree: null }
            : {}),
    };
    serialized = `${JSON.stringify(minimal)}\n`;
    return serialized;
}
export function serializeBoundedResultJson(record, redact, maxBytes = RESULT_MAX_BYTES) {
    const redacted = redactJsonValue(record, redact, { preserveApplyPaths: true });
    const inputWasValidV2 = isValidResultV2Schema(redacted);
    const raw = `${JSON.stringify(redacted, null, 2)}\n`;
    if (Buffer.byteLength(raw, "utf8") <= maxBytes) {
        return raw;
    }
    const fullText = typeof redacted.text === "string" ? redacted.text : "";
    const notice = RESULT_TRUNCATION_NOTICE;
    const formatCandidate = (obj, pretty) => `${JSON.stringify(obj, null, pretty ? 2 : undefined)}\n`;
    const fitsSchemaAndBytes = (obj, serialized) => Buffer.byteLength(serialized, "utf8") <= maxBytes && (!inputWasValidV2 || isValidResultV2Schema(obj));
    const tryTruncateText = (base, pretty) => {
        const withNoticeObj = { ...base, text: notice };
        const withNotice = formatCandidate(withNoticeObj, pretty);
        const overhead = Buffer.byteLength(withNotice, "utf8");
        if (overhead > maxBytes)
            return null;
        if (inputWasValidV2 && !isValidResultV2Schema(withNoticeObj))
            return null;
        if (fullText.length === 0)
            return withNotice;
        let lo = 0;
        let hi = Math.min(fullText.length, maxBytes - overhead);
        let bestLen = 0;
        while (lo <= hi) {
            const mid = (lo + hi) >>> 1;
            let safeEnd = mid;
            if (safeEnd > 0 && safeEnd < fullText.length) {
                const prev = fullText.charCodeAt(safeEnd - 1);
                const curr = fullText.charCodeAt(safeEnd);
                if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
                    safeEnd -= 1;
                }
            }
            const cand = formatCandidate({ ...base, text: `${fullText.slice(0, safeEnd)}${notice}` }, pretty);
            if (Buffer.byteLength(cand, "utf8") <= maxBytes) {
                bestLen = safeEnd;
                lo = mid + 1;
            }
            else {
                hi = mid - 1;
            }
        }
        const finalObj = { ...base, text: `${fullText.slice(0, bestLen)}${notice}` };
        const finalSerialized = formatCandidate(finalObj, pretty);
        return fitsSchemaAndBytes(finalObj, finalSerialized) ? finalSerialized : null;
    };
    const prettyFit = tryTruncateText(redacted, true);
    if (prettyFit !== null)
        return prettyFit;
    const compactFit = tryTruncateText(redacted, false);
    if (compactFit !== null)
        return compactFit;
    // Cap non-apply diagnostic arrays first while preserving apply-critical arrays (changed_files, flagged,
    // verify_changes.paths) and NEVER adding errors to CLEAN_RESULT / VERIFY_DIRTY.
    const diagTrimmed = { ...redacted };
    if (Array.isArray(diagTrimmed.ignored) && diagTrimmed.ignored.length > 0) {
        diagTrimmed.ignored = [];
    }
    if (Array.isArray(diagTrimmed.excluded) && diagTrimmed.excluded.length > 0) {
        diagTrimmed.excluded = [];
    }
    if (Array.isArray(diagTrimmed.unchanged) && diagTrimmed.unchanged.length > 0) {
        diagTrimmed.unchanged = [];
    }
    if (Array.isArray(diagTrimmed.tools) && diagTrimmed.tools.length > 0) {
        diagTrimmed.tools = [];
    }
    if (diagTrimmed.verify_changes !== null
        && typeof diagTrimmed.verify_changes === "object"
        && !Array.isArray(diagTrimmed.verify_changes)) {
        const vc = diagTrimmed.verify_changes;
        if (vc.state === "ok" && Object.hasOwn(vc, "ignored")) {
            const { ignored: _dropVcIgnored, ...restVc } = vc;
            diagTrimmed.verify_changes = restVc;
        }
    }
    const outcome = typeof diagTrimmed.outcome === "string" ? diagTrimmed.outcome : "";
    if (outcome !== "CLEAN_RESULT"
        && outcome !== "VERIFY_DIRTY"
        && Array.isArray(diagTrimmed.errors)
        && diagTrimmed.errors.length > 0) {
        const requiredErrors = [];
        if (diagTrimmed.verify_changes !== null
            && typeof diagTrimmed.verify_changes === "object"
            && !Array.isArray(diagTrimmed.verify_changes)) {
            const vc = diagTrimmed.verify_changes;
            if (vc.state === "failed" && typeof vc.error === "string" && vc.error !== "") {
                requiredErrors.push(`verify_changes failed: ${vc.error}`);
            }
        }
        diagTrimmed.errors = requiredErrors.length > 0
            ? requiredErrors
            : ["errors truncated to stay within 16 MiB limit"];
    }
    const diagWithText = tryTruncateText(diagTrimmed, false);
    if (diagWithText !== null)
        return diagWithText;
    const diagNoTextObj = { ...diagTrimmed, text: "" };
    const diagNoText = formatCandidate(diagNoTextObj, false);
    if (fitsSchemaAndBytes(diagNoTextObj, diagNoText)) {
        return diagNoText;
    }
    // Required apply arrays or metadata alone exceed maxBytes: emit a guaranteed-compact,
    // schema-valid FAILED record so the writer never produces a file its own reader rejects.
    return buildCompactFailedFallback(redacted, maxBytes);
}
export function writeResultFileAtomicExclusive(runDir, record, redact, beforePublish) {
    const tmp = join(runDir, `.result-${randomBytes(8).toString("hex")}`);
    const final = join(runDir, "result.json");
    const fd = openNoFollowSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
        if (!IS_WIN32)
            fchmodSync(fd, 0o600);
        const safe = serializeBoundedResultJson(record, redact, RESULT_MAX_BYTES);
        writeFileSync(fd, safe);
        fsyncSync(fd);
    }
    catch (err) {
        try {
            closeSync(fd);
        }
        catch { }
        try {
            rmSync(tmp, { force: true });
        }
        catch { }
        throw err;
    }
    closeSync(fd);
    try {
        beforePublish?.();
    }
    catch (err) {
        rmSync(tmp, { force: true });
        throw err;
    }
    try {
        linkSync(tmp, final);
        rmSync(tmp, { force: true });
        fsyncDir(runDir);
        return true;
    }
    catch (error) {
        const code = error.code;
        if (code === "EEXIST") {
            rmSync(tmp, { force: true });
            return false;
        }
        if (code === "EPERM" || code === "EXDEV" || code === "ENOTSUP" || code === "EACCES") {
            if (readJsonResultFile(final, RESULT_MAX_BYTES).exists) {
                rmSync(tmp, { force: true });
                return false;
            }
            try {
                renameWithWinRetry(tmp, final);
                fsyncDir(runDir);
                return true;
            }
            catch (renameErr) {
                rmSync(tmp, { force: true });
                throw renameErr;
            }
        }
        rmSync(tmp, { force: true });
        throw error;
    }
}
export function writeDetachedMetaAtomic(runDir, meta) {
    const tmp = join(runDir, `.detached-${randomBytes(8).toString("hex")}`);
    const final = join(runDir, "detached.json");
    const fd = openNoFollowSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
        if (!IS_WIN32)
            fchmodSync(fd, 0o600);
        writeFileSync(fd, `${JSON.stringify(meta, null, 2)}\n`);
        fsyncSync(fd);
    }
    finally {
        closeSync(fd);
    }
    try {
        renameWithWinRetry(tmp, final);
        fsyncDir(runDir);
    }
    catch (error) {
        rmSync(tmp, { force: true });
        throw error;
    }
}
export function readDetachedMetaDetailed(runDir, expectedRun = basename(runDir)) {
    let fd;
    try {
        fd = openNoFollowSync(join(runDir, "detached.json"), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    }
    catch (error) {
        const code = error?.code;
        if (code === "ENOENT")
            return { status: "absent" };
        if (code === "ELOOP")
            return { status: "invalid", error: "detached.json must not be a symlink" };
        return { status: "read_error", error: error instanceof Error ? error.message : String(error) };
    }
    let raw;
    let closeError;
    try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.size > DETACHED_META_MAX_BYTES) {
            return { status: "invalid", error: "detached.json is invalid or too large" };
        }
        raw = readFileSync(fd, "utf8");
    }
    catch (error) {
        return { status: "read_error", error: error instanceof Error ? error.message : String(error) };
    }
    finally {
        try {
            closeSync(fd);
        }
        catch (err) {
            closeError = err;
        }
    }
    if (closeError !== undefined) {
        return { status: "read_error", error: closeError instanceof Error ? closeError.message : String(closeError) };
    }
    try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            return { status: "invalid", error: "detached.json is not a JSON object" };
        }
        const obj = parsed;
        if (obj.schema_version !== 1)
            return { status: "invalid", error: "detached.json schema_version is invalid" };
        if (typeof obj.run !== "string" || !isSafeRunId(obj.run)) {
            return { status: "invalid", error: "detached.json run is invalid" };
        }
        if (obj.run !== expectedRun) {
            return { status: "invalid", error: `detached.json run does not match expected run ${expectedRun}` };
        }
        if (typeof obj.role !== "string" || !DETACHED_ROLES.has(obj.role)) {
            return { status: "invalid", error: "detached.json role is invalid" };
        }
        if (typeof obj.pid !== "number" || !Number.isInteger(obj.pid)) {
            return { status: "invalid", error: "detached.json pid is invalid" };
        }
        if (typeof obj.started_at !== "string" || obj.started_at === "") {
            return { status: "invalid", error: "detached.json started_at is invalid" };
        }
        if (obj.state !== "starting" && obj.state !== "running" && obj.state !== "completed") {
            return { status: "invalid", error: "detached.json state is invalid" };
        }
        if (obj.state === "starting" && obj.pid < 0) {
            return { status: "invalid", error: "detached.json pid is invalid for a starting run" };
        }
        if (typeof obj.dir !== "string")
            return { status: "invalid", error: "detached.json dir is invalid" };
        if (typeof obj.fail_on_verdict !== "boolean") {
            return { status: "invalid", error: "detached.json fail_on_verdict is invalid" };
        }
        if (typeof obj.json_mode !== "boolean")
            return { status: "invalid", error: "detached.json json_mode is invalid" };
        if (typeof obj.result_path !== "string" || typeof obj.stdout_log !== "string" || typeof obj.stderr_log !== "string") {
            return { status: "invalid", error: "detached.json result_path or log paths are invalid" };
        }
        const meta = {
            schema_version: 1,
            run: obj.run,
            role: obj.role,
            pid: obj.pid,
            started_at: obj.started_at,
            state: obj.state,
            dir: obj.dir,
            fail_on_verdict: obj.fail_on_verdict,
            json_mode: obj.json_mode,
            result_path: obj.result_path,
            stdout_log: obj.stdout_log,
            stderr_log: obj.stderr_log,
        };
        if (typeof obj.script_path === "string" && obj.script_path !== "") {
            meta.script_path = obj.script_path;
        }
        if (typeof obj.api_key_env === "string" && SAFE_ENV_NAME_RE.test(obj.api_key_env)) {
            meta.api_key_env = obj.api_key_env;
        }
        if (Object.hasOwn(obj, "block_project_secrets") && obj.block_project_secrets !== undefined) {
            if (typeof obj.block_project_secrets !== "boolean") {
                return { status: "invalid", error: "detached.json block_project_secrets must be a boolean" };
            }
            meta.block_project_secrets = obj.block_project_secrets;
        }
        if (typeof obj.exit === "number" && Number.isInteger(obj.exit))
            meta.exit = obj.exit;
        if (typeof obj.outcome === "string")
            meta.outcome = obj.outcome;
        if (obj.verdict === null || typeof obj.verdict === "string")
            meta.verdict = obj.verdict;
        if (typeof obj.finished_at === "string")
            meta.finished_at = obj.finished_at;
        return { status: "ok", meta };
    }
    catch {
        return { status: "invalid", error: "detached.json is not valid JSON" };
    }
}
export function readDetachedMeta(runDir, expectedRun = basename(runDir)) {
    const res = readDetachedMetaDetailed(runDir, expectedRun);
    return res.status === "ok" ? res.meta : null;
}
export function parseDetachedRoleFromRunId(run) {
    return parseTimestampedRunRole(run);
}
export function finalizeLifecycleUnderLock(runDir, allowMissing, note) {
    const stateDir = dirname(dirname(runDir));
    let lockKey;
    try {
        lockKey = realpathSync(runDir);
    }
    catch {
        lockKey = runDir;
    }
    let release;
    try {
        release = lock(stateDir, lockKey, runDir, [], "apply");
    }
    catch (err) {
        if (err instanceof LockHeldError) {
            return { ok: false, busy: true };
        }
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    let outcome = { ok: true };
    try {
        const cur = readLifecycleDetailed(runDir);
        if (cur.status === "read_error") {
            outcome = { ok: false, error: cur.error };
        }
        else if ((cur.status === "ok" && cur.record.state === "active")
            || (allowMissing && cur.status === "absent")) {
            try {
                writeLifecycle(runDir, "finalized", note);
            }
            catch (err) {
                outcome = { ok: false, error: err instanceof Error ? err.message : String(err) };
            }
        }
    }
    finally {
        try {
            release();
        }
        catch (err) {
            if (outcome.ok)
                outcome = { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
    }
    return outcome;
}
export function readOrPromoteFinalizedResultDetailed(runDir, run, allowUnfinalizedDead = false, opts) {
    const direct = readJsonResultFile(join(runDir, "result.json"), RESULT_MAX_BYTES, run, true);
    const metaRes = readDetachedMetaDetailed(runDir, run);
    if (metaRes.status === "read_error") {
        return { status: "publish_error", error: `detached.json could not be read: ${metaRes.error}` };
    }
    if (metaRes.status === "invalid") {
        return { status: "publish_error", error: `detached.json is invalid or mismatched: ${metaRes.error}` };
    }
    const meta = metaRes.status === "ok" ? metaRes.meta : null;
    const expectedRole = meta?.role ?? parseDetachedRoleFromRunId(run);
    const lcRes = readLifecycleDetailed(runDir);
    if (lcRes.status === "read_error") {
        return { status: "publish_error", error: lcRes.error };
    }
    const lc = lcRes.status === "ok" ? lcRes.record : null;
    const finalizeLifecycleHere = (allowMissing) => {
        if (opts?.lockHeld === true) {
            const cur = readLifecycleDetailed(runDir);
            if (cur.status === "read_error")
                return { ok: false, error: cur.error };
            if ((cur.status === "ok" && cur.record.state === "active")
                || (allowMissing && cur.status === "absent")) {
                try {
                    writeLifecycle(runDir, "finalized");
                }
                catch (err) {
                    return { ok: false, error: err instanceof Error ? err.message : String(err) };
                }
            }
            return { ok: true };
        }
        return finalizeLifecycleUnderLock(runDir, allowMissing);
    };
    if (direct.readError !== undefined) {
        return { status: "publish_error", error: direct.readError };
    }
    if (direct.result !== null) {
        if (!isValidResultV2Schema(direct.result.data)) {
            return { status: "publish_error", error: "result.json failed schema validation" };
        }
        if (!isValidDetachedResultV2(direct.result.data, run, expectedRole)) {
            return { status: "publish_error", error: "result.json is invalid or mismatched" };
        }
        if (lc !== null && lc.state === "active") {
            if (!allowUnfinalizedDead && meta?.state !== "completed") {
                return { status: "absent" };
            }
            const fin = finalizeLifecycleHere(false);
            if (!fin.ok) {
                if ("busy" in fin) {
                    let lockKey;
                    try {
                        lockKey = realpathSync(runDir);
                    }
                    catch {
                        lockKey = runDir;
                    }
                    const lockInfo = inspectLock(dirname(dirname(runDir)), lockKey);
                    if (lockInfo.held
                        && lockInfo.alive
                        && (lockInfo.kind === "worker" || lockInfo.kind === "reader")) {
                        return { status: "absent" };
                    }
                }
                else {
                    return { status: "publish_error", error: fin.error };
                }
            }
        }
        if (meta !== null
            && meta.state !== "completed"
            && (allowUnfinalizedDead || lcRes.status === "absent" || (lc !== null && lc.state !== "active"))) {
            const outcome = typeof direct.result.data.outcome === "string" ? direct.result.data.outcome : "UNKNOWN";
            const verdict = (typeof direct.result.data.verdict === "string" ? direct.result.data.verdict : null);
            const exit = typeof direct.result.data.exit === "number" && Number.isInteger(direct.result.data.exit)
                ? direct.result.data.exit
                : 1;
            try {
                updateDetachedCompleted(runDir, { exit, outcome, verdict });
            }
            catch { }
        }
        return { status: "ok", result: direct.result };
    }
    if (direct.exists && direct.result === null) {
        return { status: "publish_error", error: "result.json is invalid or mismatched" };
    }
    const canPromote = allowUnfinalizedDead
        || meta?.state === "completed"
        || lc?.state === "finalized";
    if (!canPromote)
        return { status: "absent" };
    const expectedRun = meta?.run ?? run;
    if (expectedRun !== run)
        return { status: "absent" };
    const promoted = promoteStagedResultFile(runDir, expectedRun, expectedRole);
    if (promoted.status !== "ok")
        return promoted;
    if (!isValidDetachedResultV2(promoted.result.data, run, expectedRole)) {
        return { status: "publish_error", error: "result.json is invalid or mismatched" };
    }
    if (lcRes.status === "absent" || (lc !== null && lc.state === "active")) {
        const fin = finalizeLifecycleHere(true);
        if (!fin.ok && (opts?.lockHeld === true || !("busy" in fin))) {
            return { status: "publish_error", error: "error" in fin ? fin.error : "run lock busy" };
        }
    }
    if (meta !== null && meta.state !== "completed") {
        const outcome = typeof promoted.result.data.outcome === "string" ? promoted.result.data.outcome : "UNKNOWN";
        const verdict = (typeof promoted.result.data.verdict === "string" ? promoted.result.data.verdict : null);
        const exit = typeof promoted.result.data.exit === "number" && Number.isInteger(promoted.result.data.exit)
            ? promoted.result.data.exit
            : 1;
        try {
            updateDetachedCompleted(runDir, { exit, outcome, verdict });
        }
        catch { }
    }
    return promoted;
}
export function readOrPromoteFinalizedResult(runDir, run, allowUnfinalizedDead = false) {
    const res = readOrPromoteFinalizedResultDetailed(runDir, run, allowUnfinalizedDead);
    return res.status === "ok" ? res.result : null;
}
export function readResultFile(runDir) {
    return readOrPromoteFinalizedResult(runDir, basename(runDir), false);
}
export function updateDetachedCompleted(runDir, info) {
    const existing = readDetachedMeta(runDir);
    const finishedAt = new Date().toISOString();
    const meta = existing !== null
        ? {
            ...existing,
            pid: existing.pid > 1 ? existing.pid : process.pid,
            state: "completed",
            exit: info.exit,
            outcome: info.outcome,
            verdict: info.verdict,
            finished_at: finishedAt,
        }
        : {
            schema_version: 1,
            run: basename(runDir),
            role: info.role && DETACHED_ROLES.has(info.role)
                ? info.role
                : (parseDetachedRoleFromRunId(basename(runDir)) ?? "worker"),
            pid: process.pid,
            started_at: finishedAt,
            state: "completed",
            dir: info.dir ?? "",
            fail_on_verdict: info.failOnVerdict ?? false,
            json_mode: info.jsonMode ?? false,
            result_path: join(runDir, "result.json"),
            stdout_log: join(runDir, "detached.stdout.log"),
            stderr_log: join(runDir, "detached.stderr.log"),
            exit: info.exit,
            outcome: info.outcome,
            verdict: info.verdict,
            finished_at: finishedAt,
        };
    writeDetachedMetaAtomic(runDir, meta);
}
export function redactStatusPayloadJson(value, redact) {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        const obj = value;
        if (Object.hasOwn(obj, "result")
            && obj.result !== null
            && typeof obj.result === "object"
            && !Array.isArray(obj.result)) {
            const { result: nestedResult, ...outer } = obj;
            const redactedOuter = redactJsonValue(outer, redact);
            const redactedNested = redactJsonValue(nestedResult, redact);
            return { ...redactedOuter, result: redactedNested };
        }
    }
    return redactJsonValue(value, redact);
}
