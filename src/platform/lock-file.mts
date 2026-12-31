import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readdirSync, type BigIntStats, lstatSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { sleepSyncMs, WIN_RENAME_EACCES_POLICY } from "./fs-retry.mts";
import { toWin32LongPath as long } from "./path-match.mts";
import { IS_WIN32, openNoFollowSync, absent } from "./io.mts";
import { readFdBounded, readSmallNoFollow } from "./ipc.mts";
import { ProcessProbe } from "./process-probe.mts";

export interface ParsedLockMeta {
  readonly pid: number;
  readonly createdAtMs: number;
  readonly dev?: bigint;
  readonly ino?: bigint;
}

function parseIdentity(value: unknown): bigint | undefined {
  if (typeof value === "string" && /^[0-9]+$/.test(value)) return BigInt(value);
  return typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value) : undefined;
}

export function parseLockMeta(raw: string): ParsedLockMeta | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const pid = typeof parsed.pid === "number" ? parsed.pid : NaN;
      const createdAtMs = typeof parsed.createdAtMs === "number" ? parsed.createdAtMs : 0;
      const dev = parseIdentity(parsed.dev);
      const ino = parseIdentity(parsed.ino);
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
  readonly onCleanup?: (movedPath: string, movedStat: BigIntStats | undefined, metaMatched: boolean, origStat: BigIntStats) => void;
}

function readMeta(file: string, expected?: BigIntStats): ParsedLockMeta | null {
  if (expected) {
    try {
      const current = readFile(file);
      return current && same(current.stat, expected) ? parseLockMeta(current.raw) : null;
    } catch {
      return null;
    }
  }
  const raw = readSmallNoFollow(file, 4096);
  return raw === null ? null : parseLockMeta(raw);
}

function matches(meta: ParsedLockMeta | null, stat: BigIntStats): meta is ParsedLockMeta {
  return meta !== null && meta.dev === stat.dev && meta.ino === stat.ino;
}

type WinGate = { acquired: false; collision: unknown } | { acquired: true; close: () => void };
type LockFile = { stat: BigIntStats; raw: string };
type LockDir = { stat: BigIntStats; file?: LockFile };

const testedRoots = new Map<string, BigIntStats>();
const wrapper = /^([a-f0-9]{64})\.release-v2-([1-9]\d*)-[a-f0-9]{24}$/;

function winGatePath(path: string): string {
  const name = basename(path);
  const key = /^([a-f0-9]{64})(?:\.break)?$/.exec(name)?.[1] ?? wrapper.exec(name)?.[1];
  return join(dirname(path), key ? `.wlk-k-${key}` : `.wlk-a-${createHash("sha256").update(name).digest("hex")}`);
}

function same(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function retry<T,>(run: () => T, attempts = 5, gate = false): T {
  for (let i = 1; ; i++) {
    try {
      return run();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code ?? "";
      if (i >= attempts || !(WIN_RENAME_EACCES_POLICY.codes.has(code) || (gate && code === "ENOENT"))) throw error;
      const ms = Math.min(50, 4 * 2 ** (i - 1));
      sleepSyncMs(attempts === 25 ? ms + Math.floor(Math.random() * (ms / 2)) : 2 ** (i - 1));
    }
  }
}

function gateFd(path: string): number {
  if (!IS_WIN32) throw new Error("Windows lock on a non-Windows platform");
  const win: typeof constants & { O_EXLOCK?: number; O_TEMPORARY?: number } = constants;
  const flags = win.O_RDWR | win.O_CREAT | win.O_EXCL | (win.O_EXLOCK ?? 0x10000000) | (win.O_TEMPORARY ?? 0x40);
  return openSync(long(path), flags, 0o600);
}

function tryWinGate(path: string): WinGate {
  try {
    const fd = retry(() => gateFd(path), 5, true);
    return { acquired: true, close: () => closeSync(fd) };
  } catch (collision) {
    if ((collision as NodeJS.ErrnoException)?.code === "EEXIST") return { acquired: false, collision };
    throw collision;
  }
}

function probe(root: string): void {
  const resolved = resolve(root);
  const stat = lstatSync(long(resolved), { bigint: true });
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("invalid lock directory: " + root);
  const cached = testedRoots.get(resolved);
  if (cached && same(stat, cached)) return;
  const path = join(root, ".wlk-p-" + randomBytes(12).toString("hex"));
  const target = long(path);
  const expect = (op: string, code: string, run: () => unknown) => {
    try {
      run();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === code) return;
      if (!["EEXIST", "ENOENT", "EBUSY", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
    throw Object.assign(new Error(`unsupported Windows lock ${op} at ${path} (Node ${process.version}, libuv ${process.versions.uv})`), { code: "ENOTSUP" });
  };
  for (let pass = 0; pass < 2; pass++) {
    const fd = retry(() => gateFd(path), 5, true);
    let owned: BigIntStats | undefined;
    try {
      owned = fstatSync(fd, { bigint: true });
      if (pass === 0) {
        expect("create", "EEXIST", () => closeSync(gateFd(path)));
        expect("read", "EBUSY", () => closeSync(openSync(target, "r")));
        expect("read/write", "EBUSY", () => closeSync(openSync(target, "r+")));
        expect("unlink", "EBUSY", () => unlinkSync(target));
      }
    } finally {
      closeSync(fd);
      expect("delete on close", "ENOENT", () => {
        const remaining = lstatSync(target, { bigint: true });
        if (owned && same(owned, remaining)) unlinkSync(target);
      });
    }
  }
  testedRoots.set(resolved, stat);
}

function reserve(prefix: string, kind: "stage" | "wrapper", warn?: (error: unknown) => void) {
  for (let attempt = 1; ; attempt++) {
    const path = prefix + process.pid + "-" + randomBytes(12).toString("hex");
    const gate = kind === "stage" ? tryWinGate(winGatePath(path)) : undefined;
    if (gate && !gate.acquired) {
      if (attempt === 5) throw gate.collision;
      continue;
    }
    try {
      retry(() => mkdirSync(long(path), { mode: 0o700 }), kind === "wrapper" ? 5 : 1);
      return { path, close: gate?.close };
    } catch (error) {
      try { gate?.close(); } catch (e) { warn?.(e); }
      if (attempt === 5 || (error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
    }
  }
}

function entries(path: string) {
  return readdirSync(long(path), { withFileTypes: true });
}

function lookup(path: string) {
  const name = basename(path);
  const found = entries(dirname(path)).filter(e => e.name.toLowerCase().replace(/[ .]+$/, "") === name);
  if (!found.length) return undefined;
  return found.length === 1 && found[0]!.name === name ? found[0] : null;
}

function readFile(path: string): LockFile | null {
  const target = long(path);
  const stat = lstatSync(target, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > 4096n) return null;
  const fd = openNoFollowSync(target, constants.O_RDONLY);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || !same(stat, opened)) return null;
    const data = readFdBounded(fd, 4096);
    const end = lstatSync(target, { bigint: true });
    if (!data || BigInt(data.length) !== stat.size || !same(stat, end) || end.nlink !== 1n || end.size !== stat.size) return null;
    return { stat, raw: data.toString("latin1") };
  } finally {
    closeSync(fd);
  }
}

function snapshot(path: string): LockDir | null {
  const stat = lstatSync(long(path), { bigint: true });
  if (!stat.isDirectory()) return null;
  const inner = entries(path);
  if (inner.length === 0) return { stat };
  if (inner.length !== 1 || inner[0]!.name !== "pid" || !inner[0]!.isFile()) return null;
  const file = readFile(join(path, "pid"));
  return file && same(stat, lstatSync(long(path), { bigint: true })) ? { stat, file } : null;
}

function verify(path: string, expected: LockDir): void {
  const cur = snapshot(path);
  if (!cur?.file || !expected.file || !same(cur.stat, expected.stat) ||
      !same(cur.file.stat, expected.file.stat) || cur.file.raw !== expected.file.raw) {
    throw new Error("lock identity or contents changed at " + path);
  }
}

function remove(path: string, directory: boolean, attempts: number): void {
  try {
    retry(() => directory ? rmdirSync(long(path)) : unlinkSync(long(path)), attempts);
  } catch (error) {
    const op = directory ? "rmdir" : "unlink";
    throw Object.assign(new Error(`${op} ${path}: ${error}`, { cause: error }), { code: (error as NodeJS.ErrnoException).code, path });
  }
}

function clean(path: string, pid: boolean, attempts: number, allowMissingPid = false): void {
  if (pid) {
    try { remove(join(path, "pid"), false, attempts); } catch (error) {
      if (!allowMissingPid || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  remove(path, true, attempts);
}

function detach(path: string, expected: LockDir, gc = false): void {
  verify(path, expected);
  const { path: outer } = reserve(path.replace(/\.break$/, "") + ".release-v2-", "wrapper");
  const item = join(outer, "item");
  if (entries(outer).length !== 0) throw new Error("unexpected entries in " + outer);
  try {
    retry(() => renameSync(long(path), long(item)), gc ? 5 : 25);
  } catch (error) {
    try { rmdirSync(long(outer)); } catch {}
    throw error;
  }
  verify(item, expected);
  clean(item, true, gc ? 5 : 1);
  remove(outer, true, gc ? 5 : 1);
}

const record = /^(\d+) [a-zA-Z0-9]+ (worker|apply|reader|gc)(?:\r?\n)?$/;

export class StaleLockRecovery {
  static readonly windows = {
    winGatePath, tryWinGate, probe, reserve, retry, entries, lookup, readFile, snapshot, remove, clean, detach, wrapper, record,
  };

  private readonly probe: ProcessProbe;
  private readonly now: () => number;

  constructor(probe: ProcessProbe = new ProcessProbe(), now: () => number = Date.now) {
    this.probe = probe;
    this.now = now;
  }

  tryRecover(lockPath: string, dir: string, policy: StaleLockPolicy): boolean {
    let st: BigIntStats | undefined;
    try {
      st = lstatSync(lockPath, { bigint: true, throwIfNoEntry: false });
    } catch {
      return false;
    }
    if (!st) return true;
    if (st.isSymbolicLink() || (!st.isFile() && !(policy.allowDirectory && st.isDirectory()))) return false;
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== BigInt(uid)) return false;

    const owner = policy.innerOwnerName ?? "owner";
    const meta = st.isDirectory() && policy.metaPath ? readMeta(policy.metaPath) : null;
    const metaMatched = matches(meta, st);
    const dead = (pid: number) => this.probe.isDead(pid, { minPid: 1, maxPid: Number.MAX_SAFE_INTEGER, invalidReturns: "alive" });
    if (meta && (meta.ino === undefined || meta.dev === undefined) && !dead(meta.pid)) return false;
    const info = metaMatched ? meta : st.isDirectory()
      ? readMeta(join(lockPath, owner))
      : readMeta(lockPath, policy.allowDirectory ? undefined : st);
    const stale = info
      ? dead(info.pid)
      : this.now() - Number(st.mtimeMs) >= policy.staleMs;
    if (!stale) return false;

    try {
      const cur = lstatSync(lockPath, { bigint: true, throwIfNoEntry: false });
      if (!cur) return true;
      if (cur.isSymbolicLink() || !same(cur, st)) return false;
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
        policy.onCleanup(moved, lstatSync(moved, { bigint: true, throwIfNoEntry: false }), metaMatched, st);
        return true;
      }
      if (policy.allowDirectory) {
        const movedStat = lstatSync(moved, { bigint: true, throwIfNoEntry: false });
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
