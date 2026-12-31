import { randomBytes } from "node:crypto";
import { lstatSync, readdirSync, realpathSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { lock, LockHeldError } from "../apply/apply.mjs";
import { realPath } from "../platform/io.mjs";
import { removeRunInHelperSandboxSync } from "../hands/hands.mjs";
import { lockBusyMessage, collectLocks } from "./gc-locks.mjs";
import { classifyRunDir } from "./gc-classify.mjs";
export const DEFAULT_GC_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const READER_LOG_RE = /^(\d{8}-\d{6}-\d+(?:-[0-9a-f]{4})?-(?:explorer|reviewer|critic|direct))\.(?:ndjson|json|stderr|verify)$/;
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
class GcCollector {
    context;
    constructor(context) {
        this.context = context;
    }
    collect() {
        const { realRuns, result } = this.context;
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
                stat = lstatSync(full, { bigint: true });
            }
            catch {
                continue;
            }
            if (stat.isSymbolicLink()) {
                result.kept.push({ name, kind: "run", action: "keep", reason: "symlink not followed", path: full });
                continue;
            }
            if (stat.isFile()) {
                this.collectReaderLog(name, full, stat);
                continue;
            }
            if (!stat.isDirectory()) {
                result.kept.push({ name, kind: "run", action: "keep", reason: "not a directory or regular file", path: full });
                continue;
            }
            this.collectRun(name, full);
        }
    }
    releaseLock(name, path, release) {
        try {
            release();
        }
        catch (error) {
            this.context.result.errors.push({ name, path, kind: "lock", action: "error", reason: `lock release failed: ${error}` });
        }
    }
    collectReaderLog(name, full, stat) {
        const { stateDir, realRuns, opts, now, result } = this.context;
        const match = READER_LOG_RE.exec(name);
        if (match === null || !match[1]) {
            result.kept.push({ name, kind: "reader-log", action: "keep", reason: "not a ds-worker reader log", path: full });
            return;
        }
        const ageMs = now - Number(stat.mtimeMs);
        if (ageMs < opts.olderThanMs) {
            result.kept.push({ name, kind: "reader-log", action: "keep", reason: "newer than TTL", path: full });
            return;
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
            return;
        }
        let releaseReader = null;
        try {
            releaseReader = lock(stateDir, stemKey, match[1], [], "gc");
            const cur = lstatSync(full, { bigint: true });
            if (!cur.isFile() || cur.dev !== stat.dev || cur.ino !== stat.ino || Date.now() - Number(cur.mtimeMs) < opts.olderThanMs) {
                result.kept.push({ name, kind: "reader-log", action: "keep", reason: "changed or newer than TTL", path: full });
                return;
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
            if (releaseReader)
                this.releaseLock(name, full, releaseReader);
        }
    }
    collectRun(name, full) {
        const { stateDir, realRuns, opts, now, result } = this.context;
        const pre = classifyRunDir(stateDir, realRuns, full, name, opts, now, true);
        if (pre.action === "keep") {
            result.kept.push({ name, kind: "run", action: "keep", reason: pre.reason, path: full });
            return;
        }
        if (opts.dryRun) {
            result.deleted.push({ name, kind: "run", action: "delete", reason: pre.reason, path: full });
            return;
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
                return;
            }
            if (curStat.isSymbolicLink() || !curStat.isDirectory()) {
                result.kept.push({ name, kind: "run", action: "keep", reason: "changed to symlink or non-directory", path: full });
                return;
            }
            const post = classifyRunDir(stateDir, realRuns, full, name, opts, Date.now(), false);
            if (post.action === "keep") {
                result.kept.push({ name, kind: "run", action: "keep", reason: post.reason, path: full });
                return;
            }
            if (post.target !== pre.target) {
                result.kept.push({ name, kind: "run", action: "keep", reason: "run target changed during gc", path: full });
                return;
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
                return;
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
                this.releaseLock(name, full, release);
            }
        }
    }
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
        new GcCollector({ stateDir, realRuns, opts, now, result }).collect();
    }
    collectLocks(stateDir, opts, now, result);
    return result;
}
