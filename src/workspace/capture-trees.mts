import { lstatSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { IS_WIN32, absent } from "../platform/io.mts";
import { must } from "./capture-git.mts";

type Entry = { kind: "file"; mode: string; abs: string } | { kind: "link"; target: Buffer } | { kind: "none" };

const ARGS_PER_CALL = IS_WIN32 ? 16 * 1024 : 64 * 1024;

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
        return { kind: "file", mode: IS_WIN32 ? "100644" : (stat.mode & 0o100 ? "100755" : "100644"), abs };
      }
    }
  } catch (error) {
    if (absent(error)) return { kind: "none" };
    throw error;
  }
  return { kind: "none" };
}

export function hashSide(gitDir: string, root: string, paths: string[], timeoutMs?: () => number | undefined, write = true): Map<string, string> {
  const out = new Map<string, string>();
  const files: Array<[string, string, string]> = [];
  const names = new Map<string, Set<string>>();
  const writeFlag = write ? ["-w"] : [];
  for (const path of paths) {
    const entry = entryAt(root, path, names);
    if (entry.kind === "link") {
      const blob = must(gitDir, ["hash-object", ...writeFlag, "--no-filters", "--stdin"], { input: entry.target, timeoutMs: timeoutMs?.() }).toString("utf8").trim();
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
    const blobs = must(gitDir, ["hash-object", ...writeFlag, "--no-filters", "--", ...chunk.map(([, , abs]) => abs)], { timeoutMs: timeoutMs?.() }).toString("utf8").split("\n");
    chunk.forEach(([path, mode], i) => out.set(path, `${mode} ${blobs[i] ?? ""}`));
    start = end;
  }
  return out;
}

export function writeTree(gitDir: string, name: string, entries: Map<string, string>, indexPrefix = "capture", timeoutMs?: () => number | undefined): { tree: string; stored: Set<string> } {
  const index = join(gitDir, `${indexPrefix}-${name}.index`);
  rmSync(index, { force: true });
  try {
    const env = { GIT_INDEX_FILE: index };
    const lines = [...entries].map(([path, entry]) => Buffer.from(`${entry}\t${path}\0`, "utf8"));
    must(gitDir, ["update-index", "-z", "--index-info"], { input: Buffer.concat(lines), env, timeoutMs: timeoutMs?.() });
    const tree = must(gitDir, ["write-tree"], { env, timeoutMs: timeoutMs?.() }).toString("utf8").trim();
    const listed = must(gitDir, ["ls-tree", "-r", "-z", "--name-only", tree], { timeoutMs: timeoutMs?.() }).toString("utf8").split("\0");
    return { tree, stored: new Set(listed.filter((path) => path !== "")) };
  } finally {
    rmSync(index, { force: true });
  }
}

export function readBlobs(gitDir: string, oids: string[], hash?: (bytes: Buffer) => string, timeoutMs?: number): Map<string, Buffer> {
  const blobs = new Map<string, Buffer>();
  const wanted = [...new Set(oids)];
  if (wanted.length === 0) return blobs;
  const out = must(gitDir, ["cat-file", "--batch"], { input: `${wanted.join("\n")}\n`, timeoutMs });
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

export function unreadable(gitDir: string, baseTree: string, workTree: string, written: Map<string, Buffer>, timeoutMs?: number): string[] {
  const fields = must(gitDir, ["diff", "--numstat", "-z", "--no-renames", baseTree, workTree], { timeoutMs }).toString("utf8").split("\0");
  const out = new Set(fields.filter((field) => field.startsWith("-\t-\t")).map((field) => field.slice(4)).filter((path) => path !== ""));
  for (const [path, bytes] of written) {
    if (bytes.includes(0)) out.add(path);
  }
  return [...out];
}

export function lsTreeEntries(gitDir: string, tree: string, timeoutMs?: number): Map<string, string> {
  const out = must(gitDir, ["ls-tree", "-r", "-z", tree], { timeoutMs }).toString("utf8");
  const map = new Map<string, string>();
  for (const rec of out.split("\0")) {
    if (rec === "") continue;
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const meta = rec.slice(0, tab);
    const path = rec.slice(tab + 1);
    const parts = meta.split(" ");
    if (parts.length === 3 && parts[1] === "blob") {
      map.set(path, `${parts[0]} ${parts[2]}`);
    }
  }
  return map;
}
