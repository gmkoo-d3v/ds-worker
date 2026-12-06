import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { candidates, scanTree } from "./isolated-copy.mts";
import type { Excluded, Scan } from "./isolated-copy.mts";

export type Capture = { changed: string[]; excluded: Excluded[]; flagged: string[]; patch: string; sha256: string; baseTree: string; workTree: string };

type GitOptions = { input?: string | Buffer; env?: Record<string, string> };
type Entry = { kind: "file"; mode: string; abs: string } | { kind: "link"; target: Buffer } | { kind: "none" };

const FLAGGED_NAMES = new Set(["opencode.json", "opencode.jsonc", ".envrc", "package.json", ".mcp.json", ".pre-commit-config.yaml", ".npmrc"]);
const FLAGGED_DIRS = new Set([".opencode", ".vscode", ".idea", ".claude", ".husky"]);
const IGNORABLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
const ARGS_PER_CALL = 64 * 1024;

export function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  return { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", GIT_ATTR_NOSYSTEM: "1" };
}

export function gitRaw(gitDir: string, args: string[], opts: GitOptions = {}): { status: number; stdout: Buffer; stderr: string } {
  const dir = resolve(gitDir);
  const r = spawnSync("git", [`--git-dir=${dir}`, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
    cwd: dirname(dir),
    env: { ...cleanGitEnv(), ...opts.env },
    input: opts.input,
    maxBuffer: Infinity,
  });
  const stderr = `${r.stderr?.toString("utf8") ?? ""}${r.error ? r.error.message : ""}`;
  return { status: r.status ?? 1, stdout: r.stdout ?? Buffer.alloc(0), stderr };
}

export function git(gitDir: string, args: string[], opts: GitOptions = {}): { status: number; stdout: string; stderr: string } {
  const r = gitRaw(gitDir, args, opts);
  return { status: r.status, stdout: r.stdout.toString("utf8"), stderr: r.stderr };
}

function must(gitDir: string, args: string[], opts: GitOptions = {}): Buffer {
  const r = gitRaw(gitDir, args, opts);
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim()}`);
  return r.stdout;
}

export function fold(name: string): string {
  return name.normalize("NFKC").replace(IGNORABLE, "").toUpperCase().toLowerCase();
}

export function isFlagged(path: string): boolean {
  const parts = path.split("/").map(fold);
  if (FLAGGED_NAMES.has(parts[parts.length - 1] ?? "")) return true;
  return parts.some((part) => part.startsWith(".git") || FLAGGED_DIRS.has(part));
}

export function hasExactName(names: Map<string, Set<string>>, dir: string, name: string): boolean {
  let listed = names.get(dir);
  if (listed === undefined) {
    listed = new Set(readdirSync(dir));
    names.set(dir, listed);
  }
  return listed.has(name);
}

function entryAt(root: string, rel: string, names: Map<string, Set<string>>): Entry {
  const parts = rel.split("/");
  let abs = root;
  try {
    for (const [i, part] of parts.entries()) {
      if (!hasExactName(names, abs, part)) return { kind: "none" };
      abs = join(abs, part);
      const stat = lstatSync(abs);
      if (i < parts.length - 1) {
        if (!stat.isDirectory()) return { kind: "none" };
      } else if (stat.isSymbolicLink()) {
        return { kind: "link", target: readlinkSync(abs, { encoding: "buffer" }) };
      } else if (stat.isFile()) {
        return { kind: "file", mode: stat.mode & 0o100 ? "100755" : "100644", abs };
      }
    }
  } catch {
    return { kind: "none" };
  }
  return { kind: "none" };
}

function hashSide(gitDir: string, root: string, paths: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const files: Array<[string, string, string]> = [];
  const names = new Map<string, Set<string>>();
  for (const path of paths) {
    const entry = entryAt(root, path, names);
    if (entry.kind === "link") {
      const blob = must(gitDir, ["hash-object", "-w", "--no-filters", "--stdin"], { input: entry.target }).toString("utf8").trim();
      out.set(path, `120000 ${blob}`);
    } else if (entry.kind === "file") {
      files.push([path, entry.mode, entry.abs]);
    }
  }
  for (let start = 0; start < files.length;) {
    let end = start;
    let size = 0;
    while (end < files.length && (end === start || size < ARGS_PER_CALL)) {
      size += (files[end]?.[2].length ?? 0) + 1;
      end += 1;
    }
    const chunk = files.slice(start, end);
    const blobs = must(gitDir, ["hash-object", "-w", "--no-filters", "--", ...chunk.map(([, , abs]) => abs)]).toString("utf8").split("\n");
    chunk.forEach(([path, mode], i) => out.set(path, `${mode} ${blobs[i] ?? ""}`));
    start = end;
  }
  return out;
}

function writeTree(gitDir: string, name: string, entries: Map<string, string>): { tree: string; stored: Set<string> } {
  const index = join(gitDir, `capture-${name}.index`);
  rmSync(index, { force: true });
  const env = { GIT_INDEX_FILE: index };
  const lines = [...entries].map(([path, entry]) => Buffer.from(`${entry}\t${path}\0`, "utf8"));
  must(gitDir, ["update-index", "-z", "--index-info"], { input: Buffer.concat(lines), env });
  const tree = must(gitDir, ["write-tree"], { env }).toString("utf8").trim();
  rmSync(index, { force: true });
  const listed = must(gitDir, ["ls-tree", "-r", "-z", "--name-only", tree]).toString("utf8").split("\0");
  return { tree, stored: new Set(listed.filter((path) => path !== "")) };
}

function within(path: string, excluded: Excluded[]): boolean {
  return excluded.some((e) => path === e.path || path.startsWith(`${e.path}/`));
}

export function capture(run: string, before: Scan, excludedAtCopy: Excluded[]): Capture {
  const root = resolve(run);
  const gitDir = join(root, "private.git");
  const base = join(root, "base");
  const work = join(root, "work");
  if (!existsSync(gitDir)) must(gitDir, ["init", "-q", "--bare"]);
  const after = scanTree(work, []);
  const excluded = [...excludedAtCopy];
  for (const e of after.excluded) {
    if (!excluded.some((x) => x.path === e.path)) excluded.push(e);
  }
  const paths = candidates(before, after.scan).filter((path) => !within(path, excluded));
  const baseEntries = hashSide(gitDir, base, paths);
  const workEntries = hashSide(gitDir, work, paths);
  let baseSide = writeTree(gitDir, "base", baseEntries);
  let workSide = writeTree(gitDir, "work", workEntries);
  const refused = paths.filter((path) => (baseEntries.has(path) && !baseSide.stored.has(path)) || (workEntries.has(path) && !workSide.stored.has(path)));
  if (refused.length > 0) {
    for (const path of refused) {
      baseEntries.delete(path);
      workEntries.delete(path);
      excluded.push({ path, reason: "repository metadata" });
    }
    baseSide = writeTree(gitDir, "base", baseEntries);
    workSide = writeTree(gitDir, "work", workEntries);
  }
  const changed = paths.filter((path) => baseEntries.get(path) !== workEntries.get(path));
  const patchBytes = must(gitDir, ["diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", baseSide.tree, workSide.tree]);
  const patch = join(root, "change.patch");
  writeFileSync(patch, patchBytes, { mode: 0o600 });
  return {
    changed,
    excluded,
    flagged: changed.filter(isFlagged),
    patch,
    sha256: createHash("sha256").update(patchBytes).digest("hex"),
    baseTree: baseSide.tree,
    workTree: workSide.tree,
  };
}
