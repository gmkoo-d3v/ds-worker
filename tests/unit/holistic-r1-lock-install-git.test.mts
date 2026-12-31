import "./isolated-env.mts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { lock } from "../../src/apply/apply-lock.mts";
import { acquireRunLock } from "../../src/cli/ds-worker-result.mts";
import { runGc, type GcResult } from "../../src/gc/gc.mts";
import { collectLocks } from "../../src/gc/gc-locks.mts";
import { writeLockMeta } from "../../src/setup/setup-storage-lock.mts";
import { parseLockMeta, StaleLockRecovery } from "../../src/platform/lock-file.mts";
import { prepareRun } from "../../src/workspace/isolated-copy.mts";

const windows = { skip: process.platform !== "win32" };
const opts = { olderThanMs: 1000, dryRun: false, includeUnapplied: true, sandbox: "off" } as const;
const win = StaleLockRecovery.windows;

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), "ds-hr1-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  const key = join(root, "run");
  const locks = join(state, "locks");
  fs.mkdirSync(locks, { recursive: true });
  const gate = win.winGatePath(join(locks, createHash("sha256").update(key).digest("hex")));
  return { root, state, key, locks, gate };
}

test("lock metadata preserves adjacent identities beyond safe integer precision", t => {
  const { root } = fixture(t);
  const path = join(root, "meta");
  const stat = fs.lstatSync(root, { bigint: true });
  for (const ino of [2n ** 53n, 2n ** 53n + 1n]) {
    stat.ino = ino;
    assert.equal(writeLockMeta(path, stat), fs.lstatSync(path, { bigint: true }).ino);
    assert.equal(parseLockMeta(fs.readFileSync(path, "utf8"))?.ino, ino);
  }
});

test("worker waits across an unpublished Windows gate", windows, async t => {
  const { state, key, gate, locks } = fixture(t);
  const held = win.tryWinGate(gate);
  assert.ok(held.acquired);
  const closed = new Promise<void>(done => setTimeout(() => { held.close(); done(); }, 40));
  try {
    const release = await acquireRunLock(state, key, "worker", Infinity, new AbortController().signal);
    release();
  } finally {
    await closed;
  }
  assert.deepEqual(fs.readdirSync(locks), []);
});

test("GC reaps abandoned gates while preserving held gates and dry runs", windows, t => {
  const { state, key, gate, locks } = fixture(t);
  const live = win.winGatePath(join(locks, ".new-123-a"));
  const held = win.tryWinGate(live);
  assert.ok(held.acquired);
  try {
    fs.writeFileSync(gate, "");
    for (const dryRun of [true, false]) {
      const result: GcResult = { dry_run: dryRun, kept: [], deleted: [], errors: [] };
      collectLocks(state, { ...opts, dryRun }, Date.now() + 120000, result);
      assert.deepEqual(result.errors, []);
      assert.equal(fs.existsSync(gate), dryRun);
      assert.equal(fs.existsSync(live), true);
    }
    lock(state, key, key, [], "worker")();
  } finally {
    held.close();
  }
});

for (const persistent of [false, true]) {
  test(persistent ? "GC reports failed release" : "GC retries release before collecting sibling logs", windows, t => {
    const { state, locks } = fixture(t);
    const runs = join(state, "runs");
    fs.mkdirSync(runs);
    for (const ext of ["json", "stderr"]) {
      const file = join(runs, "20261231-120000-1234-direct." + ext);
      fs.writeFileSync(file, "x");
      fs.utimesSync(file, 1, 1);
    }
    const mkdir = fs.mkdirSync;
    let hits = 0;
    const hook = t.mock.method(fs, "mkdirSync", (path: fs.PathLike, options: fs.MakeDirectoryOptions) => {
      if (String(path).includes(".release-v2-") && (persistent || hits === 0)) {
        hits++;
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
      return mkdir(path, options);
    });
    syncBuiltinESMExports();
    try {
      const result = runGc(state, opts);
      assert.ok(hits > 0);
      if (persistent) {
        assert.match(result.errors[0]?.reason ?? "", /busy/);
      } else {
        assert.deepEqual(result.errors, []);
        assert.equal(result.deleted.length, 2);
        assert.deepEqual(fs.readdirSync(locks), []);
      }
    } finally {
      hook.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

test("failed Windows shim staging and publication preserve connect --help", windows, t => {
  const { root } = fixture(t);
  const env = { ...process.env, HOME: root, USERPROFILE: root, DS_CONFIG: join(root, "config"), DS_INSTALL_ROOT: process.cwd() };
  const install = (...args: string[]) => spawnSync(process.execPath, [...args, resolve("skills/worker/lib/install.mjs")], { env, encoding: "utf8" });
  const first = install();
  assert.equal(first.status, 0, first.stderr);
  const bin = join(root, ".local", "bin");
  const shim = join(bin, "ds-worker.shim.mjs");
  fs.appendFileSync(shim, "\n");
  const previous = fs.readFileSync(shim, "utf8");
  const hook = join(root, "full.cjs");
  for (const op of ["writeFileSync", "renameSync"]) {
    fs.writeFileSync(hook, "const fs=require('node:fs'),original=fs." + op + ";" +
      "fs." + op + "=(p,...args)=>{if(String(p).includes('ds-worker.shim.mjs.tmp.'))" +
      "throw Object.assign(Error('ENOSPC'),{code:'ENOSPC'});return original(p,...args)};" +
      "require('node:module').syncBuiltinESMExports()");
    const retry = install("--require", hook);
    assert.notEqual(retry.status, 0);
    assert.match(retry.stderr, /ENOSPC/);
    assert.equal(spawnSync(process.execPath, [shim, "connect", "--help"], { env }).status, 0);
    assert.equal(fs.readFileSync(shim, "utf8"), previous);
    assert.deepEqual(fs.readdirSync(bin).filter(name => name.startsWith("ds-worker.shim.mjs.")), []);
  }
});

test("isolated copy tracks the source branch and origin HEAD", t => {
  const { root, state } = fixture(t);
  const src = join(root, "src");
  fs.mkdirSync(src);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git(src, "init", "-q", "-b", "main");
  git(src, "-c", "user.email=test@example.invalid", "-c", "user.name=test", "commit", "-qm", "empty", "--allow-empty");
  const { work } = prepareRun(state, src);
  assert.equal(git(work, "symbolic-ref", "refs/remotes/origin/HEAD"), "refs/remotes/origin/main");
  for (const ref of ["origin/main", "origin/HEAD", "@{upstream}"]) {
    assert.equal(git(work, "rev-parse", "--verify", ref), git(src, "rev-parse", "HEAD"));
  }
});
