import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { candidates, copyTree, scanTree } from "../../../src/workspace/isolated-copy.mts";

const NAMES = ["a", "b", "c", "d", "e"];
const rel = fc.array(fc.constantFrom(...NAMES), { minLength: 1, maxLength: 2 }).map((p) => p.join("/"));
const content = fc.array(fc.constantFrom(97, 98, 99), { minLength: 0, maxLength: 4 });
type Op =
  | { op: "write"; path: string; bytes: number[] }
  | { op: "sameSize"; path: string; keepTimes: boolean }
  | { op: "delete"; path: string }
  | { op: "chmod"; path: string; mode: number }
  | { op: "rename"; from: string; to: string }
  | { op: "hardlink"; from: string; to: string }
  | { op: "symlink"; path: string; target: string }
  | { op: "mkdir"; path: string };
const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ op: fc.constant("write" as const), path: rel, bytes: content }),
  fc.record({ op: fc.constant("sameSize" as const), path: rel, keepTimes: fc.boolean() }),
  fc.record({ op: fc.constant("delete" as const), path: rel }),
  fc.record({ op: fc.constant("chmod" as const), path: rel, mode: fc.constantFrom(0o600, 0o644, 0o755) }),
  fc.record({ op: fc.constant("rename" as const), from: rel, to: rel }),
  fc.record({ op: fc.constant("hardlink" as const), from: rel, to: rel }),
  fc.record({ op: fc.constant("symlink" as const), path: rel, target: fc.constantFrom("a", "b", "x") }),
  fc.record({ op: fc.constant("mkdir" as const), path: rel }),
);

function apply(root: string, o: Op): void {
  const at = (p: string): string => join(root, p);
  try {
    switch (o.op) {
      case "write": mkdirSync(dirname(at(o.path)), { recursive: true }); writeFileSync(at(o.path), Buffer.from(o.bytes)); break;
      case "sameSize": {
        const s = statSync(at(o.path));
        if (!s.isFile()) break;
        const old = readFileSync(at(o.path));
        writeFileSync(at(o.path), Buffer.from(old.map((b) => (b === 97 ? 98 : 97))));
        if (o.keepTimes) utimesSync(at(o.path), s.atime, s.mtime);
        break;
      }
      case "delete": rmSync(at(o.path), { recursive: true }); break;
      case "chmod": if (lstatSync(at(o.path)).isFile()) chmodSync(at(o.path), o.mode); break;
      case "rename": mkdirSync(dirname(at(o.to)), { recursive: true }); renameSync(at(o.from), at(o.to)); break;
      case "hardlink": mkdirSync(dirname(at(o.to)), { recursive: true }); linkSync(at(o.from), at(o.to)); break;
      case "symlink": mkdirSync(dirname(at(o.path)), { recursive: true }); symlinkSync(o.target, at(o.path)); break;
      case "mkdir": mkdirSync(at(o.path), { recursive: true }); break;
    }
  } catch {}
}

function leaves(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (r: string): void => {
    for (const n of readdirSync(join(root, r))) {
      const p = r === "" ? n : `${r}/${n}`;
      const s = lstatSync(join(root, p));
      if (s.isDirectory()) { out.set(p, "dir"); walk(p); }
      else if (s.isSymbolicLink()) out.set(p, `link ${readlinkSync(join(root, p))}`);
      else out.set(p, `file ${s.mode & 0o777} ${readFileSync(join(root, p)).toString("hex")}`);
    }
  };
  walk("");
  return out;
}

test("candidates never misses a path whose type, content, mode or link target changed", { skip: process.platform === "win32" }, () => {
  fc.assert(fc.property(fc.array(op, { maxLength: 6 }), fc.array(op, { minLength: 1, maxLength: 6 }), (setup, edits) => {
    const tmp = mkdtempSync(join(tmpdir(), "ds-cand-"));
    try {
      const src = join(tmp, "src"), base = join(tmp, "base"), work = join(tmp, "work");
      mkdirSync(src);
      for (const o of setup) apply(src, o);
      copyTree(src, base, []);
      copyTree(base, work, []);
      const before = scanTree(work, []).scan;
      for (const o of edits) apply(work, o);
      const after = scanTree(work, []).scan;
      const found = new Set(candidates(before, after));
      const was = leaves(base), now = leaves(work);
      for (const path of new Set([...was.keys(), ...now.keys()])) {
        const a = was.get(path), b = now.get(path);
        if (a === b || (a === "dir" && b === "dir")) continue;
        assert.ok(found.has(path), `missed ${path}: ${a} -> ${b}; candidates ${[...found].join(",")}`);
      }
    } finally {
      spawnChmod(tmp);
      rmSync(tmp, { recursive: true, force: true });
    }
  }), { numRuns: Number(process.env.DS_PROPERTY_RUNS ?? 25) * 60 });
});

function spawnChmod(root: string): void {
  const walk = (p: string): void => {
    try { chmodSync(p, 0o700); } catch {}
    try { for (const n of readdirSync(p)) { const c = join(p, n); if (lstatSync(c).isDirectory()) walk(c); } } catch {}
  };
  walk(root);
}
