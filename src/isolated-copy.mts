import { spawnSync } from "node:child_process";
import { type BigIntStats, chmodSync, constants, copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { cleanGitEnv, git } from "./capture.mts";
import { absent, realPath } from "./io.mts";

export type Excluded = {
  path: string;
  reason: "repository metadata" | "a repository of its own" | "ds-worker state" | "not a regular file" | "name is not valid UTF-8";
};
export type Scan = Map<string, string>;

type Visit = (rel: string, abs: string, stat: BigIntStats) => void;

export function hasGitEntry(dir: string): boolean {
  try {
    lstatSync(join(dir, ".git"));
    return true;
  } catch (error) {
    if (absent(error)) return false;
    throw error;
  }
}

function normalize(path: string): string {
  return realPath(path) ?? resolve(path);
}

function walk(root: string, skip: string[], visit: Visit, excluded: Excluded[]): void {
  const skipped = new Set(skip.map(normalize));
  const descend = (rel: string, abs: string): void => {
    for (const raw of readdirSync(abs, { encoding: "buffer" })) {
      const name = raw.toString("utf8");
      if (!Buffer.from(name, "utf8").equals(raw)) {
        excluded.push({ path: rel === "" ? name : `${rel}/${name}`, reason: "name is not valid UTF-8" });
        continue;
      }
      const childRel = rel === "" ? name : `${rel}/${name}`;
      const childAbs = join(abs, name);
      if (rel === "" && name === ".git") {
        excluded.push({ path: childRel, reason: "repository metadata" });
        continue;
      }
      if (skipped.has(childAbs)) {
        excluded.push({ path: childRel, reason: "ds-worker state" });
        continue;
      }
      const stat = lstatSync(childAbs, { bigint: true });
      if (stat.isDirectory()) {
        if (hasGitEntry(childAbs)) {
          excluded.push({ path: childRel, reason: "a repository of its own" });
          continue;
        }
        visit(childRel, childAbs, stat);
        descend(childRel, childAbs);
      } else if (stat.isFile() || stat.isSymbolicLink()) {
        visit(childRel, childAbs, stat);
      } else {
        excluded.push({ path: childRel, reason: "not a regular file" });
      }
    }
  };
  descend("", normalize(root));
}

export function copyTree(src: string, dst: string, skip: string[]): Excluded[] {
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
      symlinkSync(readlinkSync(abs, { encoding: "buffer" }), target);
    } else {
      copyFileSync(abs, target, constants.COPYFILE_FICLONE);
      chmodSync(target, mode);
    }
  }, excluded);
  for (const [dir, mode] of dirs.reverse()) chmodSync(dir, mode);
  return excluded;
}

export function scanTree(root: string, skip: string[]): { scan: Scan; excluded: Excluded[] } {
  const scan: Scan = new Map();
  const excluded: Excluded[] = [];
  walk(root, skip, (rel, _abs, stat) => {
    const type = stat.isDirectory() ? "d" : stat.isSymbolicLink() ? "l" : "f";
    scan.set(rel, `${type} ${stat.ino} ${stat.ctimeNs} ${stat.size} ${stat.mode}`);
  }, excluded);
  return { scan, excluded };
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

const NO_PUSH = "/dev/null/ds-worker-copy";
const pad2 = (value: number): string => String(value).padStart(2, "0");

export function runStamp(now: Date = new Date()): string {
  return `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}-${process.pid}`;
}

function writerRefusal(path: string): boolean {
  const here = normalize(path);
  const rawHome = process.env.HOME || homedir();
  const home = rawHome ? realPath(rawHome) ?? "" : "";
  return here === "/" || (home !== "" && (home === here || home.startsWith(`${here}/`)));
}

function entryName(entry: string | Buffer): string {
  return Buffer.isBuffer(entry) ? entry.toString("utf8") : entry;
}

function joinEntry(dir: string | Buffer, name: Buffer): Buffer {
  const prefix = Buffer.isBuffer(dir) ? dir : Buffer.from(dir);
  const sep = prefix.length > 0 && prefix[prefix.length - 1] === 0x2f ? Buffer.alloc(0) : Buffer.from("/");
  return Buffer.concat([prefix, sep, name]);
}

function removeEntry(path: string | Buffer): string[] {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    return absent(error) ? [] : [entryName(path)];
  }
  if (!stat.isDirectory()) {
    try {
      unlinkSync(path);
      return [];
    } catch (error) {
      return absent(error) ? [] : [entryName(path)];
    }
  }
  try { chmodSync(path, 0o700); } catch {}
  let names: Buffer[];
  try {
    names = readdirSync(path, { encoding: "buffer" });
  } catch {
    return [entryName(path)];
  }
  const left = names.flatMap((name) => {
    if (typeof path === "string") {
      const s = name.toString("utf8");
      if (Buffer.from(s, "utf8").equals(name)) return removeEntry(join(path, s));
    }
    return removeEntry(joinEntry(path, name));
  });
  if (left.length > 0) return left;
  try {
    rmdirSync(path);
    return [];
  } catch (error) {
    return absent(error) ? [] : [entryName(path)];
  }
}

export function removeRun(path: string): string[] {
  return removeEntry(path);
}

function sourceTop(dir: string): string | null {
  const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"], {
    cwd: dir,
    env: { ...cleanGitEnv(), LC_ALL: "C", LANGUAGE: "" },
    encoding: "utf8",
    maxBuffer: Infinity,
  });
  const stderr = `${r.stderr ?? ""}${r.error?.message ?? ""}`.trim();
  if (r.status === 128 && /^fatal: not a git repository\b/m.test(stderr)) return null;
  const top = r.status === 0 ? (r.stdout ?? "").replace(/\n$/, "") : "";
  if (top === "") throw new Error(`git cannot tell whether ${dir} is in a repository: ${stderr === "" ? `exit ${r.status ?? "?"}` : stderr}`);
  return realpathSync.native(top);
}

function userExclude(top: string): Buffer {
  const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], {
    cwd: top,
    env: cleanGitEnv(),
    encoding: "utf8",
    maxBuffer: Infinity,
  });
  const path = r.status === 0 ? (r.stdout ?? "").replace(/\n$/, "") : "";
  if (path === "") throw new Error(`git cannot name the repository's info/exclude: ${`${r.stderr ?? ""}${r.error?.message ?? ""}`.trim()}`);
  try {
    return readFileSync(path);
  } catch (error) {
    if (absent(error)) return Buffer.alloc(0);
    throw error;
  }
}

function mustGit(gitDir: string, args: string[]): void {
  const r = git(gitDir, args);
  if (r.status !== 0) throw new Error(`git ${args.find((arg) => !arg.startsWith("-")) ?? ""} failed: ${r.stderr.trim()}`);
}

function gitAt(cwd: string, args: string[]) {
  return spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
    cwd,
    env: cleanGitEnv(),
    encoding: "utf8",
    maxBuffer: Infinity,
  });
}

function workGit(source: string, run: string, work: string): void {
  const shallow = gitAt(source, ["rev-parse", "--is-shallow-repository"]).stdout?.trim() === "true";
  const detached = gitAt(source, ["symbolic-ref", "-q", "HEAD"]).status !== 0;
  const headSha = detached ? (gitAt(source, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]).stdout ?? "").trim() : "";
  const clone = join(run, "clone");
  const r = gitAt(run, ["clone", "--quiet", shallow ? "--no-local" : "--shared", "--no-checkout", "--", source, clone]);
  if (r.status !== 0) throw new Error(`git clone failed: ${`${r.stderr ?? ""}${r.error?.message ?? ""}`.trim()}`);
  const mode = statSync(work).mode & 0o7777;
  chmodSync(work, mode | 0o700);
  renameSync(join(clone, ".git"), join(work, ".git"));
  chmodSync(work, mode);
  rmdirSync(clone);
  const gitDir = join(work, ".git");
  const tree = `--work-tree=${work}`;
  mustGit(gitDir, [tree, "config", "remote.origin.pushurl", NO_PUSH]);
  if (headSha !== "") {
    if (git(gitDir, ["cat-file", "-e", `${headSha}^{commit}`]).status !== 0) {
      mustGit(gitDir, ["fetch", "--quiet", source, headSha]);
    }
    mustGit(gitDir, [tree, "update-ref", "--no-deref", "HEAD", headSha]);
  }
  if (git(gitDir, [tree, "rev-parse", "--verify", "-q", "HEAD^{commit}"]).status === 0) mustGit(gitDir, [tree, "read-tree", "HEAD"]);
}

export function prepareRun(stateDir: string, dir: string): PreparedRun {
  const source = realpathSync.native(dir);
  const top = sourceTop(source);
  const target = top ?? source;
  if (writerRefusal(target)) throw new Error(`${target}, the folder it would copy, is the home folder or above it`);
  const prefix = relative(target, source);
  const runs = join(stateDir, "runs");
  mkdirSync(runs, { recursive: true, mode: 0o700 });
  chmodSync(runs, 0o700);
  const run = join(realpathSync.native(runs), `${runStamp()}-worker`);
  mkdirSync(run, { mode: 0o700 });
  try {
    chmodSync(run, 0o700);
    const base = join(run, "base");
    const work = join(run, "work");
    const excluded = copyTree(target, base, [realpathSync.native(stateDir)]);
    copyTree(base, work, []);
    for (const name of ["tmp", "opencode"]) mkdirSync(join(run, name), { mode: 0o700 });
    mustGit(join(run, "private.git"), ["init", "-q", "--bare"]);
    if (top !== null) {
      mkdirSync(join(run, "private.git", "info"), { recursive: true });
      writeFileSync(join(run, "private.git", "info", "exclude"), userExclude(target), { mode: 0o600 });
      workGit(target, run, work);
    }
    const cwd = join(work, prefix);
    if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${prefix} was not copied`);
    return { run, work, cwd, base, before: scanTree(work, []).scan, excluded, target, prefix, ignoreRules: top !== null };
  } catch (error) {
    removeRun(run);
    throw error;
  }
}
