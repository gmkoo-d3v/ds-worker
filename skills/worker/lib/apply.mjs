import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, copyFileSync, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fold, gitRaw, hasExactName, isFlagged, linkRisk, readBlobs, unreadable } from "./capture.mjs";
import { canonicalPath, overlapsPi, pathsOverlap, protectedPaths } from "./config.mjs";
import { IS_WIN32, absent, foldPath, isAbsCleanPath, openNoFollowSync, realPath } from "./io.mjs";
import { removeRunInHelperSandboxSync } from "./hands.mjs";
import { hasGitEntry, removeRun, stateChild } from "./isolated-copy.mjs";
import { validateNonWorkerResultV2, validateWorkerResultV2 } from "./outcome.mjs";
const LIFECYCLE_STATES = new Set(["active", "finalized", "applying", "applied", "partial"]);
const LIFECYCLE_MAX_BYTES = 64 * 1024;
export const RECORD_MAX_BYTES = 16 * 1024 * 1024;
export const STAGED_RESULT_FILENAME = ".result.staged.json";
const LOCK_PID_MAX_BYTES = 4096;
const READ_CHUNK_BYTES = 64 * 1024;
const VALID_RESULT_ROLES = new Set(["worker", "explorer", "reviewer", "critic", "direct"]);
const TIMESTAMPED_RUN_ROLE_RE = /^\d{8}-\d{6}-.*-(explorer|reviewer|worker|critic|direct)(?:-[0-9a-f]{6})?$/;
export function parseTimestampedRunRole(run) {
    const m = TIMESTAMPED_RUN_ROLE_RE.exec(run);
    return m !== null && VALID_RESULT_ROLES.has(m[1]) ? m[1] : null;
}
function readFdBounded(fd, maxBytes) {
    const parts = [];
    const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, maxBytes + 1));
    let total = 0;
    const limit = maxBytes + 1;
    while (total < limit) {
        const n = readSync(fd, chunk, 0, Math.min(chunk.length, limit - total), null);
        if (n === 0)
            break;
        parts.push(Buffer.from(chunk.subarray(0, n)));
        total += n;
    }
    if (total > maxBytes)
        return null;
    return Buffer.concat(parts);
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
function unlinkWithWinRetry(target) {
    const maxAttempts = IS_WIN32 ? 3 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
            unlinkSync(target);
            return;
        }
        catch (error) {
            const code = error?.code;
            if (IS_WIN32 && attempt + 1 < maxAttempts && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
                try {
                    chmodSync(target, 0o666);
                }
                catch { }
                sleepSyncMs(20);
                continue;
            }
            throw error;
        }
    }
}
function fsyncDir(dir) {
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
export function writeLifecycle(run, state, note) {
    const payload = {
        state,
        pid: process.pid,
        updated_at: new Date().toISOString(),
        ...(note === undefined ? {} : { note }),
    };
    const tmp = join(run, `.lifecycle-${randomBytes(8).toString("hex")}`);
    const final = join(run, "lifecycle.json");
    const fd = openNoFollowSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
        writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`);
        fsyncSync(fd);
    }
    finally {
        closeSync(fd);
    }
    try {
        renameWithWinRetry(tmp, final);
        fsyncDir(run);
    }
    catch (error) {
        rmSync(tmp, { force: true });
        throw error;
    }
}
export function readLifecycleDetailed(run) {
    let fd;
    try {
        fd = openNoFollowSync(join(run, "lifecycle.json"), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    }
    catch (error) {
        const code = error?.code;
        if (absent(error))
            return { status: "absent" };
        if (code === "ELOOP")
            return { status: "invalid" };
        return { status: "read_error", error: text(error) };
    }
    let raw;
    let closeError;
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > LIFECYCLE_MAX_BYTES)
            return { status: "invalid" };
        const buf = readFdBounded(fd, LIFECYCLE_MAX_BYTES);
        if (buf === null)
            return { status: "invalid" };
        raw = buf.toString("utf8");
    }
    catch (error) {
        return { status: "read_error", error: text(error) };
    }
    finally {
        try {
            closeSync(fd);
        }
        catch (closeErr) {
            closeError = closeErr;
        }
    }
    if (closeError !== undefined)
        return { status: "read_error", error: text(closeError) };
    try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object")
            return { status: "invalid" };
        const rec = parsed;
        if (typeof rec.state !== "string" || !LIFECYCLE_STATES.has(rec.state))
            return { status: "invalid" };
        if (typeof rec.pid !== "number" || !Number.isInteger(rec.pid) || rec.pid <= 0)
            return { status: "invalid" };
        if (typeof rec.updated_at !== "string" || rec.updated_at === "" || !Number.isFinite(Date.parse(rec.updated_at)))
            return { status: "invalid" };
        return {
            status: "ok",
            record: {
                state: rec.state,
                pid: rec.pid,
                updated_at: rec.updated_at,
                ...(typeof rec.note === "string" ? { note: rec.note } : {}),
            },
        };
    }
    catch {
        return { status: "invalid" };
    }
}
export function readLifecycle(run) {
    const res = readLifecycleDetailed(run);
    return res.status === "ok" ? res.record : null;
}
const MODES = new Set(["100644", "100755", "120000"]);
const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const DIFF = ["diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color"];
class Refused extends Error {
}
export class LockHeldError extends Refused {
}
function text(error) {
    return error instanceof Error ? error.message : String(error);
}
function must(gitDir, args, input) {
    const r = gitRaw(gitDir, args, input === undefined ? {} : { input });
    if (r.status !== 0)
        throw new Refused(`git ${args[0]} failed in the run's private.git: ${r.stderr.trim()}`);
    return r.stdout;
}
function sha256(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
}
export function matchesExpectedRun(record, expectedRun) {
    if (!Object.hasOwn(record, "run") || record.run === undefined || record.run === null)
        return true;
    return record.run === expectedRun;
}
export function readJsonResultFile(filePath, maxBytes = RECORD_MAX_BYTES, expectedRun, requireRun = false) {
    let fd;
    try {
        fd = openNoFollowSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    }
    catch (error) {
        const code = error?.code;
        if (code === "ELOOP")
            return { exists: true, symlink: true, result: null };
        return {
            exists: !absent(error),
            symlink: false,
            result: null,
            ...(absent(error) ? {} : { readError: text(error) }),
        };
    }
    let outcome = {
        exists: true,
        symlink: false,
        result: null,
    };
    let closeError;
    try {
        read: {
            const st = fstatSync(fd);
            if (!st.isFile() || st.size > maxBytes) {
                outcome = { exists: true, symlink: false, result: null };
                break read;
            }
            const buf = readFdBounded(fd, maxBytes);
            if (buf === null) {
                outcome = { exists: true, symlink: false, result: null };
                break read;
            }
            const parsed = JSON.parse(buf.toString("utf8"));
            if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
                outcome = { exists: true, symlink: false, result: null };
                break read;
            }
            const obj = parsed;
            if (expectedRun !== undefined && !(requireRun ? obj.run === expectedRun : matchesExpectedRun(obj, expectedRun))) {
                outcome = { exists: true, symlink: false, result: null };
                break read;
            }
            outcome = {
                exists: true,
                symlink: false,
                result: { data: obj, mtimeMs: st.mtimeMs },
            };
        }
    }
    catch (error) {
        if (error instanceof SyntaxError) {
            outcome = { exists: true, symlink: false, result: null };
        }
        else {
            outcome = { exists: true, symlink: false, result: null, readError: text(error) };
        }
    }
    finally {
        try {
            closeSync(fd);
        }
        catch (closeErr) {
            closeError = closeErr;
        }
    }
    if (outcome.readError === undefined && closeError !== undefined) {
        return { exists: true, symlink: false, result: null, readError: text(closeError) };
    }
    return outcome;
}
export function isValidStagedResultV2(data, expectedRun, expectedRole) {
    if (data === null || typeof data !== "object" || Array.isArray(data))
        return false;
    const obj = data;
    if (obj.run !== expectedRun)
        return false;
    if (expectedRole !== undefined && expectedRole !== null && (!VALID_RESULT_ROLES.has(expectedRole) || obj.role !== expectedRole))
        return false;
    if (obj.role === "worker") {
        return validateWorkerResultV2(obj).ok;
    }
    return validateNonWorkerResultV2(obj).ok;
}
export function readValidStagedResult(runDir, expectedRun, expectedRole) {
    const staged = readJsonResultFile(join(runDir, STAGED_RESULT_FILENAME), RECORD_MAX_BYTES);
    if (staged.readError !== undefined)
        return { ok: false, readError: staged.readError };
    if (!staged.exists)
        return { ok: false, absent: true };
    if (staged.symlink || staged.result === null || !isValidStagedResultV2(staged.result.data, expectedRun, expectedRole)) {
        return { ok: false, corrupt: true, error: "staged result is invalid or corrupt" };
    }
    return { ok: true, result: staged.result };
}
export function promoteStagedResultFile(runDir, expectedRun, expectedRole) {
    const stagedPath = join(runDir, STAGED_RESULT_FILENAME);
    const finalPath = join(runDir, "result.json");
    const readConcurrentWinner = (cause) => {
        const existing = readJsonResultFile(finalPath, RECORD_MAX_BYTES, expectedRun);
        if (existing.readError !== undefined) {
            return { status: "publish_error", error: existing.readError };
        }
        if (existing.result !== null && isValidStagedResultV2(existing.result.data, expectedRun, expectedRole)) {
            try {
                unlinkSync(stagedPath);
            }
            catch { }
            return { status: "ok", result: existing.result };
        }
        return {
            status: "publish_error",
            error: cause instanceof Error ? cause.message : String(cause),
        };
    };
    const staged = readValidStagedResult(runDir, expectedRun, expectedRole);
    if (!staged.ok) {
        if ("readError" in staged) {
            return { status: "publish_error", error: staged.readError };
        }
        if ("corrupt" in staged) {
            return { status: "publish_error", error: staged.error };
        }
        let stagedStat;
        try {
            stagedStat = lstatSync(stagedPath, { throwIfNoEntry: false });
        }
        catch (error) {
            return { status: "publish_error", error: error instanceof Error ? error.message : String(error) };
        }
        if (stagedStat === undefined) {
            const existing = readJsonResultFile(finalPath, RECORD_MAX_BYTES, expectedRun, true);
            if (existing.readError !== undefined) {
                return { status: "publish_error", error: existing.readError };
            }
            if (existing.result !== null && isValidStagedResultV2(existing.result.data, expectedRun, expectedRole)) {
                return { status: "ok", result: existing.result };
            }
            if (existing.exists) {
                return { status: "publish_error", error: `existing result.json is invalid or unreadable for run '${expectedRun}'` };
            }
        }
        return { status: "absent" };
    }
    try {
        linkSync(stagedPath, finalPath);
        try {
            unlinkSync(stagedPath);
        }
        catch { }
        fsyncDir(runDir);
    }
    catch (error) {
        const code = error?.code;
        if (code === "EEXIST" || code === "ENOENT") {
            return readConcurrentWinner(error);
        }
        if (code === "EXDEV" || code === "ENOTSUP" || code === "EPERM" || code === "EACCES") {
            const existing = readJsonResultFile(finalPath, RECORD_MAX_BYTES, expectedRun);
            if (existing.exists) {
                if (existing.result !== null && isValidStagedResultV2(existing.result.data, expectedRun, expectedRole)) {
                    try {
                        unlinkSync(stagedPath);
                    }
                    catch { }
                    return { status: "ok", result: existing.result };
                }
                return { status: "publish_error", error: `existing result.json is invalid or unreadable for run '${expectedRun}'` };
            }
            try {
                renameSync(stagedPath, finalPath);
                fsyncDir(runDir);
            }
            catch (renameErr) {
                if (renameErr?.code === "ENOENT") {
                    return readConcurrentWinner(renameErr);
                }
                return {
                    status: "publish_error",
                    error: renameErr instanceof Error ? renameErr.message : String(renameErr),
                };
            }
        }
        else {
            return {
                status: "publish_error",
                error: error instanceof Error ? error.message : String(error),
            };
        }
    }
    const published = readJsonResultFile(finalPath, RECORD_MAX_BYTES, expectedRun);
    if (published.result === null || !isValidStagedResultV2(published.result.data, expectedRun, expectedRole)) {
        return { status: "publish_error", error: `could not confirm published result.json for run '${expectedRun}'` };
    }
    return { status: "ok", result: published.result };
}
function readDetachedExpectationForApply(runDir, expectedRun) {
    const detachedMaxBytes = 64 * 1024;
    let fd;
    try {
        fd = openNoFollowSync(join(runDir, "detached.json"), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    }
    catch (error) {
        const code = error?.code;
        if (absent(error))
            return { isDetached: false };
        if (code === "ELOOP")
            throw new Refused(`${runDir}/detached.json must not be a symlink`);
        throw new Refused(`${runDir}/detached.json could not be read: ${text(error)}`);
    }
    let raw = null;
    let readFailure = null;
    let closeError;
    try {
        const st = fstatSync(fd);
        if (st.isFile() && st.size <= detachedMaxBytes) {
            const buf = readFdBounded(fd, detachedMaxBytes);
            raw = buf === null ? null : buf.toString("utf8");
        }
    }
    catch (error) {
        readFailure = text(error);
    }
    finally {
        try {
            closeSync(fd);
        }
        catch (closeErr) {
            closeError = closeErr;
        }
    }
    if (readFailure !== null)
        throw new Refused(`${runDir}/detached.json could not be read: ${readFailure}`);
    if (closeError !== undefined)
        throw new Refused(`${runDir}/detached.json could not be read: ${text(closeError)}`);
    if (raw === null)
        throw new Refused(`${runDir}/detached.json is invalid or mismatched`);
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        throw new Refused(`${runDir}/detached.json is invalid or mismatched`);
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Refused(`${runDir}/detached.json is invalid or mismatched`);
    }
    const obj = parsed;
    if (obj.schema_version !== 1
        || obj.run !== expectedRun
        || typeof obj.role !== "string"
        || !VALID_RESULT_ROLES.has(obj.role)) {
        throw new Refused(`${runDir}/detached.json is invalid or mismatched`);
    }
    return { isDetached: true, role: obj.role };
}
function readRecord(run, opts) {
    const file = join(run, "result.json");
    const expectedRun = basename(run);
    const detachedExp = readDetachedExpectationForApply(run, expectedRun);
    if (detachedExp.isDetached && detachedExp.role !== "worker") {
        throw new Refused(`${run} is a detached '${detachedExp.role}' run, not a worker run`);
    }
    const suffixRole = detachedExp.isDetached ? null : parseTimestampedRunRole(expectedRun);
    if (suffixRole !== null && suffixRole !== "worker") {
        throw new Refused(`${run} is a '${suffixRole}' run, not a worker run`);
    }
    const expectedRole = detachedExp.isDetached ? detachedExp.role : (suffixRole ?? undefined);
    const res = readJsonResultFile(file, RECORD_MAX_BYTES);
    if (res.symlink) {
        throw new Refused(`${file} must not be a symlink`);
    }
    if (res.readError !== undefined) {
        throw new Refused(`${file} could not be read: ${res.readError}`);
    }
    if (!res.exists) {
        const lcRes = readLifecycleDetailed(run);
        if (lcRes.status === "read_error") {
            throw new Refused(`${run}/lifecycle.json could not be read: ${lcRes.error}`);
        }
        const lc = lcRes.status === "ok" ? lcRes.record : null;
        const finalized = lc !== null && lc.state === "finalized";
        const deadActive = opts?.allowUnfinalizedDead === true
            && lc !== null
            && lc.state === "active"
            && !isProcessAliveNonZombie(lc.pid);
        if (finalized || deadActive) {
            const stagedPath = join(run, STAGED_RESULT_FILENAME);
            const stagedRaw = readJsonResultFile(stagedPath, RECORD_MAX_BYTES);
            if (stagedRaw.symlink) {
                throw new Refused(`${stagedPath} must not be a symlink`);
            }
            if (stagedRaw.readError !== undefined) {
                throw new Refused(`${stagedPath} could not be read: ${stagedRaw.readError}`);
            }
            if (!stagedRaw.exists) {
                const existing = readJsonResultFile(file, RECORD_MAX_BYTES, expectedRun);
                if (existing.symlink) {
                    throw new Refused(`${file} must not be a symlink`);
                }
                if (existing.readError !== undefined) {
                    throw new Refused(`${file} could not be read: ${existing.readError}`);
                }
                if (existing.result !== null && isValidStagedResultV2(existing.result.data, expectedRun, expectedRole)) {
                    if (deadActive && opts?.promoteStaged === true) {
                        writeLifecycle(run, "finalized");
                    }
                    return existing.result.data;
                }
            }
            if (stagedRaw.result !== null && isValidStagedResultV2(stagedRaw.result.data, expectedRun, expectedRole)) {
                if (opts?.promoteStaged === true) {
                    const promoted = promoteStagedResultFile(run, expectedRun, expectedRole);
                    if (promoted.status !== "ok") {
                        const detail = promoted.status === "publish_error" ? `: ${promoted.error}` : "";
                        throw new Refused(`${run} could not promote ${STAGED_RESULT_FILENAME} to result.json${detail}`);
                    }
                    if (deadActive) {
                        writeLifecycle(run, "finalized");
                    }
                    return promoted.result.data;
                }
                return stagedRaw.result.data;
            }
        }
        throw new Refused(`${run} has no readable result.json: the run is not complete`);
    }
    if (res.result === null) {
        throw new Refused(`${run} has no readable result.json: the run is not complete`);
    }
    const recordObj = res.result.data;
    if (detachedExp.isDetached) {
        if (recordObj.run !== expectedRun) {
            throw new Refused(`${run}/result.json run '${String(recordObj.run)}' does not match '${expectedRun}'; it is not applied`);
        }
        if (recordObj.role !== detachedExp.role) {
            throw new Refused(`${run}/result.json role '${String(recordObj.role)}' does not match detached role '${detachedExp.role}'; it is not applied`);
        }
    }
    else {
        if (!matchesExpectedRun(recordObj, expectedRun)) {
            throw new Refused(`${run}/result.json run '${String(recordObj.run)}' does not match '${expectedRun}'; it is not applied`);
        }
        if (suffixRole !== null && typeof recordObj.role === "string" && recordObj.role !== suffixRole) {
            throw new Refused(`${run}/result.json role '${String(recordObj.role)}' does not match run role '${suffixRole}'; it is not applied`);
        }
    }
    if (opts?.allowUnfinalizedDead === true) {
        const lcRes = readLifecycleDetailed(run);
        if (lcRes.status === "read_error") {
            throw new Refused(`${run}/lifecycle.json could not be read: ${lcRes.error}`);
        }
        const lc = lcRes.status === "ok" ? lcRes.record : null;
        if (lc !== null
            && lc.state === "active"
            && !isProcessAliveNonZombie(lc.pid)
            && isValidStagedResultV2(recordObj, expectedRun, expectedRole)
            && opts?.promoteStaged === true) {
            writeLifecycle(run, "finalized");
        }
    }
    return recordObj;
}
export function resolveRun(stateDir, arg, cwd) {
    const runs = stateChild(stateDir, "runs");
    let realRuns;
    try {
        realRuns = realpathSync.native(runs);
    }
    catch {
        throw new Refused(`${runs} does not exist`);
    }
    if (arg === "")
        throw new Refused("no run given");
    const isPathArg = arg.includes("/") || (IS_WIN32 && (arg.includes("\\") || isAbsolute(arg)));
    const given = isPathArg ? resolve(cwd, arg) : join(realRuns, arg);
    let real;
    try {
        real = realpathSync.native(given);
    }
    catch {
        throw new Refused(`no run ${arg}`);
    }
    if (foldPath(dirname(real)) !== foldPath(realRuns) || !lstatSync(real).isDirectory())
        throw new Refused(`${arg} is not a run folder in ${runs}`);
    return real;
}
function changes(gitDir, base, work) {
    const fields = must(gitDir, ["diff-tree", "-r", "-z", "--no-renames", base, work]).toString("utf8").split("\0");
    const out = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
        const head = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [AMDT]$/.exec(fields[i] ?? "");
        const path = fields[i + 1] ?? "";
        if (head === null)
            throw new Refused("the run's trees could not be read");
        const side = (mode, oid) => (mode === "000000" ? null : { mode, oid });
        out.push({ path, before: side(head[1] ?? "", head[3] ?? ""), after: side(head[2] ?? "", head[4] ?? "") });
    }
    return out;
}
function unsafe(path) {
    return path.includes("\0") || path.split("/").some((part) => part === "" || part === "." || part === "..");
}
function insideGit(path) {
    return path.split("/").some((part) => fold(part) === ".git");
}
function readNoFollow(abs) {
    const fd = openNoFollowSync(abs, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
        if (!fstatSync(fd).isFile())
            throw new Refused(`${abs} is no longer a regular file`);
        const parts = [];
        const chunk = Buffer.alloc(READ_CHUNK_BYTES);
        for (;;) {
            const n = readSync(fd, chunk, 0, chunk.length, null);
            if (n === 0)
                break;
            parts.push(Buffer.from(chunk.subarray(0, n)));
        }
        return Buffer.concat(parts);
    }
    finally {
        closeSync(fd);
    }
}
function current(target, path, hash, names) {
    const parts = path.split("/");
    let abs = target;
    for (const [i, part] of parts.entries()) {
        const parent = abs;
        abs = join(abs, part);
        const stat = lstatSync(abs, { throwIfNoEntry: false });
        if (stat === undefined)
            return { kind: "none" };
        if (!hasExactName(names, parent, part))
            return { kind: "other" };
        if (i < parts.length - 1) {
            if (stat.isSymbolicLink() || !stat.isDirectory())
                return { kind: "blocked" };
        }
        else if (stat.isSymbolicLink()) {
            return { kind: "blob", mode: "120000", oid: hash(readlinkSync(abs, { encoding: "buffer" })) };
        }
        else if (stat.isFile()) {
            return { kind: "blob", mode: IS_WIN32 ? "100644" : (stat.mode & 0o100 ? "100755" : "100644"), oid: hash(readNoFollow(abs)) };
        }
    }
    return { kind: "other" };
}
function inNewRepository(target, path) {
    const parts = path.split("/").slice(0, -1);
    let dir = target;
    for (const part of parts) {
        dir = join(dir, part);
        const stat = lstatSync(dir, { throwIfNoEntry: false });
        if (stat === undefined || !stat.isDirectory())
            return false;
        if (hasGitEntry(dir))
            return true;
    }
    return false;
}
function preflight(run, target, allowFlagged, allowVerifyDirty) {
    const record = readRecord(run, { promoteStaged: true, allowUnfinalizedDead: true });
    if (record.schema_version !== 2) {
        throw new Refused(`${run} uses legacy result schema (schema_version !== 2); re-run worker with v3/P1b to apply`);
    }
    for (const required of ["role", "execution", "verdict", "sweep_ok", "outcome", "verify", "verify_changes"]) {
        if (!Object.hasOwn(record, required)) {
            throw new Refused(`${run}/result.json is missing required v2 field '${required}'`);
        }
    }
    const lcRes = readLifecycleDetailed(run);
    if (lcRes.status === "read_error") {
        throw new Refused(`${run}/lifecycle.json could not be read: ${lcRes.error}`);
    }
    const lc = lcRes.status === "ok" ? lcRes.record : null;
    if (lc !== null && lc.state === "applied") {
        throw new Refused(`${run} was applied already (lifecycle.json state is 'applied')`);
    }
    if (lc === null || lc.state !== "finalized") {
        throw new Refused(`${run} lifecycle state is '${lc?.state ?? "missing/corrupt"}' (expected 'finalized'); it is not applied`);
    }
    if (record.role !== "worker") {
        throw new Refused(`${run} is not a worker run (role=${String(record.role ?? "")})`);
    }
    if (record.execution !== "completed") {
        throw new Refused(`the run ended with execution=${String(record.execution ?? "unknown")} (${typeof record.outcome === "string" ? record.outcome : "unknown"}); it is not applied`);
    }
    if (record.verdict !== "DONE") {
        throw new Refused(`the worker verdict is ${String(record.verdict ?? "null")} (only DONE can be applied); it is not applied`);
    }
    if (record.sweep_ok !== true) {
        throw new Refused("the run's process sweep did not confirm clean termination (sweep_ok !== true); it is not applied");
    }
    const verifyField = record.verify;
    const verifyChanges = record.verify_changes;
    let verifyPatch;
    if (verifyField === null) {
        if (verifyChanges !== null || record.outcome !== "CLEAN_RESULT") {
            throw new Refused(`inconsistent verify state for outcome=${String(record.outcome ?? "")}; it is not applied`);
        }
    }
    else if (typeof verifyField === "object" && !Array.isArray(verifyField)) {
        const vExit = verifyField.exit;
        if (vExit !== 0) {
            throw new Refused(`--verify failed (exit=${String(vExit ?? "")}); it is not applied`);
        }
        if (verifyChanges === null || typeof verifyChanges !== "object" || Array.isArray(verifyChanges)) {
            throw new Refused("verify_changes is missing for a verified run; it is not applied");
        }
        const vc = verifyChanges;
        if (vc.state !== "ok") {
            throw new Refused(`verify_changes failed (${typeof vc.error === "string" ? vc.error : String(vc.state ?? "unknown")}); it is not applied`);
        }
        if (vc.dirty === false) {
            if (record.outcome !== "CLEAN_RESULT") {
                throw new Refused(`inconsistent outcome=${String(record.outcome ?? "")} with clean verify_changes; it is not applied`);
            }
        }
        else if (vc.dirty === true) {
            if (record.outcome !== "VERIFY_DIRTY") {
                throw new Refused(`inconsistent outcome=${String(record.outcome ?? "")} with dirty verify_changes; it is not applied`);
            }
            if (!allowVerifyDirty) {
                const diffHint = typeof vc.diff_path === "string" ? ` (see ${vc.diff_path})` : "";
                throw new Refused(`--verify modified the copy (VERIFY_DIRTY)${diffHint}; inspect verify.patch or pass --allow-verify-dirty to apply patch A only`);
            }
            verifyPatch = typeof vc.diff_path === "string" ? vc.diff_path : undefined;
        }
        else {
            throw new Refused("verify_changes.dirty is invalid; it is not applied");
        }
    }
    else {
        throw new Refused("result.json has malformed verify field; it is not applied");
    }
    const valid = validateWorkerResultV2(record);
    if (!valid.ok) {
        throw new Refused(`${run}/result.json is inconsistent: ${valid.reason}; it is not applied`);
    }
    const canonicalRun = realpathSync.native(run);
    const patchFile = join(canonicalRun, "change.patch");
    if (valid.record.patch !== patchFile) {
        throw new Refused(`${run}/result.json patch path does not match ${patchFile}; it is not applied`);
    }
    const patchStat = lstatSync(patchFile, { throwIfNoEntry: false });
    if (patchStat === undefined || !patchStat.isFile()) {
        throw new Refused(`${patchFile} is missing or not a regular file`);
    }
    if (record.verify !== null && typeof record.verify === "object" && !Array.isArray(record.verify)) {
        const verifyLog = join(canonicalRun, "worker.verify");
        if (record.verify.log !== verifyLog) {
            throw new Refused(`${run}/result.json verify.log does not match ${verifyLog}; it is not applied`);
        }
    }
    if (verifyPatch !== undefined) {
        const verifyPatchFile = join(canonicalRun, "verify.patch");
        if (verifyPatch !== verifyPatchFile) {
            throw new Refused(`${run}/result.json verify_changes.diff_path does not match ${verifyPatchFile}; it is not applied`);
        }
        const vpStat = lstatSync(verifyPatchFile, { throwIfNoEntry: false });
        if (vpStat === undefined || !vpStat.isFile()) {
            throw new Refused(`${verifyPatchFile} is missing or not a regular file`);
        }
        if (vpStat.dev === patchStat.dev && vpStat.ino === patchStat.ino) {
            throw new Refused(`${run}/result.json verify_changes.diff_path aliases change.patch; it is not applied`);
        }
    }
    const { patch_sha256: recorded, base_tree: base, work_tree: work, changed_files: listed } = record;
    if (typeof recorded !== "string" || typeof base !== "string" || typeof work !== "string" || !OID.test(base) || !OID.test(work) || !Array.isArray(listed)) {
        throw new Refused(`${run} is not complete: its capture failed or was not recorded`);
    }
    for (const name of ["base", "work"]) {
        if (!lstatSync(join(run, name), { throwIfNoEntry: false })?.isDirectory())
            throw new Refused(`${run} was applied already, or is not complete: ${name}/ is missing`);
    }
    if (sha256(readNoFollow(patchFile)) !== recorded) {
        throw new Refused(`${patchFile} does not match the sha256 recorded for the run`);
    }
    const gitDir = join(run, "private.git");
    if (sha256(must(gitDir, [...DIFF, base, work])) !== recorded)
        throw new Refused("the run's private.git does not hold the patch it recorded (sha256 differs)");
    const all = changes(gitDir, base, work);
    const paths = all.map((change) => change.path);
    if (JSON.stringify([...paths].sort()) !== JSON.stringify([...listed].sort()))
        throw new Refused("the run's changed_files do not match its patch");
    const targetStat = lstatSync(target, { throwIfNoEntry: false });
    if (!targetStat?.isDirectory() || realpathSync.native(target) !== resolve(target))
        throw new Refused(`${target}, the folder the run copied, is no longer a folder at that path`);
    const refuse = (what, found) => {
        if (found.length > 0)
            throw new Refused(`${what}: ${found.join(", ")}`);
    };
    refuse("unsafe paths are never applied", paths.filter(unsafe));
    refuse("paths in .git are never applied", paths.filter(insideGit));
    refuse("not a file or a link", all.filter((c) => [c.before, c.after].some((side) => side !== null && (!MODES.has(side.mode) || !OID.test(side.oid)))).map((c) => c.path));
    const prefixes = (path) => path.split("/").slice(0, -1).map((_, i, parts) => fold(parts.slice(0, i + 1).join("/")));
    const files = new Set(paths.map(fold));
    const folders = new Set(paths.flatMap(prefixes));
    const swapped = all.filter((c) => c.after !== null && (folders.has(fold(c.path)) || prefixes(c.path).some((prefix) => files.has(prefix))));
    refuse("a file and a folder swap places, apply these by hand", swapped.map((c) => c.path));
    const folded = new Map();
    for (const path of paths)
        folded.set(fold(path), [...(folded.get(fold(path)) ?? []), path]);
    const dirSpellings = new Map();
    for (const path of paths) {
        const parts = path.split("/").slice(0, -1);
        for (let i = 0; i < parts.length; i += 1) {
            const rawPrefix = parts.slice(0, i + 1).join("/");
            const key = fold(rawPrefix);
            const set = dirSpellings.get(key) ?? new Set();
            set.add(rawPrefix);
            dirSpellings.set(key, set);
        }
    }
    const dirCollisions = [...dirSpellings.values()].filter((same) => same.size > 1).flatMap((same) => [...same]);
    refuse("names that differ only in case or Unicode form, apply these by hand", [
        ...[...folded.values()].filter((same) => same.length > 1).flat(),
        ...dirCollisions,
    ]);
    const format = must(gitDir, ["rev-parse", "--show-object-format"]).toString("utf8").trim() === "sha256" ? "sha256" : "sha1";
    const hash = (bytes) => createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    const changed = [];
    const blocked = [];
    const names = new Map();
    for (const change of all) {
        const now = current(target, change.path, hash, names);
        if (now.kind === "blocked")
            blocked.push(change.path);
        else if (change.before === null ? now.kind !== "none" : now.kind !== "blob" || now.mode !== change.before.mode || now.oid !== change.before.oid)
            changed.push(change.path);
    }
    refuse("a folder on the way is now a link or a file", blocked);
    refuse("now inside a repository of its own", paths.filter((path) => inNewRepository(target, path)));
    refuse("changed since the run", changed);
    const writes = all.filter((change) => change.after !== null);
    const blobs = readBlobs(gitDir, writes.map((change) => change.after?.oid ?? ""), hash);
    const links = writes.filter((c) => c.after?.mode === "120000").map((c) => [c.path, blobs.get(c.after?.oid ?? "") ?? Buffer.alloc(0)]);
    refuse("links with an empty target or a NUL byte", links.filter(([, bytes]) => bytes.length === 0 || bytes.includes(0)).map(([path]) => path));
    const linkRisks = new Map(links.map(([path, bytes]) => [path, linkRisk(path, bytes)]));
    refuse("links targeting .git are never applied", [...linkRisks].filter(([, risk]) => risk === "refuse").map(([path]) => path));
    const hidden = new Set(unreadable(gitDir, base, work, new Map(writes.map((c) => [c.path, blobs.get(c.after?.oid ?? "") ?? Buffer.alloc(0)]))));
    if (!allowFlagged)
        refuse("flagged paths, applied only with --allow-flagged", paths.filter((path) => isFlagged(path) || hidden.has(path) || (linkRisks.get(path) ?? "ok") !== "ok"));
    return { writes, deletes: all.filter((change) => change.after === null), blobs, hash, verifyPatch };
}
class ApplyGuard {
    rootReal;
    rootPin;
    pinned = new Map();
    constructor(target) {
        const real = realpathSync.native(target);
        const st = lstatSync(real, { bigint: true });
        if (st.isSymbolicLink() || !st.isDirectory()) {
            throw new Error(`${target} is no longer a directory`);
        }
        this.rootReal = real;
        this.rootPin = { dev: st.dev, ino: st.ino };
        this.pinned.set(real, this.rootPin);
    }
    checkPin(dir, label) {
        const st = lstatSync(dir, { bigint: true });
        if (st.isSymbolicLink() || !st.isDirectory()) {
            throw new Error(`${label} is a link or not a folder`);
        }
        const prev = this.pinned.get(dir);
        if (prev !== undefined) {
            if (prev.dev !== st.dev || prev.ino !== st.ino) {
                throw new Error(`${label} changed during apply (possible ancestor swap)`);
            }
            return prev;
        }
        const pin = { dev: st.dev, ino: st.ino };
        this.pinned.set(dir, pin);
        return pin;
    }
    verifyChain(parts, expectedDirPin) {
        const rootSt = lstatSync(this.rootReal, { bigint: true });
        if (rootSt.isSymbolicLink()
            || !rootSt.isDirectory()
            || rootSt.dev !== this.rootPin.dev
            || rootSt.ino !== this.rootPin.ino) {
            throw new Error(`target root ${this.rootReal} changed during apply`);
        }
        let dir = this.rootReal;
        for (let i = 0; i < parts.length; i += 1) {
            dir = join(dir, parts[i]);
            this.checkPin(dir, parts.slice(0, i + 1).join("/"));
        }
        const realDir = realpathSync.native(dir);
        if (foldPath(realDir) !== foldPath(dir)) {
            throw new Error(`resolved directory ${realDir} diverges from pinned ancestor ${dir}`);
        }
        const foldedReal = foldPath(realDir);
        const foldedRoot = foldPath(this.rootReal);
        const rootPrefix = foldedRoot.endsWith(sep) ? foldedRoot : `${foldedRoot}${sep}`;
        if (foldedReal !== foldedRoot && !foldedReal.startsWith(rootPrefix)) {
            throw new Error(`resolved directory ${realDir} escapes target root ${this.rootReal}`);
        }
        const finalSt = lstatSync(dir, { bigint: true });
        if (finalSt.isSymbolicLink() || !finalSt.isDirectory()) {
            throw new Error(`${dir} is a link or not a folder`);
        }
        const pinnedDir = this.pinned.get(dir);
        if (pinnedDir !== undefined && (finalSt.dev !== pinnedDir.dev || finalSt.ino !== pinnedDir.ino)) {
            throw new Error(`target directory ${dir} changed during apply (possible ancestor swap)`);
        }
        if (expectedDirPin !== undefined && (finalSt.dev !== expectedDirPin.dev || finalSt.ino !== expectedDirPin.ino)) {
            throw new Error(`target directory ${dir} changed during apply (possible ancestor swap)`);
        }
        return dir;
    }
    isChainIntact(parts, expectedDirPin) {
        try {
            this.verifyChain(parts, expectedDirPin);
            return true;
        }
        catch {
            return false;
        }
    }
    pinExistingAncestors(relPath) {
        const parts = relPath.split("/").slice(0, -1);
        let dir = this.rootReal;
        for (let i = 0; i < parts.length; i += 1) {
            dir = join(dir, parts[i]);
            const st = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
            if (st === undefined)
                break;
            const label = parts.slice(0, i + 1).join("/");
            if (st.isSymbolicLink() || !st.isDirectory()) {
                throw new Error(`${label} is a link or not a folder`);
            }
            const prev = this.pinned.get(dir);
            if (prev !== undefined && (prev.dev !== st.dev || prev.ino !== st.ino)) {
                throw new Error(`${label} changed during apply`);
            }
            this.pinned.set(dir, { dev: st.dev, ino: st.ino });
        }
    }
    withPinnedDir(relPath, create, written, fn) {
        const segs = relPath.split("/");
        const leaf = segs[segs.length - 1] ?? "";
        const parts = segs.slice(0, -1);
        const origCwd = process.cwd();
        let shortTmp = null;
        let shortLink = null;
        const targetDirPath = parts.length === 0 ? this.rootReal : join(this.rootReal, ...parts);
        try {
            this.verifyChain([]);
            if (IS_WIN32 && targetDirPath.length >= 240) {
                const rootSt = lstatSync(this.rootReal, { bigint: true });
                if (rootSt.isSymbolicLink() || !rootSt.isDirectory() || rootSt.dev !== this.rootPin.dev || rootSt.ino !== this.rootPin.ino) {
                    throw new Error(`target root ${this.rootReal} changed during apply`);
                }
                let curAbs = this.rootReal;
                let curPin = this.rootPin;
                for (let i = 0; i < parts.length; i += 1) {
                    const seg = parts[i];
                    const prefixParts = parts.slice(0, i);
                    const label = parts.slice(0, i + 1).join("/");
                    const nextAbs = join(curAbs, seg);
                    let st = lstatSync(nextAbs, { bigint: true, throwIfNoEntry: false });
                    if (st === undefined) {
                        if (!create)
                            return null;
                        this.verifyChain(prefixParts, curPin);
                        mkdirSync(nextAbs);
                        written.push(`${label}/`);
                        st = lstatSync(nextAbs, { bigint: true });
                        if (st.isSymbolicLink() || !st.isDirectory()) {
                            throw new Error(`${label} is a link or not a folder`);
                        }
                        this.verifyChain(prefixParts, curPin);
                        this.pinned.set(nextAbs, { dev: st.dev, ino: st.ino });
                    }
                    else {
                        if (st.isSymbolicLink() || !st.isDirectory()) {
                            throw new Error(`${label} is a link or not a folder`);
                        }
                        const prev = this.pinned.get(nextAbs);
                        if (prev !== undefined && (prev.dev !== st.dev || prev.ino !== st.ino)) {
                            throw new Error(`${label} changed during apply (possible ancestor swap)`);
                        }
                        if (prev === undefined) {
                            this.pinned.set(nextAbs, { dev: st.dev, ino: st.ino });
                        }
                    }
                    const expectedPin = this.pinned.get(nextAbs);
                    const segSt = lstatSync(nextAbs, { bigint: true });
                    if (segSt.isSymbolicLink() || !segSt.isDirectory() || segSt.dev !== expectedPin.dev || segSt.ino !== expectedPin.ino) {
                        throw new Error(`${label} changed during apply (possible ancestor swap)`);
                    }
                    curAbs = nextAbs;
                    curPin = expectedPin;
                }
                if (/^\\\\/.test(this.rootReal)) {
                    const pinnedReal = realpathSync.native(curAbs);
                    const foldedPinned = foldPath(pinnedReal);
                    const foldedRoot = foldPath(this.rootReal);
                    const rootPrefix = foldedRoot.endsWith(sep) ? foldedRoot : `${foldedRoot}${sep}`;
                    if (foldedPinned !== foldPath(curAbs) || (foldedPinned !== foldedRoot && !foldedPinned.startsWith(rootPrefix))) {
                        throw new Error(`pinned directory ${pinnedReal} diverges from ${curAbs} (possible ancestor swap)`);
                    }
                    this.verifyChain(parts, curPin);
                    return fn({ dir: curAbs, parts, dirPin: curPin, leaf, isRoot: parts.length === 0, noChdir: true });
                }
                shortTmp = mkdtempSync(join(tmpdir(), "ds-apply-"));
                shortLink = join(shortTmp, "d");
                symlinkSync(curAbs, shortLink, "junction");
                process.chdir(shortLink);
                const dotStat = statSync(".", { bigint: true });
                if (!dotStat.isDirectory() || dotStat.dev !== curPin.dev || dotStat.ino !== curPin.ino) {
                    throw new Error(`target directory ${curAbs} changed during chdir`);
                }
                const pinnedReal = realpathSync.native(".");
                const foldedPinned = foldPath(pinnedReal);
                const foldedRoot = foldPath(this.rootReal);
                const rootPrefix = foldedRoot.endsWith(sep) ? foldedRoot : `${foldedRoot}${sep}`;
                if (foldedPinned !== foldPath(curAbs) || (foldedPinned !== foldedRoot && !foldedPinned.startsWith(rootPrefix))) {
                    throw new Error(`pinned directory ${pinnedReal} diverges from ${curAbs} (possible ancestor swap)`);
                }
                this.verifyChain(parts, curPin);
                return fn({ dir: curAbs, parts, dirPin: curPin, leaf, isRoot: parts.length === 0, noChdir: false });
            }
            if (IS_WIN32) {
                const rootSt = lstatSync(this.rootReal, { bigint: true });
                if (rootSt.isSymbolicLink() || !rootSt.isDirectory() || rootSt.dev !== this.rootPin.dev || rootSt.ino !== this.rootPin.ino) {
                    throw new Error(`target root ${this.rootReal} changed during apply`);
                }
                process.chdir(this.rootReal);
            }
            else {
                const rootFd = openSync(this.rootReal, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
                let rootFdStat;
                try {
                    rootFdStat = fstatSync(rootFd, { bigint: true });
                    if (!rootFdStat.isDirectory() || rootFdStat.dev !== this.rootPin.dev || rootFdStat.ino !== this.rootPin.ino) {
                        throw new Error(`target root ${this.rootReal} changed during apply`);
                    }
                    process.chdir(this.rootReal);
                }
                finally {
                    closeSync(rootFd);
                }
            }
            const cwdRootStat = lstatSync(".", { bigint: true });
            if (!cwdRootStat.isDirectory() || cwdRootStat.dev !== this.rootPin.dev || cwdRootStat.ino !== this.rootPin.ino) {
                throw new Error(`target root ${this.rootReal} changed during chdir`);
            }
            if (foldPath(realpathSync.native(".")) !== foldPath(this.rootReal)) {
                throw new Error(`target root ${this.rootReal} diverged during chdir`);
            }
            let curAbs = this.rootReal;
            let curPin = this.rootPin;
            for (let i = 0; i < parts.length; i += 1) {
                const seg = parts[i];
                const prefixParts = parts.slice(0, i);
                const label = parts.slice(0, i + 1).join("/");
                const nextAbs = join(curAbs, seg);
                let st = lstatSync(seg, { bigint: true, throwIfNoEntry: false });
                if (st === undefined) {
                    if (!create)
                        return null;
                    this.verifyChain(prefixParts, curPin);
                    mkdirSync(seg);
                    written.push(`${label}/`);
                    st = lstatSync(seg, { bigint: true });
                    if (st.isSymbolicLink() || !st.isDirectory()) {
                        throw new Error(`${label} is a link or not a folder`);
                    }
                    this.verifyChain(prefixParts, curPin);
                    this.pinned.set(nextAbs, { dev: st.dev, ino: st.ino });
                }
                else {
                    if (st.isSymbolicLink() || !st.isDirectory()) {
                        throw new Error(`${label} is a link or not a folder`);
                    }
                    const prev = this.pinned.get(nextAbs);
                    if (prev !== undefined && (prev.dev !== st.dev || prev.ino !== st.ino)) {
                        throw new Error(`${label} changed during apply (possible ancestor swap)`);
                    }
                    if (prev === undefined) {
                        this.pinned.set(nextAbs, { dev: st.dev, ino: st.ino });
                    }
                }
                const expectedPin = this.pinned.get(nextAbs);
                let segFdStat;
                if (IS_WIN32) {
                    segFdStat = lstatSync(seg, { bigint: true });
                    if (segFdStat.isSymbolicLink() || !segFdStat.isDirectory() || segFdStat.dev !== expectedPin.dev || segFdStat.ino !== expectedPin.ino) {
                        throw new Error(`${label} changed during apply (possible ancestor swap)`);
                    }
                    process.chdir(seg);
                }
                else {
                    const segFd = openSync(seg, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
                    try {
                        segFdStat = fstatSync(segFd, { bigint: true });
                        if (!segFdStat.isDirectory() || segFdStat.dev !== expectedPin.dev || segFdStat.ino !== expectedPin.ino) {
                            throw new Error(`${label} changed during apply (possible ancestor swap)`);
                        }
                        process.chdir(seg);
                    }
                    finally {
                        closeSync(segFd);
                    }
                }
                const dotStat = lstatSync(".", { bigint: true });
                if (!dotStat.isDirectory() || dotStat.dev !== segFdStat.dev || dotStat.ino !== segFdStat.ino) {
                    throw new Error(`${label} changed during chdir (possible ancestor swap)`);
                }
                curAbs = nextAbs;
                curPin = expectedPin;
            }
            const pinnedReal = realpathSync.native(".");
            const foldedPinned = foldPath(pinnedReal);
            const foldedRoot = foldPath(this.rootReal);
            const rootPrefix = foldedRoot.endsWith(sep) ? foldedRoot : `${foldedRoot}${sep}`;
            if (foldedPinned !== foldPath(curAbs) || (foldedPinned !== foldedRoot && !foldedPinned.startsWith(rootPrefix))) {
                throw new Error(`pinned directory ${pinnedReal} diverges from ${curAbs} (possible ancestor swap)`);
            }
            this.verifyChain(parts, curPin);
            return fn({ dir: curAbs, parts, dirPin: curPin, leaf, isRoot: parts.length === 0, noChdir: false });
        }
        finally {
            try {
                process.chdir(origCwd);
            }
            catch {
                // Best-effort restore if origCwd disappeared externally.
            }
            if (shortLink !== null) {
                try {
                    rmdirSync(shortLink);
                }
                catch { }
            }
            if (shortTmp !== null) {
                try {
                    rmdirSync(shortTmp);
                }
                catch { }
            }
        }
    }
}
function sameNode(a, b) {
    return a.dev === b.dev && a.ino === b.ino;
}
function sameLeafStat(a, b) {
    return a.dev === b.dev
        && a.ino === b.ino
        && a.size === b.size
        && a.ctimeNs === b.ctimeNs
        && a.mtimeNs === b.mtimeNs
        && a.mode === b.mode;
}
function cleanupTempSafe(tempTarget, tempPin, guard, parts, dirPin) {
    if (tempPin !== null) {
        try {
            const cur = lstatSync(tempTarget, { bigint: true });
            if (sameNode(cur, tempPin)) {
                unlinkSync(tempTarget);
            }
        }
        catch {
            // ignore if already gone or inaccessible
        }
        return;
    }
    if (guard.isChainIntact(parts, dirPin)) {
        rmSync(tempTarget, { force: true });
    }
}
function verifyLeafBefore(finalTarget, relPath, before, hash, op) {
    const st = lstatSync(finalTarget, { bigint: true, throwIfNoEntry: false });
    if (before === null) {
        if (st !== undefined) {
            throw new Error(`${relPath} changed during apply (created after preflight)`);
        }
        return { existingStat: null };
    }
    if (st === undefined) {
        throw new Error(`${relPath} changed during apply (missing before ${op})`);
    }
    if (st.isDirectory()) {
        throw new Error(`${relPath} is a folder`);
    }
    if (before.mode === "120000") {
        if (!st.isSymbolicLink()) {
            throw new Error(`${relPath} changed during apply (expected symlink before ${op})`);
        }
        const linkBody = readlinkSync(finalTarget, { encoding: "buffer" });
        if (hash(linkBody) !== before.oid) {
            throw new Error(`${relPath} changed during apply (symlink target drifted)`);
        }
        const postLink = lstatSync(finalTarget, { bigint: true, throwIfNoEntry: false });
        if (postLink === undefined || !postLink.isSymbolicLink() || !sameLeafStat(postLink, st)) {
            throw new Error(`${relPath} changed during apply (symlink replaced during verification)`);
        }
        return { existingStat: st };
    }
    if (!st.isFile()) {
        throw new Error(`${relPath} changed during apply (no longer a regular file)`);
    }
    let fd;
    try {
        fd = openNoFollowSync(finalTarget, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    }
    catch (error) {
        const code = error?.code;
        if (code === "ENOENT" || code === "ELOOP") {
            throw new Error(`${relPath} changed during apply (${code === "ELOOP" ? "replaced by symlink" : "disappeared"})`);
        }
        throw error;
    }
    let fdStat;
    let content;
    try {
        fdStat = fstatSync(fd, { bigint: true });
        if (!fdStat.isFile()) {
            throw new Error(`${relPath} changed during apply (no longer a regular file)`);
        }
        if (!sameNode(fdStat, st)) {
            throw new Error(`${relPath} changed during apply (inode changed)`);
        }
        const actualMode = IS_WIN32 ? "100644" : (Number(fdStat.mode) & 0o100 ? "100755" : "100644");
        if (!IS_WIN32 && actualMode !== before.mode) {
            throw new Error(`${relPath} changed during apply (mode drifted: expected ${before.mode}, got ${actualMode})`);
        }
        const parts = [];
        const chunk = Buffer.alloc(READ_CHUNK_BYTES);
        for (;;) {
            const n = readSync(fd, chunk, 0, chunk.length, null);
            if (n === 0)
                break;
            parts.push(Buffer.from(chunk.subarray(0, n)));
        }
        content = Buffer.concat(parts);
        const postFdStat = fstatSync(fd, { bigint: true });
        if (!postFdStat.isFile() || !sameLeafStat(postFdStat, fdStat)) {
            throw new Error(`${relPath} changed during apply (file modified while hashing)`);
        }
    }
    finally {
        closeSync(fd);
    }
    if (hash(content) !== before.oid) {
        throw new Error(`${relPath} changed during apply (content drifted)`);
    }
    const postPathStat = lstatSync(finalTarget, { bigint: true, throwIfNoEntry: false });
    if (postPathStat === undefined || !postPathStat.isFile() || !sameLeafStat(postPathStat, fdStat)) {
        throw new Error(`${relPath} changed during apply (replaced during verification)`);
    }
    return { existingStat: fdStat };
}
function sameRescuedLeafStat(a, b) {
    // renameSync updates st_ctime on POSIX, so post-move verification checks
    // dev, ino, size, mtimeNs, mode plus a full content re-hash against before.oid.
    return a.dev === b.dev
        && a.ino === b.ino
        && a.size === b.size
        && a.mtimeNs === b.mtimeNs
        && a.mode === b.mode;
}
function restoreRescueLeaf(rescueTarget, finalTarget, isSymlink) {
    try {
        if (isSymlink) {
            symlinkSync(readlinkSync(rescueTarget, { encoding: "buffer" }), finalTarget);
            try {
                unlinkSync(rescueTarget);
            }
            catch { }
            return true;
        }
        try {
            linkSync(rescueTarget, finalTarget);
            try {
                unlinkSync(rescueTarget);
            }
            catch { }
            return true;
        }
        catch (error) {
            const code = error?.code;
            if (IS_WIN32 && (code === "ENOTSUP" || code === "ENOSYS" || code === "EPERM" || code === "EACCES")) {
                copyFileSync(rescueTarget, finalTarget, constants.COPYFILE_EXCL);
                try {
                    unlinkSync(rescueTarget);
                }
                catch { }
                return true;
            }
            throw error;
        }
    }
    catch {
        return false;
    }
}
function truncateUtf8Bytes(input, maxBytes) {
    let out = "";
    let bytes = 0;
    for (const ch of input) {
        const chBytes = Buffer.byteLength(ch, "utf8");
        if (bytes + chBytes > maxBytes)
            break;
        out += ch;
        bytes += chBytes;
    }
    return out;
}
function archiveOrUnlinkRescue(rescueTarget, expectedStat, relPath, isSymlink, rescueDir, onMutated) {
    try {
        const cur = lstatSync(rescueTarget, { bigint: true, throwIfNoEntry: false });
        if (cur === undefined || cur.isDirectory() || !sameRescuedLeafStat(cur, expectedStat)) {
            onMutated();
            return { ok: false, error: "rescue file changed during apply" };
        }
        if (isSymlink) {
            unlinkSync(rescueTarget);
            return { ok: true };
        }
        mkdirSync(rescueDir, { recursive: true, mode: 0o700 });
        try {
            chmodSync(rescueDir, 0o700);
        }
        catch { }
        const id = randomBytes(8).toString("hex");
        const base = basename(relPath);
        const safeBase = Buffer.byteLength(base, "utf8") <= 96
            ? base
            : `${sha256(Buffer.from(relPath, "utf8")).slice(0, 12)}-${truncateUtf8Bytes(base, 80)}`;
        const destBackup = join(rescueDir, safeBase.length > 0 ? `${id}-${safeBase}` : id);
        try {
            renameWithWinRetry(rescueTarget, destBackup);
            return { ok: true };
        }
        catch (error) {
            if (error.code !== "EXDEV") {
                onMutated();
                return { ok: false, error: `rescue archive failed (${text(error)})` };
            }
            let srcFd = null;
            let dstFd = null;
            let tmpBackup = null;
            try {
                srcFd = openNoFollowSync(rescueTarget, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
                const srcSt = fstatSync(srcFd, { bigint: true });
                if (!srcSt.isFile() || !sameRescuedLeafStat(srcSt, expectedStat)) {
                    throw new Error("rescue file changed during apply");
                }
                const candidateTmp = join(rescueDir, `.tmp-${randomBytes(8).toString("hex")}`);
                dstFd = openNoFollowSync(candidateTmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
                tmpBackup = candidateTmp;
                if (!IS_WIN32)
                    fchmodSync(dstFd, 0o600);
                const chunk = Buffer.alloc(READ_CHUNK_BYTES);
                let copiedBytes = 0n;
                let n = readSync(srcFd, chunk, 0, chunk.length, null);
                while (n > 0) {
                    writeFileSync(dstFd, chunk.subarray(0, n));
                    copiedBytes += BigInt(n);
                    n = readSync(srcFd, chunk, 0, chunk.length, null);
                }
                fsyncSync(dstFd);
                const d = dstFd;
                dstFd = null;
                closeSync(d);
                const postSrcSt = fstatSync(srcFd, { bigint: true });
                if (!postSrcSt.isFile() || !sameRescuedLeafStat(postSrcSt, expectedStat) || copiedBytes !== srcSt.size) {
                    throw new Error("rescue file changed during apply");
                }
                const s = srcFd;
                srcFd = null;
                closeSync(s);
                renameWithWinRetry(tmpBackup, destBackup);
                tmpBackup = null;
                fsyncDir(rescueDir);
                const preUnlink = lstatSync(rescueTarget, { bigint: true, throwIfNoEntry: false });
                if (preUnlink === undefined || preUnlink.isDirectory() || !sameRescuedLeafStat(preUnlink, expectedStat)) {
                    throw new Error("rescue file changed during apply");
                }
                unlinkWithWinRetry(rescueTarget);
                return { ok: true };
            }
            catch (error) {
                if (dstFd !== null)
                    try {
                        closeSync(dstFd);
                    }
                    catch { }
                if (srcFd !== null)
                    try {
                        closeSync(srcFd);
                    }
                    catch { }
                if (tmpBackup !== null)
                    try {
                        unlinkSync(tmpBackup);
                    }
                    catch { }
                onMutated();
                return { ok: false, error: `rescue archive failed (${text(error)})` };
            }
        }
    }
    catch (error) {
        onMutated();
        return { ok: false, error: `rescue archive failed (${text(error)})` };
    }
}
function moveLeafToRescue(finalTarget, rescueTarget, relPath, before, existingStat, hash, op, onMutated) {
    const recheck = lstatSync(finalTarget, { bigint: true, throwIfNoEntry: false });
    if (recheck === undefined || recheck.isDirectory() || !sameLeafStat(recheck, existingStat)) {
        throw new Error(`${relPath} changed before ${op === "write" ? "rename" : "unlink"} (possible concurrent edit or ancestor swap)`);
    }
    const placeholderFd = openNoFollowSync(rescueTarget, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    let placeholderPin = null;
    try {
        const pSt = fstatSync(placeholderFd, { bigint: true });
        placeholderPin = { dev: pSt.dev, ino: pSt.ino };
        closeSync(placeholderFd);
    }
    catch (error) {
        try {
            closeSync(placeholderFd);
        }
        catch { }
        let cleaned = false;
        try {
            const cur = lstatSync(rescueTarget, { bigint: true, throwIfNoEntry: false });
            if (placeholderPin !== null) {
                if (cur !== undefined && sameNode(cur, placeholderPin)) {
                    unlinkWithWinRetry(rescueTarget);
                    cleaned = true;
                }
            }
            else if (cur !== undefined && cur.isFile() && cur.size === 0n) {
                unlinkWithWinRetry(rescueTarget);
                cleaned = true;
            }
        }
        catch { }
        if (!cleaned) {
            onMutated();
            throw new Error(`${relPath} could not clean up placeholder at ${rescueTarget} (${text(error)})`);
        }
        throw error;
    }
    try {
        renameWithWinRetry(finalTarget, rescueTarget);
    }
    catch (error) {
        try {
            const cur = lstatSync(rescueTarget, { bigint: true });
            if (sameNode(cur, placeholderPin))
                unlinkWithWinRetry(rescueTarget);
        }
        catch { }
        const code = error?.code;
        if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") {
            throw new Error(`${relPath} changed before ${op === "write" ? "rename" : "unlink"} (possible concurrent edit or ancestor swap)`);
        }
        throw error;
    }
    let rescueStat;
    try {
        rescueStat = lstatSync(rescueTarget, { bigint: true, throwIfNoEntry: false });
    }
    catch (error) {
        onMutated();
        throw error;
    }
    let verified = false;
    if (rescueStat !== undefined && !rescueStat.isDirectory() && sameRescuedLeafStat(rescueStat, existingStat)) {
        if (before.mode === "120000") {
            try {
                if (rescueStat.isSymbolicLink() && hash(readlinkSync(rescueTarget, { encoding: "buffer" })) === before.oid) {
                    verified = true;
                }
            }
            catch {
                verified = false;
            }
        }
        else if (rescueStat.isFile()) {
            let fd = -1;
            try {
                fd = openNoFollowSync(rescueTarget, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
                const fdSt = fstatSync(fd, { bigint: true });
                if (fdSt.isFile() && sameRescuedLeafStat(fdSt, existingStat)) {
                    const chunks = [];
                    const chunk = Buffer.alloc(READ_CHUNK_BYTES);
                    for (;;) {
                        const n = readSync(fd, chunk, 0, chunk.length, null);
                        if (n === 0)
                            break;
                        chunks.push(Buffer.from(chunk.subarray(0, n)));
                    }
                    const postFdSt = fstatSync(fd, { bigint: true });
                    if (postFdSt.isFile() && sameRescuedLeafStat(postFdSt, existingStat) && hash(Buffer.concat(chunks)) === before.oid) {
                        verified = true;
                    }
                }
            }
            catch {
                verified = false;
            }
            finally {
                if (fd >= 0) {
                    try {
                        closeSync(fd);
                    }
                    catch {
                        verified = false;
                    }
                }
            }
        }
    }
    if (!verified) {
        const restoreIsSymlink = rescueStat === undefined ? before.mode === "120000" : rescueStat.isSymbolicLink();
        const restored = restoreRescueLeaf(rescueTarget, finalTarget, restoreIsSymlink);
        if (!restored) {
            onMutated();
            throw new Error(`${relPath} changed during apply (concurrent edit preserved at ${rescueTarget})`);
        }
        throw new Error(`${relPath} changed before ${op === "write" ? "rename" : "unlink"} (possible concurrent edit or ancestor swap)`);
    }
}
function put(guard, change, blobs, hash, written, rescueDir, onMutated) {
    const after = change.after;
    if (after === null)
        return;
    const bytes = blobs.get(after.oid);
    if (bytes === undefined)
        throw new Error(`blob ${after.oid} for ${change.path} was not read`);
    guard.withPinnedDir(change.path, true, written, ({ dir, parts, dirPin, leaf, isRoot, noChdir }) => {
        const tempLeaf = `.ds-worker-${randomBytes(8).toString("hex")}`;
        const rescueLeaf = `.ds-worker-rescue-${randomBytes(8).toString("hex")}`;
        // For subdirectories (parts.length > 0), pass single-component basenames against the
        // kernel-pinned cwd vnode so ancestor swaps cannot redirect syscalls out of the repo.
        // For root-level files (parts.length === 0, no mutable ancestor inside target), keep
        // canonical root paths so root-level rename/link hooks observe the canonical root path.
        const useAbs = isRoot || noChdir;
        const tempTarget = useAbs ? join(dir, tempLeaf) : tempLeaf;
        const rescueTarget = useAbs ? join(dir, rescueLeaf) : rescueLeaf;
        const finalTarget = useAbs ? join(dir, leaf) : leaf;
        let tempPin = null;
        try {
            guard.verifyChain(parts, dirPin);
            const existing = lstatSync(finalTarget, { throwIfNoEntry: false });
            if (existing?.isDirectory())
                throw new Error(`${change.path} is a folder`);
            if (change.before === null && existing !== undefined) {
                throw new Error(`${change.path} changed during apply (created after preflight)`);
            }
            if (change.before !== null) {
                if (existing === undefined) {
                    throw new Error(`${change.path} changed during apply (missing before write)`);
                }
                if (change.before.mode === "120000" && !existing.isSymbolicLink()) {
                    throw new Error(`${change.path} changed during apply (expected symlink before write)`);
                }
                if (change.before.mode !== "120000" && !existing.isFile()) {
                    throw new Error(`${change.path} changed during apply (no longer a regular file)`);
                }
            }
            if (change.before === null && after.mode === "120000") {
                guard.verifyChain(parts, dirPin);
                try {
                    symlinkSync(bytes, finalTarget);
                }
                catch (error) {
                    if (error?.code === "EEXIST") {
                        throw new Error(`${change.path} changed during apply (created after preflight)`);
                    }
                    throw error;
                }
                onMutated();
                if (foldPath(realpathSync.native(noChdir ? dir : ".")) !== foldPath(dir)) {
                    throw new Error(`pinned directory moved during apply (possible ancestor swap)`);
                }
                guard.verifyChain(parts, dirPin);
                const postLink = lstatSync(finalTarget, { bigint: true });
                if (!postLink.isSymbolicLink() || !readlinkSync(finalTarget, { encoding: "buffer" }).equals(bytes)) {
                    throw new Error(`applied symlink changed after create (possible ancestor swap)`);
                }
                return;
            }
            if (after.mode !== "120000") {
                const exec = after.mode === "100755";
                guard.verifyChain(parts, dirPin);
                const fd = openNoFollowSync(tempTarget, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o666);
                try {
                    const fdSt = fstatSync(fd, { bigint: true });
                    if (!fdSt.isFile())
                        throw new Error(`staged temp file ${tempTarget} is not a regular file`);
                    tempPin = { dev: fdSt.dev, ino: fdSt.ino };
                    guard.verifyChain(parts, dirPin);
                    const tStat = lstatSync(tempTarget, { bigint: true });
                    if (!sameNode(tStat, tempPin)) {
                        throw new Error(`staged temp file changed during apply (possible ancestor swap)`);
                    }
                    writeFileSync(fd, bytes);
                    if (!IS_WIN32) {
                        const kept = (existing?.isFile() ? existing.mode : Number(fdSt.mode)) & 0o777;
                        fchmodSync(fd, exec ? kept | ((kept & 0o444) >> 2) : kept & ~0o111);
                    }
                }
                finally {
                    closeSync(fd);
                }
            }
            guard.verifyChain(parts, dirPin);
            const { existingStat } = verifyLeafBefore(finalTarget, change.path, change.before, hash, "write");
            if (after.mode !== "120000") {
                const preRenameTemp = lstatSync(tempTarget, { bigint: true });
                if (tempPin === null || !sameNode(preRenameTemp, tempPin)) {
                    throw new Error(`staged temp file changed before rename (possible ancestor swap)`);
                }
            }
            let publishedByCopy = false;
            if (change.before === null) {
                try {
                    linkSync(tempTarget, finalTarget);
                }
                catch (error) {
                    const code = error?.code;
                    if (code === "EEXIST") {
                        throw new Error(`${change.path} changed during apply (created after preflight)`);
                    }
                    if (IS_WIN32 && (code === "ENOTSUP" || code === "ENOSYS" || code === "EPERM" || code === "EACCES")) {
                        guard.verifyChain(parts, dirPin);
                        try {
                            copyFileSync(tempTarget, finalTarget, constants.COPYFILE_EXCL);
                        }
                        catch (copyErr) {
                            const copyCode = copyErr?.code;
                            if (copyCode === "EEXIST") {
                                throw new Error(`${change.path} changed during apply (created after preflight)`);
                            }
                            throw copyErr;
                        }
                        publishedByCopy = true;
                    }
                    else {
                        throw error;
                    }
                }
                onMutated();
                cleanupTempSafe(tempTarget, tempPin, guard, parts, dirPin);
            }
            else {
                if (existingStat === null) {
                    throw new Error(`${change.path} changed during apply (missing before write)`);
                }
                moveLeafToRescue(finalTarget, rescueTarget, change.path, change.before, existingStat, hash, "write", onMutated);
                try {
                    if (after.mode === "120000") {
                        symlinkSync(bytes, finalTarget);
                    }
                    else {
                        try {
                            linkSync(tempTarget, finalTarget);
                        }
                        catch (linkErr) {
                            const linkCode = linkErr?.code;
                            if (IS_WIN32 && (linkCode === "ENOTSUP" || linkCode === "ENOSYS" || linkCode === "EPERM" || linkCode === "EACCES")) {
                                guard.verifyChain(parts, dirPin);
                                copyFileSync(tempTarget, finalTarget, constants.COPYFILE_EXCL);
                                publishedByCopy = true;
                            }
                            else {
                                throw linkErr;
                            }
                        }
                    }
                }
                catch (pubErr) {
                    const pubCode = pubErr?.code;
                    if (pubCode === "EEXIST") {
                        // A concurrent entry appeared at finalTarget after rescue move: keep finalTarget untouched.
                        archiveOrUnlinkRescue(rescueTarget, existingStat, change.path, change.before.mode === "120000", rescueDir, onMutated);
                        throw new Error(`${change.path} changed during apply (concurrent edit preserved)`);
                    }
                    const restored = restoreRescueLeaf(rescueTarget, finalTarget, change.before.mode === "120000");
                    if (!restored)
                        onMutated();
                    throw pubErr;
                }
                onMutated();
                if (after.mode !== "120000") {
                    cleanupTempSafe(tempTarget, tempPin, guard, parts, dirPin);
                }
                const archived = archiveOrUnlinkRescue(rescueTarget, existingStat, change.path, change.before.mode === "120000", rescueDir, onMutated);
                if (!archived.ok)
                    throw new Error(`${change.path} ${archived.error} (preserved at ${rescueTarget})`);
            }
            if (foldPath(realpathSync.native(noChdir ? dir : ".")) !== foldPath(dir)) {
                throw new Error(`pinned directory moved during apply (possible ancestor swap)`);
            }
            guard.verifyChain(parts, dirPin);
            if (after.mode === "120000") {
                const postLink = lstatSync(finalTarget, { bigint: true });
                if (!postLink.isSymbolicLink() || !readlinkSync(finalTarget, { encoding: "buffer" }).equals(bytes)) {
                    throw new Error(`applied symlink changed after create (possible ancestor swap)`);
                }
            }
            else {
                const postRenameFinal = lstatSync(finalTarget, { bigint: true });
                if (publishedByCopy) {
                    if (postRenameFinal.isSymbolicLink() || !postRenameFinal.isFile() || !readFileSync(finalTarget).equals(bytes)) {
                        throw new Error(`applied file changed after copy (possible ancestor swap)`);
                    }
                }
                else if (tempPin === null || !sameNode(postRenameFinal, tempPin)) {
                    throw new Error(`applied file changed after rename (possible ancestor swap)`);
                }
            }
        }
        catch (error) {
            if (after.mode !== "120000") {
                cleanupTempSafe(tempTarget, tempPin, guard, parts, dirPin);
            }
            throw error;
        }
    });
}
function remove(guard, change, hash, written, rescueDir, onMutated) {
    if (change.before === null) {
        throw new Error(`${change.path} delete change is missing before state`);
    }
    const before = change.before;
    const ran = guard.withPinnedDir(change.path, false, written, ({ dir, parts, dirPin, leaf, isRoot, noChdir }) => {
        const rescueLeaf = `.ds-worker-rescue-${randomBytes(8).toString("hex")}`;
        const useAbs = isRoot || noChdir;
        const rescueTarget = useAbs ? join(dir, rescueLeaf) : rescueLeaf;
        const finalTarget = useAbs ? join(dir, leaf) : leaf;
        guard.verifyChain(parts, dirPin);
        const { existingStat } = verifyLeafBefore(finalTarget, change.path, before, hash, "delete");
        if (existingStat === null) {
            throw new Error(`${change.path} changed during apply (missing before delete)`);
        }
        guard.verifyChain(parts, dirPin);
        moveLeafToRescue(finalTarget, rescueTarget, change.path, before, existingStat, hash, "delete", onMutated);
        const archived = archiveOrUnlinkRescue(rescueTarget, existingStat, change.path, before.mode === "120000", rescueDir, onMutated);
        if (!archived.ok)
            throw new Error(`${change.path} ${archived.error} (preserved at ${rescueTarget})`);
        onMutated();
        if (foldPath(realpathSync.native(noChdir ? dir : ".")) !== foldPath(dir)) {
            throw new Error(`pinned directory moved during delete (possible ancestor swap)`);
        }
        guard.verifyChain(parts, dirPin);
        const postDelete = lstatSync(finalTarget, { throwIfNoEntry: false });
        if (postDelete !== undefined) {
            throw new Error(`${change.path} was recreated during delete (concurrent edit preserved)`);
        }
        return true;
    });
    if (ran === null) {
        throw new Error(`${change.path} changed during apply (parent folder disappeared)`);
    }
}
function listing(paths) {
    return paths.map((path) => `\n  ${path}`).join("");
}
function toWin32LongPath(p) {
    if (!IS_WIN32 || p.length < 240 || p.startsWith("\\\\?\\"))
        return p;
    if (p.startsWith("\\\\"))
        return `\\\\?\\UNC\\${p.slice(2)}`;
    if (p.length >= 3 && p[1] === ":" && p[2] === "\\")
        return `\\\\?\\${p}`;
    return p;
}
const WIN32_EPOCH_BUCKETS = 512;
const WIN32_EPOCH_WAYS = 4;
const WIN32_EPOCH_ENTRY_BYTES = 16;
const WIN32_EPOCH_BUCKET_BYTES = WIN32_EPOCH_WAYS * WIN32_EPOCH_ENTRY_BYTES;
const WIN32_EPOCH_FILE_BYTES = WIN32_EPOCH_BUCKETS * WIN32_EPOCH_BUCKET_BYTES;
function win32EpochDirPath(at) {
    return join(dirname(dirname(at)), "lock-epochs.d");
}
function win32EpochKeyIdentity(at) {
    const digest = createHash("sha256").update(basename(at)).digest();
    const bucket = digest.readUInt16BE(0) & (WIN32_EPOCH_BUCKETS - 1);
    const keyTag = Buffer.from(digest.subarray(2, 10));
    if (keyTag.every((b) => b === 0))
        keyTag[0] = 1;
    const preferredWay = digest[10] & (WIN32_EPOCH_WAYS - 1);
    return { bucket, keyTag, preferredWay };
}
function cleanWin32EpochInitDir(tmpDir, warnings) {
    const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
    const tableLong = toWin32LongPath(join(tmpDir, "table.bin"));
    const dirLong = toWin32LongPath(tmpDir);
    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
            try {
                unlinkSync(tableLong);
            }
            catch (e) {
                if (!absent(e))
                    throw e;
            }
            try {
                rmdirSync(dirLong);
            }
            catch (e) {
                if (!absent(e))
                    throw e;
            }
            return;
        }
        catch (error) {
            lastErr = error;
        }
        if (attempt + 1 < 5)
            Atomics.wait(sleepBuf, 0, 0, 20);
    }
    const detail = text(lastErr);
    if (warnings !== undefined)
        warnings.push(`could not clean up lock-epochs init dir ${tmpDir}: ${detail}`);
    try {
        process.stderr.write(`ds-worker: warning: could not clean up lock-epochs init dir ${tmpDir}: ${detail}\n`);
    }
    catch { }
}
function openWin32EpochFd(epochDir, warnings) {
    const epochDirLong = toWin32LongPath(epochDir);
    const tablePath = join(epochDir, "table.bin");
    const tableLong = toWin32LongPath(tablePath);
    for (let attempt = 0; attempt < 5; attempt += 1) {
        let dirStat;
        try {
            dirStat = lstatSync(epochDirLong);
        }
        catch (error) {
            if (!absent(error))
                throw error;
            dirStat = null;
        }
        if (dirStat !== null) {
            if (dirStat.isSymbolicLink())
                throw Object.assign(new Error(`ELOOP: symlink at ${epochDir}`), { code: "ELOOP" });
            if (!dirStat.isDirectory())
                throw Object.assign(new Error(`ENOTDIR: not a directory ${epochDir}`), { code: "ENOTDIR" });
            const tableStat = lstatSync(tableLong);
            if (tableStat.isSymbolicLink())
                throw Object.assign(new Error(`ELOOP: symlink at ${tablePath}`), { code: "ELOOP" });
            if (!tableStat.isFile())
                throw Object.assign(new Error(`EISDIR: not a regular file ${tablePath}`), { code: "EISDIR" });
            const fd = openSync(tableLong, "r+");
            try {
                const fdStat = fstatSync(fd);
                if (!fdStat.isFile())
                    throw Object.assign(new Error(`EISDIR: not a regular file ${tablePath}`), { code: "EISDIR" });
                if (fdStat.size !== WIN32_EPOCH_FILE_BYTES) {
                    throw Object.assign(new Error(`invalid lock-epochs table size: ${fdStat.size}`), { code: "EINVAL" });
                }
                return fd;
            }
            catch (error) {
                try {
                    closeSync(fd);
                }
                catch { }
                throw error;
            }
        }
        const tmpDir = join(dirname(epochDir), `.lock-epochs-init-${process.pid}-${randomBytes(4).toString("hex")}`);
        const tmpDirLong = toWin32LongPath(tmpDir);
        let moved = false;
        try {
            mkdirSync(tmpDirLong, { mode: 0o700 });
            writeFileSync(toWin32LongPath(join(tmpDir, "table.bin")), Buffer.alloc(WIN32_EPOCH_FILE_BYTES), { mode: 0o600 });
            try {
                renameSync(tmpDirLong, epochDirLong);
                moved = true;
            }
            catch (rnErr) {
                const code = rnErr?.code;
                if ((code === "EEXIST" || code === "ENOTEMPTY" || code === "EPERM" || code === "EACCES" || code === "EBUSY") &&
                    lstatSync(epochDirLong, { throwIfNoEntry: false }) !== undefined) {
                    continue;
                }
                throw rnErr;
            }
        }
        finally {
            if (!moved)
                cleanWin32EpochInitDir(tmpDir, warnings);
        }
    }
    throw new Error(`could not initialize lock-epochs table in ${epochDir}`);
}
function readWin32EpochNonce(fd, bucket, keyTag) {
    const buf = Buffer.alloc(WIN32_EPOCH_BUCKET_BYTES);
    const n = readSync(fd, buf, 0, WIN32_EPOCH_BUCKET_BYTES, bucket * WIN32_EPOCH_BUCKET_BYTES);
    if (n !== WIN32_EPOCH_BUCKET_BYTES)
        throw new Error("short read from lock-epochs table");
    for (let w = 0; w < WIN32_EPOCH_WAYS; w += 1) {
        const off = w * WIN32_EPOCH_ENTRY_BYTES;
        if (buf.subarray(off, off + 8).equals(keyTag)) {
            return buf.subarray(off + 8, off + 16).toString("hex");
        }
    }
    return null;
}
function safeReadWin32EpochNonce(fd, bucket, keyTag) {
    try {
        return readWin32EpochNonce(fd, bucket, keyTag);
    }
    catch {
        return undefined;
    }
}
function bumpWin32EpochNonce(fd, bucket, keyTag, preferredWay) {
    const buf = Buffer.alloc(WIN32_EPOCH_BUCKET_BYTES);
    const n = readSync(fd, buf, 0, WIN32_EPOCH_BUCKET_BYTES, bucket * WIN32_EPOCH_BUCKET_BYTES);
    if (n !== WIN32_EPOCH_BUCKET_BYTES)
        throw new Error("short read from lock-epochs table");
    let targetWay = -1;
    let prevNonce = null;
    for (let w = 0; w < WIN32_EPOCH_WAYS; w += 1) {
        const off = w * WIN32_EPOCH_ENTRY_BYTES;
        if (buf.subarray(off, off + 8).equals(keyTag)) {
            targetWay = w;
            prevNonce = Buffer.from(buf.subarray(off + 8, off + 16));
            break;
        }
    }
    if (targetWay < 0) {
        for (let step = 0; step < WIN32_EPOCH_WAYS; step += 1) {
            const w = (preferredWay + step) & (WIN32_EPOCH_WAYS - 1);
            const off = w * WIN32_EPOCH_ENTRY_BYTES;
            if (buf.subarray(off, off + 8).every((b) => b === 0)) {
                targetWay = w;
                break;
            }
        }
    }
    if (targetWay < 0)
        targetWay = preferredWay;
    const nonce = randomBytes(8);
    if (nonce.every((b) => b === 0))
        nonce[0] = 1;
    if (prevNonce !== null && nonce.equals(prevNonce))
        nonce[0] = nonce[0] ^ 1;
    const entry = Buffer.concat([keyTag, nonce]);
    const written = writeSync(fd, entry, 0, WIN32_EPOCH_ENTRY_BYTES, bucket * WIN32_EPOCH_BUCKET_BYTES + targetWay * WIN32_EPOCH_ENTRY_BYTES);
    if (written !== WIN32_EPOCH_ENTRY_BYTES)
        throw new Error("short write updating lock-epochs table");
}
function bumpWin32EpochBestEffort(at, warnings) {
    if (!IS_WIN32)
        return;
    let fd = null;
    try {
        fd = openWin32EpochFd(win32EpochDirPath(at), warnings);
        const { bucket, keyTag, preferredWay } = win32EpochKeyIdentity(at);
        bumpWin32EpochNonce(fd, bucket, keyTag, preferredWay);
    }
    catch (error) {
        if (warnings !== undefined)
            warnings.push(`could not update lock epoch for ${at}: ${text(error)}`);
    }
    finally {
        if (fd !== null)
            try {
                closeSync(fd);
            }
            catch { }
    }
}
function safeOccupancy(at) {
    try {
        lstatSync(toWin32LongPath(at));
        return "present";
    }
    catch (error) {
        return absent(error) ? "absent" : "unknown";
    }
}
function verifyLockOwner(at, expectedToken) {
    const atLong = toWin32LongPath(at);
    let st;
    try {
        st = lstatSync(atLong);
    }
    catch (error) {
        if (absent(error))
            return { status: "absent" };
        return { status: "error", error };
    }
    if (st.isSymbolicLink() || !st.isDirectory())
        return { status: "mismatch" };
    try {
        const raw = readFileSync(toWin32LongPath(join(at, "pid")), "utf8");
        return { status: raw.trim() === expectedToken.trim() ? "match" : "mismatch" };
    }
    catch (error) {
        if (absent(error))
            return { status: "mismatch" };
        return { status: "error", error };
    }
}
function rollbackPublishedLock(at, expectedToken, warnings, primaryErr) {
    const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
    let detached = "";
    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const check = verifyLockOwner(at, expectedToken);
        if (check.status === "absent" || check.status === "mismatch")
            return;
        if (check.status === "error") {
            lastErr = check.error;
            if (attempt + 1 < 5)
                Atomics.wait(sleepBuf, 0, 0, 20);
            continue;
        }
        const cand = `${at}.release-${process.pid}-${randomBytes(4).toString("hex")}`;
        try {
            renameSync(toWin32LongPath(at), toWin32LongPath(cand));
            detached = cand;
            break;
        }
        catch (error) {
            if (absent(error))
                continue;
            lastErr = error;
        }
        if (attempt + 1 < 5)
            Atomics.wait(sleepBuf, 0, 0, 20);
    }
    if (detached === "") {
        const detail = text(lastErr);
        warnings.push(`could not roll back lock ${at}: ${detail}`);
        try {
            process.stderr.write(`ds-worker: warning: could not roll back lock ${at}: ${detail}\n`);
        }
        catch { }
        if (primaryErr !== null && typeof primaryErr === "object") {
            try {
                primaryErr.rollbackError = lastErr;
            }
            catch { }
        }
        return;
    }
    let cleanErr = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
            const pidLong = toWin32LongPath(join(detached, "pid"));
            try {
                unlinkSync(pidLong);
            }
            catch (e) {
                if (!absent(e))
                    throw e;
            }
            try {
                rmdirSync(toWin32LongPath(detached));
            }
            catch (e) {
                if (!absent(e))
                    throw e;
            }
            return;
        }
        catch (error) {
            cleanErr = error;
        }
        if (attempt + 1 < 5)
            Atomics.wait(sleepBuf, 0, 0, 20);
    }
    const detail = text(cleanErr);
    warnings.push(`could not clean up detached lock ${detached}: ${detail}`);
    try {
        process.stderr.write(`ds-worker: warning: could not clean up detached lock ${detached}: ${detail}\n`);
    }
    catch { }
    if (primaryErr !== null && typeof primaryErr === "object") {
        try {
            primaryErr.rollbackError = cleanErr;
        }
        catch { }
    }
}
function claim(locks, at, token, warnings, state) {
    let epochFd = null;
    let epochId = null;
    let fresh = "";
    let renamed = false;
    try {
        if (IS_WIN32) {
            epochFd = openWin32EpochFd(win32EpochDirPath(at), warnings);
            epochId = win32EpochKeyIdentity(at);
        }
        for (let i = 0; i < 8; i += 1) {
            const cand = join(locks, `.new-${process.pid}-${randomBytes(6).toString("hex")}`);
            try {
                mkdirSync(toWin32LongPath(cand), { mode: 0o700 });
                fresh = cand;
                break;
            }
            catch (error) {
                if (error?.code === "EEXIST")
                    continue;
                throw error;
            }
        }
        if (fresh === "")
            throw new Error(`could not create unique lock staging folder in ${locks}`);
        const freshLong = toWin32LongPath(fresh);
        const pidLong = toWin32LongPath(join(fresh, "pid"));
        chmodSync(freshLong, 0o700);
        writeFileSync(pidLong, `${token}\n`, { mode: 0o600 });
        chmodSync(pidLong, 0o600);
        const preNonce = IS_WIN32 && epochFd !== null && epochId !== null
            ? safeReadWin32EpochNonce(epochFd, epochId.bucket, epochId.keyTag)
            : undefined;
        const preOccupied = IS_WIN32 ? safeOccupancy(at) : "absent";
        try {
            renameSync(freshLong, toWin32LongPath(at));
            renamed = true;
        }
        catch (error) {
            const code = error?.code;
            if (code === "EEXIST" || code === "ENOTEMPTY") {
                state.observedContention = true;
                return false;
            }
            if (IS_WIN32 && (code === "EPERM" || code === "EACCES" || code === "EBUSY")) {
                const postOccupied = safeOccupancy(at);
                const postNonce = epochFd !== null && epochId !== null
                    ? safeReadWin32EpochNonce(epochFd, epochId.bucket, epochId.keyTag)
                    : undefined;
                const epochChanged = preNonce !== undefined && postNonce !== undefined && postNonce !== null && postNonce !== preNonce;
                if (preOccupied === "present" || postOccupied === "present" || epochChanged) {
                    state.observedContention = true;
                    return false;
                }
                state.lastRenameErr = error;
                return false;
            }
            throw error;
        }
        if (IS_WIN32 && epochFd !== null && epochId !== null) {
            try {
                bumpWin32EpochNonce(epochFd, epochId.bucket, epochId.keyTag, epochId.preferredWay);
            }
            catch (epochErr) {
                rollbackPublishedLock(at, token, warnings, epochErr);
                throw epochErr;
            }
        }
        return true;
    }
    finally {
        if (!renamed && fresh !== "") {
            const left = removeRun(fresh);
            if (left.length > 0)
                warnings.push(`could not remove ${left.join(", ")}`);
        }
        if (epochFd !== null) {
            try {
                closeSync(epochFd);
            }
            catch { }
        }
    }
}
function holder(path) {
    let dirStat;
    try {
        dirStat = lstatSync(toWin32LongPath(path));
    }
    catch (error) {
        if (absent(error))
            return null;
        return "";
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory())
        return "";
    let fd;
    try {
        fd = openNoFollowSync(toWin32LongPath(join(path, "pid")), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    }
    catch (error) {
        if (absent(error))
            return null;
        return "";
    }
    let closeFailed = false;
    let seen = "";
    try {
        const st = fstatSync(fd);
        if (st.isFile()) {
            const buf = readFdBounded(fd, LOCK_PID_MAX_BYTES);
            if (buf !== null)
                seen = buf.toString("utf8").trim();
        }
    }
    catch {
        seen = "";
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
        return "";
    return seen;
}
function atomicReleaseLockDir(path) {
    const releasing = `${path}.release-${process.pid}-${randomBytes(6).toString("hex")}`;
    const maxAttempts = IS_WIN32 ? 25 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
            renameSync(toWin32LongPath(path), toWin32LongPath(releasing));
            return removeRun(releasing);
        }
        catch (error) {
            if (absent(error))
                return [];
            const code = error?.code;
            if (IS_WIN32 && attempt + 1 < maxAttempts && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
                const baseMs = Math.min(50, 4 * (2 ** Math.min(attempt, 4)));
                const jitterMs = Math.floor(Math.random() * Math.max(2, Math.floor(baseMs / 2)));
                sleepSyncMs(baseMs + jitterMs);
                continue;
            }
            throw error;
        }
    }
    return [];
}
const MAX_PID = 2_147_483_647;
export function parsePid(raw) {
    if (raw === undefined || !/^\d+$/.test(raw))
        return null;
    const pid = Number(raw);
    if (!Number.isSafeInteger(pid) || pid < 1 || pid > MAX_PID)
        return null;
    return pid;
}
function parseLockKind(raw) {
    return raw === "worker" || raw === "gc" || raw === "reader" || raw === "apply" ? raw : "apply";
}
export function inspectLock(stateDir, key, env = process.env) {
    const path = join(stateChild(stateDir, "locks"), createHash("sha256").update(key).digest("hex"));
    const seen = holder(path);
    if (seen === null)
        return { held: false, alive: false, pid: null, kind: "apply", path };
    const parts = seen.split(" ");
    const pid = parsePid(parts[0]);
    return {
        held: true,
        alive: pid !== null ? isProcessAliveNonZombie(pid, env) : false,
        pid,
        kind: parseLockKind(parts[2]),
        path,
    };
}
export function lock(stateDir, key, what, warnings, kind = "apply") {
    const locks = stateChild(stateDir, "locks", true);
    const path = join(locks, createHash("sha256").update(key).digest("hex"));
    const breaker = `${path}.break`;
    const held = (at, isBreaker = false, seenKind = "apply") => {
        const label = seenKind === "worker" ? `a worker run is active for ${what}`
            : seenKind === "reader" ? `a reader run is active for ${what}`
                : `another ${seenKind} is running for ${what}`;
        return new LockHeldError(`${label} (its lock is ${at})${isBreaker ? "; if no process is running, remove the .break lock by hand" : ""}`);
    };
    const token = `${process.pid} ${randomBytes(8).toString("hex")} ${kind}`;
    let lastSeenKind = "apply";
    const claimState = { observedContention: false };
    for (let attempt = 0; attempt < 2; attempt += 1) {
        claimState.lastRenameErr = undefined;
        if (claim(locks, path, token, warnings, claimState))
            return () => {
                if (holder(path) === token) {
                    bumpWin32EpochBestEffort(path, warnings);
                    const left = atomicReleaseLockDir(path);
                    if (left.length > 0)
                        throw new Error(`could not remove ${left.join(", ")}`);
                }
            };
        if (IS_WIN32) {
            const occ = safeOccupancy(path);
            if (!claimState.observedContention && occ !== "present")
                continue;
        }
        const seen = holder(path);
        if (seen === null)
            continue;
        const parts = seen.split(" ");
        const pid = parsePid(parts[0]);
        const seenKind = parseLockKind(parts[2]);
        lastSeenKind = seenKind;
        if (pid === null || isProcessAliveNonZombie(pid))
            throw held(path, false, seenKind);
        const breakerState = { observedContention: false };
        if (!claim(locks, breaker, token, warnings, breakerState)) {
            if (IS_WIN32 && !breakerState.observedContention && breakerState.lastRenameErr !== undefined && safeOccupancy(breaker) !== "present") {
                throw breakerState.lastRenameErr;
            }
            const bSeen = holder(breaker);
            const bKind = bSeen === null ? lastSeenKind : parseLockKind(bSeen.split(" ")[2]);
            throw held(breaker, true, bKind);
        }
        try {
            if (holder(path) === seen) {
                bumpWin32EpochBestEffort(path, warnings);
                const left = atomicReleaseLockDir(path);
                if (left.length > 0)
                    warnings.push(`could not remove ${left.join(", ")}`);
                claimState.observedContention = false;
            }
        }
        finally {
            try {
                bumpWin32EpochBestEffort(breaker, warnings);
                const left = atomicReleaseLockDir(breaker);
                if (left.length > 0)
                    warnings.push(`could not remove ${left.join(", ")}`);
            }
            catch (error) {
                if (!absent(error))
                    warnings.push(`could not remove ${breaker}: ${text(error)}`);
            }
        }
    }
    if (IS_WIN32 && !claimState.observedContention && claimState.lastRenameErr !== undefined && safeOccupancy(path) !== "present") {
        throw claimState.lastRenameErr;
    }
    throw held(path, false, lastSeenKind);
}
export function alive(pid) {
    if (!Number.isSafeInteger(pid) || pid < 1 || pid > MAX_PID)
        return true;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        return error.code !== "ESRCH";
    }
}
export function isProcessAliveNonZombie(pid, env = process.env) {
    if (!Number.isSafeInteger(pid) || pid < 1 || pid > MAX_PID)
        return true;
    if (!alive(pid))
        return false;
    if (pid === process.pid)
        return true;
    if (IS_WIN32)
        return true;
    if (process.platform === "linux") {
        try {
            const statText = readFileSync(`/proc/${pid}/stat`, "utf8");
            const closeParen = statText.lastIndexOf(")");
            if (closeParen >= 0 && statText.slice(closeParen + 1).trimStart().startsWith("Z")) {
                return false;
            }
            return true;
        }
        catch (error) {
            if (absent(error))
                return false;
        }
    }
    const res = spawnSync("ps", ["-p", String(pid), "-o", "stat="], {
        encoding: "utf8",
        timeout: 3000,
        windowsHide: true,
        env: { ...env, LC_ALL: "C" },
    });
    if (res.error !== undefined)
        return true;
    if (res.status !== 0 || typeof res.stdout !== "string") {
        if (res.status === 1 && (res.stderr ?? "").trim() === "" && !alive(pid))
            return false;
        return true;
    }
    const trimmed = res.stdout.trim();
    if (trimmed === "")
        return alive(pid);
    return !trimmed.startsWith("Z");
}
export function applyRun(run, target, allowFlagged, stateDir, allowVerifyDirty = false, sandbox) {
    const releases = [];
    const warnings = [];
    let result;
    try {
        if (stateDir !== undefined) {
            releases.push(lock(stateDir, realPath(target) ?? target, target, warnings, "apply"));
            releases.push(lock(stateDir, realPath(run) ?? run, run, warnings, "apply"));
        }
        result = applyLocked(run, target, allowFlagged, allowVerifyDirty, stateDir ?? dirname(dirname(run)), sandbox);
    }
    catch (error) {
        result = { code: 2, written: [], message: `${text(error)}; nothing was written` };
    }
    const stuck = [];
    for (const release of releases.reverse()) {
        try {
            release();
        }
        catch (error) {
            stuck.push(text(error));
        }
    }
    const notes = [
        ...(stuck.length === 0 ? [] : [`warning: a lock could not be released: ${stuck.join("; ")}`]),
        ...(warnings.length === 0 ? [] : [`warning: lock cleanup left files behind: ${warnings.join("; ")}`]),
    ];
    return notes.length === 0 ? result : { ...result, message: `${result.message}\n${notes.join("\n")}` };
}
function skipped(run) {
    let ignored;
    try {
        ignored = readRecord(run).ignored;
    }
    catch {
        return "";
    }
    if (!Array.isArray(ignored) || ignored.length === 0)
        return "";
    return `\nnot applied, because the user's ignore rules match them (the run's ignored):${listing(ignored.map(String))}`;
}
function applyLocked(run, target, allowFlagged, allowVerifyDirty, stateDir, sandbox) {
    let plan;
    try {
        plan = preflight(run, target, allowFlagged, allowVerifyDirty);
    }
    catch (error) {
        return { code: 2, written: [], message: `${text(error)}; nothing was written` };
    }
    let guard;
    try {
        guard = new ApplyGuard(target);
        for (const change of plan.writes)
            guard.pinExistingAncestors(change.path);
        for (const change of plan.deletes)
            guard.pinExistingAncestors(change.path);
    }
    catch (error) {
        return { code: 2, written: [], message: `${text(error)}; nothing was written` };
    }
    const ignored = skipped(run);
    const written = [];
    try {
        writeLifecycle(run, "applying");
    }
    catch (error) {
        return { code: 2, written: [], message: `could not record applying lifecycle state: ${text(error)}; nothing was written` };
    }
    try {
        const rescueDir = join(run, "rescue");
        const markWritten = (p) => {
            if (!written.includes(p))
                written.push(p);
        };
        for (const change of plan.writes) {
            put(guard, change, plan.blobs, plan.hash, written, rescueDir, () => markWritten(change.path));
        }
        for (const change of plan.deletes) {
            remove(guard, change, plan.hash, written, rescueDir, () => markWritten(change.path));
        }
    }
    catch (error) {
        let lcNote = "";
        try {
            if (IS_WIN32 && written.length === 0) {
                writeLifecycle(run, "finalized");
            }
            else {
                writeLifecycle(run, "partial", text(error));
            }
        }
        catch (lcErr) {
            lcNote = `\nwarning: could not update lifecycle.json to partial: ${text(lcErr)}`;
        }
        return { code: 1, written, message: `failed part-way: ${text(error)}\nthe run is kept: ${run}\nwritten so far in ${target}:${written.length === 0 ? " nothing" : listing(written)}${lcNote}` };
    }
    try {
        writeLifecycle(run, "applied");
    }
    catch (error) {
        return {
            code: 1,
            written,
            message: `applied to ${target}, but could not update lifecycle.json to applied: ${text(error)}\nthe run is kept for manual recovery: ${run}\nwritten in ${target}:${written.length === 0 ? " nothing" : listing(written)}`,
        };
    }
    let left;
    try {
        left = removeRunInHelperSandboxSync(run, stateDir, "copies", sandbox);
    }
    catch (error) {
        left = [`${run} (base/work cleanup failed: ${text(error)})`];
    }
    const warning = left.length === 0 ? "" : `\nwarning: the change is applied, but these could not be removed from the run folder (remove them by hand; chflags nouchg first if one is locked):${listing(left)}`;
    const verifyNote = plan.verifyPatch === undefined ? "" : `\nverify.patch was NOT applied (patch A only): ${plan.verifyPatch}`;
    return { code: 0, written, message: `applied to ${target}:${written.length === 0 ? " nothing to change" : listing(written)}${ignored}${verifyNote}${warning}` };
}
export function applyNamed(stateDir, arg, cwd, allowFlagged, allowVerifyDirty = false, sandbox) {
    let run;
    let target;
    try {
        run = resolveRun(stateDir, arg, cwd);
        const info = inspectLock(stateDir, realPath(run) ?? run);
        if (info.held && info.alive && info.kind === "worker") {
            return { code: 2, written: [], message: `a worker run is active for ${run} (its lock is ${info.path}); nothing was written` };
        }
        target = readRecord(run, {
            promoteStaged: false,
            allowUnfinalizedDead: !info.held || !info.alive,
        }).target;
    }
    catch (error) {
        return { code: 2, written: [], message: text(error) };
    }
    if (!isAbsCleanPath(target))
        return { code: 2, written: [], message: `${run}/result.json names no folder to apply to` };
    if (overlapsPi(target, cwd))
        return { code: 2, written: [], message: `${target} overlaps ~/.pi; nothing was written` };
    const targetCan = canonicalPath(target, cwd);
    for (const prot of protectedPaths(stateDir, cwd)) {
        if (pathsOverlap(targetCan, canonicalPath(prot, cwd)))
            return { code: 2, written: [], message: `${target} overlaps protected path (${prot}); nothing was written` };
    }
    return applyRun(run, target, allowFlagged, stateDir, allowVerifyDirty, sandbox);
}
