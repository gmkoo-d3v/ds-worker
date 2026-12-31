import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { runBashInHands, runFileToolInHands } from "../../src/hands/hands.mts";
import type { HandsContext } from "../../src/hands/hands.mts";
import { prepareRun, removeRun } from "../../src/workspace/isolated-copy.mts";
import { isAbsCleanPath } from "../../src/platform/io.mts";
import { validateWorkerResultV2 } from "../../src/outcome/outcome.mts";
import { resolveContainedPath } from "../../src/tools/tools.mts";
import { isFlagged, linkRisk, capture } from "../../src/workspace/capture.mts";
import { finalSweep } from "../../src/platform/process-sweep.mts";
import { DeadlineExceeded } from "../../src/platform/process-watchdog.mts";
import { applyRun, readLifecycle, writeLifecycle } from "../../src/apply/apply.mts";
import { runGc } from "../../src/gc/gc.mts";

const IS_WIN32 = process.platform === "win32";

const makeCtx = (rootDir: string, cwd: string, runDir: string, stateDir: string): HandsContext => {
  const tmpDir = join(runDir, "tmp");
  const fakeHome = join(runDir, "home");
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });
  return {
    role: "worker",
    rootDir,
    cwd,
    runDir,
    tmpDir,
    fakeHome,
    stateDir,
    sandbox: "off",
    cancel: new AbortController().signal,
    redact: (s) => s,
    leaders: new Set<number>(),
    leaderStarts: new Map<number, string>(),
  };
};

test("F-01a (win32): runBashInHands succeeds when runDir/state path is >= 195 chars", { skip: !IS_WIN32 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-s2-f01a-"));
  try {
    const runDir = join(base, "a".repeat(55), "b".repeat(55), "c".repeat(55));
    const workDir = join(base, "w");
    mkdirSync(runDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    const res = await runBashInHands(makeCtx(workDir, workDir, runDir, base), "echo f01-ok");
    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 0);
    assert.equal(res.sweepOk, true);
    assert.equal(res.survivors.length, 0);
    assert.equal(res.output.includes("f01-ok"), true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("F-01b (win32): prepareRun succeeds on deep repo >= 285 chars and runBashInHands cleanly refuses cwd >= 258 chars", { skip: !IS_WIN32 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-s2-f01b-"));
  try {
    const repoRoot = join(base, "r1");
    mkdirSync(repoRoot, { recursive: true });
    spawnSync("git", ["init", "-q"], { cwd: repoRoot, encoding: "utf8" });
    spawnSync("git", ["config", "user.email", "t@t"], { cwd: repoRoot, encoding: "utf8" });
    spawnSync("git", ["config", "user.name", "t"], { cwd: repoRoot, encoding: "utf8" });
    writeFileSync(join(repoRoot, "a.txt"), "hello\n");
    spawnSync("git", ["add", "a.txt"], { cwd: repoRoot, encoding: "utf8" });
    spawnSync("git", ["commit", "-qm", "init"], { cwd: repoRoot, encoding: "utf8" });
    let deepDir = repoRoot;
    while (deepDir.length < 285) deepDir = join(deepDir, "subdir12345678901234567890");
    mkdirSync(deepDir, { recursive: true });
    const stateDir = join(base, "st");
    mkdirSync(stateDir, { recursive: true });
    const prep = prepareRun(stateDir, deepDir);
    assert.equal(existsSync(join(prep.work, "a.txt")), true);
    const refused = await runBashInHands(makeCtx(repoRoot, deepDir, prep.run, stateDir), "echo hi");
    assert.equal(refused.ok, false);
    assert.equal(refused.exitCode, 125);
    assert.equal(refused.sweepOk, true);
    assert.equal(refused.survivors.length, 0);
    assert.equal(refused.output.includes("258"), true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("F-02a (win32): isAbsCleanPath accepts canonical UNC paths and rejects device/malformed UNC paths", { skip: !IS_WIN32 }, () => {
  assert.equal(isAbsCleanPath("\\\\wsl.localhost\\Ubuntu-26.04\\tmp\\repo"), true);
  assert.equal(isAbsCleanPath("\\\\server\\share\\a\\b"), true);
  assert.equal(isAbsCleanPath("\\\\server\\share"), true);
  assert.equal(isAbsCleanPath("C:\\repo\\sub"), true);
  assert.equal(isAbsCleanPath("\\\\.\\pipe\\x"), false);
  assert.equal(isAbsCleanPath("\\\\?\\C:\\a"), false);
  assert.equal(isAbsCleanPath("\\\\server\\"), false);
  assert.equal(isAbsCleanPath("\\\\server"), false);
  assert.equal(isAbsCleanPath("\\\\server\\share\\..\\a"), false);
  assert.equal(isAbsCleanPath("\\\\server\\share\\a\\"), false);
  assert.equal(isAbsCleanPath("\\\\server\\share/a"), false);
});

test("F-02b (win32): validateWorkerResultV2 accepts canonical UNC target", { skip: !IS_WIN32 }, () => {
  const v = validateWorkerResultV2({
    schema_version: 2,
    role: "worker",
    outcome: "CLEAN_RESULT",
    execution: "completed",
    verdict: "DONE",
    exit: 0,
    status: "completed",
    sweep_ok: true,
    survivors: [],
    verify: null,
    verify_changes: null,
    changed_files: [],
    patch: "C:\\state\\runs\\r1\\change.patch",
    patch_sha256: "b".repeat(64),
    target: "\\\\wsl.localhost\\Ubuntu-26.04\\tmp\\repo",
    errors: [],
    base_tree: "a".repeat(40),
    work_tree: "a".repeat(40),
  });
  assert.equal(v.ok, true);
});

test("F-03 (win32): runBashInHands normalizes Win32 exit code > 255 to 125 and keeps V2 schema valid", { skip: !IS_WIN32 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-s2-f03-"));
  const prevBash = process.env.DS_GIT_BASH;
  try {
    const workDir = join(base, "w");
    mkdirSync(workDir, { recursive: true });
    const csPath = join(base, "exit300.cs");
    const exePath = join(base, "exit300.exe");
    writeFileSync(csPath, "class P { static int Main() { return 300; } }\n");
    const csc = join(process.env.WINDIR ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    const comp = spawnSync(csc, ["/nologo", "/optimize+", `/out:${exePath}`, csPath], { encoding: "utf8" });
    assert.equal(comp.status, 0, comp.stderr || comp.stdout);
    process.env.DS_GIT_BASH = exePath;
    const res = await runBashInHands(makeCtx(workDir, workDir, base, base), "echo ignored");
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 125);
    assert.equal(res.output.includes("[win32_raw_exit_code: 300]"), true);
    assert.equal(res.sweepOk, true);
    assert.equal(res.survivors.length, 0);
    const rec = {
      schema_version: 2,
      role: "worker",
      outcome: "VERIFY_FAILED",
      execution: "failed",
      verdict: "DONE",
      exit: 5,
      status: "failed",
      sweep_ok: true,
      survivors: [],
      verify: { command: "test", exit: res.exitCode, log: "C:\\state\\runs\\r1\\worker.verify" },
      verify_changes: null,
      changed_files: [],
      patch: "C:\\state\\runs\\r1\\change.patch",
      patch_sha256: "b".repeat(64),
      target: "\\\\wsl.localhost\\Ubuntu-26.04\\tmp\\repo",
      errors: [],
      base_tree: "a".repeat(40),
      work_tree: "a".repeat(40),
    };
    const v = validateWorkerResultV2(rec);
    assert.equal(v.ok, true);
    assert.equal(validateWorkerResultV2({ ...rec, verify: { command: "test", exit: 300, log: "C:\\state\\runs\\r1\\worker.verify" } }).ok, false);
  } finally {
    if (prevBash === undefined) delete process.env.DS_GIT_BASH;
    else process.env.DS_GIT_BASH = prevBash;
    rmSync(base, { recursive: true, force: true });
  }
});

test("F-04 (win32): resolveContainedPath rejects reserved names and trailing dot/space; isFlagged and linkRisk block ADS and trailing-space traversal", { skip: !IS_WIN32 }, () => {
  const base = mkdtempSync(join(tmpdir(), "ds-s2-f04-"));
  try {
    assert.throws(() => resolveContainedPath(base, base, "COM1.ts", { allowMissingLeaf: true }));
    assert.throws(() => resolveContainedPath(base, base, "notes.txt.", { allowMissingLeaf: true }));
    assert.throws(() => resolveContainedPath(base, base, "sub/file ", { createParents: true }));
    assert.throws(() => resolveContainedPath(base, base, ".. /weird.txt"));
    assert.equal(isFlagged(".mcp.json."), true);
    assert.equal(isFlagged(".claude /settings.json"), true);
    assert.equal(isFlagged(".envrc "), true);
    assert.equal(linkRisk("a/link", Buffer.from("README.md:secret")), "flag");
    assert.equal(linkRisk("a/link", Buffer.from("sub/file.txt:Zone.Identifier")), "flag");
    assert.equal(linkRisk("a/link", Buffer.from(".. /.. /outside")), "flag");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("F-05a (win32): clean runFileToolInHands and runBashInHands leave leaders empty and kill nested descendants", { skip: !IS_WIN32 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-s2-f05a-"));
  try {
    const workDir = join(base, "w");
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(workDir, "f.txt"), "ok\n");
    const fileCtx = makeCtx(workDir, workDir, base, base);
    const fRes = await runFileToolInHands(fileCtx, "read", { path: "f.txt" });
    assert.equal(fRes.ok, true);
    assert.equal(fRes.sweepOk, true);
    assert.equal(fileCtx.leaders?.size, 0);
    assert.equal(fileCtx.leaderStarts?.size, 0);
    const bashCtx = makeCtx(workDir, workDir, base, base);
    const bRes = await runBashInHands(bashCtx, "bash -c 'sleep 25 >/dev/null 2>&1 &' && echo done");
    assert.equal(bRes.ok, true);
    assert.equal(bRes.sweepOk, true);
    assert.equal(bRes.survivors.length, 0);
    assert.equal(bashCtx.leaders?.size, 0);
    assert.equal(bashCtx.leaderStarts?.size, 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("F-05b (win32): finalSweep dead-parent branch ignores 1-hour-later recycled PID children", { skip: !IS_WIN32 }, () => {
  const out = spawnSync(
    process.execPath,
    ["-e", "const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setTimeout(()=>{},15000)'],{stdio:'ignore',detached:true});console.log(process.pid+':'+c.pid);c.unref();"],
    { encoding: "utf8" },
  );
  assert.equal(out.status, 0);
  const [deadParentStr, childPidStr] = out.stdout.trim().split(":");
  const deadParent = Number(deadParentStr);
  const childPid = Number(childPidStr);
  assert.ok(Number.isInteger(deadParent) && deadParent > 0);
  assert.ok(Number.isInteger(childPid) && childPid > 0);
  try {
    const hourAgo = Date.now() - 3_600_000;
    const r1 = finalSweep(new Set([deadParent]), new Map([[deadParent, `floor:${hourAgo}:${hourAgo + 1000}`]]));
    assert.deepEqual(r1, { ok: true, survivors: [] });
    const r2 = finalSweep(new Set([deadParent]), new Map([[deadParent, `floor:${hourAgo}`]]));
    assert.deepEqual(r2, { ok: true, survivors: [] });
  } finally {
    try { process.kill(childPid, "SIGKILL"); } catch {}
  }
});

test("F-06 (win32): gitattributes enforces LF on cmd shims and shell scripts even under core.autocrlf=true", { skip: !IS_WIN32 }, () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
  const root = existsSync(join(repoRoot, ".gitattributes")) ? repoRoot : process.cwd();
  const raw = readFileSync(join(root, ".gitattributes"), "utf8");
  assert.equal(raw.includes("skills/worker/bin/* text eol=lf"), true);
  assert.equal(raw.includes("skills/worker/prompts/*.md text eol=lf"), true);
  assert.equal(raw.includes("tests/**/*.sh text eol=lf"), true);
  assert.equal(raw.includes("tests/unit/**/*.mts text eol=lf"), true);
  assert.equal(raw.startsWith("* text=auto eol=lf\n"), true);
  assert.equal(raw.includes("\r"), false);
  const attr = spawnSync(
    "git",
    ["-C", root, "check-attr", "eol", "--", "skills/worker/bin/ds-worker.cmd", "tests/test_types.sh"],
    { encoding: "utf8" },
  );
  assert.equal(attr.status, 0);
  assert.equal(attr.stdout.includes("eol: lf"), true);
  assert.equal(attr.stdout.split("\n").filter((l) => l.includes("eol: lf")).length, 2);
});

test("R2-F01 (win32): prepareRun -> create + modify -> capture -> applyRun -> runGc succeeds on WSL UNC share", { skip: !IS_WIN32 }, () => {
  const wslTmp = "\\\\wsl.localhost\\Ubuntu-26.04\\tmp";
  if (!existsSync(wslTmp)) return;
  const uncDir = join(wslTmp, `ds-r2f01-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  const stateDir = mkdtempSync(join(tmpdir(), "ds-r2f01-st-"));
  mkdirSync(uncDir, { recursive: true });
  writeFileSync(join(uncDir, "existing.txt"), "before\n");
  try {
    const prep = prepareRun(stateDir, uncDir, []);
    writeFileSync(join(prep.work, "new_file.txt"), "created\n");
    writeFileSync(join(prep.work, "existing.txt"), "after\n");
    const cap = capture(prep.run, prep.before, prep.excluded);
    assert.deepEqual([...cap.changed].sort(), ["existing.txt", "new_file.txt"]);
    writeFileSync(join(prep.run, "result.json"), JSON.stringify({
      schema_version: 2,
      role: "worker",
      outcome: "CLEAN_RESULT",
      execution: "completed",
      verdict: "DONE",
      exit: 0,
      status: "completed",
      sweep_ok: true,
      survivors: [],
      verify: null,
      verify_changes: null,
      changed_files: cap.changed,
      patch: cap.patch,
      patch_sha256: cap.sha256,
      target: prep.target,
      run: basename(prep.run),
      errors: [],
      base_tree: cap.baseTree,
      work_tree: cap.workTree,
    }));
    writeLifecycle(prep.run, "finalized");
    const applied = applyRun(prep.run, prep.target, false, stateDir);
    assert.equal(applied.code, 0, applied.message);
    assert.equal(readFileSync(join(uncDir, "new_file.txt"), "utf8"), "created\n");
    assert.equal(readFileSync(join(uncDir, "existing.txt"), "utf8"), "after\n");
    assert.equal(readLifecycle(prep.run)?.state, "applied");
    const gc = runGc(stateDir, { olderThanMs: 0, dryRun: false, includeUnapplied: false });
    assert.equal(gc.deleted.length, 1);
    assert.equal(gc.kept.length, 0);
    assert.equal(gc.errors.length, 0);
    assert.equal(existsSync(prep.run), false);
  } finally {
    rmSync(uncDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("R2-F02 (win32): prepareRun succeeds when Git repository root itself is >= 290 chars, honors info/exclude, and leaks zero ds-src-* dirs", { skip: !IS_WIN32 }, () => {
  const base = mkdtempSync(join(tmpdir(), "ds-r2f02-"));
  const shortRepo = join(base, "r");
  const stateDir = join(base, "st");
  mkdirSync(shortRepo, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  try {
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: shortRepo, encoding: "utf8" }).status, 0);
    assert.equal(spawnSync("git", ["config", "user.email", "t@t"], { cwd: shortRepo, encoding: "utf8" }).status, 0);
    assert.equal(spawnSync("git", ["config", "user.name", "t"], { cwd: shortRepo, encoding: "utf8" }).status, 0);
    writeFileSync(join(shortRepo, "tracked.txt"), "deep-ok\n");
    writeFileSync(join(shortRepo, "ignored.log"), "skip-me\n");
    mkdirSync(join(shortRepo, ".git", "info"), { recursive: true });
    writeFileSync(join(shortRepo, ".git", "info", "exclude"), "*.log\n");
    assert.equal(spawnSync("git", ["add", "tracked.txt"], { cwd: shortRepo, encoding: "utf8" }).status, 0);
    assert.equal(spawnSync("git", ["commit", "-qm", "init"], { cwd: shortRepo, encoding: "utf8" }).status, 0);
    let deepParent = join(base, "dp");
    while (join(deepParent, "repo_root").length < 290) {
      deepParent = join(deepParent, "d1234567890123456789012345");
    }
    mkdirSync(deepParent, { recursive: true });
    const deepRepoRoot = join(deepParent, "repo_root");
    assert.ok(deepRepoRoot.length >= 290);
    renameSync(shortRepo, deepRepoRoot);
    const beforeTmp = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("ds-src-")));
    const prep = prepareRun(stateDir, deepRepoRoot, []);
    try {
      assert.equal(readFileSync(join(prep.work, "tracked.txt"), "utf8"), "deep-ok\n");
      assert.equal(readFileSync(join(prep.run, "private.git", "info", "exclude"), "utf8").includes("*.log"), true);
      writeFileSync(join(prep.work, "new.log"), "skip-new\n");
      const cap = capture(prep.run, prep.before, prep.excluded, prep.ignoreRules);
      assert.equal(cap.ignored.includes("new.log"), true);
      assert.equal(cap.changed.includes("new.log"), false);
      assert.equal(readFileSync(join(deepRepoRoot, "tracked.txt"), "utf8"), "deep-ok\n");
      const leaked = readdirSync(tmpdir()).filter((n) => n.startsWith("ds-src-") && !beforeTmp.has(n));
      assert.deepEqual(leaked, []);
    } finally {
      removeRun(prep.run);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("R3-F01a (win32): empty or corrupt .git at >= 275 chars matches < 248 parity and deep >= 296 linked worktree succeeds", { skip: !IS_WIN32 }, () => {
  const base = mkdtempSync(join(tmpdir(), "ds-r3f01a-"));
  const stateDir = join(base, "st");
  mkdirSync(stateDir, { recursive: true });
  const beforeTmp = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("ds-src-")));
  try {
    const shortEmpty = join(base, "se");
    mkdirSync(join(shortEmpty, ".git"), { recursive: true });
    writeFileSync(join(shortEmpty, "f.txt"), "ok\n");
    const pShort = prepareRun(stateDir, shortEmpty, []);
    try {
      assert.equal(pShort.ignoreRules, false);
      assert.equal(existsSync(join(pShort.work, ".git")), false);
    } finally {
      removeRun(pShort.run);
    }

    let deepParent = join(base, "dp");
    while (join(deepParent, "empty_git").length < 275) {
      deepParent = join(deepParent, "e1234567890123456789012345");
    }
    const deepEmpty = join(deepParent, "empty_git");
    assert.ok(deepEmpty.length >= 275);
    mkdirSync(join(deepEmpty, ".git"), { recursive: true });
    writeFileSync(join(deepEmpty, "f.txt"), "ok\n");
    const pDeepEmpty = prepareRun(stateDir, deepEmpty, []);
    try {
      assert.equal(pDeepEmpty.ignoreRules, false);
      assert.equal(existsSync(join(pDeepEmpty.work, ".git")), false);
    } finally {
      removeRun(pDeepEmpty.run);
    }

    const deepCorrupt = join(deepParent, "corrupt_git");
    assert.ok(deepCorrupt.length >= 275);
    mkdirSync(deepCorrupt, { recursive: true });
    writeFileSync(join(deepCorrupt, ".git"), "not-a-valid-gitfile\n");
    writeFileSync(join(deepCorrupt, "f.txt"), "ok\n");
    assert.throws(() => prepareRun(stateDir, deepCorrupt, []));

    const mainRepo = join(base, "main");
    mkdirSync(mainRepo, { recursive: true });
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: mainRepo, encoding: "utf8" }).status, 0);
    assert.equal(spawnSync("git", ["config", "user.email", "t@t"], { cwd: mainRepo, encoding: "utf8" }).status, 0);
    assert.equal(spawnSync("git", ["config", "user.name", "t"], { cwd: mainRepo, encoding: "utf8" }).status, 0);
    writeFileSync(join(mainRepo, "wt.txt"), "from-wt\n");
    assert.equal(spawnSync("git", ["add", "wt.txt"], { cwd: mainRepo, encoding: "utf8" }).status, 0);
    assert.equal(spawnSync("git", ["commit", "-qm", "init"], { cwd: mainRepo, encoding: "utf8" }).status, 0);
    const shortWt = join(base, "wt");
    assert.equal(spawnSync("git", ["-c", "core.autocrlf=false", "worktree", "add", "-q", "-b", "wt-br", shortWt], { cwd: mainRepo, encoding: "utf8" }).status, 0);
    let wtParent = join(base, "wp");
    while (join(wtParent, "wt_root").length < 296) {
      wtParent = join(wtParent, "w1234567890123456789012345");
    }
    mkdirSync(wtParent, { recursive: true });
    const deepWt = join(wtParent, "wt_root");
    assert.ok(deepWt.length >= 296);
    renameSync(shortWt, deepWt);
    const pWt = prepareRun(stateDir, deepWt, []);
    try {
      assert.equal(pWt.ignoreRules, true);
      assert.equal(readFileSync(join(pWt.work, "wt.txt"), "utf8"), "from-wt\n");
      const headRes = spawnSync("git", ["-C", pWt.work, "rev-parse", "HEAD"], { encoding: "utf8" });
      assert.equal(headRes.status, 0, headRes.stderr);
    } finally {
      removeRun(pWt.run);
    }

    const leaked = readdirSync(tmpdir()).filter((n) => n.startsWith("ds-src-") && !beforeTmp.has(n));
    assert.deepEqual(leaked, []);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("R3-F01b (win32): >= 304-char UNC Git repo fails closed with dubious ownership matching < 248-char UNC parity", { skip: !IS_WIN32 }, () => {
  const wslTmp = "\\\\wsl.localhost\\Ubuntu-26.04\\tmp";
  if (!existsSync(wslTmp)) return;
  const tag = `ds-r3f01b-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const uncBase = join(wslTmp, tag);
  const stateDir = mkdtempSync(join(tmpdir(), "ds-r3f01b-st-"));
  const beforeTmp = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("ds-src-")));
  try {
    const initOut = spawnSync(
      "wsl",
      ["-d", "Ubuntu-26.04", "bash", "-lc", `set -e; mkdir -p /tmp/${tag}/short; git -C /tmp/${tag}/short init -q; git -C /tmp/${tag}/short config user.email t@t; git -C /tmp/${tag}/short config user.name t; echo ok > /tmp/${tag}/short/a.txt; git -C /tmp/${tag}/short add a.txt; git -C /tmp/${tag}/short commit -qm init`],
      { encoding: "utf8", windowsHide: true },
    );
    assert.equal(initOut.status, 0, initOut.stderr);
    const shortUnc = join(uncBase, "short");
    assert.throws(() => prepareRun(stateDir, shortUnc, []), /dubious ownership/i);

    let deepParent = join(uncBase, "u");
    while (join(deepParent, "repo").length < 304) {
      deepParent = join(deepParent, "u1234567890123456789012345");
    }
    mkdirSync(deepParent, { recursive: true });
    const deepUnc = join(deepParent, "repo");
    assert.ok(deepUnc.length >= 304);
    renameSync(shortUnc, deepUnc);
    assert.throws(() => prepareRun(stateDir, deepUnc, []), /dubious ownership/i);

    const leaked = readdirSync(tmpdir()).filter((n) => n.startsWith("ds-src-") && !beforeTmp.has(n));
    assert.deepEqual(leaked, []);
  } finally {
    rmSync(uncBase, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("R4-F01 (win32): evil process.cwd() .git/config safe.directory=* cannot bypass dubious ownership on < 248 or >= 306-char UNC Git repos", { skip: !IS_WIN32 }, () => {
  const localBase = mkdtempSync(join(tmpdir(), "ds-r4f01-"));
  const stateDir = join(localBase, "st");
  const evilCwd = join(localBase, "evil");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(evilCwd, ".git"), { recursive: true });
  writeFileSync(join(evilCwd, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n[safe]\n\tdirectory = *\n", "utf8");
  const wslTmp = "\\\\wsl.localhost\\Ubuntu-26.04\\tmp";
  if (!existsSync(wslTmp)) {
    rmSync(localBase, { recursive: true, force: true });
    return;
  }
  const tag = `ds-r4f01-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const uncBase = join(wslTmp, tag);
  const beforeTmp = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("ds-src-")));
  const origCwd = process.cwd();
  try {
    const initOut = spawnSync(
      "wsl",
      ["-d", "Ubuntu-26.04", "bash", "-lc", `set -e; mkdir -p /tmp/${tag}/short; git -C /tmp/${tag}/short init -q; git -C /tmp/${tag}/short config user.email t@t; git -C /tmp/${tag}/short config user.name t; echo ok > /tmp/${tag}/short/a.txt; git -C /tmp/${tag}/short add a.txt; git -C /tmp/${tag}/short commit -qm init`],
      { encoding: "utf8", windowsHide: true },
    );
    assert.equal(initOut.status, 0, initOut.stderr);
    const shortUnc = join(uncBase, "short");
    let deepParent = join(uncBase, "u");
    while (join(deepParent, "repo").length < 306) {
      deepParent = join(deepParent, "u1234567890123456789012345");
    }
    mkdirSync(deepParent, { recursive: true });
    const deepUnc = join(deepParent, "repo");
    assert.ok(deepUnc.length >= 306);

    process.chdir(evilCwd);
    assert.throws(() => prepareRun(stateDir, shortUnc, []), /dubious ownership/i);
    renameSync(shortUnc, deepUnc);
    assert.throws(() => prepareRun(stateDir, deepUnc, []), /dubious ownership/i);

    const leaked = readdirSync(tmpdir()).filter((n) => n.startsWith("ds-src-") && !beforeTmp.has(n));
    assert.deepEqual(leaked, []);
  } finally {
    process.chdir(origCwd);
    rmSync(uncBase, { recursive: true, force: true });
    rmSync(localBase, { recursive: true, force: true });
  }
});

test("R5-F01 (win32): >= 248-char SMB and WSL UNC paths match < 248-char fail-closed dubious-ownership and DeadlineExceeded parity", { skip: !IS_WIN32 }, () => {
  const localBase = mkdtempSync(join(tmpdir(), "ds-r5f01-"));
  const stateDir = join(localBase, "st");
  mkdirSync(stateDir, { recursive: true });
  const beforeTmp = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("ds-src-")));
  try {
    const smbAccessible = existsSync(`\\\\127.0.0.1\\C$\\Windows`);
    if (smbAccessible && /^[A-Za-z]:\\/.test(localBase) && localBase[0]!.toUpperCase() === "C") {
      const smbRepo = join(localBase, "smb_repo");
      mkdirSync(smbRepo, { recursive: true });
      assert.equal(spawnSync("git", ["-C", smbRepo, "init", "-q"], { encoding: "utf8", windowsHide: true }).status, 0);
      assert.equal(spawnSync("git", ["-C", smbRepo, "config", "user.email", "t@t"], { encoding: "utf8", windowsHide: true }).status, 0);
      assert.equal(spawnSync("git", ["-C", smbRepo, "config", "user.name", "t"], { encoding: "utf8", windowsHide: true }).status, 0);
      writeFileSync(join(smbRepo, "a.txt"), "hello\n", "utf8");
      assert.equal(spawnSync("git", ["-C", smbRepo, "add", "a.txt"], { encoding: "utf8", windowsHide: true }).status, 0);
      assert.equal(spawnSync("git", ["-C", smbRepo, "commit", "-qm", "init"], { encoding: "utf8", windowsHide: true }).status, 0);

      for (const host of ["127.0.0.1", "localhost", hostname()]) {
        const shortUnc = `\\\\${host}\\C$\\${smbRepo.slice(3)}`;
        assert.throws(() => prepareRun(stateDir, shortUnc, []), /fatal: detected dubious ownership/);
      }

      let deepParent = join(localBase, "dp");
      while (`\\\\127.0.0.1\\C$\\${join(deepParent, "smb_repo").slice(3)}`.length < 308) {
        deepParent = join(deepParent, "s1234567890123456789012345");
      }
      mkdirSync(deepParent, { recursive: true });
      const deepLocal = join(deepParent, "smb_repo");
      renameSync(smbRepo, deepLocal);

      for (const host of ["127.0.0.1", "localhost", hostname()]) {
        const deepUnc = `\\\\${host}\\C$\\${deepLocal.slice(3)}`;
        assert.ok(deepUnc.length >= 308);
        assert.throws(() => prepareRun(stateDir, deepUnc, []), /fatal: detected dubious ownership/);
      }

      const deepSmbSample = `\\\\127.0.0.1\\C$\\${deepLocal.slice(3)}`;
      assert.throws(
        () => prepareRun(stateDir, deepSmbSample, [], performance.now() - 1),
        (err: unknown) => err instanceof DeadlineExceeded,
      );

      const nonGitLocal = join(deepParent, "no_git");
      mkdirSync(nonGitLocal, { recursive: true });
      writeFileSync(join(nonGitLocal, "f.txt"), "ok\n", "utf8");
      const pNoGit = prepareRun(stateDir, `\\\\127.0.0.1\\C$\\${nonGitLocal.slice(3)}`, []);
      try {
        assert.equal(pNoGit.ignoreRules, false);
      } finally {
        removeRun(pNoGit.run);
      }

      const emptyGitLocal = join(deepParent, "empty_git");
      mkdirSync(join(emptyGitLocal, ".git"), { recursive: true });
      writeFileSync(join(emptyGitLocal, "f.txt"), "ok\n", "utf8");
      const pEmptyGit = prepareRun(stateDir, `\\\\127.0.0.1\\C$\\${emptyGitLocal.slice(3)}`, []);
      try {
        assert.equal(pEmptyGit.ignoreRules, false);
      } finally {
        removeRun(pEmptyGit.run);
      }

      const badGitFileLocal = join(deepParent, "bad_gitfile");
      mkdirSync(badGitFileLocal, { recursive: true });
      writeFileSync(join(badGitFileLocal, ".git"), "gitdir: ./does_not_exist\n", "utf8");
      writeFileSync(join(badGitFileLocal, "f.txt"), "ok\n", "utf8");
      assert.throws(
        () => prepareRun(stateDir, `\\\\127.0.0.1\\C$\\${badGitFileLocal.slice(3)}`, []),
        /fatal: detected dubious ownership/,
      );
    }

    const leaked = readdirSync(tmpdir()).filter((n) => n.startsWith("ds-src-") && !beforeTmp.has(n));
    assert.deepEqual(leaked, []);
  } finally {
    rmSync(localBase, { recursive: true, force: true });
  }
});
