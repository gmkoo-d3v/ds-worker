import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fchmodSync, fsyncSync, linkSync, openSync, renameSync, rmSync, writeFileSync, } from "node:fs";
import { join } from "node:path";
import { readJsonResultFile } from "./apply.mjs";
import { RESULT_MAX_BYTES, serializeBoundedResultJson } from "./detach-result-format.mjs";
import { IS_WIN32, openNoFollowSync } from "./io.mjs";
function sleepSyncMs(ms) {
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
export function writeResultFileAtomicExclusive(runDir, record, redact, beforePublish) {
    const tmp = join(runDir, `.result-${randomBytes(8).toString("hex")}`);
    const final = join(runDir, "result.json");
    const fd = openNoFollowSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
        if (!IS_WIN32)
            fchmodSync(fd, 0o600);
        const safe = serializeBoundedResultJson(record, redact, RESULT_MAX_BYTES);
        writeFileSync(fd, safe);
        fsyncSync(fd);
    }
    catch (err) {
        try {
            closeSync(fd);
        }
        catch { }
        try {
            rmSync(tmp, { force: true });
        }
        catch { }
        throw err;
    }
    closeSync(fd);
    try {
        beforePublish?.();
    }
    catch (err) {
        rmSync(tmp, { force: true });
        throw err;
    }
    try {
        linkSync(tmp, final);
        rmSync(tmp, { force: true });
        fsyncDir(runDir);
        return true;
    }
    catch (error) {
        const code = error.code;
        if (code === "EEXIST") {
            rmSync(tmp, { force: true });
            return false;
        }
        if (code === "EPERM" || code === "EXDEV" || code === "ENOTSUP" || code === "EACCES") {
            if (readJsonResultFile(final, RESULT_MAX_BYTES).exists) {
                rmSync(tmp, { force: true });
                return false;
            }
            try {
                renameWithWinRetry(tmp, final);
                fsyncDir(runDir);
                return true;
            }
            catch (renameErr) {
                rmSync(tmp, { force: true });
                throw renameErr;
            }
        }
        rmSync(tmp, { force: true });
        throw error;
    }
}
