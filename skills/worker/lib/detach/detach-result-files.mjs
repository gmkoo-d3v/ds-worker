import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fsyncSync, linkSync, rmSync, writeFileSync, } from "node:fs";
import { join } from "node:path";
import { readJsonResultFile } from "../apply/apply.mjs";
import { RESULT_MAX_BYTES, serializeBoundedResultJson } from "./detach-result-format.mjs";
import { IS_WIN32, openNoFollowSync } from "../platform/io.mjs";
import { fsyncDir, renameWithWinRetry } from "../apply/apply-common.mjs";
export { fsyncDir, renameWithWinRetry };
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
