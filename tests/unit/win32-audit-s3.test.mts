import "./isolated-env.mts";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { LockHeldError, applyNamed, lock, readLifecycle, writeLifecycle } from "../../src/apply.mts";
import { capture } from "../../src/capture.mts";
import { pathsOverlap } from "../../src/config.mts";
import { classifyDetachedRunPsArgs, matchesDetachedRunArgs } from "../../src/detach-process.mts";
import { runGc } from "../../src/gc.mts";
import { runFileToolInHands, sweepPendingShortCwdAliases } from "../../src/hands.mts";
import { isAbsCleanPath, isInvalidWin32Segment } from "../../src/io.mts";
import { prepareRun, removeRun } from "../../src/isolated-copy.mts";
import { DeadlineExceeded } from "../../src/process-watchdog.mts";
import { resolveContainedPath } from "../../src/tools.mts";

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

test("R3-02 (win32): claim cleans up staging .new-* dir on ENOSPC during pid write at 120 and 260 and allows immediate reacquisition", { skip: process.platform !== "win32" }, () => {
  const req = createRequire(import.meta.url);
  const fsCjs = req("node:fs") as typeof import("node:fs");
  const origWrite = fsCjs.writeFileSync;
  const base = mkdtempSync(join(tmpdir(), "ds-r302-"));
  try {
    for (const targetLen of [120, 260]) {
      let stateDir = join(base, `st-${targetLen}`);
      while (stateDir.length < targetLen) {
        const rem = targetLen - stateDir.length - 1;
        stateDir = join(stateDir, "k".repeat(Math.min(20, Math.max(1, rem))));
      }
      mkdirSync(stateDir, { recursive: true });
      let injected = false;
      fsCjs.writeFileSync = ((...wArgs: Parameters<typeof origWrite>) => {
        const p = String(wArgs[0]);
        if (!injected && p.includes(".new-") && p.endsWith("pid")) {
          injected = true;
          const err = new Error("ENOSPC: no space left on device") as NodeJS.ErrnoException;
          err.code = "ENOSPC";
          throw err;
        }
        return Reflect.apply(origWrite, fsCjs, wArgs);
      }) as typeof origWrite;
      syncBuiltinESMExports();
      try {
        assert.throws(() => lock(stateDir, `key-${targetLen}`, "test", [], "worker"), /ENOSPC/);
      } finally {
        fsCjs.writeFileSync = origWrite;
        syncBuiltinESMExports();
      }
      assert.equal(injected, true);
      const orphans = readdirSync(join(stateDir, "locks")).filter((n) => n.startsWith(".new-"));
      assert.deepEqual(orphans, []);
      const unlock = lock(stateDir, `key-${targetLen}`, "test", [], "worker");
      unlock();
    }
  } finally {
    fsCjs.writeFileSync = origWrite;
    syncBuiltinESMExports();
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

test("R4-01 (win32): runFileToolInHands cleans up ds-hcwd-* alias and parent after transient EBUSY and real holder release", { skip: process.platform !== "win32" }, async () => {
  const fsCjs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const origRmdir = fsCjs.rmdirSync;
  const base = mkdtempSync(join(tmpdir(), "ds-r401-"));
  let heldParent = "";
  let spawned = false;
  let holderChild: ReturnType<typeof spawn> | null = null;
  try {
    let deepCwd = join(base, "cwd");
    while (deepCwd.length < 250) {
      deepCwd = join(deepCwd, "deepsegment1234567890");
    }
    mkdirSync(deepCwd, { recursive: true });
    writeFileSync(join(deepCwd, "note.txt"), "hello-r401\n");
    const runDir = join(base, "run");
    const tmpDir = join(base, "tmp");
    const fakeHome = join(base, "home");
    const stateDir = join(base, "st");
    for (const dir of [runDir, tmpDir, fakeHome, stateDir]) {
      mkdirSync(dir, { recursive: true });
    }
    const makeCtx = () => ({
      role: "worker" as const,
      rootDir: deepCwd,
      cwd: deepCwd,
      runDir,
      tmpDir,
      fakeHome,
      stateDir,
      sandbox: "off" as const,
      cancel: new AbortController().signal,
      redact: (s: string) => s,
    });

    for (const target of ["alias", "parent"] as const) {
      for (const outcome of ["success", "error"] as const) {
        const before = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("ds-hcwd-")));
        let injected = false;
        fsCjs.rmdirSync = ((...rArgs: Parameters<typeof origRmdir>) => {
          const p = String(rArgs[0]);
          if (!injected && p.includes("ds-hcwd-") && (target === "alias" ? basename(p) === "c" : basename(p).startsWith("ds-hcwd-"))) {
            injected = true;
            throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
          }
          return Reflect.apply(origRmdir, fsCjs, rArgs);
        }) as typeof origRmdir;
        syncBuiltinESMExports();
        const res = await runFileToolInHands(makeCtx(), "read", { path: outcome === "success" ? "note.txt" : "missing-r401.txt" });
        fsCjs.rmdirSync = origRmdir;
        syncBuiltinESMExports();
        assert.equal(injected, true);
        if (outcome === "success") {
          assert.equal(res.ok, true);
          assert.ok(res.output.includes("hello-r401"));
        } else {
          assert.equal(res.ok, false);
        }
        const leaked = readdirSync(tmpdir()).filter((n) => n.startsWith("ds-hcwd-") && !before.has(n));
        assert.deepEqual(leaked, []);
      }
    }

    fsCjs.rmdirSync = ((...rArgs: Parameters<typeof origRmdir>) => {
      const p = String(rArgs[0]);
      if (!spawned && basename(p).startsWith("ds-hcwd-")) {
        spawned = true;
        heldParent = p;
        holderChild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 400)"], { cwd: heldParent, windowsHide: true, stdio: "ignore" });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
      }
      return Reflect.apply(origRmdir, fsCjs, rArgs);
    }) as typeof origRmdir;
    syncBuiltinESMExports();
    const holdRes = await runFileToolInHands(makeCtx(), "read", { path: "note.txt" });
    fsCjs.rmdirSync = origRmdir;
    syncBuiltinESMExports();
    assert.equal(spawned, true);
    assert.equal(holdRes.ok, true);
    assert.ok(holdRes.output.includes("hello-r401"));
    const deadline = Date.now() + 4000;
    while (existsSync(heldParent) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(existsSync(heldParent), false);
  } finally {
    fsCjs.rmdirSync = origRmdir;
    syncBuiltinESMExports();
    if (holderChild !== null) {
      try { (holderChild as ReturnType<typeof spawn>).kill("SIGKILL"); } catch {}
    }
    rmSync(base, { recursive: true, force: true });
  }
});

test("R4-02 (win32): lock rethrows exact Windows renameSync error on empty lock dir while preserving LockHeldError on held locks", { skip: process.platform !== "win32" }, () => {
  const base = mkdtempSync(join(tmpdir(), "ds-r402-"));
  const fsCjs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const origRename = fsCjs.renameSync;
  try {
    for (const targetLen of [120, 260]) {
      let stateDir = join(base, `st-${targetLen}`);
      while (stateDir.length < targetLen) {
        const rem = targetLen - stateDir.length - 1;
        stateDir = join(stateDir, "r".repeat(Math.min(20, Math.max(1, rem))));
      }
      mkdirSync(stateDir, { recursive: true });
      for (const code of ["EIO", "EBUSY", "EACCES", "EPERM"] as const) {
        const failure = Object.assign(new Error(`injected ${code}`), { code }) as NodeJS.ErrnoException;
        fsCjs.renameSync = ((...rArgs: Parameters<typeof origRename>) => {
          if (String(rArgs[0]).includes(".new-")) throw failure;
          return Reflect.apply(origRename, fsCjs, rArgs);
        }) as typeof origRename;
        syncBuiltinESMExports();
        let seen: unknown = null;
        try {
          lock(stateDir, `empty-${targetLen}-${code}`, "test", [], "worker");
        } catch (e) {
          seen = e;
        } finally {
          fsCjs.renameSync = origRename;
          syncBuiltinESMExports();
        }
        assert.equal(seen, failure);
        assert.deepEqual(readdirSync(join(stateDir, "locks")).filter((n) => n.startsWith(".new-")), []);
        const unlock = lock(stateDir, `empty-${targetLen}-${code}`, "test", [], "worker");
        unlock();
      }
      const key = `held-${targetLen}`;
      const unlockHeld = lock(stateDir, key, "holder", [], "worker");
      try {
        const entry = readdirSync(join(stateDir, "locks")).find((n) => !n.startsWith(".new-"));
        assert.ok(entry !== undefined);
        const lockPath = join(stateDir, "locks", entry);
        const origIno = lstatSync(lockPath, { bigint: true }).ino;
        const origPid = readFileSync(join(lockPath, "pid"), "utf8");
        for (const mode of ["normal", "EACCES", "EPERM", "EBUSY", "ENOTEMPTY", "EIO"] as const) {
          if (mode !== "normal") {
            fsCjs.renameSync = ((...rArgs: Parameters<typeof origRename>) => {
              if (String(rArgs[0]).includes(".new-")) throw Object.assign(new Error(`held ${mode}`), { code: mode });
              return Reflect.apply(origRename, fsCjs, rArgs);
            }) as typeof origRename;
            syncBuiltinESMExports();
          }
          let seen: unknown = null;
          try {
            lock(stateDir, key, "contender", [], "worker");
          } catch (e) {
            seen = e;
          } finally {
            fsCjs.renameSync = origRename;
            syncBuiltinESMExports();
          }
          if (mode === "EIO") {
            assert.equal((seen as NodeJS.ErrnoException)?.code, "EIO");
            assert.ok(!(seen instanceof LockHeldError));
          } else {
            assert.ok(seen instanceof LockHeldError);
          }
          assert.equal(lstatSync(lockPath, { bigint: true }).ino, origIno);
          assert.equal(readFileSync(join(lockPath, "pid"), "utf8"), origPid);
          assert.deepEqual(readdirSync(join(stateDir, "locks")).filter((n) => n.startsWith(".new-")), []);
        }
      } finally {
        unlockHeld();
      }
    }
  } finally {
    fsCjs.renameSync = origRename;
    syncBuiltinESMExports();
    rmSync(base, { recursive: true, force: true });
  }
});

test("R5-01 (win32): lock handoff releasing right after Windows EPERM rename throws LockHeldError while empty-dir EPERM rethrows exact error", { skip: process.platform !== "win32" }, () => {
  const base = mkdtempSync(join(tmpdir(), "ds-r501-"));
  const st = join(base, "st");
  mkdirSync(st, { recursive: true });
  const fsCjs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const origRename = fsCjs.renameSync;
  try {
    let owner: (() => void) | null = lock(st, "handoff-key", "owner", [], "worker");
    let inside = false;
    const heldAtRename: boolean[] = [];
    const nativeCodes: string[] = [];
    fsCjs.renameSync = ((...rArgs: Parameters<typeof origRename>) => {
      const from = rArgs[0];
      const to = rArgs[1];
      if (inside || !basename(String(from)).startsWith(".new-")) return Reflect.apply(origRename, fsCjs, rArgs);
      inside = true;
      try {
        const heldOwner: () => void = owner ?? lock(st, "handoff-key", "new-owner", [], "worker");
        if (owner === null) owner = heldOwner;
        heldAtRename.push(existsSync(join(String(to), "pid")));
        try {
          return Reflect.apply(origRename, fsCjs, rArgs);
        } catch (e) {
          nativeCodes.push((e as NodeJS.ErrnoException).code ?? "");
          heldOwner();
          owner = null;
          throw e;
        }
      } finally {
        inside = false;
      }
    }) as typeof origRename;
    syncBuiltinESMExports();
    let caught: unknown = null;
    try {
      lock(st, "handoff-key", "contender", [], "worker")();
    } catch (e) {
      caught = e;
    } finally {
      fsCjs.renameSync = origRename;
      syncBuiltinESMExports();
      owner?.();
    }
    assert.ok(heldAtRename.length === 2 && heldAtRename.every(Boolean));
    assert.ok(caught instanceof LockHeldError);
    assert.equal(readdirSync(join(st, "locks")).length, 0);

    const failure = Object.assign(new Error("empty EPERM"), { code: "EPERM" }) as NodeJS.ErrnoException;
    fsCjs.renameSync = ((...rArgs: Parameters<typeof origRename>) => {
      if (basename(String(rArgs[0])).startsWith(".new-")) throw failure;
      return Reflect.apply(origRename, fsCjs, rArgs);
    }) as typeof origRename;
    syncBuiltinESMExports();
    let seen: unknown = null;
    try {
      lock(st, "empty-eperm", "contender", [], "worker")();
    } catch (e) {
      seen = e;
    } finally {
      fsCjs.renameSync = origRename;
      syncBuiltinESMExports();
    }
    assert.equal(seen, failure);
    assert.equal(readdirSync(join(st, "locks")).length, 0);
  } finally {
    fsCjs.renameSync = origRename;
    syncBuiltinESMExports();
    rmSync(base, { recursive: true, force: true });
  }
});

test("R5-02 (win32): 12 consecutive deferred EBUSY short-cwd cleanups return exit listeners to baseline with zero warnings", { skip: process.platform !== "win32" }, async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-r502-"));
  let deepCwd = join(base, "cwd");
  while (deepCwd.length < 250) {
    deepCwd = join(deepCwd, "deepsegment1234567890");
  }
  mkdirSync(deepCwd, { recursive: true });
  const runDir = join(base, "run");
  const tmpDir = join(base, "tmp");
  const fakeHome = join(base, "home");
  const stateDir = join(base, "st");
  for (const dir of [runDir, tmpDir, fakeHome, stateDir]) {
    mkdirSync(dir, { recursive: true });
  }
  const ctx = {
    role: "worker" as const,
    rootDir: deepCwd,
    cwd: deepCwd,
    runDir,
    tmpDir,
    fakeHome,
    stateDir,
    sandbox: "off" as const,
    cancel: new AbortController().signal,
    redact: (s: string) => s,
  };
  const fsCjs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const origRmdir = fsCjs.rmdirSync;
  const baseExitListeners = process.listenerCount("exit");
  const beforeHcwd = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("ds-hcwd-")));
  const warnings: string[] = [];
  const onWarn = (w: Error) => {
    warnings.push(w.name);
  };
  process.on("warning", onWarn);
  let attempts = 0;
  fsCjs.rmdirSync = ((...rArgs: Parameters<typeof origRmdir>) => {
    if (basename(String(rArgs[0])).startsWith("ds-hcwd-") && ++attempts <= 6) {
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    }
    return Reflect.apply(origRmdir, fsCjs, rArgs);
  }) as typeof origRmdir;
  syncBuiltinESMExports();
  try {
    for (let i = 1; i <= 12; i += 1) {
      attempts = 0;
      const res = await runFileToolInHands(ctx, "write", { path: "x.txt", content: String(i) });
      assert.equal(res.ok, true);
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const leaked = readdirSync(tmpdir()).filter((n) => n.startsWith("ds-hcwd-") && !beforeHcwd.has(n));
        if (leaked.length === 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    assert.deepEqual(readdirSync(tmpdir()).filter((n) => n.startsWith("ds-hcwd-") && !beforeHcwd.has(n)), []);
    assert.equal(process.listenerCount("exit") - baseExitListeners, 0);
    assert.deepEqual(warnings.filter((w) => w === "MaxListenersExceededWarning"), []);
  } finally {
    process.off("warning", onWarn);
    fsCjs.rmdirSync = origRmdir;
    syncBuiltinESMExports();
    rmSync(base, { recursive: true, force: true });
  }
});

test("R5-03 (win32): sweepPendingShortCwdAliases cleans up persisted ds-hcwd-* ledger and retires replacement junctions", { skip: process.platform !== "win32" }, () => {
  const base = mkdtempSync(join(tmpdir(), "ds-r503-"));
  const stateDir = join(base, "state");
  const targetDir = join(base, "target");
  const otherDir = join(base, "other");
  let shortTmpA = "";
  let shortTmpB = "";
  let shortLinkA = "";
  let shortLinkB = "";
  try {
    for (const dir of [stateDir, targetDir, otherDir]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(join(otherDir, "stay.txt"), "untouched");
    const pendingDir = join(stateDir, "win32-hcwd-pending");
    mkdirSync(pendingDir, { recursive: true });

    shortTmpA = mkdtempSync(join(tmpdir(), "ds-hcwd-"));
    shortLinkA = join(shortTmpA, "c");
    symlinkSync(targetDir, shortLinkA, "junction");
    const pStA = lstatSync(shortTmpA, { bigint: true });
    const lStA = lstatSync(shortLinkA, { bigint: true });
    const lTargetA = readlinkSync(shortLinkA);
    writeFileSync(join(pendingDir, `${basename(shortTmpA)}.json`), JSON.stringify({
      shortTmp: shortTmpA,
      shortLink: shortLinkA,
      parentDev: pStA.dev.toString(),
      parentIno: pStA.ino.toString(),
      linkDev: lStA.dev.toString(),
      linkIno: lStA.ino.toString(),
      linkTarget: lTargetA,
      ownerPid: process.pid,
      createdAt: Date.now(),
    }));

    shortTmpB = mkdtempSync(join(tmpdir(), "ds-hcwd-"));
    shortLinkB = join(shortTmpB, "c");
    symlinkSync(targetDir, shortLinkB, "junction");
    const pStB = lstatSync(shortTmpB, { bigint: true });
    const lStB = lstatSync(shortLinkB, { bigint: true });
    const lTargetB = readlinkSync(shortLinkB);
    writeFileSync(join(pendingDir, `${basename(shortTmpB)}.json`), JSON.stringify({
      shortTmp: shortTmpB,
      shortLink: shortLinkB,
      parentDev: pStB.dev.toString(),
      parentIno: pStB.ino.toString(),
      linkDev: lStB.dev.toString(),
      linkIno: lStB.ino.toString(),
      linkTarget: lTargetB,
      ownerPid: process.pid,
      createdAt: Date.now(),
    }));
    rmdirSync(shortLinkB);
    symlinkSync(otherDir, shortLinkB, "junction");

    const removed = sweepPendingShortCwdAliases(stateDir);
    assert.equal(removed, 1);
    assert.equal(existsSync(shortTmpA), false);
    assert.equal(existsSync(shortLinkB), true);
    assert.equal(existsSync(shortTmpB), true);
    assert.equal(readFileSync(join(otherDir, "stay.txt"), "utf8"), "untouched");
    assert.equal(existsSync(pendingDir), false);
  } finally {
    if (shortLinkB !== "" && existsSync(shortLinkB)) rmdirSync(shortLinkB);
    if (shortTmpB !== "" && existsSync(shortTmpB)) rmdirSync(shortTmpB);
    if (shortLinkA !== "" && existsSync(shortLinkA)) rmdirSync(shortLinkA);
    if (shortTmpA !== "" && existsSync(shortTmpA)) rmdirSync(shortTmpA);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R5-04 (win32): deferred cleanup removes original junction but retires replacement junction and ordinary dir without deleting them", { skip: process.platform !== "win32" }, async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-r504-"));
  let deepCwd = join(base, "cwd");
  while (deepCwd.length < 250) {
    deepCwd = join(deepCwd, "deepsegment1234567890");
  }
  const otherDir = join(base, "other");
  const runDir = join(base, "run");
  const tmpDir = join(base, "tmp");
  const fakeHome = join(base, "home");
  const stateDir = join(base, "st");
  const ctx = {
    role: "worker" as const,
    rootDir: deepCwd,
    cwd: deepCwd,
    runDir,
    tmpDir,
    fakeHome,
    stateDir,
    sandbox: "off" as const,
    cancel: new AbortController().signal,
    redact: (s: string) => s,
  };
  const fsCjs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const origRmdir = fsCjs.rmdirSync;
  const baseExitListeners = process.listenerCount("exit");
  try {
    for (const dir of [deepCwd, otherDir, runDir, tmpDir, fakeHome, stateDir]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(join(otherDir, "stay.txt"), "untouched");
    for (const mode of ["same", "new-junction", "ordinary-dir"] as const) {
      let blocked = 0;
      let where = "";
      fsCjs.rmdirSync = ((...rArgs: Parameters<typeof origRmdir>) => {
        const p = String(rArgs[0]);
        if (p.includes("ds-hcwd-") && basename(p) === "c" && blocked < 5) {
          where = p;
          blocked += 1;
          throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
        }
        return Reflect.apply(origRmdir, fsCjs, rArgs);
      }) as typeof origRmdir;
      syncBuiltinESMExports();
      let res;
      try {
        res = await runFileToolInHands(ctx, "write", { path: "x.txt", content: mode });
      } finally {
        fsCjs.rmdirSync = origRmdir;
        syncBuiltinESMExports();
      }
      assert.equal(res.ok, true);
      assert.notEqual(where, "");
      if (mode === "new-junction") {
        origRmdir(where);
        symlinkSync(otherDir, where, "junction");
      } else if (mode === "ordinary-dir") {
        origRmdir(where);
        mkdirSync(where);
      }
      await new Promise((r) => setTimeout(r, 450));
      if (mode === "same") {
        assert.equal(existsSync(where), false);
        assert.equal(existsSync(dirname(where)), false);
      } else {
        assert.equal(existsSync(where), true);
        assert.equal(existsSync(dirname(where)), true);
      }
      assert.equal(readFileSync(join(otherDir, "stay.txt"), "utf8"), "untouched");
      if (existsSync(where)) origRmdir(where);
      if (existsSync(dirname(where))) origRmdir(dirname(where));
    }
    assert.equal(process.listenerCount("exit") - baseExitListeners, 0);
  } finally {
    fsCjs.rmdirSync = origRmdir;
    syncBuiltinESMExports();
    rmSync(base, { recursive: true, force: true });
  }
});

test("R6-01 (win32): owner-absent-initially lock handoff between pre and post samples throws LockHeldError while empty-dir EPERM rethrows exact error", { skip: process.platform !== "win32" }, () => {
  const base = mkdtempSync(join(tmpdir(), "ds-r601-"));
  const st = join(base, "st");
  mkdirSync(st, { recursive: true });
  const fsCjs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const origRename = fsCjs.renameSync;
  try {
    const ownerBox: { release: (() => void) | null } = { release: null };
    let inside = false;
    const heldAtRename: boolean[] = [];
    Object.assign(fsCjs, {
      renameSync: (from: string, to: string) => {
        if (inside || !basename(String(from)).startsWith(".new-")) return origRename(from, to);
        inside = true;
        try {
          if (!ownerBox.release) ownerBox.release = lock(st, "r601-key", "new-owner", [], "worker");
          heldAtRename.push(existsSync(join(String(to), "pid")));
          try {
            return origRename(from, to);
          } catch (e) {
            ownerBox.release?.();
            ownerBox.release = null;
            throw e;
          }
        } finally {
          inside = false;
        }
      },
    });
    syncBuiltinESMExports();
    let caught: unknown = null;
    try {
      lock(st, "r601-key", "contender", [], "worker")();
    } catch (e) {
      caught = e;
    } finally {
      Object.assign(fsCjs, { renameSync: origRename });
      syncBuiltinESMExports();
      if (ownerBox.release) ownerBox.release();
    }
    assert.ok(heldAtRename.length === 2 && heldAtRename.every(Boolean));
    assert.ok(caught instanceof LockHeldError);
    assert.equal(readdirSync(join(st, "locks")).length, 0);

    const failure = Object.assign(new Error("r601 empty EPERM"), { code: "EPERM" }) as NodeJS.ErrnoException;
    Object.assign(fsCjs, {
      renameSync: (from: string, to: string) => {
        if (basename(String(from)).startsWith(".new-")) throw failure;
        return origRename(from, to);
      },
    });
    syncBuiltinESMExports();
    let seen: unknown = null;
    try {
      lock(st, "r601-empty", "contender", [], "worker")();
    } catch (e) {
      seen = e;
    } finally {
      Object.assign(fsCjs, { renameSync: origRename });
      syncBuiltinESMExports();
    }
    assert.equal(seen, failure);
    assert.equal(readdirSync(join(st, "locks")).length, 0);
  } finally {
    Object.assign(fsCjs, { renameSync: origRename });
    syncBuiltinESMExports();
    rmSync(base, { recursive: true, force: true });
  }
});

test("R6-02 (win32): transient lstatSync EBUSY during finally cleanup and deferred tick never rejects or crashes and cleans up cleanly", { skip: process.platform !== "win32" }, async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-r602-"));
  let deepCwd = join(base, "cwd");
  while (deepCwd.length < 250) {
    deepCwd = join(deepCwd, "deepsegment1234567890");
  }
  mkdirSync(deepCwd, { recursive: true });
  const runDir = join(base, "run");
  const tmpDir = join(base, "tmp");
  const fakeHome = join(base, "home");
  const stateDir = join(base, "st");
  for (const dir of [runDir, tmpDir, fakeHome, stateDir]) {
    mkdirSync(dir, { recursive: true });
  }
  const ctx = {
    role: "worker" as const,
    rootDir: deepCwd,
    cwd: deepCwd,
    runDir,
    tmpDir,
    fakeHome,
    stateDir,
    sandbox: "off" as const,
    cancel: new AbortController().signal,
    redact: (s: string) => s,
  };
  const fsCjs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const origLstat = fsCjs.lstatSync;
  const origRmdir = fsCjs.rmdirSync;
  const baseExitListeners = process.listenerCount("exit");
  try {
    for (const mode of ["return", "tick"] as const) {
      const before = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("ds-hcwd-")));
      let tripped = false;
      let attempts = 0;
      Object.assign(fsCjs, {
        rmdirSync: (...rArgs: Parameters<typeof origRmdir>) => {
          const p = String(rArgs[0]);
          if (mode === "tick" && basename(p).startsWith("ds-hcwd-") && ++attempts <= 5) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
          return Reflect.apply(origRmdir, fsCjs, rArgs);
        },
        lstatSync: (...lArgs: unknown[]) => {
          const p = String(lArgs[0]);
          const parent = basename(p).startsWith("ds-hcwd-");
          const opts = (lArgs[1] ?? {}) as { throwIfNoEntry?: boolean };
          const isCleanupLookup = opts.throwIfNoEntry === false;
          if (!tripped && ((mode === "return" && isCleanupLookup && parent) || (mode === "tick" && parent && attempts === 5))) {
            tripped = true;
            throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
          }
          return Reflect.apply(origLstat, fsCjs, lArgs);
        },
      });
      syncBuiltinESMExports();
      const res = await runFileToolInHands(ctx, "write", { path: "note.txt", content: mode });
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const leaked = readdirSync(tmpdir()).filter((n) => n.startsWith("ds-hcwd-") && !before.has(n));
        if (leaked.length === 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      Object.assign(fsCjs, { lstatSync: origLstat, rmdirSync: origRmdir });
      syncBuiltinESMExports();
      assert.equal(tripped, true);
      assert.equal(res.ok, true);
      assert.equal(readFileSync(join(deepCwd, "note.txt"), "utf8"), mode);
      assert.deepEqual(readdirSync(tmpdir()).filter((n) => n.startsWith("ds-hcwd-") && !before.has(n)), []);
      assert.equal(process.listenerCount("exit") - baseExitListeners, 0);
    }
  } finally {
    Object.assign(fsCjs, { lstatSync: origLstat, rmdirSync: origRmdir });
    syncBuiltinESMExports();
    rmSync(base, { recursive: true, force: true });
  }
});

test("R6-03 (win32): lock destination lstatSync EACCES on pre-stat and post-stat preserves primary EIO identity and leaves zero staging orphans", { skip: process.platform !== "win32" }, () => {
  const base = mkdtempSync(join(tmpdir(), "ds-r603-"));
  const fsCjs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const origLstat = fsCjs.lstatSync;
  const origRename = fsCjs.renameSync;
  try {
    for (const code of ["EIO", "EPERM", "EACCES", "EBUSY"] as const) {
      for (const mode of ["clear", "post-stat", "pre-stat"] as const) {
        const st = join(base, `${code}-${mode}`);
        mkdirSync(st, { recursive: true });
        const primary = Object.assign(new Error(`primary ${code}`), { code }) as NodeJS.ErrnoException;
        let renamed = false;
        let injectedStatCount = 0;
        let seen: unknown = null;
        Object.assign(fsCjs, {
          renameSync: (from: string, to: string) => {
            if (basename(String(from)).startsWith(".new-")) {
              renamed = true;
              throw primary;
            }
            return origRename(from, to);
          },
          lstatSync: (...lArgs: unknown[]) => {
            const p = String(lArgs[0]);
            if (/^[0-9a-f]{64}$/.test(basename(p)) && (mode === "pre-stat" || (mode === "post-stat" && renamed))) {
              injectedStatCount += 1;
              throw Object.assign(new Error("EACCES"), { code: "EACCES" });
            }
            return Reflect.apply(origLstat, fsCjs, lArgs);
          },
        });
        syncBuiltinESMExports();
        try {
          lock(st, "r603-k", "fixture", [], "worker")();
        } catch (e) {
          seen = e;
        } finally {
          Object.assign(fsCjs, { lstatSync: origLstat, renameSync: origRename });
          syncBuiltinESMExports();
        }
        assert.equal(renamed, true);
        assert.equal(seen, primary);
        if (mode === "pre-stat") assert.ok(injectedStatCount > 0);
        if (mode === "post-stat" && code !== "EIO") assert.ok(injectedStatCount > 0);
        assert.deepEqual(readdirSync(join(st, "locks")).filter((n) => n.startsWith(".new-")), []);
        lock(st, "r603-k", "retry", [], "worker")();
      }
    }
  } finally {
    Object.assign(fsCjs, { lstatSync: origLstat, renameSync: origRename });
    syncBuiltinESMExports();
    rmSync(base, { recursive: true, force: true });
  }
});

test("R6-04 (win32): single-shot EBUSY during alias setup (initial, link-stat, link-read) recovers with zero leftovers", { skip: process.platform !== "win32" }, async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-r604-"));
  let deepCwd = join(base, "cwd");
  while (deepCwd.length < 250) {
    deepCwd = join(deepCwd, "deepsegment1234567890");
  }
  mkdirSync(deepCwd, { recursive: true });
  const runDir = join(base, "run");
  const tmpDir = join(base, "tmp");
  const fakeHome = join(base, "home");
  const stateDir = join(base, "st");
  for (const dir of [runDir, tmpDir, fakeHome, stateDir]) {
    mkdirSync(dir, { recursive: true });
  }
  const ctx = {
    role: "worker" as const,
    rootDir: deepCwd,
    cwd: deepCwd,
    runDir,
    tmpDir,
    fakeHome,
    stateDir,
    sandbox: "off" as const,
    cancel: new AbortController().signal,
    redact: (s: string) => s,
  };
  const fsCjs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const origLstat = fsCjs.lstatSync;
  const origReadlink = fsCjs.readlinkSync;
  try {
    for (const mode of ["initial", "link-stat", "link-read"] as const) {
      const before = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("ds-hcwd-")));
      let tripped = false;
      Object.assign(fsCjs, {
        lstatSync: (...lArgs: unknown[]) => {
          const p = String(lArgs[0]);
          const parent = basename(p).startsWith("ds-hcwd-");
          const alias = basename(p) === "c" && p.includes("ds-hcwd-");
          const opts = (lArgs[1] ?? {}) as { throwIfNoEntry?: boolean };
          const isSetup = opts.throwIfNoEntry !== false;
          if (!tripped && ((mode === "initial" && isSetup && parent) || (mode === "link-stat" && isSetup && alias))) {
            tripped = true;
            throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
          }
          return Reflect.apply(origLstat, fsCjs, lArgs);
        },
        readlinkSync: (...rlArgs: unknown[]) => {
          const p = String(rlArgs[0]);
          if (mode === "link-read" && !tripped && p.includes("ds-hcwd-")) {
            tripped = true;
            throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
          }
          return Reflect.apply(origReadlink, fsCjs, rlArgs);
        },
      });
      syncBuiltinESMExports();
      const res = await runFileToolInHands(ctx, "write", { path: "note.txt", content: mode });
      Object.assign(fsCjs, { lstatSync: origLstat, readlinkSync: origReadlink });
      syncBuiltinESMExports();
      assert.equal(tripped, true);
      assert.equal(res.ok, true);
      assert.equal(readFileSync(join(deepCwd, "note.txt"), "utf8"), mode);
      assert.deepEqual(readdirSync(tmpdir()).filter((n) => n.startsWith("ds-hcwd-") && !before.has(n)), []);
      assert.equal(existsSync(join(stateDir, "win32-hcwd-pending")), false);
    }
  } finally {
    Object.assign(fsCjs, { lstatSync: origLstat, readlinkSync: origReadlink });
    syncBuiltinESMExports();
    rmSync(base, { recursive: true, force: true });
  }
});

test("R6-05 (win32): equivalent TEMP spellings clean up and foreign TEMP sweep skips without deleting ledger", { skip: process.platform !== "win32" }, async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-r605-"));
  let deepCwd = join(base, "cwd");
  while (deepCwd.length < 250) {
    deepCwd = join(deepCwd, "deepsegment1234567890");
  }
  mkdirSync(deepCwd, { recursive: true });
  const runDir = join(base, "run");
  const tmpDir = join(base, "tmp");
  const fakeHome = join(base, "home");
  const stateDir = join(base, "st");
  for (const dir of [runDir, tmpDir, fakeHome, stateDir]) {
    mkdirSync(dir, { recursive: true });
  }
  const ctx = {
    role: "worker" as const,
    rootDir: deepCwd,
    cwd: deepCwd,
    runDir,
    tmpDir,
    fakeHome,
    stateDir,
    sandbox: "off" as const,
    cancel: new AbortController().signal,
    redact: (s: string) => s,
  };
  const prevTemp = process.env.TEMP;
  try {
    for (const mode of ["native", "slashes", "dot", "tail", "upper"] as const) {
      const tDir = join(base, `env-${mode}`);
      mkdirSync(tDir, { recursive: true });
      process.env.TEMP = mode === "slashes" ? tDir.replaceAll("\\", "/") : mode === "dot" ? `${tDir}\\.` : mode === "tail" ? `${tDir}\\` : mode === "upper" ? tDir.toUpperCase() : tDir;
      const res = await runFileToolInHands(ctx, "write", { path: "note.txt", content: mode });
      assert.equal(res.ok, true);
      assert.deepEqual(readdirSync(tDir).filter((n) => n.startsWith("ds-hcwd-")), []);
    }
    const ownTemp = join(base, "own-temp");
    const foreignTemp = join(base, "foreign-temp");
    mkdirSync(ownTemp, { recursive: true });
    mkdirSync(foreignTemp, { recursive: true });
    process.env.TEMP = ownTemp;
    const shortTmp = mkdtempSync(join(ownTemp, "ds-hcwd-"));
    const shortLink = join(shortTmp, "c");
    symlinkSync(deepCwd, shortLink, "junction");
    const pSt = lstatSync(shortTmp, { bigint: true });
    const lSt = lstatSync(shortLink, { bigint: true });
    const lTarget = readlinkSync(shortLink);
    const pendingDir = join(stateDir, "win32-hcwd-pending");
    mkdirSync(pendingDir, { recursive: true });
    const ledgerPath = join(pendingDir, `${basename(shortTmp)}.json`);
    writeFileSync(ledgerPath, JSON.stringify({ shortTmp, shortLink, linkCreated: true, parentDev: pSt.dev.toString(), parentIno: pSt.ino.toString(), linkDev: lSt.dev.toString(), linkIno: lSt.ino.toString(), linkTarget: lTarget, ownerPid: process.pid, createdAt: Date.now() }));
    process.env.TEMP = foreignTemp;
    assert.equal(sweepPendingShortCwdAliases(stateDir), 0);
    assert.equal(existsSync(ledgerPath), true);
    assert.equal(existsSync(shortTmp), true);
    process.env.TEMP = ownTemp.toUpperCase();
    assert.equal(sweepPendingShortCwdAliases(stateDir), 1);
    assert.equal(existsSync(shortTmp), false);
    assert.equal(existsSync(pendingDir), false);
  } finally {
    process.env.TEMP = prevTemp;
    rmSync(base, { recursive: true, force: true });
  }
});

test("R6-06 (win32): sweep preserves ledger on transient readFileSync EBUSY and ignores in-flight .tmp-* atomic publication", { skip: process.platform !== "win32" }, async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-r606-"));
  let deepCwd = join(base, "cwd");
  while (deepCwd.length < 250) {
    deepCwd = join(deepCwd, "deepsegment1234567890");
  }
  mkdirSync(deepCwd, { recursive: true });
  const runDir = join(base, "run");
  const tmpDir = join(base, "tmp");
  const fakeHome = join(base, "home");
  const stateDir = join(base, "st");
  for (const dir of [runDir, tmpDir, fakeHome, stateDir]) {
    mkdirSync(dir, { recursive: true });
  }
  const fsCjs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const origReadFile = fsCjs.readFileSync;
  const origWriteFile = fsCjs.writeFileSync;
  const origRmdir = fsCjs.rmdirSync;
  try {
    const shortTmp = mkdtempSync(join(tmpdir(), "ds-hcwd-"));
    const shortLink = join(shortTmp, "c");
    symlinkSync(deepCwd, shortLink, "junction");
    const pSt = lstatSync(shortTmp, { bigint: true });
    const lSt = lstatSync(shortLink, { bigint: true });
    const lTarget = readlinkSync(shortLink);
    const pendingDir = join(stateDir, "win32-hcwd-pending");
    mkdirSync(pendingDir, { recursive: true });
    const ledgerPath = join(pendingDir, `${basename(shortTmp)}.json`);
    writeFileSync(ledgerPath, JSON.stringify({ shortTmp, shortLink, linkCreated: true, parentDev: pSt.dev.toString(), parentIno: pSt.ino.toString(), linkDev: lSt.dev.toString(), linkIno: lSt.ino.toString(), linkTarget: lTarget, ownerPid: process.pid, createdAt: Date.now() }));
    Object.assign(fsCjs, {
      readFileSync: (...rfArgs: unknown[]) => {
        if (String(rfArgs[0]) === ledgerPath) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
        return Reflect.apply(origReadFile, fsCjs, rfArgs);
      },
    });
    syncBuiltinESMExports();
    assert.equal(sweepPendingShortCwdAliases(stateDir), 0);
    Object.assign(fsCjs, { readFileSync: origReadFile });
    syncBuiltinESMExports();
    assert.equal(existsSync(ledgerPath), true);
    assert.equal(sweepPendingShortCwdAliases(stateDir), 1);
    assert.equal(existsSync(shortTmp), false);
    assert.equal(existsSync(pendingDir), false);
    const ctx = {
      role: "worker" as const,
      rootDir: deepCwd,
      cwd: deepCwd,
      runDir,
      tmpDir,
      fakeHome,
      stateDir,
      sandbox: "off" as const,
      cancel: new AbortController().signal,
      redact: (s: string) => s,
    };
    let sawTmpPublish = false;
    let tmpNameValid = false;
    let sweepDuringWriteCount = -1;
    let tmpPreservedDuringSweep = false;
    let capturedParent = "";
    Object.assign(fsCjs, {
      rmdirSync: (...rArgs: Parameters<typeof origRmdir>) => {
        const p = String(rArgs[0]);
        if (basename(p).startsWith("ds-hcwd-")) {
          capturedParent = p;
          throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
        }
        return Reflect.apply(origRmdir, fsCjs, rArgs);
      },
      writeFileSync: (...wfArgs: unknown[]) => {
        const p = String(wfArgs[0]);
        if (p.includes("win32-hcwd-pending")) {
          sawTmpPublish = true;
          tmpNameValid = basename(p).startsWith(".tmp-");
          Reflect.apply(origWriteFile, fsCjs, [p, "", wfArgs[2]]);
          sweepDuringWriteCount = sweepPendingShortCwdAliases(stateDir);
          tmpPreservedDuringSweep = existsSync(p);
        }
        return Reflect.apply(origWriteFile, fsCjs, wfArgs);
      },
    });
    syncBuiltinESMExports();
    const res = await runFileToolInHands(ctx, "write", { path: "pub.txt", content: "ok" });
    assert.equal(res.ok, true);
    assert.equal(sawTmpPublish, true);
    assert.equal(tmpNameValid, true);
    assert.equal(sweepDuringWriteCount, 0);
    assert.equal(tmpPreservedDuringSweep, true);
    assert.ok(capturedParent !== "");
    const finalLedgerPath = join(stateDir, "win32-hcwd-pending", `${basename(capturedParent)}.json`);
    assert.equal(existsSync(finalLedgerPath), true);
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `import { sweepPendingShortCwdAliases } from ${JSON.stringify(new URL("../../src/hands.mjs", import.meta.url).href)}; console.log(sweepPendingShortCwdAliases(process.argv[1]));`, stateDir], { encoding: "utf8", windowsHide: true });
    assert.equal(child.status, 0);
    assert.equal(child.stdout.trim(), "1");
    assert.equal(existsSync(capturedParent), false);
    assert.equal(existsSync(finalLedgerPath), false);
    Object.assign(fsCjs, { writeFileSync: origWriteFile, rmdirSync: origRmdir });
    syncBuiltinESMExports();
  } finally {
    Object.assign(fsCjs, { readFileSync: origReadFile, writeFileSync: origWriteFile, rmdirSync: origRmdir });
    syncBuiltinESMExports();
    rmSync(base, { recursive: true, force: true });
  }
});

test("R7-01 (win32): persistent 10-fault metadata failures preserve replacements while cleaning up verified unchanged entries", { skip: process.platform !== "win32" }, async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-r701-"));
  let deepCwd = join(base, "cwd");
  while (deepCwd.length < 250) {
    deepCwd = join(deepCwd, "deepsegment1234567890");
  }
  mkdirSync(deepCwd, { recursive: true });
  const runDir = join(base, "run");
  const tmpDir = join(base, "tmp");
  const fakeHome = join(base, "home");
  const stateDir = join(base, "st");
  for (const dir of [runDir, tmpDir, fakeHome, stateDir]) {
    mkdirSync(dir, { recursive: true });
  }
  const ctx = {
    role: "worker" as const,
    rootDir: deepCwd,
    cwd: deepCwd,
    runDir,
    tmpDir,
    fakeHome,
    stateDir,
    sandbox: "off" as const,
    cancel: new AbortController().signal,
    redact: (s: string) => s,
  };
  const fsCjs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const origLstat = fsCjs.lstatSync;
  const origReadlink = fsCjs.readlinkSync;
  try {
    for (const mode of ["parent", "link-read", "parent-new", "same-target", "other-target", "dangling", "ordinary"] as const) {
      let p = "";
      let hits = 0;
      Object.assign(fsCjs, {
        lstatSync: (...lArgs: unknown[]) => {
          const f = String(lArgs[0]);
          const isParent = basename(f).startsWith("ds-hcwd-");
          if (mode.startsWith("parent") && isParent) {
            p = f;
            hits += 1;
            throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
          }
          return Reflect.apply(origLstat, fsCjs, lArgs);
        },
        readlinkSync: (...rlArgs: unknown[]) => {
          const f = String(rlArgs[0]);
          if (!mode.startsWith("parent") && f.includes("ds-hcwd-")) {
            p = dirname(f);
            hits += 1;
            throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
          }
          return Reflect.apply(origReadlink, fsCjs, rlArgs);
        },
      });
      syncBuiltinESMExports();
      let q;
      try {
        q = await runFileToolInHands(ctx, "write", { path: "note.txt", content: mode });
      } finally {
        Object.assign(fsCjs, { lstatSync: origLstat, readlinkSync: origReadlink });
        syncBuiltinESMExports();
      }
      assert.equal(q.ok, true);
      assert.ok(hits >= 10);
      assert.ok(p !== "");
      assert.equal(basename(p).startsWith("ds-hcwd-"), true);
      const a = join(p, "c");
      const spare = join(base, `other-${mode}`);
      mkdirSync(spare, { recursive: true });
      if (mode === "parent-new") {
        renameSync(p, join(base, `saved-${mode}`));
        mkdirSync(p, { recursive: true });
      }
      if (mode === "same-target" || mode === "other-target" || mode === "dangling" || mode === "ordinary") {
        rmdirSync(a);
        if (mode === "ordinary") mkdirSync(a); else symlinkSync(mode === "same-target" ? deepCwd : spare, a, "junction");
        if (mode === "dangling") rmdirSync(spare);
      }
      await new Promise((r) => setTimeout(r, 550));
      if (mode === "parent" || mode === "link-read") {
        assert.equal(existsSync(p), false);
        assert.equal(origLstat(a, { throwIfNoEntry: false }), undefined);
      } else {
        assert.equal(existsSync(p), true);
        if (mode !== "parent-new") assert.notEqual(origLstat(a, { throwIfNoEntry: false }), undefined);
        if (origLstat(a, { throwIfNoEntry: false }) !== undefined) rmdirSync(a);
        if (existsSync(p)) rmdirSync(p);
      }
    }
  } finally {
    Object.assign(fsCjs, { lstatSync: origLstat, readlinkSync: origReadlink });
    syncBuiltinESMExports();
    rmSync(base, { recursive: true, force: true });
  }
});

test("R7-02 (win32): read-only epoch marker and blocked lock-epochs path fail acquisition with zero stranded locks", { skip: process.platform !== "win32" }, () => {
  const base = mkdtempSync(join(tmpdir(), "ds-r702-"));
  try {
    const st = join(base, "readonly");
    mkdirSync(st, { recursive: true });
    lock(st, "key", "initial", [], "worker")();
    const epDir = join(st, "lock-epochs");
    const marker = join(epDir, readdirSync(epDir)[0]!);
    chmodSync(marker, 0o444);
    try {
      assert.throws(() => lock(st, "key", "second", [], "worker")(), (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err instanceof LockHeldError, false);
        assert.ok(["EPERM", "EACCES"].includes(String((err as { code?: string }).code)));
        return true;
      });
    } finally {
      chmodSync(marker, 0o666);
    }
    assert.equal(readdirSync(join(st, "locks")).length, 0);
    const stBlocked = join(base, "blocked");
    mkdirSync(stBlocked, { recursive: true });
    writeFileSync(join(stBlocked, "lock-epochs"), "preexisting");
    assert.throws(() => lock(stBlocked, "key", "initial", [], "worker")(), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err instanceof LockHeldError, false);
      return true;
    });
    assert.equal(readdirSync(join(stBlocked, "locks")).length, 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("R7-04 (win32): runGc reclaims expired lock-epoch markers, preserves active lock epochs, and keeps repeated epochs bounded at 16 bytes", { skip: process.platform !== "win32" }, () => {
  const base = mkdtempSync(join(tmpdir(), "ds-r704-"));
  const stateDir = join(base, "state");
  const runsDir = join(stateDir, "runs");
  const epochDir = join(stateDir, "lock-epochs");
  mkdirSync(runsDir, { recursive: true });
  try {
    for (let batch = 0; batch < 3; batch += 1) {
      for (let i = 0; i < 8; i += 1) {
        const d = join(runsDir, `case-${batch}-${i}`);
        mkdirSync(d, { recursive: true });
        const rel = lock(stateDir, d, d, [], "reader");
        writeFileSync(join(d, "result.json"), JSON.stringify({ schema_version: 2, role: "direct", outcome: "CLEAN_RESULT", execution: "completed", verdict: null, exit: 0, status: "completed", errors: [], sweep_ok: true, survivors: [], changed_files: null, patch: null, patch_sha256: null, verify: null, verify_changes: null }));
        writeFileSync(join(d, "lifecycle.json"), JSON.stringify({ state: "finalized", pid: process.pid, updated_at: "2020-01-01T00:00:00Z" }));
        rel();
      }
      const r = runGc(stateDir, { olderThanMs: 0, dryRun: false, includeUnapplied: true, sandbox: "off" });
      assert.equal(r.deleted.length, 8);
      assert.equal(r.errors.length, 0);
      assert.equal(existsSync(epochDir) ? readdirSync(epochDir).length : 0, 0);
    }
    const relActive = lock(stateDir, "active-key", "active-key", [], "worker");
    try {
      runGc(stateDir, { olderThanMs: 0, dryRun: false, includeUnapplied: true, sandbox: "off" });
      assert.equal(readdirSync(epochDir).length, 1);
    } finally {
      relActive();
    }
    for (let i = 0; i < 25; i += 1) {
      lock(stateDir, "same-key", "same-key", [], "worker")();
    }
    const files = readdirSync(epochDir);
    for (const f of files) {
      assert.equal(statSync(join(epochDir, f)).size, 16);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("R7-05 (win32): persistShortCwdLedger retries transactional publication across empty-dir sweep ENOENT and rename EBUSY", { skip: process.platform !== "win32" }, async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-r705-"));
  let deepCwd = join(base, "cwd");
  while (deepCwd.length < 250) {
    deepCwd = join(deepCwd, "deepsegment1234567890");
  }
  mkdirSync(deepCwd, { recursive: true });
  const runDir = join(base, "run");
  const tmpDir = join(base, "tmp");
  const fakeHome = join(base, "home");
  const stateDir = join(base, "st");
  for (const dir of [runDir, tmpDir, fakeHome, stateDir]) {
    mkdirSync(dir, { recursive: true });
  }
  const ctx = {
    role: "worker" as const,
    rootDir: deepCwd,
    cwd: deepCwd,
    runDir,
    tmpDir,
    fakeHome,
    stateDir,
    sandbox: "off" as const,
    cancel: new AbortController().signal,
    redact: (s: string) => s,
  };
  const fsCjs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const origWrite = fsCjs.writeFileSync;
  const origRename = fsCjs.renameSync;
  const origRmdir = fsCjs.rmdirSync;
  try {
    for (const mode of ["dir-removed", "rename-busy"] as const) {
      let capturedParent = "";
      let injected = false;
      Object.assign(fsCjs, {
        rmdirSync: (...rArgs: Parameters<typeof origRmdir>) => {
          const p = String(rArgs[0]);
          if (basename(p).startsWith("ds-hcwd-")) {
            capturedParent = p;
            throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
          }
          return Reflect.apply(origRmdir, fsCjs, rArgs);
        },
        writeFileSync: (...wfArgs: unknown[]) => {
          const p = String(wfArgs[0]);
          if (mode === "dir-removed" && !injected && p.includes("win32-hcwd-pending")) {
            injected = true;
            sweepPendingShortCwdAliases(stateDir);
          }
          return Reflect.apply(origWrite, fsCjs, wfArgs);
        },
        renameSync: (from: string, to: string) => {
          if (mode === "rename-busy" && !injected && String(to).includes("win32-hcwd-pending")) {
            injected = true;
            throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
          }
          return origRename(from, to);
        },
      });
      syncBuiltinESMExports();
      const res = await runFileToolInHands(ctx, "write", { path: "r705.txt", content: mode });
      const ledgerPath = join(stateDir, "win32-hcwd-pending", `${basename(capturedParent)}.json`);
      assert.equal(res.ok, true);
      assert.equal(injected, true);
      assert.equal(existsSync(ledgerPath), true);
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", `import { sweepPendingShortCwdAliases } from ${JSON.stringify(new URL("../../src/hands.mjs", import.meta.url).href)}; console.log(sweepPendingShortCwdAliases(process.argv[1]));`, stateDir], { encoding: "utf8", windowsHide: true });
      assert.equal(child.status, 0);
      assert.equal(child.stdout.trim(), "1");
      assert.equal(existsSync(capturedParent), false);
      assert.equal(existsSync(ledgerPath), false);
      Object.assign(fsCjs, { writeFileSync: origWrite, renameSync: origRename, rmdirSync: origRmdir });
      syncBuiltinESMExports();
    }
  } finally {
    Object.assign(fsCjs, { writeFileSync: origWrite, renameSync: origRename, rmdirSync: origRmdir });
    syncBuiltinESMExports();
    rmSync(base, { recursive: true, force: true });
  }
});
