import "./isolated-env.mts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { StaleLockRecovery } from "../../src/platform/lock-file.mts";
import { lock } from "../../src/apply/apply-lock.mts";
import { resolveMcpStartupConfig } from "../../src/mcp/mcp-process.mts";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { collectCliFileDeniedRoots, hasGitSegment, isInsidePi } from "../../src/cli/ds-worker-validate.mts";
import { overlapsPi, pathsOverlap, resolveConfigPath, resolveStateDirFromSnapshot, readConfigSnapshot } from "../../src/config/config.mts";
import { applyConnectAction, CONNECT_TOOLS, runConnect } from "../../src/connect/connect.mts";
import { getCodexMcpStatus } from "../../src/connect/connect-toml.mts";
import { startUiServer } from "../../src/ui/ui.mts";
import { linkTool } from "../../src/connect/connect-link.mts";
import { runHelperInSandbox } from "../../src/hands/hands.mts";
import { validateDsRunArgs } from "../../src/mcp/mcp-validation.mts";
import { collectDeniedRoots, isHomeOrAbove, isInsideDenied, overlapsDenied } from "../../src/mcp/mcp-validation-paths.mts";
import { fileContains, IS_WIN32, resolveHome } from "../../src/platform/io.mts";
import { loadAttachmentsNoFollow } from "../../src/runtime/agent-loop.mts";

function fixture(t: TestContext): string {
  const root = fs.mkdtempSync(join(tmpdir(), "ds-p1-"));
  const env = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, DS_CONFIG: process.env.DS_CONFIG };
  t.after(() => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test("fileContains matches UTF-8 across 64 KiB reads", (t) => {
  const file = join(fixture(t), "boundary");
  for (const char of ["é", "한", "😀"]) {
    for (let split = 1; split < Buffer.byteLength(char); split++) {
      fs.writeFileSync(file, "a".repeat(65536 - split) + char + "z");
      assert.equal(fileContains(file, "a" + char), true);
      assert.equal(fileContains(file, char + "z"), true);
      assert.equal(fileContains(file, "\uFFFD"), false);
    }
  }
});

for (const scope of ["copies", "contents"]) {
  test("remove-run honors " + scope + " without an OS sandbox", async (t) => {
    const stateDir = fixture(t);
    const runDir = join(stateDir, "runs", "example");
    const fakeHome = join(runDir, "home");
    fs.mkdirSync(fakeHome, { recursive: true });
    for (const sub of ["base", "work"]) {
      fs.mkdirSync(join(runDir, sub));
      fs.writeFileSync(join(runDir, sub, "file"), sub);
    }
    const keep = ["change.patch", "lifecycle.json", "result.json"];
    for (const name of keep) fs.writeFileSync(join(runDir, name), name);
    const result = await runHelperInSandbox({
      stateDir, runDir, fakeHome, sandbox: "off", cancel: new AbortController().signal, redact: (s) => s,
    }, "remove-run", { target: runDir, scope });
    assert.deepEqual(result, { ok: true, remaining: [] });
    assert.deepEqual(fs.readdirSync(runDir).sort(), scope === "copies" ? [...keep, "home"].sort() : []);
  });
}

for (const failure of ["invalid target", "stat", "create"]) {
  test("connect restores the original junction after failed " + failure, { skip: !IS_WIN32 }, (t) => {
    const root = fixture(t);
    const home = join(root, "home");
    const tool = CONNECT_TOOLS.find((entry) => entry.id === "claude")!;
    const dest = tool.targetPath(home, join(root, "xdg"));
    const old = join(root, "old");
    const skillDir = join(root, "new");
    for (const dir of [dirname(dest), old, skillDir]) fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(old, dest, "junction");
    if (failure === "invalid target") {
      const sink = new Writable({ write(_chunk, _encoding, done) { done(); } });
      const invalid = skillDir + "\0bad";
      assert.equal(linkTool(tool, dest, invalid, invalid, home, sink, sink), false);
    } else {
      const { symlinkSync, lstatSync } = fs;
      const types: unknown[] = [];
      try {
        if (failure === "stat") {
          t.mock.method(fs, "lstatSync", (path: fs.PathLike, opts?: fs.StatOptions) => {
            if (String(path).includes(".link.aside-")) throw Object.assign(new Error("EIO"), { code: "EIO" });
            return lstatSync(path, opts);
          });
        }
        t.mock.method(fs, "symlinkSync", (...args: Parameters<typeof symlinkSync>) => {
          if (args[0] === skillDir && args[1] === dest) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
          types.push(args[2]);
          symlinkSync(...args);
        });
        syncBuiltinESMExports();
        assert.equal(applyConnectAction(["claude"], false, { home, skillDir }).ok, false);
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      }
      assert.deepEqual(types, ["junction"]);
    }
    assert.equal(fs.realpathSync.native(dest), fs.realpathSync.native(old));
    assert.deepEqual(fs.readdirSync(dirname(dest)), ["worker"]);
  });
}

test("empty needle requires a regular file", (t) => {
  const root = fixture(t);
  const file = join(root, "empty");
  fs.writeFileSync(file, "");
  const link = join(root, "link");
  fs.symlinkSync(IS_WIN32 ? root : file, link, IS_WIN32 ? "junction" : "file");
  assert.equal(fileContains(file, ""), true);
  for (const path of [root, link, join(root, "missing")]) assert.equal(fileContains(path, ""), false);
});

test("install restores the junction when inspecting the moved link fails", { skip: !IS_WIN32 }, (t) => {
  const home = fixture(t);
  const old = join(home, "old");
  const dest = join(home, ".claude", "skills", "worker");
  fs.mkdirSync(old);
  fs.mkdirSync(dirname(dest), { recursive: true });
  fs.symlinkSync(old, dest, "junction");
  const hook = join(home, "fault.cjs");
  fs.writeFileSync(hook, 'const fs = require("node:fs"), stat = fs.lstatSync; fs.lstatSync = (p, ...args) => { if (String(p).includes(".link.aside-")) throw new Error("aside EIO"); return stat(p, ...args); }; require("node:module").syncBuiltinESMExports();');
  const result = spawnSync(process.execPath, ["--require", hook, "skills/worker/lib/install.mjs"], {
    env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: "utf8", windowsHide: true,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /aside EIO/);
  assert.equal(fs.realpathSync.native(dest), fs.realpathSync.native(old));
  assert.deepEqual(fs.readdirSync(dirname(dest)), ["worker"]);
});

test("mixed-case Windows environment survives copying", { skip: !IS_WIN32 }, (t) => {
  const { root, profile, cfg, env } = profileFixture(t);
  const mixed = { Home: env.HOME, UserProfile: profile, Ds_Config: cfg, Ds_State_Dir: join(root, "state") };
  assert.equal(resolveHome({ UserProfile: profile }), profile);
  assert.equal(resolveHome(mixed), env.HOME);
  assert.equal(resolveConfigPath(mixed), cfg);
  assert.equal(resolveStateDirFromSnapshot(readConfigSnapshot(cfg), mixed), mixed.Ds_State_Dir);
  const roots = collectDeniedRoots(cfg, mixed, root);
  assert.ok(roots.includes(join(profile, ".ssh")));
  assert.ok(roots.includes(mixed.Ds_State_Dir));
  for (const key of ["Ds_Config", "Ds_State_Dir"]) {
    const opts = { cwd: root, env: { ...mixed, [key]: join(profile, ".pi", "x") } };
    assert.equal(resolveMcpStartupConfig([], opts, "ds-worker.mjs"), 2);
  }
});

test("mixed-case XDG_CONFIG_HOME protects MCP roots", { skip: !IS_WIN32 }, (t) => {
  const { root, profile, cfg, env } = profileFixture(t);
  const xdg = join(root, "xdg");
  const roots = collectDeniedRoots(cfg, { Home: env.HOME, UserProfile: profile, Xdg_Config_Home: xdg }, root);
  assert.ok(roots.includes(join(xdg, "opencode")) && roots.includes(join(xdg, "ds-worker")));
});

test("mixed-case XDG_CONFIG_HOME blocks UI config in .pi", { skip: !IS_WIN32 }, async (t) => {
  const { profile, env } = profileFixture(t);
  await assert.rejects(async () => {
    const ui = await startUiServer({ env: { Home: env.HOME, UserProfile: profile, Xdg_Config_Home: join(profile, ".pi") } });
    await ui.close();
  }, /overlaps ~\/\.pi/);
});

test("mixed-case XDG_CONFIG_HOME blocks both connect paths in .pi", { skip: !IS_WIN32 }, async (t) => {
  const { profile, env } = profileFixture(t);
  const opts = { env: { Home: env.HOME, UserProfile: profile, Xdg_Config_Home: join(profile, ".pi") } };
  assert.deepEqual([applyConnectAction(["opencode"], false, opts).ok, await runConnect(["opencode"], opts)], [false, 2]);
});

test("mixed-case CODEX_HOME blocks MCP configuration in .pi", { skip: !IS_WIN32 }, async (t) => {
  const { profile, cfg, env } = profileFixture(t);
  const opts = { env: { Home: env.HOME, UserProfile: profile, Codex_Home: join(profile, ".pi"), Ds_Config: cfg } };
  assert.deepEqual([await runConnect(["codex", "--mcp"], opts), getCodexMcpStatus(opts).state], [2, "error"]);
});

test("custom USERPROFILE protects .pi with or without HOME", { skip: !IS_WIN32 }, (t) => {
  const { root, profile, env } = profileFixture(t);
  const path = join(profile, ".pi", "fixture");
  for (const supplied of [env, { USERPROFILE: profile }]) {
    assert.ok(isInsideDenied(path, path, root, supplied, []));
    assert.ok(overlapsDenied(path, path, root, supplied, []));
    const action = applyConnectAction(["opencode"], false, { env: supplied, xdgConfigHome: join(profile, ".pi") });
    assert.equal(action.ok, false);
    assert.match(action.messages.join(" "), /overlaps/);
    assert.equal(resolveMcpStartupConfig(["--config", path], { cwd: root, env: supplied }, "ds-worker.mjs"), 2);
  }
});

test("Windows stream aliases and drive-relative git segments", { skip: !IS_WIN32 }, (t) => {
  const root = fixture(t);
  process.env.HOME = root;
  const pi = join(root, ".pi");
  for (const prefix of ["\\\\?\\", "\\\\.\\", ""]) {
    for (const suffix of [":ads", ".:ads", " :ads"]) assert.ok(pathsOverlap(prefix + pi + suffix, pi));
  }
  assert.ok(pathsOverlap("\\\\?\\UNC\\srv\\share\\f:ads", "\\\\srv\\share\\f"));
  assert.ok(isInsidePi(pi + ":ads", root));
  for (const git of ["C:.git", "C:.git:ads"]) assert.ok(hasGitSegment(git));
});

test("lock probe rejects a junction root", { skip: !IS_WIN32 }, (t) => {
  const root = fixture(t);
  const link = join(root, "junction");
  fs.mkdirSync(join(root, "locks"));
  fs.symlinkSync(join(root, "locks"), link, "junction");
  assert.throws(() => StaleLockRecovery.windows.probe(link), /invalid lock directory/);
});

test("mid-write failure removes the partial lock pid", { skip: !IS_WIN32 }, (t) => {
  const root = fixture(t);
  const warnings: string[] = [];
  try {
    t.mock.method(fs, "writeSync", () => { throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); });
    syncBuiltinESMExports();
    assert.throws(() => lock(root, "k", "test", warnings), { code: "ENOSPC" });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.deepEqual(warnings, []);
  assert.deepEqual(fs.readdirSync(join(root, "locks")).filter(x => x.startsWith(".new-")), []);
});

test("stale lock cleanup retries a transient unlink failure", { skip: !IS_WIN32 }, (t) => {
  const root = fixture(t);
  const dir = join(root, "locks", createHash("sha256").update("k").digest("hex"));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, "pid"), "999999 deadbeef worker\n");
  const unlink = fs.unlinkSync;
  let injected = false;
  try {
    t.mock.method(fs, "unlinkSync", (path: fs.PathLike) => {
      if (!injected && String(path).endsWith("\\item\\pid")) {
        injected = true;
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      }
      unlink(path);
    });
    syncBuiltinESMExports();
    lock(root, "k", "test", [])();
    assert.ok(injected);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

function profileFixture(t: TestContext) {
  const root = fixture(t);
  const profile = join(root, "profile");
  const home = join(root, "msys");
  const cfg = join(root, "config");
  fs.mkdirSync(home);
  fs.writeFileSync(cfg, "DS_MODEL=m\nDS_ENDPOINT=http://127.0.0.1:8000/v1\n");
  const env = { HOME: home, USERPROFILE: profile, DS_CONFIG: cfg };
  for (const dir of [".ssh", ".aws", ".pi"]) {
    fs.mkdirSync(join(profile, dir), { recursive: true });
    fs.writeFileSync(join(profile, dir, "fixture"), "fixture");
  }
  return { root, profile, cfg, env };
}

test("MCP protects the supplied USERPROFILE with a distinct HOME", { skip: !IS_WIN32 }, (t) => {
  const { root, profile, cfg, env } = profileFixture(t);
  const key = join(profile, ".ssh", "fixture");
  const args = { role: "direct", prompt: "hi", dir: profile, files: [key] };
  assert.equal(validateDsRunArgs(args, root, cfg, env).ok, false);
  assert.equal(isHomeOrAbove(profile, env), true);
  assert.ok(collectDeniedRoots(cfg, env, root).includes(dirname(key)));
  assert.equal(isInsideDenied(join(profile, ".pi"), join(profile, ".pi"), root, env, []), true);
});

test("CLI protects USERPROFILE alongside HOME", { skip: !IS_WIN32 }, (t) => {
  const { root, profile, env } = profileFixture(t);
  Object.assign(process.env, env);
  assert.equal(isInsidePi(join(profile, ".pi"), root), true);
  assert.ok(collectCliFileDeniedRoots(join(root, "state"), root).includes(join(profile, ".ssh")));
});

test("attachments protect USERPROFILE alongside HOME", { skip: !IS_WIN32 }, (t) => {
  const { profile, env } = profileFixture(t);
  Object.assign(process.env, env);
  for (const dir of [".pi", ".ssh", ".aws"]) {
    assert.throws(() => loadAttachmentsNoFollow([join(profile, dir, "fixture")]), /overlaps/);
  }
});

function supportsStreams(t: TestContext, root: string): boolean {
  const probe = join(root, "probe");
  fs.writeFileSync(probe, "host");
  try {
    fs.writeFileSync(probe + ":test", "stream");
    return true;
  } catch (error) {
    if (!["EINVAL", "ENOTSUP", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    t.skip("temporary volume lacks named streams");
    return false;
  }
}

test("CLI and MCP reject named streams on the git directory", { skip: !IS_WIN32 }, (t) => {
  const { root, cfg, env } = profileFixture(t);
  if (!supportsStreams(t, root)) return;
  const dir = join(root, "ws");
  fs.mkdirSync(join(dir, ".git"), { recursive: true });
  const file = join(dir, ".git:fixture");
  fs.writeFileSync(file, "fixture");
  const args = { role: "reviewer", prompt: "hi", dir, files: [file] };
  assert.equal(validateDsRunArgs(args, root, cfg, env).ok, false);
  assert.equal(hasGitSegment(file), true);
});

test("attachments and overlap checks protect NTFS stream hosts", { skip: !IS_WIN32 }, (t) => {
  const { root, cfg, profile, env } = profileFixture(t);
  Object.assign(process.env, env);
  if (!supportsStreams(t, root)) return;
  const git = join(root, ".git");
  const plain = join(root, "plain");
  fs.writeFileSync(git, "gitdir: fixture");
  fs.writeFileSync(plain, "ok");
  assert.equal(loadAttachmentsNoFollow([plain])[0]?.content, "ok");
  for (const host of [git, cfg, join(profile, ".pi"), join(profile, ".ssh"), plain]) {
    const stream = host + ":fixture";
    fs.writeFileSync(stream, "fixture");
    assert.throws(() => loadAttachmentsNoFollow([stream]), /Windows stream/);
    assert.equal(pathsOverlap(stream, host), true);
    assert.equal(pathsOverlap(host, stream), true);
  }
  assert.equal(overlapsPi(join(profile, ".pi:fixture")), true);
  for (const host of [git, cfg]) {
    assert.throws(() => loadAttachmentsNoFollow([host]), /inside \.git|overlaps denied path/);
    assert.throws(() => loadAttachmentsNoFollow([host + "::$DATA"]), /Windows stream|inside \.git|overlaps denied path/);
  }
});
