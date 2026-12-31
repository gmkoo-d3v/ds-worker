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
import { envValue, envValues, findOnPath, findWindowsExecutable } from "../../src/platform/io.mts";
import { unsafeGitPathSegment } from "../../src/platform/path-match.mts";
import { runWithWatchdog } from "../../src/platform/process-watchdog.mts";
import { runSetup, updateConfigFileAtomic } from "../../src/setup/setup.mts";
import { prepareRun, RepoRefusalError } from "../../src/workspace/isolated-copy.mts";

const windows = { skip: process.platform !== "win32" };

function temp(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), "ds-hr2-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8", stdio: "pipe" }).trim();
}

function commit(src: string) {
  git(src, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "x", "--allow-empty");
  return git(src, "rev-parse", "--verify", "HEAD");
}

function repo(t: TestContext) {
  const src = temp(t);
  git(src, "init", "-q", "-b", "main");
  fs.writeFileSync(join(src, "x.txt"), "x");
  git(src, "add", "x.txt");
  commit(src);
  return src;
}

function clone(t: TestContext, src: string) {
  const dest = temp(t);
  git(src, "clone", "--no-local", "-q", src, dest);
  return dest;
}

test("remote HEAD survives a conflicting branch namespace", windows, t => {
  const src = repo(t);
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
    const env = { PATH: '" bin"', SystemRoot: process.env.SystemRoot! };
    assert.equal(execFileSync(argv[0]!, argv.slice(1), { cwd, env, encoding: "utf8" }).trim(), expected);
    assert.equal(await watch(cwd, argv, env, true), 0);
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
    const env = { SystemRoot: process.env.SystemRoot! };
    const logs = temp(t);
    const tool = drive + suffix;
    assert.equal(findOnPath(tool, cwd), null);
    assert.equal((spawnSync(tool, [], { cwd, env, windowsHide: true }).error as NodeJS.ErrnoException)?.code, "ENOENT");
    assert.equal(await watch(cwd, [tool, "-e", "process.exit(0)"], env, true, logs), 127);
    assert.equal(fs.readFileSync(join(logs, "out"), "utf8"), "");
  }
});

test("drive-relative executable names select the same file as native spawn", windows, async t => {
  const sub = temp(t);
  const inner = join(sub, "inner");
  const drive = parse(sub).root.slice(0, 2);
  const env = { PATH: "", SystemRoot: process.env.SystemRoot! };
  fs.mkdirSync(inner);
  for (const file of ["ok.exe", "dot.bin"]) fs.copyFileSync(process.execPath, join(sub, file));
  for (const name of ["ok", "ok.exe", ".\\ok", "..\\ok", "dot.bin"]) {
    const cwd = name.startsWith("..") ? inner : sub;
    const tool = drive + name;
    const args = ["-p", "process.execPath"];
    const native = spawnSync(tool, args, { cwd, env, windowsHide: true, encoding: "utf8" });
    assert.equal(native.status, 0, name);
    const expected = fs.realpathSync.native(native.stdout.trim());
    assert.equal(findWindowsExecutable(tool, "", cwd), expected);
    const logs = temp(t);
    assert.equal(await watch(cwd, [tool, ...args], env, true, logs), 0);
    assert.equal(fs.realpathSync.native(fs.readFileSync(join(logs, "out"), "utf8").trim()), expected);
  }
});

test("PATH quotes, separators and whitespace match native Windows lookup", windows, async t => {
  const cwd = temp(t);
  for (const dir of [" bin", "bin", "bin;semi", "good", "fallback"]) {
    fs.mkdirSync(join(cwd, dir));
    fs.copyFileSync(process.execPath, join(cwd, dir, "q.exe"));
  }
  const args = ["-e", "console.log(process.execPath)"];
  for (const PATH of [
    ' "bin";fallback', 'b"i"n;fallback', '"bin" ;fallback', '""bin;fallback', 'bin"";fallback',
    'nonexistent"x;fallback', ' "x;fallback', 'C:\\bad"dir;"good";fallback',
    'bad"x;;fallback', 'bad"x;"bin;semi";fallback', 'bad"x;bad"y;fallback',
    '"b""in";fallback', '"bin;semi";fallback', '"";fallback', ';"bin";fallback', '"bin";"fallback"',
    '" bin"', '" bin" ;bin', ' " bin"', ' " bin";bin', " bin", " bin;bin", "bin ", "bin ;fallback",
    '""', ";", " ", "\tbin", "bin\t", join(cwd, "bin") + " ", '"bin;fallback', '"bin;semi" ;fallback',
  ]) {
    const env = { PATH, SystemRoot: process.env.SystemRoot! };
    const native = spawnSync("q", args, { cwd, env, windowsHide: true, encoding: "utf8" });
    const logs = temp(t);
    if (native.error) assert.equal((native.error as NodeJS.ErrnoException).code, "ENOENT");
    else assert.equal(native.status, 0, PATH);
    assert.equal(findWindowsExecutable("q", PATH, cwd), native.stdout?.trim() || null, PATH);
    assert.equal(await watch(cwd, ["q", ...args], env, true, logs), native.error ? 127 : 0, PATH);
    assert.equal(fs.readFileSync(join(logs, "out"), "utf8"), native.stdout ?? "", PATH);
  }
});

test("isolated fetch respects uploadpack.hideRefs", windows, t => {
  const src = repo(t);
  git(src, "branch", "private/wip");
  git(src, "branch", "head");
  git(src, "config", "transfer.hideRefs", "refs/heads/head");
  git(src, "config", "uploadpack.hideRefs", "refs/heads/private/");
  for (const name of ["head-foo", "HEADACHE", "my/head", "feat/café"]) git(src, "branch", name);
  const { work } = prepareRun(temp(t), src);
  const native = clone(t, src);
  assert.equal(git(work, "rev-parse", "HEAD"), git(native, "rev-parse", "HEAD"));
  assert.equal(git(work, "for-each-ref", "refs/remotes/"), git(native, "for-each-ref", "refs/remotes/"));
  assert.equal(git(work, "for-each-ref", "refs/remotes/origin/private/", "refs/dswork"), "");
  assert.equal(git(work, "config", "--get-all", "remote.origin.fetch"), "+refs/heads/*:refs/remotes/origin/*");
  assert.equal(git(work, "remote"), "origin");
});

for (const hidden of ["refs/heads/main", "refs/heads/"]) {
  test(`copy keeps the advertised HEAD detached when hiding ${hidden}`, windows, t => {
    const src = repo(t);
    git(src, "config", "uploadpack.hideRefs", hidden);
    const native = clone(t, src);
    const { work } = prepareRun(temp(t), src);
    assert.equal(git(work, "rev-parse", "--verify", "HEAD"), git(native, "rev-parse", "--verify", "HEAD"));
    assert.equal(git(work, "status", "-sb"), git(native, "status", "-sb"));
    assert.equal(git(work, "branch", "--show-current"), "");
    assert.equal(git(work, "ls-files"), "x.txt");
    assert.equal(git(work, "for-each-ref", "refs/remotes/origin/main"), "");
  });
}

test("a committed HEAD with neither branch nor tip advertised refuses the copy", windows, t => {
  const src = repo(t);
  git(src, "config", "uploadpack.hideRefs", "refs/heads/main");
  git(src, "config", "--add", "uploadpack.hideRefs", "HEAD");
  assert.throws(() => prepareRun(temp(t), src), RepoRefusalError);
});

test("an unborn branch stays unborn even with unrelated advertised history", windows, t => {
  const src = repo(t);
  git(src, "switch", "-q", "--orphan", "HEAD/new");
  const { work } = prepareRun(temp(t), src);
  assert.equal(git(work, "symbolic-ref", "HEAD"), "refs/heads/HEAD/new");
  assert.equal(git(work, "for-each-ref", "refs/heads/"), "");
  assert.equal(git(work, "rev-parse", "origin/main"), git(src, "rev-parse", "main"));
});

test("detached HEAD, visible annotated tags and hidden tags follow the file remote", windows, t => {
  const src = repo(t);
  git(src, "switch", "-q", "--detach");
  const tip = commit(src);
  git(src, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "tag", "-am", "test", "v1");
  git(src, "tag", "private");
  git(src, "config", "uploadpack.hideRefs", "refs/tags/private");
  git(src, "branch", "-D", "main");
  const { work } = prepareRun(temp(t), src);
  const native = clone(t, src);
  assert.equal(git(work, "rev-parse", "--verify", "HEAD"), tip);
  assert.equal(git(work, "status", "-sb"), git(native, "status", "-sb"));
  assert.equal(git(work, "tag", "--list"), "v1");
  assert.equal(git(work, "rev-parse", "v1^{}"), tip);
});

test("reserved names can be the only branch or accompany a detached tip", windows, t => {
  const src = repo(t);
  git(src, "branch", "-m", "head");
  const sole = prepareRun(temp(t), src).work;
  assert.equal(git(sole, "rev-parse", "@{upstream}"), git(src, "rev-parse", "HEAD"));
  git(sole, "fetch", "--prune", "origin");
  git(src, "switch", "-q", "--detach");
  const tip = commit(src);
  const detached = prepareRun(temp(t), src).work;
  assert.equal(git(detached, "branch", "--show-current"), "");
  assert.equal(git(detached, "rev-parse", "HEAD"), tip);
  assert.equal(git(detached, "rev-parse", "refs/dswork/origin/head"), git(src, "rev-parse", "refs/heads/head"));
});

test("file transport preserves object format, symbolic branches and non-ASCII names", windows, t => {
  const src = join(temp(t), "café-日本語-repo #1 %20 space");
  fs.mkdirSync(src);
  git(src, "init", "-q", "-b", "main", "--object-format=sha256");
  const tip = commit(src);
  git(src, "symbolic-ref", "refs/heads/alias", "refs/heads/main");
  for (const name of ["head/café", "feat/café", "br#;=+-'%"]) git(src, "branch", name);
  git(src, "tag", "hidden");
  git(src, "config", "uploadpack.hideRefs", "refs/tags/");
  const { work } = prepareRun(temp(t), src);
  git(work, "fetch", "--quiet", "origin");
  assert.equal(git(work, "rev-parse", "--show-object-format"), "sha256");
  assert.equal(git(work, "tag", "--list"), "");
  for (const ref of ["origin/HEAD", "origin/alias", "origin/feat/café", "origin/br#;=+-'%", "refs/dswork/origin/head/café"]) {
    assert.equal(git(work, "rev-parse", "--verify", ref), tip);
  }
});

test("a submodule gitfile and a long source retain the original commit", windows, t => {
  const parent = repo(t);
  const src = repo(t);
  const expected = git(clone(t, src), "rev-parse", "HEAD");
  git(parent, "-c", "protocol.file.allow=always", "submodule", "add", "-q", src, "nested");
  let long = temp(t);
  while (long.length < 270) long = join(long, "a".repeat(36));
  fs.cpSync(src, long, { recursive: true });
  for (const dir of [join(parent, "nested"), long]) {
    const { work } = prepareRun(temp(t), dir);
    assert.equal(git(work, "rev-parse", "--verify", "HEAD"), expected);
    assert.equal(git(work, "ls-files"), "x.txt");
  }
});

test("ordinary tracking and pull remain unambiguous alongside HEAD/wip", windows, t => {
  const src = repo(t);
  for (const name of ["HEAD/wip", "feat"]) git(src, "branch", name);
  const { work } = prepareRun(temp(t), src);
  const other = prepareRun(temp(t), src).work;
  git(other, "switch", "feat");
  assert.equal(git(other, "rev-parse", "--symbolic-full-name", "@{u}"), "refs/remotes/origin/feat");
  const tip = commit(src);
  git(work, "pull", "--ff-only", "origin");
  assert.equal(git(work, "rev-parse", "HEAD"), tip);
  assert.ok(fs.readFileSync(join(work, ".git", "FETCH_HEAD"), "utf8").includes("\t\t"));
  git(work, "checkout", "--track", "origin/feat");
  git(work, "branch", "--set-upstream-to=origin/feat", "main");
  for (const name of ["main", "feat"]) assert.equal(git(work, "config", `branch.${name}.remote`), "origin");
});

test("head-foo belongs only to origin and prunes without retaining its commit", windows, t => {
  const src = repo(t);
  git(src, "switch", "-c", "head-foo");
  const tip = commit(src);
  git(src, "switch", "-c", "HEAD/wip", "main");
  const { work } = prepareRun(temp(t), src);
  const other = prepareRun(temp(t), src).work;
  git(other, "switch", "head-foo");
  assert.equal(git(other, "rev-parse", "@{u}"), tip);
  assert.equal(git(work, "for-each-ref", "refs/dswork/origin/head-foo"), "");
  git(src, "branch", "-D", "head-foo");
  git(work, "fetch", "--prune", "origin");
  assert.equal(git(work, "for-each-ref", "refs/remotes/origin/head-foo", "refs/dswork/origin/head-foo"), "");
  assert.ok(!git(work, "rev-list", "--all").split("\n").includes(tip));
});

for (const branch of ["HEAD/wip", "head", "Head", "HEAD"]) {
  test(`prune tracks additions and advances after deleting ${branch}`, windows, t => {
    const src = repo(t);
    const ref = "refs/heads/" + branch;
    git(src, "update-ref", ref, "refs/heads/main");
    const { work } = prepareRun(temp(t), src);
    assert.equal(git(work, "remote"), "dswork-head\norigin");
    const pattern = branch.replace(/\/.*$/, "/*");
    assert.equal(git(work, "config", "--get-all", "remote.dswork-head.fetch"),
      `+refs/heads/${pattern}:refs/dswork/origin/${pattern}`);
    const specs = git(work, "config", "--get-all", "remote.origin.fetch").split("\n");
    assert.equal(specs.shift(), "+refs/heads/*:refs/remotes/origin/*");
    assert.equal(new Set(specs).size, 32);
    for (const spec of specs) assert.match(spec, /^\^refs\/heads\/head(?:\/\*)?$/i);
    for (const remote of git(work, "remote").split("\n")) {
      assert.equal(git(work, "remote", "get-url", "--push", remote), "file:////./NUL/ds-worker-copy");
    }
    git(src, "update-ref", "-d", ref);
    const tip = commit(src);
    git(src, "branch", "feat/new");
    const native = clone(t, src);
    git(work, "fetch", "--prune", "origin");
    for (const ref of ["origin/main", "origin/feat/new", "origin/HEAD", "@{upstream}"]) {
      assert.equal(git(native, "rev-parse", "--verify", ref), tip);
      assert.equal(git(work, "rev-parse", "--verify", ref), tip);
    }
    git(work, "remote", "prune", "dswork-head");
    assert.equal(git(work, "for-each-ref", "refs/dswork/origin/" + branch), "");
    const replacement = branch.includes("/") ? "hEaD" : "HeAD/next";
    git(src, "branch", replacement);
    git(work, "fetch", "--prune", "origin");
    git(work, "fetch", "dswork-head", `+refs/heads/${replacement}:refs/dswork/origin/${replacement}`);
    assert.equal(git(work, "rev-parse", "refs/dswork/origin/" + replacement), tip);
    assert.equal(git(work, "symbolic-ref", "refs/remotes/origin/HEAD"), "refs/remotes/origin/main");
  });
}

for (const branch of ["HEAD/hidden", "head/hidden", "Head/hidden", "HEAD/work", "head/active", "head", "Head", "HEAD"]) {
  for (const active of [false, true]) {
    test(`remote history survives ${branch} with active=${active}`, windows, t => {
      const src = repo(t);
      git(src, "update-ref", "refs/heads/" + branch, "refs/heads/main");
      git(src, "symbolic-ref", "HEAD", "refs/heads/" + branch);
      const tip = commit(src);
      if (!active) git(src, "switch", "-q", "main");
      const native = temp(t);
      git(src, "clone", "--no-local", "--bare", "-q", src, native);
      const expected = git(native, "rev-parse", "--verify", "HEAD");
      const { work } = prepareRun(temp(t), src);
      assert.equal(git(work, "rev-parse", "--verify", "origin/HEAD"), expected);
      assert.equal(git(native, "rev-list", "--count", "--all"), "2");
      assert.equal(git(work, "rev-list", "--all", "--count"), "2");
      assert.equal(git(work, "rev-parse", "--verify", "@{upstream}"), expected);
      assert.doesNotMatch(git(work, "status", "-sb"), /\[gone\]/);
      const next = commit(src);
      if (active) git(src, "update-ref", "refs/heads/main", tip);
      if (active) {
        assert.equal(git(work, "config", `branch.${branch}.remote`), "dswork-head");
        assert.equal(git(work, "rev-parse", "--symbolic-full-name", "@{u}"), "refs/dswork/origin/" + branch);
        git(work, "fetch");
        assert.equal(git(work, "rev-parse", "@{u}"), next);
      }
      git(work, "fetch", "--quiet", "origin");
      git(work, "cat-file", "-e", tip);
      assert.equal(git(work, "rev-parse", "origin/main"), active ? tip : next);
      assert.equal(git(work, "rev-parse", "refs/dswork/origin/" + branch), active ? next : tip);
      assert.equal(git(work, "rev-parse", "--verify", "@{upstream}"), next);
      assert.equal(git(work, "rev-parse", "--verify", "origin/HEAD"), next);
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
