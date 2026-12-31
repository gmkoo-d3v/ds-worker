import "./isolated-env.mts";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { LockHeldError, applyNamed, inspectLock, lock, readLifecycle, writeLifecycle } from "../../src/apply/apply.mts";
import { capture } from "../../src/workspace/capture.mts";
import { pathsOverlap } from "../../src/config/config.mts";
import { classifyDetachedRunPsArgs, matchesDetachedRunArgs } from "../../src/detach/detach-process.mts";
import { runGc } from "../../src/gc/gc.mts";
import { runFileToolInHands } from "../../src/hands/hands.mts";
import { isAbsCleanPath, isInvalidWin32Segment } from "../../src/platform/io.mts";
import { prepareRun, removeRun } from "../../src/workspace/isolated-copy.mts";
import { DeadlineExceeded } from "../../src/platform/process-watchdog.mts";
import { resolveContainedPath } from "../../src/tools/tools.mts";

function findRepoRoot(start: string): string {
  let cur = start;
  for (let i = 0; i < 8; i += 1) {
    if (existsSync(join(cur, "skills", "worker", "lib", "ds-worker.mjs"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return resolve(start, "..", "..");
}
const REPO_ROOT = findRepoRoot(import.meta.dirname);
const WORKER_CLI = join(REPO_ROOT, "skills", "worker", "lib", "ds-worker.mjs");
const INSTALL_CLI = join(REPO_ROOT, "skills", "worker", "lib", "install.mjs");

function initGitRepo(dir: string, extraInitArgs: string[] = []): void {
  if (process.platform === "win32" && dir.length >= 200) {
    const shortDir = mkdtempSync(join(tmpdir(), "ds-init-"));
    try {
      initGitRepo(shortDir, extraInitArgs);
      mkdirSync(dirname(dir), { recursive: true });
      cpSync(shortDir, dir, { recursive: true });
    } finally {
      rmSync(shortDir, { recursive: true, force: true });
    }
    return;
  }
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", ...extraInitArgs], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "t@t.local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "T"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "a.txt"), "v1\n");
  execFileSync("git", ["add", "a.txt"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

test("S3-L1 (win32): UNC root pathsOverlap and isAbsCleanPath parity", { skip: process.platform !== "win32" }, () => {
  assert.equal(pathsOverlap("\\\\server\\share", "\\\\server\\share\\folder"), true);
  assert.equal(pathsOverlap("\\\\server\\share\\folder", "\\\\server\\share"), true);
  assert.equal(pathsOverlap("\\\\server\\share", "\\\\server\\share2\\folder"), false);
  assert.equal(isAbsCleanPath("\\\\server\\share"), true);
  assert.equal(isAbsCleanPath("\\\\server\\share\\"), false);
});

test("S3-L2 (win32): isInvalidWin32Segment, isAbsCleanPath, and resolveContainedPath reject illegal Win32 segments", { skip: process.platform !== "win32" }, () => {
  for (const bad of ["foo?bar", "foo*bar", "a<b", "a>b", "a|b", "a\"b", "a:b", "foo.", "foo ", "CON", "NUL", "nul.txt", "COM1", "LPT9"]) {
    assert.equal(isInvalidWin32Segment(bad), true, bad);
  }
  for (const ok of [".", "..", "normal.txt", "dir-1"]) {
    assert.equal(isInvalidWin32Segment(ok), false, ok);
  }
  for (const badPath of ["C:\\work\\foo?bar", "C:\\work\\NUL", "C:\\work\\foo.", "\\\\server\\share\\NUL.txt"]) {
    assert.equal(isAbsCleanPath(badPath), false, badPath);
  }
  const dir = mkdtempSync(join(tmpdir(), "ds-s3l2-"));
  try {
    mkdirSync(join(dir, "sub"), { recursive: true });
    for (const bad of ["NUL", "foo?bar", "foo.", "COM1.txt"]) {
      assert.throws(() => resolveContainedPath(dir, dir, bad));
    }
    assert.equal(resolveContainedPath(dir, dir, "./sub/../ok.txt", { allowMissingLeaf: true }).rel, "ok.txt");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("S3-H3 (win32): detached process verification accepts canonical UNC script paths case-insensitively", { skip: process.platform !== "win32" }, () => {
  const uncScript = "\\\\wsl.localhost\\Ubuntu-26.04\\tmp\\ds\\skills\\worker\\lib\\ds-worker.mjs";
  const mixedCase = "\\\\WSL.LOCALHOST\\ubuntu-26.04\\tmp\\ds\\skills\\worker\\lib\\ds-worker.mjs";
  const run = "20261231-050000-1234-abcd-worker";
  assert.equal(matchesDetachedRunArgs(["node.exe", mixedCase, "worker", "--internal-detached-run", run], run, uncScript), true);
  assert.equal(classifyDetachedRunPsArgs(`node.exe ${mixedCase} worker --internal-detached-run ${run}`, run, "node.exe", uncScript), "match");
  assert.equal(matchesDetachedRunArgs(["node.exe", "\\\\.\\pipe\\ds-worker.mjs", "worker", "--internal-detached-run", run], run, "\\\\.\\pipe\\ds-worker.mjs"), false);
  assert.equal(matchesDetachedRunArgs(["node.exe", "\\\\?\\C:\\ds-worker.mjs", "worker", "--internal-detached-run", run], run, "\\\\?\\C:\\ds-worker.mjs"), false);
});

test("S3-H2 (posix): --dir symlink+.. refuses exit 2 and --file symlink+.. resolves through symlink", { skip: process.platform === "win32" }, () => {
  const base = mkdtempSync(join(tmpdir(), "ds-s3h2-"));
  try {
    mkdirSync(join(base, "proj"), { recursive: true });
    mkdirSync(join(base, "right", "sub"), { recursive: true });
    mkdirSync(join(base, "right", "proj"), { recursive: true });
    writeFileSync(join(base, "right", "only.txt"), "from-right\n");
    symlinkSync(join("right", "sub"), join(base, "link"));
    const dirRes = spawnSync(process.execPath, [WORKER_CLI, "explorer", "--dir", "link/../proj", "hi"], { cwd: base, encoding: "utf8" });
    assert.equal(dirRes.status, 2);
    assert.match(dirRes.stderr, /through the links it passes/);
    const fileRes = spawnSync(process.execPath, [WORKER_CLI, "explorer", "--dir", "proj", "--file", "link/../only.txt", "--endpoint", "http://127.0.0.1:1/v1", "--model", "m", "hi"], { cwd: base, encoding: "utf8" });
    assert.doesNotMatch(fileRes.stderr, /--file link\/\.\.\/only\.txt does not exist/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("S3-M2 (win32): applyNamed succeeds at target root length >= 260 and >= 285 for root and nested files", { skip: process.platform !== "win32" }, () => {
  const base = mkdtempSync(join(tmpdir(), "ds-s3m2-"));
  try {
    const stateDir = join(base, "st");
    mkdirSync(stateDir, { recursive: true });
    let repo = join(base, "r");
    while (repo.length < 285) {
      repo = join(repo, "longsegment1234567890");
    }
    initGitRepo(repo);
    assert.ok(repo.length >= 285);
    const prep = prepareRun(stateDir, repo);
    writeFileSync(join(prep.work, "a.txt"), "v2\n");
    mkdirSync(join(prep.work, "nested"), { recursive: true });
    writeFileSync(join(prep.work, "nested", "b.txt"), "hello\n");
    const cap = capture(prep.run, prep.before, prep.excluded, prep.ignoreRules);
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
    assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "v2\n");
    assert.equal(readFileSync(join(repo, "nested", "b.txt"), "utf8"), "hello\n");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("S3-M3 and S3-M4 (win32): prepareRun preserves lightweight/annotated tags and supports sha256 repositories", { skip: process.platform !== "win32" }, () => {
  const base = mkdtempSync(join(tmpdir(), "ds-s3m34-"));
  try {
    const stateDir = join(base, "st");
    mkdirSync(stateDir, { recursive: true });
    const tagRepo = join(base, "tag-repo");
    initGitRepo(tagRepo);
    execFileSync("git", ["tag", "v1-light"], { cwd: tagRepo, stdio: "ignore" });
    execFileSync("git", ["tag", "-a", "v1-annot", "-m", "annotated"], { cwd: tagRepo, stdio: "ignore" });
    const prepTag = prepareRun(stateDir, tagRepo);
    try {
      const described = execFileSync("git", ["describe", "--tags", "--exact-match"], { cwd: prepTag.work, encoding: "utf8" }).trim();
      assert.ok(described === "v1-annot" || described === "v1-light", described);
      const tags = execFileSync("git", ["tag", "-l"], { cwd: prepTag.work, encoding: "utf8" }).trim().split(/\r?\n/);
      assert.ok(tags.includes("v1-light"));
      assert.ok(tags.includes("v1-annot"));
    } finally {
      removeRun(prepTag.run);
    }

    const shaRepo = join(base, "sha256-repo");
    initGitRepo(shaRepo, ["--object-format=sha256"]);
    const prepSha = prepareRun(stateDir, shaRepo);
    try {
      const fmt = execFileSync("git", ["rev-parse", "--show-object-format"], { cwd: prepSha.work, encoding: "utf8" }).trim();
      assert.equal(fmt, "sha256");
      writeFileSync(join(prepSha.work, "a.txt"), "v2-sha256\n");
      const cap = capture(prepSha.run, prepSha.before, prepSha.excluded, prepSha.ignoreRules);
      assert.ok(cap.changed.includes("a.txt"));
    } finally {
      removeRun(prepSha.run);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("S3-M5 (win32): install.mjs generates ASCII CRLF .cmd + UTF-8 .shim.mjs working under Korean, %, ! on CP949 and CP65001", { skip: process.platform !== "win32" }, () => {
  const base = mkdtempSync(join(tmpdir(), "ds-s3m5-"));
  try {
    const installRoot = join(base, "한글 root %TEMP% !bang!");
    const homeDir = join(base, "한글 home %TEMP% !bang!");
    const binDir = join(homeDir, ".local", "bin");
    const cfgPath = join(homeDir, ".config", "ds-worker", "config");
    mkdirSync(join(installRoot, "skills", "worker", "lib"), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    writeFileSync(join(installRoot, "skills", "worker", "config.example"), "DS_MODEL=test\n");
    writeFileSync(join(installRoot, "skills", "worker", "lib", "ds-worker.mjs"), "console.log('SHIM_OK:' + process.argv.slice(2).join(','));\n");
    writeFileSync(join(installRoot, "skills", "worker", "lib", "ds-doctor.mjs"), "console.log('DOC_OK:' + process.argv.slice(2).join(','));\n");
    mkdirSync(join(installRoot, "skills", "worker", "bin"), { recursive: true });
    writeFileSync(join(installRoot, "skills", "worker", "bin", "ds-worker.cmd"), "@echo off\r\n");
    writeFileSync(join(installRoot, "skills", "worker", "bin", "ds-doctor.cmd"), "@echo off\r\n");
    const installRes = spawnSync(process.execPath, [INSTALL_CLI], {
      env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir, DS_CONFIG: cfgPath, DS_INSTALL_ROOT: installRoot },
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(installRes.status, 0, installRes.stderr);
    const cmdText = readFileSync(join(binDir, "ds-worker.cmd"), "utf8");
    assert.ok(!/[^\x00-\x7f]/.test(cmdText), "cmd shim must be pure ASCII");
    assert.ok(cmdText.includes("\r\n"), "cmd shim must use CRLF");
    assert.ok(cmdText.includes("@setlocal DisableDelayedExpansion\r\n"));
    assert.ok(readFileSync(join(binDir, "ds-doctor.cmd"), "utf8").includes("@setlocal DisableDelayedExpansion\r\n"));
    assert.ok(existsSync(join(binDir, "ds-worker.shim.mjs")));
    assert.ok(existsSync(join(binDir, "ds-doctor.shim.mjs")));
    const env = { ...process.env, PATH: `${binDir};${process.env.PATH ?? ""}` };
    for (const cp of [949, 65001]) {
      for (const vMode of ["/v:off", "/v:on"]) {
        const rw = spawnSync("cmd.exe", ["/d", vMode, "/c", `chcp ${cp} >nul & ds-worker.cmd arg1`], { encoding: "utf8", env, windowsHide: true });
        assert.equal(rw.status, 0, `worker cp${cp} ${vMode}: ${rw.stderr}`);
        assert.match(rw.stdout, /SHIM_OK:arg1/);
        const rd = spawnSync("cmd.exe", ["/d", vMode, "/c", `chcp ${cp} >nul & ds-doctor.cmd arg2`], { encoding: "utf8", env, windowsHide: true });
        assert.equal(rd.status, 0, `doctor cp${cp} ${vMode}: ${rd.stderr}`);
        assert.match(rd.stdout, /DOC_OK:arg2/);
      }
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("S3-M6 / R2-08 (win32): wait --timeout 1 returns exit 7 running on real held worker and exit 1 crashed on unrelated live PID", { skip: process.platform !== "win32" }, async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-s3m6-"));
  const stateDir = join(base, "st");
  const heldResponses: Array<import("node:http").ServerResponse> = [];
  const server = createServer((_req, res) => {
    heldResponses.push(res);
  });
  const unrelated = spawn(process.execPath, ["-e", "setTimeout(() => {}, 25000)"], { stdio: "ignore", windowsHide: true });
  let detachedRunId = "";
  try {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const endpoint = `http://127.0.0.1:${addr.port}/v1`;

    const launch = spawnSync(process.execPath, [WORKER_CLI, "direct", "--detach", "--endpoint", endpoint, "--model", "m", "--json", "hold"], {
      env: { ...process.env, DS_STATE_DIR: stateDir, DS_CONTEXT_WINDOW: "131072", DS_MAX_OUTPUT_TOKENS: "4096" },
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(launch.status, 0, launch.stderr || launch.stdout);
    const launched = JSON.parse(launch.stdout) as { run: string; pid: number };
    detachedRunId = launched.run;

    const t0 = performance.now();
    const waitReal = spawnSync(process.execPath, [WORKER_CLI, "wait", detachedRunId, "--timeout", "1", "--json"], {
      env: { ...process.env, DS_STATE_DIR: stateDir },
      encoding: "utf8",
      windowsHide: true,
    });
    const elapsed = performance.now() - t0;
    assert.equal(waitReal.status, 7, waitReal.stdout || waitReal.stderr);
    assert.equal((JSON.parse(waitReal.stdout) as { state: string }).state, "running");
    assert.ok(elapsed < 3500, `wait took ${Math.round(elapsed)}ms`);

    const fakeRun = "20261231-050000-1234-m6ab-worker";
    const fakeDir = join(stateDir, "runs", fakeRun);
    mkdirSync(fakeDir, { recursive: true });
    writeFileSync(join(fakeDir, "detached.json"), JSON.stringify({
      schema_version: 1,
      run: fakeRun,
      role: "worker",
      pid: unrelated.pid,
      started_at: new Date().toISOString(),
      state: "running",
      dir: base,
      fail_on_verdict: false,
      json_mode: true,
      result_path: join(fakeDir, "result.json"),
      stdout_log: join(fakeDir, "stdout.log"),
      stderr_log: join(fakeDir, "stderr.log"),
      script_path: WORKER_CLI,
    }));
    writeLifecycle(fakeDir, "active");

    const waitFake = spawnSync(process.execPath, [WORKER_CLI, "wait", fakeRun, "--timeout", "1", "--json"], {
      env: { ...process.env, DS_STATE_DIR: stateDir },
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(waitFake.status, 1, waitFake.stdout || waitFake.stderr);
    assert.equal((JSON.parse(waitFake.stdout) as { state: string }).state, "crashed");

    writeLifecycle(fakeDir, "active");
    const cancelFake = spawnSync(process.execPath, [WORKER_CLI, "cancel", fakeRun, "--json"], {
      env: { ...process.env, DS_STATE_DIR: stateDir },
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(cancelFake.status, 1, cancelFake.stdout || cancelFake.stderr);
    const cancelObj = JSON.parse(cancelFake.stdout) as { state: string; pid_mismatch?: boolean; signalled?: boolean };
    assert.equal(cancelObj.state, "crashed");
    assert.equal(cancelObj.pid_mismatch, true);
    assert.equal(cancelObj.signalled, false);
    assert.doesNotThrow(() => process.kill(unrelated.pid!, 0));
  } finally {
    if (detachedRunId !== "") {
      spawnSync(process.execPath, [WORKER_CLI, "cancel", detachedRunId, "--json"], {
        env: { ...process.env, DS_STATE_DIR: stateDir },
        encoding: "utf8",
        windowsHide: true,
      });
    }
    for (const r of heldResponses) {
      try { r.destroy(); } catch {}
    }
    await new Promise<void>((r) => server.close(() => r()));
    try { unrelated.kill("SIGKILL"); } catch {}
    rmSync(base, { recursive: true, force: true });
  }
});

test("R2-02 (win32): applyNamed succeeds on 210, 248, 260, and 285-char WSL UNC roots with root and nested files", { skip: process.platform !== "win32" }, (t) => {
  const wslTmp = "\\\\wsl.localhost\\Ubuntu-26.04\\tmp";
  if (!existsSync(wslTmp)) {
    t.skip("WSL UNC share unavailable");
    return;
  }
  const base = mkdtempSync(join(tmpdir(), "ds-r202-st-"));
  const uncParent = join(wslTmp, `ds-r202-${Date.now()}-${process.pid}`);
  mkdirSync(uncParent, { recursive: true });
  try {
    const stateDir = join(base, "st");
    mkdirSync(stateDir, { recursive: true });
    for (const targetLen of [210, 248, 260, 285]) {
      let uncRoot = join(uncParent, `u${targetLen}`);
      while (uncRoot.length < targetLen) {
        const rem = targetLen - uncRoot.length - 1;
        uncRoot = join(uncRoot, "u".repeat(Math.min(20, Math.max(1, rem))));
      }
      mkdirSync(uncRoot, { recursive: true });
      assert.ok(uncRoot.length >= targetLen);
      writeFileSync(join(uncRoot, "a.txt"), "old\n");
      const prep = prepareRun(stateDir, uncRoot);
      writeFileSync(join(prep.work, "a.txt"), "new\n");
      mkdirSync(join(prep.work, "nested", "sub"), { recursive: true });
      writeFileSync(join(prep.work, "nested", "sub", "n.txt"), "nested\n");
      const cap = capture(prep.run, prep.before, prep.excluded, prep.ignoreRules);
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
      const applied = applyNamed(stateDir, basename(prep.run), uncRoot, false);
      assert.equal(applied.code, 0, `len=${targetLen}: ${applied.message}`);
      assert.equal(readLifecycle(prep.run)?.state, "applied");
      assert.equal(applied.written.length, 4);
      assert.equal(readFileSync(join(uncRoot, "a.txt"), "utf8"), "new\n");
      assert.equal(readFileSync(join(uncRoot, "nested", "sub", "n.txt"), "utf8"), "nested\n");
    }
  } finally {
    rmSync(uncParent, { recursive: true, force: true });
    rmSync(base, { recursive: true, force: true });
  }
});

test("R2-04 (win32): directory-only .gitignore rules match identically at 120 and 225-char state paths", { skip: process.platform !== "win32" }, () => {
  const base = mkdtempSync(join(tmpdir(), "ds-r204-"));
  try {
    const results: Array<{ changed: string[]; ignored: string[] }> = [];
    for (const targetLen of [120, 225]) {
      const repo = join(base, `repo-${targetLen}`);
      initGitRepo(repo);
      writeFileSync(join(repo, ".gitignore"), "foo/\ncache/\n");
      writeFileSync(join(repo, "note.txt"), "one\n");
      mkdirSync(join(repo, "foo"), { recursive: true });
      writeFileSync(join(repo, "foo", "x.txt"), "x\n");
      mkdirSync(join(repo, "cache"), { recursive: true });
      writeFileSync(join(repo, "cache", "blob"), "b\n");
      execFileSync("git", ["add", ".gitignore", "note.txt"], { cwd: repo, stdio: "ignore" });
      execFileSync("git", ["commit", "-q", "-m", "rules"], { cwd: repo, stdio: "ignore" });

      let stateDir = join(base, `st-${targetLen}`);
      while (stateDir.length < targetLen) {
        const rem = targetLen - stateDir.length - 1;
        stateDir = join(stateDir, "s".repeat(Math.min(20, Math.max(1, rem))));
      }
      mkdirSync(stateDir, { recursive: true });
      const prep = prepareRun(stateDir, repo);
      rmSync(join(prep.work, "foo"), { recursive: true, force: true });
      writeFileSync(join(prep.work, "foo"), "file\n");
      rmSync(join(prep.work, "cache"), { recursive: true, force: true });
      writeFileSync(join(prep.work, "cache"), "file\n");
      writeFileSync(join(prep.work, "note.txt"), "update\n");
      const cap = capture(prep.run, prep.before, prep.excluded, prep.ignoreRules);
      results.push({ changed: [...cap.changed].sort(), ignored: [...cap.ignored].sort() });
      removeRun(prep.run);
    }
    assert.deepEqual(results[0]!.changed, ["note.txt"]);
    assert.deepEqual(results[1]!.changed, results[0]!.changed);
    assert.deepEqual(results[1]!.ignored, results[0]!.ignored);
    assert.ok(results[0]!.ignored.includes("foo"));
    assert.ok(results[0]!.ignored.includes("cache"));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("R2-06 (win32): capture enforces expired deadlineMs inside long-path ignoredBy", { skip: process.platform !== "win32" }, () => {
  const base = mkdtempSync(join(tmpdir(), "ds-r206-"));
  try {
    const repo = join(base, "repo");
    initGitRepo(repo);
    writeFileSync(join(repo, ".gitignore"), "*.tmp\n");
    execFileSync("git", ["add", ".gitignore"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-q", "-m", "ig"], { cwd: repo, stdio: "ignore" });
    let stateDir = join(base, "st");
    while (stateDir.length < 245) {
      stateDir = join(stateDir, "abcdefghij1234567890");
    }
    mkdirSync(stateDir, { recursive: true });
    const prep = prepareRun(stateDir, repo);
    try {
      writeFileSync(join(prep.work, "a.txt"), "v2\n");
      assert.throws(() => capture(prep.run, prep.before, prep.excluded, prep.ignoreRules, performance.now() - 10), DeadlineExceeded);
    } finally {
      removeRun(prep.run);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("R3-01 (win32): end-to-end loopback write-tool worker and public apply succeed at DS_STATE_DIR lengths 225, 248, and 260", { skip: process.platform !== "win32" }, async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-r301-"));
  const runCliAsync = (args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> =>
    new Promise((resolveProc) => {
      const child = spawn(process.execPath, [WORKER_CLI, ...args], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      child.stdout?.on("data", (c: Buffer) => outChunks.push(c));
      child.stderr?.on("data", (c: Buffer) => errChunks.push(c));
      child.once("close", (code) => {
        resolveProc({ status: code, stdout: Buffer.concat(outChunks).toString("utf8"), stderr: Buffer.concat(errChunks).toString("utf8") });
      });
    });
  let callNum = 0;
  let lastToolMsg = "";
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      callNum += 1;
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages?: Array<{ role?: string; content?: string }> };
      const toolMsg = (body.messages ?? []).find((m) => m.role === "tool");
      if (toolMsg && typeof toolMsg.content === "string") lastToolMsg = toolMsg.content;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (callNum % 2 === 1) {
        const tc = {
          choices: [{
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [{
                index: 0,
                id: `tc_${callNum}`,
                type: "function",
                function: { name: "write", arguments: JSON.stringify({ path: "note.txt", content: "updated\n" }) },
              }],
            },
            finish_reason: null,
          }],
        };
        res.write(`data: ${JSON.stringify(tc)}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } })}\n\n`);
      } else {
        const doneText = "### STATUS\nDONE\nUpdated note.txt.\n\n### CHANGES\n- note.txt: updated\n\n### VERIFICATION\nverified\n\n### NOT DONE\nnone\n\n### RISKS\nnone\n";
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: doneText }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } })}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  try {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const endpoint = `http://127.0.0.1:${addr.port}/v1`;
    const beforeHcwd = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("ds-hcwd-")));

    for (const targetLen of [225, 248, 260]) {
      lastToolMsg = "";
      const repo = join(base, `repo-${targetLen}`);
      initGitRepo(repo);
      writeFileSync(join(repo, "note.txt"), "one\n");
      execFileSync("git", ["add", "note.txt"], { cwd: repo, stdio: "ignore" });
      execFileSync("git", ["commit", "-q", "-m", "note"], { cwd: repo, stdio: "ignore" });

      let stateDir = join(base, `st-${targetLen}`);
      while (stateDir.length < targetLen) {
        const rem = targetLen - stateDir.length - 1;
        stateDir = join(stateDir, "w".repeat(Math.min(20, Math.max(1, rem))));
      }
      mkdirSync(stateDir, { recursive: true });
      assert.ok(stateDir.length >= targetLen);

      const env = { ...process.env, DS_STATE_DIR: stateDir, DS_CONTEXT_WINDOW: "131072", DS_MAX_OUTPUT_TOKENS: "4096" };
      const wRes = await runCliAsync(["worker", "--dir", repo, "--endpoint", endpoint, "--model", "m", "--json", "update note"], env);
      assert.equal(wRes.status, 0, `len=${targetLen}: ${wRes.stderr || wRes.stdout}`);
      const wJson = JSON.parse(wRes.stdout) as { outcome: string; run: string; changed_files: string[] };
      assert.equal(wJson.outcome, "CLEAN_RESULT");
      assert.match(lastToolMsg, /wrote note\.txt/);
      assert.deepEqual(wJson.changed_files, ["note.txt"]);

      const aRes = await runCliAsync(["apply", wJson.run], env);
      assert.equal(aRes.status, 0, `apply len=${targetLen}: ${aRes.stderr || aRes.stdout}`);
      assert.equal(readFileSync(join(repo, "note.txt"), "utf8"), "updated\n");
      const locksLeft = existsSync(join(stateDir, "locks")) ? readdirSync(join(stateDir, "locks")) : [];
      assert.deepEqual(locksLeft, []);
    }
    const afterHcwd = readdirSync(tmpdir()).filter((n) => n.startsWith("ds-hcwd-") && !beforeHcwd.has(n));
    assert.deepEqual(afterHcwd, []);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(base, { recursive: true, force: true });
  }
});

test("R3-03 (win32): long-path ignoredBy recomputes remaining timeout between git init and git check-ignore and cleans up ds-ign-*", { skip: process.platform !== "win32" }, () => {
  const req = createRequire(import.meta.url);
  const cpCjs = req("node:child_process") as typeof import("node:child_process");
  const origSpawnSync = cpCjs.spawnSync;
  const base = mkdtempSync(join(tmpdir(), "ds-r303-"));
  const beforeIgn = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("ds-ign-")));
  try {
    const repo = join(base, "repo");
    initGitRepo(repo);
    writeFileSync(join(repo, ".gitignore"), "*.tmp\n");
    execFileSync("git", ["add", ".gitignore"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-q", "-m", "ig"], { cwd: repo, stdio: "ignore" });
    let stateDir = join(base, "st");
    while (stateDir.length < 230) {
      stateDir = join(stateDir, "abcdefghij1234567890");
    }
    mkdirSync(stateDir, { recursive: true });
    const prep = prepareRun(stateDir, repo);
    writeFileSync(join(prep.work, "a.txt"), "v2\n");

    let initTimeout = -1;
    let checkIgnoreTimeout = -1;
    const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
    cpCjs.spawnSync = ((...sArgs: Parameters<typeof origSpawnSync>) => {
      const cmd = String(sArgs[0]);
      const argv = Array.isArray(sArgs[1]) ? sArgs[1].map(String) : [];
      const opts = (sArgs[2] ?? {}) as { cwd?: string; timeout?: number };
      const inIgn = typeof opts.cwd === "string" && opts.cwd.includes("ds-ign-");
      if (cmd === "git" && inIgn) {
        if (argv.includes("init")) {
          initTimeout = typeof opts.timeout === "number" ? opts.timeout : -1;
          Atomics.wait(sleepBuf, 0, 0, 1250);
        } else if (argv.includes("check-ignore")) {
          checkIgnoreTimeout = typeof opts.timeout === "number" ? opts.timeout : -1;
          Atomics.wait(sleepBuf, 0, 0, 1250);
          const err = new Error("ETIMEDOUT") as NodeJS.ErrnoException;
          err.code = "ETIMEDOUT";
          return { pid: 0, output: [null, Buffer.alloc(0), Buffer.alloc(0)], stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), status: null, signal: "SIGKILL", error: err };
        }
      }
      return Reflect.apply(origSpawnSync, cpCjs, sArgs);
    }) as typeof origSpawnSync;
    syncBuiltinESMExports();
    try {
      const deadlineMs = performance.now() + 2200;
      assert.throws(() => capture(prep.run, prep.before, prep.excluded, prep.ignoreRules, deadlineMs), DeadlineExceeded);
    } finally {
      cpCjs.spawnSync = origSpawnSync;
      syncBuiltinESMExports();
      removeRun(prep.run);
    }
    assert.ok(initTimeout > 0, `expected initTimeout > 0, got ${initTimeout}`);
    assert.ok(checkIgnoreTimeout > 0, `expected checkIgnoreTimeout > 0, got ${checkIgnoreTimeout}`);
    assert.ok(checkIgnoreTimeout < initTimeout - 500, `expected checkIgnoreTimeout (${checkIgnoreTimeout}) < initTimeout (${initTimeout}) - 500`);
    const afterIgn = readdirSync(tmpdir()).filter((n) => n.startsWith("ds-ign-") && !beforeIgn.has(n));
    assert.deepEqual(afterIgn, []);
  } finally {
    cpCjs.spawnSync = origSpawnSync;
    syncBuiltinESMExports();
    rmSync(base, { recursive: true, force: true });
  }
});

test("R8 (win32): long-cwd runFileToolInHands uses short spawn cwd with zero ds-hcwd dirs, ledgers, or exit listeners", { skip: process.platform !== "win32" }, async () => {
  const req = createRequire(import.meta.url);
  const cpCjs = req("node:child_process") as typeof import("node:child_process");
  const origSpawn = cpCjs.spawn;
  const origTemp = process.env.TEMP;
  const origTmp = process.env.TMP;
  const base = mkdtempSync(join(tmpdir(), "ds-r8-hcwd-"));
  const beforeHcwd = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("ds-hcwd-")));
  const beforeExit = process.listenerCount("exit");
  const makeDeep = (label: string, targetLen: number): string => {
    let dir = join(base, label);
    while (dir.length < targetLen) {
      const rem = targetLen - dir.length - 1;
      dir = join(dir, "d".repeat(Math.min(20, Math.max(1, rem))));
    }
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  const makeCtx = (rootDir: string) => ({
    role: "worker" as const,
    rootDir,
    cwd: rootDir,
    runDir: join(base, "run"),
    tmpDir: join(base, "tmp"),
    fakeHome: join(base, "home"),
    stateDir: join(base, "state"),
    sandbox: "off" as const,
    cancel: new AbortController().signal,
    redact: (s: string) => s,
  });
  mkdirSync(join(base, "run"), { recursive: true });
  mkdirSync(join(base, "tmp"), { recursive: true });
  mkdirSync(join(base, "home"), { recursive: true });
  mkdirSync(join(base, "state"), { recursive: true });
  const assertClean = (extraTemp?: string) => {
    const afterHcwd = readdirSync(tmpdir()).filter((n) => n.startsWith("ds-hcwd-") && !beforeHcwd.has(n));
    assert.deepEqual(afterHcwd, []);
    assert.equal(existsSync(join(tmpdir(), "win32-hcwd-pending")), false);
    assert.equal(existsSync(join(base, "state", "win32-hcwd-pending")), false);
    if (extraTemp && existsSync(extraTemp)) {
      const extraHcwd = readdirSync(extraTemp).filter((n) => n.startsWith("ds-hcwd-"));
      assert.deepEqual(extraHcwd, []);
      assert.equal(existsSync(join(extraTemp, "win32-hcwd-pending")), false);
    }
    assert.equal(process.listenerCount("exit"), beforeExit);
  };
  try {
    let deep260 = "";
    for (const targetLen of [239, 240, 260, 303]) {
      const dir = makeDeep(`w-${targetLen}`, targetLen);
      if (targetLen === 260) deep260 = dir;
      const res = await runFileToolInHands(makeCtx(dir), "write", { path: "f.txt", content: `v-${targetLen}` });
      assert.equal(res.ok, true, res.output);
      assert.equal(readFileSync(join(dir, "f.txt"), "utf8"), `v-${targetLen}`);
      assertClean();
    }

    const longTemp = makeDeep("long-temp", 265);
    const slashTemp = `${base.replace(/\\/g, "/")}/./sub-temp`;
    mkdirSync(join(base, "sub-temp"), { recursive: true });
    for (const customTemp of [longTemp, slashTemp]) {
      process.env.TEMP = customTemp;
      process.env.TMP = customTemp;
      const res = await runFileToolInHands(makeCtx(deep260), "write", { path: "t.txt", content: "ok" });
      assert.equal(res.ok, true, res.output);
      assert.equal(readFileSync(join(deep260, "t.txt"), "utf8"), "ok");
      assertClean(customTemp);
    }
    process.env.TEMP = origTemp;
    process.env.TMP = origTmp;

    cpCjs.spawn = ((_cmd: string, args?: readonly string[], opts?: unknown) =>
      Reflect.apply(origSpawn, cpCjs, [join(base, "no-such-exe.exe"), args, opts])
    ) as typeof origSpawn;
    syncBuiltinESMExports();
    try {
      const res = await runFileToolInHands(makeCtx(deep260), "write", { path: "enoent.txt", content: "x" });
      assert.equal(res.ok, false);
      assert.match(res.output, /hands spawn failed/i);
      assert.match(res.output, /ENOENT/);
    } finally {
      cpCjs.spawn = origSpawn;
      syncBuiltinESMExports();
    }
    assertClean();

    cpCjs.spawn = (() => {
      const err = new Error("spawn EIO") as NodeJS.ErrnoException;
      err.code = "EIO";
      throw err;
    }) as typeof origSpawn;
    syncBuiltinESMExports();
    try {
      const res = await runFileToolInHands(makeCtx(deep260), "write", { path: "eio.txt", content: "x" });
      assert.equal(res.ok, false);
      assert.match(res.output, /spawn EIO/);
    } finally {
      cpCjs.spawn = origSpawn;
      syncBuiltinESMExports();
    }
    assertClean();
  } finally {
    process.env.TEMP = origTemp;
    process.env.TMP = origTmp;
    cpCjs.spawn = origSpawn;
    syncBuiltinESMExports();
    rmSync(base, { recursive: true, force: true });
  }
});

test("R11 (win32): zero-table open-fd observer lock enforces mutual exclusion, handoff accuracy, error identity, and conservative GC", { skip: process.platform !== "win32" }, () => {
  const req = createRequire(import.meta.url);
  const fsCjs = req("node:fs") as typeof import("node:fs");
  const origMkdir = fsCjs.mkdirSync;
  const origOpen = fsCjs.openSync;
  const origWrite = fsCjs.writeFileSync;
  const origChmod = fsCjs.chmodSync;
  const origRename = fsCjs.renameSync;
  const origLstat = fsCjs.lstatSync;
  const origUnlink = fsCjs.unlinkSync;
  const base = mkdtempSync(join(tmpdir(), "ds-r11-lock-"));
  const restoreFs = () => {
    fsCjs.mkdirSync = origMkdir;
    fsCjs.openSync = origOpen;
    fsCjs.writeFileSync = origWrite;
    fsCjs.chmodSync = origChmod;
    fsCjs.renameSync = origRename;
    (fsCjs as unknown as { lstatSync: typeof origLstat }).lstatSync = origLstat;
    fsCjs.unlinkSync = origUnlink;
    syncBuiltinESMExports();
  };
  try {
    for (const targetLen of [120, 260]) {
      let stateDir = join(base, `st-${targetLen}`);
      while (stateDir.length < targetLen) {
        const rem = targetLen - stateDir.length - 1;
        stateDir = join(stateDir, "k".repeat(Math.min(20, Math.max(1, rem))));
      }
      mkdirSync(stateDir, { recursive: true });
      const key = `key-${targetLen}`;
      const locksDir = join(stateDir, "locks");
      const lockName = createHash("sha256").update(key).digest("hex");
      const lockDir = join(locksDir, lockName);
      const assertNoResidue = () => {
        assert.deepEqual(readdirSync(locksDir), []);
        assert.equal(existsSync(join(stateDir, "lock-epochs")), false);
        assert.equal(existsSync(join(stateDir, "lock-epochs.bin")), false);
        assert.equal(existsSync(join(stateDir, "lock-epochs.d")), false);
        assert.deepEqual(readdirSync(stateDir).filter((n) => n.startsWith(".lock-epochs-init-")), []);
      };

      const probeUnlock = lock(stateDir, key, "probe", [], "worker");
      assert.equal(existsSync(lockDir), true);
      probeUnlock();
      assertNoResidue();

      for (const code of ["EIO", "EPERM", "EACCES", "EBUSY"]) {
        for (const statMode of ["clear", "post-stat", "pre-stat"] as const) {
          const failure = Object.assign(new Error(`rename-${code}-${statMode}`), { code }) as NodeJS.ErrnoException;
          let injected = false;
          let renameHit = false;
          fsCjs.renameSync = ((...rArgs: Parameters<typeof origRename>) => {
            if (String(rArgs[1]).endsWith(lockName)) {
              injected = true;
              renameHit = true;
              throw failure;
            }
            return Reflect.apply(origRename, fsCjs, rArgs);
          }) as typeof origRename;
          if (statMode !== "clear") {
            (fsCjs as unknown as { lstatSync: typeof origLstat }).lstatSync = ((...lArgs: Parameters<typeof origLstat>) => {
              if (String(lArgs[0]).endsWith(lockName) && (statMode === "pre-stat" || renameHit)) {
                throw Object.assign(new Error("lstat-eacces"), { code: "EACCES" });
              }
              return Reflect.apply(origLstat, fsCjs, lArgs);
            }) as typeof origLstat;
          }
          syncBuiltinESMExports();
          let seen: unknown;
          try {
            lock(stateDir, key, "r703", [], "worker");
          } catch (err) {
            seen = err;
          } finally {
            restoreFs();
          }
          assert.equal(injected, true);
          assert.strictEqual(seen, failure);
          assertNoResidue();
          const u = lock(stateDir, key, "reacquire", [], "worker");
          u();
          assertNoResidue();
        }
      }

      const stageCases: Array<{ kind: "dir-chmod" | "pid-write" | "pid-chmod"; code: string }> = [
        { kind: "dir-chmod", code: "EPERM" },
        { kind: "pid-write", code: "ENOSPC" },
        { kind: "pid-write", code: "EPERM" },
        { kind: "pid-write", code: "EACCES" },
        { kind: "pid-chmod", code: "EACCES" },
      ];
      for (const c of stageCases) {
        const failure = Object.assign(new Error(`${c.kind}-${c.code}`), { code: c.code }) as NodeJS.ErrnoException;
        let injected = false;
        if (c.kind === "pid-write") {
          fsCjs.writeFileSync = ((...wArgs: Parameters<typeof origWrite>) => {
            const p = String(wArgs[0]);
            if (!injected && p.includes(".new-") && p.endsWith("pid")) {
              injected = true;
              throw failure;
            }
            return Reflect.apply(origWrite, fsCjs, wArgs);
          }) as typeof origWrite;
        } else {
          fsCjs.chmodSync = ((...chArgs: Parameters<typeof origChmod>) => {
            const p = String(chArgs[0]);
            const match = c.kind === "dir-chmod" ? p.includes(".new-") && !p.endsWith("pid") : p.includes(".new-") && p.endsWith("pid");
            if (!injected && match) {
              injected = true;
              throw failure;
            }
            return Reflect.apply(origChmod, fsCjs, chArgs);
          }) as typeof origChmod;
        }
        syncBuiltinESMExports();
        let seen: unknown;
        try {
          lock(stateDir, key, "stage-fail", [], "worker");
        } catch (err) {
          seen = err;
        } finally {
          restoreFs();
        }
        assert.equal(injected, true);
        assert.strictEqual(seen, failure);
        assertNoResidue();
      }

      {
        let uSucc: (() => void) | null = null;
        let succIno = 0n;
        let succPid = "";
        let paused = false;
        fsCjs.renameSync = ((...rArgs: Parameters<typeof origRename>) => {
          if (!paused && String(rArgs[1]).endsWith(lockName)) {
            paused = true;
            restoreFs();
            uSucc = lock(stateDir, key, "r901-successor", [], "worker");
            succIno = lstatSync(lockDir, { bigint: true }).ino;
            succPid = readFileSync(join(lockDir, "pid"), "utf8");
            return Reflect.apply(origRename, fsCjs, rArgs);
          }
          return Reflect.apply(origRename, fsCjs, rArgs);
        }) as typeof origRename;
        syncBuiltinESMExports();
        try {
          assert.throws(() => lock(stateDir, key, "r901-paused", [], "worker"), LockHeldError);
          assert.equal(lstatSync(lockDir, { bigint: true }).ino, succIno);
          assert.equal(readFileSync(join(lockDir, "pid"), "utf8"), succPid);
        } finally {
          restoreFs();
          (uSucc as (() => void) | null)?.();
        }
        assert.equal(paused, true);
        assertNoResidue();
      }

      {
        let stagingObserved = false;
        fsCjs.writeFileSync = ((...wArgs: Parameters<typeof origWrite>) => {
          const p = String(wArgs[0]);
          if (!stagingObserved && p.includes(".new-") && p.endsWith("pid")) {
            stagingObserved = true;
            assert.equal(existsSync(lockDir), false);
            assert.equal(inspectLock(stateDir, key).held, false);
          }
          return Reflect.apply(origWrite, fsCjs, wArgs);
        }) as typeof origWrite;
        syncBuiltinESMExports();
        const u = lock(stateDir, key, "r906-inspect", [], "worker");
        restoreFs();
        try {
          assert.equal(stagingObserved, true);
          const info = inspectLock(stateDir, key);
          assert.equal(info.held, true);
          assert.equal(info.pid, process.pid);
        } finally {
          u();
        }
        assertNoResidue();
      }

      {
        const u1 = lock(stateDir, key, "holder", [], "worker");
        const ownerIno = lstatSync(lockDir, { bigint: true }).ino;
        const ownerPidBytes = readFileSync(join(lockDir, "pid"), "utf8");
        try {
          assert.throws(() => lock(stateDir, key, "contender", [], "worker"), LockHeldError);
          assert.equal(lstatSync(lockDir, { bigint: true }).ino, ownerIno);
          assert.equal(readFileSync(join(lockDir, "pid"), "utf8"), ownerPidBytes);
        } finally {
          u1();
        }
        assertNoResidue();

        const u2 = lock(stateDir, key, "handoff-present", [], "worker");
        let u2Next: (() => void) | null = null;
        let u2Ino = 0n;
        let u2PidBytes = "";
        let released = false;
        fsCjs.renameSync = ((...rArgs: Parameters<typeof origRename>) => {
          const dst = String(rArgs[1]);
          try {
            return Reflect.apply(origRename, fsCjs, rArgs);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (!released && dst.endsWith(lockName) && (code === "EPERM" || code === "EEXIST" || code === "ENOTEMPTY" || code === "EACCES")) {
              released = true;
              restoreFs();
              u2();
              for (let extra = 0; extra < 10; extra += 1) {
                const ux = lock(stateDir, `r1103-extra-${extra}`, "extra", [], "worker");
                ux();
              }
              u2Next = lock(stateDir, key, "handoff-successor", [], "worker");
              u2Ino = lstatSync(lockDir, { bigint: true }).ino;
              u2PidBytes = readFileSync(join(lockDir, "pid"), "utf8");
            }
            throw err;
          }
        }) as typeof origRename;
        syncBuiltinESMExports();
        try {
          assert.throws(() => lock(stateDir, key, "contender", [], "worker"), LockHeldError);
          assert.equal(lstatSync(lockDir, { bigint: true }).ino, u2Ino);
          assert.equal(readFileSync(join(lockDir, "pid"), "utf8"), u2PidBytes);
        } finally {
          restoreFs();
          (u2Next as (() => void) | null)?.();
        }
        assert.equal(released, true);
        assertNoResidue();

        let u3: (() => void) | null = null;
        let u3Ino = 0n;
        let u3PidBytes = "";
        let injected = false;
        fsCjs.renameSync = ((...rArgs: Parameters<typeof origRename>) => {
          if (!injected && String(rArgs[1]).endsWith(lockName)) {
            injected = true;
            restoreFs();
            u3 = lock(stateDir, key, "handoff-absent", [], "worker");
            u3Ino = lstatSync(lockDir, { bigint: true }).ino;
            u3PidBytes = readFileSync(join(lockDir, "pid"), "utf8");
            throw Object.assign(new Error("EPERM"), { code: "EPERM" });
          }
          return Reflect.apply(origRename, fsCjs, rArgs);
        }) as typeof origRename;
        syncBuiltinESMExports();
        try {
          assert.throws(() => lock(stateDir, key, "contender", [], "worker"), LockHeldError);
          assert.equal(lstatSync(lockDir, { bigint: true }).ino, u3Ino);
          assert.equal(readFileSync(join(lockDir, "pid"), "utf8"), u3PidBytes);
        } finally {
          restoreFs();
          (u3 as (() => void) | null)?.();
        }
        assertNoResidue();
      }

      {
        const otherKey = `other-${targetLen}`;
        for (const code of ["EPERM", "EBUSY", "EACCES", "EIO"]) {
          const fault = Object.assign(new Error(`r1004-${code}`), { code }) as NodeJS.ErrnoException;
          let hookHits = 0;
          fsCjs.renameSync = ((...rArgs: Parameters<typeof origRename>) => {
            if (String(rArgs[1]).endsWith(lockName)) {
              hookHits += 1;
              if (hookHits === 1) {
                const saved = fsCjs.renameSync;
                fsCjs.renameSync = origRename;
                syncBuiltinESMExports();
                const uOther = lock(stateDir, otherKey, "unrelated", [], "worker");
                uOther();
                fsCjs.renameSync = saved;
                syncBuiltinESMExports();
              }
              throw fault;
            }
            return Reflect.apply(origRename, fsCjs, rArgs);
          }) as typeof origRename;
          syncBuiltinESMExports();
          let seen: unknown;
          try {
            lock(stateDir, key, "r1004", [], "worker");
          } catch (e) {
            seen = e;
          } finally {
            restoreFs();
          }
          assert.ok(hookHits >= 1);
          assert.strictEqual(seen, fault);
          assertNoResidue();
        }
      }

      {
        let unlinkFails = 1;
        const warnings1: string[] = [];
        fsCjs.unlinkSync = ((...uArgs: Parameters<typeof origUnlink>) => {
          if (unlinkFails > 0 && String(uArgs[0]).includes(".obs-")) {
            unlinkFails -= 1;
            throw Object.assign(new Error("obs-ebusy"), { code: "EBUSY" });
          }
          return Reflect.apply(origUnlink, fsCjs, uArgs);
        }) as typeof origUnlink;
        syncBuiltinESMExports();
        try {
          const u = lock(stateDir, key, "obs-transient", warnings1, "worker");
          u();
        } finally {
          restoreFs();
        }
        assert.deepEqual(warnings1, []);
        assertNoResidue();

        const warnings2: string[] = [];
        fsCjs.unlinkSync = ((...uArgs: Parameters<typeof origUnlink>) => {
          if (String(uArgs[0]).includes(".obs-")) {
            throw Object.assign(new Error("obs-ebusy-persist"), { code: "EBUSY" });
          }
          return Reflect.apply(origUnlink, fsCjs, uArgs);
        }) as typeof origUnlink;
        syncBuiltinESMExports();
        try {
          const u = lock(stateDir, key, "obs-persist", warnings2, "worker");
          u();
        } finally {
          restoreFs();
        }
        assert.ok(warnings2.length > 0);
        const doneFiles = readdirSync(locksDir).filter((n) => n.startsWith(".obs-done-"));
        assert.equal(doneFiles.length, 1);
        const old = new Date(Date.now() - 30 * 86_400_000);
        utimesSync(join(locksDir, doneFiles[0]!), old, old);
        const dryDone = runGc(stateDir, { olderThanMs: 0, dryRun: true, includeUnapplied: true });
        assert.equal(dryDone.deleted.some((e) => e.name === doneFiles[0]), true);
        const realDone = runGc(stateDir, { olderThanMs: 0, dryRun: false, includeUnapplied: true });
        assert.equal(realDone.errors.length, 0);
        assertNoResidue();
      }

      {
        const old = new Date(Date.now() - 30 * 86_400_000);
        const liveObs = join(locksDir, `.obs-${lockName}-${process.pid}-aabbccdd`);
        const deadObs = join(locksDir, `.obs-${lockName}-99999999-aabbccdd`);
        writeFileSync(liveObs, "");
        writeFileSync(deadObs, "1");
        utimesSync(liveObs, old, old);
        utimesSync(deadObs, old, old);
        const dry = runGc(stateDir, { olderThanMs: 0, dryRun: true, includeUnapplied: true });
        assert.equal(dry.deleted.some((e) => e.name.includes("99999999")), true);
        assert.equal(dry.deleted.some((e) => e.name.includes(`-${process.pid}-`)), false);
        const real = runGc(stateDir, { olderThanMs: 0, dryRun: false, includeUnapplied: true });
        assert.equal(real.errors.length, 0);
        assert.equal(existsSync(liveObs), true);
        assert.equal(existsSync(deadObs), false);
        rmSync(liveObs, { force: true });
        assertNoResidue();
      }

      {
        const old = new Date(Date.now() - 30 * 86_400_000);
        const mkAged = (name: string, files: Record<string, string>) => {
          const d = join(locksDir, name);
          mkdirSync(d, { recursive: true });
          for (const [fn, body] of Object.entries(files)) writeFileSync(join(d, fn), body);
          utimesSync(d, old, old);
          return d;
        };
        const canonical = mkAged(lockName, { "keep.txt": "preserve" });
        const emptyBreak = mkAged(`${lockName}.break`, {});
        const liveBreak = mkAged(`${createHash("sha256").update("lb").digest("hex")}.break`, { pid: `${process.pid} live worker\n` });
        const zeroBreak = mkAged(`${createHash("sha256").update("zb").digest("hex")}.break`, { pid: "" });
        const deadBreak = mkAged(`${createHash("sha256").update("db").digest("hex")}.break`, { pid: "99999999 dead worker\n" });
        const liveNew = mkAged(`.new-${process.pid}-111111`, {});
        const liveNewZero = mkAged(`.new-${process.pid}-222222`, { pid: "" });
        const newEmpty = mkAged(".new-99999999-333333", {});
        const newZero = mkAged(".new-99999999-444444", { pid: "" });
        const releaseEmpty = mkAged(`${lockName}.release-99999999-555555`, {});
        const newKeep = mkAged(".new-99999999-666666", { "keep.txt": "preserve" });
        const releaseKeep = mkAged(`${lockName}.release-99999999-777777`, { "keep.txt": "preserve" });
        const newPidKeep = mkAged(".new-99999999-888888", { pid: "99999999 dead worker\n", "keep.txt": "preserve" });
        const releasePidKeep = mkAged(`${lockName}.release-99999999-999999`, { pid: "99999999 dead worker\n", "keep.txt": "preserve" });

        assert.throws(() => lock(stateDir, key, "r905-canonical", [], "worker"), LockHeldError);
        const dry = runGc(stateDir, { olderThanMs: 0, dryRun: true, includeUnapplied: true });
        const real = runGc(stateDir, { olderThanMs: 0, dryRun: false, includeUnapplied: true });
        assert.equal(real.errors.length, 0);
        assert.deepEqual(dry.deleted.map((e) => e.name).sort(), real.deleted.map((e) => e.name).sort());
        for (const gone of [deadBreak, newEmpty, newZero, releaseEmpty]) assert.equal(existsSync(gone), false);
        for (const kept of [canonical, emptyBreak, liveBreak, zeroBreak, liveNew, liveNewZero, newKeep, releaseKeep, newPidKeep, releasePidKeep]) {
          assert.equal(existsSync(kept), true);
        }
        for (const withKeep of [canonical, newKeep, releaseKeep, newPidKeep, releasePidKeep]) {
          assert.equal(readFileSync(join(withKeep, "keep.txt"), "utf8"), "preserve");
        }
        for (const kept of [canonical, emptyBreak, liveBreak, zeroBreak, liveNew, liveNewZero, newKeep, releaseKeep, newPidKeep, releasePidKeep]) {
          rmSync(kept, { recursive: true, force: true });
        }
        assertNoResidue();
      }

      {
        const preDir = join(locksDir, `.new-${process.pid}-preexist`);
        mkdirSync(preDir, { recursive: true });
        writeFileSync(join(preDir, "keep.txt"), "pre");
        const eexist = Object.assign(new Error("EEXIST"), { code: "EEXIST" }) as NodeJS.ErrnoException;
        const eacces = Object.assign(new Error("EACCES"), { code: "EACCES" }) as NodeJS.ErrnoException;
        for (const err of [eexist, eacces]) {
          fsCjs.mkdirSync = ((...mArgs: Parameters<typeof origMkdir>) => {
            if (String(mArgs[0]).includes(".new-")) throw err;
            return Reflect.apply(origMkdir, fsCjs, mArgs);
          }) as typeof origMkdir;
          syncBuiltinESMExports();
          const w: string[] = [];
          try {
            assert.throws(() => lock(stateDir, key, "r1105-mkdir", w, "worker"));
          } finally {
            restoreFs();
          }
          assert.deepEqual(w, []);
          assert.equal(readFileSync(join(preDir, "keep.txt"), "utf8"), "pre");
        }
        rmSync(preDir, { recursive: true, force: true });

        const preObs = join(locksDir, `.obs-${lockName}-${process.pid}-preexist`);
        writeFileSync(preObs, "sentinel");
        for (const err of [eexist, eacces]) {
          fsCjs.openSync = ((...oArgs: Parameters<typeof origOpen>) => {
            if (String(oArgs[0]).includes(".obs-") && oArgs[1] === "wx") throw err;
            return Reflect.apply(origOpen, fsCjs, oArgs);
          }) as typeof origOpen;
          syncBuiltinESMExports();
          const w: string[] = [];
          try {
            assert.throws(() => lock(stateDir, key, "r1105-obs", w, "worker"));
          } finally {
            restoreFs();
          }
          assert.deepEqual(w, []);
          assert.equal(readFileSync(preObs, "utf8"), "sentinel");
        }
        rmSync(preObs, { force: true });
        assertNoResidue();
      }
    }
  } finally {
    restoreFs();
    rmSync(base, { recursive: true, force: true });
  }
});
