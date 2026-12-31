import { realpathSync } from "node:fs";
import { readBoundedFd, writeReply as writeIpcReply } from "./platform/ipc.mts";
import { join } from "node:path";
import { DeadlineExceeded } from "./platform/process-watchdog.mts";
import { fileURLToPath } from "node:url";
import { capture, captureVerifyChanges } from "./workspace/capture.mts";
import type { VerifyChanges } from "./workspace/capture.mts";
import { type SerializedCapture, serializeCapture, deserializeCapture } from "./workspace/capture-serial.mts";
import { foldPath } from "./platform/io.mts";
import { removeRun } from "./workspace/isolated-copy.mts";
import type { Excluded, Scan } from "./workspace/isolated-copy.mts";

const MAX_REQ_BYTES = 16 * 1024 * 1024;
const MAX_RES_BYTES = 16 * 1024 * 1024;

type CaptureAReq = {
  run: string;
  base: string;
  work: string;
  before: Array<[string, string]>;
  excluded: Excluded[];
  ignoreRules: boolean;
  remainingMs?: number;
};

type CaptureBReq = {
  run: string;
  capture: SerializedCapture;
  ignoreRules: boolean;
  remainingMs?: number;
};

type RemoveRunReq = {
  target: string;
  scope?: "contents" | "copies";
};

export { type SerializedCapture, serializeCapture, deserializeCapture };

function writeReply(payload: Record<string, unknown>): void {
  writeIpcReply(3, payload, { maxBytes: MAX_RES_BYTES, overflow: "throw" });
}

function childDeadlineMs(remainingMs?: number): number | undefined {
  if (remainingMs === undefined) return undefined;
  if (!Number.isFinite(remainingMs) || remainingMs < 0) throw new Error("invalid helper time budget");
  return performance.now() + remainingMs;
}

function isEntrypoint(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return foldPath(fileURLToPath(import.meta.url)) === foldPath(realpathSync.native(argv1));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  try {
    const op = process.argv[2] ?? "";
    const reqText = readBoundedFd(0, { maxBytes: MAX_REQ_BYTES, limitError: "helper request exceeds 16 MiB limit" });
    if (op === "capture-a") {
      const req = JSON.parse(reqText) as CaptureAReq;
      const deadline = childDeadlineMs(req.remainingMs);
      const beforeScan: Scan = new Map(req.before);
      const result = capture(req.run, beforeScan, req.excluded, req.ignoreRules, deadline);
      writeReply({ ok: true, capture: serializeCapture(result) });
    } else if (op === "capture-b") {
      const req = JSON.parse(reqText) as CaptureBReq;
      const deadline = childDeadlineMs(req.remainingMs);
      const cap = deserializeCapture(req.capture);
      const vc: VerifyChanges = captureVerifyChanges(req.run, cap.postScan, cap, req.ignoreRules, deadline);
      writeReply({ ok: true, verifyChanges: vc });
    } else if (op === "remove-run") {
      const req = JSON.parse(reqText) as RemoveRunReq;
      let remaining = req.scope === "copies"
        ? ["base", "work"].flatMap((name) => removeRun(join(req.target, name)))
        : removeRun(req.target, req.scope === "contents");
      if (req.scope !== "copies" && remaining.length > 0) {
        remaining = removeRun(req.target, req.scope === "contents");
      }
      writeReply({ ok: true, remaining });
    } else {
      writeReply({ ok: false, error: `unknown helper op '${op}'` });
    }
  } catch (error) {
    try {
      writeReply({ ok: false, timedOut: error instanceof DeadlineExceeded, error: error instanceof Error ? error.message : String(error) });
    } catch {
      process.exitCode = 1;
    }
  }
}
