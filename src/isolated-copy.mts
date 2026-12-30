import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { type BigIntStats, chmodSync, closeSync, constants, copyFileSync, fchmodSync, openSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { cleanGitEnv, git } from "./capture.mts";
import { canonicalPath, overlapsPi, pathsOverlap, realHome } from "./config.mts";
import { DEV_NULL, IS_WIN32, absent, fold, foldPath, realPath } from "./io.mts";
import { DeadlineExceeded } from "./process-watchdog.mts";

export type Excluded = {
  path: string;
  reason: "repository metadata" | "a repository of its own" | "ds-worker state" | "not a regular file" | "name is not valid UTF-8" | "hard-linked file (nlink > 1)";
};

export class RepoRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepoRefusalError";
  }
}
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

function checkDeadline(deadlineMs?: number): void {
  if (deadlineMs !== undefined && performance.now() >= deadlineMs) {
    throw new DeadlineExceeded("max-runtime exceeded while preparing run");
  }
}

function remainingMs(deadlineMs?: number): number | undefined {
  if (deadlineMs === undefined) return undefined;
  const left = deadlineMs - performance.now();
  if (left <= 0) throw new DeadlineExceeded("max-runtime exceeded while preparing run");
  return Math.max(1, Math.floor(left));
}

function throwIfGitTimedOut(error: unknown, deadlineMs?: number): void {
  if (error instanceof DeadlineExceeded) throw error;
  if ((error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
    throw new DeadlineExceeded("max-runtime exceeded while preparing run");
  }
  checkDeadline(deadlineMs);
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

export type PreparedRun = { run: string; work: string; cwd: string; base: string; before: Scan; excluded: Excluded[]; target: string; prefix: string; ignoreRules: boolean };

const NO_PUSH = IS_WIN32 ? "file:////./NUL/ds-worker-copy" : "/dev/null/ds-worker-copy";
const pad2 = (value: number): string => String(value).padStart(2, "0");

function sleepSyncMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function runStamp(now: Date = new Date()): string {
  return `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}-${process.pid}-${randomBytes(2).toString("hex")}`;
}

export function writerRefusal(path: string): boolean {
  const here = foldPath(canonicalPath(path));
  const hereRoot = foldPath(parse(here).root);
  if (here === "/" || (hereRoot !== "" && here === hereRoot)) return true;
  const homes = [process.env.HOME || "", IS_WIN32 ? (process.env.USERPROFILE || "") : "", homedir(), realHome()].filter(Boolean);
  const herePrefix = here.endsWith(sep) ? here : `${here}${sep}`;
  return homes.some((raw) => {
    const home = foldPath(canonicalPath(raw));
    return home !== "" && (home === here || home.startsWith(herePrefix));
  });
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
  // Unlink lifecycle.json strictly last so retry GC always sees valid lifecycle until all other files are gone.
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

function resolveWin32GitDir(top: string): string | null {
  const dotGit = join(top, ".git");
  const st = lstatSync(dotGit, { throwIfNoEntry: false });
  if (st === undefined) return null;
  if (st.isDirectory()) return dotGit;
  if (st.isFile()) {
    const raw = readFileSync(dotGit, "utf8");
    const match = /^gitdir:\s*(.+?)\r?$/m.exec(raw);
    if (match !== null && match[1] !== undefined) {
      return resolve(top, match[1].trim());
    }
  }
  return null;
}

function findShortAncestor(dir: string): string {
  let anchor = dirname(dir);
  while (anchor.length >= 248) {
    const parent = dirname(anchor);
    if (parent === anchor) break;
    anchor = parent;
  }
  return anchor;
}

function win32GitCwdArgs(dir: string, args: string[]): { cwd: string; args: string[] } {
  if (IS_WIN32 && dir.length >= 248) {
    const gitDir = resolveWin32GitDir(dir);
    const anchor = findShortAncestor(dir);
    if (gitDir !== null) {
      const relGit = relative(anchor, gitDir) || ".";
      const relWork = relative(anchor, dir) || ".";
      return { cwd: anchor, args: [`--git-dir=${relGit}`, `--work-tree=${relWork}`, ...args] };
    }
    const root = parse(dir).root || "C:\\";
    return { cwd: root, args: ["-C", dir, ...args] };
  }
  return { cwd: dir, args };
}

const WIN32_UNC_GIT_META_ITEMS = ["HEAD", "config", "refs", "packed-refs", "objects", "shallow", "info"] as const;

function copyMetaTreeNoFollow(src: string, dst: string): void {
  const st = lstatSync(src, { throwIfNoEntry: false });
  if (st === undefined || st.isSymbolicLink()) return;
  if (st.isFile()) {
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    return;
  }
  if (st.isDirectory()) {
    mkdirSync(dst, { recursive: true });
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      copyMetaTreeNoFollow(join(src, entry.name), join(dst, entry.name));
    }
  }
}

function stageWin32UncGitMeta(source: string): string | null {
  const gitDir = resolveWin32GitDir(source);
  if (gitDir === null) return null;
  let commonDir = gitDir;
  try {
    const rawCommon = readFileSync(join(gitDir, "commondir"), "utf8").trim();
    if (rawCommon !== "") commonDir = resolve(gitDir, rawCommon);
  } catch (error) {
    if (!absent(error)) throw error;
  }
  const tmpDir = mkdtempSync(join(tmpdir(), "ds-src-"));
  try {
    const stagedGit = join(tmpDir, ".git");
    mkdirSync(stagedGit, { recursive: true });
    if (commonDir !== gitDir) {
      for (const item of WIN32_UNC_GIT_META_ITEMS) {
        copyMetaTreeNoFollow(join(commonDir, item), join(stagedGit, item));
      }
    }
    for (const item of WIN32_UNC_GIT_META_ITEMS) {
      copyMetaTreeNoFollow(join(gitDir, item), join(stagedGit, item));
    }
    return tmpDir;
  } catch (error) {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    throw error;
  }
}

function withWin32ShortSource<T>(source: string, fn: (shortSource: string) => T): T {
  if (!IS_WIN32 || source.length < 248) {
    return fn(source);
  }
  if (/^\\\\/.test(source)) {
    const staged = stageWin32UncGitMeta(source);
    if (staged === null) return fn(source);
    try {
      return fn(staged);
    } finally {
      try { rmSync(staged, { recursive: true, force: true }); } catch {}
    }
  }
  let tmpDir: string | null = null;
  let juncPath: string | null = null;
  try {
    tmpDir = mkdtempSync(join(tmpdir(), "ds-src-"));
    juncPath = join(tmpDir, "r");
    symlinkSync(source, juncPath, "junction");
  } catch {
    if (tmpDir !== null) {
      try { rmdirSync(tmpDir); } catch {}
    }
    return fn(source);
  }
  try {
    return fn(juncPath);
  } finally {
    try { rmdirSync(juncPath); } catch {}
    try { rmdirSync(tmpDir); } catch {}
  }
}

function toExtendedWin32Path(p: string): string {
  if (p.length < 248 || p.startsWith("\\\\?\\")) return p;
  if (p.startsWith("\\\\")) return `\\\\?\\UNC\\${p.slice(2)}`;
  if (/^[A-Za-z]:\\/.test(p)) return `\\\\?\\${p}`;
  return p;
}

const WIN32_OWNER_CHECK_PS = Buffer.from([
  "$ProgressPreference = 'SilentlyContinue'",
  "$ErrorActionPreference = 'Stop'",
  "$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
  "$o1 = (Get-Acl -LiteralPath $env:DS_OWNER_P1).GetOwner([System.Security.Principal.SecurityIdentifier]).Value",
  "$o2 = (Get-Acl -LiteralPath $env:DS_OWNER_P2).GetOwner([System.Security.Principal.SecurityIdentifier]).Value",
  "if ($me -and $o1 -and $o2 -and $o1 -eq $me -and $o2 -eq $me) { Write-Output 'MATCH' } else { exit 1 }",
].join("\n"), "utf16le").toString("base64");

export function isWin32UncOwnedByCurrentUser(probe: string, gitDir: string, timeout?: number): boolean {
  if (!IS_WIN32) return false;
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", WIN32_OWNER_CHECK_PS], {
    env: {
      ...process.env,
      DS_OWNER_P1: toExtendedWin32Path(probe),
      DS_OWNER_P2: toExtendedWin32Path(gitDir),
    },
    encoding: "utf8",
    windowsHide: true,
    ...(timeout === undefined ? {} : { timeout, killSignal: "SIGKILL" }),
  });
  if (r.error !== undefined || r.status !== 0) return false;
  return (r.stdout ?? "").trim() === "MATCH";
}

function sourceTop(dir: string, deadlineMs?: number): string | null {
  const timeout = remainingMs(deadlineMs);
  let probe = dir;
  if (IS_WIN32 && dir.length >= 248) {
    while (probe.length >= 248) {
      if (lstatSync(join(probe, ".git"), { throwIfNoEntry: false }) !== undefined) break;
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  if (IS_WIN32 && probe.length >= 248) {
    if (/^\\\\/.test(probe)) {
      const gitDir = resolveWin32GitDir(probe);
      if (gitDir === null) {
        throw new Error(`git cannot tell whether ${dir} is in a repository: fatal: invalid gitfile format: ${join(probe, ".git")}`);
      }
      if (lstatSync(join(gitDir, "HEAD"), { throwIfNoEntry: false }) === undefined) {
        return null;
      }
      if (!isWin32UncOwnedByCurrentUser(probe, gitDir, timeout)) {
        throw new Error(`git cannot tell whether ${dir} is in a repository: fatal: detected dubious ownership in repository at '${probe.replace(/\\/g, "/")}'`);
      }
    }
    return withWin32ShortSource(probe, (shortProbe) => {
      const r = spawnSync("git", ["-c", `core.hooksPath=${DEV_NULL}`, "-c", "core.fsmonitor=false", "-c", "core.longpaths=true", "rev-parse", "--show-toplevel"], {
        cwd: shortProbe,
        env: { ...cleanGitEnv(), LC_ALL: "C", LANGUAGE: "" },
        encoding: "utf8",
        maxBuffer: Infinity,
        windowsHide: true,
        ...(timeout === undefined ? {} : { timeout, killSignal: "SIGKILL" }),
      });
      const stderr = `${r.stderr ?? ""}${r.error?.message ?? ""}`.trim();
      if (r.error !== undefined) throwIfGitTimedOut(r.error, deadlineMs);
      if (r.status === 128 && /^fatal: not a git repository\b/m.test(stderr)) return null;
      const top = r.status === 0 ? (r.stdout ?? "").replace(/\r?\n$/, "") : "";
      if (top === "") {
        checkDeadline(deadlineMs);
        throw new Error(`git cannot tell whether ${dir} is in a repository: ${stderr === "" ? `exit ${r.status ?? "?"}` : stderr}`);
      }
      return realpathSync.native(probe);
    });
  }
  const call = win32GitCwdArgs(probe, ["rev-parse", "--show-toplevel"]);
  const r = spawnSync("git", ["-c", `core.hooksPath=${DEV_NULL}`, "-c", "core.fsmonitor=false", ...(IS_WIN32 ? ["-c", "core.longpaths=true"] : []), ...call.args], {
    cwd: call.cwd,
    env: { ...cleanGitEnv(), LC_ALL: "C", LANGUAGE: "" },
    encoding: "utf8",
    maxBuffer: Infinity,
    windowsHide: true,
    ...(timeout === undefined ? {} : { timeout, killSignal: "SIGKILL" }),
  });
  const stderr = `${r.stderr ?? ""}${r.error?.message ?? ""}`.trim();
  if (r.error !== undefined) throwIfGitTimedOut(r.error, deadlineMs);
  if (r.status === 128 && /^fatal: not a git repository\b/m.test(stderr)) return null;
  const top = r.status === 0 ? (r.stdout ?? "").replace(/\r?\n$/, "") : "";
  if (top === "") {
    checkDeadline(deadlineMs);
    throw new Error(`git cannot tell whether ${dir} is in a repository: ${stderr === "" ? `exit ${r.status ?? "?"}` : stderr}`);
  }
  return realpathSync.native(top);
}

function userExclude(top: string, deadlineMs?: number): Buffer {
  if (IS_WIN32 && top.length >= 248) {
    const gitDir = resolveWin32GitDir(top);
    if (gitDir !== null) {
      let commonDir = gitDir;
      try {
        const rawCommon = readFileSync(join(gitDir, "commondir"), "utf8").trim();
        if (rawCommon !== "") commonDir = resolve(gitDir, rawCommon);
      } catch (error) {
        if (!absent(error)) throw error;
      }
      try {
        return readFileSync(join(commonDir, "info", "exclude"));
      } catch (error) {
        if (absent(error)) return Buffer.alloc(0);
        throw error;
      }
    }
  }
  const timeout = remainingMs(deadlineMs);
  const call = win32GitCwdArgs(top, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"]);
  const r = spawnSync("git", ["-c", `core.hooksPath=${DEV_NULL}`, "-c", "core.fsmonitor=false", ...(IS_WIN32 ? ["-c", "core.longpaths=true"] : []), ...call.args], {
    cwd: call.cwd,
    env: cleanGitEnv(),
    encoding: "utf8",
    maxBuffer: Infinity,
    windowsHide: true,
    ...(timeout === undefined ? {} : { timeout, killSignal: "SIGKILL" }),
  });
  if (r.error !== undefined) throwIfGitTimedOut(r.error, deadlineMs);
  const path = r.status === 0 ? (r.stdout ?? "").replace(/\r?\n$/, "") : "";
  if (path === "") {
    checkDeadline(deadlineMs);
    throw new Error(`git cannot name the repository's info/exclude: ${`${r.stderr ?? ""}${r.error?.message ?? ""}`.trim()}`);
  }
  try {
    return readFileSync(path);
  } catch (error) {
    if (absent(error)) return Buffer.alloc(0);
    throw error;
  }
}

function mustGit(gitDir: string, args: string[], deadlineMs?: number): void {
  const r = git(gitDir, args, { timeoutMs: remainingMs(deadlineMs) });
  if (r.status !== 0) {
    checkDeadline(deadlineMs);
    throw new Error(`git ${args.find((arg) => !arg.startsWith("-")) ?? ""} failed: ${r.stderr.trim()}`);
  }
}

function gitAt(cwd: string, args: string[], deadlineMs?: number) {
  const timeout = remainingMs(deadlineMs);
  const call = win32GitCwdArgs(cwd, args);
  const r = spawnSync("git", ["-c", `core.hooksPath=${DEV_NULL}`, "-c", "core.fsmonitor=false", "-c", "core.autocrlf=false", ...(IS_WIN32 ? ["-c", "core.longpaths=true"] : []), ...call.args], {
    cwd: call.cwd,
    env: cleanGitEnv(),
    encoding: "utf8",
    maxBuffer: Infinity,
    windowsHide: true,
    ...(timeout === undefined ? {} : { timeout, killSignal: "SIGKILL" }),
  });
  if (r.error !== undefined) throwIfGitTimedOut(r.error, deadlineMs);
  return r;
}

function workGit(source: string, run: string, work: string, deadlineMs?: number): void {
  return withWin32ShortSource(source, (effSource) => {
  const symRes = gitAt(effSource, ["symbolic-ref", "-q", "HEAD"], deadlineMs);
  if (symRes.status !== 0 && symRes.status !== 1) {
    throw new Error(`git symbolic-ref failed: ${`${symRes.stderr ?? ""}${symRes.error?.message ?? ""}`.trim() || `exit ${symRes.status ?? "?"}`}`);
  }
  const detached = symRes.status !== 0;
  const symRef = detached ? "" : (symRes.stdout ?? "").trim();
  let headSha = "";
  if (detached) {
    const revRes = gitAt(effSource, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], deadlineMs);
    if (revRes.status !== 0 && revRes.status !== 1) {
      throw new Error(`git rev-parse HEAD failed: ${`${revRes.stderr ?? ""}${revRes.error?.message ?? ""}`.trim() || `exit ${revRes.status ?? "?"}`}`);
    }
    headSha = revRes.status === 0 ? (revRes.stdout ?? "").trim() : "";
  }
  const clone = join(run, "clone");
  if (IS_WIN32) {
    mkdirSync(clone, { recursive: true, mode: 0o700 });
    const initRes = gitAt(clone, ["init", "-q"], deadlineMs);
    if (initRes.status !== 0) {
      throw new Error(`git init failed: ${`${initRes.stderr ?? ""}${initRes.error?.message ?? ""}`.trim()}`);
    }
    const remRes = gitAt(clone, ["remote", "add", "origin", source], deadlineMs);
    if (remRes.status !== 0) {
      throw new Error(`git remote add failed: ${`${remRes.stderr ?? ""}${remRes.error?.message ?? ""}`.trim()}`);
    }
    const fileUrl = pathToFileURL(effSource).href;
    const forEachRes = gitAt(effSource, ["for-each-ref", "--count=1", "refs/heads/"], deadlineMs);
    if (forEachRes.status !== 0) {
      throw new Error(`git for-each-ref failed: ${`${forEachRes.stderr ?? ""}${forEachRes.error?.message ?? ""}`.trim() || `exit ${forEachRes.status ?? "?"}`}`);
    }
    const hasBranches = (forEachRes.stdout ?? "").trim() !== "";
    if (hasBranches) {
      const fetchRes = gitAt(clone, ["fetch", "--quiet", "--no-tags", "--update-shallow", fileUrl, "+refs/heads/*:refs/remotes/origin/*"], deadlineMs);
      if (fetchRes.status !== 0) {
        const errMsg = `${fetchRes.stderr ?? ""}${fetchRes.error?.message ?? ""}`.trim();
        if (/promisor|partial|missing|could not read|unable to access/i.test(errMsg)) {
          throw new RepoRefusalError(`git clone --no-local failed (missing offline objects?): ${errMsg}`);
        }
        throw new Error(`git fetch failed: ${errMsg}`);
      }
    }
    if (symRef !== "") {
      const branchName = symRef.replace(/^refs\/heads\//, "");
      const remoteRef = `refs/remotes/origin/${branchName}`;
      if (gitAt(clone, ["rev-parse", "--verify", "-q", remoteRef], deadlineMs).status === 0) {
        const u1 = gitAt(clone, ["update-ref", symRef, remoteRef], deadlineMs);
        if (u1.status !== 0) throw new Error(`git update-ref failed: ${(u1.stderr ?? "").trim()}`);
      }
      const u2 = gitAt(clone, ["symbolic-ref", "HEAD", symRef], deadlineMs);
      if (u2.status !== 0) throw new Error(`git symbolic-ref failed: ${(u2.stderr ?? "").trim()}`);
    }
  } else {
    const r = gitAt(run, ["clone", "--quiet", "--no-local", "--no-checkout", "--", source, clone], deadlineMs);
    if (r.status !== 0) {
      const errMsg = `${r.stderr ?? ""}${r.error?.message ?? ""}`.trim();
      if (/promisor|partial|missing|could not read|unable to access/i.test(errMsg)) {
        throw new RepoRefusalError(`git clone --no-local failed (missing offline objects?): ${errMsg}`);
      }
      throw new Error(`git clone failed: ${errMsg}`);
    }
  }
  const mode = statSync(work).mode & 0o7777;
  chmodSync(work, mode | 0o700);
  renameSync(join(clone, ".git"), join(work, ".git"));
  chmodSync(work, mode);
  rmdirSync(clone);
  const gitDir = join(work, ".git");
  const tree = `--work-tree=${work}`;
  const runWorkGit = (args: string[]): { status: number; stdout: string; stderr: string } => {
    if (IS_WIN32) {
      const r = gitAt(work, args, deadlineMs);
      return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: `${r.stderr ?? ""}${r.error ? r.error.message : ""}` };
    }
    return git(gitDir, [tree, ...args], { timeoutMs: remainingMs(deadlineMs) });
  };
  const mustWorkGit = (args: string[]): void => {
    if (IS_WIN32) {
      const r = gitAt(work, args, deadlineMs);
      if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${`${r.stderr ?? ""}${r.error ? r.error.message : ""}`.trim()}`);
      return;
    }
    mustGit(gitDir, [tree, ...args], deadlineMs);
  };
  mustWorkGit(["config", "remote.origin.pushurl", NO_PUSH]);
  for (const key of ["remote.origin.promisor", "remote.origin.partialclonefilter", "extensions.partialclone"]) {
    runWorkGit(["config", "--unset-all", key]);
  }
  const alternatesPath = join(gitDir, "objects", "info", "alternates");
  let alternates = "";
  try {
    alternates = readFileSync(alternatesPath, "utf8").trim();
  } catch (error) {
    if (!absent(error)) throw error;
  }
  if (alternates !== "") {
    throw new RepoRefusalError("cloned work/.git unexpectedly retains external alternates");
  }
  if (headSha !== "") {
    if (runWorkGit(["cat-file", "-e", `${headSha}^{commit}`]).status !== 0) {
      if (IS_WIN32) {
        const f = gitAt(work, ["fetch", "--quiet", "--update-shallow", pathToFileURL(effSource).href, headSha], deadlineMs);
        if (f.status !== 0) throw new Error(`git fetch failed: ${(f.stderr ?? "").trim()}`);
      } else {
        mustGit(gitDir, ["fetch", "--quiet", source, headSha], deadlineMs);
      }
    }
    mustWorkGit(["update-ref", "--no-deref", "HEAD", headSha]);
  }
  if (runWorkGit(["rev-parse", "--verify", "-q", "HEAD^{commit}"]).status === 0) {
    const revCheck = runWorkGit(["rev-list", "--objects", "--missing=print", "HEAD"]);
    if (revCheck.status !== 0 || revCheck.stdout.split("\n").some((line) => line.startsWith("?"))) {
      throw new RepoRefusalError("repository has missing offline/promisor objects; cannot run self-contained copy");
    }
    mustWorkGit(["read-tree", "HEAD"]);
  }
  });
}

export function stateChild(stateDir: string, name: "runs" | "locks", create = false): string {
  const path = join(stateDir, name);
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${path} must not be a symlink`);
  if (overlapsPi(path)) throw new Error(`${path} overlaps ~/.pi`);
  if (!create) return path;
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (IS_WIN32) {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${path} must be a real directory`);
    return path;
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
  return path;
}

export function allocateRunPath(stateDir: string): string {
  return join(realpathSync.native(stateChild(stateDir, "runs", true)), `${runStamp()}-worker`);
}

export function prepareRunInto(run: string, stateDir: string, dir: string, protectedExtra: string[] = [], deadlineMs?: number): PreparedRun {
  checkDeadline(deadlineMs);
  const source = realpathSync.native(dir);
  const top = sourceTop(source, deadlineMs);
  const target = top ?? source;
  if (writerRefusal(target)) throw new Error(`${target}, the folder it would copy, is the home folder or above it`);
  if (overlapsPi(target)) throw new Error(`${target}, the folder it would copy, overlaps ~/.pi`);
  const targetCan = canonicalPath(target);
  if (pathsOverlap(targetCan, canonicalPath(stateDir))) throw new Error(`${target}, the folder it would copy, overlaps DS_STATE_DIR (${stateDir})`);
  for (const prot of protectedExtra) {
    if (pathsOverlap(targetCan, canonicalPath(prot))) throw new Error(`${target}, the folder it would copy, overlaps protected path (${prot})`);
  }
  const prefix = relative(target, source);
  mkdirSync(run, { mode: 0o700 });
  try {
    chmodSync(run, 0o700);
    const base = join(run, "base");
    const work = join(run, "work");
    const excluded = copyTree(target, base, [realpathSync.native(stateDir)], deadlineMs);
    copyTree(base, work, [], deadlineMs);
    for (const name of ["tmp", "home"]) mkdirSync(join(run, name), { mode: 0o700 });
    mustGit(join(run, "private.git"), ["init", "-q", "--bare"], deadlineMs);
    if (top !== null) {
      mkdirSync(join(run, "private.git", "info"), { recursive: true });
      writeFileSync(join(run, "private.git", "info", "exclude"), userExclude(target, deadlineMs), { mode: 0o600 });
      workGit(target, run, work, deadlineMs);
    }
    const cwd = join(work, prefix);
    if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${prefix} was not copied`);
    return { run, work, cwd, base, before: scanTree(work, [], deadlineMs).scan, excluded, target, prefix, ignoreRules: top !== null };
  } catch (error) {
    removeRun(run);
    throw error;
  }
}

export function prepareRun(stateDir: string, dir: string, protectedExtra: string[] = [], deadlineMs?: number): PreparedRun {
  const run = allocateRunPath(stateDir);
  return prepareRunInto(run, stateDir, dir, protectedExtra, deadlineMs);
}
