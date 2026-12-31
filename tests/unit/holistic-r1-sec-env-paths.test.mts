import "./isolated-env.mts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { applyRun, writeLifecycle } from "../../src/apply/apply.mts";
import { isInsidePi } from "../../src/cli/ds-worker-validate.mts";
import { collectSecretValues, overlapsPi, pathsOverlap, readConfigSnapshot, resolveAllowDotenv, resolveRoleConfig, resolveStateDirFromSnapshot } from "../../src/config/config.mts";
import { prepareCodexMcpInstall } from "../../src/connect/connect-toml.mts";
import { buildSubcommandRedactor } from "../../src/detach/detach-command.mts";
import type { DetachedMetadata } from "../../src/detach/detach-meta.mts";
import { buildMcpRedactor, resolveMcpStartupConfig } from "../../src/mcp/mcp-process.mts";
import { collectDeniedRoots, isInsideDenied } from "../../src/mcp/mcp-validation-paths.mts";
import { envValue, IS_WIN32 } from "../../src/platform/io.mts";
import { isSameOrInsidePath } from "../../src/platform/path-match.mts";
import { buildState } from "../../src/ui/ui-state.mts";
import { isFlagged } from "../../src/workspace/capture-ignore.mts";

const home = fs.realpathSync.native(process.env.HOME!);
const cfg = join(home, "cfg");
const snap = readConfigSnapshot(cfg);
const win = { skip: !IS_WIN32 };

function fixture(name: string, dirty = false) {
  const root = fs.mkdtempSync(join(home, "apply-"));
  const target = join(root, "target");
  const state = join(root, "state");
  const run = join(state, "runs", "r1");
  for (const dir of [join(target, ".git", "hooks"), join(target, ".claude"), join(run, "base"), join(run, "work")]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const gitDir = join(run, "private.git");
  execFileSync("git", ["init", "-q", "--bare", gitDir]);
  const git = (args: string[], input: Buffer) => execFileSync("git", ["--git-dir", gitDir, ...args], { input });
  const tree = (data: Buffer) => git(["hash-object", "-w", "-t", "tree", "--literally", "--stdin"], data).toString().trim();
  const base = tree(Buffer.alloc(0));
  let oid = git(["hash-object", "-w", "--stdin"], Buffer.from("test\n")).toString().trim();
  let mode = "100644";
  for (const part of name.split("/").reverse()) {
    oid = tree(Buffer.concat([Buffer.from(mode + " " + part + "\0"), Buffer.from(oid, "hex")]));
    mode = "40000";
  }
  const bytes = git(["diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", base, oid], Buffer.alloc(0));
  const patch = join(run, "change.patch");
  const diff = join(run, "verify.patch");
  fs.writeFileSync(patch, bytes);
  if (dirty) fs.writeFileSync(diff, "verify");
  fs.writeFileSync(join(run, "result.json"), JSON.stringify({
    schema_version: 2, role: "worker", outcome: dirty ? "VERIFY_DIRTY" : "CLEAN_RESULT", execution: "completed", verdict: "DONE",
    exit: 0, status: "completed", sweep_ok: true, survivors: [], target, errors: [], base_tree: base, work_tree: oid,
    verify: dirty ? { command: "true", log: join(run, "worker.verify"), exit: 0 } : null,
    verify_changes: dirty ? { state: "ok", dirty: true, paths: ["x"], diff_path: diff } : null,
    changed_files: [name], patch, patch_sha256: createHash("sha256").update(bytes).digest("hex"),
  }));
  writeLifecycle(run, "finalized");
  return { root, target, patch, diff, apply: () => applyRun(run, target, name.includes(".git"), state, dirty, "off") };
}

for (const name of ["..\\escaped.txt", ".\\..\\escaped3.txt", "a\\..\\..\\escaped2.txt", ".claude\\settings.json",
  ".\\.git\\hooks\\post-checkout", "sub/.git./hooks/post-checkout", "notes.txt.", "sub /notes"]) {
  test("apply refuses ambiguous Windows path before mutation " + name, win, () => {
    const { root, target, apply } = fixture(name);
    const before = fs.readdirSync(target, { recursive: true });
    const result = apply();
    assert.equal(result.code, 2, result.message);
    assert.match(result.message, /unsafe paths|paths in .git/);
    assert.deepEqual(result.written, []);
    assert.deepEqual(fs.readdirSync(target, { recursive: true }), before);
    assert.deepEqual(fs.readdirSync(root).sort(), ["state", "target"]);
  });
}

test("flagged directory uses platform separators", () => {
  assert.equal(isFlagged(".claude\\settings.json"), IS_WIN32);
});

test("apply distinguishes adjacent large file IDs for verification", () => {
  const { patch, diff, apply } = fixture("notes.txt", true);
  const original = fs.lstatSync;
  try {
    Object.assign(fs, { lstatSync: ((p: string, opts?: fs.StatSyncOptions) => {
      const st = original(p, opts);
      if (st && (p === patch || p === diff)) {
        const id = p === patch ? 9007199256711748n : 9007199256711749n;
        st.ino = opts?.bigint ? id : Number(id);
      }
      return st;
    }) as typeof original });
    syncBuiltinESMExports();
    const result = apply();
    assert.equal(result.code, 0, result.message);
  } finally {
    Object.assign(fs, { lstatSync: original });
    syncBuiltinESMExports();
  }
});

test("mixed-case dotenv and direct credentials follow platform rules", () => {
  const env = { Ds_Allow_Dotenv: "0", Ds_Api_Key: "direct-test-value" };
  assert.equal(resolveAllowDotenv(snap, false, env), IS_WIN32 ? "block" : "default");
  assert.equal(collectSecretValues(snap, env).includes(env.Ds_Api_Key), IS_WIN32);
  if (IS_WIN32) assert.equal(resolveRoleConfig("direct", snap, {}, env).apiKey, env.Ds_Api_Key);
});

test("MCP and detached commands redact all spellings of referenced variables", win, () => {
  const env = { Ds_Worker_Api_Key_Env: "CUSTOM_TOK", Custom_Tok: "first-test-value", CUSTOM_TOK: "second-test-value" };
  const text = env.Custom_Tok + " " + env.CUSTOM_TOK;
  const meta = { api_key_env: "custom_tok" } as DetachedMetadata;
  for (const redact of [buildMcpRedactor(cfg, env), buildSubcommandRedactor(snap, { Custom_Tok: env.Custom_Tok, CUSTOM_TOK: env.CUSTOM_TOK }, meta)]) {
    assert.doesNotMatch(redact(text), /test-value/);
  }
  const indirect = join(home, "indirect");
  fs.writeFileSync(indirect, "DS_API_KEY_ENV=CUSTOM_TOK\n");
  assert.doesNotMatch(buildMcpRedactor(indirect, { Custom_Tok: env.Custom_Tok })(env.Custom_Tok), /test-value/);
});

test("last key selects a value while all roots remain denied", win, () => {
  const a = join(home, "first");
  const b = join(home, "last");
  const env = { HOME: a, Home: b, userprofile: a + "p", UserProfile: b + "p", xdg_config_home: a + "x", Xdg_Config_Home: b + "x", DS_STATE_DIR: a + "s", Ds_State_Dir: b + "s" };
  assert.equal(envValue(env, "home"), b);
  const denied = collectDeniedRoots(cfg, env, home);
  for (const root of [a, b]) {
    for (const h of [root, root + "p"]) assert.ok(overlapsPi(join(h, ".pi"), home, undefined, env));
    for (const p of [join(root, ".ssh"), join(root + "p", ".ssh"), join(root + "x", "opencode"), root + "s"]) {
      assert.ok(isInsideDenied(p, p, home, env, denied), p);
    }
  }
});

test("connect and UI detect mixed-case keys", win, () => {
  const skill = resolve("skills/worker");
  const env = { home, ds_config: cfg, ds_api_key_env: "CORP_TOKEN", ds_worker_api_key: "worker-test-value", fireworks_api_key: "provider-test-value" };
  const plan = prepareCodexMcpInstall(home, "", skill, undefined, undefined, join(skill, "bin", "ds-worker.cmd"), env);
  assert.match(plan.nextText, /CORP_TOKEN/);
  assert.match(plan.nextText, /DS_WORKER_API_KEY/);
  assert.equal(buildState(cfg, home, "", skill, env).detectedEnvVars.FIREWORKS_API_KEY, true);
});

test("MCP and CLI expand XDG state before anchoring", () => {
  for (const value of IS_WIN32 ? ["~\\jobs", "~/jobs", "~"] : ["~/jobs", "~"]) {
    const env = { HOME: home, DS_CONFIG: cfg, [IS_WIN32 ? "Xdg_State_Home" : "XDG_STATE_HOME"]: value };
    const startup = resolveMcpStartupConfig([], { env, cwd: join(home, "cwd") }, "unused");
    assert.ok(typeof startup !== "number");
    assert.equal(resolveStateDirFromSnapshot(snap, startup.baseEnv), resolveStateDirFromSnapshot(snap, env));
  }
});

test("device paths, streams and missing aliases respect protected roots", win, () => {
  const pi = join(home, ".pi");
  for (const p of ["\\\\?\\" + pi + "\\sub", "\\\\.\\" + pi, pi + ":stream", pi + ".\\sub"]) {
    assert.ok(pathsOverlap(p, pi));
    assert.ok(isSameOrInsidePath(p, pi));
  }
  assert.ok(isInsidePi(pi + ".\\sub", home));
  const denied = collectDeniedRoots(cfg, { HOME: home }, home);
  for (const p of [pi + ".\\sub", join(home, ".ssh ", "key")]) assert.ok(isInsideDenied(p, p, home, { HOME: home }, denied));
});

test("UNC share comparisons require a component boundary", win, () => {
  const share = "\\\\server\\jobs";
  for (const inside of [isSameOrInsidePath, pathsOverlap]) {
    assert.equal(inside(share + "2\\run", share), false);
    assert.equal(inside(share + "\\run", share), true);
    assert.equal(inside("\\\\?\\UNC\\server\\jobs\\run", share), true);
  }
});
