import "../isolated-env.mts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../../../../", import.meta.url));
const CLI = join(ROOT, "skills/worker/bin/ds-worker");
let ignoredSeen = 0;
const RUNS = Number(process.env.DS_PROPERTY_RUNS ?? 25);
const REPORT = "### STATUS\nDONE\n### CHANGES\n### VERIFICATION\n### NOT DONE\n### RISKS";

type Node = { path: string; kind: "file"; bytes: number[]; mode: number } | { path: string; kind: "link"; target: string };
type Op =
  | { op: "write"; path: string; bytes: number[] }
  | { op: "delete"; path: string }
  | { op: "chmod"; path: string; mode: number }
  | { op: "link"; path: string; target: string }
  | { op: "rename"; from: string; to: string };

const NAMES = ["a", "b", "A", "K", "k", "é", "é", "ß", "ss", "ẞ", "sp ace", "nl\nx", "x.txt", "package.json", "café.md", "*", ":(top)x", "[ab]", "?q", "x.log", "build"];
const name = fc.constantFrom(...NAMES);
const relPath = fc.array(name, { minLength: 1, maxLength: 2 }).map((parts) => parts.join("/"));
const bytes = fc.oneof(
  fc.array(fc.constantFrom(97, 98, 10, 13, 32), { maxLength: 24 }),
  fc.array(fc.integer({ min: 0, max: 255 }), { maxLength: 24 }),
);
const node: fc.Arbitrary<Node> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ path: relPath, kind: fc.constant("file" as const), bytes, mode: fc.constantFrom(0o644, 0o755, 0o4755, 0o2755, 0o600) }) },
  { weight: 1, arbitrary: fc.record({ path: relPath, kind: fc.constant("link" as const), target: fc.constantFrom("a", "b/x", "missing", "sp ace") }) },
);
const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ op: fc.constant("write" as const), path: relPath, bytes }),
  fc.record({ op: fc.constant("delete" as const), path: relPath }),
  fc.record({ op: fc.constant("chmod" as const), path: relPath, mode: fc.constantFrom(0o644, 0o755, 0o4755, 0o2755, 0o1755, 0o700) }),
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
        chmodSync(join(root, n.path), n.mode);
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
    if (o.op === "chmod" && fs.lstatSync(o.path).isFile()) fs.chmodSync(o.path, o.mode);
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

function full(root: string): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    for (const entry of readdirSync(join(root, rel)).sort()) {
      const r = rel === "" ? entry : `${rel}/${entry}`;
      if (r === ".git") continue;
      const s = lstatSync(join(root, r));
      const mode = (s.mode & 0o7777).toString(8);
      if (s.isDirectory()) { out.push(`${JSON.stringify(r)} dir ${mode}`); walk(r); }
      else if (s.isSymbolicLink()) out.push(`${JSON.stringify(r)} link ${JSON.stringify(readlinkSync(join(root, r)))}`);
      else out.push(`${JSON.stringify(r)} file ${mode} ${createHash("sha256").update(readFileSync(join(root, r))).digest("hex")}`);
    }
  };
  walk("");
  return out;
}

function specialBits(root: string, only: Set<string>): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    for (const entry of readdirSync(join(root, rel))) {
      const r = rel === "" ? entry : `${rel}/${entry}`;
      if (r === ".git") continue;
      const s = lstatSync(join(root, r));
      if (s.isDirectory()) walk(r);
      else if (s.isFile() && (s.mode & 0o7000) !== 0 && only.has(r)) out.push(r);
    }
  };
  walk("");
  return out;
}

const tally = { applied: 0, refused: 0, changed: 0 };

type Check = (user: string, result: { ignored?: string[] }) => void;

function startMockServer(tmp: string, runCmd: string, text: string): { url: string; stop: () => void } {
  const urlFile = join(tmp, "mock-url");
  const ctrlFile = join(tmp, "mock-control.json");
  writeFileSync(ctrlFile, JSON.stringify({ run: runCmd, text }));
  const child = spawn(process.execPath, [join(ROOT, "tests/stub/mock-v3-server.mjs"), urlFile, ctrlFile], {
    stdio: "ignore",
  });
  const deadline = Date.now() + 5000;
  const buf = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(urlFile) || readFileSync(urlFile, "utf8").trim() === "") {
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error("mock-v3-server did not start in time");
    }
    Atomics.wait(buf, 0, 0, 20);
  }
  const url = readFileSync(urlFile, "utf8").trim();
  return {
    url,
    stop: () => {
      try { child.kill("SIGTERM"); } catch {}
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
      }, 1500);
      timer.unref();
    },
  };
}

function caseRun(nodes: Node[], ops: Op[], useGit: boolean, ignoreRules: string, check?: Check): number {
  const tmp = mkdtempSync(join(tmpdir(), "ds-roundtrip-"));
  let stopMock: (() => void) | undefined;
  try {
    const user = join(tmp, "user");
    mkdirSync(user);
    mkdirSync(join(tmp, "home"));
    writeFileSync(join(tmp, "mutate.cjs"), MUTATOR);
    writeFileSync(join(tmp, "ops.json"), JSON.stringify(ops));
    const mock = startMockServer(
      tmp,
      `node ${JSON.stringify(join(tmp, "mutate.cjs"))} ${JSON.stringify(join(tmp, "ops.json"))}`,
      REPORT,
    );
    stopMock = mock.stop;
    build(user, nodes);
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_") && !k.startsWith("DS_")));
    const env: NodeJS.ProcessEnv = {
      ...inherited, TMP: tmp, HOME: join(tmp, "home"), TEST_REAL_HOME: join(tmp, "home"), DS_CONFIG: join(tmp, "config"),
      DS_STATE_DIR: join(tmp, "state"), XDG_CONFIG_HOME: join(tmp, "xdg"),
      DS_MODEL: "mock-worker", DS_ENDPOINT: mock.url, DS_CONTEXT_WINDOW: "32768", DS_MAX_OUTPUT_TOKENS: "4096",
      GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
    };
    const hook = join(tmp, "launcher.cjs");
    const userInfoPatch = `const os = require("os");
const origUserInfo = os.userInfo;
os.userInfo = function (...args) {
  const info = origUserInfo.apply(this, args);
  return process.env.TEST_REAL_HOME ? { ...info, homedir: process.env.TEST_REAL_HOME } : info;
};
`;
    if (process.platform === "darwin") {
      const passLauncher = join(tmp, "pass-launcher");
      writeFileSync(passLauncher, '#!/bin/bash\nwhile [ "$1" = -D ] || [ "$1" = -p ]; do shift 2; done\nunset NODE_OPTIONS\nexec "$@"\n', { mode: 0o755 });
      writeFileSync(hook, `${userInfoPatch}const cp = require("child_process");
const watch = (orig) => function (file, args, ...rest) {
  if (file === "/usr/bin/sandbox-exec" && process.env.FAKE_LAUNCHER) file = process.env.FAKE_LAUNCHER;
  return orig.call(this, file, args, ...rest);
};
cp.spawn = watch(cp.spawn);
cp.spawnSync = watch(cp.spawnSync);
require("module").syncBuiltinESMExports();
`);
      env.FAKE_LAUNCHER = passLauncher;
      env.NODE_OPTIONS = `--require=${hook}`;
    } else {
      writeFileSync(hook, `${userInfoPatch}require("module").syncBuiltinESMExports();\n`);
      env.NODE_OPTIONS = `--require=${hook}`;
    }
    if (useGit) {
      if (ignoreRules !== "") writeFileSync(join(user, ".gitignore"), ignoreRules);
      for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base", "--allow-empty"]]) {
        assert.equal(spawnSync("git", args, { cwd: user, env }).status, 0, `git ${args.join(" ")}`);
      }
      const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: user, env, encoding: "utf8" }).stdout.trim();
      assert.equal(realpathSync(top), realpathSync(user), "the fixture's git is not the fixture's own repository");
    }
    const before = state(user);
    const strictBefore = full(user);
    const run = spawnSync(CLI, ["worker", "--dir", user, "--json", "--quiet", "x"], { env, encoding: "utf8" });
    const result = JSON.parse(run.stdout || "{}");
    assert.equal(result.outcome, "CLEAN_RESULT", `worker: ${run.stdout}${run.stderr}`);
    assert.deepEqual(full(user), strictBefore, "the worker run changed the user's folder");
    if ((result.changed_files ?? []).length > 0) tally.changed += 1;
    const pathOf = (line: string): string => JSON.parse(line.slice(0, line.lastIndexOf('" ') + 1));
    const workState = state(result.work_dir);
    const changedPaths = [...new Set([...before, ...workState].map(pathOf))].filter((path) =>
      before.find((l) => pathOf(l) === path) !== workState.find((l) => pathOf(l) === path)).sort();
    let oracle: string[] = [];
    const pastLeaf = (path: string): boolean => path.split("/").slice(0, -1).some((_, i, parts) => {
      try { return !lstatSync(join(user, parts.slice(0, i + 1).join("/"))).isDirectory(); } catch { return false; }
    });
    const asked = changedPaths.filter((path) => !pastLeaf(path));
    if (useGit && ignoreRules !== "" && asked.length > 0) {
      const r = spawnSync("git", ["check-ignore", "--no-index", "-z", "--stdin"], { cwd: user, env, input: asked.map((p) => `./${p}`).join("\0") + "\0" });
      assert.ok(r.status === 0 || r.status === 1, `git check-ignore failed: ${r.stderr}`);
      oracle = r.stdout.toString("utf8").split("\0").filter(Boolean).map((p) => p.replace(/^\.\//, "")).sort();
      if (oracle.length > 0) ignoredSeen += 1;
    }
    assert.deepEqual([...(result.ignored ?? [])].sort(), oracle, "ignored differs from git check-ignore on the base rules");
    const ignored = new Set<string>(oracle.map((p: string) => JSON.stringify(p)));
    const keyOf = (line: string): string => line.slice(0, line.lastIndexOf('" ') + 1);
    const fromBase = before.filter((line) => ignored.has(keyOf(line)));
    const expected = [...workState.filter((line) => !ignored.has(keyOf(line))), ...fromBase].sort();
    const applied = spawnSync(CLI, ["apply", result.run, "--allow-flagged"], { env, encoding: "utf8" });
    const after = state(user);
    if (applied.status === 0) {
      tally.applied += 1;
      assert.deepEqual([...after].sort(), expected, `apply exit 0, but the folder differs from the worker's copy\n${applied.stdout}${applied.stderr}`);
      assert.deepEqual(specialBits(user, new Set(changedPaths.filter((p) => !oracle.includes(p)))), [], "apply wrote a setuid, setgid or sticky bit");
      check?.(user, result);
    } else {
      tally.refused += 1;
      assert.equal(applied.status, 2, `apply exit ${applied.status}: ${applied.stdout}${applied.stderr}`);
      assert.deepEqual(full(user), strictBefore, `apply exit 2, but the folder changed\n${applied.stderr}`);
    }
    return applied.status ?? -1;
  } finally {
    stopMock?.();
    spawnSync("chmod", ["-R", "u+rwx", tmp]);
    rmSync(tmp, { recursive: true, force: true });
  }
}

test("worker, capture and apply: exit 0 makes the folder equal the worker's copy; exit 2 leaves it untouched", { timeout: 600000, skip: process.platform === "win32" }, () => {
  fc.assert(
    fc.property(fc.array(node, { maxLength: 6 }), fc.array(op, { minLength: 1, maxLength: 6 }), fc.boolean(), fc.constantFrom("", "*.log\n", "build/\n*.log\n", "[ab]\n"), (nodes, ops, useGit, ignoreRules) => {
      caseRun(nodes, ops, useGit, ignoreRules);
    }),
    { numRuns: RUNS, verbose: true, ...(process.env.DS_PROPERTY_SEED ? { seed: Number(process.env.DS_PROPERTY_SEED), path: process.env.DS_PROPERTY_PATH } : {}) },
  );
  console.log(`# cases with ignored changes: ${ignoredSeen} of ${RUNS}; applied ${tally.applied}, refused ${tally.refused}, with changes ${tally.changed}`);
  if (RUNS >= 20) {
    assert.ok(tally.applied >= Math.ceil(RUNS / 4), `too few cases were applied (${tally.applied} of ${RUNS}): an apply that always refuses would pass`);
    assert.ok(tally.changed >= Math.ceil(RUNS / 4), `too few cases changed anything (${tally.changed} of ${RUNS})`);
  }
});

test("plain edits always apply: a changed file, a new executable, a deletion, a new link, with and without git", { timeout: 120000, skip: process.platform === "win32" }, () => {
  const nodes: Node[] = [{ path: "a", kind: "file", bytes: [97], mode: 0o644 }, { path: "d/gone", kind: "file", bytes: [98], mode: 0o644 }];
  const ops: Op[] = [{ op: "write", path: "a", bytes: [120, 10] }, { op: "write", path: "new/tool", bytes: [35, 33] }, { op: "chmod", path: "new/tool", mode: 0o755 },
    { op: "delete", path: "d/gone" }, { op: "link", path: "l", target: "a" }];
  const expect: Check = (user) => {
    assert.equal(readFileSync(join(user, "a"), "utf8"), "x\n");
    assert.equal(readFileSync(join(user, "new/tool"), "utf8"), "#!");
    assert.equal(lstatSync(join(user, "new/tool")).mode & 0o111, 0o111 & ~(process.umask() & 0o111));
    assert.equal(lstatSync(join(user, "d/gone"), { throwIfNoEntry: false }), undefined);
    assert.equal(readlinkSync(join(user, "l")), "a");
  };
  for (const useGit of [false, true]) assert.equal(caseRun(nodes, ops, useGit, useGit ? "*.log\n" : "", expect), 0, `useGit=${useGit}`);
});

test("an ignored file the worker wrote is listed in ignored and never applied; the rest is", { timeout: 120000, skip: process.platform === "win32" }, () => {
  const nodes: Node[] = [{ path: "a", kind: "file", bytes: [97], mode: 0o644 }];
  const ops: Op[] = [{ op: "write", path: "x.log", bytes: [108] }, { op: "write", path: "a", bytes: [98] }];
  const expect: Check = (user, result) => {
    assert.deepEqual(result.ignored, ["x.log"]);
    assert.equal(lstatSync(join(user, "x.log"), { throwIfNoEntry: false }), undefined);
    assert.equal(readFileSync(join(user, "a"), "utf8"), "b");
  };
  assert.equal(caseRun(nodes, ops, true, "*.log\n", expect), 0);
});

test("a case-only rename and a sharp-s rename are always refused, and leave the folder untouched", { timeout: 120000, skip: process.platform === "win32" }, () => {
  const nodes: Node[] = [{ path: "Readme.md", kind: "file", bytes: [114], mode: 0o644 }, { path: "ss.txt", kind: "file", bytes: [115], mode: 0o644 }];
  for (const op of [{ op: "rename", from: "Readme.md", to: "README.md" }, { op: "rename", from: "ss.txt", to: "\u1e9e.txt" }] as Op[]) {
    for (const useGit of [false, true]) assert.equal(caseRun(nodes, [op], useGit, ""), 2, `${JSON.stringify(op)} useGit=${useGit}`);
  }
});
