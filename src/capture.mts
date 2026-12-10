import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { absent } from "./io.mts";
import { candidates, scanTree } from "./isolated-copy.mts";
import type { Excluded, Scan } from "./isolated-copy.mts";

export type Capture = { changed: string[]; excluded: Excluded[]; flagged: string[]; ignored: string[]; patch: string; sha256: string; baseTree: string; workTree: string };

type GitOptions = { input?: string | Buffer; env?: Record<string, string>; cwd?: string };
type Entry = { kind: "file"; mode: string; abs: string } | { kind: "link"; target: Buffer } | { kind: "none" };

const FLAGGED_NAMES = new Set([
  "opencode.json", "opencode.jsonc", ".envrc", "package.json", ".mcp.json", ".pre-commit-config.yaml", ".npmrc",
  "claude.md", "claude.local.md", "agents.md", "agents.override.md", "gemini.md", ".cursorrules", ".devcontainer.json",
  ".yarnrc", ".yarnrc.yml", ".pnpmfile.cjs", ".pnpmfile.mjs", "pnpmfile.js", ".pnp.cjs", ".pnp.loader.mjs",
  "mise.toml", ".mise.toml", "mise.local.toml", ".mise.local.toml", "rust-toolchain", "rust-toolchain.toml",
  "bunfig.toml", "pnpm-workspace.yaml",
]);
const FLAGGED_DIRS = new Set([
  ".opencode", ".vscode", ".idea", ".claude", ".husky", ".cursor", ".devcontainer",
  ".codex", ".gemini", ".agents", ".lefthook", ".lefthook-local", "mise-tasks", ".mise-tasks",
]);
const FLAGGED_NAME_PATTERNS = [
  /^\.?lefthook(-local)?\.(yml|yaml|toml|json|jsonc)$/,
  /^\.?mise\.[a-z0-9._-]+\.toml$/,
];
const FLAGGED_DIR_SEQS = [
  [".yarn", "plugins"], [".yarn", "releases"],
  [".mise", "tasks"], ["mise", "tasks"], [".config", "mise", "tasks"],
];
const FLAGGED_FILE_SEQS = [
  [".cargo", "config"], [".cargo", "config.toml"],
  [".mise", "config.toml"], [".mise", "config.local.toml"],
  ["mise", "config.toml"], ["mise", "config.local.toml"],
  [".config", "mise", "config.toml"], [".config", "mise", "config.local.toml"],
  [".config", "mise.toml"], [".config", "mise.local.toml"],
];
const FLAGGED_CONFD_SEQS = [
  [".mise", "conf.d"], ["mise", "conf.d"], [".config", "mise", "conf.d"],
];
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
  const r = spawnSync("git", [`--git-dir=${dir}`, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.attributesFile=/dev/null", ...args], {
    cwd: opts.cwd ?? dirname(dir),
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
  let current = name;
  for (let round = 0; round < 8; round += 1) {
    const next = current.normalize("NFKC").replace(IGNORABLE, "").toLowerCase().toUpperCase().toLowerCase();
    if (next === current) return current;
    current = next;
  }
  throw new Error(`a name does not settle under case folding: ${JSON.stringify(name)}`);
}

export type LinkRisk = "refuse" | "flag" | "ok";

export function linkRisk(path: string, target: Buffer): LinkRisk {
  const text = target.toString("utf8");
  const validUtf8 = Buffer.from(text, "utf8").equals(target);
  const rawParts = text.split("/");
  if (rawParts.some((part) => fold(part) === ".git")) return "refuse";
  if (!validUtf8 || text.startsWith("/")) return "flag";
  if (rawParts.some((part) => fold(part).startsWith(".git"))) return "flag";
  const stack = path.includes("/") ? path.split("/").slice(0, -1) : [];
  for (const part of rawParts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (stack.length === 0) return "flag";
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.some((part) => fold(part).startsWith(".git")) ? "flag" : "ok";
}

function hasSeq(parts: string[], seq: string[]): boolean {
  return parts.some((_, i) => i + seq.length <= parts.length && seq.every((s, j) => parts[i + j] === s));
}

function endsWithSeq(parts: string[], seq: string[]): boolean {
  return parts.length >= seq.length && seq.every((s, i) => parts[parts.length - seq.length + i] === s);
}

export function isFlagged(path: string): boolean {
  const parts = path.split("/").map(fold);
  const last = parts[parts.length - 1] ?? "";
  if (FLAGGED_NAMES.has(last) || FLAGGED_NAME_PATTERNS.some((pattern) => pattern.test(last))) return true;
  if (parts.some((part) => part.startsWith(".git") || FLAGGED_DIRS.has(part))) return true;
  if (FLAGGED_DIR_SEQS.some((seq) => hasSeq(parts, seq))) return true;
  if (FLAGGED_FILE_SEQS.some((seq) => endsWithSeq(parts, seq))) return true;
  const parents = parts.slice(0, -1);
  return last.endsWith(".toml") && FLAGGED_CONFD_SEQS.some((seq) => endsWithSeq(parents, seq));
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
  } catch (error) {
    if (absent(error)) return { kind: "none" };
    throw error;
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

export function readBlobs(gitDir: string, oids: string[], hash?: (bytes: Buffer) => string): Map<string, Buffer> {
  const blobs = new Map<string, Buffer>();
  const wanted = [...new Set(oids)];
  if (wanted.length === 0) return blobs;
  const out = must(gitDir, ["cat-file", "--batch"], { input: `${wanted.join("\n")}\n` });
  let at = 0;
  for (const oid of wanted) {
    const end = out.indexOf(10, at);
    const head = /^([0-9a-f]+) blob (\d+)$/.exec(out.subarray(at, end < 0 ? out.length : end).toString("utf8"));
    if (end < 0 || head === null || head[1] !== oid) throw new Error(`blob ${oid} is missing from the run's private.git`);
    const size = Number(head[2]);
    const stop = end + 1 + size;
    if (stop + 1 > out.length || out[stop] !== 10) throw new Error(`blob ${oid} came back cut short from the run's private.git`);
    const bytes = out.subarray(end + 1, stop);
    if (hash !== undefined && hash(bytes) !== oid) throw new Error(`blob ${oid} in the run's private.git does not hash to its id`);
    blobs.set(oid, bytes);
    at = stop + 1;
  }
  if (at !== out.length) throw new Error("the run's private.git answered more than was asked");
  return blobs;
}

export function unreadable(gitDir: string, baseTree: string, workTree: string, written: Map<string, Buffer>): string[] {
  const fields = must(gitDir, ["diff", "--numstat", "-z", "--no-renames", baseTree, workTree]).toString("utf8").split("\0");
  const binary = new Set(fields.filter((field) => field.startsWith("-\t-\t")).map((field) => field.slice(4)));
  return [...written].filter(([path, bytes]) => bytes.includes(0) || binary.has(path)).map(([path]) => path);
}

function pastLinkOrFile(base: string, path: string): boolean {
  let dir = base;
  for (const part of path.split("/").slice(0, -1)) {
    dir = join(dir, part);
    let stat;
    try {
      stat = lstatSync(dir);
    } catch (error) {
      if (absent(error)) return false;
      throw error;
    }
    if (!stat.isDirectory()) return true;
  }
  return false;
}

function ignoredBy(gitDir: string, base: string, paths: string[]): string[] {
  const asked = paths.filter((path) => !pastLinkOrFile(base, path));
  if (asked.length === 0) return [];
  const r = gitRaw(gitDir, [`--work-tree=${base}`, "-c", "core.excludesFile=/dev/null", "check-ignore", "--no-index", "--stdin", "-z"], {
    input: Buffer.concat(asked.map((path) => Buffer.from(`./${path}\0`, "utf8"))),
    cwd: base,
  });
  if (r.status !== 0 && r.status !== 1) throw new Error(`git check-ignore failed: ${r.stderr.trim()}`);
  const matched = new Set(r.stdout.toString("utf8").split("\0").filter((path) => path.startsWith("./")).map((path) => path.slice(2)));
  return asked.filter((path) => matched.has(path));
}

function within(path: string, excluded: Excluded[]): boolean {
  return excluded.some((e) => path === e.path || path.startsWith(`${e.path}/`));
}

export function capture(run: string, before: Scan, excludedAtCopy: Excluded[], ignoreRules = false): Capture {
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
  const ignored = ignoreRules ? ignoredBy(gitDir, base, paths.filter((path) => baseEntries.get(path) !== workEntries.get(path))) : [];
  for (const path of ignored) {
    baseEntries.delete(path);
    workEntries.delete(path);
  }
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
  const oids = new Map(changed.flatMap((path) => {
    const entry = workEntries.get(path);
    return entry === undefined ? [] : [[path, entry.slice(entry.indexOf(" ") + 1)] as const];
  }));
  const blobs = readBlobs(gitDir, [...oids.values()]);
  const written = new Map([...oids].map(([path, oid]) => [path, blobs.get(oid) ?? Buffer.alloc(0)] as const));
  const hidden = new Set(unreadable(gitDir, baseSide.tree, workSide.tree, written));
  const riskyLink = (path: string): boolean => {
    const entry = workEntries.get(path);
    if (entry === undefined || !entry.startsWith("120000 ")) return false;
    const bytes = written.get(path);
    return bytes === undefined || linkRisk(path, bytes) !== "ok";
  };
  const patchBytes = must(gitDir, ["diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", baseSide.tree, workSide.tree]);
  const patch = join(root, "change.patch");
  writeFileSync(patch, patchBytes, { mode: 0o600 });
  return {
    changed,
    excluded,
    flagged: changed.filter((path) => isFlagged(path) || hidden.has(path) || riskyLink(path)),
    ignored,
    patch,
    sha256: createHash("sha256").update(patchBytes).digest("hex"),
    baseTree: baseSide.tree,
    workTree: workSide.tree,
  };
}
