import { accessSync, closeSync, constants, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { delimiter, join, sep } from "node:path";

const CHUNK = 64 * 1024;

export function absent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export function realPath(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if (absent(error)) return null;
    throw error;
  }
}

export function insideFolder(path: string, folder: string): boolean {
  const here = realPath(path);
  const there = realPath(folder);
  if (here === null || there === null) return false;
  return here === there || here.startsWith(there.endsWith(sep) ? there : `${there}${sep}`);
}

export function headLines(file: string, count: number): string {
  if (count <= 0) return "";
  let fd: number;
  try { fd = openSync(file, "r"); } catch { return ""; }
  try {
    const parts: Buffer[] = [];
    const buffer = Buffer.alloc(CHUNK);
    let lines = 0;
    while (lines < count) {
      let read: number;
      try { read = readSync(fd, buffer, 0, CHUNK, null); } catch { break; }
      if (read === 0) break;
      const chunk = buffer.subarray(0, read);
      let cut = chunk.length;
      for (let i = 0; i < chunk.length; i += 1) {
        if (chunk[i] === 0x0a) {
          lines += 1;
          if (lines === count) { cut = i + 1; break; }
        }
      }
      parts.push(Buffer.from(chunk.subarray(0, cut)));
      if (lines >= count) break;
    }
    return Buffer.concat(parts).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export function tailLines(file: string, count: number): string {
  if (count <= 0) return "";
  let fd: number;
  try { fd = openSync(file, "r"); } catch { return ""; }
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return "";
    const buffer = Buffer.alloc(CHUNK);
    const chunks: Buffer[] = [];
    let position = size;
    let newlines = 0;
    let endsWithNewline = false;
    let first = true;
    while (position > 0 && newlines < count + 1) {
      const length = Math.min(CHUNK, position);
      position -= length;
      let read: number;
      try { read = readSync(fd, buffer, 0, length, position); } catch { break; }
      if (read === 0) break;
      const chunk = Buffer.from(buffer.subarray(0, read));
      if (first) { endsWithNewline = chunk[chunk.length - 1] === 0x0a; first = false; }
      for (let i = 0; i < chunk.length; i += 1) if (chunk[i] === 0x0a) newlines += 1;
      chunks.unshift(chunk);
    }
    const parts = Buffer.concat(chunks).toString("utf8").split("\n");
    if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
    const selected = parts.slice(-count);
    let out = selected.join("\n");
    if (endsWithNewline && selected.length > 0) out += "\n";
    return out;
  } finally {
    closeSync(fd);
  }
}

function readOpen(path: string, limit: number): Buffer | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW); } catch { return null; }
  try {
    if (!fstatSync(fd).isFile()) return null;
    const parts: Buffer[] = [];
    const buffer = Buffer.alloc(CHUNK);
    let total = 0;
    while (total < limit) {
      const read = readSync(fd, buffer, 0, Math.min(CHUNK, limit - total), null);
      if (read === 0) break;
      parts.push(Buffer.from(buffer.subarray(0, read)));
      total += read;
    }
    return Buffer.concat(parts);
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

export function readHead(path: string, max: number): string | null {
  return readOpen(path, max)?.toString("utf8") ?? null;
}

export function readBytes(path: string, limit: number): { bytes: Buffer; oversized: boolean } | null {
  const bytes = readOpen(path, limit + 1);
  if (bytes === null) return null;
  return bytes.length > limit ? { bytes: Buffer.alloc(0), oversized: true } : { bytes, oversized: false };
}

export function readWhole(path: string, max: number): { text: string; oversized: boolean } | null {
  const result = readBytes(path, max);
  if (result === null) return null;
  return result.oversized ? { text: "", oversized: true } : { text: result.bytes.toString("utf8"), oversized: false };
}

export function fileContains(path: string, needle: string): boolean {
  if (needle === "") return true;
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW); } catch { return false; }
  try {
    if (!fstatSync(fd).isFile()) return false;
    const step = Math.max(CHUNK, needle.length);
    const buffer = Buffer.alloc(step);
    const overlap = needle.length - 1;
    let carry = "";
    for (;;) {
      const read = readSync(fd, buffer, 0, step, null);
      if (read === 0) return false;
      const window = carry + buffer.toString("utf8", 0, read);
      if (window.includes(needle)) return true;
      carry = overlap > 0 ? window.slice(-overlap) : "";
    }
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

export async function settle(): Promise<void> {
  await new Promise<void>((resolveTurn) => { setImmediate(() => { setImmediate(resolveTurn); }); });
}

export function readIfFile(path: string): Buffer | null {
  try {
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return null;
    return readFileSync(path);
  } catch {
    return null;
  }
}

export function at(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : null;
}

export function asObject<T>(value: unknown): T | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as T) : null;
}

export function parseJson(text: string): unknown {
  return JSON.parse(text.replace(/^\uFEFF/, ""));
}

export function jqString(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value) ?? "null";
}

export function onPath(tool: string): boolean {
  const pathEnv = process.env.PATH === undefined ? "/usr/bin:/bin" : process.env.PATH;
  if (pathEnv === "") return false;
  return pathEnv.split(delimiter).some((folder) => {
    if (folder === "") return false;
    const file = join(folder, tool);
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
    try { accessSync(file, constants.X_OK); return true; } catch { return false; }
  });
}

export function callerDir(): string {
  const pwd = process.env.PWD;
  if (pwd !== undefined && pwd.startsWith("/")) {
    try {
      const named = statSync(pwd);
      const current = statSync(process.cwd());
      if (named.dev === current.dev && named.ino === current.ino) return pwd;
    } catch {
    }
  }
  return process.cwd();
}
