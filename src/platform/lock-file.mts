import { randomBytes } from "node:crypto";
import { lstatSync, renameSync, rmdirSync, unlinkSync, type Stats } from "node:fs";
import { join } from "node:path";
import { absent } from "../io.mts";
import { readSmallNoFollow } from "./ipc.mts";
import { ProcessProbe } from "./process-probe.mts";

export interface ParsedLockMeta {
  readonly pid: number;
  readonly createdAtMs: number;
  readonly dev?: number;
  readonly ino?: number;
}

export function parseLockMeta(raw: string): ParsedLockMeta | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const pid = typeof parsed.pid === "number" ? parsed.pid : NaN;
      const createdAtMs = typeof parsed.createdAtMs === "number" ? parsed.createdAtMs : 0;
      const dev = typeof parsed.dev === "number" ? parsed.dev : undefined;
      const ino = typeof parsed.ino === "number" ? parsed.ino : undefined;
      if (Number.isSafeInteger(pid) && pid > 0) {
        return { pid, createdAtMs, dev, ino };
      }
    } catch {
      return null;
    }
    return null;
  }
  const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (/^\d+$/.test(firstLine)) {
    const pid = Number(firstLine);
    if (Number.isSafeInteger(pid) && pid > 0) return { pid, createdAtMs: 0 };
  }
  return null;
}

export interface StaleLockPolicy {
  readonly staleMs: number;
  readonly allowDirectory: boolean;
  readonly metaPath?: string;
  readonly innerOwnerName?: string;
  readonly staleAsidePrefix: string;
  readonly onCleanup?: (movedPath: string, movedStat: Stats | undefined, metaMatched: boolean, origStat: Stats) => void;
}

function readMeta(file: string, expected?: Stats): ParsedLockMeta | null {
  const raw = readSmallNoFollow(file, 4096, expected);
  return raw === null ? null : parseLockMeta(raw);
}

function matches(meta: ParsedLockMeta | null, stat: Stats): meta is ParsedLockMeta {
  return meta !== null && meta.dev === stat.dev && meta.ino === stat.ino;
}

export class StaleLockRecovery {
  private readonly probe: ProcessProbe;
  private readonly now: () => number;

  constructor(probe: ProcessProbe = new ProcessProbe(), now: () => number = Date.now) {
    this.probe = probe;
    this.now = now;
  }

  tryRecover(lockPath: string, dir: string, policy: StaleLockPolicy): boolean {
    let st: Stats | undefined;
    try {
      st = lstatSync(lockPath, { throwIfNoEntry: false });
    } catch {
      return false;
    }
    if (!st) return true;
    if (st.isSymbolicLink() || (!st.isFile() && !(policy.allowDirectory && st.isDirectory()))) return false;
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== uid) return false;

    const owner = policy.innerOwnerName ?? "owner";
    const meta = st.isDirectory() && policy.metaPath ? readMeta(policy.metaPath) : null;
    const metaMatched = matches(meta, st);
    const info = metaMatched ? meta : st.isDirectory()
      ? readMeta(join(lockPath, owner))
      : readMeta(lockPath, policy.allowDirectory ? undefined : st);
    const stale = info
      ? this.probe.isDead(info.pid, { minPid: 1, maxPid: Number.MAX_SAFE_INTEGER, invalidReturns: "alive" })
      : this.now() - st.mtimeMs >= policy.staleMs;
    if (!stale) return false;

    try {
      const cur = lstatSync(lockPath, { throwIfNoEntry: false });
      if (!cur) return true;
      if (cur.isSymbolicLink() || cur.dev !== st.dev || cur.ino !== st.ino) return false;
      if (!policy.allowDirectory && !cur.isFile()) return false;
    } catch {
      return false;
    }
    const moved = join(dir, `${policy.staleAsidePrefix}${process.pid.toString(36)}-${randomBytes(6).toString("hex")}`);
    try {
      renameSync(lockPath, moved);
    } catch (error) {
      return absent(error);
    }
    try {
      if (policy.onCleanup) {
        policy.onCleanup(moved, lstatSync(moved, { throwIfNoEntry: false }), metaMatched, st);
        return true;
      }
      if (policy.allowDirectory) {
        const movedStat = lstatSync(moved, { throwIfNoEntry: false });
        if (movedStat?.isDirectory()) {
          try { unlinkSync(join(moved, owner)); } catch {}
          rmdirSync(moved);
        } else if (movedStat) {
          unlinkSync(moved);
        }
      } else {
        unlinkSync(moved);
      }
    } catch {}
    if (metaMatched && policy.metaPath && !policy.onCleanup) {
      try {
        if (matches(readMeta(policy.metaPath), st)) unlinkSync(policy.metaPath);
      } catch {}
    }
    return true;
  }
}
