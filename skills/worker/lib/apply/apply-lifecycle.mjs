import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { absent, openNoFollowSync } from "../platform/io.mjs";
import { text, readFdBounded, renameWithWinRetry, fsyncDir } from "./apply-common.mjs";
const LIFECYCLE_STATES = new Set(["active", "finalized", "applying", "applied", "partial"]);
const LIFECYCLE_MAX_BYTES = 64 * 1024;
export function writeLifecycle(run, state, note) {
    const payload = {
        state,
        pid: process.pid,
        updated_at: new Date().toISOString(),
        ...(note === undefined ? {} : { note }),
    };
    const tmp = join(run, `.lifecycle-${randomBytes(8).toString("hex")}`);
    const final = join(run, "lifecycle.json");
    const fd = openNoFollowSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
        writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`);
        fsyncSync(fd);
    }
    finally {
        closeSync(fd);
    }
    try {
        renameWithWinRetry(tmp, final);
        fsyncDir(run);
    }
    catch (error) {
        rmSync(tmp, { force: true });
        throw error;
    }
}
export function readLifecycleDetailed(run) {
    let fd;
    try {
        fd = openNoFollowSync(join(run, "lifecycle.json"), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    }
    catch (error) {
        const code = error?.code;
        if (absent(error))
            return { status: "absent" };
        if (code === "ELOOP")
            return { status: "invalid" };
        return { status: "read_error", error: text(error) };
    }
    let raw;
    let closeError;
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > LIFECYCLE_MAX_BYTES)
            return { status: "invalid" };
        const buf = readFdBounded(fd, LIFECYCLE_MAX_BYTES);
        if (buf === null)
            return { status: "invalid" };
        raw = buf.toString("utf8");
    }
    catch (error) {
        return { status: "read_error", error: text(error) };
    }
    finally {
        try {
            closeSync(fd);
        }
        catch (closeErr) {
            closeError = closeErr;
        }
    }
    if (closeError !== undefined)
        return { status: "read_error", error: text(closeError) };
    try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object")
            return { status: "invalid" };
        const rec = parsed;
        if (typeof rec.state !== "string" || !LIFECYCLE_STATES.has(rec.state))
            return { status: "invalid" };
        if (typeof rec.pid !== "number" || !Number.isInteger(rec.pid) || rec.pid <= 0)
            return { status: "invalid" };
        if (typeof rec.updated_at !== "string" || rec.updated_at === "" || !Number.isFinite(Date.parse(rec.updated_at)))
            return { status: "invalid" };
        return {
            status: "ok",
            record: {
                state: rec.state,
                pid: rec.pid,
                updated_at: rec.updated_at,
                ...(typeof rec.note === "string" ? { note: rec.note } : {}),
            },
        };
    }
    catch {
        return { status: "invalid" };
    }
}
export function readLifecycle(run) {
    const res = readLifecycleDetailed(run);
    return res.status === "ok" ? res.record : null;
}
