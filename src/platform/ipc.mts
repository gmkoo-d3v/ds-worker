import { closeSync, constants, fstatSync, readSync, writeSync } from "node:fs";
import { absent, openNoFollowSync } from "../io.mts";

export interface BoundedReadOptions {
  readonly maxBytes: number;
  readonly limitError: string;
  readonly chunkBytes?: number;
}

export function readBoundedFd(fd: number, opts: BoundedReadOptions): string {
  if (opts.chunkBytes !== undefined && (!Number.isSafeInteger(opts.chunkBytes) || opts.chunkBytes < 1)) {
    throw new RangeError("invalid chunk size");
  }
  const data = readChunks(fd, opts.maxBytes, opts.chunkBytes);
  if (data === null) throw new Error(opts.limitError);
  return data.toString("utf8");
}

export function readFdBounded(fd: number, maxBytes: number): Buffer | null {
  return readChunks(fd, maxBytes);
}

function readChunks(fd: number, maxBytes: number, chunkBytes = 64 * 1024): Buffer | null {
  const parts: Buffer[] = [];
  const chunk = Buffer.alloc(Math.min(chunkBytes, maxBytes + 1));
  let total = 0;
  const limit = maxBytes + 1;
  while (total < limit) {
    const n = readSync(fd, chunk, 0, Math.min(chunk.length, limit - total), null);
    if (n === 0) break;
    parts.push(Buffer.from(chunk.subarray(0, n)));
    total += n;
  }
  if (total > maxBytes) return null;
  return Buffer.concat(parts);
}

export function readSmallNoFollow(file: string, maxBytes: number, expected?: { dev: number; ino: number }): string | null {
  let fd = -1;
  try {
    fd = openNoFollowSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || (expected && (st.dev !== expected.dev || st.ino !== expected.ino))) return null;
    const buf = Buffer.alloc(maxBytes);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch {}
    }
  }
}

export function readBoundedRegularText(filePath: string, maxBytes: number): { exists: boolean; text: string | null } {
  let fd: number;
  try {
    fd = openNoFollowSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    return { exists: !absent(error), text: null };
  }
  let text: string | null = null;
  try {
    const stat = fstatSync(fd);
    if (stat.isFile() && stat.size <= maxBytes) text = readFdBounded(fd, maxBytes)?.toString("utf8") ?? null;
  } catch {
  } finally {
    try { closeSync(fd); } catch { text = null; }
  }
  return { exists: true, text };
}

export function writeReply(
  fd: number,
  payload: unknown,
  opts: { maxBytes: number; overflow: "throw" | { ok: false; output: string } },
): void {
  let buf = Buffer.from(JSON.stringify(payload), "utf8");
  if (buf.length > opts.maxBytes) {
    if (opts.overflow === "throw") throw new Error(`helper response exceeds ${Math.floor(opts.maxBytes / (1024 * 1024))} MiB limit`);
    buf = Buffer.from(JSON.stringify(opts.overflow), "utf8");
  }
  let off = 0;
  while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
  closeSync(fd);
}
