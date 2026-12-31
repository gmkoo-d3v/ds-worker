import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import { join, sep } from "node:path";
import { alive, inspectLock, isProcessAliveNonZombie, lock, LockHeldError, parsePid, parseTimestampedRunRole, readLifecycle } from "./apply.mjs";
import { readProcessInfo } from "./detach-process.mjs";
import { IS_WIN32, absent, foldPath, isAbsCleanPath, openNoFollowSync, realPath } from "./io.mjs";
import { removeRunInHelperSandboxSync } from "./hands.mjs";
import { removeRun } from "./isolated-copy.mjs";
import { validateNonWorkerResultV2, validateWorkerResultV2 } from "./outcome.mjs";
export const DEFAULT_GC_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LOCK_MIN_GRACE_MS = 60_000;
const RESULT_MAX_BYTES = 16 * 1024 * 1024;
const DETACHED_META_MAX_BYTES = 64 * 1024;
const READER_LOG_RE = /^(\d{8}-\d{6}-\d+(?:-[0-9a-f]{4})?-(?:explorer|reviewer|critic|direct))\.(?:ndjson|json|stderr|verify)$/;
const GC_QUARANTINE_RE = /^\.gc-[0-9a-fA-F]{6,32}-(.+)$/;
const NON_WORKER_ROLES = new Set(["explorer", "reviewer", "critic", "direct"]);
function parseQuarantinedRunName(name) {
    const match = GC_QUARANTINE_RE.exec(name);
    if (match === null)
        return null;
    const orig = match[1];
    if (orig === ""
        || orig === "."
        || orig === ".."
        || orig.startsWith(".gc-")
        || orig.includes("/")
        || orig.includes("\\")
        || orig.includes("\0")) {
        return null;
    }
    return orig;
}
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
export function parseDurationMs(raw) {
    const match = /^(\d+)([smhd])$/.exec(raw.trim());
    if (match === null)
        return null;
    const amount = Number(match[1]);
    if (!Number.isSafeInteger(amount) || amount <= 0)
        return null;
    const unit = match[2];
    const factor = unit === "s" ? 1000
        : unit === "m" ? 60 * 1000
            : unit === "h" ? 60 * 60 * 1000
                : 24 * 60 * 60 * 1000;
    const ms = amount * factor;
    return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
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
function readDetachedSummary(runDir, expectedRunName) {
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
function isActiveRunProvablyDead(lifecycle, detachedFile, expectedRunName) {
    if (detachedFile.exists) {
        const detached = detachedFile.summary;
        if (detached === null)
            return false;
        if (detached.state === "starting" && detached.pid === 0) {
            return !isProcessAliveNonZombie(lifecycle.pid);
        }
        if (!isDetachedPidDeadOrMismatched(detached.pid, expectedRunName)) {
            return false;
        }
        if (lifecycle.pid !== detached.pid && !isDetachedPidDeadOrMismatched(lifecycle.pid, expectedRunName)) {
            return false;
        }
        return true;
    }
    return !isProcessAliveNonZombie(lifecycle.pid);
}
const QUARANTINE_REMNANT_METADATA = new Set(["lifecycle.json", "detached.json"]);
function isQuarantineMetadataOnlyRemnant(dirPath) {
    let names;
    try {
        names = readdirSync(dirPath);
    }
    catch {
        return { ok: false, empty: false };
    }
    if (names.length === 0)
        return { ok: true, empty: true };
    for (const name of names) {
        if (!QUARANTINE_REMNANT_METADATA.has(name))
            return { ok: false, empty: false };
        try {
            const st = lstatSync(join(dirPath, name));
            if (!st.isFile())
                return { ok: false, empty: false };
        }
        catch {
            return { ok: false, empty: false };
        }
    }
    return { ok: true, empty: false };
}
function isDetachedPidDeadOrMismatched(pid, runName) {
    if (!alive(pid))
        return true;
    if (pid === process.pid)
        return false;
    const matchesArgs = (tokens) => {
        for (let i = 0; i + 1 < tokens.length; i += 1) {
            if (tokens[i] === "--internal-detached-run" && tokens[i + 1] === runName)
                return true;
        }
        return false;
    };
    if (IS_WIN32) {
        const proc = readProcessInfo(pid);
        if (proc.ok) {
            return proc.kind === "tokens" ? !matchesArgs(proc.tokens) : false;
        }
        return proc.missing;
    }
    if (process.platform === "linux") {
        try {
            const statText = readFileSync(`/proc/${pid}/stat`, "utf8");
            const closeParen = statText.lastIndexOf(")");
            if (closeParen >= 0 && statText.slice(closeParen + 1).trimStart().startsWith("Z")) {
                return true;
            }
        }
        catch (error) {
            if (absent(error))
                return true;
        }
        try {
            const buf = readFileSync(`/proc/${pid}/cmdline`);
            if (buf.length === 0)
                return true;
            const tokens = buf.toString("utf8").split("\0").filter((t) => t.length > 0);
            if (tokens.length === 0)
                return true;
            return !matchesArgs(tokens);
        }
        catch (error) {
            if (absent(error))
                return true;
        }
    }
    const res = spawnSync("ps", ["-ww", "-p", String(pid), "-o", "stat=,args="], {
        encoding: "utf8",
        timeout: 3000,
        env: { ...process.env, LC_ALL: "C" },
    });
    if (res.error !== undefined)
        return false;
    if (res.status !== 0 || typeof res.stdout !== "string") {
        if (res.status === 1 && (res.stderr ?? "").trim() === "" && !alive(pid))
            return true;
        return false;
    }
    const trimmed = res.stdout.trim();
    if (trimmed === "")
        return !alive(pid);
    const match = /^(\S+)(?:\s+([\s\S]+))?$/.exec(trimmed);
    if (match === null)
        return false;
    const stat = match[1];
    if (stat.startsWith("Z"))
        return true;
    const argsText = match[2] ?? "";
    const tokens = argsText.trim().split(/\s+/).filter((t) => t.length > 0);
    if (tokens.length === 0)
        return false;
    return !matchesArgs(tokens);
}
function readResultSummary(runDir, expectedRunDir, expectedRunName, detachedFile) {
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
function classifyRunDir(stateDir, realRuns, full, name, opts, now, checkLocks) {
    const quarantinedOrigName = parseQuarantinedRunName(name);
    const expectedRunName = quarantinedOrigName ?? name;
    const canonicalFull = realPath(full) ?? full;
    const expectedRunDir = quarantinedOrigName !== null
        ? join(realRuns, quarantinedOrigName)
        : canonicalFull;
    const lifecycle = readLifecycle(full);
    const detachedFile = readDetachedSummary(full, expectedRunName);
    const detached = detachedFile.summary;
    const summary = readResultSummary(full, expectedRunDir, expectedRunName, detachedFile);
    // Read-only lock inspection (acquires NO locks): report active/running locks
    // before lifecycle/TTL reasons while keeping young/starting runs race-free.
    if (checkLocks) {
        if (summary.target !== null) {
            const busyTarget = lockBusyMessage(stateDir, realPath(summary.target) ?? summary.target, summary.target);
            if (busyTarget !== null)
                return { action: "keep", reason: busyTarget };
        }
        const busyRun = lockBusyMessage(stateDir, canonicalFull, full);
        if (busyRun !== null)
            return { action: "keep", reason: busyRun };
    }
    // Provably dead (SIGKILLed) detached run without result.json: reclaimable once past TTL and unlocked.
    if (detached !== null
        && !summary.exists
        && (lifecycle === null || lifecycle.state === "active" || (lifecycle.state === "finalized" && lifecycle.note === "crashed"))) {
        let activityMs = detached.startedAtMs;
        if (lifecycle !== null) {
            const lcMs = Date.parse(lifecycle.updated_at);
            if (!Number.isFinite(lcMs)) {
                return { action: "keep", reason: "invalid lifecycle updated_at (manual cleanup required)" };
            }
            activityMs = Math.max(activityMs, lcMs);
        }
        if (now - activityMs < opts.olderThanMs) {
            const youngReason = lifecycle?.state === "active" ? "protected state: active" : "newer than TTL";
            return { action: "keep", reason: youngReason };
        }
        if (detached.state === "starting" && detached.pid === 0) {
            if (lifecycle === null) {
                return { action: "keep", reason: "protected state: active" };
            }
            if (lifecycle.state === "active" && isProcessAliveNonZombie(lifecycle.pid)) {
                return { action: "keep", reason: "protected state: active" };
            }
        }
        else {
            if (!isDetachedPidDeadOrMismatched(detached.pid, expectedRunName)) {
                return { action: "keep", reason: "protected state: active" };
            }
            if (lifecycle !== null && lifecycle.state === "active" && lifecycle.pid !== detached.pid) {
                if (!isDetachedPidDeadOrMismatched(lifecycle.pid, expectedRunName)) {
                    return { action: "keep", reason: "protected state: active" };
                }
            }
        }
        const reason = quarantinedOrigName !== null
            ? "expired crashed/dead detached run (resumed quarantine)"
            : "expired crashed/dead detached run";
        return { action: "delete", reason, target: null };
    }
    // Provably dead active run without detached.json and without result.json (e.g. crashed foreground
    // worker or launcher killed before writing detached.json): reclaimable once past TTL and unlocked,
    // checking only liveness/zombie status so live foreground workers are never misclassified.
    if (!detachedFile.exists
        && !summary.exists
        && lifecycle !== null
        && lifecycle.state === "active") {
        const lcMs = Date.parse(lifecycle.updated_at);
        if (!Number.isFinite(lcMs)) {
            return { action: "keep", reason: "invalid lifecycle updated_at (manual cleanup required)" };
        }
        if (now - lcMs < opts.olderThanMs) {
            return { action: "keep", reason: "protected state: active" };
        }
        if (isProcessAliveNonZombie(lifecycle.pid)) {
            return { action: "keep", reason: "protected state: active" };
        }
        const reason = quarantinedOrigName !== null
            ? "expired crashed/dead active run (resumed quarantine)"
            : "expired crashed/dead active run";
        return { action: "delete", reason, target: null };
    }
    if (lifecycle === null) {
        // Empty .gc-<hex>-<run> directory left behind if rmdirSync failed after all files were removed.
        if (quarantinedOrigName !== null && !detachedFile.exists && !summary.exists) {
            const remnant = isQuarantineMetadataOnlyRemnant(full);
            if (remnant.ok && remnant.empty) {
                return { action: "delete", reason: "empty quarantine directory (resumed quarantine)", target: null };
            }
        }
        return { action: "keep", reason: "unknown/corrupt lifecycle (manual cleanup required)" };
    }
    let effectiveState = lifecycle.state;
    if (lifecycle.state === "active" && summary.exists) {
        const lcMs = Date.parse(lifecycle.updated_at);
        if (!Number.isFinite(lcMs)) {
            return { action: "keep", reason: "invalid lifecycle updated_at (manual cleanup required)" };
        }
        const activityMs = detached !== null ? Math.max(detached.startedAtMs, lcMs) : lcMs;
        if (now - activityMs < opts.olderThanMs) {
            return { action: "keep", reason: "protected state: active" };
        }
        if (!isActiveRunProvablyDead(lifecycle, detachedFile, expectedRunName)) {
            return { action: "keep", reason: "protected state: active" };
        }
        effectiveState = "finalized";
    }
    if (isProtectedState(effectiveState)) {
        return { action: "keep", reason: `protected state: ${effectiveState}` };
    }
    const parsedTime = Date.parse(lifecycle.updated_at);
    if (!Number.isFinite(parsedTime)) {
        return { action: "keep", reason: "invalid lifecycle updated_at (manual cleanup required)" };
    }
    if (now - parsedTime < opts.olderThanMs) {
        return { action: "keep", reason: "newer than TTL" };
    }
    // Quarantine whose payload and result.json were already deleted before a transient unlink error on
    // detached.json or lifecycle.json: keep retry GC resumable instead of stranding as corrupt.
    if (quarantinedOrigName !== null
        && !summary.exists
        && (effectiveState === "applied" || effectiveState === "finalized")) {
        const detachedSafe = !detachedFile.exists
            || (detached !== null && (detached.pid === 0 || isDetachedPidDeadOrMismatched(detached.pid, expectedRunName)));
        if (detachedSafe && isQuarantineMetadataOnlyRemnant(full).ok) {
            return { action: "delete", reason: "expired quarantine cleanup remnant (resumed quarantine)", target: null };
        }
    }
    if (!summary.readable || !summary.consistent || summary.outcome === null) {
        return { action: "keep", reason: "corrupt/inconsistent result.json (manual cleanup required)" };
    }
    if (effectiveState === "applied"
        && (summary.role !== "worker"
            || (summary.outcome !== "CLEAN_RESULT" && summary.outcome !== "VERIFY_DIRTY")
            || summary.verdict !== "DONE"
            || !summary.sweepOk)) {
        return { action: "keep", reason: "applied lifecycle inconsistent with result.json (manual cleanup required)" };
    }
    if (effectiveState === "finalized") {
        const isUnappliedValid = summary.role === "worker" && (summary.outcome === "CLEAN_RESULT" || summary.outcome === "VERIFY_DIRTY");
        if (isUnappliedValid && !opts.includeUnapplied) {
            return {
                action: "keep",
                reason: `unapplied ${summary.outcome} (pass --include-unapplied to delete)`,
            };
        }
    }
    const baseReason = effectiveState === "applied"
        ? "expired applied run"
        : `expired ${effectiveState} run (${summary.outcome})`;
    const reason = quarantinedOrigName !== null ? `${baseReason} (resumed quarantine)` : baseReason;
    return { action: "delete", reason, target: summary.target };
}
function isProtectedState(state) {
    return state === "active" || state === "applying" || state === "partial";
}
function lockHolderPid(dir) {
    let fd;
    try {
        fd = openNoFollowSync(join(dir, "pid"), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    }
    catch {
        return null;
    }
    let closeFailed = false;
    let pid = null;
    try {
        const stat = fstatSync(fd);
        if (stat.isFile() && stat.size <= 4096) {
            const content = readFileSync(fd, "utf8").trim();
            pid = parsePid(content.split(" ")[0]);
        }
    }
    catch {
        pid = null;
    }
    finally {
        try {
            closeSync(fd);
        }
        catch {
            closeFailed = true;
        }
    }
    return closeFailed ? null : pid;
}
function lockBusyMessage(stateDir, key, what) {
    const info = inspectLock(stateDir, key);
    if (!info.held)
        return null;
    if (info.pid === null || info.alive) {
        return info.kind === "worker" ? `a worker run is active for ${what}`
            : info.kind === "reader" ? `a reader run is active for ${what}`
                : `another ${info.kind} is running for ${what}`;
    }
    return null;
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
export function runGc(stateDir, opts) {
    const result = {
        dry_run: opts.dryRun,
        deleted: [],
        kept: [],
        errors: [],
    };
    const now = Date.now();
    const runsDir = join(stateDir, "runs");
    let realRuns = null;
    try {
        const stat = lstatSync(runsDir);
        if (stat.isDirectory())
            realRuns = realpathSync.native(runsDir);
    }
    catch {
        realRuns = null;
    }
    if (realRuns !== null) {
        let entries;
        try {
            entries = readdirSync(realRuns).sort();
        }
        catch (error) {
            result.errors.push({
                name: "runs",
                kind: "run",
                action: "error",
                reason: `cannot list ${realRuns}: ${error instanceof Error ? error.message : String(error)}`,
                path: realRuns,
            });
            entries = [];
        }
        for (const name of entries) {
            if (name === "." || name === "..")
                continue;
            const full = join(realRuns, name);
            let stat;
            try {
                stat = lstatSync(full);
            }
            catch {
                continue;
            }
            if (stat.isSymbolicLink()) {
                result.kept.push({ name, kind: "run", action: "keep", reason: "symlink not followed", path: full });
                continue;
            }
            if (stat.isFile()) {
                const match = READER_LOG_RE.exec(name);
                if (match === null || !match[1]) {
                    result.kept.push({ name, kind: "reader-log", action: "keep", reason: "not a ds-worker reader log", path: full });
                    continue;
                }
                const ageMs = now - stat.mtimeMs;
                if (ageMs < opts.olderThanMs) {
                    result.kept.push({ name, kind: "reader-log", action: "keep", reason: "newer than TTL", path: full });
                    continue;
                }
                const stemKey = join(realRuns, match[1]);
                if (opts.dryRun) {
                    const busy = lockBusyMessage(stateDir, stemKey, match[1]);
                    if (busy !== null) {
                        result.kept.push({ name, kind: "reader-log", action: "keep", reason: busy, path: full });
                    }
                    else {
                        result.deleted.push({ name, kind: "reader-log", action: "delete", reason: "expired reader log", path: full });
                    }
                    continue;
                }
                let releaseReader = null;
                try {
                    releaseReader = lock(stateDir, stemKey, match[1], [], "gc");
                    const cur = lstatSync(full);
                    if (!cur.isFile() || cur.ino !== stat.ino || Date.now() - cur.mtimeMs < opts.olderThanMs) {
                        result.kept.push({ name, kind: "reader-log", action: "keep", reason: "changed or newer than TTL", path: full });
                        continue;
                    }
                    unlinkSync(full);
                    result.deleted.push({ name, kind: "reader-log", action: "delete", reason: "expired reader log", path: full });
                }
                catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    if (error instanceof LockHeldError) {
                        result.kept.push({ name, kind: "reader-log", action: "keep", reason: msg, path: full });
                    }
                    else {
                        result.errors.push({ name, kind: "reader-log", action: "error", reason: msg, path: full });
                    }
                }
                finally {
                    if (releaseReader !== null)
                        try {
                            releaseReader();
                        }
                        catch { }
                }
                continue;
            }
            if (!stat.isDirectory()) {
                result.kept.push({ name, kind: "run", action: "keep", reason: "not a directory or regular file", path: full });
                continue;
            }
            // Lock-free pre-check: skip active, young, corrupt, or unapplied runs WITHOUT taking any lock
            // so concurrent starting --detach runs are never raced or killed by gc.
            const pre = classifyRunDir(stateDir, realRuns, full, name, opts, now, true);
            if (pre.action === "keep") {
                result.kept.push({ name, kind: "run", action: "keep", reason: pre.reason, path: full });
                continue;
            }
            if (opts.dryRun) {
                result.deleted.push({ name, kind: "run", action: "delete", reason: pre.reason, path: full });
                continue;
            }
            const releases = [];
            const warnings = [];
            try {
                if (pre.target !== null) {
                    releases.push(lock(stateDir, realPath(pre.target) ?? pre.target, pre.target, warnings, "gc"));
                }
                releases.push(lock(stateDir, realPath(full) ?? full, full, warnings, "gc"));
                let curStat;
                try {
                    curStat = lstatSync(full);
                }
                catch {
                    continue;
                }
                if (curStat.isSymbolicLink() || !curStat.isDirectory()) {
                    result.kept.push({ name, kind: "run", action: "keep", reason: "changed to symlink or non-directory", path: full });
                    continue;
                }
                const post = classifyRunDir(stateDir, realRuns, full, name, opts, Date.now(), false);
                if (post.action === "keep") {
                    result.kept.push({ name, kind: "run", action: "keep", reason: post.reason, path: full });
                    continue;
                }
                if (post.target !== pre.target) {
                    result.kept.push({ name, kind: "run", action: "keep", reason: "run target changed during gc", path: full });
                    continue;
                }
                const reason = post.reason;
                const quarantine = name.startsWith(".gc-") ? full : join(realRuns, `.gc-${randomBytes(6).toString("hex")}-${name}`);
                if (quarantine !== full)
                    renameSync(full, quarantine);
                let left;
                try {
                    left = removeRunInHelperSandboxSync(quarantine, stateDir, "contents", opts.sandbox);
                }
                catch (error) {
                    result.errors.push({ name, kind: "run", action: "error", path: quarantine,
                        reason: `quarantined at ${quarantine}, cleanup failed: ${error instanceof Error ? error.message : String(error)}` });
                    continue;
                }
                if (left.length > 0) {
                    result.errors.push({
                        name,
                        kind: "run",
                        action: "error",
                        reason: `quarantined at ${quarantine}, leftover: ${left.join(", ")}`,
                        path: quarantine,
                    });
                }
                else {
                    result.deleted.push({ name, kind: "run", action: "delete", reason, path: full });
                }
            }
            catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                if (error instanceof LockHeldError) {
                    result.kept.push({ name, kind: "run", action: "keep", reason: msg, path: full });
                }
                else {
                    result.errors.push({ name, kind: "run", action: "error", reason: msg, path: full });
                }
            }
            finally {
                for (const release of releases.reverse()) {
                    try {
                        release();
                    }
                    catch { }
                }
            }
        }
    }
    const locksDir = join(stateDir, "locks");
    const locksDirLong = toWin32LongPath(locksDir);
    let lockEntries = [];
    try {
        if (lstatSync(locksDirLong).isDirectory())
            lockEntries = readdirSync(locksDirLong).sort();
    }
    catch {
        lockEntries = [];
    }
    const lockGraceMs = Math.max(opts.olderThanMs, LOCK_MIN_GRACE_MS);
    const newStageRe = /^\.new-([1-9]\d*)-[a-f0-9]+$/;
    const releaseStageRe = /^(?:[a-f0-9]{64}(?:\.break)?)?\.release-([1-9]\d*)-[a-f0-9]+$/;
    for (const name of lockEntries) {
        if (!name.startsWith(".new-") && !name.startsWith(".stale-") && !name.includes(".release-") && !name.includes(".break"))
            continue;
        const full = join(locksDir, name);
        const fullLong = toWin32LongPath(full);
        let stat;
        try {
            stat = lstatSync(fullLong);
        }
        catch {
            continue;
        }
        if (stat.isSymbolicLink() || !stat.isDirectory())
            continue;
        const newMatch = newStageRe.exec(name);
        const relMatch = releaseStageRe.exec(name);
        const pid = lockHolderPid(fullLong);
        if (pid === null && (newMatch !== null || relMatch !== null)) {
            const namePid = parsePid((newMatch ?? relMatch)[1]);
            const ageMs = now - stat.mtimeMs;
            const eligible = newMatch !== null
                ? (namePid !== null && !isProcessAliveNonZombie(namePid) && ageMs >= opts.olderThanMs)
                : ((namePid !== null && !isProcessAliveNonZombie(namePid) && ageMs >= opts.olderThanMs) || ageMs >= Math.max(opts.olderThanMs, 5_000));
            if (!eligible) {
                result.kept.push({ name, kind: "lock", action: "keep", reason: "lock holder still alive", path: full });
                continue;
            }
            let inner;
            try {
                inner = readdirSync(fullLong);
            }
            catch {
                result.kept.push({ name, kind: "lock", action: "keep", reason: "unreadable/invalid lock pid", path: full });
                continue;
            }
            const validEmpty = inner.length === 0 || (inner.length === 1 && inner[0] === "pid");
            let zeroPid = false;
            if (validEmpty && inner.length === 1) {
                try {
                    const pSt = lstatSync(toWin32LongPath(join(full, "pid")));
                    zeroPid = !pSt.isSymbolicLink() && pSt.isFile() && pSt.size === 0;
                }
                catch {
                    zeroPid = false;
                }
            }
            if (!validEmpty || (inner.length === 1 && !zeroPid)) {
                result.kept.push({ name, kind: "lock", action: "keep", reason: "unreadable/invalid lock pid", path: full });
                continue;
            }
            if (opts.dryRun) {
                result.deleted.push({ name, kind: "lock", action: "delete", reason: "abandoned empty lock artifact", path: full });
                continue;
            }
            try {
                if (inner.length === 1) {
                    const pidLong = toWin32LongPath(join(full, "pid"));
                    try {
                        const pSt = lstatSync(pidLong);
                        if (!pSt.isSymbolicLink() && pSt.isFile() && pSt.size === 0)
                            unlinkSync(pidLong);
                    }
                    catch (e) {
                        if (!absent(e))
                            throw e;
                    }
                }
                rmdirSync(fullLong);
                result.deleted.push({ name, kind: "lock", action: "delete", reason: "abandoned empty lock artifact", path: full });
            }
            catch (error) {
                const code = error?.code;
                if (code === "ENOTEMPTY") {
                    result.kept.push({ name, kind: "lock", action: "keep", reason: "unreadable/invalid lock pid", path: full });
                }
                else if (!absent(error)) {
                    result.errors.push({ name, kind: "lock", action: "error", reason: `could not remove ${full}: ${error instanceof Error ? error.message : String(error)}`, path: full });
                }
            }
            continue;
        }
        if (now - stat.mtimeMs < lockGraceMs)
            continue;
        if (pid === null || isProcessAliveNonZombie(pid)) {
            result.kept.push({
                name,
                kind: "lock",
                action: "keep",
                reason: pid === null ? "unreadable/invalid lock pid" : "lock holder still alive",
                path: full,
            });
            continue;
        }
        if (opts.dryRun) {
            result.deleted.push({ name, kind: "lock", action: "delete", reason: "expired dead-holder lock leftover", path: full });
            continue;
        }
        const left = removeRun(full);
        if (left.length > 0) {
            result.errors.push({ name, kind: "lock", action: "error", reason: `could not remove ${left.join(", ")}`, path: full });
        }
        else {
            result.deleted.push({ name, kind: "lock", action: "delete", reason: "expired dead-holder lock leftover", path: full });
        }
    }
    const epochInitRe = /^\.lock-epochs-init-([1-9]\d*)-[a-f0-9]+$/;
    const stateDirLong = toWin32LongPath(stateDir);
    let stateEntries = [];
    try {
        if (lstatSync(stateDirLong).isDirectory())
            stateEntries = readdirSync(stateDirLong).sort();
    }
    catch {
        stateEntries = [];
    }
    for (const name of stateEntries) {
        const m = epochInitRe.exec(name);
        if (m === null)
            continue;
        const namePid = parsePid(m[1]);
        const full = join(stateDir, name);
        const fullLong = toWin32LongPath(full);
        let stat;
        try {
            stat = lstatSync(fullLong);
        }
        catch {
            continue;
        }
        if (stat.isSymbolicLink())
            continue;
        const ageMs = now - stat.mtimeMs;
        const eligible = (namePid !== null && !isProcessAliveNonZombie(namePid) && ageMs >= opts.olderThanMs)
            || ageMs >= Math.max(opts.olderThanMs, 60_000);
        if (!eligible)
            continue;
        if (stat.isFile()) {
            if (opts.dryRun) {
                result.deleted.push({ name, kind: "lock", action: "delete", reason: "abandoned lock-epochs init artifact", path: full });
                continue;
            }
            try {
                unlinkSync(fullLong);
                result.deleted.push({ name, kind: "lock", action: "delete", reason: "abandoned lock-epochs init artifact", path: full });
            }
            catch (error) {
                if (!absent(error)) {
                    result.errors.push({ name, kind: "lock", action: "error", reason: `could not remove ${full}: ${error instanceof Error ? error.message : String(error)}`, path: full });
                }
            }
            continue;
        }
        if (!stat.isDirectory())
            continue;
        let inner;
        try {
            inner = readdirSync(fullLong);
        }
        catch {
            result.kept.push({ name, kind: "lock", action: "keep", reason: "unexpected entries in lock-epochs init dir", path: full });
            continue;
        }
        const validShape = inner.length === 0 || (inner.length === 1 && inner[0] === "table.bin");
        let validTable = false;
        if (validShape && inner.length === 1) {
            try {
                const tSt = lstatSync(toWin32LongPath(join(full, "table.bin")));
                validTable = !tSt.isSymbolicLink() && tSt.isFile() && tSt.size <= 32_768;
            }
            catch {
                validTable = false;
            }
        }
        if (!validShape || (inner.length === 1 && !validTable)) {
            result.kept.push({ name, kind: "lock", action: "keep", reason: "unexpected entries in lock-epochs init dir", path: full });
            continue;
        }
        if (opts.dryRun) {
            result.deleted.push({ name, kind: "lock", action: "delete", reason: "abandoned lock-epochs init artifact", path: full });
            continue;
        }
        try {
            if (inner.length === 1) {
                const tableLong = toWin32LongPath(join(full, "table.bin"));
                try {
                    const tSt = lstatSync(tableLong);
                    if (!tSt.isSymbolicLink() && tSt.isFile() && tSt.size <= 32_768)
                        unlinkSync(tableLong);
                }
                catch (e) {
                    if (!absent(e))
                        throw e;
                }
            }
            rmdirSync(fullLong);
            result.deleted.push({ name, kind: "lock", action: "delete", reason: "abandoned lock-epochs init artifact", path: full });
        }
        catch (error) {
            const code = error?.code;
            if (code === "ENOTEMPTY") {
                result.kept.push({ name, kind: "lock", action: "keep", reason: "unexpected entries in lock-epochs init dir", path: full });
            }
            else if (!absent(error)) {
                result.errors.push({ name, kind: "lock", action: "error", reason: `could not remove ${full}: ${error instanceof Error ? error.message : String(error)}`, path: full });
            }
        }
    }
    return result;
}
