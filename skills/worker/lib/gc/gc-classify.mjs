import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { alive, isProcessAliveNonZombie, readLifecycle } from "../apply/apply.mjs";
import { readProcessInfo } from "../platform/process-info.mjs";
import { IS_WIN32, absent, realPath } from "../platform/io.mjs";
import { readDetachedSummary, readResultSummary } from "./gc-metadata.mjs";
import { lockBusyMessage } from "./gc-locks.mjs";
const GC_QUARANTINE_RE = /^\.gc-[0-9a-fA-F]{6,32}-(.+)$/;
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
function classifyDetachedWithoutResult(detached, lifecycle, expectedRunName, quarantinedOrigName, opts, now) {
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
export function classifyRunDir(stateDir, realRuns, full, name, opts, now, checkLocks) {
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
    if (detached !== null
        && !summary.exists
        && (lifecycle === null || lifecycle.state === "active" || (lifecycle.state === "finalized" && lifecycle.note === "crashed"))) {
        return classifyDetachedWithoutResult(detached, lifecycle, expectedRunName, quarantinedOrigName, opts, now);
    }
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
