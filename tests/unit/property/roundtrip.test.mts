import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../../../../", import.meta.url));
const CLI = join(ROOT, "skills/worker/bin/ds-worker");
const RUNS = Number(process.env.DS_PROPERTY_RUNS ?? 25);
const REPORT = "### STATUS\nDONE\n### CHANGES\n### VERIFICATION\n### NOT DONE\n### RISKS";

type Node = { path: string; kind: "file"; bytes: number[]; exec: boolean } | { path: string; kind: "link"; target: string };
type Op =
  | { op: "write"; path: string; bytes: number[] }
  | { op: "delete"; path: string }
  | { op: "chmod"; path: string; exec: boolean }
  | { op: "link"; path: string; target: string }
  | { op: "rename"; from: string; to: string };

const NAMES = ["a", "b", "A", "K", "k", "é", "é", "ß", "ss", "ẞ", "sp ace", "nl\nx", "x.txt", "package.json", "café.md"];
const name = fc.constantFrom(...NAMES);
const relPath = fc.array(name, { minLength: 1, maxLength: 2 }).map((parts) => parts.join("/"));
const bytes = fc.oneof(
  fc.array(fc.constantFrom(97, 98, 10, 13, 32), { maxLength: 24 }),
  fc.array(fc.integer({ min: 0, max: 255 }), { maxLength: 24 }),
);
const node: fc.Arbitrary<Node> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ path: relPath, kind: fc.constant("file" as const), bytes, exec: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ path: relPath, kind: fc.constant("link" as const), target: fc.constantFrom("a", "b/x", "missing", "sp ace") }) },
);
const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ op: fc.constant("write" as const), path: relPath, bytes }),
  fc.record({ op: fc.constant("delete" as const), path: relPath }),
  fc.record({ op: fc.constant("chmod" as const), path: relPath, exec: fc.boolean() }),
  fc.record({ op: fc.constant("link" as const), path: relPath, target: fc.constantFrom("a", "b", "missing", "x.txt") }),
  fc.record({ op: fc.constant("rename" as const), from: relPath, to: relPath }),
);

function tryDo(action: () => void): void {
  try { action(); } catch {}
}

function build(root: string, nodes: Node[]): void {
  for (const n of nodes) {
    tryDo(() => {
      mkdirSync(dirname(join(root, n.path)), { recursive: true });
      if (n.kind === "file") {
        writeFileSync(join(root, n.path), Buffer.from(n.bytes));
        chmodSync(join(root, n.path), n.exec ? 0o755 : 0o644);
      } else symlinkSync(n.target, join(root, n.path));
    });
  }
}

const MUTATOR = `
const fs = require("fs"), path = require("path");
for (const o of JSON.parse(fs.readFileSync(process.argv[2], "utf8"))) {
  try {
    if (o.op === "write") { fs.mkdirSync(path.dirname(o.path), { recursive: true }); fs.writeFileSync(o.path, Buffer.from(o.bytes)); }
    if (o.op === "delete") fs.rmSync(o.path, { recursive: true });
    if (o.op === "chmod" && fs.lstatSync(o.path).isFile()) fs.chmodSync(o.path, o.exec ? 0o755 : 0o644);
    if (o.op === "link") { fs.mkdirSync(path.dirname(o.path), { recursive: true }); fs.symlinkSync(o.target, o.path); }
    if (o.op === "rename") { fs.mkdirSync(path.dirname(o.to), { recursive: true }); fs.renameSync(o.from, o.to); }
  } catch {}
}
`;

function state(root: string): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    for (const entry of readdirSync(join(root, rel)).sort()) {
      const r = rel === "" ? entry : `${rel}/${entry}`;
      if (r === ".git") continue;
      const s = lstatSync(join(root, r));
      if (s.isDirectory()) walk(r);
      else if (s.isSymbolicLink()) out.push(`${JSON.stringify(r)} link ${JSON.stringify(readlinkSync(join(root, r)))}`);
      else out.push(`${JSON.stringify(r)} file ${s.mode & 0o100 ? "x" : "-"} ${createHash("sha256").update(readFileSync(join(root, r))).digest("hex")}`);
    }
  };
  walk("");
  return out;
}

function caseRun(nodes: Node[], ops: Op[], useGit: boolean): void {
  const tmp = mkdtempSync(join(tmpdir(), "ds-roundtrip-"));
  try {
    const bin = join(tmp, "bin"), user = join(tmp, "user");
    mkdirSync(bin);
    mkdirSync(user);
    mkdirSync(join(tmp, "home"));
    copyFileSync(join(ROOT, "tests/stub/opencode"), join(bin, "opencode"));
    chmodSync(join(bin, "opencode"), 0o755);
    copyFileSync(join(ROOT, "tests/stub/agents.json"), join(tmp, "agents.json"));
    writeFileSync(join(tmp, "mutate.cjs"), MUTATOR);
    writeFileSync(join(tmp, "ops.json"), JSON.stringify(ops));
    build(user, nodes);
    const env = {
      ...process.env, TMP: tmp, HOME: join(tmp, "home"), PATH: `${bin}:${process.env.PATH}`, DS_CONFIG: join(tmp, "config"),
      DS_STATE_DIR: join(tmp, "state"), XDG_CONFIG_HOME: join(tmp, "xdg"), DS_MODEL: "local/model", DS_WORKER_SANDBOX: "off",
      GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", STUB_TEXT: REPORT,
      STUB_RUN: `node ${JSON.stringify(join(tmp, "mutate.cjs"))} ${JSON.stringify(join(tmp, "ops.json"))}`,
    };
    if (useGit) {
      for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base", "--allow-empty"]]) {
        assert.equal(spawnSync("git", args, { cwd: user, env }).status, 0, `git ${args.join(" ")}`);
      }
    }
    const before = state(user);
    const run = spawnSync(CLI, ["worker", "--dir", user, "--json", "--quiet", "x"], { env, encoding: "utf8" });
    const result = JSON.parse(run.stdout || "{}");
    assert.equal(result.outcome, "CLEAN_RESULT", `worker: ${run.stdout}${run.stderr}`);
    const expected = state(result.work_dir);
    const applied = spawnSync(CLI, ["apply", result.run, "--allow-flagged"], { env, encoding: "utf8" });
    const after = state(user);
    if (applied.status === 0) {
      assert.deepEqual(after, expected, `apply exit 0, but the folder differs from the worker's copy\n${applied.stdout}${applied.stderr}`);
    } else {
      assert.equal(applied.status, 2, `apply exit ${applied.status}: ${applied.stdout}${applied.stderr}`);
      assert.deepEqual(after, before, `apply exit 2, but the folder changed\n${applied.stderr}`);
    }
  } finally {
    spawnSync("chmod", ["-R", "u+rwx", tmp]);
    rmSync(tmp, { recursive: true, force: true });
  }
}

test("worker, capture and apply: exit 0 makes the folder equal the worker's copy; exit 2 leaves it untouched", { timeout: 600000 }, () => {
  fc.assert(
    fc.property(fc.array(node, { maxLength: 6 }), fc.array(op, { minLength: 1, maxLength: 6 }), fc.boolean(), (nodes, ops, useGit) => {
      caseRun(nodes, ops, useGit);
    }),
    { numRuns: RUNS, verbose: true, ...(process.env.DS_PROPERTY_SEED ? { seed: Number(process.env.DS_PROPERTY_SEED), path: process.env.DS_PROPERTY_PATH } : {}) },
  );
});
