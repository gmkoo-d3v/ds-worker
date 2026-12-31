import { realpathSync } from "node:fs";
import { readBoundedFd, writeReply as writeIpcReply } from "./platform/ipc.mjs";
import { join } from "node:path";
import { DeadlineExceeded } from "./platform/process-watchdog.mjs";
import { fileURLToPath } from "node:url";
import { capture, captureVerifyChanges } from "./workspace/capture.mjs";
import { serializeCapture, deserializeCapture } from "./workspace/capture-serial.mjs";
import { foldPath } from "./platform/io.mjs";
import { removeRun } from "./workspace/isolated-copy.mjs";
const MAX_REQ_BYTES = 16 * 1024 * 1024;
const MAX_RES_BYTES = 16 * 1024 * 1024;
export { serializeCapture, deserializeCapture };
function writeReply(payload) {
    writeIpcReply(3, payload, { maxBytes: MAX_RES_BYTES, overflow: "throw" });
}
function childDeadlineMs(remainingMs) {
    if (remainingMs === undefined)
        return undefined;
    if (!Number.isFinite(remainingMs) || remainingMs < 0)
        throw new Error("invalid helper time budget");
    return performance.now() + remainingMs;
}
function isEntrypoint() {
    const argv1 = process.argv[1];
    if (!argv1)
        return false;
    try {
        return foldPath(fileURLToPath(import.meta.url)) === foldPath(realpathSync.native(argv1));
    }
    catch {
        return false;
    }
}
if (isEntrypoint()) {
    try {
        const op = process.argv[2] ?? "";
        const reqText = readBoundedFd(0, { maxBytes: MAX_REQ_BYTES, limitError: "helper request exceeds 16 MiB limit" });
        if (op === "capture-a") {
            const req = JSON.parse(reqText);
            const deadline = childDeadlineMs(req.remainingMs);
            const beforeScan = new Map(req.before);
            const result = capture(req.run, beforeScan, req.excluded, req.ignoreRules, deadline);
            writeReply({ ok: true, capture: serializeCapture(result) });
        }
        else if (op === "capture-b") {
            const req = JSON.parse(reqText);
            const deadline = childDeadlineMs(req.remainingMs);
            const cap = deserializeCapture(req.capture);
            const vc = captureVerifyChanges(req.run, cap.postScan, cap, req.ignoreRules, deadline);
            writeReply({ ok: true, verifyChanges: vc });
        }
        else if (op === "remove-run") {
            const req = JSON.parse(reqText);
            let remaining = req.scope === "copies"
                ? ["base", "work"].flatMap((name) => removeRun(join(req.target, name)))
                : removeRun(req.target, req.scope === "contents");
            if (req.scope !== "copies" && remaining.length > 0) {
                remaining = removeRun(req.target, req.scope === "contents");
            }
            writeReply({ ok: true, remaining });
        }
        else {
            writeReply({ ok: false, error: `unknown helper op '${op}'` });
        }
    }
    catch (error) {
        try {
            writeReply({ ok: false, timedOut: error instanceof DeadlineExceeded, error: error instanceof Error ? error.message : String(error) });
        }
        catch {
            process.exitCode = 1;
        }
    }
}
