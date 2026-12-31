import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { readConfigSnapshot, resolveRoleConfig } from "../../src/config/config.mts";
import { withCodexConfigLock } from "../../src/connect/connect-toml-fs.mts";
import { runBashInHands } from "../../src/hands/hands-bash.mts";
import { McpProcessSupervisor, resolveMcpStartupConfig } from "../../src/mcp/mcp-process.mts";
import { envValue, envValues, findOnPath } from "../../src/platform/io.mts";
import { unsafeGitPathSegment } from "../../src/platform/path-match.mts";
import { runWithWatchdog } from "../../src/platform/process-watchdog.mts";
import { runSetup, updateConfigFileAtomic } from "../../src/setup/setup.mts";
import { prepareRun } from "../../src/workspace/isolated-copy.mts";

const windows = { skip: process.platform !== "win32" };

function temp(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), "ds-hr2-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

test("remote HEAD survives a conflicting branch namespace", windows, t => {
  const src = temp(t);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git(src, "init", "-q", "-b", "main");
  git(src, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "x", "--allow-empty");
  git(src, "branch", "HEAD/hidden");
  const { work } = prepareRun(temp(t), src);
  assert.equal(git(work, "symbolic-ref", "refs/remotes/origin/HEAD"), "refs/remotes/origin/main");
  assert.equal(git(work, "rev-parse", "--verify", "origin/HEAD"), git(src, "rev-parse", "HEAD"));
});

async function watch(cwd: string, argv: string[], env: Record<string, string>, exactEnv?: boolean, logDir = cwd) {
  const result = await runWithWatchdog(argv, {
    cwd, stdout: join(logDir, "out"), stderr: join(logDir, "err"), env, exactEnv,
  }, { idle: 0, max: 10, progress: 0 }, new AbortController().signal);
  assert.equal(result.sweepOk, true);
  return result.code;
}

test("non-exact overlays inherit PATH", windows, async t => {
  for (const exact of [undefined, false]) assert.equal(await watch(temp(t), ["whoami"], { EXTRA: "1" }, exact), 0);
});

test("native programs take precedence over same-stem scripts", windows, async t => {
  const bin = temp(t);
  const exe = join(bin, "my.tool.exe");
  fs.writeFileSync(join(bin, "my.tool"), "#!/bin/sh\n");
  fs.copyFileSync(process.execPath, exe);
  assert.equal(findOnPath("my.tool", bin)?.toLowerCase(), exe.toLowerCase());
  assert.equal(await watch(bin, ["my.tool", "-e", "process.exit(9)"], { PATH: bin, SystemRoot: process.env.SystemRoot! }, true), 9);
});

test("snapshot Stats retain exact identity and reject a same-size edit", t => {
  const path = join(temp(t), "config");
  fs.writeFileSync(path, "DS_MODEL=old\n");
  fs.utimesSync(path, 1, 1e9 + .0001);
  const updates = new Map([["DS_MODEL", "abc"]]);
  updateConfigFileAtomic(path, updates, { expectedStat: readConfigSnapshot(path).stat });
  fs.writeFileSync(path, "DS_MODEL=abc\n");
  fs.utimesSync(path, 1, 1e9 + .0001);
  const previous = fs.statSync(path);
  fs.writeFileSync(path, "DS_MODEL=new\n");
  fs.utimesSync(path, 1, 1e9 + .0006);
  const original = fs.fstatSync;
  Object.assign(previous, { ino: 42, ctimeMs: 1000 });
  fs.fstatSync = ((fd: number, opts: { bigint: true }) =>
    Object.assign(original(fd, opts), { ino: 42n, ctimeMs: 1000n, ctimeNs: 1000000000n })) as typeof original;
  syncBuiltinESMExports();
  try {
    assert.throws(() => updateConfigFileAtomic(path, updates, { expectedStat: previous }), /modified concurrently/);
  } finally {
    fs.fstatSync = original;
    syncBuiltinESMExports();
  }
  assert.equal(fs.readFileSync(path, "utf8"), "DS_MODEL=new\n");
});

test("worker Git Bash sees lowercase npm_config_cache", windows, async t => {
  const cwd = temp(t);
  const result = await runBashInHands({
    role: "worker", rootDir: cwd, cwd, runDir: cwd, tmpDir: temp(t), fakeHome: temp(t), stateDir: temp(t),
    sandbox: "off", cancel: new AbortController().signal, redact: x => x,
  }, 'test -n "$npm_config_cache"', { isVerify: true });
  assert.equal(result.exitCode, 0);
});

test("role, detached MCP and job agree on the final alias including unset", windows, async t => {
  const cwd = temp(t);
  const dsWorkerScript = join(cwd, "echo.cjs");
  fs.writeFileSync(dsWorkerScript, "console.log(process.env.DS_MODEL)");
  for (const Ds_Model of ["last", undefined]) {
    const env = { HOME: cwd, DS_CONFIG: join(cwd, "config"), SystemRoot: process.env.SystemRoot, DS_MODEL: "first", Ds_Model };
    assert.equal(envValue(env, "DS_MODEL"), Ds_Model);
    assert.deepEqual(envValues(env, "DS_MODEL"), Ds_Model ? ["first", "last"] : ["first"]);
    const config = resolveMcpStartupConfig([], { env, cwd, dsWorkerScript }, "");
    assert.ok(typeof config !== "number");
    const role = (source: NodeJS.ProcessEnv) => resolveRoleConfig("direct", readConfigSnapshot(config.cfgPath), {}, source);
    assert.equal(role(config.baseEnv).model, role({ DS_MODEL: Ds_Model }).model);
    const sup = new McpProcessSupervisor({ ...config, buildChildEnv: () => ({ ok: true, env: config.baseEnv }) });
    for (const args of [["direct", "--detach"], ["status", "run"]]) {
      assert.equal((await sup.spawn(args, { cwd })).stdout.trim(), String(Ds_Model));
    }
  }
});

test("setup preserves mixed-case context windows", windows, async t => {
  for (const key of ["Ds_Context_Window", "Ds_Direct_Context_Window"]) {
    const home = temp(t);
    const env = { HOME: home, DS_CONFIG: join(home, "config"), [key]: "32768" };
    assert.equal(await runSetup(["--non-interactive", "--no-doctor", "--role", "direct", "--model", "m"], { env }), 0);
    assert.equal(resolveRoleConfig("direct", readConfigSnapshot(env.DS_CONFIG), {}, env).contextWindow, 32768);
    assert.equal(readConfigSnapshot(env.DS_CONFIG).entries.has("DS_DIRECT_CONTEXT_WINDOW"), false);
  }
});

test("failure reading a newly created lock permits immediate retry", t => {
  const cfg = join(temp(t), "config.toml");
  const original = fs.fstatSync;
  fs.fstatSync = () => { throw new Error("EIO"); };
  syncBuiltinESMExports();
  try {
    assert.throws(() => withCodexConfigLock(cfg, () => {}), /EIO/);
  } finally {
    fs.fstatSync = original;
    syncBuiltinESMExports();
  }
  assert.equal(fs.existsSync(cfg + ".lock"), false);
  assert.equal(withCodexConfigLock(cfg, () => 1), 1);
});

test("apply preflight refuses every NTFS control character", windows, () => {
  for (let i = 0; i < 32; i++) assert.equal(unsafeGitPathSegment("b" + String.fromCharCode(i) + ".txt"), true);
});


for (const tool of ["p", "tool.bin"]) {
  test(`watchdog preserves the requested image for ${tool}`, windows, async t => {
    const cwd = temp(t);
    const explicit = tool === "tool.bin";
    const expected = explicit ? join(cwd, tool) : join(cwd, " bin", "p.exe");
    const shadow = explicit ? expected + ".exe" : join(cwd, "bin", "p.exe");
    for (const dir of [" bin", "bin"]) fs.mkdirSync(join(cwd, dir));
    for (const path of [expected, shadow]) fs.copyFileSync(process.execPath, path);
    const argv = [explicit ? expected : tool, "-e", "console.log(process.execPath)"];
    assert.equal(await watch(cwd, argv, { PATH: '" bin"', SystemRoot: process.env.SystemRoot! }, true), 0);
    assert.equal(fs.readFileSync(join(cwd, "out"), "utf8").trim(), expected);
  });
}

test("directory arguments cannot select adjacent executables", windows, async t => {
  const cwd = temp(t);
  const dir = join(cwd, "sub");
  const inner = join(dir, "inner");
  fs.mkdirSync(inner, { recursive: true });
  fs.copyFileSync(process.execPath, dir + ".exe");
  for (const tool of ["", ".", "..", dir + "\\", dir + "/", dir + "\\.", inner + "\\.."]) {
    assert.equal(findOnPath(tool, tool === ".." ? inner : dir), null);
  }
  assert.equal(await watch(cwd, ["sub\\", "-e", "process.exit(0)"], { SystemRoot: process.env.SystemRoot! }, true), 127);
});

test("drive-relative directories cannot select adjacent executables", windows, async t => {
  const sub = join(temp(t), "sub");
  const inner = join(sub, "inner");
  fs.mkdirSync(inner, { recursive: true });
  fs.copyFileSync(process.execPath, sub + ".exe");
  const drive = parse(sub).root.slice(0, 2);
  for (const suffix of ["", ".", ".."]) {
    const cwd = suffix === ".." ? inner : sub;
    assert.equal(await watch(cwd, [drive + suffix, "-e", "process.exit(0)"], { SystemRoot: process.env.SystemRoot! }, true, temp(t)), 127);
  }
});

test("PATH entry whitespace matches native Windows lookup", windows, async t => {
  const cwd = temp(t);
  for (const dir of [" bin", "bin"]) {
    fs.mkdirSync(join(cwd, dir));
    fs.copyFileSync(process.execPath, join(cwd, dir, "q.exe"));
  }
  const args = ["-e", "console.log(process.execPath)"];
  for (const PATH of ['" bin"', '" bin" ;bin', ' " bin"', " bin", join(cwd, "bin") + " "]) {
    const env = { PATH, SystemRoot: process.env.SystemRoot! };
    const native = spawnSync("q", args, { cwd, env, windowsHide: true, encoding: "utf8" });
    const logs = temp(t);
    assert.equal(await watch(cwd, ["q", ...args], env, true, logs), native.error ? 127 : 0, PATH);
    if (native.error) assert.equal((native.error as NodeJS.ErrnoException).code, "ENOENT");
    else assert.equal(fs.readFileSync(join(logs, "out"), "utf8"), native.stdout, PATH);
  }
});

test("isolated fetch respects uploadpack.hideRefs", windows, t => {
  const src = temp(t);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git(src, "init", "-q", "-b", "main");
  git(src, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "x", "--allow-empty");
  git(src, "branch", "private/wip");
  git(src, "config", "uploadpack.hideRefs", "refs/heads/private/");
  const { work } = prepareRun(temp(t), src);
  assert.equal(git(work, "rev-parse", "HEAD"), git(src, "rev-parse", "HEAD"));
  assert.equal(git(work, "for-each-ref", "refs/remotes/origin/private/"), "");
});

for (const branch of ["HEAD/hidden", "head/hidden", "Head/hidden", "head", "Head"]) {
  for (const active of [false, true]) {
    test(`remote history survives ${branch} with active=${active}`, windows, t => {
      const src = temp(t);
      const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
      const commit = () => git(src, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "x", "--allow-empty");
      git(src, "init", "-q", "-b", "main");
      commit();
      git(src, "switch", "-qc", branch);
      commit();
      const tip = git(src, "rev-parse", "HEAD");
      if (!active) git(src, "switch", "-q", "main");
      const { work } = prepareRun(temp(t), src);
      assert.equal(git(work, "rev-parse", "--verify", "origin/HEAD"), git(src, "rev-parse", "HEAD"));
      assert.equal(git(work, "rev-list", "--count", "--all"), "2");
      assert.equal(git(work, "rev-parse", "--verify", "@{upstream}"), git(src, "rev-parse", "HEAD"));
      assert.doesNotMatch(git(work, "status", "-sb"), /\[gone\]/);
      git(work, "fetch", "--quiet", "origin");
      git(work, "cat-file", "-e", tip);
      assert.equal(git(work, "rev-parse", "refs/dswork/origin/" + branch), tip);
    });
  }
}

for (const key of ["Ds_Api_Key", "Ds_Api_Key_Env"]) {
  test(`keyless role clears inherited ${key}`, windows, async t => {
    const HOME = temp(t);
    const env = { HOME, DS_CONFIG: join(HOME, "config"), [key]: "BASE_TOKEN", BASE_TOKEN: "test-value" };
    fs.writeFileSync(env.DS_CONFIG, 'DS_ENDPOINT="http://127.0.0.1:8000/v1"\n');
    assert.equal(await runSetup(["--non-interactive", "--no-doctor", "--preset", "local", "--role", "direct", "--model", "m"], { env }), 0);
    assert.equal(resolveRoleConfig("direct", readConfigSnapshot(env.DS_CONFIG), {}, env).apiKey, "");
  });
}

test("hosted setup detects mixed-case alternate key", windows, async t => {
  const HOME = temp(t);
  const env = { HOME, DS_CONFIG: join(HOME, "config"), Commandcode_Api_Key: "test-value" };
  assert.equal(await runSetup(["--non-interactive", "--no-doctor", "--preset", "commandcode", "--model", "m"], { env }), 0);
  assert.equal(readConfigSnapshot(env.DS_CONFIG).entries.get("DS_API_KEY_ENV"), "COMMANDCODE_API_KEY");
});

test("mixed-case dummy key still warns", windows, async t => {
  const HOME = temp(t);
  const env = { HOME, DS_CONFIG: join(HOME, "config"), Openai_Api_Key: "dummy" };
  const stderr = new PassThrough();
  assert.equal(await runSetup(["--non-interactive", "--no-doctor", "--api-key-env", "OPENAI_API_KEY"], { env, stderr }), 0);
  assert.match(String(stderr.read()), /warning: DS_API_KEY_ENV/);
});
