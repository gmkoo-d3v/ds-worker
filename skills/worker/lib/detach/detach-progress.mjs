import { closeSync, constants, fstatSync, readSync } from "node:fs";
import { join } from "node:path";
import { openNoFollowSync } from "../platform/io.mjs";
export const DEFAULT_PROGRESS_INTERVAL_SEC = 60;
export const MAX_TIMER_MS = 2_147_483_647;
const STDERR_TAIL_MAX_BYTES = 32 * 1024;
const STDERR_TAIL_LINES = 20;
export function readTailNoFollow(filePath, maxLines = STDERR_TAIL_LINES, maxBytes = STDERR_TAIL_MAX_BYTES) {
    if (maxLines <= 0 || maxBytes <= 0)
        return "";
    let fd;
    try {
        fd = openNoFollowSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    }
    catch {
        return "";
    }
    try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.size === 0)
            return "";
        const toRead = Math.min(st.size, maxBytes);
        const offset = Math.max(0, st.size - toRead);
        const buf = Buffer.alloc(toRead);
        let readTotal = 0;
        while (readTotal < toRead) {
            const n = readSync(fd, buf, readTotal, toRead - readTotal, offset + readTotal);
            if (n === 0)
                break;
            readTotal += n;
        }
        const text = buf.subarray(0, readTotal).toString("utf8");
        const lines = text.split("\n");
        if (lines.length > 0 && lines[lines.length - 1] === "")
            lines.pop();
        return lines.slice(-maxLines).join("\n");
    }
    catch {
        return "";
    }
    finally {
        try {
            closeSync(fd);
        }
        catch { }
    }
}
class ProgressHeartbeat {
    timer = null;
    role;
    startMs;
    write;
    constructor(role, startMs, write) {
        this.role = role;
        this.startMs = startMs;
        this.write = write;
    }
    start(delayMs) {
        this.timer = setInterval(() => {
            const elapsedSec = Math.max(1, Math.round((performance.now() - this.startMs) / 1000));
            const { write } = this;
            write(`[ds-worker] ${this.role} running (${elapsedSec}s elapsed)\n`);
        }, delayMs);
        this.timer.unref();
    }
    stop() {
        if (this.timer === null)
            return;
        clearInterval(this.timer);
        this.timer = null;
    }
}
export function startProgressHeartbeat(role, intervalSec, quiet, startMs = performance.now(), write = (line) => { process.stderr.write(line); }) {
    if (quiet || !Number.isFinite(intervalSec) || intervalSec <= 0) {
        return () => { };
    }
    const delayMs = Math.min(Math.floor(intervalSec * 1000), MAX_TIMER_MS);
    if (delayMs <= 0)
        return () => { };
    const heartbeat = new ProgressHeartbeat(role, startMs, write);
    heartbeat.start(delayMs);
    return () => heartbeat.stop();
}
export function computeElapsedSec(startedAt, endMs) {
    if (startedAt === null)
        return null;
    const startMs = Date.parse(startedAt);
    if (!Number.isFinite(startMs))
        return null;
    return Math.max(0, Math.round((endMs - startMs) / 1000));
}
export function readStderrLines(runDir, meta, redact) {
    const detachedErr = join(runDir, "detached.stderr.log");
    const fallbackErr = join(runDir, "stderr.log");
    const primary = meta !== null ? detachedErr : fallbackErr;
    let raw = readTailNoFollow(primary);
    let chosen = primary;
    if (raw === "" && primary !== fallbackErr) {
        const fb = readTailNoFollow(fallbackErr);
        if (fb !== "") {
            raw = fb;
            chosen = fallbackErr;
        }
    }
    if (raw === "") {
        return { stderrLog: primary, lines: [], lastProgress: null };
    }
    const safe = redact(raw);
    const lines = safe.split("\n").filter((l) => l.length > 0);
    const lastProgress = lines.length > 0 ? lines[lines.length - 1] : null;
    return { stderrLog: chosen, lines, lastProgress };
}
