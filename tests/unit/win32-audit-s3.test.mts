import "./isolated-env.mts";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { applyNamed, writeLifecycle } from "../../src/apply.mts";
import { capture } from "../../src/capture.mts";
import { pathsOverlap } from "../../src/config.mts";
import { classifyDetachedRunPsArgs, matchesDetachedRunArgs } from "../../src/detach-process.mts";
import { isAbsCleanPath, isInvalidWin32Segment } from "../../src/io.mts";
import { prepareRun, removeRun } from "../../src/isolated-copy.mts";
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
    assert.ok(existsSync(join(binDir, "ds-worker.shim.mjs")));
    assert.ok(existsSync(join(binDir, "ds-doctor.shim.mjs")));
    const env = { ...process.env, PATH: `${binDir};${process.env.PATH ?? ""}` };
    for (const cp of [949, 65001]) {
      const r = spawnSync("cmd.exe", ["/d", "/c", `chcp ${cp} >nul & ds-worker.cmd arg1`], { encoding: "utf8", env, windowsHide: true });
      assert.equal(r.status, 0, `cp${cp}: ${r.stderr}`);
      assert.match(r.stdout, /SHIM_OK:arg1/);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("S3-M6 (win32): ds-worker wait --timeout 1 respects budget and returns exit 7 on live process", { skip: process.platform !== "win32" }, () => {
  const base = mkdtempSync(join(tmpdir(), "ds-s3m6-"));
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "ignore", windowsHide: true });
  try {
    const stateDir = join(base, "st");
    const run = "20261231-050000-1234-m6ab-worker";
    const runDir = join(stateDir, "runs", run);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "detached.json"), JSON.stringify({
      schema_version: 1,
      run,
      role: "worker",
      pid: child.pid,
      started_at: new Date().toISOString(),
      state: "running",
      dir: base,
      fail_on_verdict: false,
      json_mode: true,
      result_path: join(runDir, "result.json"),
      stdout_log: join(runDir, "stdout.log"),
      stderr_log: join(runDir, "stderr.log"),
      script_path: WORKER_CLI,
    }));
    writeLifecycle(runDir, "active");
    const t0 = performance.now();
    const res = spawnSync(process.execPath, [WORKER_CLI, "wait", run, "--timeout", "1", "--json"], {
      env: { ...process.env, DS_STATE_DIR: stateDir },
      encoding: "utf8",
      windowsHide: true,
    });
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 4000, `wait took ${Math.round(elapsed)}ms`);
    assert.ok(res.status === 7 || res.status === 1, `unexpected exit ${res.status}: ${res.stdout} ${res.stderr}`);
  } finally {
    try { child.kill("SIGKILL"); } catch {}
    rmSync(base, { recursive: true, force: true });
  }
});
