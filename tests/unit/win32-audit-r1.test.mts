import "./isolated-env.mts";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { applyNamed, lock, writeLifecycle } from "../../src/apply/apply.mts";
import { capture } from "../../src/workspace/capture.mts";
import { pathsOverlap } from "../../src/config/config.mts";
import { resolveDetachedRunDir } from "../../src/detach/detach.mts";
import { splitWin32CommandLine } from "../../src/detach/detach-process.mts";
import { runBashInHands } from "../../src/hands/hands.mts";
import { canonicalPath, foldPath, isAbsCleanPath, resolveGitBashPath } from "../../src/platform/io.mts";
import { prepareRun, removeRun } from "../../src/workspace/isolated-copy.mts";
import { finalSweep } from "../../src/platform/process-sweep.mts";

test("F1 (win32): finalSweep never kills a live dummy PID and ignores recycled StartMs", { skip: process.platform !== "win32" }, async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  const pid = child.pid!;
  assert.ok(pid > 1);
  try {
    await new Promise((r) => setTimeout(r, 150));
    const withoutStart = finalSweep(new Set([pid]));
    assert.equal(withoutStart.ok, false);
    assert.ok(withoutStart.survivors.includes(pid));
    assert.doesNotThrow(() => process.kill(pid, 0));

    const withDifferentStart = finalSweep(new Set([pid]), new Map([[pid, "1000"]]));
    assert.deepEqual(withDifferentStart, { ok: true, survivors: [] });
    assert.doesNotThrow(() => process.kill(pid, 0));
  } finally {
    try { child.kill("SIGKILL"); } catch {}
  }
});

test("F2 (win32): prepareRun succeeds with >260-char deep DS_STATE_DIR on repacked repo", { skip: process.platform !== "win32" }, () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-f2-")));
  try {
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "a.txt"), "hello longpath\n");
    execFileSync("git", ["init", "-q"], { cwd: repo, windowsHide: true });
    execFileSync("git", ["config", "user.email", "f2@test.invalid"], { cwd: repo, windowsHide: true });
    execFileSync("git", ["config", "user.name", "f2"], { cwd: repo, windowsHide: true });
    execFileSync("git", ["add", "a.txt"], { cwd: repo, windowsHide: true });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo, windowsHide: true });
    execFileSync("git", ["repack", "-ad"], { cwd: repo, windowsHide: true });

    const seg = "long_segment_1234567890";
    const deepState = join(root, "lp", seg, seg, seg);
    mkdirSync(deepState, { recursive: true });
    assert.ok(deepState.length >= 140);

    const prepared = prepareRun(deepState, repo, []);
    try {
      assert.equal(readFileSync(join(prepared.work, "a.txt"), "utf8"), "hello longpath\n");
    } finally {
      removeRun(prepared.run);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("F3 (win32): runBashInHands catches synchronous spawn errors cleanly with 0 leftover scripts", { skip: process.platform !== "win32" }, async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-f3-")));
  const orig = process.env.DS_GIT_BASH;
  try {
    const corruptExe = join(root, "corrupt-bash.exe");
    writeFileSync(corruptExe, "not a valid PE executable");
    process.env.DS_GIT_BASH = corruptExe;

    const work = join(root, "work");
    const run = join(root, "run");
    const tmp = join(root, "tmp");
    const fakeHome = join(root, "home");
    mkdirSync(work, { recursive: true });
    mkdirSync(run, { recursive: true });
    mkdirSync(tmp, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });

    const res = await runBashInHands(
      {
        role: "worker",
        rootDir: work,
        cwd: work,
        runDir: run,
        tmpDir: tmp,
        fakeHome,
        stateDir: root,
        sandbox: "off",
        cancel: new AbortController().signal,
        redact: (s) => s,
      },
      "echo hi",
    );
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 127);
    assert.equal(res.sweepOk, true);
    assert.deepEqual(res.survivors, []);
    const scriptsDir = join(run, "scripts");
    const leftovers = existsSync(scriptsDir) ? readdirSync(scriptsDir) : [];
    assert.deepEqual(leftovers, []);
  } finally {
    if (orig === undefined) delete process.env.DS_GIT_BASH;
    else process.env.DS_GIT_BASH = orig;
    rmSync(root, { recursive: true, force: true });
  }
});

test("F4 (win32): resolveGitBashPath rejects non-canonical System32 paths and junctions", { skip: process.platform !== "win32" }, () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-f4-")));
  const orig = process.env.DS_GIT_BASH;
  const sysRoot = process.env.SystemRoot || "C:\\Windows";
  const sys32 = join(sysRoot, "System32");
  try {
    const junc = join(root, "sys32-junc");
    symlinkSync(sys32, junc, "junction");
    for (const bad of [
      join(sys32, ".", "bash.exe"),
      join(sys32, "..", "System32", "bash.exe"),
      join(junc, "bash.exe"),
    ]) {
      process.env.DS_GIT_BASH = bad;
      const got = resolveGitBashPath();
      assert.notEqual(got ? foldPath(got) : null, foldPath(bad), `must reject ${bad}`);
      if (got !== null) {
        assert.equal(foldPath(got).includes("\\system32\\bash.exe"), false);
      }
    }
  } finally {
    if (orig === undefined) delete process.env.DS_GIT_BASH;
    else process.env.DS_GIT_BASH = orig;
    rmSync(root, { recursive: true, force: true });
  }
});

test("F5 (win32): foldPath, pathsOverlap, and canonicalPath normalize mixed drive-root slashes", { skip: process.platform !== "win32" }, () => {
  assert.equal(foldPath("C:/"), "c:\\");
  assert.equal(pathsOverlap("C:/", "c:\\MiXeD\\leaf\\"), true);
  assert.equal(pathsOverlap("C:/", "D:\\other"), false);
  assert.equal(canonicalPath("C:/nonexistent/a/../b"), "C:\\nonexistent\\b");
});

test("F6 (win32): install.mjs backs up foreign ds-worker.cmd to .bak.* and is idempotent", { skip: process.platform !== "win32" }, () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-f6-")));
  try {
    const fakeHome = join(root, "home");
    const binDir = join(fakeHome, ".local", "bin");
    const cfg = join(fakeHome, ".config", "ds-worker", "config");
    mkdirSync(binDir, { recursive: true });
    const shimPath = join(binDir, "ds-worker.cmd");
    writeFileSync(shimPath, "@echo CUSTOM USER WRAPPER\r\n");

    const installScript = join(process.cwd(), "skills", "worker", "lib", "install.mjs");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      DS_CONFIG: cfg,
      DS_INSTALL_ROOT: process.cwd(),
    };
    const r1 = spawnSync(process.execPath, [installScript], { env, encoding: "utf8", windowsHide: true });
    assert.equal(r1.status, 0, r1.stderr || r1.stdout);
    const baks1 = readdirSync(binDir).filter((f) => f.startsWith("ds-worker.cmd.bak."));
    assert.equal(baks1.length, 1);
    assert.equal(readFileSync(join(binDir, baks1[0]!), "utf8"), "@echo CUSTOM USER WRAPPER\r\n");
    const installed1 = readFileSync(shimPath, "utf8");
    assert.match(installed1, /ds-worker\.shim\.mjs/);
    assert.match(readFileSync(join(binDir, "ds-worker.shim.mjs"), "utf8"), /ds-worker\.mjs/);

    const r2 = spawnSync(process.execPath, [installScript], { env, encoding: "utf8", windowsHide: true });
    assert.equal(r2.status, 0, r2.stderr || r2.stdout);
    const baks2 = readdirSync(binDir).filter((f) => f.startsWith("ds-worker.cmd.bak."));
    assert.equal(baks2.length, 1);
    assert.equal(readFileSync(shimPath, "utf8"), installed1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("F7 (POSIX): literal backslashes in Linux directory names are not split as separators", { skip: process.platform === "win32" }, () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-f7-")));
  try {
    const stateDir = join(root, "state\\..\\folder");
    const runId = "20261230-120000-123-worker";
    const runDir = join(stateDir, "runs", runId);
    mkdirSync(runDir, { recursive: true });
    const resolved = resolveDetachedRunDir(stateDir, runDir, root);
    assert.equal(resolved.run, runId);
    assert.equal(resolved.runDir, realpathSync.native(runDir));

    const trickyDir = join(root, "foo\\.git\\bar");
    mkdirSync(trickyDir, { recursive: true });
    const script = join(process.cwd(), "skills", "worker", "lib", "ds-worker.mjs");
    const res = spawnSync(process.execPath, [script, "explorer", "--dir", trickyDir, "--json", "hi"], {
      cwd: root,
      env: { ...process.env, DS_CONFIG: join(root, "no-such-config") },
      encoding: "utf8",
    });
    assert.equal(res.stdout.includes("inside a repository's .git folder"), false, res.stdout);
    assert.equal(res.stderr.includes("inside a repository's .git folder"), false, res.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("F8: isAbsCleanPath rejects ASCII control characters", () => {
  const prefix = process.platform === "win32" ? "C:\\a" : "/a";
  for (const ch of ["\x00", "\x01", "\t", "\r", "\n", "\x1f", "\x7f"]) {
    assert.equal(isAbsCleanPath(`${prefix}${ch}b`), false, `expected reject for 0x${ch.charCodeAt(0).toString(16)}`);
  }
});

test("F9: splitWin32CommandLine preserves unquoted NBSP inside a single token", () => {
  const tokens = splitWin32CommandLine("node.exe C:\\dir\\file\u00a0name.mjs\tworker --internal-detached-run run-1");
  assert.deepEqual(tokens, ["node.exe", "C:\\dir\\file\u00a0name.mjs", "worker", "--internal-detached-run", "run-1"]);
});

test("S3-M1 / R2-01 (win32): lock, prepareRun, capture, and applyNamed succeed at DS_STATE_DIR lengths 225, 240, 248, and 260", { skip: process.platform !== "win32" }, () => {
  const base = mkdtempSync(join(tmpdir(), "ds-s3m1-"));
  try {
    for (const targetLen of [225, 240, 248, 260]) {
      const repo = join(base, `repo-${targetLen}`);
      mkdirSync(repo, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: repo, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "t@t.local"], { cwd: repo, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "T"], { cwd: repo, stdio: "ignore" });
      writeFileSync(join(repo, "a.txt"), "v1\n");
      execFileSync("git", ["add", "a.txt"], { cwd: repo, stdio: "ignore" });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo, stdio: "ignore" });

      let stateDir = join(base, `st-${targetLen}`);
      while (stateDir.length < targetLen) {
        const rem = targetLen - stateDir.length - 1;
        stateDir = join(stateDir, "a".repeat(Math.min(20, Math.max(1, rem))));
      }
      mkdirSync(stateDir, { recursive: true });
      assert.ok(stateDir.length >= targetLen);

      const warnings: string[] = [];
      const unlock = lock(stateDir, repo, "test", warnings, "worker");
      unlock();
      assert.equal(warnings.length, 0);

      const prep = prepareRun(stateDir, repo);
      writeFileSync(join(prep.work, "a.txt"), `v2-${targetLen}\n`);
      const cap = capture(prep.run, prep.before, prep.excluded, prep.ignoreRules);
      assert.ok(cap.changed.includes("a.txt"));
      writeFileSync(join(prep.run, "result.json"), JSON.stringify({
        schema_version: 2,
        role: "worker",
        outcome: "CLEAN_RESULT",
        execution: "completed",
        verdict: "DONE",
        exit: 0,
        status: "completed",
        agent: "ds-worker-v3",
        model: "m",
        target: prep.target,
        dir: prep.target,
        work_dir: prep.work,
        run: basename(prep.run),
        session: null,
        tools: [],
        tokens: { total: 1 },
        text: "done",
        errors: [],
        sweep_ok: true,
        survivors: [],
        changed_files: cap.changed,
        excluded: cap.excluded,
        flagged: cap.flagged,
        ignored: cap.ignored,
        patch: cap.patch,
        patch_sha256: cap.sha256,
        base_tree: cap.baseTree,
        work_tree: cap.workTree,
        raw_log: join(prep.run, "raw.json"),
        stderr_log: join(prep.run, "stderr.log"),
        verify: null,
        verify_changes: null,
        sandbox: "none",
      }));
      writeLifecycle(prep.run, "finalized");
      const applied = applyNamed(stateDir, basename(prep.run), repo, false);
      assert.equal(applied.code, 0, applied.message);
      assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), `v2-${targetLen}\n`);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
