import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readlinkSync, readSync, realpathSync, rmdirSync, statSync, symlinkSync, } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { IS_WIN32, foldPath, openNoFollowSync } from "./io.mjs";
import { READ_CHUNK_BYTES } from "./apply-common.mjs";
export class ApplyGuard {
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
    pinLongPath(parts, create, written) {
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
        return { curAbs, curPin };
    }
    enterRoot() {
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
    }
    enterSubdirectories(parts, create, written) {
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
        return { curAbs, curPin };
    }
    verifyPinnedPath(curAbs, pinnedReal) {
        const foldedPinned = foldPath(pinnedReal);
        const foldedRoot = foldPath(this.rootReal);
        const rootPrefix = foldedRoot.endsWith(sep) ? foldedRoot : `${foldedRoot}${sep}`;
        if (foldedPinned !== foldPath(curAbs) || (foldedPinned !== foldedRoot && !foldedPinned.startsWith(rootPrefix))) {
            throw new Error(`pinned directory ${pinnedReal} diverges from ${curAbs} (possible ancestor swap)`);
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
                const pinned = this.pinLongPath(parts, create, written);
                if (pinned === null)
                    return null;
                const { curAbs, curPin } = pinned;
                if (/^\\\\/.test(this.rootReal)) {
                    this.verifyPinnedPath(curAbs, realpathSync.native(curAbs));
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
                this.verifyPinnedPath(curAbs, realpathSync.native("."));
                this.verifyChain(parts, curPin);
                return fn({ dir: curAbs, parts, dirPin: curPin, leaf, isRoot: parts.length === 0, noChdir: false });
            }
            this.enterRoot();
            const pinned = this.enterSubdirectories(parts, create, written);
            if (pinned === null)
                return null;
            const { curAbs, curPin } = pinned;
            this.verifyPinnedPath(curAbs, realpathSync.native("."));
            this.verifyChain(parts, curPin);
            return fn({ dir: curAbs, parts, dirPin: curPin, leaf, isRoot: parts.length === 0, noChdir: false });
        }
        finally {
            try {
                process.chdir(origCwd);
            }
            catch {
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
export function sameNode(a, b) {
    return a.dev === b.dev && a.ino === b.ino;
}
export function sameLeafStat(a, b) {
    return a.dev === b.dev
        && a.ino === b.ino
        && a.size === b.size
        && a.ctimeNs === b.ctimeNs
        && a.mtimeNs === b.mtimeNs
        && a.mode === b.mode;
}
export function verifyLeafBefore(finalTarget, relPath, before, hash, op) {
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
