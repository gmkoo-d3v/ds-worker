import { test } from "node:test";
import fc from "fast-check";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Config from "../../src/config.mts";

const CONFIG_URL = new URL("../../src/config.mjs", import.meta.url).href;
const EXAMPLE = new URL("../../../../../skills/worker/config.example", import.meta.url);
const KEYS_ENV = ["DS_MODEL", "DS_MODEL_CRITIC", "DS_MODEL_ENDPOINT", "DS_MODEL_API_KEY_ENV", "DS_IDLE_TIMEOUT", "DS_MAX_RUNTIME", "DS_STATE_DIR", "DS_WORKER_SANDBOX", "DS_CONFIG", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "HOME"];
let fresh = 0;

async function withConfig(text: string | null, env: Record<string, string>, body: (c: typeof Config, dir: string) => void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "ds-unit-config-"));
  const saved = new Map(KEYS_ENV.map((k) => [k, process.env[k]]));
  for (const k of KEYS_ENV) delete process.env[k];
  process.env.HOME = join(dir, "home");
  if (text !== null) {
    writeFileSync(join(dir, "config"), text);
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

test("a file value is used", () => withConfig("DS_IDLE_TIMEOUT=77\n", {}, (c) => assert.equal(c.loadConfig().DS_IDLE_TIMEOUT, "77")));

test("an environment value beats the file", () =>
  withConfig("DS_IDLE_TIMEOUT=77\n", { DS_IDLE_TIMEOUT: "99" }, (c) => assert.deepEqual(c.setting("DS_IDLE_TIMEOUT"), { value: "99", source: "environment" })));

test("an empty environment value does not beat the file", () =>
  withConfig("DS_IDLE_TIMEOUT=77\n", { DS_IDLE_TIMEOUT: "" }, (c) => assert.equal(c.setting("DS_IDLE_TIMEOUT").source, "config file")));

test("defaults apply when neither is set", () =>
  withConfig(null, {}, (c) => {
    const v = c.loadConfig();
    assert.equal(v.DS_MAX_RUNTIME, "3600");
    assert.equal(v.DS_IDLE_TIMEOUT, "1200");
    assert.equal(v.DS_WORKER_SANDBOX, process.platform === "darwin" ? "on" : "off");
    assert.equal(v.DS_STATE_DIR, `${process.env.HOME}/.local/state/ds-worker`);
    assert.equal(c.setting("DS_MODEL").source, "default");
  }));

test("the last non-empty line wins, quotes and a comment are removed", () =>
  withConfig('DS_MODEL_ENDPOINT=http://one/v1\nDS_MODEL_ENDPOINT = "http://two/v1" # a comment\nDS_MODEL_ENDPOINT=\n', {}, (c) =>
    assert.equal(c.loadConfig().DS_MODEL_ENDPOINT, "http://two/v1")));

test("provider/model#high keeps its #high", () =>
  withConfig("DS_MODEL=provider/model#high\n", {}, (c) => assert.equal(c.loadConfig().DS_MODEL, "provider/model#high")));

test("DS_MODEL is not confused with DS_MODEL_CRITIC", () =>
  withConfig("DS_MODEL_CRITIC='other/model'\n", {}, (c) => {
    assert.equal(c.loadConfig().DS_MODEL_CRITIC, "other/model");
    assert.equal(c.loadConfig().DS_MODEL, "");
  }));

test("a quoted value keeps its # and spaces, and a note after the quote is dropped", () =>
  withConfig('DS_STATE_DIR="/x/project #2/state" # note\n', {}, (c) => assert.equal(c.loadConfig().DS_STATE_DIR, "/x/project #2/state")));

test("~ in DS_STATE_DIR becomes $HOME, from the file and from the environment", async () => {
  await withConfig("DS_STATE_DIR=~/state\n", {}, (c) => assert.equal(c.loadConfig().DS_STATE_DIR, `${process.env.HOME}/state`));
  await withConfig(null, { DS_STATE_DIR: "~/env" }, (c) => assert.equal(c.loadConfig().DS_STATE_DIR, `${process.env.HOME}/env`));
  await withConfig("DS_STATE_DIR=~\n", {}, (c) => assert.equal(c.loadConfig().DS_STATE_DIR, process.env.HOME));
  await withConfig("DS_STATE_DIR=~alice/state\n", {}, (c) => assert.equal(c.loadConfig().DS_STATE_DIR, "~alice/state"));
});

test("a command in the file never runs", () =>
  withConfig("", {}, (c, dir) => {
    writeFileSync(join(dir, "config"), `DS_MODEL=$(touch ${dir}/pwned)\n`);
    assert.equal(c.loadConfig().DS_MODEL, `$(touch ${dir}/pwned)`);
    assert.equal(existsSync(join(dir, "pwned")), false);
  }));

test("the file's usual place is under XDG_CONFIG_HOME", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-unit-xdg-"));
  mkdirSync(join(dir, "ds-worker"));
  writeFileSync(join(dir, "ds-worker", "config"), "DS_MODEL=there/m\n");
  try {
    await withConfig(null, { XDG_CONFIG_HOME: dir }, (c) => {
      assert.equal(c.configPath, join(dir, "ds-worker", "config"));
      assert.equal(c.loadConfig().DS_MODEL, "there/m");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config.example and KEYS name the same keys", () =>
  withConfig(null, {}, (c) => {
    const example = [...readFileSync(EXAMPLE, "utf8").matchAll(/^#(DS_[A-Z_]+)=/gm)].map((m) => m[1]).sort();
    assert.deepEqual(example, [...c.KEYS].sort());
  }));

test("property: a quoted value comes back exactly, whatever it holds besides its quote and a newline", async () => {
  const value = fc.string({ maxLength: 20 }).filter((s) => !/["\n\r]/.test(s));
  const cases = fc.sample(value, 300);
  for (const v of cases) {
    await withConfig(`DS_MODEL="${v}" # note\n`, {}, (c) => assert.equal(c.loadConfig().DS_MODEL, v, JSON.stringify(v)));
  }
});

test("property: an unquoted value is trimmed and loses a trailing ' # comment', and nothing else", async () => {
  const word = fc.string({ minLength: 1, maxLength: 12 }).filter((s) => !/[\s#"'\n]/.test(s));
  const cases = fc.sample(fc.tuple(word, fc.constantFrom("", " # c", "\t# c", "   ")), 300);
  for (const [v, tail] of cases) {
    await withConfig(`DS_MODEL=  ${v}${tail}\n`, {}, (c) => assert.equal(c.loadConfig().DS_MODEL, v, JSON.stringify([v, tail])));
  }
});
