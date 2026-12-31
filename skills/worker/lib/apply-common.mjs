import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, fsyncSync, openSync, readSync, renameSync, unlinkSync } from "node:fs";
import { IS_WIN32 } from "./io.mjs";
export class Refused extends Error {
}
export function text(error) {
    return error instanceof Error ? error.message : String(error);
}
export function sha256(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
}
export const READ_CHUNK_BYTES = 64 * 1024;
export function readFdBounded(fd, maxBytes) {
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
export function sleepSyncMs(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
export function renameWithWinRetry(src, dst) {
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
export function unlinkWithWinRetry(target) {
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
export function fsyncDir(dir) {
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
