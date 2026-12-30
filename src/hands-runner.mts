import { closeSync, readSync, writeSync } from "node:fs";
import type { V3Role } from "./config.mts";
import { MAX_HANDS_REQ_BYTES, executeFileTool } from "./tools.mts";

// 52 MiB JSON-encoded IPC envelope (covers write and edit with both oldText and newText up to 4 MiB with 6x JSON escaping).
const MAX_REQ_BYTES = MAX_HANDS_REQ_BYTES;
const MAX_RES_BYTES = 1024 * 1024;

type HandsRequest = {
  role: V3Role;
  rootDir: string;
  cwd: string;
  rejectHardlinks: boolean;
  blockProjectSecrets?: boolean;
  args: Record<string, unknown>;
};

function readBoundedFd(fd: number, maxBytes: number): string {
  const parts: Buffer[] = [];
  const chunk = Buffer.alloc(64 * 1024);
  let total = 0;
  while (total <= maxBytes) {
    const n = readSync(fd, chunk, 0, Math.min(chunk.length, maxBytes + 1 - total), null);
    if (n === 0) break;
    parts.push(Buffer.from(chunk.subarray(0, n)));
    total += n;
  }
  if (total > maxBytes) throw new Error(`request exceeds ${Math.floor(maxBytes / (1024 * 1024))} MiB limit`);
  return Buffer.concat(parts).toString("utf8");
}

function writeReply(payload: { ok: boolean; output: string }): void {
  const raw = JSON.stringify(payload);
  let buf = Buffer.from(raw, "utf8");
  if (buf.length > MAX_RES_BYTES) {
    buf = Buffer.from(JSON.stringify({ ok: false, output: "error: response exceeded 1 MiB IPC limit" }), "utf8");
  }
  let off = 0;
  while (off < buf.length) {
    off += writeSync(3, buf, off, buf.length - off);
  }
  closeSync(3);
}

try {
  const toolName = process.argv[2] ?? "";
  const reqText = readBoundedFd(0, MAX_REQ_BYTES);
  const req = JSON.parse(reqText) as HandsRequest;
  const result = executeFileTool(
    {
      role: req.role,
      rootDir: req.rootDir,
      cwd: req.cwd,
      rejectHardlinks: req.rejectHardlinks,
      blockProjectSecrets: req.blockProjectSecrets === true,
    },
    toolName,
    req.args,
  );
  writeReply(result);
} catch (error) {
  try {
    writeReply({ ok: false, output: `error: ${error instanceof Error ? error.message : String(error)}` });
  } catch {
    process.exitCode = 1;
  }
}
