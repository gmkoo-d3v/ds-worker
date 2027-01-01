import "./isolated-env.mts";
import { test } from "node:test";
import fc from "fast-check";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Config from "../../src/config/config.mts";
import { findOnPath, isAbsCleanPath, onPath, resolveGitBashPath, resolveHome } from "../../src/platform/io.mts";
import { updateConfigFileAtomic } from "../../src/setup/setup-storage.mts";

const CONFIG_URL = new URL("../../src/config/config.mjs", import.meta.url).href;
const EXAMPLE = new URL("../../../../../skills/worker/config.example", import.meta.url);
const KEYS_ENV = [
  "DS_MODEL", "DS_ENDPOINT", "DS_API_KEY", "DS_API_KEY_ENV", "DS_EFFORT", "DS_WIRE",
  "DS_CONTEXT_WINDOW", "DS_MAX_OUTPUT_TOKENS", "DS_TOKEN_BUDGET",
  "DS_IDLE_TIMEOUT", "DS_MAX_RUNTIME", "DS_STATE_DIR", "DS_WORKER_SANDBOX",
  "DS_VERIFY_NETWORK", "DS_CONFIG", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "HOME",
];
let fresh = 0;

async function withConfig(text: string | null, env: Record<string, string>, body: (c: typeof Config, dir: string) => void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "ds-unit-config-"));
  const saved = new Map(KEYS_ENV.map((k) => [k, process.env[k]]));
  for (const k of KEYS_ENV) delete process.env[k];
  process.env.HOME = join(dir, "home");
  if (text !== null) {
    writeFileSync(join(dir, "config"), text, { mode: 0o600 });
    process.env.DS_CONFIG = join(dir, "config");
  }
  Object.assign(process.env, env);
  try {
    fresh += 1;
    body((await import(`${CONFIG_URL}?${fresh}`)) as typeof Config, dir);
  } finally {
    for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a file value is loaded via readConfigSnapshot", () =>
  withConfig("DS_IDLE_TIMEOUT=77\n", {}, (c) => assert.equal(c.readConfigSnapshot().entries.get("DS_IDLE_TIMEOUT"), "77")));

test("an environment value beats the file in resolveRoleConfig", () =>
  withConfig("DS_MODEL=file-m\nDS_ENDPOINT=http://127.0.0.1:8000/v1\n", { DS_MODEL: "env-m" }, (c) => {
    const snap = c.readConfigSnapshot();
    assert.equal(c.resolveRoleConfig("worker", snap).model, "env-m");
  }));

test("an empty environment value does not beat the file", () =>
  withConfig("DS_MODEL=file-m\n", { DS_MODEL: "" }, (c) => {
    const snap = c.readConfigSnapshot();
    assert.equal(c.resolveRoleConfig("worker", snap).model, "file-m");
  }));

test("defaults apply when neither is set", () =>
  withConfig(null, {}, (c) => {
    const snap = c.readConfigSnapshot();
    const state = c.resolveStateDirFromSnapshot(snap);
    assert.equal(state, join(process.env.HOME!, ".local", "state", "ds-worker"));
    assert.equal(c.sandboxPolicy().value, process.platform === "darwin" ? "on" : "off");
    assert.equal(c.sandboxPolicy().source, "default");
  }));

test("the last line wins, quotes and a comment are removed", () =>
  withConfig('DS_ENDPOINT=http://one/v1\nDS_ENDPOINT = "http://two/v1" # a comment\n', {}, (c) => {
    const snap = c.readConfigSnapshot();
    assert.equal(c.resolveRoleConfig("worker", snap).endpoint, "http://two/v1");
  }));

test("provider/model#high keeps its #high", () =>
  withConfig("DS_MODEL=provider/model#high\n", {}, (c) => assert.equal(c.readConfigSnapshot().entries.get("DS_MODEL"), "provider/model#high")));

test("DS_MODEL is not confused with DS_CRITIC_MODEL", () =>
  withConfig("DS_CRITIC_MODEL='other/model'\n", {}, (c) => {
    const snap = c.readConfigSnapshot();
    assert.equal(c.resolveRoleConfig("critic", snap).model, "other/model");
    assert.equal(c.resolveRoleConfig("worker", snap).model, "");
  }));

test("a quoted value keeps its # and spaces, and a note after the quote is dropped", () =>
  withConfig('DS_STATE_DIR="/x/project #2/state" # note\n', {}, (c) => assert.equal(c.readConfigSnapshot().entries.get("DS_STATE_DIR"), "/x/project #2/state")));

test("~ in DS_STATE_DIR becomes $HOME, from the file and from the environment", async () => {
  await withConfig("DS_STATE_DIR=~/state\n", {}, (c) => assert.equal(c.resolveStateDirFromSnapshot(c.readConfigSnapshot()), join(process.env.HOME!, "state")));
  await withConfig(null, { DS_STATE_DIR: "~/env" }, (c) => assert.equal(c.resolveStateDirFromSnapshot(c.readConfigSnapshot()), join(process.env.HOME!, "env")));
  await withConfig("DS_STATE_DIR=~\n", {}, (c) => assert.equal(c.resolveStateDirFromSnapshot(c.readConfigSnapshot()), process.env.HOME));
  await withConfig("DS_STATE_DIR=~alice/state\n", {}, (c) => assert.equal(c.resolveStateDirFromSnapshot(c.readConfigSnapshot()), "~alice/state"));
});

test("a command in the file never runs", () =>
  withConfig("", {}, (c, dir) => {
    writeFileSync(join(dir, "config"), `DS_MODEL=$(touch ${dir}/pwned)\n`);
    assert.equal(c.readConfigSnapshot().entries.get("DS_MODEL"), `$(touch ${dir}/pwned)`);
    assert.equal(existsSync(join(dir, "pwned")), false);
  }));

test("the file's usual place is under XDG_CONFIG_HOME", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-unit-xdg-"));
  mkdirSync(join(dir, "ds-worker"));
  writeFileSync(join(dir, "ds-worker", "config"), "DS_MODEL=there/m\n");
  try {
    await withConfig(null, { XDG_CONFIG_HOME: dir }, (c) => {
      assert.equal(c.configPath, join(dir, "ds-worker", "config"));
      assert.equal(c.readConfigSnapshot().entries.get("DS_MODEL"), "there/m");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config.example and V3_ALL_KEYS name the same keys for all 5 roles", () =>
  withConfig(null, {}, (c) => {
    const example = [...readFileSync(EXAMPLE, "utf8").matchAll(/^#?(DS_[A-Z_]+)=/gm)].map((m) => m[1]).sort();
    assert.deepEqual(example, [...c.V3_ALL_KEYS].sort());
    for (const role of c.V3_ROLES) {
      assert.ok(example.includes(`DS_${role.toUpperCase()}_MODEL`), `missing ${role} block in config.example`);
    }
  }));

test("property: a quoted value comes back exactly, whatever it holds besides its quote, backslash and newline", async () => {
  const value = fc.string({ maxLength: 20 }).filter((s) => !/["\\\n\r\0]/.test(s));
  const cases = fc.sample(value, 300);
  for (const v of cases) {
    await withConfig(`DS_MODEL="${v}" # note\n`, {}, (c) => assert.equal(c.readConfigSnapshot().entries.get("DS_MODEL"), v, JSON.stringify(v)));
  }
});

test("property: an unquoted value is trimmed and loses a trailing ' # comment', and nothing else", async () => {
  const word = fc.string({ minLength: 1, maxLength: 12 }).filter((s) => !/[\s#"'\n\r\0]/.test(s));
  const cases = fc.sample(fc.tuple(word, fc.constantFrom("", " # c", "\t# c", "   ")), 300);
  for (const [v, tail] of cases) {
    await withConfig(`DS_MODEL=  ${v}${tail}\n`, {}, (c) => assert.equal(c.readConfigSnapshot().entries.get("DS_MODEL"), v, JSON.stringify([v, tail])));
  }
});

test("sandboxPolicy ignores DS_WORKER_SANDBOX in environment and emits warning", () =>
  withConfig(null, { DS_WORKER_SANDBOX: "off" }, (c) => {
    const p = c.sandboxPolicy();
    assert.equal(p.value, process.platform === "darwin" ? "on" : "off");
    assert.ok(p.warnings.some((w) => w.includes("environment is ignored")));
  }));

test("sandboxPolicy refuses DS_WORKER_SANDBOX=off in redirected DS_CONFIG and XDG_CONFIG_HOME", async () => {
  await withConfig("DS_WORKER_SANDBOX=off\n", {}, (c) => {
    const p = c.sandboxPolicy();
    assert.ok(p.error !== null && p.error.includes("redirected"));
  });
  const xdg = mkdtempSync(join(tmpdir(), "ds-unit-xdg-sb-"));
  mkdirSync(join(xdg, "ds-worker"), { recursive: true });
  writeFileSync(join(xdg, "ds-worker", "config"), "DS_WORKER_SANDBOX=off\n");
  try {
    await withConfig(null, { XDG_CONFIG_HOME: xdg }, (c) => {
      const p = c.sandboxPolicy();
      assert.ok(p.error !== null && p.error.includes("redirected"));
    });
  } finally {
    rmSync(xdg, { recursive: true, force: true });
  }
});

test("sandboxPolicy tightens to on when redirected DS_CONFIG sets DS_WORKER_SANDBOX=on and trusted home config is absent", () =>
  withConfig("DS_WORKER_SANDBOX=on\n", {}, (c) => {
    const p = c.sandboxPolicy();
    assert.equal(p.error, null);
    assert.equal(p.value, "on");
    assert.equal(p.source, "config file");
  }));

test("sandboxPolicy tightens redirected DS_WORKER_SANDBOX=on over valid trusted home off", async () => {
  const { createRequire, syncBuiltinESMExports } = await import("node:module");
  const req = createRequire(import.meta.url);
  const osCjs = req("node:os") as typeof import("node:os");
  const realInfo = osCjs.userInfo();
  const origUserInfo = osCjs.userInfo;
  const root = mkdtempSync(join(tmpdir(), "ds-unit-sb-on-"));
  const rh = join(root, "realhome");
  const cfgDir = join(rh, ".config", "ds-worker");
  const trustedCfg = join(cfgDir, "config");
  mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  chmodSync(rh, 0o700);
  chmodSync(join(rh, ".config"), 0o700);
  chmodSync(cfgDir, 0o700);
  writeFileSync(trustedCfg, "DS_WORKER_SANDBOX=off\n", { mode: 0o600 });
  chmodSync(trustedCfg, 0o600);
  osCjs.userInfo = (() => ({ ...realInfo, homedir: rh })) as typeof osCjs.userInfo;
  syncBuiltinESMExports();
  try {
    await withConfig("DS_WORKER_SANDBOX=on\n", { HOME: rh, XDG_CONFIG_HOME: join(rh, ".config") }, (c) => {
      const p = c.sandboxPolicy();
      assert.equal(p.error, null);
      assert.equal(p.value, "on");
      assert.equal(p.source, "config file");
    });
  } finally {
    osCjs.userInfo = origUserInfo;
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  }
});

test("sandboxPolicy fails closed when trusted home config is a symlink even if redirected config requests on", async () => {
  const { createRequire, syncBuiltinESMExports } = await import("node:module");
  const req = createRequire(import.meta.url);
  const osCjs = req("node:os") as typeof import("node:os");
  const realInfo = osCjs.userInfo();
  const origUserInfo = osCjs.userInfo;
  const root = mkdtempSync(join(tmpdir(), "ds-unit-sb-sym-"));
  const rh = join(root, "realhome");
  const cfgDir = join(rh, ".config", "ds-worker");
  const trustedCfg = join(cfgDir, "config");
  const targetDir = join(root, "target-dir");
  mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  chmodSync(rh, 0o700);
  chmodSync(join(rh, ".config"), 0o700);
  chmodSync(cfgDir, 0o700);
  symlinkSync(targetDir, trustedCfg, process.platform === "win32" ? "junction" : undefined);
  osCjs.userInfo = (() => ({ ...realInfo, homedir: rh })) as typeof osCjs.userInfo;
  syncBuiltinESMExports();
  try {
    await withConfig("DS_WORKER_SANDBOX=on\n", { HOME: rh, XDG_CONFIG_HOME: join(rh, ".config") }, (c) => {
      const p = c.sandboxPolicy();
      assert.ok(p.error !== null && p.error.includes("symlink"));
      assert.equal(p.value, "on");
    });
  } finally {
    osCjs.userInfo = origUserInfo;
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  }
});

test("sandboxPolicy still refuses DS_WORKER_SANDBOX=off in redirected DS_CONFIG", () =>
  withConfig("DS_WORKER_SANDBOX=off\n", {}, (c) => {
    const p = c.sandboxPolicy();
    assert.ok(p.error !== null && p.error.includes("redirected"));
    assert.equal(p.value, "on");
  }));

test("sandboxPolicy helper checks canonicalPath, pathsOverlap, and overlapsPi", () =>
  withConfig(null, {}, (c, dir) => {
    const a = join(dir, "a");
    const b = join(a, "b");
    mkdirSync(b, { recursive: true });
    assert.equal(c.pathsOverlap(a, b), true);
    assert.equal(c.pathsOverlap(b, a), true);
    assert.equal(c.pathsOverlap(join(dir, "ab"), a), false);
    assert.equal(c.overlapsPi(join(process.env.HOME ?? "", ".pi", "agent")), true);
    assert.equal(c.overlapsPi(join(dir, "ordinary")), false);
  }));

test("sandboxPolicy accepts 0600 trusted home off, rejects symlink/group-writable, and accepts same-realpath XDG_CONFIG_HOME", async () => {
  const { createRequire, syncBuiltinESMExports } = await import("node:module");
  const req = createRequire(import.meta.url);
  const osCjs = req("node:os") as typeof import("node:os");
  const realInfo = osCjs.userInfo();
  const dir = mkdtempSync(join(tmpdir(), "ds-unit-trusted-"));
  const rh = join(dir, "realhome");
  const cfgDir = join(rh, ".config", "ds-worker");
  const cfgFile = join(cfgDir, "config");
  mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  chmodSync(rh, 0o700);
  chmodSync(join(rh, ".config"), 0o700);
  chmodSync(cfgDir, 0o700);
  writeFileSync(cfgFile, "DS_WORKER_SANDBOX=off\n", { mode: 0o600 });
  chmodSync(cfgFile, 0o600);
  const origUserInfo = osCjs.userInfo;
  osCjs.userInfo = (() => ({ ...realInfo, homedir: rh })) as typeof osCjs.userInfo;
  syncBuiltinESMExports();
  try {
    await withConfig(null, { HOME: rh, XDG_CONFIG_HOME: join(rh, ".config") }, (c) => {
      const p = c.sandboxPolicy();
      assert.equal(p.error, null);
      assert.equal(p.value, "off");
      assert.equal(p.source, "config file");
    });
    writeFileSync(cfgFile, 'DS_WORKER_SANDBOX=off\nDS_WORKER_SANDBOX=""\n');
    await withConfig(null, { HOME: rh }, (c) => {
      assert.equal(c.sandboxPolicy().source, "default");
      assert.equal(c.sandboxPolicy().value, process.platform === "darwin" ? "on" : "off");
    });
    writeFileSync(cfgFile, 'DS_WORKER_SANDBOX="off"junk\n');
    await withConfig(null, { HOME: rh }, (c) => assert.ok(c.sandboxPolicy().error));
    if (process.platform !== "win32") {
      writeFileSync(cfgFile, "DS_WORKER_SANDBOX=off\n");
      chmodSync(cfgFile, 0o620);
      await withConfig(null, { HOME: rh, XDG_CONFIG_HOME: join(rh, ".config") }, (c) => {
        const p = c.sandboxPolicy();
        assert.ok(p.error !== null && p.error.includes("ownership/permission/symlink"));
      });
      const target = join(dir, "target-cfg");
      writeFileSync(target, "DS_WORKER_SANDBOX=on\n", { mode: 0o600 });
      rmSync(cfgFile);
      symlinkSync(target, cfgFile);
      await withConfig(null, { HOME: rh, XDG_CONFIG_HOME: join(rh, ".config") }, (c) => {
        const p = c.sandboxPolicy();
        assert.ok(p.error !== null && p.error.includes("symlink"));
      });
    }
    rmSync(cfgFile, { force: true });
    writeFileSync(cfgFile, "DS_WORKER_SANDBOX=off\n" + "#".repeat(1024 * 1024) + "\nDS_WORKER_SANDBOX=on\n", { mode: 0o600 });
    chmodSync(cfgFile, 0o600);
    await withConfig(null, { HOME: rh, XDG_CONFIG_HOME: join(rh, ".config") }, (c) => {
      const p = c.sandboxPolicy();
      assert.ok(p.error !== null && p.error.includes("1 MiB"));
    });
    writeFileSync(cfgFile, "DS_WORKER_SANDBOX=off\n", { mode: 0o600 });
    chmodSync(cfgFile, 0o600);
    await withConfig(null, { HOME: rh, XDG_CONFIG_HOME: join(rh, ".config") }, (c) => {
      const p = c.sandboxPolicy(rh);
      assert.ok(p.error !== null && p.error.includes("DS_STATE_DIR"));
    });
    const dirLinkType = process.platform === "win32" ? "junction" : undefined;
    const linkTarget = join(rh, ".pi", "agent");
    mkdirSync(linkTarget, { recursive: true });
    const linkDir = join(dir, "work");
    mkdirSync(linkDir, { recursive: true });
    symlinkSync(linkTarget, join(linkDir, "lnk"), dirLinkType);
    await withConfig(null, { HOME: rh }, (c) => {
      const via = `${linkDir}/lnk/../secret`;
      assert.equal(c.overlapsPi(via), true);
    });
    const deepSub = join(dir, "deep", "sub");
    mkdirSync(deepSub, { recursive: true });
    symlinkSync(deepSub, join(dir, "sym"), dirLinkType);
    await withConfig(null, { DS_CONFIG: `${dir}/sym/../cfg` }, (c) => {
      assert.equal(c.protectedPaths(join(dir, "state"))[0], c.canonicalPath(`${dir}/sym/../cfg`));
    });
  } finally {
    osCjs.userInfo = origUserInfo;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a base env endpoint cannot bind a role file credential", () =>
  withConfig("DS_ENDPOINT=https://file.test/v1\nDS_CRITIC_API_KEY_ENV=FILE_KEY\n",
    { DS_ENDPOINT: "https://env.test/v1", FILE_KEY: "file-secret" }, (c) => {
      const snap = c.readConfigSnapshot();
      const role = c.resolveRoleConfig("critic", snap);
      assert.equal(role.endpoint, "https://env.test/v1");
      assert.equal(role.apiKey, "");
      assert.equal(role.apiKeyEnv, "");
      assert.equal(c.resolveRoleConfig("critic", snap, {}, {
        DS_ENDPOINT: "https://FILE.test:443/v1/", FILE_KEY: "file-secret",
      }).apiKey, "file-secret");
    }));

test("role env auth overrides file auth at the current base or role endpoint", () =>
  withConfig("DS_ENDPOINT=https://base.test\nDS_API_KEY_ENV=BASE\nDS_WORKER_ENDPOINT=https://worker.test\nDS_WORKER_API_KEY_ENV=FILE\n", {}, (c) => {
    const snap = c.readConfigSnapshot();
    const critic = c.resolveRoleConfig("critic", snap, {}, { DS_CRITIC_API_KEY_ENV: "OPENAI_API_KEY", OPENAI_API_KEY: "new" });
    assert.equal(critic.endpoint, "https://base.test");
    assert.equal(critic.apiKeyEnv, "OPENAI_API_KEY");
    assert.equal(critic.apiKey, "new");
    const worker = c.resolveRoleConfig("worker", snap, {}, { DS_WORKER_API_KEY: "direct" });
    assert.equal(worker.endpoint, "https://worker.test");
    assert.equal(worker.apiKey, "direct");
    assert.throws(() => c.resolveRoleConfig("critic", snap, {}, { DS_CRITIC_API_KEY_ENV: "bad-name" }), /invalid API_KEY_ENV/);
  }));

test("a role file clear cannot wipe auth for a different base env endpoint", () =>
  withConfig('DS_ENDPOINT=https://file.test\nDS_CRITIC_API_KEY=""\n', {}, (c) => {
    const snap = c.readConfigSnapshot();
    const env = { DS_ENDPOINT: "https://other.test", DS_API_KEY_ENV: "NEW", NEW: "new-key" };
    assert.equal(c.resolveRoleConfig("critic", snap, {}, env).apiKey, "new-key");
    assert.equal(c.resolveRoleConfig("critic", snap, {}, { ...env, DS_ENDPOINT: "https://file.test/" }).apiKey, "");
  }));

test("a malformed superseded file endpoint cannot bind a role file key", () =>
  withConfig("DS_ENDPOINT=bad-url\nDS_CRITIC_API_KEY_ENV=OLD\n", {}, (c) => {
    const snap = c.readConfigSnapshot();
    const critic = c.resolveRoleConfig("critic", snap, {}, { DS_ENDPOINT: "https://other.test", OLD: "old-key" });
    assert.equal(critic.endpoint, "https://other.test");
    assert.equal(critic.apiKey, "");
    assert.throws(() => c.resolveRoleConfig("critic", snap, {}, {}), c.ConfigError);
  }));

test("both trusted policies re-read the file when the active snapshot's parent was swapped", () =>
  withConfig(null, {}, (c, dir) => {
    const home = join(dir, "home");
    const parent = join(home, ".config");
    const alt = join(dir, "other");
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(join(alt, "ds-worker"), { recursive: true, mode: 0o700 });
    symlinkSync(alt, parent, process.platform === "win32" ? "junction" : undefined);
    writeFileSync(c.configPath, "DS_WORKER_SANDBOX=off\nDS_VERIFY_NETWORK=loopback\n", { mode: 0o600 });
    const old = c.readConfigSnapshot();
    assert.equal(old.error, null);
    rmSync(parent, { recursive: true, force: true });
    mkdirSync(join(parent, "ds-worker"), { recursive: true, mode: 0o700 });
    writeFileSync(c.configPath, "DS_WORKER_SANDBOX=on\nDS_VERIFY_NETWORK=none\n", { mode: 0o600 });
    const sandbox = c.sandboxPolicy(undefined, old);
    const network = c.verifyNetworkPolicy(undefined, old);
    assert.deepEqual([sandbox.error, sandbox.value, network.error, network.value], [null, "on", null, "none"]);
  }));

test("redirected config cannot authorize either trusted policy through ~/.pi", () =>
  withConfig("DS_MODEL=m\n", {}, (c, dir) => {
    const home = join(dir, "home");
    mkdirSync(join(home, ".pi", "ds-worker"), { recursive: true, mode: 0o700 });
    symlinkSync(join(home, ".pi"), join(home, ".config"), process.platform === "win32" ? "junction" : undefined);
    const snap = c.readConfigSnapshot();
    for (const policy of [c.sandboxPolicy(undefined, snap), c.verifyNetworkPolicy(undefined, snap)]) {
      assert.equal(policy.error, "trusted home config overlaps ~/.pi");
    }
  }));

test("JSON redaction preserves field names, syntax and non-string types", () =>
  withConfig(null, {}, (c) => {
    const redact = c.buildRedactor(["null", "true", "error", '"']);
    const data = { error: ['null"true', { nested: "error" }, true, null, 12] };
    assert.deepEqual(JSON.parse(JSON.stringify(c.redactJsonValue(data, redact))),
      { error: ["[REDACTED][REDACTED][REDACTED]", { nested: "[REDACTED]" }, true, null, 12] });
  }));

test("buildRedactor single-pass alternation never self-corrupts [REDACTED] and handles lone surrogates", () =>
  withConfig(null, {}, (c) => {
    assert.equal(c.buildRedactor(["["])("url=http://x/?k=%5B"), "url=http://x/?k=[REDACTED]");
    assert.equal(
      c.buildRedactor(["my-super-secret-token-1234", "ED"])("auth=my-super-secret-token-1234 tail=ED"),
      "auth=[REDACTED] tail=[REDACTED]",
    );
    const lone = c.buildRedactor(["abc\uD800def"]);
    assert.equal(lone("tok=abc\uD800def!"), "tok=[REDACTED]!");
    assert.equal(
      c.buildRedactor(["$1", "$&", "$$"])("a=$1 b=$& c=$$"),
      "a=[REDACTED] b=[REDACTED] c=[REDACTED]",
    );
  }));

test("isSecretLikeEnvName, maskApiKeyEnvName, and collectSecretValues catch raw secrets without masking valid env vars", () =>
  withConfig(
    "DS_ENDPOINT=https://api.fireworks.ai/inference/v1\nDS_API_KEY_ENV=fw_3Zabcd1234567890\n",
    {},
    (c) => {
      const validEnvNames = [
        "",
        "COMMAND_CODE_API_KEY",
        "FIREWORKS_API_KEY",
        "OPENROUTER_API_KEY",
        "MY_CUSTOM_PROVIDER_API_KEY_2",
        "API_KEY",
        "HF_TOKEN",
        "NPM_TOKEN",
        "ASIA_API_KEY",
      ];
      for (const name of validEnvNames) {
        assert.equal(c.isSecretLikeEnvName(name), false, `expected valid env var name: ${name}`);
        assert.equal(c.maskApiKeyEnvName(name), name, `expected unmasked env var name: ${name}`);
      }

      const secretLike = [
        "fw_3Zabcd1234567890",
        "sk-1234567890abcdef",
        "sk_live_1234567890",
        "ghp_1234567890abcdef",
        "gho_1234567890",
        "ghu_1234567890",
        "ghs_1234567890",
        "ghr_1234567890",
        "github_pat_1234567890",
        "hf_1234567890abcdef",
        "gsk_1234567890abcdef",
        "AIzaSyD1234567890abc",
        "AKIAIOSFODNN7EXAMPLE",
        "ASIA1234567890AB",
        "xoxb-1234567890",
        "glpat-1234567890",
        "pk_live_1234567890",
        "rk_test_1234567890",
        "npm_1234567890abcdef",
        "pypi-AgEI123456",
        "ya29.a0AfH6SM1234",
        "Bearer secret123",
        "key_Abc123Def456",
        "AbcDef123456GhiJkl78",
      ];
      for (const val of secretLike) {
        assert.equal(c.isSecretLikeEnvName(val), true, `expected secret-like: ${val}`);
        assert.equal(c.maskApiKeyEnvName(val), "[redacted-invalid-or-secret-like]", `expected masked: ${val}`);
      }

      const snap = c.readConfigSnapshot();
      const collected = c.collectSecretValues(snap, {
        DS_CRITIC_API_KEY_ENV: "ghp_secretFromEnv12345",
        DS_EXPLORER_API_KEY_ENV: "COMMAND_CODE_API_KEY",
        DS_WORKER_API_KEY_ENV: "AIzaSyEnvKey123456789",
      });
      assert.ok(collected.includes("fw_3Zabcd1234567890"));
      assert.ok(collected.includes("ghp_secretFromEnv12345"));
      assert.ok(collected.includes("AIzaSyEnvKey123456789"));
      assert.ok(!collected.includes("COMMAND_CODE_API_KEY"));

      assert.throws(
        () => c.resolveRoleConfig("worker", snap, {}, {}),
        (err: unknown) => err instanceof c.ConfigError
          && !err.message.includes("fw_3Zabcd1234567890")
          && err.message.includes("[redacted-invalid-or-secret-like]"),
      );
    },
  ));

test("Sol #5: populated mixed-case API_KEY_ENV resolves cleanly while unset names and hard secret prefixes stay rejected", () =>
  withConfig(
    "DS_ENDPOINT=https://api.example.com/v1\nDS_MODEL=test-model\nDS_API_KEY_ENV=team_internalApiKey\n",
    {},
    (c) => {
      const populatedEnv = { team_internalApiKey: "real-secret" };
      // 1-arg backwards-compatible calls & unset/empty env still treat heuristic match as secret-like
      assert.equal(c.isSecretLikeEnvName("team_internalApiKey"), true);
      assert.equal(c.maskApiKeyEnvName("team_internalApiKey"), "[redacted-invalid-or-secret-like]");
      assert.equal(c.isSecretLikeEnvName("team_internalApiKey", {}), true);
      assert.equal(c.maskApiKeyEnvName("team_internalApiKey", {}), "[redacted-invalid-or-secret-like]");
      assert.equal(c.isSecretLikeEnvName("team_internalApiKey", { team_internalApiKey: "" }), true);
      assert.equal(c.maskApiKeyEnvName("team_internalApiKey", { team_internalApiKey: "" }), "[redacted-invalid-or-secret-like]");

      // Populated valid env var name passes cleanly
      assert.equal(c.isSecretLikeEnvName("team_internalApiKey", populatedEnv), false);
      assert.equal(c.maskApiKeyEnvName("team_internalApiKey", populatedEnv), "team_internalApiKey");

      const snap = c.readConfigSnapshot();
      const resolved = c.resolveRoleConfig("worker", snap, {}, populatedEnv);
      assert.equal(resolved.apiKey, "real-secret");
      assert.equal(resolved.apiKeyEnv, "team_internalApiKey");

      // Unset or empty in env is still rejected & masked
      assert.throws(
        () => c.resolveRoleConfig("worker", snap, {}, {}),
        (err: unknown) => err instanceof c.ConfigError
          && !err.message.includes("team_internalApiKey")
          && err.message.includes("[redacted-invalid-or-secret-like]"),
      );
      assert.throws(
        () => c.resolveRoleConfig("worker", snap, {}, { team_internalApiKey: "" }),
        (err: unknown) => err instanceof c.ConfigError
          && !err.message.includes("team_internalApiKey")
          && err.message.includes("[redacted-invalid-or-secret-like]"),
      );

      // collectSecretValues collects the secret value without falsely redacting the populated identifier
      const collectedPopulated = c.collectSecretValues(snap, populatedEnv);
      assert.ok(collectedPopulated.includes("real-secret"));
      assert.ok(!collectedPopulated.includes("team_internalApiKey"));
      // When unset, the heuristic-flagged name is still added to redaction
      const collectedUnset = c.collectSecretValues(snap, {});
      assert.ok(collectedUnset.includes("team_internalApiKey"));

      // Known credential prefixes & non-identifiers are ALWAYS rejected even if populated in env
      const hardSecrets = [
        "fw_3Zabcd1234567890",
        "sk_live_1234567890",
        "ghp_1234567890abcdef",
        "sk-1234567890abcdef",
        "AIzaSyD1234567890abc",
        "xoxb-1234567890",
        "AKIAIOSFODNN7EXAMPLE",
        "hf_1234567890abcdef",
        "gsk_1234567890abcdef",
        "pk_live_1234567890",
        "npm_1234567890abcdef",
      ];
      for (const secretName of hardSecrets) {
        const fakeEnv: NodeJS.ProcessEnv = { [secretName]: "populated-val", DS_API_KEY_ENV: secretName };
        assert.equal(c.isSecretLikeEnvName(secretName, fakeEnv), true, `hard prefix must stay rejected: ${secretName}`);
        assert.equal(c.maskApiKeyEnvName(secretName, fakeEnv), "[redacted-invalid-or-secret-like]", `hard prefix must stay masked: ${secretName}`);
        assert.throws(
          () => c.resolveRoleConfig("worker", snap, {}, fakeEnv),
          (err: unknown) => err instanceof c.ConfigError
            && !err.message.includes(secretName)
            && err.message.includes("[redacted-invalid-or-secret-like]"),
        );
        const secs = c.collectSecretValues(snap, fakeEnv);
        assert.ok(secs.includes(secretName), `hard prefix should remain redacted in collectSecretValues: ${secretName}`);
      }
    },
  ));

test("case-insensitive path guards catch non-existent case variants on macOS/Windows", async () => {
  if (process.platform !== "darwin" && process.platform !== "win32") return;
  const { createRequire, syncBuiltinESMExports } = await import("node:module");
  const req = createRequire(import.meta.url);
  const osCjs = req("node:os") as typeof import("node:os");
  const realInfo = osCjs.userInfo();
  const dir = mkdtempSync(join(tmpdir(), "ds-unit-apfs-"));
  const fakeHome = join(dir, "FakeHome");
  const cfgDir = join(fakeHome, ".config", "ds-worker");
  const cfgFile = join(cfgDir, "config");
  mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  chmodSync(fakeHome, 0o700);
  chmodSync(join(fakeHome, ".config"), 0o700);
  chmodSync(cfgDir, 0o700);
  writeFileSync(cfgFile, "DS_WORKER_SANDBOX=off\n", { mode: 0o600 });
  chmodSync(cfgFile, 0o600);
  const origUserInfo = osCjs.userInfo;
  osCjs.userInfo = (() => ({ ...realInfo, homedir: fakeHome })) as typeof osCjs.userInfo;
  syncBuiltinESMExports();
  try {
    await withConfig(null, { HOME: fakeHome, DS_CONFIG: cfgFile }, (c) => {
      assert.equal(c.overlapsPi(join(fakeHome, ".PI", "state"), undefined, fakeHome), true);
      assert.equal(c.pathsOverlap(join(fakeHome, ".CONFIG", "ds-worker", "state"), join(fakeHome, ".config", "ds-worker")), true);
      const pol = c.sandboxPolicy(join(fakeHome, ".CONFIG", "ds-worker", "state"));
      assert.ok(pol.error !== null && pol.error.includes("DS_STATE_DIR must not overlap config path"));
    });
    const upperCfg = join(fakeHome, ".CONFIG", "ds-worker", "config");
    await withConfig(null, { HOME: fakeHome, DS_CONFIG: upperCfg }, (c) => {
      const pol = c.sandboxPolicy();
      assert.equal(pol.error, null);
      assert.equal(pol.value, "off");
    });
  } finally {
    osCjs.userInfo = origUserInfo;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("win32 native: resolveHome, findOnPath, resolveGitBashPath, isAbsCleanPath, and NTFS ACL hardening/rejection", { skip: process.platform !== "win32" }, async () => {
  assert.equal(resolveHome({ USERPROFILE: "C:\\Users\\demo" }), "C:\\Users\\demo");
  assert.equal(resolveHome({ HOME: "C:\\Users\\h", USERPROFILE: "C:\\Users\\u" }), "C:\\Users\\h");

  assert.equal(isAbsCleanPath("C:\\Users\\demo\\repo"), true);
  assert.equal(isAbsCleanPath("C:\\"), true);
  assert.equal(isAbsCleanPath("C:\\Users\\..\\demo"), false);
  assert.equal(isAbsCleanPath("C:/Users/demo"), false);
  assert.equal(isAbsCleanPath("C:relative"), false);
  assert.equal(isAbsCleanPath("/unix/path"), false);

  const dir = mkdtempSync(join(tmpdir(), "ds-unit-win32-"));
  try {
    const binDir = join(dir, "bin");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, "sampletool.CMD"), "@echo ok\n");
    mkdirSync(join(binDir, "dirtool.exe"), { recursive: true });
    assert.equal(findOnPath("sampletool", `"${binDir}";C:\\Nonexistent`), join(binDir, "sampletool.CMD"));
    assert.equal(findOnPath("dirtool", binDir), null);
    assert.equal(onPath("git"), true);

    const savedGitBash = process.env.DS_GIT_BASH;
    process.env.DS_GIT_BASH = "C:\\Windows\\System32\\bash.exe";
    try {
      const resolvedBash = resolveGitBashPath();
      assert.ok(resolvedBash !== null);
      assert.equal(resolvedBash.toLowerCase().includes("\\windows\\system32\\bash.exe"), false);
    } finally {
      if (savedGitBash === undefined) delete process.env.DS_GIT_BASH;
      else process.env.DS_GIT_BASH = savedGitBash;
    }

    const cfgDir = join(dir, "cfg");
    const cfgFile = join(cfgDir, "config");
    updateConfigFileAtomic(cfgFile, new Map([
      ["DS_ENDPOINT", "https://api.example.com/v1"],
      ["DS_MODEL", "demo-model"],
      ["DS_API_KEY", "sk-win32-acl-test-value"],
    ]));
    await withConfig(null, { DS_CONFIG: cfgFile }, (c) => {
      const snap = c.readConfigSnapshot(cfgFile);
      assert.equal(snap.error, null);
      assert.equal(snap.hasDirectApiKey, true);
    });

    const grantRes = spawnSync("icacls.exe", [cfgFile, "/grant", "*S-1-1-0:(R)"], {
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(grantRes.status, 0);
    await withConfig(null, { DS_CONFIG: cfgFile }, (c) => {
      const snap = c.readConfigSnapshot(cfgFile);
      assert.ok(snap.error !== null && snap.error.includes("NTFS permissions"));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("default maxOutputTokens=65536 and tokenBudget=1_000_000 with small-context implicit clamp", async () => {
  await withConfig(null, {}, (c) => {
    const w = c.resolveRoleConfig("worker", c.readConfigSnapshot());
    assert.equal(w.maxOutputTokens, 65_536);
    assert.equal(w.tokenBudget, 1_000_000);
  });
  await withConfig("DS_CONTEXT_WINDOW=131072\n", {}, (c) => {
    const w = c.resolveRoleConfig("worker", c.readConfigSnapshot());
    assert.equal(w.maxOutputTokens, 65_536);
    assert.equal(w.tokenBudget, 1_000_000);
  });
  await withConfig("DS_CONTEXT_WINDOW=32768\n", {}, (c) => {
    const w = c.resolveRoleConfig("worker", c.readConfigSnapshot());
    assert.equal(w.maxOutputTokens, 16_384);
    assert.equal(w.tokenBudget, 1_000_000);
  });
  await withConfig("DS_CONTEXT_WINDOW=32768\nDS_MAX_OUTPUT_TOKENS=12345\nDS_TOKEN_BUDGET=500000\n", {}, (c) => {
    const w = c.resolveRoleConfig("worker", c.readConfigSnapshot());
    assert.equal(w.maxOutputTokens, 12_345);
    assert.equal(w.tokenBudget, 500_000);
  });
  await withConfig("DS_WIRE=anthropic\nDS_CONTEXT_WINDOW=200000\n", {}, (c) => {
    const w = c.resolveRoleConfig("worker", c.readConfigSnapshot());
    assert.equal(w.maxOutputTokens, 32_000);
  });
  await withConfig("DS_WIRE=anthropic\nDS_CONTEXT_WINDOW=200000\nDS_MAX_OUTPUT_TOKENS=64000\n", {}, (c) => {
    const w = c.resolveRoleConfig("worker", c.readConfigSnapshot());
    assert.equal(w.maxOutputTokens, 64_000);
  });
  await withConfig("DS_EFFORT= # todo\n", {}, (c) => {
    assert.equal(c.readConfigSnapshot().entries.get("DS_EFFORT"), "");
  });
});

test("literal hash at value start is distinct from a whitespace-delimited comment", () =>
  withConfig('DS_MODEL=#abc\nDS_DIRECT_MODEL="#abc"\nDS_EFFORT= # todo\n', {}, (config, dir) => {
    const { entries } = config.readConfigSnapshot(join(dir, "config"));
    assert.equal(entries.get("DS_MODEL"), "#abc");
    assert.equal(entries.get("DS_DIRECT_MODEL"), "#abc");
    assert.equal(entries.get("DS_EFFORT"), "");
  }));
