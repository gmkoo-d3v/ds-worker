import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capture, captureVerifyChanges, cleanGitEnv, isFlagged } from "../../src/workspace/capture.mts";
import { scanTree } from "../../src/workspace/isolated-copy.mts";
import { DeadlineExceeded } from "../../src/platform/process-watchdog.mts";

const FLAGGED = ['.gitattributes', 'sub/.gitmodules', 'a/b/.gitignore', '.GitAttributes', '.git‌attributes',
  '.github/workflows/ci.yml', '.github/actions/x/action.yml', '.opencode/agent/a.md', 'x/.opencode/y', 'opencode.json', 'sub/opencode.jsonc',
  '.pi', 'sub/.pi', 'a/.pi/x', '.PI/settings.json', '.\u200bpi/x',
  '.envrc', 'sub/.envrc', '.vscode/settings.json', '.idea/workspace.xml', 'package.json', 'pkg/package.json', 'Package.JSON',
  'package.j\u017fon', '.v\u017fcode/tasks.json', 'opencode.j\u017fon', 'opencode.j\u017fonc', '.hu\u017f\u212ay/pre-commit',
  '.claude/settings.json', 'sub/.claude/settings.local.json', '.CLAUDE/hooks/x.sh', '.mcp.json', 'sub/.mcp.json', '.husky/pre-commit', '.hus\u212ay/pre-push',
  '.pre-commit-config.yaml', 'sub/.Pre-Commit-Config.yaml', '.npmrc', 'pkg/.npmrc', '.NPMRC',
  'CLAUDE.md', 'sub/claude.md', 'CLAUDE.local.md', 'AGENTS.md', 'pkg/Agents.MD', '.cursor/rules/a.mdc', 'x/.Cursor/mcp.json',
  '.yarnrc.yml', 'pkg/.yarnrc.yml', '.pnpmfile.cjs', 'mise.toml', 'sub/.mise.toml', '.devcontainer/devcontainer.json', 'x/.devcontainer/Dockerfile'];

const ORDINARY = ['src/a.ts', 'README.md', 'docs/github.md', 'package-lock.json', 'opencode.md', 'gitx', 'a/.vscodex/b', 'x.envrc', 'my.git', 'claude/x', 'mcp.json', '.husky.md', 'npmrc', 'pre-commit-config.yaml', 'claude.mdx', 'agents/x.md', 'cursor/x', 'yarnrc.yml', 'mise.json', 'devcontainer/x', '.pip', 'a/.pip/x', 'pi/config'];

test("isFlagged: every D7 path, at any depth, in any case and Unicode form", () => {
  assert.deepEqual(FLAGGED.filter((p) => !isFlagged(p)), []);
});

test("isFlagged: ordinary paths are not flagged", () => {
  assert.deepEqual(ORDINARY.filter((p) => isFlagged(p)), []);
});

test("cleanGitEnv keeps only its own four GIT_ variables and the rest of the environment", () => {
  const saved = { ...process.env };
  Object.assign(process.env, { GIT_DIR: "/x", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "c",
    GIT_CONFIG_PARAMETERS: "'a.b'='c'", GIT_EXTERNAL_DIFF: "/x", DS_KEEP: "1" });
  try {
    const e = cleanGitEnv();
    const expected = process.platform === "win32"
      ? ["GIT_ATTR_NOSYSTEM=1", "GIT_CONFIG_COUNT=0", "GIT_CONFIG_GLOBAL=NUL", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_SYSTEM=NUL"]
      : ["GIT_ATTR_NOSYSTEM=1", "GIT_CONFIG_COUNT=0", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1"];
    assert.deepEqual(Object.keys(e).filter((k) => k.startsWith("GIT_")).sort().map((k) => `${k}=${e[k]}`), expected);
    assert.equal(e.DS_KEEP, "1");
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test("captureVerifyChanges captures text edit, delete, recreate A-deleted, binary, chmod +x, and symlink target without changing change.patch", { skip: process.platform === "win32" }, () => {
  const root = mkdtempSync(join(tmpdir(), "ds-verify-cap-"));
  try {
    const base = join(root, "base");
    const work = join(root, "work");
    mkdirSync(base, { recursive: true });
    mkdirSync(work, { recursive: true });
    writeFileSync(join(base, "edit.txt"), "base\n");
    writeFileSync(join(base, "del.txt"), "to-delete\n");
    writeFileSync(join(base, "a-del.txt"), "deleted-by-a\n");
    writeFileSync(join(base, "bin.dat"), Buffer.from([1, 2, 3]));
    writeFileSync(join(base, "run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o644 });
    symlinkSync("old-target", join(base, "sym"));

    // Mirror base -> work
    writeFileSync(join(work, "edit.txt"), "worker-a\n"); // changed by A
    writeFileSync(join(work, "del.txt"), "to-delete\n");
    // a-del.txt deleted by A
    writeFileSync(join(work, "bin.dat"), Buffer.from([1, 2, 3]));
    writeFileSync(join(work, "run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o644 });
    symlinkSync("old-target", join(work, "sym"));

    const before = scanTree(base, []).scan;
    const capA = capture(root, before, [], false);
    const patchASha = createHash("sha256").update(readFileSync(capA.patch)).digest("hex");
    assert.equal(patchASha, capA.sha256);

    // Clean B check
    const cleanB = captureVerifyChanges(root, capA.postScan, capA, false);
    assert.equal(cleanB.state, "ok");
    assert.equal(cleanB.dirty, false);

    // Mutate work during --verify (all 6 types)
    writeFileSync(join(work, "edit.txt"), "verify-b\n");
    unlinkSync(join(work, "del.txt"));
    writeFileSync(join(work, "a-del.txt"), "recreated-by-b\n");
    writeFileSync(join(work, "bin.dat"), Buffer.from([0, 255, 0, 1]));
    chmodSync(join(work, "run.sh"), 0o755);
    unlinkSync(join(work, "sym"));
    symlinkSync("new-target", join(work, "sym"));

    const dirtyB = captureVerifyChanges(root, capA.postScan, capA, false);
    assert.equal(dirtyB.state, "ok");
    assert.equal(dirtyB.dirty, true);
    if (dirtyB.state === "ok" && dirtyB.dirty) {
      assert.deepEqual([...dirtyB.paths].sort(), ["a-del.txt", "bin.dat", "del.txt", "edit.txt", "run.sh", "sym"]);
      assert.ok(dirtyB.diff_path !== undefined);
      const vpatch = readFileSync(dirtyB.diff_path, "utf8");
      assert.match(vpatch, /edit\.txt/);
      assert.match(vpatch, /del\.txt/);
      assert.match(vpatch, /a-del\.txt/);
      assert.match(vpatch, /GIT binary patch/);
      assert.match(vpatch, /new mode 100755/);
      assert.match(vpatch, /new-target/);
    }
    // change.patch must remain untouched
    assert.equal(createHash("sha256").update(readFileSync(capA.patch)).digest("hex"), patchASha);

    // Nested .git created during --verify must fail closed (state: "failed", never dirty: false)
    const cleanRoot = mkdtempSync(join(tmpdir(), "ds-verify-excl-"));
    try {
      const cBase = join(cleanRoot, "base");
      const cWork = join(cleanRoot, "work");
      mkdirSync(cBase, { recursive: true });
      mkdirSync(cWork, { recursive: true });
      writeFileSync(join(cBase, "ok.txt"), "1\n");
      writeFileSync(join(cWork, "ok.txt"), "1\n");
      const cCap = capture(cleanRoot, scanTree(cBase, []).scan, [], false);
      mkdirSync(join(cWork, "sub", ".git"), { recursive: true });
      writeFileSync(join(cWork, "sub", "hidden.txt"), "secret\n");
      const resExcl = captureVerifyChanges(cleanRoot, cCap.postScan, cCap, false);
      assert.equal(resExcl.state, "failed");
      assert.equal(resExcl.dirty, null);

      // Cancelled B scan must fail closed
      const ac = new AbortController();
      ac.abort();
      const resCancel = captureVerifyChanges(cleanRoot, cCap.postScan, cCap, false, undefined, ac.signal);
      assert.equal(resCancel.state, "failed");
      assert.equal(resCancel.dirty, null);

      // The caller must be able to distinguish max-runtime from a failed scan.
      assert.throws(() => captureVerifyChanges(cleanRoot, cCap.postScan, cCap, false, performance.now() - 1),
        DeadlineExceeded);
    } finally {
      rmSync(cleanRoot, { recursive: true, force: true });
    }

    // Post-A manifest must catch unchanged file mismatch vs base/ and base \ work
    const driftRoot = mkdtempSync(join(tmpdir(), "ds-verify-drift-"));
    try {
      const dBase = join(driftRoot, "base");
      const dWork = join(driftRoot, "work");
      mkdirSync(dBase, { recursive: true });
      mkdirSync(dWork, { recursive: true });
      writeFileSync(join(dBase, "same.txt"), "base-bytes\n");
      writeFileSync(join(dWork, "same.txt"), "base-bytes\n");
      const beforeDrift = scanTree(dWork, []).scan;
      writeFileSync(join(dBase, "same.txt"), "DIFF-bytes\n");
      assert.throws(() => capture(driftRoot, beforeDrift, [], false), /post-A manifest consistency check failed/);

      // base \ work: file only in base/, missing from work/ and before
      writeFileSync(join(dBase, "same.txt"), "base-bytes\n");
      writeFileSync(join(dBase, "extra.txt"), "base-only\n");
      assert.throws(() => capture(driftRoot, beforeDrift, [], false), /missing from work/);
    } finally {
      rmSync(driftRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("captureVerifyChanges fails closed when FIFO is replaced by Unix domain socket", { skip: process.platform === "win32" }, async () => {
  const shortRoot = mkdtempSync("/tmp/ds-sock-");
  try {
    const sBase = join(shortRoot, "base");
    const sWork = join(shortRoot, "work");
    mkdirSync(sBase, { recursive: true });
    mkdirSync(sWork, { recursive: true });
    writeFileSync(join(sBase, "ok.txt"), "1\n");
    writeFileSync(join(sWork, "ok.txt"), "1\n");
    const mk = spawnSync("mkfifo", [join(sWork, "special")]);
    assert.equal(mk.status, 0);
    const before = scanTree(sBase, []).scan;
    const cap = capture(shortRoot, before, [], false);
    unlinkSync(join(sWork, "special"));
    const sockPath = join(shortRoot, "work", "special");
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(sockPath, resolve);
    });
    try {
      const res = captureVerifyChanges(shortRoot, cap.postScan, cap, false);
      assert.equal(res.state, "failed");
      assert.equal(res.dirty, null);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    rmSync(shortRoot, { recursive: true, force: true });
  }
});

test("capture rejects copy-excluded path recreated as file during A, and B rejects top-level .git dir->file swap", () => {
  const root = mkdtempSync(join(tmpdir(), "ds-excl-recreate-"));
  try {
    const base = join(root, "base");
    const work = join(root, "work");
    mkdirSync(base, { recursive: true });
    mkdirSync(work, { recursive: true });
    writeFileSync(join(base, "a.txt"), "1\n");
    writeFileSync(join(work, "a.txt"), "1\n");
    const before = scanTree(work, []).scan;
    // Worker creates regular file at path excluded at copy time (e.g. FIFO in target)
    writeFileSync(join(work, "pipe"), "regular\n");
    assert.throws(() => capture(root, before, [{ path: "pipe", reason: "not a regular file" }], false), /unchanged path differs from base/);

    // Top-level .git dir -> regular file swap during --verify must fail closed
    rmSync(join(work, "pipe"));
    mkdirSync(join(work, ".git"));
    const cap = capture(root, before, [], false);
    rmSync(join(work, ".git"), { recursive: true, force: true });
    writeFileSync(join(work, ".git"), "now-a-file\n");
    const res = captureVerifyChanges(root, cap.postScan, cap, false);
    assert.equal(res.state, "failed");
    assert.equal(res.dirty, null);

    // Top-level .GIT file -> deleted/dir during --verify must fail closed
    rmSync(join(work, ".git"), { force: true });
    writeFileSync(join(work, ".GIT"), "fake-git\n");
    const capGit = capture(root, before, [], false);
    rmSync(join(work, ".GIT"), { force: true });
    const resGitDel = captureVerifyChanges(root, capGit.postScan, capGit, false);
    assert.equal(resGitDel.state, "failed");
    assert.equal(resGitDel.dirty, null);
    mkdirSync(join(work, ".GIT"));
    const resGitDir = captureVerifyChanges(root, capGit.postScan, capGit, false);
    assert.equal(resGitDir.state, "failed");
    assert.equal(resGitDir.dirty, null);
    rmSync(join(work, ".GIT"), { recursive: true, force: true });

    // nested/.git dir -> file during --verify must fail closed
    mkdirSync(join(work, "nested", ".git"), { recursive: true });
    const capNested = capture(root, before, [], false);
    rmSync(join(work, "nested", ".git"), { recursive: true, force: true });
    writeFileSync(join(work, "nested", ".git"), "now-file\n");
    const resNested = captureVerifyChanges(root, capNested.postScan, capNested, false);
    assert.equal(resNested.state, "failed");
    assert.equal(resNested.dirty, null);

    // nested/.git file in-place overwrite (preserving inode) during --verify must fail closed (B08)
    writeFileSync(join(work, "nested", ".git"), "gitdir: old\n");
    const capNestedFile = capture(root, before, [], false);
    writeFileSync(join(work, "nested", ".git"), "gitdir: new\n");
    const resNestedOverwrite = captureVerifyChanges(root, capNestedFile.postScan, capNestedFile, false);
    assert.equal(resNestedOverwrite.state, "failed");
    assert.equal(resNestedOverwrite.dirty, null);

    // Multiple fold-matching .git entries in the same nested dir must ALL be tracked (B08)
    writeFileSync(join(work, "nested", ".git"), "gitdir: a\n");
    writeFileSync(join(work, "nested", ".G\uff29T"), "gitdir: b\n");
    const capNestedMulti = capture(root, before, [], false);
    writeFileSync(join(work, "nested", ".git"), "gitdir: mutated\n");
    const resNestedMulti = captureVerifyChanges(root, capNestedMulti.postScan, capNestedMulti, false);
    assert.equal(resNestedMulti.state, "failed");
    assert.equal(resNestedMulti.dirty, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("capture fails closed on EIO from lstatSync instead of dropping edits", () => {
  const root = mkdtempSync(join(tmpdir(), "ds-cap-eio-"));
  try {
    const base = join(root, "base");
    const work = join(root, "work");
    mkdirSync(base, { recursive: true });
    mkdirSync(work, { recursive: true });
    writeFileSync(join(base, "tracked.txt"), "before\n");
    writeFileSync(join(work, "tracked.txt"), "before\n");
    const before = scanTree(work, []).scan;
    writeFileSync(join(work, "tracked.txt"), "after\n");

    const hook = join(root, "eio-hook.cjs");
    writeFileSync(hook, `const fs = require("node:fs");
const orig = fs.lstatSync;
fs.lstatSync = function (p, ...args) {
  if (typeof p === "string" && (p.endsWith("/work/tracked.txt") || p.endsWith("\\\\work\\\\tracked.txt"))) {
    throw Object.assign(new Error("fixture I/O error"), { code: "EIO" });
  }
  return orig.call(this, p, ...args);
};
require("node:module").syncBuiltinESMExports();
`);
    const captureExt = import.meta.url.endsWith(".mjs") ? "mjs" : "mts";
    const captureUrl = new URL(`../../src/workspace/capture.${captureExt}`, import.meta.url).href;
    const child = spawnSync(
      process.execPath,
      [
        "--require",
        hook,
        "--input-type=module",
        "-e",
        `import { capture } from ${JSON.stringify(captureUrl)}; capture(${JSON.stringify(root)}, new Map(${JSON.stringify([...before])}), [], false);`,
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(child.status, 0, "capture must throw on EIO");
    assert.match(child.stderr, /fixture I\/O error/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("capture in-process unchanged comparison catches exec-bit, multi-chunk (>64 KiB), and symlink target mismatches", { skip: process.platform === "win32" }, () => {
  const root = mkdtempSync(join(tmpdir(), "ds-cap-side-"));
  try {
    const base = join(root, "base");
    const work = join(root, "work");
    mkdirSync(base, { recursive: true });
    mkdirSync(work, { recursive: true });
    const bigA = Buffer.alloc(150 * 1024, 0x41);
    const bigB = Buffer.from(bigA);
    bigB[140 * 1024] = 0x42;

    writeFileSync(join(base, "script.sh"), "#!/bin/sh\necho ok\n", { mode: 0o644 });
    writeFileSync(join(work, "script.sh"), "#!/bin/sh\necho ok\n", { mode: 0o644 });
    writeFileSync(join(base, "big.bin"), bigA);
    writeFileSync(join(work, "big.bin"), bigA);
    symlinkSync("target-a", join(base, "link"));
    symlinkSync("target-a", join(work, "link"));
    const before = scanTree(work, []).scan;

    chmodSync(join(base, "script.sh"), 0o755);
    assert.throws(() => capture(root, before, [], false), /unchanged path differs from base: script\.sh/);
    chmodSync(join(base, "script.sh"), 0o644);

    writeFileSync(join(base, "big.bin"), bigB);
    assert.throws(() => capture(root, before, [], false), /unchanged path differs from base: big\.bin/);
    writeFileSync(join(base, "big.bin"), bigA);

    unlinkSync(join(base, "link"));
    symlinkSync("target-b", join(base, "link"));
    assert.throws(() => capture(root, before, [], false), /unchanged path differs from base: link/);
    unlinkSync(join(base, "link"));
    symlinkSync("target-a", join(base, "link"));

    const ok = capture(root, before, [], false);
    assert.deepEqual(ok.changed, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("capture fails immediately without hanging when unchanged path is swapped to a FIFO before openSync", () => {
  if (process.platform === "win32") return;
  const root = mkdtempSync(join(tmpdir(), "ds-cap-fifo-"));
  try {
    const base = join(root, "base");
    const work = join(root, "work");
    mkdirSync(base, { recursive: true });
    mkdirSync(work, { recursive: true });
    writeFileSync(join(base, "target.txt"), "same\n");
    writeFileSync(join(work, "target.txt"), "same\n");
    const before = scanTree(work, []).scan;

    const hook = join(root, "fifo-swap-hook.cjs");
    writeFileSync(hook, `const fs = require("node:fs");
const cp = require("node:child_process");
const orig = fs.lstatSync;
let seen = 0;
fs.lstatSync = function (p, ...args) {
  const st = orig.call(this, p, ...args);
  if (typeof p === "string" && p.endsWith("/work/target.txt")) {
    seen += 1;
    if (seen === 2) {
      fs.unlinkSync(p);
      const r = cp.spawnSync("mkfifo", [p]);
      if (r.status !== 0) throw new Error("mkfifo failed");
    }
  }
  return st;
};
require("node:module").syncBuiltinESMExports();
`);
    const captureExt = import.meta.url.endsWith(".mjs") ? "mjs" : "mts";
    const captureUrl = new URL(`../../src/workspace/capture.${captureExt}`, import.meta.url).href;
    const child = spawnSync(
      process.execPath,
      [
        "--require",
        hook,
        "--input-type=module",
        "-e",
        `import { capture } from ${JSON.stringify(captureUrl)}; capture(${JSON.stringify(root)}, new Map(${JSON.stringify([...before])}), [], false);`,
      ],
      { encoding: "utf8", timeout: 2500 },
    );
    assert.equal((child.error as NodeJS.ErrnoException | undefined)?.code, undefined, "must not time out on FIFO");
    assert.notEqual(child.status, 0);
    assert.match(child.stderr, /unchanged path differs from base: target\.txt/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
