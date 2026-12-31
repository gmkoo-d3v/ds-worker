import { randomBytes, createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, readlinkSync, readSync, renameSync, rmSync, writeFileSync, } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { IS_WIN32, absent, openNoFollowSync } from "./io.mjs";
import { candidates, scanTree } from "./isolated-copy-tree.mjs";
import { DeadlineExceeded } from "./process-watchdog.mjs";
import { must, remainingMs } from "./capture-git.mjs";
import { linkRisk, isFlagged, ignoredBy, within } from "./capture-ignore.mjs";
import { hashSide, writeTree, readBlobs, unreadable, lsTreeEntries } from "./capture-trees.mjs";
const COMPARE_CHUNK_BYTES = 64 * 1024;
function readFullChunk(fd, buf, expected) {
    let total = 0;
    while (total < expected) {
        const n = readSync(fd, buf, total, expected - total, null);
        if (n === 0)
            break;
        total += n;
    }
    return total;
}
function compareUnchangedSideBySide(workRoot, baseRoot, unchangedPaths, postScan, baseScan, deadlineMs) {
    const workBuf = Buffer.allocUnsafe(COMPARE_CHUNK_BYTES);
    const baseBuf = Buffer.allocUnsafe(COMPARE_CHUNK_BYTES);
    for (let i = 0; i < unchangedPaths.length; i += 1) {
        if ((i & 255) === 0)
            remainingMs(deadlineMs);
        const rel = unchangedPaths[i];
        const workMeta = postScan.get(rel);
        const baseMeta = baseScan.get(rel);
        if (workMeta === undefined || baseMeta === undefined) {
            throw new Error(`post-A manifest consistency check failed: unchanged path differs from base: ${rel}`);
        }
        const workKind = workMeta[0];
        const baseKind = baseMeta[0];
        if (workKind !== baseKind || (workKind !== "f" && workKind !== "l")) {
            throw new Error(`post-A manifest consistency check failed: unchanged path differs from base: ${rel}`);
        }
        const workAbs = join(workRoot, rel);
        const baseAbs = join(baseRoot, rel);
        if (workKind === "l") {
            const workTarget = readlinkSync(workAbs, { encoding: "buffer" });
            const baseTarget = readlinkSync(baseAbs, { encoding: "buffer" });
            if (!workTarget.equals(baseTarget)) {
                throw new Error(`post-A manifest consistency check failed: unchanged path differs from base: ${rel}`);
            }
            continue;
        }
        let workFd;
        let baseFd;
        try {
            workFd = openNoFollowSync(workAbs, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
            baseFd = openNoFollowSync(baseAbs, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
            const workStat = fstatSync(workFd);
            const baseStat = fstatSync(baseFd);
            if (!workStat.isFile() ||
                !baseStat.isFile() ||
                workStat.size !== baseStat.size ||
                (!IS_WIN32 && ((workStat.mode & 0o100) !== 0) !== ((baseStat.mode & 0o100) !== 0))) {
                throw new Error(`post-A manifest consistency check failed: unchanged path differs from base: ${rel}`);
            }
            let left = workStat.size;
            while (left > 0) {
                const want = Math.min(COMPARE_CHUNK_BYTES, left);
                const workRead = readFullChunk(workFd, workBuf, want);
                const baseRead = readFullChunk(baseFd, baseBuf, want);
                if (workRead !== want || baseRead !== want || workBuf.compare(baseBuf, 0, want, 0, want) !== 0) {
                    throw new Error(`post-A manifest consistency check failed: unchanged path differs from base: ${rel}`);
                }
                left -= want;
            }
            if (readSync(workFd, workBuf, 0, 1, null) !== 0 || readSync(baseFd, baseBuf, 0, 1, null) !== 0) {
                throw new Error(`post-A manifest consistency check failed: unchanged path differs from base: ${rel}`);
            }
        }
        finally {
            if (workFd !== undefined)
                closeSync(workFd);
            if (baseFd !== undefined)
                closeSync(baseFd);
        }
    }
}
function pathStatMeta(abs) {
    try {
        const stat = lstatSync(abs, { bigint: true });
        const kind = stat.isDirectory() ? "dir"
            : stat.isSymbolicLink() ? "link"
                : stat.isFile() ? "file"
                    : stat.isFIFO() ? "fifo"
                        : stat.isSocket() ? "socket"
                            : stat.isCharacterDevice() ? "chr"
                                : stat.isBlockDevice() ? "blk"
                                    : "other";
        return `${kind}\0${stat.ino}\0${kind === "dir" ? "" : stat.ctimeNs}`;
    }
    catch (error) {
        if (absent(error))
            return "absent";
        throw error;
    }
}
function sleepSyncMs(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function writeFileAtomic(dest, bytes, mode) {
    const dir = dirname(dest);
    const tmp = join(dir, `.${randomBytes(8).toString("hex")}.tmp`);
    const fd = openNoFollowSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
    try {
        writeFileSync(fd, bytes);
        fsyncSync(fd);
    }
    finally {
        closeSync(fd);
    }
    const maxAttempts = IS_WIN32 ? 3 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
            renameSync(tmp, dest);
            return;
        }
        catch (error) {
            const code = error?.code;
            if (IS_WIN32 && attempt + 1 < maxAttempts && (code === "EPERM" || code === "EBUSY")) {
                sleepSyncMs(20);
                continue;
            }
            rmSync(tmp, { force: true });
            throw error;
        }
    }
}
function compareUnchangedPaths(work, base, postScan2, baseScan, changed, ignored, refused, deadlineMs) {
    const changedSet = new Set(changed);
    const ignoredSet = new Set(ignored);
    const refusedSet = new Set(refused);
    const unchangedSet = new Set();
    for (const [p, meta] of postScan2.scan) {
        if (!meta.startsWith("d ") && !within(p, postScan2.excluded) && !refusedSet.has(p) && !changedSet.has(p) && !ignoredSet.has(p))
            unchangedSet.add(p);
    }
    for (const [p, meta] of baseScan.scan) {
        if (!meta.startsWith("d ") && !within(p, postScan2.excluded) && !refusedSet.has(p) && !changedSet.has(p) && !ignoredSet.has(p))
            unchangedSet.add(p);
    }
    for (const p of unchangedSet) {
        if (!postScan2.scan.has(p)) {
            throw new Error(`post-A manifest consistency check failed: path in base/ missing from work/: ${p}`);
        }
    }
    const unchangedPaths = [...unchangedSet];
    if (unchangedPaths.length > 0) {
        compareUnchangedSideBySide(work, base, unchangedPaths, postScan2.scan, baseScan.scan, deadlineMs);
    }
}
export function capture(run, before, excludedAtCopy, ignoreRules = false, deadlineMs) {
    remainingMs(deadlineMs);
    const root = resolve(run);
    const gitDir = join(root, "private.git");
    const base = join(root, "base");
    const work = join(root, "work");
    if (!existsSync(gitDir))
        must(gitDir, ["init", "-q", "--bare"], { timeoutMs: remainingMs(deadlineMs) });
    const after = scanTree(work, [], deadlineMs);
    const excluded = [...excludedAtCopy];
    for (const e of after.excluded) {
        if (!excluded.some((x) => x.path === e.path))
            excluded.push(e);
    }
    const paths = candidates(before, after.scan).filter((path) => !within(path, excluded));
    const baseEntries = hashSide(gitDir, base, paths, () => remainingMs(deadlineMs));
    const workEntries = hashSide(gitDir, work, paths, () => remainingMs(deadlineMs));
    const ignored = ignoreRules ? ignoredBy(gitDir, base, paths.filter((path) => baseEntries.get(path) !== workEntries.get(path)), deadlineMs) : [];
    for (const path of ignored) {
        baseEntries.delete(path);
        workEntries.delete(path);
    }
    let baseSide = writeTree(gitDir, "base", baseEntries, "capture", () => remainingMs(deadlineMs));
    let workSide = writeTree(gitDir, "work", workEntries, "capture", () => remainingMs(deadlineMs));
    const refused = paths.filter((path) => (baseEntries.has(path) && !baseSide.stored.has(path)) || (workEntries.has(path) && !workSide.stored.has(path)));
    if (refused.length > 0) {
        for (const path of refused) {
            baseEntries.delete(path);
            workEntries.delete(path);
            excluded.push({ path, reason: "repository metadata" });
        }
        baseSide = writeTree(gitDir, "base", baseEntries, "capture", () => remainingMs(deadlineMs));
        workSide = writeTree(gitDir, "work", workEntries, "capture", () => remainingMs(deadlineMs));
    }
    const changed = paths.filter((path) => baseEntries.get(path) !== workEntries.get(path));
    const oids = new Map(changed.flatMap((path) => {
        const entry = workEntries.get(path);
        return entry === undefined ? [] : [[path, entry.slice(entry.indexOf(" ") + 1)]];
    }));
    const blobs = readBlobs(gitDir, [...oids.values()], undefined, remainingMs(deadlineMs));
    const written = new Map([...oids].map(([path, oid]) => [path, blobs.get(oid) ?? Buffer.alloc(0)]));
    const hidden = new Set(unreadable(gitDir, baseSide.tree, workSide.tree, written, remainingMs(deadlineMs)));
    const riskyLink = (path) => {
        const entry = workEntries.get(path);
        if (entry === undefined || !entry.startsWith("120000 "))
            return false;
        const bytes = written.get(path);
        return bytes === undefined || linkRisk(path, bytes) !== "ok";
    };
    const patchBytes = must(gitDir, ["diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", baseSide.tree, workSide.tree], { timeoutMs: remainingMs(deadlineMs) });
    const patch = join(root, "change.patch");
    writeFileAtomic(patch, patchBytes, 0o600);
    const postScan2 = scanTree(work, [], deadlineMs);
    const baseScan = scanTree(base, [], deadlineMs);
    const exclDiff = diffExcludedMeta(after.excludedMeta, postScan2.excludedMeta);
    if (exclDiff.length > 0) {
        throw new Error(`post-A manifest consistency check failed: excluded entries drifted (${exclDiff.join(", ")})`);
    }
    const drift = candidates(after.scan, postScan2.scan).filter((p) => !within(p, excluded));
    if (drift.length > 0) {
        throw new Error(`post-A manifest consistency check failed: work/ changed during capture (${drift.join(", ")})`);
    }
    if (changed.length > 0) {
        const rehashed = hashSide(gitDir, work, changed, () => remainingMs(deadlineMs), false);
        for (const p of changed) {
            if (workEntries.get(p) !== rehashed.get(p)) {
                throw new Error(`post-A manifest consistency check failed: content mismatch for ${p}`);
            }
        }
    }
    compareUnchangedPaths(work, base, postScan2, baseScan, changed, ignored, refused, deadlineMs);
    const refusedMeta = new Map();
    for (const p of refused) {
        refusedMeta.set(p, pathStatMeta(join(work, p)));
    }
    remainingMs(deadlineMs);
    return {
        changed,
        excluded,
        postExcluded: postScan2.excluded,
        postExcludedMeta: postScan2.excludedMeta,
        refusedMeta,
        flagged: changed.filter((path) => isFlagged(path) || hidden.has(path) || riskyLink(path)),
        ignored,
        patch,
        sha256: createHash("sha256").update(patchBytes).digest("hex"),
        baseTree: baseSide.tree,
        workTree: workSide.tree,
        postScan: postScan2.scan,
    };
}
function diffExcludedMeta(before, after) {
    const diffs = [];
    for (const [path, val] of after) {
        if (!before.has(path))
            diffs.push(`+${path}`);
        else if (before.get(path) !== val)
            diffs.push(`~${path}`);
    }
    for (const path of before.keys()) {
        if (!after.has(path))
            diffs.push(`-${path}`);
    }
    return diffs.sort();
}
function baselineEntries(gitDir, base, candPaths, captureA, deadlineMs) {
    const changedSet = new Set(captureA.changed);
    const workTreeEntries = candPaths.some((p) => changedSet.has(p))
        ? lsTreeEntries(gitDir, captureA.workTree, remainingMs(deadlineMs))
        : new Map();
    const fromBasePaths = candPaths.filter((p) => !changedSet.has(p));
    const baseHashed = fromBasePaths.length > 0 ? hashSide(gitDir, base, fromBasePaths, () => remainingMs(deadlineMs)) : new Map();
    const preEntries = new Map();
    for (const p of candPaths) {
        if (changedSet.has(p)) {
            const fromA = workTreeEntries.get(p);
            if (fromA !== undefined)
                preEntries.set(p, fromA);
        }
        else {
            const fromBase = baseHashed.get(p);
            if (fromBase !== undefined)
                preEntries.set(p, fromBase);
        }
    }
    return preEntries;
}
export function captureVerifyChanges(run, postA, captureA, ignoreRules = false, deadlineMs, cancel) {
    const checkCancel = () => {
        if (cancel?.aborted)
            throw new Error("interrupted during verify_changes scan");
    };
    try {
        checkCancel();
        remainingMs(deadlineMs);
        const root = resolve(run);
        const gitDir = join(root, "private.git");
        const base = join(root, "base");
        const work = join(root, "work");
        const postVerify = scanTree(work, [], deadlineMs);
        checkCancel();
        remainingMs(deadlineMs);
        const exclDiff = diffExcludedMeta(captureA.postExcludedMeta, postVerify.excludedMeta);
        if (exclDiff.length > 0) {
            return {
                state: "failed",
                dirty: null,
                error: `verify changed excluded/unrepresentable entries: ${exclDiff.join(", ")}`,
            };
        }
        for (const [p, prevMeta] of captureA.refusedMeta) {
            if (pathStatMeta(join(work, p)) !== prevMeta) {
                return {
                    state: "failed",
                    dirty: null,
                    error: `verify modified refused metadata path: ${p}`,
                };
            }
        }
        const candPaths = candidates(postA, postVerify.scan).filter((path) => !within(path, postVerify.excluded));
        if (candPaths.length === 0) {
            checkCancel();
            remainingMs(deadlineMs);
            return { state: "ok", dirty: false, paths: [] };
        }
        const preEntries = baselineEntries(gitDir, base, candPaths, captureA, deadlineMs);
        const postEntries = hashSide(gitDir, work, candPaths, () => remainingMs(deadlineMs));
        const diffCandidates = candPaths.filter((p) => preEntries.get(p) !== postEntries.get(p));
        const ignored = ignoreRules && diffCandidates.length > 0
            ? ignoredBy(gitDir, base, diffCandidates, deadlineMs)
            : [];
        for (const p of ignored) {
            preEntries.delete(p);
            postEntries.delete(p);
        }
        const remainingPaths = candPaths.filter((p) => preEntries.get(p) !== postEntries.get(p));
        if (remainingPaths.length === 0) {
            checkCancel();
            remainingMs(deadlineMs);
            return { state: "ok", dirty: false, paths: [], ...(ignored.length > 0 ? { ignored } : {}) };
        }
        checkCancel();
        const preSide = writeTree(gitDir, "pre", preEntries, "verify", () => remainingMs(deadlineMs));
        const postSide = writeTree(gitDir, "post", postEntries, "verify", () => remainingMs(deadlineMs));
        const refused = remainingPaths.filter((p) => (preEntries.has(p) && !preSide.stored.has(p)) || (postEntries.has(p) && !postSide.stored.has(p)));
        if (refused.length > 0) {
            return {
                state: "failed",
                dirty: null,
                error: `verify modified repository metadata paths: ${refused.join(", ")}`,
            };
        }
        const dirtyPaths = candPaths.filter((p) => preEntries.get(p) !== postEntries.get(p));
        if (dirtyPaths.length === 0) {
            checkCancel();
            remainingMs(deadlineMs);
            return { state: "ok", dirty: false, paths: [], ...(ignored.length > 0 ? { ignored } : {}) };
        }
        const patchBytes = must(gitDir, ["diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", preSide.tree, postSide.tree], { timeoutMs: remainingMs(deadlineMs) });
        checkCancel();
        remainingMs(deadlineMs);
        const diffPath = join(root, "verify.patch");
        writeFileAtomic(diffPath, patchBytes, 0o600);
        if (deadlineMs !== undefined && performance.now() >= deadlineMs) {
            try {
                rmSync(diffPath, { force: true });
            }
            catch { }
            throw new DeadlineExceeded("max-runtime exceeded during verify_changes scan");
        }
        return {
            state: "ok",
            dirty: true,
            paths: dirtyPaths,
            diff_path: diffPath,
            ...(ignored.length > 0 ? { ignored } : {}),
        };
    }
    catch (error) {
        if (error instanceof DeadlineExceeded)
            throw error;
        return { state: "failed", dirty: null, error: error instanceof Error ? error.message : String(error) };
    }
}
