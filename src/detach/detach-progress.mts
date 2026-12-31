import { closeSync, constants, fstatSync, readSync } from "node:fs";
import { join } from "node:path";
import type { DetachedMetadata } from "./detach-meta.mts";
import { openNoFollowSync } from "../platform/io.mts";

export const DEFAULT_PROGRESS_INTERVAL_SEC = 60;
export const MAX_TIMER_MS = 2_147_483_647;
const STDERR_TAIL_MAX_BYTES = 32 * 1024;
const STDERR_TAIL_LINES = 20;

export function readTailNoFollow(
  filePath: string,
  maxLines = STDERR_TAIL_LINES,
  maxBytes = STDERR_TAIL_MAX_BYTES,
): string {
  if (maxLines <= 0 || maxBytes <= 0) return "";
  let fd: number;
  try {
    fd = openNoFollowSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch {
    return "";
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size === 0) return "";
    const toRead = Math.min(st.size, maxBytes);
    const offset = Math.max(0, st.size - toRead);
    const buf = Buffer.alloc(toRead);
    let readTotal = 0;
    while (readTotal < toRead) {
      const n = readSync(fd, buf, readTotal, toRead - readTotal, offset + readTotal);
      if (n === 0) break;
      readTotal += n;
    }
    const text = buf.subarray(0, readTotal).toString("utf8");
    const lines = text.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return lines.slice(-maxLines).join("\n");
  } catch {
    return "";
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
}

class ProgressHeartbeat {
  private timer: NodeJS.Timeout | null = null;
  private readonly role: string;
  private readonly startMs: number;
  private readonly write: (line: string) => void;

  constructor(role: string, startMs: number, write: (line: string) => void) {
    this.role = role;
    this.startMs = startMs;
    this.write = write;
  }

  start(delayMs: number): void {
    this.timer = setInterval(() => {
      const elapsedSec = Math.max(1, Math.round((performance.now() - this.startMs) / 1000));
      const { write } = this;
      write(`[ds-worker] ${this.role} running (${elapsedSec}s elapsed)\n`);
    }, delayMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
  }
}

export function startProgressHeartbeat(
  role: string,
  intervalSec: number,
  quiet: boolean,
  startMs = performance.now(),
  write: (line: string) => void = (line) => { process.stderr.write(line); },
): () => void {
  if (quiet || !Number.isFinite(intervalSec) || intervalSec <= 0) {
    return () => {};
  }
  const delayMs = Math.min(Math.floor(intervalSec * 1000), MAX_TIMER_MS);
  if (delayMs <= 0) return () => {};
  const heartbeat = new ProgressHeartbeat(role, startMs, write);
  heartbeat.start(delayMs);
  return () => heartbeat.stop();
}

export function computeElapsedSec(startedAt: string | null, endMs: number): number | null {
  if (startedAt === null) return null;
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return null;
  return Math.max(0, Math.round((endMs - startMs) / 1000));
}

export function readStderrLines(
  runDir: string,
  meta: DetachedMetadata | null,
  redact: (s: string) => string,
): { stderrLog: string; lines: string[]; lastProgress: string | null } {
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
  const lastProgress = lines.length > 0 ? lines[lines.length - 1]! : null;
  return { stderrLog: chosen, lines, lastProgress };
}
