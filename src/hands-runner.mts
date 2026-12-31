import { readBoundedFd, writeReply as writeIpcReply } from "./platform/ipc.mts";
import type { V3Role } from "./config/config.mts";
import { MAX_HANDS_REQ_BYTES, executeFileTool } from "./tools/tools.mts";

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

function writeReply(payload: { ok: boolean; output: string }): void {
  writeIpcReply(3, payload, {
    maxBytes: MAX_RES_BYTES,
    overflow: { ok: false, output: "error: response exceeded 1 MiB IPC limit" },
  });
}

try {
  const toolName = process.argv[2] ?? "";
  const reqText = readBoundedFd(0, { maxBytes: MAX_REQ_BYTES, limitError: `request exceeds ${Math.floor(MAX_REQ_BYTES / (1024 * 1024))} MiB limit` });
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
