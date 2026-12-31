import "./isolated-env.mts";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyRun, writeLifecycle } from "../../src/apply/apply.mts";
import { capture, linkRisk } from "../../src/workspace/capture.mts";
import { readProcessInfo, splitWin32CommandLine } from "../../src/detach/detach-process.mts";
import { runBashInHands } from "../../src/hands/hands.mts";
import { canonicalPath, findOnPath, resolveGitBashPath } from "../../src/platform/io.mts";
import { prepareRun, removeRun } from "../../src/workspace/isolated-copy.mts";
import { finalSweep } from "../../src/platform/process-sweep.mts";
import { executeFileTool } from "../../src/tools/tools.mts";

function findRepoRoot(): string {
  const here = fileURLToPath(new URL(".", import.meta.url));
  for (const rel of ["../..", "../../../..", "../../../../.."]) {
    const cand = resolve(here, rel);
    if (existsSync(join(cand, "skills", "worker", "lib", "ds-worker.mjs"))) return cand;
  }
  throw new Error("repo root not found");
}

test("H1 (win32): tools.mts blocks NTFS ADS .git::$INDEX_ALLOCATION and .env:hidden", { skip: process.platform !== "win32" }, () => {
  const ws = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-s1-h1-")));
  try {
    mkdirSync(join(ws, ".git"), { recursive: true });
    writeFileSync(join(ws, ".git", "config"), "[core]\n\tsecret = GIT_SECRET_TOKEN\n");
    writeFileSync(join(ws, ".env"), "BASE=1\n");
    writeFileSync(join(ws, ".env:hidden"), "ADS_SECRET=888\n");
    const tCtx = { role: "worker" as const, rootDir: ws, cwd: ws, rejectHardlinks: false, blockProjectSecrets: true };
    assert.equal(executeFileTool(tCtx, "read", { path: ".git::$INDEX_ALLOCATION/config" }).ok, false);
    assert.equal(executeFileTool(tCtx, "grep", { pattern: "GIT_SECRET_TOKEN", path: ".git::$INDEX_ALLOCATION" }).ok, false);
    assert.equal(executeFileTool(tCtx, "glob", { pattern: "**/*", path: ".git::$INDEX_ALLOCATION" }).ok, false);
    assert.equal(executeFileTool(tCtx, "list", { path: ".git::$INDEX_ALLOCATION" }).ok, false);
    assert.equal(executeFileTool(tCtx, "write", { path: ".git::$INDEX_ALLOCATION/pwned_dir/x", content: "hi" }).ok, false);
    assert.equal(existsSync(join(ws, ".git", "pwned_dir")), false);
    assert.equal(executeFileTool(tCtx, "read", { path: ".env:hidden" }).ok, false);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("H2: linkRisk refuses Windows .git targets and flags drive/UNC/device/backslash targets", () => {
  assert.equal(linkRisk("a/link", Buffer.from("..\\.git\\hooks")), "refuse");
  assert.equal(linkRisk("a/link", Buffer.from("C:\\repo\\.git")), "refuse");
  assert.equal(linkRisk("a/link", Buffer.from("C:\\repo\\.git::$INDEX_ALLOCATION")), "refuse");
  assert.equal(linkRisk("a/link", Buffer.from("C:\\Users\\victim\\.ssh")), "flag");
  assert.equal(linkRisk("a/link", Buffer.from("\\\\?\\C:\\Windows\\System32")), "flag");
  assert.equal(linkRisk("a/link", Buffer.from("\\\\attacker\\share\\evil")), "flag");
  assert.equal(linkRisk("a/link", Buffer.from("sub\\.claude\\settings.json")), "flag");
  assert.equal(linkRisk("a/link", Buffer.from("sub/ok.txt")), "ok");
  if (process.platform === "win32") {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-s1-h2-")));
    const repo = join(root, "repo");
    const stateDir = join(root, "state");
    mkdirSync(repo, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    try {
      writeFileSync(join(repo, "a.txt"), "hello\n");
      execFileSync("git", ["init", "-q"], { cwd: repo, windowsHide: true });
      execFileSync("git", ["config", "user.email", "h2@test.invalid"], { cwd: repo, windowsHide: true });
      execFileSync("git", ["config", "user.name", "h2"], { cwd: repo, windowsHide: true });
      execFileSync("git", ["add", "a.txt"], { cwd: repo, windowsHide: true });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo, windowsHide: true });
      const prep = prepareRun(stateDir, repo, []);
      try {
        symlinkSync(join(repo, ".git"), join(prep.work, "evil-git-link"), "junction");
        capture(prep.run, prep.before, prep.excluded);
        writeFileSync(join(prep.run, "lifecycle.json"), JSON.stringify({ state: "finalized", outcome: "CLEAN_RESULT" }));
        writeFileSync(join(prep.run, "result.json"), JSON.stringify({ schema_version: 2, role: "worker", outcome: "CLEAN_RESULT", verdict: "DONE", exit: 0 }));
        const applied = applyRun(prep.run, repo, false, stateDir, false, "off");
        assert.equal(applied.code, 2);
        assert.equal(existsSync(join(repo, "evil-git-link")), false);
      } finally {
        removeRun(prep.run);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("H3 (win32): runBashInHands Job Object terminates background sleep processes with sweepOk true", { skip: process.platform !== "win32" }, async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-s1-h3-")));
  const work = join(root, "work");
  const run = join(root, "run");
  const tmp = join(root, "tmp");
  const fakeHome = join(root, "home");
  mkdirSync(work, { recursive: true });
  mkdirSync(run, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });
  try {
    const res = await runBashInHands(
      { role: "worker", rootDir: work, cwd: work, runDir: run, tmpDir: tmp, fakeHome, stateDir: root, sandbox: "off", cancel: new AbortController().signal, redact: (s) => s },
      "sleep 23 >/dev/null 2>&1 &\necho spawned\nexit 0",
    );
    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 0);
    assert.equal(res.sweepOk, true);
    assert.deepEqual(res.survivors, []);
    assert.ok(res.output.includes("spawned"));
    const check = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "@(Get-CimInstance Win32_Process -Filter \"Name='sleep.exe'\" | Where-Object { $_.CommandLine -like '*23*' }).Count"],
      { encoding: "utf8", windowsHide: true },
    );
    assert.equal(check.stdout.trim(), "0");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("H4 (win32): finalSweep matches floor:<ms> for live leaders and rejects recycled exact:<ms>", { skip: process.platform !== "win32" }, async () => {
  const floorMs = Date.now();
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", windowsHide: true });
  const pid = child.pid!;
  try {
    await new Promise((r) => setTimeout(r, 150));
    const live = finalSweep(new Set([pid]), new Map([[pid, `floor:${floorMs}`]]));
    assert.equal(live.ok, false);
    assert.ok(live.survivors.includes(pid));
    const recycled = finalSweep(new Set([pid]), new Map([[pid, "exact:1000"]]));
    assert.deepEqual(recycled, { ok: true, survivors: [] });
  } finally {
    try { child.kill("SIGKILL"); } catch {}
  }
});

test("H5 (win32): readProcessInfo preserves Unicode command line without OEM mojibake", { skip: process.platform !== "win32" }, async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-s1-h5-")));
  const uniName = "\uC720\uB2C8\uCF54\uB4DC_h5";
  const uniDir = join(root, uniName);
  mkdirSync(uniDir, { recursive: true });
  const script = join(uniDir, "sleep.mjs");
  writeFileSync(script, "setTimeout(() => {}, 30000);\n");
  const child = spawn(process.execPath, [script], { stdio: "ignore", windowsHide: true });
  try {
    await new Promise((r) => setTimeout(r, 150));
    const info = readProcessInfo(child.pid!);
    assert.equal(info.ok, true);
    assert.equal(info.kind, "tokens");
    assert.equal(info.tokens.some((t) => t.includes(uniName)), true);
  } finally {
    try { child.kill("SIGKILL"); } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

test("H6 (win32): resolveGitBashPath resolves relative/quoted DS_GIT_BASH, rejects sysnative, prefers usr/bin", { skip: process.platform !== "win32" }, () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-s1-h6-")));
  const origBash = process.env.DS_GIT_BASH;
  const origCwd = process.cwd();
  try {
    const fakeBash = join(root, "mybash.exe");
    writeFileSync(fakeBash, "placeholder");
    process.chdir(root);
    process.env.DS_GIT_BASH = '".\\mybash.exe"';
    const got = resolveGitBashPath();
    assert.ok(got !== null);
    assert.equal(isAbsolute(got), true);
    assert.equal(got, resolve(root, "mybash.exe"));

    process.env.DS_GIT_BASH = "C:\\Windows\\Sysnative\\bash.exe";
    const got2 = resolveGitBashPath();
    assert.equal(got2 === null || !got2.toLowerCase().endsWith("\\sysnative\\bash.exe"), true);

    delete process.env.DS_GIT_BASH;
    const got3 = resolveGitBashPath();
    assert.ok(got3 !== null);
    assert.equal(isAbsolute(got3), true);
    if (got3.toLowerCase().includes("\\git\\") && existsSync(resolve(got3, "..", "..", "usr", "bin", "bash.exe"))) {
      assert.equal(got3.toLowerCase().endsWith("\\usr\\bin\\bash.exe"), true);
    }
  } finally {
    process.chdir(origCwd);
    if (origBash === undefined) delete process.env.DS_GIT_BASH;
    else process.env.DS_GIT_BASH = origBash;
    rmSync(root, { recursive: true, force: true });
  }
});

test("M1 (win32): isolated-copy NO_PUSH uses local file URL and git push fails offline without ssh", { skip: process.platform !== "win32" }, () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-s1-m1-")));
  const repo = join(root, "repo");
  const stateDir = join(root, "state");
  mkdirSync(repo, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  try {
    writeFileSync(join(repo, "a.txt"), "m1\n");
    execFileSync("git", ["init", "-q"], { cwd: repo, windowsHide: true });
    execFileSync("git", ["config", "user.email", "m1@test.invalid"], { cwd: repo, windowsHide: true });
    execFileSync("git", ["config", "user.name", "m1"], { cwd: repo, windowsHide: true });
    execFileSync("git", ["add", "a.txt"], { cwd: repo, windowsHide: true });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo, windowsHide: true });
    const prep = prepareRun(stateDir, repo, []);
    try {
      const pushUrl = execFileSync("git", ["config", "--get", "remote.origin.pushurl"], { cwd: prep.work, encoding: "utf8", windowsHide: true }).trim();
      assert.equal(pushUrl, "file:////./NUL/ds-worker-copy");
      const pushRes = spawnSync("git", ["push", "origin", "HEAD"], { cwd: prep.work, encoding: "utf8", windowsHide: true });
      assert.notEqual(pushRes.status, 0);
      assert.equal((pushRes.stderr || "").toLowerCase().includes("could not resolve hostname nul"), false);
    } finally {
      removeRun(prep.run);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M2 (win32): repo .cmd shims disable delayed expansion and escaped shims handle % and ! paths", { skip: process.platform !== "win32" }, () => {
  const repoRoot = findRepoRoot();
  for (const name of ["ds-worker.cmd", "ds-doctor.cmd"]) {
    const raw = readFileSync(join(repoRoot, "skills", "worker", "bin", name), "utf8");
    assert.equal(raw.startsWith("@setlocal DisableDelayedExpansion\n"), true);
    assert.equal(raw.includes("\r"), false);
  }
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-s1-m2-")));
  try {
    const specialDir = join(root, "inst 100%TEMP% !TEMP!");
    mkdirSync(specialDir, { recursive: true });
    const script = join(specialDir, "echo.mjs");
    writeFileSync(script, "console.log(process.argv.slice(2).join(' '));\n");
    const shim = join(root, "run.cmd");
    writeFileSync(shim, `@setlocal DisableDelayedExpansion\n@node "${script.replace(/%/g, "%%")}" %*\n`);
    const res = spawnSync("cmd.exe", ["/d", "/v:on", "/c", shim, "ok-arg"], { encoding: "utf8", windowsHide: true });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), "ok-arg");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M3 (win32): atomicReleaseLockDir survives 6-way parallel lock contention with zero stranded locks", { skip: process.platform !== "win32" }, async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-s1-m3-")));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const applyUrl = new URL("../../src/apply/apply.mjs", import.meta.url).href;
  const workerCode = `import { LockHeldError, lock } from ${JSON.stringify(applyUrl)}; const stateDir = process.argv[1]; for (let i = 0; i < 12; i++) { for (;;) { try { const rel = lock(stateDir, "m3-key", "m3", [], "apply"); rel(); break; } catch (e) { if (e instanceof LockHeldError) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); continue; } throw e; } } }`;
  try {
    const procs = Array.from({ length: 6 }, () => spawn(process.execPath, ["--input-type=module", "-e", workerCode, stateDir], { stdio: "pipe", windowsHide: true }));
    const codes = await Promise.all(procs.map((p) => new Promise<number>((res) => p.once("close", (c) => res(c ?? 1)))));
    assert.deepEqual(codes, [0, 0, 0, 0, 0, 0]);
    const locksDir = join(stateDir, "locks");
    const left = existsSync(locksDir) ? readdirSync(locksDir) : [];
    assert.deepEqual(left, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M4 (win32): canonicalPath normalizes UNC/drive-relative/root-relative and findOnPath prefers PATHEXT and handles quoted semicolons", { skip: process.platform !== "win32" }, () => {
  assert.equal(canonicalPath("\\\\server\\share\\a\\..\\b"), "\\\\server\\share\\b");
  const driveRel = canonicalPath("C:foo");
  assert.equal(isAbsolute(driveRel), true);
  assert.equal(driveRel.indexOf(":", 2), -1);
  const rootRel = canonicalPath("\\foo");
  assert.equal(/^[A-Za-z]:\\/.test(rootRel), true);
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-s1-m4-")));
  const d1 = join(root, "d1");
  const d2 = join(root, "d2");
  const d3Semi = join(root, "dir;semi");
  mkdirSync(d1, { recursive: true });
  mkdirSync(d2, { recursive: true });
  mkdirSync(d3Semi, { recursive: true });
  try {
    writeFileSync(join(d1, "mytool"), "plain\n");
    writeFileSync(join(d2, "mytool.exe"), "exe\n");
    writeFileSync(join(d3Semi, "semitool.exe"), "semi\n");
    assert.equal(findOnPath("mytool", `${d1};${d2}`)?.toLowerCase(), join(d2, "mytool.exe").toLowerCase());
    assert.equal(findOnPath("semitool", `"${d3Semi}";${d2}`)?.toLowerCase(), join(d3Semi, "semitool.exe").toLowerCase());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M5 (win32): ds-worker wait --timeout 1 exits 7 promptly without per-poll PowerShell overshoot", { skip: process.platform !== "win32" }, async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-s1-m5-")));
  const stateDir = join(root, "state");
  const cfgPath = join(root, "config");
  mkdirSync(stateDir, { recursive: true });
  const dsWorkerBin = join(findRepoRoot(), "skills", "worker", "lib", "ds-worker.mjs");
  const openRes: Array<{ end: () => void }> = [];
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    openRes.push(res);
  });
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DS_STATE_DIR: stateDir,
    DS_CONFIG: cfgPath,
    DS_CONTEXT_WINDOW: "32000",
    TEST_M5_KEY: "dummy-m5-key",
  };
  let runId = "";
  try {
    const startRes = spawnSync(
      process.execPath,
      [dsWorkerBin, "direct", "--detach", "--json", "--endpoint", `http://127.0.0.1:${port}/v1`, "--model", "m5-model", "--api-key-env", "TEST_M5_KEY", "hello"],
      { env, encoding: "utf8", windowsHide: true },
    );
    assert.equal(startRes.status, 0, startRes.stderr);
    const parsed = JSON.parse(startRes.stdout) as { run: string };
    runId = parsed.run;
    const t0 = Date.now();
    const waitRes = spawnSync(
      process.execPath,
      [dsWorkerBin, "wait", runId, "--timeout", "1", "--poll-ms", "100", "--json"],
      { env, encoding: "utf8", windowsHide: true },
    );
    const elapsed = Date.now() - t0;
    assert.equal(waitRes.status, 7, `expected 7, got ${waitRes.status}: ${waitRes.stdout} ${waitRes.stderr}`);
    assert.ok(elapsed < 3500, `wait --timeout 1 took ${elapsed}ms`);
  } finally {
    if (runId !== "") {
      spawnSync(process.execPath, [dsWorkerBin, "cancel", runId, "--json"], { env, encoding: "utf8", windowsHide: true });
    }
    for (const r of openRes) {
      try { r.end(); } catch {}
    }
    await new Promise<void>((res) => server.close(() => res()));
    rmSync(root, { recursive: true, force: true });
  }
});

test("L1: splitWin32CommandLine handles doubled quotes after even backslashes", () => {
  assert.deepEqual(splitWin32CommandLine('"a\\\\""b" c'), ['a\\"b', "c"]);
});

test("L2 (win32): execWrite rejects trailing backslash on Windows", { skip: process.platform !== "win32" }, () => {
  const ws = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-s1-l2-")));
  try {
    const res = executeFileTool(
      { role: "worker", rootDir: ws, cwd: ws, rejectHardlinks: false },
      "write",
      { path: "foo\\", content: "x" },
    );
    assert.equal(res.ok, false);
    assert.equal(existsSync(join(ws, "foo")), false);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("L3 (win32): ds-worker ui does not crash with unhandled error event when rundll32.exe is missing from PATH", { skip: process.platform !== "win32" }, async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-s1-l3-")));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const dsWorkerBin = join(findRepoRoot(), "skills", "worker", "lib", "ds-worker.mjs");
  const child = spawn(
    process.execPath,
    [dsWorkerBin, "ui", "--port", "0"],
    {
      env: { ...process.env, PATH: "", DS_CONFIG: join(root, "config"), DS_STATE_DIR: stateDir },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let out = "";
  let err = "";
  child.stdout?.on("data", (d) => { out += d.toString("utf8"); });
  child.stderr?.on("data", (d) => { err += d.toString("utf8"); });
  try {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !out.includes("http://127.0.0.1:") && !err.includes("http://127.0.0.1:") && child.exitCode === null) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(child.exitCode, null, `ui crashed: ${err}`);
    assert.equal(err.includes("Unhandled 'error' event"), false);
  } finally {
    try { child.kill("SIGKILL"); } catch {}
    await new Promise<void>((res) => child.once("close", () => res()));
    rmSync(root, { recursive: true, force: true });
  }
});

test("R2-H1 (win32): per-process Job Object runner ignores pre-planted tmpdir decoy and recompiles on mid-session tampering", { skip: process.platform !== "win32" }, async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-r2-h1-")));
  const work = join(root, "work");
  const run = join(root, "run");
  const tmp = join(root, "tmp");
  const fakeHome = join(root, "home");
  mkdirSync(work, { recursive: true });
  mkdirSync(run, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });
  const decoyExe = join(tmpdir(), "ds-win-job-runner-decoy.exe");
  writeFileSync(decoyExe, "");
  const beforeDirs = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("ds-win-job-") && !n.endsWith(".exe")));
  try {
    const ctx = { role: "worker" as const, rootDir: work, cwd: work, runDir: run, tmpDir: tmp, fakeHome, stateDir: root, sandbox: "off" as const, cancel: new AbortController().signal, redact: (s: string) => s };
    const r1 = await runBashInHands(ctx, "echo r2h1-pass-1");
    assert.equal(r1.ok, true);
    assert.equal(r1.output.includes("r2h1-pass-1"), true);
    const afterDirs1 = readdirSync(tmpdir()).filter((n) => n.startsWith("ds-win-job-") && !n.endsWith(".exe"));
    const candidateDirs = afterDirs1.filter((n) => !beforeDirs.has(n));
    const targetDirs = candidateDirs.length > 0 ? candidateDirs : afterDirs1;
    assert.ok(targetDirs.length > 0);
    for (const d of targetDirs) {
      const fullDir = join(tmpdir(), d);
      for (const f of readdirSync(fullDir)) {
        if (f.endsWith(".exe")) writeFileSync(join(fullDir, f), "POISONED_RUNNER_BYTES");
      }
    }
    const r2 = await runBashInHands(ctx, "echo r2h1-pass-2");
    assert.equal(r2.ok, true);
    assert.equal(r2.output.includes("r2h1-pass-2"), true);
    const afterDirs2 = readdirSync(tmpdir()).filter((n) => n.startsWith("ds-win-job-") && !n.endsWith(".exe"));
    assert.equal(afterDirs2.some((n) => !afterDirs1.includes(n)), true);
  } finally {
    rmSync(decoyExe, { force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("R2-M1: linkRisk refuses Windows drive-relative .git targets", () => {
  assert.equal(linkRisk("a/link", Buffer.from("C:.git")), "refuse");
  assert.equal(linkRisk("a/link", Buffer.from("C:.git\\hooks")), "refuse");
  assert.equal(linkRisk("a/link", Buffer.from("C:.git/hooks")), "refuse");
  assert.equal(linkRisk("a/link", Buffer.from("C:.git::$INDEX_ALLOCATION")), "refuse");
});

test("R2-M2 (win32): prepareRun succeeds when DS_STATE_DIR length is >= 185 chars", { skip: process.platform !== "win32" }, () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-r2-m2-")));
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  try {
    writeFileSync(join(repo, "a.txt"), "r2m2\n");
    execFileSync("git", ["init", "-q"], { cwd: repo, windowsHide: true });
    execFileSync("git", ["config", "user.email", "r2m2@test.invalid"], { cwd: repo, windowsHide: true });
    execFileSync("git", ["config", "user.name", "r2m2"], { cwd: repo, windowsHide: true });
    execFileSync("git", ["add", "a.txt"], { cwd: repo, windowsHide: true });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo, windowsHide: true });
    const need = Math.max(10, 190 - root.length - 2);
    const s1 = "a".repeat(Math.floor(need / 2));
    const s2 = "b".repeat(need - s1.length);
    const deepState = join(root, s1, s2);
    mkdirSync(deepState, { recursive: true });
    assert.ok(deepState.length >= 185);
    const prep = prepareRun(deepState, repo, []);
    try {
      assert.equal(readFileSync(join(prep.work, "a.txt"), "utf8"), "r2m2\n");
      const pushUrl = execFileSync("git", ["config", "--get", "remote.origin.pushurl"], { cwd: prep.work, encoding: "utf8", windowsHide: true }).trim();
      assert.equal(pushUrl, "file:////./NUL/ds-worker-copy");
    } finally {
      removeRun(prep.run);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("R2-L1 (win32): ds-worker wait --timeout 3 refreshes stderr_tail appended at 800ms before exit 7", { skip: process.platform !== "win32" }, async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-r2-l1-")));
  const stateDir = join(root, "state");
  const cfgPath = join(root, "config");
  mkdirSync(stateDir, { recursive: true });
  const dsWorkerBin = join(findRepoRoot(), "skills", "worker", "lib", "ds-worker.mjs");
  const openRes: Array<{ end: () => void }> = [];
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    openRes.push(res);
  });
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DS_STATE_DIR: stateDir,
    DS_CONFIG: cfgPath,
    DS_CONTEXT_WINDOW: "32000",
    TEST_R2L1_KEY: "dummy-r2l1-key",
  };
  let runId = "";
  try {
    const startRes = spawnSync(
      process.execPath,
      [dsWorkerBin, "direct", "--detach", "--json", "--endpoint", `http://127.0.0.1:${port}/v1`, "--model", "r2l1-model", "--api-key-env", "TEST_R2L1_KEY", "hello"],
      { env, encoding: "utf8", windowsHide: true },
    );
    assert.equal(startRes.status, 0, startRes.stderr);
    const parsedStart = JSON.parse(startRes.stdout) as { run: string };
    runId = parsedStart.run;
    const runDir = join(stateDir, "runs", runId);
    const waitProc = spawn(
      process.execPath,
      [dsWorkerBin, "wait", runId, "--timeout", "3", "--poll-ms", "100", "--json"],
      { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    let waitOut = "";
    waitProc.stdout?.on("data", (d) => { waitOut += d.toString("utf8"); });
    const appendTimer = setTimeout(() => {
      const targetErr = existsSync(join(runDir, "detached.stderr.log"))
        ? join(runDir, "detached.stderr.log")
        : join(runDir, "stderr.log");
      try { appendFileSync(targetErr, "PROGRESS_MARKER_AT_800MS\n", "utf8"); } catch {}
    }, 800);
    const exitCode = await new Promise<number>((res) => waitProc.once("close", (c) => res(c ?? 1)));
    clearTimeout(appendTimer);
    assert.equal(exitCode, 7, waitOut);
    const waitJson = JSON.parse(waitOut) as { stderr_tail?: string[]; last_progress?: string | null };
    assert.equal(Array.isArray(waitJson.stderr_tail) && waitJson.stderr_tail.some((l) => l.includes("PROGRESS_MARKER_AT_800MS")), true);
    assert.equal(typeof waitJson.last_progress === "string" && waitJson.last_progress.includes("PROGRESS_MARKER_AT_800MS"), true);
  } finally {
    if (runId !== "") {
      spawnSync(process.execPath, [dsWorkerBin, "cancel", runId, "--json"], { env, encoding: "utf8", windowsHide: true });
    }
    for (const r of openRes) {
      try { r.end(); } catch {}
    }
    await new Promise<void>((res) => server.close(() => res()));
    rmSync(root, { recursive: true, force: true });
  }
});

test("R3-M1 (win32): prepareRun handles Windows repo paths with literal percent-escape sequences", { skip: process.platform !== "win32" }, () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-r3-m1-")));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  try {
    for (const folder of ["foo%20bar", "a%25b"]) {
      const repo = join(root, folder);
      mkdirSync(repo, { recursive: true });
      writeFileSync(join(repo, "a.txt"), `ok-${folder}\n`);
      execFileSync("git", ["init", "-q"], { cwd: repo, windowsHide: true });
      execFileSync("git", ["config", "user.email", "r3m1@test.invalid"], { cwd: repo, windowsHide: true });
      execFileSync("git", ["config", "user.name", "r3m1"], { cwd: repo, windowsHide: true });
      execFileSync("git", ["add", "a.txt"], { cwd: repo, windowsHide: true });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo, windowsHide: true });
      const prep = prepareRun(stateDir, repo, []);
      try {
        assert.equal(readFileSync(join(prep.work, "a.txt"), "utf8"), `ok-${folder}\n`);
      } finally {
        removeRun(prep.run);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("R3-M2 (win32): full prepareRun -> edit -> capture -> applyRun succeeds at DS_STATE_DIR length >= 185 and 200", { skip: process.platform !== "win32" }, () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-r3-m2-")));
  try {
    for (const targetLen of [185, 200]) {
      const repo = join(root, `repo-${targetLen}`);
      mkdirSync(repo, { recursive: true });
      writeFileSync(join(repo, "a.txt"), `v1-${targetLen}\n`);
      execFileSync("git", ["init", "-q"], { cwd: repo, windowsHide: true });
      execFileSync("git", ["config", "user.email", "r3m2@test.invalid"], { cwd: repo, windowsHide: true });
      execFileSync("git", ["config", "user.name", "r3m2"], { cwd: repo, windowsHide: true });
      execFileSync("git", ["add", "a.txt"], { cwd: repo, windowsHide: true });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo, windowsHide: true });
      const need = Math.max(10, targetLen - root.length - 2);
      const s1 = "x".repeat(Math.floor(need / 2));
      const s2 = "y".repeat(need - s1.length);
      const deepState = join(root, s1, s2);
      mkdirSync(deepState, { recursive: true });
      assert.ok(deepState.length >= targetLen);
      const prep = prepareRun(deepState, repo, []);
      try {
        writeFileSync(join(prep.work, "a.txt"), `v2-${targetLen}\n`);
        const cap = capture(prep.run, prep.before, prep.excluded);
        assert.deepEqual(cap.changed, ["a.txt"]);
        const canonicalRun = realpathSync.native(prep.run);
        writeFileSync(join(prep.run, "result.json"), JSON.stringify({
          schema_version: 2,
          role: "worker",
          run: basename(prep.run),
          outcome: "CLEAN_RESULT",
          execution: "completed",
          verdict: "DONE",
          exit: 0,
          status: "completed",
          errors: [],
          sweep_ok: true,
          survivors: [],
          changed_files: cap.changed,
          excluded: cap.excluded,
          flagged: cap.flagged,
          ignored: cap.ignored,
          patch: join(canonicalRun, "change.patch"),
          patch_sha256: cap.sha256,
          base_tree: cap.baseTree,
          work_tree: cap.workTree,
          verify: null,
          verify_changes: null,
          target: prep.target,
          prefix: prep.prefix,
        }));
        writeLifecycle(prep.run, "finalized");
        const applied = applyRun(prep.run, repo, false, deepState, false, "off");
        assert.equal(applied.code, 0);
        assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), `v2-${targetLen}\n`);
      } finally {
        removeRun(prep.run);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
