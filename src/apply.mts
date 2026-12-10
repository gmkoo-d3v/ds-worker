import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fold, gitRaw, hasExactName, isFlagged, linkRisk, readBlobs, unreadable } from "./capture.mts";
import { absent, realPath } from "./io.mts";
import { hasGitEntry, removeRun } from "./isolated-copy.mts";

export type Applied = { code: 0 | 1 | 2; written: string[]; message: string };

type Side = { mode: string; oid: string } | null;
type Change = { path: string; before: Side; after: Side };
type Current = { kind: "none" } | { kind: "blocked" } | { kind: "other" } | { kind: "blob"; mode: string; oid: string };
type Plan = { writes: Change[]; deletes: Change[]; blobs: Map<string, Buffer> };
type Record = { outcome: unknown; ignored: unknown; patch_sha256: unknown; changed_files: unknown; base_tree: unknown; work_tree: unknown; target: unknown };

const MODES = new Set(["100644", "100755", "120000"]);
const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const DIFF = ["diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color"];

class Refused extends Error {}

function text(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function must(gitDir: string, args: string[], input?: string): Buffer {
  const r = gitRaw(gitDir, args, input === undefined ? {} : { input });
  if (r.status !== 0) throw new Refused(`git ${args[0]} failed in the run's private.git: ${r.stderr.trim()}`);
  return r.stdout;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function readRecord(run: string): Record {
  let record: unknown;
  try {
    record = JSON.parse(readFileSync(join(run, "result.json"), "utf8"));
  } catch {
    throw new Refused(`${run} has no readable result.json: the run is not complete`);
  }
  if (record === null || typeof record !== "object") throw new Refused(`${run}/result.json is not a result`);
  return record as Record;
}

export function resolveRun(stateDir: string, arg: string, cwd: string): string {
  const runs = join(stateDir, "runs");
  let realRuns: string;
  try {
    realRuns = realpathSync.native(runs);
  } catch {
    throw new Refused(`${runs} does not exist`);
  }
  if (arg === "") throw new Refused("no run given");
  const given = arg.includes("/") ? resolve(cwd, arg) : join(realRuns, arg);
  let real: string;
  try {
    real = realpathSync.native(given);
  } catch {
    throw new Refused(`no run ${arg}`);
  }
  if (dirname(real) !== realRuns || !lstatSync(real).isDirectory()) throw new Refused(`${arg} is not a run folder in ${runs}`);
  return real;
}

function changes(gitDir: string, base: string, work: string): Change[] {
  const fields = must(gitDir, ["diff-tree", "-r", "-z", "--no-renames", base, work]).toString("utf8").split("\0");
  const out: Change[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const head = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [AMDT]$/.exec(fields[i] ?? "");
    const path = fields[i + 1] ?? "";
    if (head === null) throw new Refused("the run's trees could not be read");
    const side = (mode: string, oid: string): Side => (mode === "000000" ? null : { mode, oid });
    out.push({ path, before: side(head[1] ?? "", head[3] ?? ""), after: side(head[2] ?? "", head[4] ?? "") });
  }
  return out;
}

function unsafe(path: string): boolean {
  return path.includes("\0") || path.split("/").some((part) => part === "" || part === "." || part === "..");
}

function insideGit(path: string): boolean {
  return path.split("/").some((part) => fold(part) === ".git");
}

function readNoFollow(abs: string): Buffer {
  const fd = openSync(abs, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) throw new Refused(`${abs} is no longer a regular file`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function current(target: string, path: string, hash: (bytes: Buffer) => string, names: Map<string, Set<string>>): Current {
  const parts = path.split("/");
  let abs = target;
  for (const [i, part] of parts.entries()) {
    const parent = abs;
    abs = join(abs, part);
    const stat = lstatSync(abs, { throwIfNoEntry: false });
    if (stat === undefined) return { kind: "none" };
    if (!hasExactName(names, parent, part)) return { kind: "other" };
    if (i < parts.length - 1) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) return { kind: "blocked" };
    } else if (stat.isSymbolicLink()) {
      return { kind: "blob", mode: "120000", oid: hash(readlinkSync(abs, { encoding: "buffer" })) };
    } else if (stat.isFile()) {
      return { kind: "blob", mode: stat.mode & 0o100 ? "100755" : "100644", oid: hash(readNoFollow(abs)) };
    }
  }
  return { kind: "other" };
}

function inNewRepository(target: string, path: string): boolean {
  const parts = path.split("/").slice(0, -1);
  let dir = target;
  for (const part of parts) {
    dir = join(dir, part);
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat === undefined || !stat.isDirectory()) return false;
    if (hasGitEntry(dir)) return true;
  }
  return false;
}

function preflight(run: string, target: string, allowFlagged: boolean): Plan {
  const record = readRecord(run);
  const { patch_sha256: recorded, base_tree: base, work_tree: work, changed_files: listed } = record;
  if (typeof recorded !== "string" || typeof base !== "string" || typeof work !== "string" || !OID.test(base) || !OID.test(work) || !Array.isArray(listed)) {
    throw new Refused(`${run} is not complete: its capture failed or was not recorded`);
  }
  if (record.outcome !== "CLEAN_RESULT") throw new Refused(`the run ended ${typeof record.outcome === "string" ? record.outcome : "without an outcome"}; it is not applied`);
  for (const name of ["base", "work"]) {
    if (!lstatSync(join(run, name), { throwIfNoEntry: false })?.isDirectory()) throw new Refused(`${run} was applied already, or is not complete: ${name}/ is missing`);
  }
  const patchFile = join(run, "change.patch");
  if (!lstatSync(patchFile, { throwIfNoEntry: false })?.isFile() || sha256(readFileSync(patchFile)) !== recorded) {
    throw new Refused(`${patchFile} does not match the sha256 recorded for the run`);
  }
  const gitDir = join(run, "private.git");
  if (sha256(must(gitDir, [...DIFF, base, work])) !== recorded) throw new Refused("the run's private.git does not hold the patch it recorded (sha256 differs)");
  const all = changes(gitDir, base, work);
  const paths = all.map((change) => change.path);
  if (JSON.stringify([...paths].sort()) !== JSON.stringify([...listed].sort())) throw new Refused("the run's changed_files do not match its patch");
  const targetStat = lstatSync(target, { throwIfNoEntry: false });
  if (!targetStat?.isDirectory() || realpathSync.native(target) !== resolve(target)) throw new Refused(`${target}, the folder the run copied, is no longer a folder at that path`);

  const refuse = (what: string, found: string[]): void => {
    if (found.length > 0) throw new Refused(`${what}: ${found.join(", ")}`);
  };
  refuse("unsafe paths are never applied", paths.filter(unsafe));
  refuse("paths in .git are never applied", paths.filter(insideGit));
  refuse("not a file or a link", all.filter((c) => [c.before, c.after].some((side) => side !== null && (!MODES.has(side.mode) || !OID.test(side.oid)))).map((c) => c.path));
  const prefixes = (path: string): string[] => path.split("/").slice(0, -1).map((_, i, parts) => fold(parts.slice(0, i + 1).join("/")));
  const files = new Set(paths.map(fold));
  const folders = new Set(paths.flatMap(prefixes));
  const swapped = all.filter((c) => c.after !== null && (folders.has(fold(c.path)) || prefixes(c.path).some((prefix) => files.has(prefix))));
  refuse("a file and a folder swap places, apply these by hand", swapped.map((c) => c.path));
  const folded = new Map<string, string[]>();
  for (const path of paths) folded.set(fold(path), [...(folded.get(fold(path)) ?? []), path]);
  const dirSpellings = new Map<string, Set<string>>();
  for (const path of paths) {
    const parts = path.split("/").slice(0, -1);
    for (let i = 0; i < parts.length; i += 1) {
      const rawPrefix = parts.slice(0, i + 1).join("/");
      const key = fold(rawPrefix);
      const set = dirSpellings.get(key) ?? new Set<string>();
      set.add(rawPrefix);
      dirSpellings.set(key, set);
    }
  }
  const dirCollisions = [...dirSpellings.values()].filter((same) => same.size > 1).flatMap((same) => [...same]);
  refuse("names that differ only in case or Unicode form, apply these by hand", [
    ...[...folded.values()].filter((same) => same.length > 1).flat(),
    ...dirCollisions,
  ]);

  const format = must(gitDir, ["rev-parse", "--show-object-format"]).toString("utf8").trim() === "sha256" ? "sha256" : "sha1";
  const hash = (bytes: Buffer): string => createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  const changed: string[] = [];
  const blocked: string[] = [];
  const names = new Map<string, Set<string>>();
  for (const change of all) {
    const now = current(target, change.path, hash, names);
    if (now.kind === "blocked") blocked.push(change.path);
    else if (change.before === null ? now.kind !== "none" : now.kind !== "blob" || now.mode !== change.before.mode || now.oid !== change.before.oid) changed.push(change.path);
  }
  refuse("a folder on the way is now a link or a file", blocked);
  refuse("now inside a repository of its own", paths.filter((path) => inNewRepository(target, path)));
  refuse("changed since the run", changed);

  const writes = all.filter((change) => change.after !== null);
  const blobs = readBlobs(gitDir, writes.map((change) => change.after?.oid ?? ""), hash);
  const links = writes.filter((c) => c.after?.mode === "120000").map((c) => [c.path, blobs.get(c.after?.oid ?? "") ?? Buffer.alloc(0)] as const);
  refuse("links with an empty target or a NUL byte", links.filter(([, bytes]) => bytes.length === 0 || bytes.includes(0)).map(([path]) => path));
  const linkRisks = new Map(links.map(([path, bytes]) => [path, linkRisk(path, bytes)] as const));
  refuse("links targeting .git are never applied", [...linkRisks].filter(([, risk]) => risk === "refuse").map(([path]) => path));
  const hidden = new Set(unreadable(gitDir, base, work, new Map(writes.map((c) => [c.path, blobs.get(c.after?.oid ?? "") ?? Buffer.alloc(0)] as const))));
  if (!allowFlagged) refuse("flagged paths, applied only with --allow-flagged", paths.filter((path) => isFlagged(path) || hidden.has(path) || (linkRisks.get(path) ?? "ok") !== "ok"));
  return { writes, deletes: all.filter((change) => change.after === null), blobs };
}

function folderOf(target: string, path: string, create: boolean, written: string[]): string | null {
  const parts = path.split("/").slice(0, -1);
  let dir = target;
  for (const [i, part] of parts.entries()) {
    dir = join(dir, part);
    let stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat === undefined) {
      if (!create) return null;
      mkdirSync(dir);
      written.push(`${parts.slice(0, i + 1).join("/")}/`);
      stat = lstatSync(dir);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${parts.slice(0, i + 1).join("/")} is a link or not a folder`);
  }
  return dir;
}

function put(target: string, change: Change, blobs: Map<string, Buffer>, written: string[]): void {
  const after = change.after;
  if (after === null) return;
  const bytes = blobs.get(after.oid);
  if (bytes === undefined) throw new Error(`blob ${after.oid} for ${change.path} was not read`);
  const dir = folderOf(target, change.path, true, written) ?? target;
  const final = join(dir, change.path.split("/").pop() ?? "");
  const existing = lstatSync(final, { throwIfNoEntry: false });
  if (existing?.isDirectory()) throw new Error(`${change.path} is a folder`);
  const temp = join(dir, `.ds-worker-${randomBytes(8).toString("hex")}`);
  try {
    if (after.mode === "120000") {
      symlinkSync(bytes, temp);
    } else {
      const exec = after.mode === "100755";
      const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o666);
      try {
        writeFileSync(fd, bytes);
        const kept = (existing?.isFile() ? existing.mode : fstatSync(fd).mode) & 0o777;
        fchmodSync(fd, exec ? kept | ((kept & 0o444) >> 2) : kept & ~0o111);
      } finally {
        closeSync(fd);
      }
    }
    renameSync(temp, final);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

function remove(target: string, path: string, written: string[]): void {
  const dir = folderOf(target, path, false, written);
  if (dir === null) return;
  const final = join(dir, path.split("/").pop() ?? "");
  const stat = lstatSync(final, { throwIfNoEntry: false });
  if (stat === undefined) return;
  if (stat.isDirectory()) throw new Error(`${path} is a folder`);
  unlinkSync(final);
}

function listing(paths: string[]): string {
  return paths.map((path) => `\n  ${path}`).join("");
}

function claim(locks: string, at: string, token: string, warnings: string[]): boolean {
  const fresh = mkdtempSync(join(locks, ".new-"));
  chmodSync(fresh, 0o700);
  writeFileSync(join(fresh, "pid"), `${token}\n`, { mode: 0o600 });
  chmodSync(join(fresh, "pid"), 0o600);
  try {
    renameSync(fresh, at);
    return true;
  } catch (error) {
    const left = removeRun(fresh);
    if (left.length > 0) warnings.push(`could not remove ${left.join(", ")}`);
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST" && code !== "ENOTEMPTY") throw error;
    return false;
  }
}

function holder(path: string): string | null {
  try {
    return readFileSync(join(path, "pid"), "utf8").trim();
  } catch (error) {
    if (absent(error)) return null;
    throw error;
  }
}

function lock(stateDir: string, key: string, what: string, warnings: string[]): () => void {
  const locks = join(stateDir, "locks");
  mkdirSync(locks, { recursive: true, mode: 0o700 });
  chmodSync(locks, 0o700);
  const path = join(locks, createHash("sha256").update(key).digest("hex"));
  const breaker = `${path}.break`;
  const held = (at: string, isBreaker = false): Refused => new Refused(
    `another apply is running for ${what} (its lock is ${at})${isBreaker ? "; if no apply is running, remove the .break lock by hand" : ""}`
  );
  const token = `${process.pid} ${randomBytes(8).toString("hex")}`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (claim(locks, path, token, warnings)) return () => {
      if (holder(path) === token) {
        const left = removeRun(path);
        if (left.length > 0) throw new Error(`could not remove ${left.join(", ")}`);
      }
    };
    const seen = holder(path);
    if (seen === null) continue;
    const pid = Number(seen.split(" ")[0]);
    if (!Number.isInteger(pid) || pid <= 0 || alive(pid)) throw held(path);
    if (!claim(locks, breaker, token, warnings)) throw held(breaker, true);
    try {
      if (holder(path) === seen) {
        const stale = join(locks, `.stale-${randomBytes(8).toString("hex")}`);
        renameSync(path, stale);
        const left = removeRun(stale);
        if (left.length > 0) warnings.push(`could not remove ${left.join(", ")}`);
      }
    } finally {
      const left = removeRun(breaker);
      if (left.length > 0) warnings.push(`could not remove ${left.join(", ")}`);
    }
  }
  throw held(path);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function applyRun(run: string, target: string, allowFlagged: boolean, stateDir?: string): Applied {
  const releases: Array<() => void> = [];
  const warnings: string[] = [];
  let result: Applied;
  try {
    if (stateDir !== undefined) {
      releases.push(lock(stateDir, realPath(target) ?? target, target, warnings));
      releases.push(lock(stateDir, realPath(run) ?? run, run, warnings));
    }
    result = applyLocked(run, target, allowFlagged);
  } catch (error) {
    result = { code: 2, written: [], message: `${text(error)}; nothing was written` };
  }
  const stuck: string[] = [];
  for (const release of releases.reverse()) {
    try {
      release();
    } catch (error) {
      stuck.push(text(error));
    }
  }
  const notes = [
    ...(stuck.length === 0 ? [] : [`warning: a lock could not be released: ${stuck.join("; ")}`]),
    ...(warnings.length === 0 ? [] : [`warning: lock cleanup left files behind: ${warnings.join("; ")}`]),
  ];
  return notes.length === 0 ? result : { ...result, message: `${result.message}\n${notes.join("\n")}` };
}

function skipped(run: string): string {
  let ignored: unknown;
  try {
    ignored = readRecord(run).ignored;
  } catch {
    return "";
  }
  if (!Array.isArray(ignored) || ignored.length === 0) return "";
  return `\nnot applied, because the user's ignore rules match them (the run's ignored):${listing(ignored.map(String))}`;
}

function applyLocked(run: string, target: string, allowFlagged: boolean): Applied {
  let plan: Plan;
  try {
    plan = preflight(run, target, allowFlagged);
  } catch (error) {
    return { code: 2, written: [], message: `${text(error)}; nothing was written` };
  }
  const ignored = skipped(run);
  const written: string[] = [];
  try {
    for (const change of plan.writes) {
      put(target, change, plan.blobs, written);
      written.push(change.path);
    }
    for (const change of plan.deletes) {
      remove(target, change.path, written);
      written.push(change.path);
    }
  } catch (error) {
    return { code: 1, written, message: `failed part-way: ${text(error)}\nthe run is kept: ${run}\nwritten so far in ${target}:${written.length === 0 ? " nothing" : listing(written)}` };
  }
  const left = ["base", "work"].flatMap((name) => removeRun(join(run, name)));
  const warning = left.length === 0 ? "" : `\nwarning: the change is applied, but these could not be removed from the run folder (remove them by hand; chflags nouchg first if one is locked):${listing(left)}`;
  return { code: 0, written, message: `applied to ${target}:${written.length === 0 ? " nothing to change" : listing(written)}${ignored}${warning}` };
}

export function applyNamed(stateDir: string, arg: string, cwd: string, allowFlagged: boolean): Applied {
  let run: string;
  let target: unknown;
  try {
    run = resolveRun(stateDir, arg, cwd);
    target = readRecord(run).target;
  } catch (error) {
    return { code: 2, written: [], message: text(error) };
  }
  if (typeof target !== "string" || !target.startsWith("/")) return { code: 2, written: [], message: `${run}/result.json names no folder to apply to` };
  return applyRun(run, target, allowFlagged, stateDir);
}
