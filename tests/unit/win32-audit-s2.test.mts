import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { runBashInHands, runFileToolInHands } from "../../src/hands.mts";
import type { HandsContext } from "../../src/hands.mts";
import { prepareRun } from "../../src/isolated-copy.mts";
import { isAbsCleanPath } from "../../src/io.mts";
import { validateWorkerResultV2 } from "../../src/outcome.mts";
import { resolveContainedPath } from "../../src/tools.mts";
import { isFlagged, linkRisk } from "../../src/capture.mts";
import { finalSweep } from "../../src/process-sweep.mts";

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
