import { closeSync, constants, fstatSync, readSync } from "node:fs";
import { join, sep } from "node:path";
import { parseTimestampedRunRole } from "./apply.mjs";
import { IS_WIN32, absent, foldPath, isAbsCleanPath, openNoFollowSync } from "./io.mjs";
import { validateNonWorkerResultV2, validateWorkerResultV2 } from "./outcome.mjs";
const RESULT_MAX_BYTES = 16 * 1024 * 1024;
const DETACHED_META_MAX_BYTES = 64 * 1024;
const NON_WORKER_ROLES = new Set(["explorer", "reviewer", "critic", "direct"]);
function isWorkDirInRun(workDir, expectedRunDir) {
    if (workDir === undefined || workDir === null)
        return true;
    if (!isAbsCleanPath(workDir))
        return false;
    const expectedWork = join(expectedRunDir, "work");
    const fw = foldPath(workDir);
    const fe = foldPath(expectedWork);
    if (fw === fe)
        return true;
    const prefix = fe.endsWith(sep) ? fe : `${fe}${sep}`;
    if (!fw.startsWith(prefix))
        return false;
    const segs = workDir.slice(expectedWork.length + 1).split(IS_WIN32 ? /[\\/]/ : "/");
    return segs.length > 0 && segs.every((s) => s !== "" && s !== "." && s !== "..");
}
function matchesExpectedRunField(record, expectedRunName) {
    if (!Object.hasOwn(record, "run") || record.run === undefined || record.run === null)
        return true;
    return record.run === expectedRunName;
}
function isPlainObject(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}
function readBoundedRegularText(filePath, maxBytes) {
    let fd;
    try {
        fd = openNoFollowSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    }
    catch (error) {
        if (absent(error))
            return { exists: false, text: null };
        return { exists: true, text: null };
    }
    let closeFailed = false;
    let result;
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > maxBytes) {
            result = { exists: true, text: null };
        }
        else {
            const parts = [];
            const chunk = Buffer.alloc(Math.min(64 * 1024, maxBytes + 1));
            let total = 0;
            const limit = maxBytes + 1;
            while (total < limit) {
                const n = readSync(fd, chunk, 0, Math.min(chunk.length, limit - total), null);
                if (n === 0)
                    break;
                parts.push(Buffer.from(chunk.subarray(0, n)));
                total += n;
            }
            result = total > maxBytes
                ? { exists: true, text: null }
                : { exists: true, text: Buffer.concat(parts).toString("utf8") };
        }
    }
    catch {
        result = { exists: true, text: null };
    }
    finally {
        try {
            closeSync(fd);
        }
        catch {
            closeFailed = true;
        }
    }
    if (closeFailed)
        return { exists: true, text: null };
    return result;
}
export function readDetachedSummary(runDir, expectedRunName) {
    const raw = readBoundedRegularText(join(runDir, "detached.json"), DETACHED_META_MAX_BYTES);
    if (!raw.exists)
        return { exists: false, summary: null };
    if (raw.text === null)
        return { exists: true, summary: null };
    try {
        const parsed = JSON.parse(raw.text);
        if (!isPlainObject(parsed))
            return { exists: true, summary: null };
        if (parsed.schema_version !== 1)
            return { exists: true, summary: null };
        if (parsed.run !== expectedRunName)
            return { exists: true, summary: null };
        if (typeof parsed.role !== "string" || (parsed.role !== "worker" && !NON_WORKER_ROLES.has(parsed.role))) {
            return { exists: true, summary: null };
        }
        if (parsed.state !== "starting" && parsed.state !== "running" && parsed.state !== "completed") {
            return { exists: true, summary: null };
        }
        if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid))
            return { exists: true, summary: null };
        if (parsed.state === "starting" ? parsed.pid < 0 : parsed.pid <= 0)
            return { exists: true, summary: null };
        if (typeof parsed.started_at !== "string")
            return { exists: true, summary: null };
        const startedAtMs = Date.parse(parsed.started_at);
        if (!Number.isFinite(startedAtMs))
            return { exists: true, summary: null };
        return {
            exists: true,
            summary: { run: parsed.run, role: parsed.role, pid: parsed.pid, startedAtMs, state: parsed.state },
        };
    }
    catch {
        return { exists: true, summary: null };
    }
}
export function readResultSummary(runDir, expectedRunDir, expectedRunName, detachedFile) {
    let raw = readBoundedRegularText(join(runDir, "result.json"), RESULT_MAX_BYTES);
    let fromStaged = false;
    if (!raw.exists) {
        raw = readBoundedRegularText(join(runDir, ".result.staged.json"), RESULT_MAX_BYTES);
        fromStaged = raw.exists;
    }
    const bad = {
        exists: raw.exists,
        fromStaged,
        readable: false,
        consistent: false,
        role: null,
        target: null,
        outcome: null,
        verdict: null,
        sweepOk: false,
    };
    if (raw.text === null)
        return bad;
    try {
        const parsed = JSON.parse(raw.text);
        if (!isPlainObject(parsed))
            return bad;
        const role = typeof parsed.role === "string" ? parsed.role : null;
        const target = isAbsCleanPath(parsed.target) ? parsed.target : null;
        const runMatches = (record) => fromStaged ? record.run === expectedRunName : matchesExpectedRunField(record, expectedRunName);
        const suffixRole = detachedFile.exists ? null : parseTimestampedRunRole(expectedRunName);
        const matchesDetached = (record, actualRole) => {
            if (detachedFile.exists) {
                return detachedFile.summary !== null
                    && record.run === expectedRunName
                    && actualRole === detachedFile.summary.role;
            }
            return suffixRole === null || actualRole === suffixRole;
        };
        if (role !== null && NON_WORKER_ROLES.has(role)) {
            const valid = validateNonWorkerResultV2(parsed);
            if (!valid.ok || !runMatches(valid.record) || !matchesDetached(valid.record, valid.role)) {
                return {
                    exists: true,
                    fromStaged,
                    readable: true,
                    consistent: false,
                    role,
                    target: null,
                    outcome: typeof parsed.outcome === "string" ? parsed.outcome : null,
                    verdict: typeof parsed.verdict === "string" ? parsed.verdict : null,
                    sweepOk: parsed.sweep_ok === true,
                };
            }
            return {
                exists: true,
                fromStaged,
                readable: true,
                consistent: true,
                role: valid.role,
                target: null,
                outcome: valid.outcome,
                verdict: valid.verdict,
                sweepOk: valid.sweepOk,
            };
        }
        const valid = validateWorkerResultV2(parsed);
        if (!valid.ok) {
            return {
                exists: true,
                fromStaged,
                readable: true,
                consistent: false,
                role,
                target,
                outcome: typeof parsed.outcome === "string" ? parsed.outcome : null,
                verdict: typeof parsed.verdict === "string" ? parsed.verdict : null,
                sweepOk: parsed.sweep_ok === true,
            };
        }
        const badRunPath = !runMatches(valid.record)
            || !matchesDetached(valid.record, "worker")
            || !isWorkDirInRun(valid.record.work_dir, expectedRunDir)
            || (typeof valid.record.patch === "string" && valid.record.patch !== join(expectedRunDir, "change.patch"))
            || (isPlainObject(valid.record.verify) && valid.record.verify.log !== join(expectedRunDir, "worker.verify"))
            || (isPlainObject(valid.record.verify_changes) && typeof valid.record.verify_changes.diff_path === "string" && valid.record.verify_changes.diff_path !== join(expectedRunDir, "verify.patch"));
        if (badRunPath) {
            return {
                exists: true,
                fromStaged,
                readable: true,
                consistent: false,
                role: "worker",
                target,
                outcome: valid.outcome,
                verdict: valid.verdict,
                sweepOk: valid.sweepOk,
            };
        }
        return {
            exists: true,
            fromStaged,
            readable: true,
            consistent: true,
            role: "worker",
            target: valid.target,
            outcome: valid.outcome,
            verdict: valid.verdict,
            sweepOk: valid.sweepOk,
        };
    }
    catch {
        return bad;
    }
}
