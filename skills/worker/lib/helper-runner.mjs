import { closeSync, readSync, realpathSync, writeSync } from "node:fs";
import { join } from "node:path";
import { DeadlineExceeded } from "./process-watchdog.mjs";
import { fileURLToPath } from "node:url";
import { capture, captureVerifyChanges } from "./capture.mjs";
import { foldPath } from "./io.mjs";
import { removeRun } from "./isolated-copy.mjs";
const MAX_REQ_BYTES = 16 * 1024 * 1024;
const MAX_RES_BYTES = 16 * 1024 * 1024;
export function serializeCapture(c) {
    return {
        changed: c.changed,
        excluded: c.excluded,
        postExcluded: c.postExcluded,
        postExcludedMeta: [...c.postExcludedMeta.entries()],
        refusedMeta: [...c.refusedMeta.entries()],
        flagged: c.flagged,
        ignored: c.ignored,
        patch: c.patch,
        sha256: c.sha256,
        baseTree: c.baseTree,
        workTree: c.workTree,
        postScan: [...c.postScan.entries()],
    };
}
export function deserializeCapture(s) {
    return {
        changed: s.changed,
        excluded: s.excluded,
        postExcluded: s.postExcluded,
        postExcludedMeta: new Map(s.postExcludedMeta),
        refusedMeta: new Map(s.refusedMeta),
        flagged: s.flagged,
        ignored: s.ignored,
        patch: s.patch,
        sha256: s.sha256,
        baseTree: s.baseTree,
        workTree: s.workTree,
        postScan: new Map(s.postScan),
    };
}
function readBoundedFd(fd, maxBytes) {
    const parts = [];
    const chunk = Buffer.alloc(64 * 1024);
    let total = 0;
    while (total <= maxBytes) {
        const n = readSync(fd, chunk, 0, Math.min(chunk.length, maxBytes + 1 - total), null);
        if (n === 0)
            break;
        parts.push(Buffer.from(chunk.subarray(0, n)));
        total += n;
    }
    if (total > maxBytes)
        throw new Error("helper request exceeds 16 MiB limit");
    return Buffer.concat(parts).toString("utf8");
}
function writeReply(payload) {
    const buf = Buffer.from(JSON.stringify(payload), "utf8");
    if (buf.length > MAX_RES_BYTES) {
        throw new Error("helper response exceeds 16 MiB limit");
    }
    let off = 0;
    while (off < buf.length) {
        off += writeSync(3, buf, off, buf.length - off);
    }
    closeSync(3);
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
        const reqText = readBoundedFd(0, MAX_REQ_BYTES);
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
            // A concurrent rename can leave entries behind the directory scan.
            // Re-scan once inside this helper, then report any persistent leftovers.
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
