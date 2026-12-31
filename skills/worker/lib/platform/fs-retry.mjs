import { chmodSync, closeSync, constants, fsyncSync, linkSync, openSync, readlinkSync, renameSync, symlinkSync, unlinkSync, writeSync, } from "node:fs";
import { IS_WIN32, absent, openNoFollowSync } from "./io.mjs";
export class SharedArraySleeper {
    buf;
    constructor() {
        this.buf = new Int32Array(new SharedArrayBuffer(4));
    }
    sleep(ms) {
        Atomics.wait(this.buf, 0, 0, ms);
    }
}
const DEFAULT_SLEEPER = new SharedArraySleeper();
export function sleepSyncMs(ms) {
    DEFAULT_SLEEPER.sleep(ms);
}
export const WIN_RENAME_BASIC_POLICY = {
    maxAttempts: 3,
    delayMs: 20,
    codes: new Set(["EPERM", "EBUSY"]),
    chmodBeforeRetry: "none",
};
export const WIN_RENAME_EACCES_POLICY = {
    ...WIN_RENAME_BASIC_POLICY,
    codes: new Set([...WIN_RENAME_BASIC_POLICY.codes, "EACCES"]),
};
export const WIN_RENAME_CHMOD_POLICY = {
    ...WIN_RENAME_EACCES_POLICY,
    chmodBeforeRetry: "each",
    chmodBothOnRename: true,
};
export const WIN_UNLINK_THROW_POLICY = {
    ...WIN_RENAME_EACCES_POLICY,
    chmodBeforeRetry: "each",
};
export const WIN_UNLINK_TREE_POLICY = {
    ...WIN_UNLINK_THROW_POLICY,
    maxAttempts: 4,
    chmodBeforeRetry: "once",
};
function makeWritable(target) {
    try {
        chmodSync(target, 0o666);
    }
    catch { }
}
export class FsRetry {
    sleeper;
    isWin32;
    constructor(sleeper = DEFAULT_SLEEPER, isWin32 = IS_WIN32) {
        this.sleeper = sleeper;
        this.isWin32 = isWin32;
    }
    rename(src, dst, policy) {
        for (let attempt = 1;; attempt++) {
            try {
                renameSync(src, dst);
                return;
            }
            catch (error) {
                const code = error?.code;
                if (!this.isWin32 || attempt >= policy.maxAttempts || !code || !policy.codes.has(code))
                    throw error;
                if (policy.chmodBothOnRename && (code === "EPERM" || code === "EACCES")) {
                    makeWritable(dst);
                    makeWritable(src);
                }
                this.sleeper.sleep(policy.delayMs);
            }
        }
    }
    unlink(target, policy) {
        const tree = policy.chmodBeforeRetry === "once";
        for (let attempt = 1;; attempt++) {
            try {
                unlinkSync(target);
                return;
            }
            catch (error) {
                if (tree && absent(error))
                    return;
                if (!this.isWin32 || attempt >= policy.maxAttempts)
                    throw error;
                const code = error?.code;
                if ((!tree || attempt === 1) && (!code || !policy.codes.has(code)))
                    throw error;
                if (policy.chmodBeforeRetry === "each" || (tree && attempt === 1))
                    makeWritable(target);
                if (!tree || attempt > 1)
                    this.sleeper.sleep(policy.delayMs);
            }
        }
    }
    unlinkBestEffort(target, policy) {
        try {
            this.unlink(target, policy);
            return true;
        }
        catch (error) {
            return absent(error);
        }
    }
}
export function fsyncDir(dir, opts = {}) {
    if (IS_WIN32)
        return;
    let fd = -1;
    try {
        fd = opts.noFollow ? openNoFollowSync(dir, constants.O_RDONLY) : openSync(dir, constants.O_RDONLY);
        fsyncSync(fd);
    }
    catch {
    }
    finally {
        if (fd >= 0) {
            if (opts.ignoreCloseError ?? !opts.noFollow) {
                try {
                    closeSync(fd);
                }
                catch { }
            }
            else {
                closeSync(fd);
            }
        }
    }
}
export function writeAllSync(fd, data) {
    let off = 0;
    while (off < data.length)
        off += writeSync(fd, data, off, data.length - off);
}
export function restoreMovedEntryBestEffort(savedPath, dest, wasSymlink, asJunction = IS_WIN32) {
    try {
        if (wasSymlink) {
            const target = readlinkSync(savedPath, { encoding: "buffer" });
            if (IS_WIN32 && asJunction)
                symlinkSync(target, dest, "junction");
            else
                symlinkSync(target, dest);
        }
        else {
            linkSync(savedPath, dest);
        }
        unlinkSync(savedPath);
        return true;
    }
    catch {
        return false;
    }
}
