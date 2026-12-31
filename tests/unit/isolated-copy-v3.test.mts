import "./isolated-env.mts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RepoRefusalError, copyTree, prepareRun, prepareRunInto, removeRun, runStamp, scanTree, writerRefusal } from "../../src/workspace/isolated-copy.mts";
import { buildV3SandboxCommand, ensureMktempShim } from "../../src/sandbox/sandbox.mts";

function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

test("copyTree excludes pre-existing hard-linked regular files (nlink > 1) while scanTree still tracks them", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-iso-hl-")));
  const src = join(root, "src");
  const dst = join(root, "dst");
  mkdirSync(src, { recursive: true });
  try {
    writeFileSync(join(src, "plain.txt"), "plain\n");
    writeFileSync(join(src, "hl1.txt"), "shared\n");
    linkSync(join(src, "hl1.txt"), join(src, "hl2.txt"));
    const excluded = copyTree(src, dst, []);
    const hlExcluded = excluded.filter((e) => e.reason === "hard-linked file (nlink > 1)").map((e) => e.path).sort();
    assert.deepEqual(hlExcluded, ["hl1.txt", "hl2.txt"]);
    assert.equal(existsSync(join(dst, "plain.txt")), true);
    assert.equal(existsSync(join(dst, "hl1.txt")), false);
    assert.equal(existsSync(join(dst, "hl2.txt")), false);

    // scanTree still includes hardlinks created in work/
    const scanned = scanTree(src, []);
    assert.equal(scanned.scan.has("hl1.txt"), true);
    assert.equal(scanned.scan.has("hl2.txt"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prepareRun --no-local produces self-contained work/.git across normal, shallow, detached, dirty, and linked worktree", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-iso-nl-")));
  const stateDir = join(root, "state");
  const origin = join(root, "origin");
  const shallow = join(root, "shallow");
  const wt = join(root, "linked-wt");
  mkdirSync(origin, { recursive: true });
  try {
    git(origin, ["init", "-q"]);
    writeFileSync(join(origin, "a.txt"), "v1\n");
    git(origin, ["add", "a.txt"]);
    git(origin, ["commit", "-qm", "c1"]);
    writeFileSync(join(origin, "a.txt"), "v2\n");
    git(origin, ["add", "a.txt"]);
    git(origin, ["commit", "-qm", "c2"]);
    // Dirty + staged change
    writeFileSync(join(origin, "a.txt"), "v3-dirty\n");
    writeFileSync(join(origin, "staged.txt"), "s\n");
    git(origin, ["add", "staged.txt"]);

    mkdirSync(join(stateDir, "runs"), { recursive: true, mode: 0o700 });
    // 1. Normal dirty/staged repo
    const p1 = prepareRunInto(join(stateDir, "runs", "r1"), stateDir, origin);
    const alt1 = join(p1.work, ".git", "objects", "info", "alternates");
    assert.equal(existsSync(alt1) && readFileSync(alt1, "utf8").trim() !== "", false);
    assert.ok(git(p1.work, ["log", "--oneline", "-n", "2"]).includes("c2"));

    // Inside zero-network worker.sb, git diff HEAD works and original .git is EPERM (macOS)
    if (process.platform === "darwin" && spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"]).status === 0) {
      const shim = ensureMktempShim(p1.run);
      const built = buildV3SandboxCommand(
        ["/bin/sh", "-c", 'git status --short && git log --oneline -n 1 && git diff HEAD'],
        {
          kind: "worker",
          stateDir,
          runDir: p1.run,
          workDir: p1.work,
          tmpDir: join(p1.run, "tmp"),
          fakeHome: join(p1.run, "home"),
          mktempShim: shim,
        },
      );
      const res = spawnSync(built.command[0]!, built.command.slice(1), {
        cwd: p1.work,
        env: built.env,
        encoding: "utf8",
      });
      assert.equal(res.status, 0, res.stderr);
      assert.ok(res.stdout.includes("c2"));
      assert.ok(res.stdout.includes("v3-dirty"));

      // Original .git HEAD read must fail inside worker.sb (outside allowed roots)
      const builtDen = buildV3SandboxCommand(
        [process.execPath, "-e", `try { require("fs").readFileSync(${JSON.stringify(join(origin, ".git", "HEAD"))}); process.exit(9); } catch (e) { console.log(e.code); }`],
        {
          kind: "worker",
          stateDir,
          runDir: p1.run,
          workDir: p1.work,
          tmpDir: join(p1.run, "tmp"),
          fakeHome: join(p1.run, "home"),
          mktempShim: shim,
        },
      );
      const resDen = spawnSync(builtDen.command[0]!, builtDen.command.slice(1), {
        cwd: p1.work,
        env: builtDen.env,
        encoding: "utf8",
      });
      assert.equal(resDen.stdout.trim(), "EPERM", `expected EPERM reading origin .git/HEAD, got ${resDen.stdout} ${resDen.stderr}`);
    }

    // 2. Shallow clone
    git(root, ["clone", "--quiet", "--depth=1", `file://${origin}`, shallow]);
    const p2 = prepareRunInto(join(stateDir, "runs", "r2"), stateDir, shallow);
    assert.equal(existsSync(join(p2.work, ".git", "objects", "info", "alternates")), false);
    assert.ok(git(p2.work, ["log", "--oneline", "-n", "1"]).includes("c2"));

    // 3. Detached HEAD
    const c1Sha = git(origin, ["rev-parse", "HEAD~1"]).trim();
    git(origin, ["worktree", "add", "--quiet", "--detach", wt, c1Sha]);
    const p3 = prepareRunInto(join(stateDir, "runs", "r3"), stateDir, wt);
    assert.equal(existsSync(join(p3.work, ".git", "objects", "info", "alternates")), false);
    assert.equal(git(p3.work, ["rev-parse", "HEAD"]).trim(), c1Sha);

    // 4. Repository with existing objects/info/alternates resolves cleanly into self-contained work/.git
    const altRepo = join(root, "alt-repo");
    git(root, ["clone", "--quiet", "--shared", origin, altRepo]);
    assert.equal(existsSync(join(altRepo, ".git", "objects", "info", "alternates")), true);
    const p4 = prepareRunInto(join(stateDir, "runs", "r4"), stateDir, altRepo);
    const p4Alt = join(p4.work, ".git", "objects", "info", "alternates");
    assert.equal(existsSync(p4Alt) && readFileSync(p4Alt, "utf8").trim() !== "", false);
    assert.ok(git(p4.work, ["log", "--oneline", "-n", "2"]).includes("c2"));

    // 5. Partial/promisor clone missing an offline object refuses with RepoRefusalError
    const bareOrigin = join(root, "bare-origin.git");
    const promisorRepo = join(root, "promisor-repo");
    git(root, ["clone", "--quiet", "--bare", origin, bareOrigin]);
    git(bareOrigin, ["config", "uploadpack.allowfilter", "true"]);
    git(bareOrigin, ["config", "uploadpack.allowanysha1inwant", "true"]);
    git(root, ["clone", "--quiet", "--filter=blob:none", "--no-checkout", `file://${bareOrigin}`, promisorRepo]);
    // Remove bareOrigin so the promisor object is truly unavailable offline
    rmSync(bareOrigin, { recursive: true, force: true });
    assert.throws(() => prepareRunInto(join(stateDir, "runs", "r5"), stateDir, promisorRepo), RepoRefusalError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("writerRefusal rejects case-variant HOME on macOS/Windows", () => {
  if (process.platform !== "darwin" && process.platform !== "win32") return;
  const home = process.env.HOME;
  if (!home || home === "/") return;
  assert.equal(writerRefusal(home.toUpperCase()), true);
});

test("removeRun deletes payload entries first and preserves run metadata if any payload removal fails", { skip: process.platform === "win32" }, () => {
  const req = createRequire(import.meta.url);
  const fsCjs = req("node:fs") as {
    unlinkSync: typeof import("node:fs").unlinkSync;
    chmodSync: typeof import("node:fs").chmodSync;
  };
  const origUnlink = fsCjs.unlinkSync;
  const origChmod = fsCjs.chmodSync;
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-iso-rm-meta-")));
  try {
    // 1. EBUSY on top-level payload file (raw.json) preserves all run metadata files
    const run1 = join(root, "run-ebusy");
    mkdirSync(join(run1, "work", "sub"), { recursive: true });
    writeFileSync(join(run1, "work", "sub", "a.txt"), "payload\n");
    writeFileSync(join(run1, "raw.json"), "{}\n");
    writeFileSync(join(run1, "lifecycle.json"), "{\"state\":\"finalized\"}\n");
    writeFileSync(join(run1, "result.json"), "{\"schema_version\":2}\n");
    writeFileSync(join(run1, ".result.staged.json"), "{\"schema_version\":2}\n");
    writeFileSync(join(run1, "detached.json"), "{\"schema_version\":1}\n");

    const stuckRaw = join(run1, "raw.json");
    let blockRaw = true;
    fsCjs.unlinkSync = (function (this: unknown, p: Parameters<typeof origUnlink>[0]) {
      if (blockRaw && String(p) === stuckRaw) {
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      }
      return origUnlink.call(this, p);
    }) as typeof origUnlink;
    syncBuiltinESMExports();
    let left1: string[];
    try {
      left1 = removeRun(run1);
    } finally {
      blockRaw = false;
      fsCjs.unlinkSync = origUnlink;
      syncBuiltinESMExports();
    }

    assert.deepEqual(left1, [stuckRaw]);
    assert.equal(existsSync(join(run1, "work")), false, "removable payload dir should be deleted");
    assert.equal(existsSync(stuckRaw), true, "blocked payload should remain");
    assert.equal(existsSync(join(run1, "lifecycle.json")), true, "lifecycle.json must be preserved");
    assert.equal(existsSync(join(run1, "result.json")), true, "result.json must be preserved");
    assert.equal(existsSync(join(run1, ".result.staged.json")), true, ".result.staged.json must be preserved");
    assert.equal(existsSync(join(run1, "detached.json")), true, "detached.json must be preserved");

    // Retry after fault clears removes everything cleanly
    assert.deepEqual(removeRun(run1), []);
    assert.equal(existsSync(run1), false);

    // 2. Failing work/ subdir removal (chmod 0500 + blocked chmodSync) preserves metadata
    const run2 = join(root, "run-ro-sub");
    const roSub = join(run2, "work", "locked-sub");
    mkdirSync(roSub, { recursive: true });
    writeFileSync(join(roSub, "item.txt"), "x\n");
    writeFileSync(join(run2, "lifecycle.json"), "{\"state\":\"applied\"}\n");
    writeFileSync(join(run2, "result.json"), "{\"schema_version\":2}\n");
    chmodSync(roSub, 0o500);

    let blockChmod = true;
    fsCjs.chmodSync = (function (this: unknown, p: Parameters<typeof origChmod>[0], mode: Parameters<typeof origChmod>[1]) {
      if (blockChmod && String(p) === roSub) {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      }
      return origChmod.call(this, p, mode);
    }) as typeof origChmod;
    syncBuiltinESMExports();
    let left2: string[];
    try {
      left2 = removeRun(run2);
    } finally {
      blockChmod = false;
      fsCjs.chmodSync = origChmod;
      syncBuiltinESMExports();
      try { chmodSync(roSub, 0o700); } catch {}
    }

    assert.ok(left2.length > 0, "expected payload failure leftovers");
    assert.equal(existsSync(join(run2, "lifecycle.json")), true, "lifecycle.json must be preserved");
    assert.equal(existsSync(join(run2, "result.json")), true, "result.json must be preserved");

    assert.deepEqual(removeRun(run2), []);
    assert.equal(existsSync(run2), false);

    // 3. M8 (Astra #13 / Sol #8): metadata unlink stops on first error and unlinks lifecycle.json LAST
    const run3 = join(root, "run-meta-order");
    mkdirSync(run3, { recursive: true });
    writeFileSync(join(run3, ".result.staged.json"), "{\"schema_version\":2}\n");
    writeFileSync(join(run3, "result.json"), "{\"schema_version\":2}\n");
    writeFileSync(join(run3, "detached.json"), "{\"schema_version\":1}\n");
    writeFileSync(join(run3, "lifecycle.json"), "{\"state\":\"finalized\"}\n");

    const blockedResult = join(run3, "result.json");
    const unlinkedOrder: string[] = [];
    let failResult = true;
    fsCjs.unlinkSync = (function (this: unknown, p: Parameters<typeof origUnlink>[0]) {
      const s = String(p);
      if (s.startsWith(run3)) unlinkedOrder.push(s.slice(run3.length + 1));
      if (failResult && s === blockedResult) {
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      }
      return origUnlink.call(this, p);
    }) as typeof origUnlink;
    syncBuiltinESMExports();
    let left3: string[];
    try {
      left3 = removeRun(run3);
    } finally {
      failResult = false;
      fsCjs.unlinkSync = origUnlink;
      syncBuiltinESMExports();
    }
    assert.deepEqual(left3, [blockedResult]);
    assert.deepEqual(unlinkedOrder, [".result.staged.json", "result.json"], "must stop immediately on first metadata unlink failure");
    assert.equal(existsSync(join(run3, "result.json")), true);
    assert.equal(existsSync(join(run3, "detached.json")), true, "detached.json must NOT be unlinked after result.json failed");
    assert.equal(existsSync(join(run3, "lifecycle.json")), true, "lifecycle.json must NOT be unlinked after result.json failed");

    // When unblocked, remaining metadata unlinks in strict order: result.json -> detached.json -> lifecycle.json
    const unlinkedOrder2: string[] = [];
    fsCjs.unlinkSync = (function (this: unknown, p: Parameters<typeof origUnlink>[0]) {
      const s = String(p);
      if (s.startsWith(run3)) unlinkedOrder2.push(s.slice(run3.length + 1));
      return origUnlink.call(this, p);
    }) as typeof origUnlink;
    syncBuiltinESMExports();
    try {
      assert.deepEqual(removeRun(run3), []);
    } finally {
      fsCjs.unlinkSync = origUnlink;
      syncBuiltinESMExports();
    }
    assert.deepEqual(unlinkedOrder2, ["result.json", "detached.json", "lifecycle.json"]);
    assert.equal(existsSync(run3), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P5.9 L1: runStamp appends 4-hex random suffix to avoid same-second same-PID collisions", () => {
  const fixed = new Date(2026, 11, 28, 12, 0, 0);
  const seen = new Set<string>();
  for (let i = 0; i < 16; i += 1) {
    const stamp = runStamp(fixed);
    assert.match(stamp, new RegExp(`^20261228-120000-${process.pid}-[0-9a-f]{4}$`));
    seen.add(stamp);
  }
  assert.ok(seen.size > 1, "same-second same-PID runStamp calls must include random suffix");
});

test("single-pass walk excludes nested .git repositories while copying and scanning sibling subtrees", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-iso-nested-git-")));
  const src = join(root, "src");
  const dst = join(root, "dst");
  mkdirSync(join(src, "keep", "deep"), { recursive: true });
  mkdirSync(join(src, "nested-repo", ".git"), { recursive: true });
  try {
    writeFileSync(join(src, "keep", "deep", "ok.txt"), "ok\n");
    writeFileSync(join(src, "nested-repo", ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(src, "nested-repo", "secret.txt"), "hidden\n");

    const excluded = copyTree(src, dst, []);
    assert.equal(excluded.some((e) => e.path === "nested-repo" && e.reason === "a repository of its own"), true);
    assert.equal(existsSync(join(dst, "keep", "deep", "ok.txt")), true);
    assert.equal(existsSync(join(dst, "nested-repo")), false);

    const scanned = scanTree(src, []);
    assert.equal(scanned.scan.has("keep/deep/ok.txt"), true);
    assert.equal(scanned.scan.has("nested-repo"), false);
    assert.equal(scanned.scan.has("nested-repo/secret.txt"), false);
    assert.equal(scanned.excluded.some((e) => e.path === "nested-repo" && e.reason === "a repository of its own"), true);
    assert.ok(scanned.excludedMeta.get("nested-repo")?.startsWith("a repository of its own\0dir:.git:dir:"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("win32 native: prepareRun clones repo with read-only git packfiles and removeRun cleans up without EPERM", { skip: process.platform !== "win32" }, () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-iso-win32-pack-")));
  const repo = join(root, "repo");
  const state = join(root, "state");
  mkdirSync(repo, { recursive: true });
  mkdirSync(state, { recursive: true });
  try {
    const runGit = (args: string[]) => {
      const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true });
      assert.equal(r.status, 0, r.stderr);
    };
    runGit(["init", "-q"]);
    runGit(["config", "user.email", "test@example.com"]);
    runGit(["config", "user.name", "Test"]);
    writeFileSync(join(repo, "file.txt"), "hello\n");
    runGit(["add", "."]);
    runGit(["commit", "-q", "-m", "init"]);
    runGit(["gc", "-q"]);
    const prep = prepareRun(state, repo);
    const packDir = join(prep.work, ".git", "objects", "pack");
    mkdirSync(packDir, { recursive: true });
    const roPack = join(packDir, "dummy.pack");
    writeFileSync(roPack, "packdata");
    chmodSync(roPack, 0o444);
    const left = removeRun(prep.run);
    assert.deepEqual(left, []);
    assert.equal(existsSync(prep.run), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
