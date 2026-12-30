import { closeSync, readSync, realpathSync, writeSync } from "node:fs";
import { join } from "node:path";
import { DeadlineExceeded } from "./process-watchdog.mts";
import { fileURLToPath } from "node:url";
import { capture, captureVerifyChanges } from "./capture.mts";
import type { Capture, VerifyChanges } from "./capture.mts";
import { foldPath } from "./io.mts";
import { removeRun } from "./isolated-copy.mts";
import type { Excluded, Scan } from "./isolated-copy.mts";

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

export type SerializedCapture = {
  changed: string[];
  excluded: Excluded[];
  postExcluded: Excluded[];
  postExcludedMeta: Array<[string, string]>;
  refusedMeta: Array<[string, string]>;
  flagged: string[];
  ignored: string[];
  patch: string;
  sha256: string;
  baseTree: string;
  workTree: string;
  postScan: Array<[string, string]>;
};

export function serializeCapture(c: Capture): SerializedCapture {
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

export function deserializeCapture(s: SerializedCapture): Capture {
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
  if (total > maxBytes) throw new Error("helper request exceeds 16 MiB limit");
  return Buffer.concat(parts).toString("utf8");
}

function writeReply(payload: Record<string, unknown>): void {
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
    const reqText = readBoundedFd(0, MAX_REQ_BYTES);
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
      // A concurrent rename can leave entries behind the directory scan.
      // Re-scan once inside this helper, then report any persistent leftovers.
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
