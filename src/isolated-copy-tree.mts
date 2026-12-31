import {
  type BigIntStats,
  chmodSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { IS_WIN32, absent, fold, realPath } from "./io.mts";
import { DeadlineExceeded } from "./process-watchdog.mts";

export type Excluded = {
  path: string;
  reason: "repository metadata" | "a repository of its own" | "ds-worker state" | "not a regular file" | "name is not valid UTF-8" | "hard-linked file (nlink > 1)";
};

export type Scan = Map<string, string>;

type Visit = (rel: string, abs: string, stat: BigIntStats) => void;

function excludedKind(stat: { isDirectory(): boolean; isSymbolicLink(): boolean; isFile(): boolean; isFIFO(): boolean; isSocket(): boolean; isCharacterDevice(): boolean; isBlockDevice(): boolean }): string {
  if (stat.isDirectory()) return "dir";
  if (stat.isSymbolicLink()) return "link";
  if (stat.isFile()) return "file";
  if (stat.isFIFO()) return "fifo";
  if (stat.isSocket()) return "socket";
  if (stat.isCharacterDevice()) return "chr";
  if (stat.isBlockDevice()) return "blk";
  return "other";
}

export type GitEntry = { name: string; kind: string; ino: string; ctimeNs: string };

export function findGitEntries(dir: string): GitEntry[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (absent(error)) return [];
    throw error;
  }
  const matches = names
    .filter((name) => fold(name) === ".git")
    .sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
  const entries: GitEntry[] = [];
  for (const name of matches) {
    try {
      const entry = join(dir, name);
      lstatSync(entry);
      const stat = lstatSync(entry, { bigint: true });
      entries.push({ name, kind: excludedKind(stat), ino: String(stat.ino), ctimeNs: stat.isDirectory() ? "" : String(stat.ctimeNs) });
    } catch (error) {
      if (absent(error)) continue;
      throw error;
    }
  }
  return entries;
}

export function findGitEntry(dir: string): GitEntry | null {
  return findGitEntries(dir)[0] ?? null;
}

export function hasGitEntry(dir: string): boolean {
  return findGitEntries(dir).length > 0;
}

function normalize(path: string): string {
  return realPath(path) ?? resolve(path);
}

export function checkDeadline(deadlineMs?: number): void {
  if (deadlineMs !== undefined && performance.now() >= deadlineMs) {
    throw new DeadlineExceeded("max-runtime exceeded while preparing run");
  }
}

function walk(root: string, skip: string[], visit: Visit, excluded: Excluded[], deadlineMs?: number, excludedMeta?: Map<string, string>): void {
  const skipped = new Set(skip.map(normalize));
  const recordExcl = (path: string, reason: Excluded["reason"], kind: string, ino = "", ctimeNs = ""): void => {
    excluded.push({ path, reason });
    excludedMeta?.set(path, `${reason}\0${kind}\0${ino}\0${ctimeNs}`);
  };
  const descend = (rel: string, abs: string, dirStat?: BigIntStats): void => {
    checkDeadline(deadlineMs);
    const rawEntries = readdirSync(abs, { encoding: "buffer" });
    if (rel !== "") {
      const gitNames: string[] = [];
      for (const raw of rawEntries) {
        const name = raw.toString("utf8");
        if (Buffer.from(name, "utf8").equals(raw) && fold(name) === ".git") {
          gitNames.push(name);
        }
      }
      if (gitNames.length > 0) {
        gitNames.sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
        const innerGits: GitEntry[] = [];
        for (const name of gitNames) {
          try {
            const entry = join(abs, name);
            lstatSync(entry);
            const stat = lstatSync(entry, { bigint: true });
            innerGits.push({ name, kind: excludedKind(stat), ino: String(stat.ino), ctimeNs: stat.isDirectory() ? "" : String(stat.ctimeNs) });
          } catch (error) {
            if (absent(error)) continue;
            throw error;
          }
        }
        if (innerGits.length > 0) {
          const sig = innerGits.map((g) => `${g.name}:${g.kind}:${g.ino}:${g.ctimeNs}`).join("\x1f");
          recordExcl(rel, "a repository of its own", `dir:${sig}`, String(dirStat!.ino), "");
          return;
        }
      }
      visit(rel, abs, dirStat!);
    }
    for (const raw of rawEntries) {
      checkDeadline(deadlineMs);
      const name = raw.toString("utf8");
      if (!Buffer.from(name, "utf8").equals(raw)) {
        recordExcl(rel === "" ? name : `${rel}/${name}`, "name is not valid UTF-8", "invalid-utf8");
        continue;
      }
      const childRel = rel === "" ? name : `${rel}/${name}`;
      const childAbs = join(abs, name);
      if (rel === "" && fold(name) === ".git") {
        const gitStat = lstatSync(childAbs, { bigint: true });
        const kind = excludedKind(gitStat);
        recordExcl(childRel, "repository metadata", kind, String(gitStat.ino), kind === "dir" ? "" : String(gitStat.ctimeNs));
        continue;
      }
      if (skipped.has(childAbs)) {
        recordExcl(childRel, "ds-worker state", "dir");
        continue;
      }
      const stat = lstatSync(childAbs, { bigint: true });
      if (stat.isDirectory()) {
        descend(childRel, childAbs, stat);
      } else if (stat.isFile() || stat.isSymbolicLink()) {
        visit(childRel, childAbs, stat);
      } else {
        recordExcl(childRel, "not a regular file", excludedKind(stat), String(stat.ino), String(stat.ctimeNs));
      }
    }
  };
  descend("", normalize(root));
}

export function copyTree(src: string, dst: string, skip: string[], deadlineMs?: number): Excluded[] {
  const excluded: Excluded[] = [];
  const top = lstatSync(normalize(src));
  mkdirSync(dst, { recursive: true });
  const dirs: Array<[string, number]> = [[dst, top.mode & 0o7777]];
  walk(src, skip, (rel, abs, stat) => {
    const target = join(dst, rel);
    const mode = Number(stat.mode & 0o7777n);
    if (stat.isDirectory()) {
      mkdirSync(target, { mode: 0o700 });
      dirs.push([target, mode]);
    } else if (stat.isSymbolicLink()) {
      try {
        symlinkSync(readlinkSync(abs, { encoding: "buffer" }), target);
      } catch (error) {
        if (IS_WIN32 && (error as NodeJS.ErrnoException | null)?.code === "EPERM") {
          excluded.push({ path: rel, reason: "not a regular file" });
        } else {
          throw error;
        }
      }
    } else if (stat.nlink > 1n) {
      excluded.push({ path: rel, reason: "hard-linked file (nlink > 1)" });
    } else {
      copyFileSync(abs, target, constants.COPYFILE_FICLONE);
      if (!IS_WIN32) chmodSync(target, mode);
    }
  }, excluded, deadlineMs);
  if (!IS_WIN32) {
    for (const [dir, mode] of dirs.reverse()) chmodSync(dir, mode);
  }
  return excluded;
}

export function scanTree(root: string, skip: string[], deadlineMs?: number): { scan: Scan; excluded: Excluded[]; excludedMeta: Map<string, string> } {
  const scan: Scan = new Map();
  const excluded: Excluded[] = [];
  const excludedMeta = new Map<string, string>();
  walk(root, skip, (rel, _abs, stat) => {
    const type = stat.isDirectory() ? "d" : stat.isSymbolicLink() ? "l" : "f";
    scan.set(rel, `${type} ${stat.ino} ${stat.ctimeNs} ${stat.size} ${stat.mode}`);
  }, excluded, deadlineMs, excludedMeta);
  return { scan, excluded, excludedMeta };
}

export function candidates(before: Scan, after: Scan): string[] {
  const same = (a: string | undefined, b: string | undefined): boolean => {
    if (a === undefined || b === undefined) return a === b;
    if (a.startsWith("d ") || b.startsWith("d ")) return a.startsWith("d ") && b.startsWith("d ");
    return a === b;
  };
  const out: string[] = [];
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    if (!same(before.get(path), after.get(path))) out.push(path);
  }
  return out.sort((x, y) => Buffer.compare(Buffer.from(x, "utf8"), Buffer.from(y, "utf8")));
}

function sleepSyncMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const RUN_METADATA_FILES = new Set([
  "lifecycle.json",
  "result.json",
  ".result.staged.json",
  "detached.json",
]);

function entryName(entry: string | Buffer): string {
  return Buffer.isBuffer(entry) ? entry.toString("utf8") : entry;
}

function joinEntry(dir: string | Buffer, name: Buffer): Buffer {
  const prefix = Buffer.isBuffer(dir) ? dir : Buffer.from(dir);
  const sepByte = IS_WIN32 ? 0x5c : 0x2f;
  const sepBuf = prefix.length > 0 && prefix[prefix.length - 1] === sepByte ? Buffer.alloc(0) : Buffer.from(sep);
  return Buffer.concat([prefix, sepBuf, name]);
}

function childEntryPath(dir: string | Buffer, name: Buffer): string | Buffer {
  if (typeof dir === "string") {
    const s = name.toString("utf8");
    if (Buffer.from(s, "utf8").equals(name)) return join(dir, s);
  }
  return joinEntry(dir, name);
}

function isRunMetadataName(name: Buffer): boolean {
  const s = name.toString("utf8");
  return Buffer.from(s, "utf8").equals(name) && RUN_METADATA_FILES.has(s);
}

function metadataRemovalOrder(name: Buffer): number {
  const s = name.toString("utf8");
  if (s === ".result.staged.json") return 0;
  if (s === "result.json") return 1;
  if (s === "detached.json") return 2;
  return 3;
}

function removeEntry(path: string | Buffer, keepRoot = false, deferMetadata = false): string[] {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    return absent(error) ? [] : [entryName(path)];
  }
  if (!stat.isDirectory()) {
    if (keepRoot) return [entryName(path)];
    try {
      unlinkSync(path);
      return [];
    } catch (error) {
      if (absent(error)) return [];
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (IS_WIN32 && (code === "EPERM" || code === "EACCES" || code === "EBUSY")) {
        try { chmodSync(path, 0o666); } catch {}
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            unlinkSync(path);
            return [];
          } catch (retryErr) {
            if (absent(retryErr)) return [];
            if (attempt < 2) sleepSyncMs(20);
          }
        }
      }
      return [entryName(path)];
    }
  }
  try { chmodSync(path, 0o700); } catch {}
  let names: Buffer[];
  try {
    names = readdirSync(path, { encoding: "buffer" });
  } catch {
    return [entryName(path)];
  }
  const payload: Buffer[] = [];
  const metadata: Buffer[] = [];
  for (const name of names) {
    if (deferMetadata && isRunMetadataName(name)) {
      metadata.push(name);
    } else {
      payload.push(name);
    }
  }
  const left = payload.flatMap((name) => removeEntry(childEntryPath(path, name), false, false));
  if (left.length > 0) return left;
  if (metadata.length > 0) {
    metadata.sort((a, b) => metadataRemovalOrder(a) - metadataRemovalOrder(b));
    for (const name of metadata) {
      const metaLeft = removeEntry(childEntryPath(path, name), false, false);
      if (metaLeft.length > 0) return metaLeft;
    }
  }
  if (keepRoot) return [];
  try {
    rmdirSync(path);
    return [];
  } catch (error) {
    if (absent(error)) return [];
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (IS_WIN32 && (code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY")) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        sleepSyncMs(20);
        try {
          rmdirSync(path);
          return [];
        } catch (retryErr) {
          if (absent(retryErr)) return [];
        }
      }
    }
    return [entryName(path)];
  }
}

export function removeRun(path: string, keepRoot = false): string[] {
  return removeEntry(path, keepRoot, true);
}
