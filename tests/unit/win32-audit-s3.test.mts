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

const windowsOnly = { skip: process.platform !== "win32" };
const fsLock = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
const dead = "999999 dead worker\n";
const key = "run-16";
const hash = createHash("sha256").update(key).digest("hex");
const gate = ".wlk-k-" + hash;
const old = new Date(Date.now() - 86400000);
const delay = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function intercept<T>(ops: string[], hook: (op: string, args: any[], next: () => any) => any, run: () => T): T {
  const methods = fsLock as unknown as Record<string, (...args: any[]) => any>;
  const saved = new Map(ops.map(op => [op, methods[op]!]));
  for (const [op, fn] of saved) methods[op] = (...args) => hook(op, args, () => fn(...args));
  syncBuiltinESMExports();
  try {
    return run();
  } finally {
    for (const [op, fn] of saved) methods[op] = fn;
    syncBuiltinESMExports();
  }
}

function fixture(size: number) {
  const base = mkdtempSync(join(tmpdir(), "ds-wlk-"));
  let state = base;
  while (size - state.length > 80) state = join(state, "s".repeat(49));
  state = join(state, "s".repeat(size - state.length - 1));
  assert.equal(state.length, size);
  const root = join(state, "locks"), path = join(root, hash);
  mkdirSync(root, { recursive: true });
  const dir = (name: string, pid?: string, extra = false) => {
    const at = join(root, name);
    mkdirSync(at);
    if (pid !== undefined) writeFileSync(join(at, "pid"), pid);
    if (extra) writeFileSync(join(at, "keep"), "keep");
    utimesSync(at, old, old);
    return at;
  };
  const gc = (dryRun = false) => runGc(state, { dryRun, olderThanMs: 0, includeUnapplied: true });
  const acquire = (kind: "worker" | "reader" | "gc" | "apply" = "worker") => lock(state, key, "fixture", [], kind);
  const empty = () => assert.deepEqual(readdirSync(root), []);
  const cleanup = () => rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  return { base, state, root, path, dir, gc, acquire, empty, cleanup };
}

function fingerprint(path: string): unknown {
  const stat = lstatSync(path, { bigint: true });
  return [stat.dev, stat.ino, stat.isSymbolicLink() ? fsLock.readlinkSync(path) :
    stat.isDirectory() ? readdirSync(path).sort().map(n => [n, fingerprint(join(path, n))]) : readFileSync(path)];
}

const childCode = `
  import fs from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  import { join, basename } from "node:path";
  import { lock } from "./skills/worker/lib/apply/apply-lock.mjs";
  import { runGc } from "./skills/worker/lib/gc/gc.mjs";
  const [state, key, phase, base] = process.argv.slice(1);
  const pause = () => {
    fs.writeFileSync(join(base, "ready"), "");
    const end = Date.now() + 15000;
    while (!fs.existsSync(join(base, "resume"))) {
      if (Date.now() > end) throw Error("barrier timeout");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  };
  let paused = false;
  for (const op of ["openSync", "renameSync", "mkdirSync", "unlinkSync", "rmdirSync"]) {
    const run = fs[op];
    fs[op] = (...args) => {
      const path = String(args[0]), name = basename(path);
      if (!paused && ((phase === "listed" && op === "openSync" && name.startsWith(".wlk-k-")) ||
          (phase === "held" && op === "renameSync" && name.endsWith(".break")))) {
        paused = true;
        pause();
      }
      const res = run(...args);
      if ((op === "mkdirSync" && phase === "reserve" && name.includes(".release-v2-")) ||
          (op === "renameSync" && phase === "move" && basename(args[1]) === "item") ||
          (op === "unlinkSync" && phase === "pid" && name === "pid") ||
          (op === "rmdirSync" && phase === "item" && name === "item")) process.exit(73);
      return res;
    };
  }
  syncBuiltinESMExports();
  if (phase === "listed" || phase === "held") {
    const result = runGc(state, { dryRun: false, olderThanMs: 0, includeUnapplied: true });
    console.log(JSON.stringify(result));
    if (!paused || result.errors.length) process.exit(71);
  } else {
    const release = lock(state, key, "child", [], "worker");
    if (phase === "holder") pause();
    release();
  }
`;

function pausedChild(state: string, phase: string, base: string) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", childCode, state, key, phase, base],
    { cwd: REPO_ROOT, windowsHide: true, timeout: 25000 });
  let stdout = "", stderr = "";
  child.stdout.on("data", data => stdout += data);
  child.stderr.on("data", data => stderr += data);
  const exited = new Promise<number | null>(resolve => child.once("close", resolve));
  const end = Date.now() + 15000;
  while (!existsSync(join(base, "ready"))) {
    if (Date.now() > end) {
      child.kill();
      assert.fail("child failed to reach " + phase);
    }
    delay(10);
  }
  return { child, exited, resume: async () => {
    writeFileSync(join(base, "resume"), "");
    assert.equal(await exited, 0, stderr);
    return JSON.parse(stdout) as ReturnType<typeof runGc>;
  } };
}

for (const size of [120, 260, 285]) {
  test(`R12-01 collector handoff and single collector control at ${size}`, windowsOnly, async () => {
    for (const phase of ["single", "held", "listed"]) {
      const f = fixture(size);
      let child: ReturnType<typeof pausedChild> | undefined;
      let release: (() => void) | undefined;
      try {
        f.dir(hash, dead);
        const breaker = f.dir(hash + ".break", dead);
        const before = [fingerprint(f.path), fingerprint(breaker)];
        if (phase !== "single") child = pausedChild(f.state, phase, f.base);
        const second = f.gc();
        assert.deepEqual(second.errors, []);
        if (phase === "held") {
          assert.equal(second.deleted.length, 0);
          assert.equal(second.kept.some(e => e.path === breaker), true);
          assert.throws(() => f.acquire(), LockHeldError);
          assert.deepEqual([fingerprint(f.path), fingerprint(breaker)], before);
          assert.equal((await child!.resume()).deleted[0]?.path, breaker);
        } else {
          assert.equal(second.deleted[0]?.path, breaker);
        }
        release = f.acquire();
        const owner = fingerprint(f.path);
        if (phase === "listed") assert.equal((await child!.resume()).deleted.length, 0);
        assert.throws(() => f.acquire(), LockHeldError);
        assert.deepEqual(fingerprint(f.path), owner);
        release();
        f.acquire()();
        f.empty();
      } finally {
        if (child && child.child.exitCode === null) { child.child.kill(); await child.exited; }
        release?.();
        f.cleanup();
      }
    }
  });

  test(`R12-02/05/06 interrupted wrapper cleanup and owner termination at ${size}`, windowsOnly, async () => {
    for (const phase of ["reserve", "move", "pid", "item", "holder"]) {
      const f = fixture(size);
      try {
        if (phase === "holder") {
          const child = pausedChild(f.state, phase, f.base);
          try { assert.throws(() => f.acquire(), LockHeldError); }
          finally { child.child.kill(); await child.exited; }
        } else {
          const child = spawnSync(process.execPath, ["--input-type=module", "-e", childCode, f.state, key, phase, f.base],
            { encoding: "utf8", cwd: REPO_ROOT, windowsHide: true, timeout: 20000 });
          assert.equal(child.status, 73, child.stderr);
          const wrappers = readdirSync(f.root).filter(n => n.includes(".release-v2-"));
          assert.equal(wrappers.length, 1);
          const outer = join(f.root, wrappers[0]!);
          assert.deepEqual(readdirSync(outer), phase === "move" || phase === "pid" ? ["item"] : []);
          if (existsSync(join(outer, "item"))) assert.deepEqual(readdirSync(join(outer, "item")), phase === "move" ? ["pid"] : []);
          utimesSync(outer, old, old);
        }
        assert.equal(existsSync(f.path), phase === "reserve" || phase === "holder");
        if (existsSync(f.path)) assert.match(readFileSync(join(f.path, "pid"), "utf8"), /^\d+ [a-f0-9]{16} worker\n$/);
        const res = f.gc();
        assert.deepEqual(res.errors, []);
        assert.equal(res.deleted.length, phase === "holder" ? 0 : 1);
        f.acquire()();
        f.empty();
      } finally { f.cleanup(); }
    }
  });

  test(`R12-03/07 real K collision survives vanished rival at ${size}`, windowsOnly, () => {
    const f = fixture(size);
    let attempts = 0, collisions = 0, nested = false;
    const vacant = () => assert.equal(readdirSync(f.root).some(n => n === hash || n === gate), false);
    try {
      intercept(["openSync"], (_, [p], next) => {
        if (nested || basename(String(p)) !== gate) return next();
        attempts++;
        vacant();
        nested = true;
        const release = f.acquire();
        try {
          return next();
        } catch (error) {
          assert.equal((error as NodeJS.ErrnoException).code, "EEXIST");
          collisions++;
          release();
          vacant();
          throw error;
        } finally { release(); nested = false; }
      }, () => assert.throws(() => f.acquire(), LockHeldError));
      assert.deepEqual([attempts, collisions], [1, 1]);
      f.empty();
    } finally { f.cleanup(); }
  });

  test(`R10-04/R7-03 preserve terminal errors on free keys at ${size}`, windowsOnly, () => {
    const f = fixture(size);
    try {
      for (const other of ["run-22", "run-0"]) for (const code of ["EPERM", "EBUSY", "EACCES", "EIO"]) {
        for (const op of ["openSync", "renameSync"]) for (const mode of ["pre", "post", "clear"]) {
          let count = 0;
          const fault = Object.assign(new Error(op), { code });
          intercept([op, "lstatSync"], (fn, args, next) => {
            if (fn === "lstatSync" && basename(String(args[0])) === hash && (mode === "pre" || (mode === "post" && count))) {
              throw Object.assign(new Error("stat"), { code: "EACCES" });
            }
            if (fn === op && (op === "openSync" ? basename(String(args[0])) === gate : basename(String(args[1])) === hash)) {
              if (++count === 1) lock(f.state, other, other, [])();
              throw fault;
            }
            return next();
          }, () => assert.throws(() => f.acquire(), e => e === fault));
          assert.equal(count, code === "EIO" ? 1 : 5);
          f.empty();
        }
      }
      for (const [op, target, code] of [
        ["chmodSync", "dir", "EPERM"], ["chmodSync", "pid", "EACCES"], ["mkdirSync", "dir", "EACCES"],
        ...["ENOSPC", "EPERM", "EACCES"].map(code => ["writeFileSync", "pid", code]),
      ]) {
        const fault = Object.assign(new Error(op), { code });
        let hits = 0;
        intercept([op!], (_, [p], next) => {
          if (String(p).includes(".new-") && (basename(String(p)) === "pid") === (target === "pid")) {
            hits++;
            throw fault;
          }
          return next();
        }, () => assert.throws(() => f.acquire(), e => e === fault));
        assert.equal(hits, 1);
        f.empty();
      }
    } finally { f.cleanup(); }
  });

  test(`R9 staging, successor, release identity and lock kinds at ${size}`, windowsOnly, () => {
    const f = fixture(size);
    let successor: (() => void) | undefined;
    try {
      for (const kind of ["worker", "reader", "apply", "gc"] as const) {
        let paused = false, observed = false, before: unknown;
        intercept(["openSync", "writeFileSync"], (op, [p], next) => {
          if (!paused && op === "writeFileSync" && String(p).includes(".new-")) {
            observed = true;
            assert.equal(inspectLock(f.state, key).held, false);
            assert.equal(existsSync(f.path), false);
          }
          if (!paused && op === "openSync" && basename(String(p)) === gate) {
            paused = true;
            successor = f.acquire(kind);
            before = fingerprint(f.path);
          }
          return next();
        }, () => assert.throws(() => f.acquire(), (error: unknown) => error instanceof LockHeldError &&
          error.message.includes(kind === "gc" ? "another gc is running" : kind)));
        assert.ok(observed && paused);
        assert.equal(inspectLock(f.state, key).kind, kind);
        assert.deepEqual(fingerprint(f.path), before);
        successor!();
        const release = f.acquire();
        const owner = fingerprint(f.path);
        successor!();
        assert.deepEqual(fingerprint(f.path), owner);
        release();
        f.empty();
      }
      for (const mode of ["dir", "file", "raw"]) {
        const release = f.acquire();
        const pid = join(f.path, "pid"), raw = readFileSync(pid);
        if (mode === "dir") { fsLock.renameSync(f.path, f.path + "-old"); mkdirSync(f.path); }
        if (mode === "file") fsLock.renameSync(pid, join(f.root, "old-pid"));
        writeFileSync(pid, mode === "raw" ? raw.subarray(0, -1) : raw);
        const before = fingerprint(f.path);
        assert.throws(release, /changed/);
        release();
        assert.deepEqual(fingerprint(f.path), before);
        assert.equal(readdirSync(f.root).includes(gate), false);
        rmSync(f.path, { recursive: true });
      }
    } finally { successor?.(); f.cleanup(); }
  });

  test(`R11-04/R12-04 stable 22-shape GC and observer integrity at ${size}`, windowsOnly, () => {
    const f = fixture(size);
    try {
      const target = join(f.base, "target");
      mkdirSync(target);
      writeFileSync(join(target, "sentinel"), "z");
      const obs = (suffix: string, data: string, done = false, pid = 999999) => {
        const name = ".obs-" + (done ? "done-" : "") + hash + "-" + pid + "-" + suffix;
        const path = join(f.root, name);
        if (data === "dir") mkdirSync(path);
        else if (data === "link") symlinkSync(target, path, "junction");
        else { writeFileSync(path, data); utimesSync(path, old, old); }
        return name;
      };
      f.dir(hash, dead, true);
      f.dir("a".repeat(64) + ".break");
      f.dir("b".repeat(64) + ".break", process.pid + " live gc\n");
      f.dir("d".repeat(64) + ".break", "");
      f.dir(".new-" + process.pid + "-1");
      f.dir(".new-" + process.pid + "-2", "");
      for (const prefix of [".new-", hash + ".release-"]) {
        f.dir(prefix + "999999-3", undefined, true);
        f.dir(prefix + "999999-4", dead, true);
      }
      obs("a1", "", false, process.pid);
      obs("a2", "sentinel");
      for (const done of [true, false]) { obs("a3", "dir", done); obs("a4", "link", done); }
      const gone = [
        basename(f.dir("c".repeat(64) + ".break", dead)), obs("a5", "1"), obs("a6", "", true, process.pid),
        basename(f.dir(".new-999999-5")), basename(f.dir(".new-999999-6", "")),
        basename(f.dir(hash + ".release-" + process.pid + "-7")),
      ].sort();
      const all = readdirSync(f.root).sort();
      assert.equal(all.length, 22);
      const kept = all.filter(n => !gone.includes(n));
      const before = fingerprint(f.root);
      const saved = kept.map(n => fingerprint(join(f.root, n)));
      const writes: string[] = [];
      for (const dry of [true, false]) {
        const result = intercept(["openSync", "unlinkSync", "mkdirSync", "rmdirSync", "renameSync", "writeFileSync", "chmodSync"],
          (op, [p, flags], next) => {
            if (op !== "openSync" || (flags !== "r" && flags !== 0)) {
              if (dry || (String(p).includes(".obs-") && op !== "unlinkSync") || String(flags).includes(".obs-done-")) writes.push(op);
            }
            return next();
          }, () => f.gc(dry));
        assert.deepEqual(writes, []);
        assert.deepEqual(result.errors, []);
        assert.deepEqual(result.deleted.map(e => e.name).sort(), gone);
        if (dry) assert.deepEqual(fingerprint(f.root), before);
      }
      assert.throws(() => f.acquire(), LockHeldError);
      assert.deepEqual(readdirSync(f.root).sort(), kept);
      assert.deepEqual(kept.map(n => fingerprint(join(f.root, n))), saved);
      assert.equal(readFileSync(join(target, "sentinel"), "utf8"), "z");
    } finally { f.cleanup(); }
  });
}

test("R12-05/06 real stage and wrapper collisions never overwrite or chmod a sentinel", windowsOnly, () => {
  for (const prefix of [".new-", hash + ".release-v2-"]) for (const limit of [1, 5]) {
    const f = fixture(120);
    try {
      const sentinels = new Map<string, unknown>();
      let last: unknown;
      const reserve = () => f.acquire()();
      intercept(["mkdirSync", "chmodSync"], (op, [p], next) => {
        const path = String(p);
        if (op === "chmodSync") assert.equal(sentinels.has(path), false);
        else if (basename(path).startsWith(prefix) && sentinels.size < limit) {
          writeFileSync(path, "sentinel", { flag: "wx" });
          sentinels.set(path, fingerprint(path));
          try { return next(); } catch (error) { last = error; throw error; }
        }
        return next();
      }, () => limit === 1 ? reserve() : assert.throws(reserve, e => e === last && (e as NodeJS.ErrnoException).code === "EEXIST"));
      assert.equal(sentinels.size, limit);
      for (const [p, saved] of sentinels) assert.deepEqual(fingerprint(p), saved);
      assert.equal(readdirSync(f.root).some(n => n.startsWith(".wlk-")), false);
    } finally { f.cleanup(); }
  }
});

test("R12-02 owner EACCES is immediate, GC retries only transient cleanup and reports leftovers", windowsOnly, () => {
  for (const code of ["EBUSY", "EACCES", "EPERM"]) for (const persistent of [false, true]) {
    const f = fixture(120);
    try {
      const release = f.acquire();
      let calls = 0, remaining = "";
      intercept(["rmdirSync"], (_, [path], next) => {
        if (basename(path) === "item") {
          remaining = path;
          calls++;
          throw Object.assign(new Error("owner"), { code: "EACCES" });
        }
        return next();
      }, () => assert.throws(release, /rmdir.*release-v2-.*item/));
      assert.equal(calls, 1);
      const name = ".obs-" + hash + "-999999-abc";
      const obs = join(f.root, name), done = join(f.root, name.replace(".obs-", ".obs-done-"));
      writeFileSync(obs, "1");
      writeFileSync(done, "sentinel");
      for (const path of [dirname(remaining), obs, done]) utimesSync(path, old, old);
      const hits = new Map<string, number>();
      const result = intercept(["rmdirSync", "unlinkSync"], (_, [path], next) => {
        if (path === remaining || path === obs) {
          hits.set(path, (hits.get(path) ?? 0) + 1);
          if (persistent || hits.get(path) === 1) throw Object.assign(new Error("injected"), { code });
        }
        return next();
      }, () => f.gc());
      assert.deepEqual([...hits.values()], persistent ? [5, 5] : [2, 2]);
      assert.deepEqual(result.errors.map(e => e.path).sort(), persistent ? [remaining, obs].sort() : []);
      assert.equal(result.deleted.length, persistent ? 0 : 2);
      assert.equal(readFileSync(done, "utf8"), "sentinel");
      assert.deepEqual(f.gc().errors, []);
      assert.deepEqual(readdirSync(f.root), [basename(done)]);
    } finally { f.cleanup(); }
  }
});

test("Windows retries detach under the same gate and never unlinks the public pid", windowsOnly, () => {
  const f = fixture(120);
  try {
    for (const persistent of [false, true]) {
      let calls = 0;
      const release = f.acquire();
      const before = fingerprint(f.path);
      intercept(["renameSync", "unlinkSync"], (op, [p], next) => {
        if (op === "unlinkSync") assert.notEqual(p, join(f.path, "pid"));
        if (op === "renameSync" && p === f.path) {
          assert.ok(readdirSync(f.root).includes(gate));
          calls++;
          if (persistent || calls === 1) throw Object.assign(new Error("busy"), { code: "EBUSY" });
        }
        return next();
      }, () => persistent ? assert.throws(release, { code: "EBUSY" }) : release());
      assert.equal(calls, persistent ? 25 : 2);
      if (persistent) {
        assert.deepEqual(fingerprint(f.path), before);
        assert.deepEqual(readdirSync(f.root), [hash]);
      } else f.empty();
    }
  } finally { f.cleanup(); }
});

test("Windows probe cache follows the locks root identity", windowsOnly, () => {
  const f = fixture(120);
  const probes = new Set<string>();
  try {
    intercept(["openSync"], (_, [p], next) => {
      if (String(p).includes(".wlk-p-")) probes.add(String(p));
      return next();
    }, () => {
      f.acquire()();
      f.acquire()();
      f.gc();
      assert.equal(probes.size, 1);
      fsLock.renameSync(f.root, f.root + "-old");
      f.acquire()();
      assert.equal(probes.size, 2);
      f.empty();
    });
  } finally { f.cleanup(); }
});

test("Windows capability probe rejects missing exclusive share or delete-on-close before mutation", windowsOnly, () => {
  for (const flag of [0x10000000, 0x40]) {
    const f = fixture(120);
    try {
      f.dir(hash + ".break", dead);
      const before = fingerprint(f.root);
      let hits = 0;
      const open = fsLock.openSync;
      intercept(["openSync"], (_, [path, flags, mode], next) => {
        if (String(path).includes(".wlk-p-") && typeof flags === "number") {
          hits++;
          return open(path, flags & ~flag, mode);
        }
        return next();
      }, () => {
        assert.equal(f.gc(true).deleted.length, 1);
        assert.equal(hits, 0);
        assert.throws(() => f.acquire(), { code: "ENOTSUP", message: /Node .*libuv/ });
        assert.equal(f.gc().errors.length, 1);
        assert.ok(hits >= 2);
      });
      assert.deepEqual(fingerprint(f.root), before);
      f.gc();
      f.empty();
    } finally { f.cleanup(); }
  }
});

test("Windows preserves unverifiable breakers, malformed records, aliases, links and busy gates", windowsOnly, () => {
  const f = fixture(120);
  try {
    const alias = f.dir(hash.toUpperCase(), dead);
    assert.throws(() => f.acquire(), LockHeldError);
    fsLock.renameSync(alias, f.path);
    const blocker = f.dir(hash + ".break", process.pid + " tok reader\n");
    assert.throws(() => f.acquire(), LockHeldError);
    writeFileSync(join(blocker, "pid"), "999999 extra token worker\n");
    assert.throws(() => f.acquire(), LockHeldError);
    writeFileSync(join(blocker, "pid"), dead);
    utimesSync(blocker, old, old);
    const name = ".new-999999-a";
    f.dir(name);
    const gates = [gate, ".wlk-a-" + createHash("sha256").update(name).digest("hex")];
    for (const n of gates) writeFileSync(join(f.root, n), "sentinel");
    for (const [i, raw] of ["999999 tok bad", "999999 tok apply\n\n", "999999 a-b gc", "a".repeat(4097)].entries()) {
      f.dir(".new-999999-1" + i, raw);
    }
    f.dir("bad.release-999999-aa", dead);
    const hard = f.dir(".new-999999-20", dead);
    fsLock.linkSync(join(hard, "pid"), join(f.base, "hard"));
    const before = fingerprint(f.root);
    for (const dry of [true, false]) {
      const result = f.gc(dry);
      assert.deepEqual(result.deleted, []);
      assert.deepEqual(result.errors, []);
      assert.deepEqual(fingerprint(f.root), before);
    }
    for (const n of gates) fsLock.unlinkSync(join(f.root, n));
    f.acquire()();
    assert.equal(existsSync(blocker), true);
    assert.equal(f.gc().deleted.length, 2);
  } finally { f.cleanup(); }
});

test("POSIX acquire, contend, inspect, release, recovery and GC never use Windows sidecars", { skip: process.platform === "win32" }, () => {
  const f = fixture(120);
  const attempts: string[] = [];
  try {
    intercept(["openSync", "mkdirSync", "renameSync", "unlinkSync", "rmdirSync", "writeFileSync", "chmodSync", "lstatSync"],
      (_, args, next) => {
        for (const p of args.slice(0, 2)) if (typeof p === "string" && /\.wlk-|\.release-v2-/.test(p)) attempts.push(p);
        return next();
      }, () => {
        const release = f.acquire();
        assert.throws(() => f.acquire(), LockHeldError);
        assert.equal(inspectLock(f.state, key).alive, true);
        release();
        f.dir(hash, dead);
        f.acquire()();
        f.dir(hash + ".break", dead);
        for (const dry of [true, false]) assert.equal(f.gc(dry).deleted.length, 1);
        f.empty();
      });
    assert.deepEqual(attempts, []);
  } finally { f.cleanup(); }
});
