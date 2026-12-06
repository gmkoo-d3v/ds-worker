import { type BigIntStats, chmodSync, constants, copyFileSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";

export type Excluded = {
  path: string;
  reason: "repository metadata" | "a repository of its own" | "ds-worker state" | "not a regular file" | "name is not valid UTF-8";
};
export type Scan = Map<string, string>;

type Visit = (rel: string, abs: string, stat: BigIntStats) => void;

function hasGitEntry(dir: string): boolean {
  try {
    lstatSync(join(dir, ".git"));
    return true;
  } catch {
    return false;
  }
}

function normalize(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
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
      symlinkSync(readlinkSync(abs), target);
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
