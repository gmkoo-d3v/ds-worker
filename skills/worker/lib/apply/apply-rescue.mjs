import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, copyFileSync, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, readlinkSync, readSync, symlinkSync, unlinkSync, writeFileSync, } from "node:fs";
import { basename, join } from "node:path";
import { IS_WIN32, openNoFollowSync } from "../platform/io.mjs";
import { text, sha256, READ_CHUNK_BYTES, renameWithWinRetry, unlinkWithWinRetry, fsyncDir } from "./apply-common.mjs";
import { sameNode, sameLeafStat } from "./apply-guard.mjs";
function sameRescuedLeafStat(a, b) {
    return a.dev === b.dev
        && a.ino === b.ino
        && a.size === b.size
        && a.mtimeNs === b.mtimeNs
        && a.mode === b.mode;
}
export function restoreRescueLeaf(rescueTarget, finalTarget, isSymlink) {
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
export function archiveOrUnlinkRescue(rescueTarget, expectedStat, relPath, isSymlink, rescueDir, onMutated) {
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
export function moveLeafToRescue(finalTarget, rescueTarget, relPath, before, existingStat, hash, op, onMutated) {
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
