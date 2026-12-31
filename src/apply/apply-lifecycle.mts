import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { absent, openNoFollowSync } from "../platform/io.mts";
import { text, readFdBounded, renameWithWinRetry, fsyncDir } from "./apply-common.mts";

export type LifecycleState = "active" | "finalized" | "applying" | "applied" | "partial";
export type LifecycleRecord = { state: LifecycleState; pid: number; updated_at: string; note?: string };

const LIFECYCLE_STATES = new Set<string>(["active", "finalized", "applying", "applied", "partial"]);
const LIFECYCLE_MAX_BYTES = 64 * 1024;

export function writeLifecycle(run: string, state: LifecycleState, note?: string): void {
  const payload: LifecycleRecord = {
    state,
    pid: process.pid,
    updated_at: new Date().toISOString(),
    ...(note === undefined ? {} : { note }),
  };
  const tmp = join(run, `.lifecycle-${randomBytes(8).toString("hex")}`);
  const final = join(run, "lifecycle.json");
  const fd = openNoFollowSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameWithWinRetry(tmp, final);
    fsyncDir(run);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

export type LifecycleReadResult =
  | { status: "ok"; record: LifecycleRecord }
  | { status: "absent" }
  | { status: "invalid" }
  | { status: "read_error"; error: string };

export function readLifecycleDetailed(run: string): LifecycleReadResult {
  let fd: number;
  try {
    fd = openNoFollowSync(join(run, "lifecycle.json"), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (absent(error)) return { status: "absent" };
    if (code === "ELOOP") return { status: "invalid" };
    return { status: "read_error", error: text(error) };
  }
  let raw: string;
  let closeError: unknown;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > LIFECYCLE_MAX_BYTES) return { status: "invalid" };
    const buf = readFdBounded(fd, LIFECYCLE_MAX_BYTES);
    if (buf === null) return { status: "invalid" };
    raw = buf.toString("utf8");
  } catch (error) {
    return { status: "read_error", error: text(error) };
  } finally {
    try {
      closeSync(fd);
    } catch (closeErr) {
      closeError = closeErr;
    }
  }
  if (closeError !== undefined) return { status: "read_error", error: text(closeError) };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") return { status: "invalid" };
    const rec = parsed as { state?: unknown; pid?: unknown; updated_at?: unknown; note?: unknown };
    if (typeof rec.state !== "string" || !LIFECYCLE_STATES.has(rec.state)) return { status: "invalid" };
    if (typeof rec.pid !== "number" || !Number.isInteger(rec.pid) || rec.pid <= 0) return { status: "invalid" };
    if (typeof rec.updated_at !== "string" || rec.updated_at === "" || !Number.isFinite(Date.parse(rec.updated_at))) return { status: "invalid" };
    return {
      status: "ok",
      record: {
        state: rec.state as LifecycleState,
        pid: rec.pid,
        updated_at: rec.updated_at,
        ...(typeof rec.note === "string" ? { note: rec.note } : {}),
      },
    };
  } catch {
    return { status: "invalid" };
  }
}

export function readLifecycle(run: string): LifecycleRecord | null {
  const res = readLifecycleDetailed(run);
  return res.status === "ok" ? res.record : null;
}
