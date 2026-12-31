import { randomBytes } from "node:crypto";
import { closeSync, constants, copyFileSync, fchmodSync, fstatSync, linkSync, lstatSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync, } from "node:fs";
import { join } from "node:path";
import { IS_WIN32, foldPath, openNoFollowSync } from "../platform/io.mjs";
import { checkApplySegments, sameNode, verifyLeafBefore } from "./apply-guard.mjs";
import { restoreRescueLeaf, archiveOrUnlinkRescue, moveLeafToRescue } from "./apply-rescue.mjs";
function cleanupTempSafe(tempTarget, tempPin, guard, parts, dirPin) {
    if (tempPin !== null) {
        try {
            const cur = lstatSync(tempTarget, { bigint: true });
            if (sameNode(cur, tempPin)) {
                unlinkSync(tempTarget);
            }
        }
        catch {
        }
        return;
    }
    if (guard.isChainIntact(parts, dirPin)) {
        rmSync(tempTarget, { force: true });
    }
}
function checkWriteTarget(finalTarget, change) {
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
    return existing;
}
function publishNewFile(tempTarget, finalTarget, change, guard, parts, dirPin) {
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
            return true;
        }
        else {
            throw error;
        }
    }
    return false;
}
function verifyPublishedLink(finalTarget, bytes) {
    const postLink = lstatSync(finalTarget, { bigint: true });
    if (!postLink.isSymbolicLink() || !readlinkSync(finalTarget, { encoding: "buffer" }).equals(bytes)) {
        throw new Error(`applied symlink changed after create (possible ancestor swap)`);
    }
}
export function put(guard, change, blobs, hash, written, rescueDir, onMutated) {
    const after = change.after;
    if (after === null)
        return;
    const bytes = blobs.get(after.oid);
    if (bytes === undefined)
        throw new Error(`blob ${after.oid} for ${change.path} was not read`);
    guard.withPinnedDir(change.path, true, written, ({ dir, parts, dirPin, leaf, isRoot, noChdir }) => {
        const tempLeaf = `.ds-worker-${randomBytes(8).toString("hex")}`;
        const rescueLeaf = `.ds-worker-rescue-${randomBytes(8).toString("hex")}`;
        const useAbs = isRoot || noChdir;
        const tempTarget = useAbs ? join(dir, tempLeaf) : tempLeaf;
        const rescueTarget = useAbs ? join(dir, rescueLeaf) : rescueLeaf;
        checkApplySegments([leaf]);
        const finalTarget = useAbs ? join(dir, leaf) : leaf;
        let tempPin = null;
        try {
            guard.verifyChain(parts, dirPin);
            const existing = checkWriteTarget(finalTarget, change);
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
                verifyPublishedLink(finalTarget, bytes);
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
                publishedByCopy = publishNewFile(tempTarget, finalTarget, change, guard, parts, dirPin);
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
                verifyPublishedLink(finalTarget, bytes);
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
export function remove(guard, change, hash, written, rescueDir, onMutated) {
    if (change.before === null) {
        throw new Error(`${change.path} delete change is missing before state`);
    }
    const before = change.before;
    const ran = guard.withPinnedDir(change.path, false, written, ({ dir, parts, dirPin, leaf, isRoot, noChdir }) => {
        const rescueLeaf = `.ds-worker-rescue-${randomBytes(8).toString("hex")}`;
        const useAbs = isRoot || noChdir;
        const rescueTarget = useAbs ? join(dir, rescueLeaf) : rescueLeaf;
        checkApplySegments([leaf]);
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
