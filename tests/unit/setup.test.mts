import "./isolated-env.mts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type * as Setup from "../../src/setup/setup.mts";
import { readConfigSnapshot, resolveRoleConfig } from "../../src/config/config.mts";

const SETUP_URL = new URL("../../src/setup/setup.mjs", import.meta.url).href;

function withTemp(fn: (dir: string, setup: typeof Setup) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "ds-unit-setup-"));
  const origHome = process.env.HOME;
  process.env.HOME = join(dir, "home");
  mkdirSync(process.env.HOME, { recursive: true, mode: 0o700 });
  return Promise.resolve()
    .then(async () => {
      const setup = (await import(SETUP_URL)) as typeof Setup;
      await fn(dir, setup);
    })
    .finally(() => {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
      rmSync(dir, { recursive: true, force: true });
    });
}

function captureStreams(): { stdout: { write: (s: string) => void; text: () => string }; stderr: { write: (s: string) => void; text: () => string } } {
  let out = "";
  let err = "";
  return {
    stdout: { write: (s: string) => { out += s; }, text: () => out },
    stderr: { write: (s: string) => { err += s; }, text: () => err },
  };
}

test("setup refuses --api-key on argv", () =>
  withTemp(async (dir, setup) => {
    const cfg = join(dir, "cfg", "config");
    const io = captureStreams();
    const rc = await setup.runSetup(["--non-interactive", "--no-doctor", "--config", cfg, "--api-key", "dummy-value"], {
      isTTY: false,
      stdout: io.stdout as unknown as NodeJS.WritableStream,
      stderr: io.stderr as unknown as NodeJS.WritableStream,
    });
    assert.equal(rc, 2);
    assert.match(io.stderr.text(), /--api-key is forbidden/);
  }));

test("setup refuses --set DS_API_KEY=... on argv", () =>
  withTemp(async (dir, setup) => {
    const cfg = join(dir, "cfg", "config");
    const io = captureStreams();
    const rc = await setup.runSetup(["--non-interactive", "--no-doctor", "--config", cfg, "--set", "DS_API_KEY=dummy-value"], {
      isTTY: false,
      stdout: io.stdout as unknown as NodeJS.WritableStream,
      stderr: io.stderr as unknown as NodeJS.WritableStream,
    });
    assert.equal(rc, 2);
    assert.match(io.stderr.text(), /forbidden on argv/);
  }));

test("setup refuses non-TTY without --non-interactive", () =>
  withTemp(async (dir, setup) => {
    const cfg = join(dir, "cfg", "config");
    const io = captureStreams();
    const rc = await setup.runSetup(["--no-doctor", "--config", cfg, "--model", "local"], {
      isTTY: false,
      stdout: io.stdout as unknown as NodeJS.WritableStream,
      stderr: io.stderr as unknown as NodeJS.WritableStream,
    });
    assert.equal(rc, 2);
    assert.match(io.stderr.text(), /--non-interactive/);
  }));

test("setup refuses path overlapping ~/.pi", () =>
  withTemp(async (_dir, setup) => {
    const cfg = join(process.env.HOME!, ".pi", "config");
    const io = captureStreams();
    const rc = await setup.runSetup(["--non-interactive", "--no-doctor", "--config", cfg, "--model", "local"], {
      isTTY: false,
      stdout: io.stdout as unknown as NodeJS.WritableStream,
      stderr: io.stderr as unknown as NodeJS.WritableStream,
    });
    assert.equal(rc, 2);
    assert.match(io.stderr.text(), /overlaps ~\/\.pi/);
  }));

test("setup refuses symlink config file and group-writable parent dir", { skip: process.platform === "win32" }, () =>
  withTemp(async (dir, setup) => {
    const realTarget = join(dir, "real-config");
    writeFileSync(realTarget, "DS_MODEL=orig\n", { mode: 0o600 });
    const linkDir = join(dir, "safe");
    mkdirSync(linkDir, { mode: 0o700 });
    const linkCfg = join(linkDir, "config");
    symlinkSync(realTarget, linkCfg);
    const io1 = captureStreams();
    const rc1 = await setup.runSetup(["--non-interactive", "--no-doctor", "--config", linkCfg, "--model", "x"], {
      isTTY: false,
      stdout: io1.stdout as unknown as NodeJS.WritableStream,
      stderr: io1.stderr as unknown as NodeJS.WritableStream,
    });
    assert.equal(rc1, 2);
    assert.match(io1.stderr.text(), /symlink/);

    const openDir = join(dir, "open");
    mkdirSync(openDir, { mode: 0o755 });
    chmodSync(openDir, 0o775);
    const openCfg = join(openDir, "config");
    const io2 = captureStreams();
    const rc2 = await setup.runSetup(["--non-interactive", "--no-doctor", "--config", openCfg, "--model", "x"], {
      isTTY: false,
      stdout: io2.stdout as unknown as NodeJS.WritableStream,
      stderr: io2.stderr as unknown as NodeJS.WritableStream,
    });
    assert.equal(rc2, 2);
    assert.match(io2.stderr.text(), /writable/);
  }));

test("setup writes 0600 config atomically, preserves comments and unknown keys, supports --role", () =>
  withTemp(async (dir, setup) => {
    const cfgDir = join(dir, "cfg");
    mkdirSync(cfgDir, { mode: 0o700 });
    const cfg = join(cfgDir, "config");
    writeFileSync(cfg, "# user comment\nCUSTOM_KEEP=yes\nDS_MODEL=old\n", { mode: 0o600 });
    const io = captureStreams();
    const rc = await setup.runSetup(
      [
        "--non-interactive",
        "--no-doctor",
        "--config", cfg,
        "--role", "critic",
        "--model", "gpt-critic",
        "--endpoint", "https://api.example.com/v1",
        "--api-key-env", "MY_CRITIC_KEY",
        "--wire", "responses",
        "--effort", "high",
      ],
      {
        isTTY: false,
        stdout: io.stdout as unknown as NodeJS.WritableStream,
        stderr: io.stderr as unknown as NodeJS.WritableStream,
      },
    );
    assert.equal(rc, 0, io.stderr.text());
    if (process.platform !== "win32") {
      assert.equal(statSync(cfg).mode & 0o777, 0o600);
    }
    const text = readFileSync(cfg, "utf8");
    assert.match(text, /^# user comment$/m);
    assert.match(text, /^CUSTOM_KEEP=yes$/m);
    assert.match(text, /^DS_MODEL=old$/m);
    assert.match(text, /^DS_CRITIC_MODEL=gpt-critic$/m);
    assert.match(text, /^DS_CRITIC_ENDPOINT=https:\/\/api\.example\.com\/v1$/m);
    assert.match(text, /^DS_CRITIC_API_KEY_ENV=MY_CRITIC_KEY$/m);
    assert.match(text, /^DS_CRITIC_WIRE=responses$/m);
    assert.match(text, /^DS_CRITIC_EFFORT=high$/m);
  }));

test("setup validates worker wire=responses refusal, CRLF rejection, and concurrent edit detection", () =>
  withTemp(async (dir, setup) => {
    const cfgDir = join(dir, "cfg");
    mkdirSync(cfgDir, { mode: 0o700 });
    const cfg = join(cfgDir, "config");
    const io1 = captureStreams();
    const rc1 = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--role", "worker", "--wire", "responses"],
      { isTTY: false, stdout: io1.stdout as unknown as NodeJS.WritableStream, stderr: io1.stderr as unknown as NodeJS.WritableStream },
    );
    assert.equal(rc1, 2);
    assert.match(io1.stderr.text(), /responses is only allowed/);

    assert.throws(
      () => setup.updateConfigFileAtomic(cfg, new Map([["DS_MODEL", "bad\nline"]])),
      /CR, LF, or NUL/,
    );

    writeFileSync(cfg, "DS_MODEL=v1\n", { mode: 0o600 });
    const staleStat = statSync(cfg);
    writeFileSync(cfg, "DS_MODEL=v2-concurrent\n", { mode: 0o600 });
    assert.throws(
      () => setup.updateConfigFileAtomic(cfg, new Map([["DS_MODEL", "v3"]]), { expectedStat: staleStat }),
      /concurrently/,
    );
  }));

test("setup interactive cancel on secret prompt preserves existing config and exits 130", () =>
  withTemp(async (dir, setup) => {
    const cfgDir = join(dir, "cfg");
    mkdirSync(cfgDir, { mode: 0o700 });
    const cfg = join(cfgDir, "config");
    writeFileSync(cfg, "DS_MODEL=keep-me\n", { mode: 0o600 });
    const io = captureStreams();
    const rc = await setup.runSetup(["--config", cfg, "--no-doctor", "--prompt-api-key"], {
      isTTY: true,
      stdout: io.stdout as unknown as NodeJS.WritableStream,
      stderr: io.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_label, def) => def,
      promptSecret: async () => null,
    });
    assert.equal(rc, 130);
    assert.equal(readFileSync(cfg, "utf8"), "DS_MODEL=keep-me\n");
  }));

test("setup runs doctor callback after saving unless --no-doctor", () =>
  withTemp(async (dir, setup) => {
    const cfg = join(dir, "cfg", "config");
    let calledWith = "";
    const io = captureStreams();
    const rc = await setup.runSetup(["--non-interactive", "--config", cfg, "--model", "local"], {
      isTTY: false,
      stdout: io.stdout as unknown as NodeJS.WritableStream,
      stderr: io.stderr as unknown as NodeJS.WritableStream,
      runDoctor: (target) => { calledWith = target; return 0; },
    });
    assert.equal(rc, 0);
    assert.equal(calledWith, cfg);
  }));

test("setup deduplicates updated keys and clears paired API_KEY when setting API_KEY_ENV", () =>
  withTemp(async (dir, setup) => {
    const cfgDir = join(dir, "cfg");
    mkdirSync(cfgDir, { mode: 0o700 });
    const cfg = join(cfgDir, "config");
    writeFileSync(cfg, "DS_MODEL=first\nDS_MODEL=second\nDS_API_KEY=old-secret-placeholder\n", { mode: 0o600 });
    const io = captureStreams();
    const rc = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--model", "final", "--api-key-env", "MY_ENV_KEY"],
      {
        isTTY: false,
        stdout: io.stdout as unknown as NodeJS.WritableStream,
        stderr: io.stderr as unknown as NodeJS.WritableStream,
      },
    );
    assert.equal(rc, 0, io.stderr.text());
    const text = readFileSync(cfg, "utf8");
    const modelLines = text.split("\n").filter((l) => l.startsWith("DS_MODEL="));
    assert.deepEqual(modelLines, ["DS_MODEL=final"]);
    assert.match(text, /^DS_API_KEY=""$/m);
    assert.match(text, /^DS_API_KEY_ENV=MY_ENV_KEY$/m);
  }));

test("setup refuses DS_WORKER_SANDBOX=off and DS_VERIFY_NETWORK=loopback in redirected config", () =>
  withTemp(async (dir, setup) => {
    const cfgDir = join(dir, "cfg");
    mkdirSync(cfgDir, { mode: 0o700 });
    const cfg = join(cfgDir, "config");
    const io1 = captureStreams();
    const rc1 = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--set", "DS_WORKER_SANDBOX=off"],
      { isTTY: false, stdout: io1.stdout as unknown as NodeJS.WritableStream, stderr: io1.stderr as unknown as NodeJS.WritableStream },
    );
    assert.equal(rc1, 2);
    assert.match(io1.stderr.text(), /trusted home config/);

    const io2 = captureStreams();
    const rc2 = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--set", "DS_VERIFY_NETWORK=loopback"],
      { isTTY: false, stdout: io2.stdout as unknown as NodeJS.WritableStream, stderr: io2.stderr as unknown as NodeJS.WritableStream },
    );
    assert.equal(rc2, 2);
    assert.match(io2.stderr.text(), /trusted home config/);
  }));

test("setup refuses group-writable existing config, URL userinfo/query secrets, and bad DS_STATE_DIR", { skip: process.platform === "win32" }, () =>
  withTemp(async (dir, setup) => {
    const cfgDir = join(dir, "cfg");
    mkdirSync(cfgDir, { mode: 0o700 });
    const cfg = join(cfgDir, "config");
    writeFileSync(cfg, "DS_MODEL=old\n", { mode: 0o600 });
    chmodSync(cfg, 0o620);
    const io1 = captureStreams();
    const rc1 = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--model", "new"],
      { isTTY: false, stdout: io1.stdout as unknown as NodeJS.WritableStream, stderr: io1.stderr as unknown as NodeJS.WritableStream },
    );
    assert.equal(rc1, 2);
    assert.match(io1.stderr.text(), /writable/);

    chmodSync(cfg, 0o600);
    const io2 = captureStreams();
    const rc2 = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--endpoint", "https://user:pass@api.example.com/v1"],
      { isTTY: false, stdout: io2.stdout as unknown as NodeJS.WritableStream, stderr: io2.stderr as unknown as NodeJS.WritableStream },
    );
    assert.equal(rc2, 2);
    assert.match(io2.stderr.text(), /userinfo/);

    const io3 = captureStreams();
    const rc3 = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--endpoint", "https://api.example.com/v1?api_key=abc"],
      { isTTY: false, stdout: io3.stdout as unknown as NodeJS.WritableStream, stderr: io3.stderr as unknown as NodeJS.WritableStream },
    );
    assert.equal(rc3, 2);
    assert.match(io3.stderr.text(), /forbidden/);

    const io4 = captureStreams();
    const rc4 = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--set", "DS_STATE_DIR=~/.pi/state"],
      { isTTY: false, stdout: io4.stdout as unknown as NodeJS.WritableStream, stderr: io4.stderr as unknown as NodeJS.WritableStream },
    );
    assert.equal(rc4, 2);
    assert.match(io4.stderr.text(), /~\/\.pi/);

    const io5 = captureStreams();
    const rc5 = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--set", "DS_IDLE_TIMEOUT=0"],
      { isTTY: false, stdout: io5.stdout as unknown as NodeJS.WritableStream, stderr: io5.stderr as unknown as NodeJS.WritableStream },
    );
    assert.equal(rc5, 0, io5.stderr.text());
    assert.match(readFileSync(cfg, "utf8"), /^DS_IDLE_TIMEOUT=0$/m);
  }));

test("setup refuses --prompt-api-key with --api-key-env, masks unknown flag values, and saves interactive secret with 0600 without echoing", { skip: process.platform === "win32" }, () =>
  withTemp(async (dir, setup) => {
    const cfgDir = join(dir, "cfg");
    mkdirSync(cfgDir, { mode: 0o700 });
    const cfg = join(cfgDir, "config");

    const io1 = captureStreams();
    const rc1 = await setup.runSetup(
      ["--config", cfg, "--no-doctor", "--prompt-api-key", "--api-key-env", "MY_KEY"],
      { isTTY: true, stdout: io1.stdout as unknown as NodeJS.WritableStream, stderr: io1.stderr as unknown as NodeJS.WritableStream },
    );
    assert.equal(rc1, 2);
    assert.match(io1.stderr.text(), /cannot be combined/);

    const io2 = captureStreams();
    const rc2 = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--api_key=must-not-echo-999"],
      { isTTY: false, stdout: io2.stdout as unknown as NodeJS.WritableStream, stderr: io2.stderr as unknown as NodeJS.WritableStream },
    );
    assert.equal(rc2, 2);
    assert.equal(io2.stderr.text().includes("must-not-echo-999"), false);

    const io3 = captureStreams();
    const secretVal = "mock-prompt-secret-token-777";
    const rc3 = await setup.runSetup(
      ["--config", cfg, "--no-doctor", "--endpoint", "https://api.example.com/v1", "--prompt-api-key"],
      {
        isTTY: true,
        stdout: io3.stdout as unknown as NodeJS.WritableStream,
        stderr: io3.stderr as unknown as NodeJS.WritableStream,
        promptLine: async (_label, def) => def,
        promptSecret: async () => secretVal,
        probeModels: async () => ({ ok: false, status: null, models: [], modelContexts: {}, error: "offline" }),
      },
    );
    assert.equal(rc3, 0, io3.stderr.text());
    assert.equal(statSync(cfg).mode & 0o777, 0o600);
    assert.match(readFileSync(cfg, "utf8"), new RegExp(`^DS_API_KEY=${secretVal}$`, "m"));
    assert.equal(io3.stdout.text().includes(secretVal), false);
    assert.equal(io3.stderr.text().includes(secretVal), false);
  }));

test("setup refuses DS_CRITIC_API_KEY on argv and refuses symlinked parent directory before creating subdirs", { skip: process.platform === "win32" }, () =>
  withTemp(async (dir, setup) => {
    const cfg = join(dir, "cfg", "config");
    const io1 = captureStreams();
    const rc1 = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--set", "DS_CRITIC_API_KEY=dummy"],
      { isTTY: false, stdout: io1.stdout as unknown as NodeJS.WritableStream, stderr: io1.stderr as unknown as NodeJS.WritableStream },
    );
    assert.equal(rc1, 2);
    assert.match(io1.stderr.text(), /forbidden on argv/);

    const realDir = join(dir, "real-dir");
    mkdirSync(realDir, { mode: 0o700 });
    const symDir = join(dir, "sym-dir");
    symlinkSync(realDir, symDir);
    const badCfg = join(symDir, "sub", "config");
    const io2 = captureStreams();
    const rc2 = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", badCfg, "--model", "local"],
      { isTTY: false, stdout: io2.stdout as unknown as NodeJS.WritableStream, stderr: io2.stderr as unknown as NodeJS.WritableStream },
    );
    assert.equal(rc2, 2);
    assert.match(io2.stderr.text(), /non-symlink/);
  }));

test("setup refuses bare positional secret without echoing, refuses adding key to existing http:// endpoint, and rejects symlinked trusted config", { skip: process.platform === "win32" }, () =>
  withTemp(async (dir, setup) => {
    const cfgDir = join(dir, "cfg");
    mkdirSync(cfgDir, { mode: 0o700 });
    const cfg = join(cfgDir, "config");

    const io1 = captureStreams();
    const rc1 = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "bare-secret-value-888"],
      { isTTY: false, stdout: io1.stdout as unknown as NodeJS.WritableStream, stderr: io1.stderr as unknown as NodeJS.WritableStream },
    );
    assert.equal(rc1, 2);
    assert.equal(io1.stderr.text().includes("bare-secret-value-888"), false);

    writeFileSync(cfg, "DS_MODEL=local\nDS_ENDPOINT=http://10.0.0.20:8000/v1\n", { mode: 0o600 });
    const io2 = captureStreams();
    const rc2 = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--api-key-env", "MY_KEY"],
      { isTTY: false, stdout: io2.stdout as unknown as NodeJS.WritableStream, stderr: io2.stderr as unknown as NodeJS.WritableStream },
    );
    assert.equal(rc2, 2);
    assert.match(io2.stderr.text(), /non-loopback http/);

    const io3 = captureStreams();
    const rc3 = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--role", "critic", "--api-key-env", "CRITIC_KEY"],
      { isTTY: false, stdout: io3.stdout as unknown as NodeJS.WritableStream, stderr: io3.stderr as unknown as NodeJS.WritableStream },
    );
    assert.equal(rc3, 2);
    assert.match(io3.stderr.text(), /non-loopback http/);

    const { createRequire, syncBuiltinESMExports } = await import("node:module");
    const req = createRequire(import.meta.url);
    const osCjs = req("node:os") as typeof import("node:os");
    const realInfo = osCjs.userInfo();
    const fakeHome = join(dir, "fakehome");
    const trustedDir = join(fakeHome, ".config", "ds-worker");
    mkdirSync(trustedDir, { recursive: true, mode: 0o700 });
    const targetCfg = join(dir, "target-cfg");
    writeFileSync(targetCfg, "DS_MODEL=local\n", { mode: 0o600 });
    symlinkSync(targetCfg, join(trustedDir, "config"));
    const origUserInfo = osCjs.userInfo;
    osCjs.userInfo = (() => ({ ...realInfo, homedir: fakeHome })) as typeof osCjs.userInfo;
    syncBuiltinESMExports();
    try {
      const io4 = captureStreams();
      const rc4 = await setup.runSetup(
        ["--non-interactive", "--no-doctor", "--config", targetCfg, "--set", "DS_WORKER_SANDBOX=off"],
        { isTTY: false, stdout: io4.stdout as unknown as NodeJS.WritableStream, stderr: io4.stderr as unknown as NodeJS.WritableStream },
      );
      assert.equal(rc4, 2);
      assert.match(io4.stderr.text(), /trusted home config/);

      // Positive trusted-home config write (non-symlink, 0700 parent dir)
      rmSync(join(trustedDir, "config"));
      chmodSync(fakeHome, 0o700);
      chmodSync(join(fakeHome, ".config"), 0o700);
      const trustedCfg = join(trustedDir, "config");
      const io5 = captureStreams();
      const rc5 = await setup.runSetup(
        ["--non-interactive", "--no-doctor", "--config", trustedCfg, "--set", "DS_WORKER_SANDBOX=off", "--set", "DS_VERIFY_NETWORK=loopback"],
        { isTTY: false, stdout: io5.stdout as unknown as NodeJS.WritableStream, stderr: io5.stderr as unknown as NodeJS.WritableStream },
      );
      assert.equal(rc5, 0, io5.stderr.text());
      assert.equal(statSync(trustedCfg).mode & 0o777, 0o600);
      const trustedText = readFileSync(trustedCfg, "utf8");
      assert.match(trustedText, /^DS_WORKER_SANDBOX=off$/m);
      assert.match(trustedText, /^DS_VERIFY_NETWORK=loopback$/m);
    } finally {
      osCjs.userInfo = origUserInfo;
      syncBuiltinESMExports();
    }
  }));

test("setup deletes stale role auth lines so the new base credential is inherited", () =>
  withTemp(async (dir, setup) => {
    const cfg = join(dir, "config");
    writeFileSync(cfg, [
      "DS_ENDPOINT=https://old.test", "# DS_CRITIC_API_KEY_ENV=comment",
      "DS_CRITIC_API_KEY_ENV=OLDER_KEY", "DS_CRITIC_API_KEY_ENV=OLD_KEY", 'DS_CRITIC_API_KEY=""',
    ].join("\n"), { mode: 0o600 });
    const io = captureStreams();
    const rc = await setup.runSetup(["--non-interactive", "--no-doctor", "--config", cfg,
      "--endpoint", "https://new.test", "--api-key-env", "NEW_KEY"], {
      isTTY: false, stderr: io.stderr as unknown as NodeJS.WritableStream, stdout: io.stdout as unknown as NodeJS.WritableStream,
    });
    assert.equal(rc, 0, io.stderr.text());
    const text = readFileSync(cfg, "utf8");
    assert.doesNotMatch(text, /^DS_CRITIC_API_KEY(?:_ENV)?=/m);
    assert.match(text, /^# DS_CRITIC_API_KEY_ENV=comment$/m);
    const critic = resolveRoleConfig("critic", readConfigSnapshot(cfg), {}, { NEW_KEY: "new-secret" });
    assert.equal(critic.apiKeyEnv, "NEW_KEY");
    assert.equal(critic.apiKey, "new-secret");
  }));

test("setup clears stale auth only when the effective destination changes", () =>
  withTemp(async (dir, setup) => {
    const cfg = join(dir, "config");
    writeFileSync(cfg, [
      "DS_ENDPOINT=https://one.test/v1", "DS_API_KEY=old-secret",
      "DS_CRITIC_API_KEY_ENV=INHERITED", "DS_WORKER_ENDPOINT=https://worker.test/v1",
      "DS_WORKER_API_KEY_ENV=UNCHANGED",
    ].join("\n"), { mode: 0o600 });
    const io = captureStreams();
    const run = (...args: string[]) => setup.runSetup(["--non-interactive", "--no-doctor", "--config", cfg, ...args],
      { isTTY: false, stderr: io.stderr as unknown as NodeJS.WritableStream, stdout: io.stdout as unknown as NodeJS.WritableStream });
    assert.equal(await run("--endpoint", "https://ONE.test:443/v1/"), 0);
    assert.match(readFileSync(cfg, "utf8"), /DS_API_KEY=old-secret/);
    assert.equal(await run("--endpoint", "http://new.test/v1"), 0);
    const text = readFileSync(cfg, "utf8");
    assert.doesNotMatch(text, /old-secret|INHERITED/);
    assert.match(text, /DS_WORKER_API_KEY_ENV=UNCHANGED/);
    assert.match(io.stderr.text(), /cleared DS_API_KEY/);
    assert.doesNotMatch(io.stderr.text(), /old-secret/);
    assert.equal(await run("--role", "worker", "--endpoint", "https://other.test", "--api-key-env", "NEW_KEY"), 0);
    assert.match(readFileSync(cfg, "utf8"), /DS_WORKER_API_KEY_ENV=NEW_KEY/);
    assert.equal(await run("--role", "worker", "--endpoint", "https://final.test"), 0);
    assert.doesNotMatch(readFileSync(cfg, "utf8"), /NEW_KEY/);
  }));

test("setup preserves pre-existing blank role auth opt-out across base rebinding", () =>
  withTemp(async (dir, setup) => {
    const cfg = join(dir, "config");
    writeFileSync(cfg, [
      "DS_ENDPOINT=https://old.test",
      "DS_API_KEY_ENV=OLD_KEY",
      'DS_WORKER_API_KEY_ENV=""',
    ].join("\n") + "\n", { mode: 0o600 });
    const io = captureStreams();
    const rc = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--endpoint", "https://new.test", "--api-key-env", "NEW_KEY"],
      { isTTY: false, stderr: io.stderr as unknown as NodeJS.WritableStream, stdout: io.stdout as unknown as NodeJS.WritableStream },
    );
    assert.equal(rc, 0, io.stderr.text());
    const snap = readConfigSnapshot(cfg);
    assert.equal(snap.entries.get("DS_WORKER_API_KEY_ENV"), "");
    assert.equal(resolveRoleConfig("worker", snap, {}, { NEW_KEY: "new-secret" }).apiKey, "");
    assert.equal(resolveRoleConfig("critic", snap, {}, { NEW_KEY: "new-secret" }).apiKey, "new-secret");
  }));

test("setup --non-interactive --preset configures all hosted and local presets accurately", () =>
  withTemp(async (dir, setup) => {
    const cases: Array<{ preset: string; endpoint: string; envKey: string; env?: NodeJS.ProcessEnv; model?: string; ctx?: string }> = [
      { preset: "fireworks", endpoint: "https://api.fireworks.ai/inference/v1", envKey: "FIREWORKS_API_KEY", model: "auto" },
      { preset: "fireworks-us", endpoint: "https://us.api.fireworks.ai/inference/v1", envKey: "FIREWORKS_API_KEY", model: "auto" },
      { preset: "coralbricks", endpoint: "https://inference.coralbricks.ai/v1", envKey: "CORALBRICKS_API_KEY" },
      { preset: "commandcode", endpoint: "https://api.commandcode.ai/provider/v1", envKey: "COMMAND_CODE_API_KEY" },
      { preset: "commandcode", endpoint: "https://api.commandcode.ai/provider/v1", envKey: "COMMANDCODE_API_KEY", env: { COMMANDCODE_API_KEY: "cc-alt" } },
      { preset: "opencode-zen", endpoint: "https://opencode.ai/zen/v1", envKey: "OPENCODE_API_KEY" },
      { preset: "opencode-go", endpoint: "https://opencode.ai/zen/go/v1", envKey: "OPENCODE_API_KEY" },
      { preset: "openai", endpoint: "https://api.openai.com/v1", envKey: "OPENAI_API_KEY" },
      { preset: "anthropic", endpoint: "https://api.anthropic.com/v1", envKey: "ANTHROPIC_API_KEY", ctx: "1000000" },
      { preset: "google", endpoint: "https://generativelanguage.googleapis.com/v1beta/openai", envKey: "GEMINI_API_KEY", ctx: "1048576" },
      { preset: "google", endpoint: "https://generativelanguage.googleapis.com/v1beta/openai", envKey: "GOOGLE_API_KEY", env: { GOOGLE_API_KEY: "goog-alt" }, ctx: "1048576" },
      { preset: "deepseek", endpoint: "https://api.deepseek.com/v1", envKey: "DEEPSEEK_API_KEY" },
      { preset: "openrouter", endpoint: "https://openrouter.ai/api/v1", envKey: "OPENROUTER_API_KEY" },
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i]!;
      const cfg = join(dir, `cfg-${i}`, "config");
      const io = captureStreams();
      const rc = await setup.runSetup(
        ["--non-interactive", "--no-doctor", "--config", cfg, "--preset", c.preset],
        {
          isTTY: false,
          env: c.env ?? {},
          stdout: io.stdout as unknown as NodeJS.WritableStream,
          stderr: io.stderr as unknown as NodeJS.WritableStream,
        },
      );
      assert.equal(rc, 0, `${c.preset}: ${io.stderr.text()}`);
      const snap = readConfigSnapshot(cfg);
      assert.equal(snap.entries.get("DS_ENDPOINT"), c.endpoint);
      assert.equal(snap.entries.get("DS_API_KEY_ENV"), c.envKey);
      assert.equal(snap.entries.get("DS_EFFORT"), "high");
      assert.equal(snap.entries.get("DS_CONTEXT_WINDOW"), c.ctx ?? "131072");
      if (c.model) assert.equal(snap.entries.get("DS_MODEL"), c.model);
    }

    // Explicit flag overrides preset defaults, and local role override clears inherited base auth.
    const cfgLocal = join(dir, "local-override", "config");
    const ioBase = captureStreams();
    assert.equal(await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfgLocal, "--preset", "fireworks", "--model", "glm-latest", "--effort", "medium"],
      { isTTY: false, stdout: ioBase.stdout as unknown as NodeJS.WritableStream, stderr: ioBase.stderr as unknown as NodeJS.WritableStream },
    ), 0);
    assert.equal(readConfigSnapshot(cfgLocal).entries.get("DS_MODEL"), "glm-latest");
    assert.equal(readConfigSnapshot(cfgLocal).entries.get("DS_EFFORT"), "medium");

    const ioRole = captureStreams();
    assert.equal(await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfgLocal, "--role", "worker", "--preset", "local", "--endpoint", "http://127.0.0.1:8080/v1", "--model", "local-coder"],
      { isTTY: false, stdout: ioRole.stdout as unknown as NodeJS.WritableStream, stderr: ioRole.stderr as unknown as NodeJS.WritableStream },
    ), 0);
    const snapLocal = readConfigSnapshot(cfgLocal);
    assert.equal(snapLocal.entries.get("DS_WORKER_API_KEY_ENV"), "");
    assert.equal(resolveRoleConfig("worker", snapLocal, {}, { FIREWORKS_API_KEY: "fw-secret" }).apiKey, "");
    assert.equal(resolveRoleConfig("worker", snapLocal, {}, { FIREWORKS_API_KEY: "fw-secret" }).effort, "max");

    // Unknown preset fails closed without echoing value.
    const ioBad = captureStreams();
    assert.equal(await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfgLocal, "--preset", "nope-secret-999"],
      { isTTY: false, stdout: ioBad.stdout as unknown as NodeJS.WritableStream, stderr: ioBad.stderr as unknown as NodeJS.WritableStream },
    ), 2);
    assert.equal(ioBad.stderr.text().includes("nope-secret-999"), false);
  }));

test("setup interactive wizard: local host/port (no hardcoded LAN IP), /models context auto-fill, and fireworks /filter + env detect", () =>
  withTemp(async (dir, setup) => {
    // 1. Local server wizard: target=1, provider=1 (local), host=10.0.0.5, port=8080, single model auto-suggested, effort=high, auto context=65536.
    const localCfg = join(dir, "wiz-local", "config");
    const localAnswers = ["1", "1", "10.0.0.5", "8080", "", "high", ""];
    const ioLocal = captureStreams();
    const rcLocal = await setup.runSetup(["--no-doctor", "--config", localCfg], {
      isTTY: true,
      stdout: ioLocal.stdout as unknown as NodeJS.WritableStream,
      stderr: ioLocal.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_label, def) => {
        const next = localAnswers.shift();
        return next === "" || next === undefined ? def : next;
      },
      probeModels: async (opts) => {
        assert.equal(opts.endpoint, "http://10.0.0.5:8080/v1");
        assert.equal(opts.apiKey, "");
        return { ok: true, status: 200, models: ["local-qwen"], modelContexts: { "local-qwen": 65536 }, error: null };
      },
    });
    assert.equal(rcLocal, 0, ioLocal.stderr.text());
    assert.equal(/\b192\.168\./.test(ioLocal.stdout.text()), false, "local setup UI must not hardcode a private LAN IP");
    assert.match(ioLocal.stdout.text(), /vLLM, llama\.cpp, Ollama, LM Studio/);
    const localSnap = readConfigSnapshot(localCfg);
    assert.equal(localSnap.entries.get("DS_ENDPOINT"), "http://10.0.0.5:8080/v1");
    assert.equal(localSnap.entries.get("DS_MODEL"), "local-qwen");
    assert.equal(localSnap.entries.get("DS_EFFORT"), "high");
    assert.equal(localSnap.entries.get("DS_CONTEXT_WINDOW"), "65536");

    // 2. Fireworks wizard with env auto-detect, /kimi-k3p1 filter, numbered pick, critic context window, and critic wire prompt.
    const fwCfg = join(dir, "wiz-fw", "config");
    const fwAnswers = ["fireworks", "Y", "responses", "/kimi-k3p1", "1", "high", ""];
    const ioFw = captureStreams();
    const rcFw = await setup.runSetup(["--no-doctor", "--config", fwCfg, "--role", "critic"], {
      isTTY: true,
      env: { FIREWORKS_API_KEY: "fw-mock-env-token" },
      stdout: ioFw.stdout as unknown as NodeJS.WritableStream,
      stderr: ioFw.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_label, def) => {
        const next = fwAnswers.shift();
        return next === "" || next === undefined ? def : next;
      },
      probeModels: async (opts) => {
        assert.equal(opts.apiKey, "fw-mock-env-token");
        return {
          ok: true,
          status: 200,
          models: ["accounts/fireworks/models/glm-5p4", "accounts/fireworks/models/kimi-k3p1-pro"],
          modelContexts: { "accounts/fireworks/models/kimi-k3p1-pro": 1000000 },
          error: null,
        };
      },
    });
    assert.equal(rcFw, 0, ioFw.stderr.text());
    assert.equal(ioFw.stdout.text().includes("fw-mock-env-token"), false);
    const fwSnap = readConfigSnapshot(fwCfg);
    assert.equal(fwSnap.entries.get("DS_CRITIC_ENDPOINT"), "https://api.fireworks.ai/inference/v1");
    assert.equal(fwSnap.entries.get("DS_CRITIC_API_KEY_ENV"), "FIREWORKS_API_KEY");
    assert.equal(fwSnap.entries.get("DS_CRITIC_MODEL"), "accounts/fireworks/models/kimi-k3p1-pro");
    assert.equal(fwSnap.entries.get("DS_CRITIC_CONTEXT_WINDOW"), "1000000");
    assert.equal(fwSnap.entries.get("DS_CRITIC_WIRE"), "responses");
  }));

test("setup never leaks stale credential to /models on endpoint or auth change, and local role clears env-only base auth", () =>
  withTemp(async (dir, setup) => {
    const cfgDir = join(dir, "stale-probe");
    mkdirSync(cfgDir, { mode: 0o700 });
    const cfg = join(cfgDir, "config");
    writeFileSync(cfg, "DS_ENDPOINT=https://old.example/v1\nDS_API_KEY=old-stale-secret\n", { mode: 0o600 });

    // Switching to fireworks preset with unset FIREWORKS_API_KEY must NOT send old-stale-secret to /models.
    let seenProbeKey = "UNSET";
    const answers = ["1", "fireworks", "1", "FIREWORKS_API_KEY", "auto", "high", "131072"];
    const io1 = captureStreams();
    const rc1 = await setup.runSetup(["--no-doctor", "--config", cfg], {
      isTTY: true,
      env: {},
      stdout: io1.stdout as unknown as NodeJS.WritableStream,
      stderr: io1.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_label, def) => answers.shift() ?? def,
      probeModels: async (opts) => {
        seenProbeKey = opts.apiKey ?? "";
        return { ok: true, status: 200, models: ["auto"], modelContexts: {}, error: null };
      },
    });
    assert.equal(rc1, 0, io1.stderr.text());
    assert.equal(seenProbeKey, "");

    // Local role override clears inherited env-only base auth even when target matches normalized endpoint.
    const cfgEnv = join(dir, "env-inherit");
    mkdirSync(cfgEnv, { mode: 0o700 });
    const envFile = join(cfgEnv, "config");
    writeFileSync(envFile, "DS_ENDPOINT=http://127.0.0.1:8000/v1\n", { mode: 0o600 });
    const io2 = captureStreams();
    const rc2 = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", envFile, "--role", "worker", "--preset", "local", "--endpoint", "http://127.0.0.1:8000/v1", "--model", "local-m"],
      {
        isTTY: false,
        env: { DS_API_KEY: "env-only-base-secret" },
        stdout: io2.stdout as unknown as NodeJS.WritableStream,
        stderr: io2.stderr as unknown as NodeJS.WritableStream,
      },
    );
    assert.equal(rc2, 0, io2.stderr.text());
    const snap = readConfigSnapshot(envFile);
    assert.equal(snap.entries.get("DS_WORKER_API_KEY"), "");
    assert.equal(snap.entries.get("DS_WORKER_API_KEY_ENV"), "");
  }));

test("setup r08 regressions: custom [3] no-auth, local empty --prompt-api-key, --set blank direct key, prototype model names, and offscreen leading-slash ID", () =>
  withTemp(async (dir, setup) => {
    // 1. Custom [3] No API key explicitly blanks existing auth and probes unauthenticated.
    const customCfg = join(dir, "custom-noauth", "config");
    mkdirSync(join(dir, "custom-noauth"), { mode: 0o700 });
    writeFileSync(customCfg, "DS_ENDPOINT=https://gw.example/v1\nDS_API_KEY=keep-out\n", { mode: 0o600 });
    let probeKey1 = "UNSET";
    const ans1 = ["1", "custom", "https://gw.example/v1", "3", "m1", "high", "131072"];
    const io1 = captureStreams();
    assert.equal(await setup.runSetup(["--no-doctor", "--config", customCfg], {
      isTTY: true,
      env: {},
      stdout: io1.stdout as unknown as NodeJS.WritableStream,
      stderr: io1.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_l, def) => ans1.shift() ?? def,
      probeModels: async (o) => { probeKey1 = o.apiKey ?? ""; return { ok: true, status: 200, models: ["m1"], modelContexts: {}, error: null }; },
    }), 0, io1.stderr.text());
    assert.equal(probeKey1, "");
    assert.equal(readConfigSnapshot(customCfg).entries.get("DS_API_KEY"), "");

    // 2. Local preset with empty --prompt-api-key clears existing auth and probes unauthenticated.
    const localCfg = join(dir, "local-empty-prompt", "config");
    mkdirSync(join(dir, "local-empty-prompt"), { mode: 0o700 });
    writeFileSync(localCfg, "DS_ENDPOINT=http://127.0.0.1:8000/v1\nDS_API_KEY=old-local-key\n", { mode: 0o600 });
    let probeKey2 = "UNSET";
    const ans2 = ["1", "1", "127.0.0.1", "8000", "m1", "max", "131072"];
    const io2 = captureStreams();
    assert.equal(await setup.runSetup(["--no-doctor", "--config", localCfg, "--prompt-api-key"], {
      isTTY: true,
      env: {},
      stdout: io2.stdout as unknown as NodeJS.WritableStream,
      stderr: io2.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_l, def) => ans2.shift() ?? def,
      promptSecret: async () => "",
      probeModels: async (o) => { probeKey2 = o.apiKey ?? ""; return { ok: true, status: 200, models: ["m1"], modelContexts: {}, error: null }; },
    }), 0, io2.stderr.text());
    assert.equal(probeKey2, "");
    assert.equal(readConfigSnapshot(localCfg).entries.get("DS_API_KEY"), "");

    // 3. Interactive --set DS_API_KEY="" marks authChanged so old key is never probed.
    const blankCfg = join(dir, "blank-direct", "config");
    mkdirSync(join(dir, "blank-direct"), { mode: 0o700 });
    writeFileSync(blankCfg, "DS_ENDPOINT=https://same.example/v1\nDS_API_KEY=old-direct\n", { mode: 0o600 });
    let probeKey3 = "UNSET";
    const ans3 = ["m1", "high", "131072"];
    const io3 = captureStreams();
    assert.equal(await setup.runSetup(["--no-doctor", "--config", blankCfg, "--endpoint", "https://same.example/v1", "--set", "DS_API_KEY="], {
      isTTY: true,
      env: {},
      stdout: io3.stdout as unknown as NodeJS.WritableStream,
      stderr: io3.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_l, def) => ans3.shift() ?? def,
      probeModels: async (o) => { probeKey3 = o.apiKey ?? ""; return { ok: true, status: 200, models: ["m1"], modelContexts: {}, error: null }; },
    }), 0, io3.stderr.text());
    assert.equal(probeKey3, "");

    // 4. Offscreen (>20th) leading-slash model ID is accepted directly without looping.
    const offCfg = join(dir, "offscreen", "config");
    mkdirSync(join(dir, "offscreen"), { mode: 0o700 });
    const manyModels = [...Array.from({ length: 22 }, (_, i) => `m${i}`), "/models/offscreen-qwen"];
    const ans4 = ["1", "1", "127.0.0.1", "8000", "/models/offscreen-qwen", "max", ""];
    const io4 = captureStreams();
    assert.equal(await setup.runSetup(["--no-doctor", "--config", offCfg], {
      isTTY: true,
      env: {},
      stdout: io4.stdout as unknown as NodeJS.WritableStream,
      stderr: io4.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_l, def) => {
        const next = ans4.shift();
        return next === "" || next === undefined ? def : next;
      },
      probeModels: async () => ({ ok: true, status: 200, models: manyModels, modelContexts: {}, error: null }),
    }), 0, io4.stderr.text());
    assert.equal(readConfigSnapshot(offCfg).entries.get("DS_MODEL"), "/models/offscreen-qwen");
    assert.equal(readConfigSnapshot(offCfg).entries.get("DS_CONTEXT_WINDOW"), "131072");
  }));

test("setup r09 regression: selecting prototype-named model 'toString' falls back to numeric DS_CONTEXT_WINDOW", () =>
  withTemp(async (dir, setup) => {
    const cfgDir = join(dir, "proto-select");
    mkdirSync(cfgDir, { mode: 0o700 });
    const cfg = join(cfgDir, "config");
    // Pass a plain object so Object.prototype.toString exists on its prototype chain,
    // and actually select "toString" as the chosen model ID while accepting default context window.
    const answers = ["1", "1", "127.0.0.1", "8000", "1", "max", ""];
    const io = captureStreams();
    const rc = await setup.runSetup(["--no-doctor", "--config", cfg], {
      isTTY: true,
      env: {},
      stdout: io.stdout as unknown as NodeJS.WritableStream,
      stderr: io.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_l, def) => {
        const next = answers.shift();
        return next === "" || next === undefined ? def : next;
      },
      probeModels: async () => ({
        ok: true,
        status: 200,
        models: ["toString", "other-model"],
        modelContexts: { "other-model": 65536 },
        error: null,
      }),
    });
    assert.equal(rc, 0, io.stderr.text());
    const snap = readConfigSnapshot(cfg);
    assert.equal(snap.entries.get("DS_MODEL"), "toString");
    assert.equal(snap.entries.get("DS_CONTEXT_WINDOW"), "131072");
    assert.equal(io.stdout.text().includes("native code"), false);
    assert.equal(io.stdout.text().includes("function toString"), false);
  }));

test("setup fireworks explicit lineup, includeDocsFallback, /all expansion, literal /all ID, and --no-probe offline", () =>
  withTemp(async (dir, setup) => {
    const fwPreset = setup.SETUP_PRESETS.find((p) => p.id === "fireworks");
    const fwUsPreset = setup.SETUP_PRESETS.find((p) => p.id === "fireworks-us");
    assert.ok(fwPreset?.quickModels);
    assert.ok(fwUsPreset?.quickModels);
    assert.equal(fwPreset.quickModels[0], "auto");
    for (const id of [
      "accounts/fireworks/models/deepseek-v4p1-flash-1214",
      "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
      "accounts/fireworks/models/glm-5p4",
      "accounts/fireworks/models/kimi-k3p1-pro",
    ]) {
      assert.ok(fwPreset.quickModels.includes(id), `expected ${id} in fireworks quickModels`);
      assert.ok(
        fwPreset.quickModels.indexOf(id) < fwPreset.quickModels.indexOf("deepseek-flash-latest"),
        `expected explicit model ${id} before -latest aliases`,
      );
    }
    assert.ok(fwUsPreset.quickModels.includes("accounts/fireworks/routers/deepseek-v4p1-flash-1214-us"));
    assert.ok(fwUsPreset.quickModels.includes("accounts/fireworks/routers/glm-5p3-us"));
    assert.ok(fwUsPreset.quickModels.includes("accounts/fireworks/models/muse-spark-open"));

    // 1. Interactive Fireworks probe passes includeDocsFallback: true, prioritizes live probed models,
    // prints warning/source, merges FIREWORKS_MODEL_CONTEXTS without overwriting probed values, and supports /all.
    const fwCfg = join(dir, "fw-all", "config");
    let sawIncludeDocs: boolean | undefined;
    let sawTimeoutMs: number | undefined;
    const probedModels = [
      "accounts/fireworks/models/glm-5p4",
      "accounts/fireworks/models/deepseek-v4p1-flash-1214",
      "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
      "accounts/fireworks/models/kimi-k3p1-pro",
    ];
    const totalExpected = new Set(["auto", ...probedModels, ...fwPreset.quickModels]).size;
    assert.ok(totalExpected > 20, "expected >20 fireworks models to exercise /all expansion");
    const fwAnswers = ["1", "fireworks", "1", "FIREWORKS_API_KEY", "/all", String(totalExpected), "high", ""];
    const ioFw = captureStreams();
    const rcFw = await setup.runSetup(["--no-doctor", "--config", fwCfg], {
      isTTY: true,
      env: {},
      stdout: ioFw.stdout as unknown as NodeJS.WritableStream,
      stderr: ioFw.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_l, def) => {
        const next = fwAnswers.shift();
        return next === "" || next === undefined ? def : next;
      },
      probeModels: async (opts) => {
        sawIncludeDocs = opts.includeDocsFallback;
        sawTimeoutMs = opts.timeoutMs;
        return {
          ok: true,
          status: 401,
          models: probedModels,
          modelContexts: { "accounts/fireworks/models/glm-5p4": 262144 },
          source: "fireworks-docs",
          warning: "Live Fireworks API unavailable (HTTP 401); loaded official Fireworks docs lineup",
          error: null,
        };
      },
    });
    assert.equal(rcFw, 0, ioFw.stderr.text());
    assert.equal(sawIncludeDocs, true);
    assert.equal(sawTimeoutMs, 5000);
    const outText = ioFw.stdout.text();
    assert.match(outText, new RegExp(`Available models \\(${totalExpected} total, showing 20\\) \\[fireworks-docs\\]:`));
    assert.match(outText, /or \/all to show all/);
    assert.match(outText, new RegExp(`Available models \\(${totalExpected} total, showing ${totalExpected}\\) \\[fireworks-docs\\]:`));
    // Live probed order comes first right after "auto" (glm-5p4 before deepseek-v4p1-flash-1214 here).
    assert.match(outText, /\[1\] auto\n\s+\[2\] accounts\/fireworks\/models\/glm-5p4 \(262144 ctx\)\n\s+\[3\] accounts\/fireworks\/models\/deepseek-v4p1-flash-1214 \(1048576 ctx\)/);
    assert.match(ioFw.stderr.text(), /ds-worker setup: note: Live Fireworks API unavailable \(HTTP 401\); loaded official Fireworks docs lineup/);
    const fwSnap = readConfigSnapshot(fwCfg);
    assert.equal(fwSnap.entries.get("DS_MODEL"), fwPreset.quickModels[fwPreset.quickModels.length - 1]);

    // 2. Literal model ID "/all" in candidates is selected directly instead of toggling /all expansion.
    const litCfg = join(dir, "lit-all", "config");
    const litAnswers = ["1", "1", "127.0.0.1", "8000", "/all", "max", ""];
    const ioLit = captureStreams();
    const rcLit = await setup.runSetup(["--no-doctor", "--config", litCfg], {
      isTTY: true,
      env: {},
      stdout: ioLit.stdout as unknown as NodeJS.WritableStream,
      stderr: ioLit.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_l, def) => {
        const next = litAnswers.shift();
        return next === "" || next === undefined ? def : next;
      },
      probeModels: async () => ({
        ok: true,
        status: 200,
        models: ["m1", "/all"],
        modelContexts: {},
        error: null,
      }),
    });
    assert.equal(rcLit, 0, ioLit.stderr.text());
    assert.equal(readConfigSnapshot(litCfg).entries.get("DS_MODEL"), "/all");

    // 3. --no-probe stays 100% offline (never invokes probeModels) while still exposing Fireworks explicit lineup + contexts.
    const offlineCfg = join(dir, "fw-offline", "config");
    let probeCalled = false;
    const offlineAnswers = ["1", "FIREWORKS_API_KEY", "accounts/fireworks/models/deepseek-v4p1-flash-1214", "high", ""];
    const ioOff = captureStreams();
    const rcOff = await setup.runSetup(["--no-doctor", "--no-probe", "--config", offlineCfg, "--preset", "fireworks"], {
      isTTY: true,
      env: {},
      stdout: ioOff.stdout as unknown as NodeJS.WritableStream,
      stderr: ioOff.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_l, def) => {
        const next = offlineAnswers.shift();
        return next === "" || next === undefined ? def : next;
      },
      probeModels: async () => {
        probeCalled = true;
        throw new Error("probeModels must not be called with --no-probe");
      },
    });
    assert.equal(rcOff, 0, ioOff.stderr.text());
    assert.equal(probeCalled, false);
    assert.match(ioOff.stdout.text(), /accounts\/fireworks\/models\/deepseek-v4p1-flash-1214/);
    assert.match(ioOff.stdout.text(), /accounts\/fireworks\/routers\/deepseek-v4p1-flash-1214-ultrafast/);
    assert.match(ioOff.stdout.text(), /accounts\/fireworks\/models\/glm-5p4/);
    assert.match(ioOff.stdout.text(), /accounts\/fireworks\/models\/kimi-k3p1-pro/);
    const offSnap = readConfigSnapshot(offlineCfg);
    assert.equal(offSnap.entries.get("DS_MODEL"), "accounts/fireworks/models/deepseek-v4p1-flash-1214");
    assert.equal(offSnap.entries.get("DS_CONTEXT_WINDOW"), "1048576");
  }));

test("setup #4/#28: rejects secret-like *_API_KEY_ENV without echoing, validates interactively on input, and accepts COMMAND_CODE_API_KEY", () =>
  withTemp(async (dir, setup) => {
    const cfgDir = join(dir, "secret-env");
    mkdirSync(cfgDir, { mode: 0o700 });
    const cfg = join(cfgDir, "config");

    // Legitimate env var names (including 20-char COMMAND_CODE_API_KEY) pass validation.
    for (const good of ["FIREWORKS_API_KEY", "COMMAND_CODE_API_KEY", "MY_CUSTOM_PROVIDER_API_KEY_2"]) {
      assert.doesNotThrow(() => setup.validateSetupEntry("DS_API_KEY_ENV", good, cfg));
      assert.doesNotThrow(() => setup.validateSetupEntry("DS_CRITIC_API_KEY_ENV", good, cfg));
    }

    // Secret-like values are rejected in validateSetupEntry and non-interactive setup without echoing.
    const secrets = [
      "fw_3Zabcd1234567890",
      "sk_live_1234567890abcdef",
      "sk-proj-1234567890abcdef",
      "ghp_1234567890abcdef1234",
      "hf_1234567890abcdef1234",
      "AIzaSyD1234567890abcdef",
    ];
    for (const secret of secrets) {
      assert.throws(
        () => setup.validateSetupEntry("DS_API_KEY_ENV", secret, cfg),
        (err: unknown) => err instanceof setup.SetupError
          && /looks like an API key/i.test(err.message)
          && !err.message.includes(secret),
      );
      const io = captureStreams();
      const rc = await setup.runSetup(
        ["--non-interactive", "--no-doctor", "--config", cfg, "--api-key-env", secret],
        {
          isTTY: false,
          stdout: io.stdout as unknown as NodeJS.WritableStream,
          stderr: io.stderr as unknown as NodeJS.WritableStream,
        },
      );
      assert.equal(rc, 2, `should reject secret-like ${secret}`);
      assert.match(io.stderr.text(), /looks like an API key/i);
      assert.equal(io.stderr.text().includes(secret), false, "must never echo secret");
    }

    // Interactive prompt validates immediately on input, re-prompts cleanly without echoing, and saves valid retry.
    const interactiveCfg = join(dir, "interactive-env", "config");
    const promptsSeen: string[] = [];
    const answers = [
      "1",
      "fireworks",
      "1",
      "fw_3Zabcd1234567890",
      "123-invalid",
      "COMMAND_CODE_API_KEY",
      "auto",
      "high",
      "131072",
    ];
    const ioInt = captureStreams();
    const rcInt = await setup.runSetup(["--no-doctor", "--no-probe", "--config", interactiveCfg], {
      isTTY: true,
      env: {},
      stdout: ioInt.stdout as unknown as NodeJS.WritableStream,
      stderr: ioInt.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (label, def) => {
        promptsSeen.push(label);
        return answers.shift() ?? def;
      },
    });
    assert.equal(rcInt, 0, ioInt.stderr.text());
    assert.equal(promptsSeen.filter((p) => p === "DS_API_KEY_ENV").length, 3);
    assert.match(ioInt.stderr.text(), /looks like an API key/i);
    assert.match(ioInt.stderr.text(), /valid environment variable name/i);
    assert.equal(ioInt.stderr.text().includes("fw_3Zabcd1234567890"), false);
    assert.equal(readConfigSnapshot(interactiveCfg).entries.get("DS_API_KEY_ENV"), "COMMAND_CODE_API_KEY");

    // Repeated invalid interactive entries terminate cleanly (exit 2) instead of looping forever.
    const ioLoop = captureStreams();
    const loopAnswers = ["1", "fireworks", "1"];
    const rcLoop = await setup.runSetup(["--no-doctor", "--no-probe", "--config", join(dir, "loop", "config")], {
      isTTY: true,
      env: {},
      stdout: ioLoop.stdout as unknown as NodeJS.WritableStream,
      stderr: ioLoop.stderr as unknown as NodeJS.WritableStream,
      promptLine: async () => loopAnswers.shift() ?? "fw_3Zabcd1234567890",
    });
    assert.equal(rcLoop, 2);
    assert.match(ioLoop.stderr.text(), /too many invalid DS_API_KEY_ENV attempts/);
    assert.equal(ioLoop.stderr.text().includes("fw_3Zabcd1234567890"), false);
  }));

test("setup #5: sanitizes ANSI CSI/OSC, control/NUL chars, and reflected secrets from probed models before TTY output", () =>
  withTemp(async (dir, setup) => {
    assert.equal(setup.sanitizeForTty("\x1b[31mINJECTED\x1b[0m"), "INJECTED");
    assert.equal(setup.sanitizeForTty("\x1b]0;evil-title\x07model\r\n\0\x7f"), "model");
    assert.equal(setup.sanitizeForTty("\x1b]52;c;YmFk\x1b\\safe-model"), "safe-model");

    const cfg = join(dir, "tty-sanitize", "config");
    const secretToken = "bearer-reflect-secret-xyz987";
    const answers = ["1", "custom", "https://api.example.com/v1", "1", "TEST_API_KEY", "2", "high", ""];
    const io = captureStreams();
    const rc = await setup.runSetup(["--no-doctor", "--config", cfg], {
      isTTY: true,
      env: { TEST_API_KEY: secretToken },
      stdout: io.stdout as unknown as NodeJS.WritableStream,
      stderr: io.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_l, def) => {
        const next = answers.shift();
        return next === "" || next === undefined ? def : next;
      },
      probeModels: async () => ({
        ok: true,
        status: 200,
        models: [
          `\x1b[31mINJECTED-${secretToken}\x1b[0m\n\r\0`,
          "\x1b]0;pwn\x07clean-model\x07",
          "\x1b[31m\x1b[0m\n\0",
        ],
        modelContexts: {
          "\x1b]0;pwn\x07clean-model\x07": 65536,
        },
        source: "src-\x1b[31mred\x1b[0m",
        warning: `warn \x1b[33m${secretToken}\x1b[0m`,
        error: null,
      }),
    });
    assert.equal(rc, 0, io.stderr.text());
    const out = io.stdout.text();
    const err = io.stderr.text();
    assert.equal(out.includes("\x1b"), false, "stdout must contain zero ESC bytes");
    assert.equal(out.includes("\x00"), false, "stdout must contain zero NUL bytes");
    assert.equal(out.includes("\x07"), false, "stdout must contain zero BEL bytes");
    assert.equal(out.includes(secretToken), false, "stdout must never leak reflected secret");
    assert.equal(err.includes("\x1b"), false, "stderr must contain zero ESC bytes");
    assert.equal(err.includes(secretToken), false, "stderr must never leak reflected secret");
    assert.match(out, /\[1\] INJECTED-\[REDACTED\]/);
    assert.match(out, /\[2\] clean-model \(65536 ctx\)/);
    assert.equal(readConfigSnapshot(cfg).entries.get("DS_MODEL"), "clean-model");
    assert.equal(readConfigSnapshot(cfg).entries.get("DS_CONTEXT_WINDOW"), "65536");
  }));

test("setup #22: read-only config dir wraps EACCES as SetupError without leaking .config.tmp-*", { skip: process.platform === "win32" }, () =>
  withTemp(async (dir, setup) => {
    const roDir = join(dir, "ro-cfg");
    mkdirSync(roDir, { mode: 0o700 });
    const cfg = join(roDir, "config");
    writeFileSync(cfg, "DS_MODEL=orig\n", { mode: 0o600 });
    chmodSync(roDir, 0o500);
    try {
      assert.throws(
        () => setup.updateConfigFileAtomic(cfg, new Map([["DS_MODEL", "next"]])),
        (err: unknown) => err instanceof setup.SetupError
          && err.code === "EACCES"
          && /permission denied/i.test(err.message)
          && !err.message.includes(".config.tmp-"),
      );
      const io = captureStreams();
      const rc = await setup.runSetup(
        ["--non-interactive", "--no-doctor", "--config", cfg, "--model", "next"],
        {
          isTTY: false,
          stdout: io.stdout as unknown as NodeJS.WritableStream,
          stderr: io.stderr as unknown as NodeJS.WritableStream,
        },
      );
      assert.equal(rc, 2);
      assert.match(io.stderr.text(), /permission denied/i);
      assert.equal(io.stderr.text().includes(".config.tmp-"), false);
    } finally {
      chmodSync(roDir, 0o700);
    }
  }));

test("setup #25: recovers stale config.lock (dead PID or old mtime) while respecting live/fresh/symlink locks", { skip: process.platform === "win32" }, () =>
  withTemp(async (dir, setup) => {
    const cfgDir = join(dir, "lock-test");
    mkdirSync(cfgDir, { mode: 0o700 });
    const cfg = join(cfgDir, "config");
    const lock = `${cfg}.lock`;
    const lockMeta = `${cfg}.lock.meta`;
    writeFileSync(cfg, "DS_MODEL=v0\n", { mode: 0o600 });

    // 1. Directory lock + matching meta with dead PID recovers immediately.
    mkdirSync(lock, { mode: 0o700 });
    const st1 = lstatSync(lock);
    writeFileSync(
      lockMeta,
      JSON.stringify({ pid: 999_999_999, createdAtMs: Date.now(), dev: st1.dev, ino: st1.ino }),
      { mode: 0o600 },
    );
    setup.updateConfigFileAtomic(cfg, new Map([["DS_MODEL", "recovered-dead-pid"]]));
    assert.equal(readConfigSnapshot(cfg).entries.get("DS_MODEL"), "recovered-dead-pid");
    assert.equal(lstatSync(lock, { throwIfNoEntry: false }), undefined);
    assert.equal(lstatSync(lockMeta, { throwIfNoEntry: false }), undefined);

    // 2. Old empty directory lock (> 60s mtime, no meta) recovers cleanly.
    mkdirSync(lock, { mode: 0o700 });
    const oldTime = new Date(Date.now() - 120_000);
    utimesSync(lock, oldTime, oldTime);
    setup.updateConfigFileAtomic(cfg, new Map([["DS_MODEL", "recovered-old-dir"]]));
    assert.equal(readConfigSnapshot(cfg).entries.get("DS_MODEL"), "recovered-old-dir");
    assert.equal(lstatSync(lock, { throwIfNoEntry: false }), undefined);

    // 3. Regular-file lock containing dead PID recovers cleanly.
    writeFileSync(lock, JSON.stringify({ pid: 999_999_999, createdAtMs: Date.now() }), { mode: 0o600 });
    setup.updateConfigFileAtomic(cfg, new Map([["DS_MODEL", "recovered-dead-file"]]));
    assert.equal(readConfigSnapshot(cfg).entries.get("DS_MODEL"), "recovered-dead-file");
    assert.equal(lstatSync(lock, { throwIfNoEntry: false }), undefined);

    // 4. Live-PID lock (even if backdated > 60s) is NEVER broken.
    mkdirSync(lock, { mode: 0o700 });
    const stLive = lstatSync(lock);
    utimesSync(lock, oldTime, oldTime);
    writeFileSync(
      lockMeta,
      JSON.stringify({ pid: process.pid, createdAtMs: Date.now() - 120_000, dev: stLive.dev, ino: stLive.ino }),
      { mode: 0o600 },
    );
    assert.throws(
      () => setup.updateConfigFileAtomic(cfg, new Map([["DS_MODEL", "must-fail-live"]])),
      /concurrent config update or leftover lock/,
    );
    rmSync(lockMeta, { force: true });
    rmSync(lock, { recursive: true, force: true });

    // 5. Fresh (< 60s) empty directory lock with no meta is NOT broken.
    mkdirSync(lock, { mode: 0o700 });
    assert.throws(
      () => setup.updateConfigFileAtomic(cfg, new Map([["DS_MODEL", "must-fail-fresh"]])),
      /concurrent config update or leftover lock/,
    );
    rmSync(lock, { recursive: true, force: true });

    // 6. Symlinked lock is NEVER followed or broken.
    const victimDir = join(dir, "victim");
    mkdirSync(victimDir, { mode: 0o700 });
    symlinkSync(victimDir, lock);
    assert.throws(
      () => setup.updateConfigFileAtomic(cfg, new Map([["DS_MODEL", "must-fail-symlink"]])),
      /concurrent config update or leftover lock/,
    );
    assert.ok(lstatSync(victimDir).isDirectory());
    rmSync(lock, { force: true });
  }));

test("setup Sol #4: preserves full stored local URL (custom path, query, implicit port 80/443) on defaults and carries path on host/port edits", () =>
  withTemp(async (dir, setup) => {
    // 1. Stored http://127.0.0.1/proxy/team/v1 (implicit port 80, custom path): accepting defaults keeps exact URL.
    const cfg1 = join(dir, "local-path-1", "config");
    mkdirSync(join(dir, "local-path-1"), { mode: 0o700 });
    writeFileSync(cfg1, "DS_ENDPOINT=http://127.0.0.1/proxy/team/v1\nDS_MODEL=old-m\n", { mode: 0o600 });
    let probed1 = "";
    const ans1 = ["1", "1", "", "", "new-m", "max", ""];
    const io1 = captureStreams();
    assert.equal(await setup.runSetup(["--no-doctor", "--config", cfg1], {
      isTTY: true,
      env: {},
      stdout: io1.stdout as unknown as NodeJS.WritableStream,
      stderr: io1.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_l, def) => {
        const next = ans1.shift();
        return next === "" || next === undefined ? def : next;
      },
      probeModels: async (o) => {
        probed1 = o.endpoint;
        return { ok: true, status: 200, models: ["new-m"], modelContexts: {}, error: null };
      },
    }), 0, io1.stderr.text());
    assert.equal(probed1, "http://127.0.0.1/proxy/team/v1");
    assert.equal(readConfigSnapshot(cfg1).entries.get("DS_ENDPOINT"), "http://127.0.0.1/proxy/team/v1");

    // 2. Changing host to localhost while accepting default port keeps implicit port and carries /proxy/team/v1.
    let probed2 = "";
    const ans2 = ["1", "1", "localhost", "", "new-m", "max", ""];
    const io2 = captureStreams();
    assert.equal(await setup.runSetup(["--no-doctor", "--config", cfg1], {
      isTTY: true,
      env: {},
      stdout: io2.stdout as unknown as NodeJS.WritableStream,
      stderr: io2.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_l, def) => {
        const next = ans2.shift();
        return next === "" || next === undefined ? def : next;
      },
      probeModels: async (o) => {
        probed2 = o.endpoint;
        return { ok: true, status: 200, models: ["new-m"], modelContexts: {}, error: null };
      },
    }), 0, io2.stderr.text());
    assert.equal(probed2, "http://localhost/proxy/team/v1");
    assert.equal(readConfigSnapshot(cfg1).entries.get("DS_ENDPOINT"), "http://localhost/proxy/team/v1");

    // 3. Changing port to 9000 preserves /proxy/team/v1.
    let probed3 = "";
    const ans3 = ["1", "1", "", "9000", "new-m", "max", ""];
    const io3 = captureStreams();
    assert.equal(await setup.runSetup(["--no-doctor", "--config", cfg1], {
      isTTY: true,
      env: {},
      stdout: io3.stdout as unknown as NodeJS.WritableStream,
      stderr: io3.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_l, def) => {
        const next = ans3.shift();
        return next === "" || next === undefined ? def : next;
      },
      probeModels: async (o) => {
        probed3 = o.endpoint;
        return { ok: true, status: 200, models: ["new-m"], modelContexts: {}, error: null };
      },
    }), 0, io3.stderr.text());
    assert.equal(probed3, "http://localhost:9000/proxy/team/v1");
    assert.equal(readConfigSnapshot(cfg1).entries.get("DS_ENDPOINT"), "http://localhost:9000/proxy/team/v1");

    // 4. Stored HTTPS implicit-port URL with query string: defaults keep exact URL, port edit preserves scheme/path/query.
    const cfg2 = join(dir, "local-path-2", "config");
    mkdirSync(join(dir, "local-path-2"), { mode: 0o700 });
    writeFileSync(cfg2, "DS_ENDPOINT=https://127.0.0.1/proxy/team/v1?route=gpu\n", { mode: 0o600 });
    const ans4 = ["1", "1", "", "", "m1", "max", ""];
    const io4 = captureStreams();
    assert.equal(await setup.runSetup(["--no-doctor", "--no-probe", "--config", cfg2], {
      isTTY: true,
      env: {},
      stdout: io4.stdout as unknown as NodeJS.WritableStream,
      stderr: io4.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_l, def) => {
        const next = ans4.shift();
        return next === "" || next === undefined ? def : next;
      },
    }), 0, io4.stderr.text());
    assert.equal(readConfigSnapshot(cfg2).entries.get("DS_ENDPOINT"), "https://127.0.0.1/proxy/team/v1?route=gpu");

    const ans5 = ["1", "1", "", "8443", "m1", "max", ""];
    const io5 = captureStreams();
    assert.equal(await setup.runSetup(["--no-doctor", "--no-probe", "--config", cfg2], {
      isTTY: true,
      env: {},
      stdout: io5.stdout as unknown as NodeJS.WritableStream,
      stderr: io5.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_l, def) => {
        const next = ans5.shift();
        return next === "" || next === undefined ? def : next;
      },
    }), 0, io5.stderr.text());
    assert.equal(readConfigSnapshot(cfg2).entries.get("DS_ENDPOINT"), "https://127.0.0.1:8443/proxy/team/v1?route=gpu");
  }));

test("setup Sol #5: accepts populated mixed-case API_KEY_ENV while rejecting unset secret-like names and hard credential prefixes", () =>
  withTemp(async (dir, setup) => {
    const cfg = join(dir, "sol5", "config");
    const ioOk = captureStreams();
    assert.equal(await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--endpoint", "https://api.example.com/v1", "--api-key-env", "team_internalApiKey"],
      {
        isTTY: false,
        env: { team_internalApiKey: "secret-val-123" },
        stdout: ioOk.stdout as unknown as NodeJS.WritableStream,
        stderr: ioOk.stderr as unknown as NodeJS.WritableStream,
      },
    ), 0, ioOk.stderr.text());
    assert.equal(readConfigSnapshot(cfg).entries.get("DS_API_KEY_ENV"), "team_internalApiKey");

    const ioUnset = captureStreams();
    assert.equal(await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--api-key-env", "team_unsetMixedKey"],
      {
        isTTY: false,
        env: {},
        stdout: ioUnset.stdout as unknown as NodeJS.WritableStream,
        stderr: ioUnset.stderr as unknown as NodeJS.WritableStream,
      },
    ), 2);
    assert.match(ioUnset.stderr.text(), /looks like an API key/i);

    const ioHardPrefix = captureStreams();
    assert.equal(await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--api-key-env", "fw_3Zabcd1234567890"],
      {
        isTTY: false,
        env: { fw_3Zabcd1234567890: "populated-but-hard-prefix" },
        stdout: ioHardPrefix.stdout as unknown as NodeJS.WritableStream,
        stderr: ioHardPrefix.stderr as unknown as NodeJS.WritableStream,
      },
    ), 2);
    assert.match(ioHardPrefix.stderr.text(), /looks like an API key/i);
  }));

test("setup Sol #13: refuses DS_WIRE=responses when any tool role inherits it, allows when all 3 tool roles override chat", () =>
  withTemp(async (dir, setup) => {
    const cfg = join(dir, "sol13", "config");

    // 1. Default DS_WIRE=responses with no role overrides must be refused naming explorer, reviewer, worker.
    const io1 = captureStreams();
    const rc1 = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--wire", "responses"],
      { isTTY: false, stdout: io1.stdout as unknown as NodeJS.WritableStream, stderr: io1.stderr as unknown as NodeJS.WritableStream },
    );
    assert.equal(rc1, 2);
    assert.match(io1.stderr.text(), /explorer/);
    assert.match(io1.stderr.text(), /reviewer/);
    assert.match(io1.stderr.text(), /worker/);
    assert.equal(lstatSync(cfg, { throwIfNoEntry: false }), undefined, "invalid wire config must not be created");

    // 2. Partial overrides (only explorer and reviewer) must be refused naming worker specifically.
    const io2 = captureStreams();
    const rc2 = await setup.runSetup(
      [
        "--non-interactive", "--no-doctor", "--config", cfg,
        "--wire", "responses",
        "--set", "DS_EXPLORER_WIRE=chat",
        "--set", "DS_REVIEWER_WIRE=chat",
      ],
      { isTTY: false, stdout: io2.stdout as unknown as NodeJS.WritableStream, stderr: io2.stderr as unknown as NodeJS.WritableStream },
    );
    assert.equal(rc2, 2);
    assert.match(io2.stderr.text(), /worker/);
    assert.equal(/DS_EXPLORER_WIRE=chat/.test(io2.stderr.text()), false);
    assert.equal(lstatSync(cfg, { throwIfNoEntry: false }), undefined);

    // 3. All 3 tool roles overriding chat makes DS_WIRE=responses valid.
    const io3 = captureStreams();
    const rc3 = await setup.runSetup(
      [
        "--non-interactive", "--no-doctor", "--config", cfg,
        "--endpoint", "https://api.example.com/v1",
        "--model", "m1",
        "--wire", "responses",
        "--set", "DS_EXPLORER_WIRE=chat",
        "--set", "DS_REVIEWER_WIRE=chat",
        "--set", "DS_WORKER_WIRE=chat",
      ],
      { isTTY: false, stdout: io3.stdout as unknown as NodeJS.WritableStream, stderr: io3.stderr as unknown as NodeJS.WritableStream },
    );
    assert.equal(rc3, 0, io3.stderr.text());
    const snap = readConfigSnapshot(cfg);
    assert.equal(resolveRoleConfig("explorer", snap, {}, {}).wire, "chat");
    assert.equal(resolveRoleConfig("reviewer", snap, {}, {}).wire, "chat");
    assert.equal(resolveRoleConfig("worker", snap, {}, {}).wire, "chat");
    assert.equal(resolveRoleConfig("critic", snap, {}, {}).wire, "responses");
    assert.equal(resolveRoleConfig("direct", snap, {}, {}).wire, "responses");

    // 4. Clearing a tool role's chat override while DS_WIRE=responses is active must be refused naming worker.
    const io4 = captureStreams();
    const rc4 = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--set", "DS_WORKER_WIRE="],
      { isTTY: false, stdout: io4.stdout as unknown as NodeJS.WritableStream, stderr: io4.stderr as unknown as NodeJS.WritableStream },
    );
    assert.equal(rc4, 2);
    assert.match(io4.stderr.text(), /worker/);
    assert.equal(readConfigSnapshot(cfg).entries.get("DS_WORKER_WIRE"), "chat");
  }));

test("setup Sol #14: validates explicit --endpoint before probing and never prints raw userinfo/query credentials", () =>
  withTemp(async (dir, setup) => {
    const cfg = join(dir, "sol14", "config");
    let probeCalled = false;

    // 1. Interactive setup with userinfo secret in --endpoint: rejected BEFORE probing, secret never printed.
    const io1 = captureStreams();
    const rc1 = await setup.runSetup(
      ["--no-doctor", "--config", cfg, "--endpoint", "https://user:my-secret-pw@api.example.com/v1"],
      {
        isTTY: true,
        env: {},
        stdout: io1.stdout as unknown as NodeJS.WritableStream,
        stderr: io1.stderr as unknown as NodeJS.WritableStream,
        promptLine: async (_l, def) => def,
        probeModels: async () => {
          probeCalled = true;
          return { ok: true, status: 200, models: ["m1"], modelContexts: {}, error: null };
        },
      },
    );
    assert.equal(rc1, 2);
    assert.equal(probeCalled, false, "probeModels must not be called for invalid credential-bearing endpoint");
    assert.match(io1.stderr.text(), /userinfo/i);
    assert.equal(io1.stdout.text().includes("my-secret-pw"), false);
    assert.equal(io1.stderr.text().includes("my-secret-pw"), false);
    assert.equal(io1.stdout.text().includes("Checking "), false);

    // 2. Interactive setup with query token in --endpoint: rejected BEFORE probing, token never printed.
    const io2 = captureStreams();
    const rc2 = await setup.runSetup(
      ["--no-doctor", "--config", cfg, "--endpoint", "http://127.0.0.1:8000/v1?token=my-query-sekret"],
      {
        isTTY: true,
        env: {},
        stdout: io2.stdout as unknown as NodeJS.WritableStream,
        stderr: io2.stderr as unknown as NodeJS.WritableStream,
        promptLine: async (_l, def) => def,
        probeModels: async () => {
          probeCalled = true;
          return { ok: true, status: 200, models: ["m1"], modelContexts: {}, error: null };
        },
      },
    );
    assert.equal(rc2, 2);
    assert.equal(probeCalled, false);
    assert.match(io2.stderr.text(), /forbidden/i);
    assert.equal(io2.stdout.text().includes("my-query-sekret"), false);
    assert.equal(io2.stderr.text().includes("my-query-sekret"), false);

    // 3. Valid endpoint with non-sensitive query string prints sanitized description on Checking line (no raw query).
    const io3 = captureStreams();
    const ans3 = ["3", "m1", "high", "131072"];
    const rc3 = await setup.runSetup(
      ["--no-doctor", "--config", cfg, "--endpoint", "https://api.example.com/v1?route=opaque-tag"],
      {
        isTTY: true,
        env: {},
        stdout: io3.stdout as unknown as NodeJS.WritableStream,
        stderr: io3.stderr as unknown as NodeJS.WritableStream,
        promptLine: async (_l, def) => ans3.shift() ?? def,
        probeModels: async () => ({ ok: true, status: 200, models: ["m1"], modelContexts: {}, error: null }),
      },
    );
    assert.equal(rc3, 0, io3.stderr.text());
    assert.match(io3.stdout.text(), /Checking https \(remote, port 443\) \/models/);
    assert.equal(io3.stdout.text().includes("opaque-tag"), false);
  }));

test("setup Sol #18: rejects conflicting --non-interactive --prompt-api-key upfront without touching config", () =>
  withTemp(async (dir, setup) => {
    const cfg = join(dir, "sol18", "config");
    let secretPromptCalled = false;

    for (const isTTY of [true, false]) {
      const io = captureStreams();
      const rc = await setup.runSetup(
        ["--non-interactive", "--prompt-api-key", "--preset", "openai", "--no-doctor", "--config", cfg],
        {
          isTTY,
          env: {},
          stdout: io.stdout as unknown as NodeJS.WritableStream,
          stderr: io.stderr as unknown as NodeJS.WritableStream,
          promptSecret: async () => {
            secretPromptCalled = true;
            return "should-never-be-called";
          },
        },
      );
      assert.equal(rc, 2, `expected exit 2 when isTTY=${String(isTTY)}`);
      assert.match(io.stderr.text(), /--non-interactive cannot be combined with --prompt-api-key/);
      assert.equal(secretPromptCalled, false);
      assert.equal(lstatSync(cfg, { throwIfNoEntry: false }), undefined, "config file must not be created");
    }
  }));

test("setup Carbon #2: defaults DS_CONTEXT_WINDOW=131072 in non-interactive Default init and prompts cwKey on non-default roles when unset or autoCtx differs", () =>
  withTemp(async (dir, setup) => {
    // 1. Non-interactive Default init without --preset or --context-window defaults DS_CONTEXT_WINDOW=131072.
    const cfg1 = join(dir, "c2-default", "config");
    const io1 = captureStreams();
    assert.equal(await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg1, "--endpoint", "http://127.0.0.1:8000/v1", "--model", "local-m"],
      { isTTY: false, stdout: io1.stdout as unknown as NodeJS.WritableStream, stderr: io1.stderr as unknown as NodeJS.WritableStream },
    ), 0, io1.stderr.text());
    assert.equal(readConfigSnapshot(cfg1).entries.get("DS_CONTEXT_WINDOW"), "131072");

    // Existing DS_CONTEXT_WINDOW is preserved, and explicit --context-window overrides default.
    const cfg2 = join(dir, "c2-existing", "config");
    mkdirSync(join(dir, "c2-existing"), { mode: 0o700 });
    writeFileSync(cfg2, "DS_CONTEXT_WINDOW=65536\n", { mode: 0o600 });
    const io2 = captureStreams();
    assert.equal(await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg2, "--endpoint", "http://127.0.0.1:8000/v1", "--model", "local-m"],
      { isTTY: false, stdout: io2.stdout as unknown as NodeJS.WritableStream, stderr: io2.stderr as unknown as NodeJS.WritableStream },
    ), 0, io2.stderr.text());
    assert.equal(readConfigSnapshot(cfg2).entries.get("DS_CONTEXT_WINDOW"), "65536");

    // 2. Interactive --role direct when effective context window is unset prompts DS_DIRECT_CONTEXT_WINDOW.
    const cfgDirect = join(dir, "c2-direct", "config");
    const promptsDirect: string[] = [];
    const ansDirect = ["1", "127.0.0.1", "8000", "chat", "direct-m", "high", ""];
    const ioDirect = captureStreams();
    assert.equal(await setup.runSetup(["--no-doctor", "--no-probe", "--config", cfgDirect, "--role", "direct"], {
      isTTY: true,
      env: {},
      stdout: ioDirect.stdout as unknown as NodeJS.WritableStream,
      stderr: ioDirect.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (label, def) => {
        promptsDirect.push(label);
        const next = ansDirect.shift();
        return next === "" || next === undefined ? def : next;
      },
    }), 0, ioDirect.stderr.text());
    assert.ok(promptsDirect.includes("DS_DIRECT_CONTEXT_WINDOW"));
    assert.equal(readConfigSnapshot(cfgDirect).entries.get("DS_DIRECT_CONTEXT_WINDOW"), "131072");

    // 3. Interactive --role worker prompts DS_WORKER_CONTEXT_WINDOW when autoCtx differs from Default DS_CONTEXT_WINDOW.
    const cfgWorker = join(dir, "c2-worker", "config");
    mkdirSync(join(dir, "c2-worker"), { mode: 0o700 });
    writeFileSync(cfgWorker, "DS_ENDPOINT=http://127.0.0.1:8000/v1\nDS_MODEL=base-m\nDS_CONTEXT_WINDOW=131072\n", { mode: 0o600 });
    const promptsWorker: string[] = [];
    const ansWorker = ["1", "127.0.0.1", "8000", "big-ctx-m", "max", ""];
    const ioWorker = captureStreams();
    assert.equal(await setup.runSetup(["--no-doctor", "--config", cfgWorker, "--role", "worker"], {
      isTTY: true,
      env: {},
      stdout: ioWorker.stdout as unknown as NodeJS.WritableStream,
      stderr: ioWorker.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (label, def) => {
        promptsWorker.push(label);
        const next = ansWorker.shift();
        return next === "" || next === undefined ? def : next;
      },
      probeModels: async () => ({ ok: true, status: 200, models: ["big-ctx-m"], modelContexts: { "big-ctx-m": 262144 }, error: null }),
    }), 0, ioWorker.stderr.text());
    assert.ok(promptsWorker.includes("DS_WORKER_CONTEXT_WINDOW"));
    assert.equal(readConfigSnapshot(cfgWorker).entries.get("DS_WORKER_CONTEXT_WINDOW"), "262144");
  }));

test("setup Carbon #3: --non-interactive --preset local defaults endpoint to http://127.0.0.1:8000/v1 (clearing stale auth) and --preset custom requires --endpoint", () =>
  withTemp(async (dir, setup) => {
    // 1. Default --preset local without --endpoint sets http://127.0.0.1:8000/v1 and clears stale hosted auth.
    const cfgLocal = join(dir, "c3-local", "config");
    mkdirSync(join(dir, "c3-local"), { mode: 0o700 });
    writeFileSync(cfgLocal, "DS_ENDPOINT=https://api.fireworks.ai/inference/v1\nDS_API_KEY_ENV=FIREWORKS_API_KEY\n", { mode: 0o600 });
    const io1 = captureStreams();
    assert.equal(await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfgLocal, "--preset", "local", "--model", "local-qwen"],
      { isTTY: false, stdout: io1.stdout as unknown as NodeJS.WritableStream, stderr: io1.stderr as unknown as NodeJS.WritableStream },
    ), 0, io1.stderr.text());
    const snap1 = readConfigSnapshot(cfgLocal);
    assert.equal(snap1.entries.get("DS_ENDPOINT"), "http://127.0.0.1:8000/v1");
    assert.equal(snap1.entries.get("DS_MODEL"), "local-qwen");
    assert.equal(snap1.entries.has("DS_API_KEY_ENV"), false);
    assert.match(io1.stderr.text(), /cleared DS_API_KEY_ENV/);

    // 2. Role override --role worker --preset local without --endpoint gets http://127.0.0.1:8000/v1 and clears base auth inheritance.
    const cfgRole = join(dir, "c3-role", "config");
    mkdirSync(join(dir, "c3-role"), { mode: 0o700 });
    writeFileSync(cfgRole, "DS_ENDPOINT=https://api.fireworks.ai/inference/v1\nDS_API_KEY_ENV=FIREWORKS_API_KEY\n", { mode: 0o600 });
    const io2 = captureStreams();
    assert.equal(await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfgRole, "--role", "worker", "--preset", "local", "--model", "local-coder"],
      { isTTY: false, stdout: io2.stdout as unknown as NodeJS.WritableStream, stderr: io2.stderr as unknown as NodeJS.WritableStream },
    ), 0, io2.stderr.text());
    const snap2 = readConfigSnapshot(cfgRole);
    assert.equal(snap2.entries.get("DS_WORKER_ENDPOINT"), "http://127.0.0.1:8000/v1");
    assert.equal(snap2.entries.get("DS_WORKER_API_KEY_ENV"), "");

    // 3. --non-interactive --preset custom without --endpoint is refused with exit 2.
    const cfgCustom = join(dir, "c3-custom", "config");
    const io3 = captureStreams();
    assert.equal(await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfgCustom, "--preset", "custom", "--model", "m1"],
      { isTTY: false, stdout: io3.stdout as unknown as NodeJS.WritableStream, stderr: io3.stderr as unknown as NodeJS.WritableStream },
    ), 2);
    assert.match(io3.stderr.text(), /--preset custom requires --endpoint/);
    assert.equal(lstatSync(cfgCustom, { throwIfNoEntry: false }), undefined);

    // With --endpoint it succeeds cleanly.
    const io4 = captureStreams();
    assert.equal(await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfgCustom, "--preset", "custom", "--endpoint", "https://gw.example/v1", "--model", "m1"],
      { isTTY: false, stdout: io4.stdout as unknown as NodeJS.WritableStream, stderr: io4.stderr as unknown as NodeJS.WritableStream },
    ), 0, io4.stderr.text());
    assert.equal(readConfigSnapshot(cfgCustom).entries.get("DS_ENDPOINT"), "https://gw.example/v1");
  }));

test("setup Carbon #4: interactive setup defaults to 'Keep existing saved API key' on same-origin endpoint and preserves DS_API_KEY on Enter", () =>
  withTemp(async (dir, setup) => {
    const cfgDir = join(dir, "c4-keep");
    mkdirSync(cfgDir, { mode: 0o700 });
    const cfg = join(cfgDir, "config");
    writeFileSync(cfg, [
      "DS_ENDPOINT=https://api.fireworks.ai/inference/v1",
      "DS_API_KEY=saved-direct-secret-42",
      "DS_MODEL=old-model",
      "DS_CONTEXT_WINDOW=131072",
      "",
    ].join("\n"), { mode: 0o600 });

    let probedKey = "";
    const answers = ["1", "fireworks", "", "new-model", "high", ""];
    const io = captureStreams();
    const rc = await setup.runSetup(["--no-doctor", "--config", cfg], {
      isTTY: true,
      // Even when FIREWORKS_API_KEY is also in env, pressing Enter preserves the saved direct key.
      env: { FIREWORKS_API_KEY: "env-should-not-overwrite-on-enter" },
      stdout: io.stdout as unknown as NodeJS.WritableStream,
      stderr: io.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_label, def) => {
        const next = answers.shift();
        return next === "" || next === undefined ? def : next;
      },
      probeModels: async (o) => {
        probedKey = o.apiKey ?? "";
        return { ok: true, status: 200, models: ["new-model"], modelContexts: {}, error: null };
      },
    });
    assert.equal(rc, 0, io.stderr.text());
    assert.match(io.stdout.text(), /Keep existing saved API key/);
    assert.equal(probedKey, "saved-direct-secret-42");
    const snap = readConfigSnapshot(cfg);
    assert.equal(snap.entries.get("DS_API_KEY"), "saved-direct-secret-42");
    assert.equal(snap.entries.get("DS_MODEL"), "new-model");
    assert.equal(snap.entries.has("DS_API_KEY_ENV"), false);
  }));

test("setup Neon #5: parseLocalEndpointDefaults ignores non-local/public custom endpoints and preserves RFC1918/loopback/*.local defaults", () =>
  withTemp(async (dir, setup) => {
    // 1. Custom remote endpoint -> choosing Local server defaults to 127.0.0.1:8000 (not remote host:443).
    const cfgRemote = join(dir, "n5-remote", "config");
    mkdirSync(join(dir, "n5-remote"), { mode: 0o700 });
    writeFileSync(cfgRemote, "DS_ENDPOINT=https://my-gateway.example.com/v1\n", { mode: 0o600 });
    const seenDefaults: Array<[string, string]> = [];
    const ansRemote = ["1", "1", "", "", "m1", "max", ""];
    const ioRemote = captureStreams();
    assert.equal(await setup.runSetup(["--no-doctor", "--no-probe", "--config", cfgRemote], {
      isTTY: true,
      env: {},
      stdout: ioRemote.stdout as unknown as NodeJS.WritableStream,
      stderr: ioRemote.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (label, def) => {
        seenDefaults.push([label, def]);
        const next = ansRemote.shift();
        return next === "" || next === undefined ? def : next;
      },
    }), 0, ioRemote.stderr.text());
    assert.equal(readConfigSnapshot(cfgRemote).entries.get("DS_ENDPOINT"), "http://127.0.0.1:8000/v1");
    assert.ok(seenDefaults.some(([l, d]) => l.includes("Host or IP") && d === "127.0.0.1"));
    assert.ok(seenDefaults.some(([l, d]) => l === "Port" && d === "8000"));

    // 2. Non-RFC1918 172.32.x.x is NOT treated as local.
    const cfgPub172 = join(dir, "n5-172pub", "config");
    mkdirSync(join(dir, "n5-172pub"), { mode: 0o700 });
    writeFileSync(cfgPub172, "DS_ENDPOINT=http://172.32.0.1:9999/v1\n", { mode: 0o600 });
    const ans172 = ["1", "1", "", "", "m1", "max", ""];
    const io172 = captureStreams();
    assert.equal(await setup.runSetup(["--no-doctor", "--no-probe", "--config", cfgPub172], {
      isTTY: true,
      env: {},
      stdout: io172.stdout as unknown as NodeJS.WritableStream,
      stderr: io172.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_l, def) => {
        const next = ans172.shift();
        return next === "" || next === undefined ? def : next;
      },
    }), 0, io172.stderr.text());
    assert.equal(readConfigSnapshot(cfgPub172).entries.get("DS_ENDPOINT"), "http://127.0.0.1:8000/v1");

    // 3. RFC1918 172.20.1.5 and *.local ARE preserved as local defaults.
    for (const ep of ["http://172.20.1.5:9000/v1", "http://mybox.local:8080/v1"]) {
      const cfgPriv = join(dir, `n5-${ep.replace(/[^a-z0-9]/gi, "_")}`, "config");
      mkdirSync(join(dir, `n5-${ep.replace(/[^a-z0-9]/gi, "_")}`), { mode: 0o700 });
      writeFileSync(cfgPriv, `DS_ENDPOINT=${ep}\n`, { mode: 0o600 });
      const ans = ["1", "1", "", "", "m1", "max", ""];
      const io = captureStreams();
      assert.equal(await setup.runSetup(["--no-doctor", "--no-probe", "--config", cfgPriv], {
        isTTY: true,
        env: {},
        stdout: io.stdout as unknown as NodeJS.WritableStream,
        stderr: io.stderr as unknown as NodeJS.WritableStream,
        promptLine: async (_l, def) => {
          const next = ans.shift();
          return next === "" || next === undefined ? def : next;
        },
      }), 0, io.stderr.text());
      assert.equal(readConfigSnapshot(cfgPriv).entries.get("DS_ENDPOINT"), ep);
    }
  }));

test("setup Helium #6/#7/#11 & Sol #13: redacts all stored/env secrets on probe, checks env.HOME for ~/.pi, rejects incompatible --gui/--port/--no-open flags, and rejects quoted spaced wire values", () =>
  withTemp(async (dir, setup) => {
    // 1. Helium #6: interactive /models probe redacts other stored config/env secrets (not only probeKey).
    const cfgH6 = join(dir, "h6", "config");
    mkdirSync(join(dir, "h6"), { mode: 0o700 });
    writeFileSync(cfgH6, "DS_CRITIC_API_KEY=other-stored-critic-secret-999\n", { mode: 0o600 });
    const ansH6 = ["1", "1", "127.0.0.1", "8000", "1", "max", ""];
    const ioH6 = captureStreams();
    assert.equal(await setup.runSetup(["--no-doctor", "--config", cfgH6], {
      isTTY: true,
      env: { DS_WORKER_API_KEY: "env-worker-secret-888" },
      stdout: ioH6.stdout as unknown as NodeJS.WritableStream,
      stderr: ioH6.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_l, def) => {
        const next = ansH6.shift();
        return next === "" || next === undefined ? def : next;
      },
      probeModels: async () => ({
        ok: true,
        status: 200,
        models: ["m1-other-stored-critic-secret-999", "m2-env-worker-secret-888"],
        modelContexts: {},
        warning: "echo other-stored-critic-secret-999 and env-worker-secret-888",
        error: null,
      }),
    }), 0, ioH6.stderr.text());
    assert.equal(ioH6.stdout.text().includes("other-stored-critic-secret-999"), false);
    assert.equal(ioH6.stdout.text().includes("env-worker-secret-888"), false);
    assert.equal(ioH6.stderr.text().includes("other-stored-critic-secret-999"), false);
    assert.equal(ioH6.stderr.text().includes("env-worker-secret-888"), false);
    assert.match(ioH6.stdout.text(), /m1-\[REDACTED\]/);
    assert.match(ioH6.stdout.text(), /m2-\[REDACTED\]/);

    // 2. Helium #7: validateSetupEntry uses env.HOME for DS_STATE_DIR ~ expansion and overlapsPi.
    const customHome = join(dir, "custom-home");
    mkdirSync(customHome, { mode: 0o700 });
    assert.throws(
      () => setup.validateSetupEntry("DS_STATE_DIR", "~/.pi/state", join(dir, "h7", "config"), { HOME: customHome }),
      /overlaps ~\/\.pi|must not overlap ~\/\.pi/i,
    );
    assert.throws(
      () => setup.validateSetupEntry("DS_STATE_DIR", join(customHome, ".pi", "state"), join(dir, "h7", "config"), { HOME: customHome }),
      /overlaps ~\/\.pi|must not overlap ~\/\.pi/i,
    );

    // 3. Helium #11: reject incompatible --gui + non-GUI flags and non-GUI + --port/--no-open with exit 2.
    const cfgH11 = join(dir, "h11", "config");
    for (const argv of [
      ["--gui", "--non-interactive", "--config", cfgH11],
      ["--gui", "--preset", "fireworks", "--config", cfgH11],
      ["--gui", "--model", "m1", "--config", cfgH11],
      ["--gui", "--role", "worker", "--config", cfgH11],
      ["--gui", "--no-doctor", "--config", cfgH11],
      ["--gui", "--no-probe", "--config", cfgH11],
      ["--gui", "--prompt-api-key", "--config", cfgH11],
      ["--gui", "--set", "DS_MODEL=m1", "--config", cfgH11],
    ]) {
      const io = captureStreams();
      assert.equal(await setup.runSetup(argv, {
        isTTY: true,
        stdout: io.stdout as unknown as NodeJS.WritableStream,
        stderr: io.stderr as unknown as NodeJS.WritableStream,
      }), 2, `should reject ${argv.join(" ")}`);
      assert.match(io.stderr.text(), /--gui cannot be combined/);
    }
    for (const argv of [
      ["--non-interactive", "--port", "8080", "--model", "m1", "--config", cfgH11],
      ["--non-interactive", "--port", "0", "--model", "m1", "--config", cfgH11],
      ["--non-interactive", "--no-open", "--model", "m1", "--config", cfgH11],
    ]) {
      const io = captureStreams();
      assert.equal(await setup.runSetup(argv, {
        isTTY: false,
        stdout: io.stdout as unknown as NodeJS.WritableStream,
        stderr: io.stderr as unknown as NodeJS.WritableStream,
      }), 2, `should reject ${argv.join(" ")}`);
      assert.match(io.stderr.text(), /require.*--gui/);
    }

    // 4. Sol #13: validateMergedWireConfig rejects quoted spaced wire values (" chat ") consistently with config.mts.
    assert.throws(
      () => setup.validateMergedWireConfig(new Map([["DS_WIRE", " chat "]])),
      /DS_WIRE must be 'chat', 'responses', or 'anthropic'/,
    );
    assert.throws(
      () => setup.validateMergedWireConfig(new Map([["DS_WIRE", "   "]])),
      /DS_WIRE must be 'chat', 'responses', or 'anthropic'/,
    );
    assert.throws(
      () => setup.validateMergedWireConfig(new Map([["DS_CRITIC_WIRE", " chat "]])),
      /DS_CRITIC_WIRE must be 'chat', 'responses', or 'anthropic'/,
    );
    const cfgSol13 = join(dir, "sol13-spaced", "config");
    mkdirSync(join(dir, "sol13-spaced"), { mode: 0o700 });
    writeFileSync(cfgSol13, 'DS_WIRE=" chat "\n', { mode: 0o600 });
    assert.throws(
      () => setup.updateConfigFileAtomic(cfgSol13, new Map([["DS_MODEL", "m1"]])),
      /DS_WIRE must be 'chat', 'responses', or 'anthropic'/,
    );
  }));

test("setup P5.8: H1 explicitDeletes clearStaleAuth, M18 atomic merged auth/transport validation, M19 local same-origin auth preservation, M20 local endpoint preservation, M21 non-interactive role context default, L4 ANSI-split probe redaction, L5 opts.env + defaultRunDoctor env, and M12 install pre-validation", { skip: process.platform === "win32" }, () =>
  withTemp(async (dir, setup) => {
    // 1. H1: clearStaleAuth accounts for explicitDeletes on DS_<ROLE>_ENDPOINT and DS_ENDPOINT.
    const existingH1 = new Map([
      ["DS_ENDPOINT", "https://default.example/v1"],
      ["DS_API_KEY_ENV", "DEFAULT_KEY"],
      ["DS_WORKER_ENDPOINT", "https://worker.example/v1"],
      ["DS_WORKER_API_KEY", "worker-secret"],
    ]);
    const resDelRoleEp = setup.clearStaleAuth(existingH1, new Map(), new Set(["DS_WORKER_ENDPOINT"]));
    assert.equal(resDelRoleEp.deletes.has("DS_WORKER_API_KEY"), true);
    assert.equal(resDelRoleEp.deletes.has("DS_API_KEY_ENV"), false);

    const resDelBaseEp = setup.clearStaleAuth(existingH1, new Map(), new Set(["DS_ENDPOINT"]));
    assert.equal(resDelBaseEp.deletes.has("DS_API_KEY_ENV"), true);
    assert.equal(resDelBaseEp.deletes.has("DS_WORKER_API_KEY"), false);

    const cfgH1 = join(dir, "h1", "config");
    mkdirSync(join(dir, "h1"), { mode: 0o700 });
    writeFileSync(cfgH1, [
      "DS_ENDPOINT=https://default.example/v1",
      "DS_API_KEY_ENV=DEFAULT_KEY",
      "DS_WORKER_ENDPOINT=https://worker.example/v1",
      "DS_WORKER_API_KEY=worker-secret",
      "",
    ].join("\n"), { mode: 0o600 });
    const clearedNotes: string[] = [];
    setup.updateConfigFileAtomic(cfgH1, new Map(), {
      deletes: new Set(["DS_WORKER_ENDPOINT"]),
      onClear: (n) => clearedNotes.push(n),
    });
    assert.ok(clearedNotes.some((n) => n.includes("DS_WORKER_API_KEY")));
    const snapH1 = readConfigSnapshot(cfgH1);
    assert.equal(snapH1.entries.has("DS_WORKER_ENDPOINT"), false);
    assert.equal(snapH1.entries.has("DS_WORKER_API_KEY"), false);
    assert.equal(snapH1.entries.get("DS_API_KEY_ENV"), "DEFAULT_KEY");

    // 2. M18: updateConfigFileAtomic rejects merged paired API_KEY+API_KEY_ENV and non-loopback HTTP+cred without creating dirs.
    const cfgM18Paired = join(dir, "m18-paired", "config");
    mkdirSync(join(dir, "m18-paired"), { mode: 0o700 });
    writeFileSync(cfgM18Paired, 'DS_MODEL="unclosed\nDS_API_KEY=direct-a\n', { mode: 0o600 });
    assert.throws(
      () => setup.updateConfigFileAtomic(cfgM18Paired, new Map([["DS_MODEL", "ok"], ["DS_API_KEY_ENV", "ENV_B"]])),
      /DS_API_KEY and DS_API_KEY_ENV cannot both be set/,
    );
    const cfgM18Http = join(dir, "m18-http-newdir", "config");
    assert.throws(
      () => setup.updateConfigFileAtomic(cfgM18Http, new Map([["DS_ENDPOINT", "http://10.0.0.5:8000/v1"], ["DS_API_KEY", "bad"]])),
      /non-loopback http/,
    );
    assert.equal(lstatSync(join(dir, "m18-http-newdir"), { throwIfNoEntry: false }), undefined);

    // 3. M19: Interactive local preset preserves same-origin local credentials & probes /models with auth.
    const cfgM19Direct = join(dir, "m19-direct", "config");
    mkdirSync(join(dir, "m19-direct"), { mode: 0o700 });
    writeFileSync(cfgM19Direct, [
      "DS_ENDPOINT=http://127.0.0.1:8000/v1",
      "DS_API_KEY=local-direct-tok-42",
      "DS_MODEL=old-m",
      "DS_CONTEXT_WINDOW=131072",
      "",
    ].join("\n"), { mode: 0o600 });
    let probeKeyM19a = "";
    const ansM19a = ["1", "1", "", "", "new-m", "max", ""];
    const ioM19a = captureStreams();
    assert.equal(await setup.runSetup(["--no-doctor", "--config", cfgM19Direct], {
      isTTY: true,
      env: {},
      stdout: ioM19a.stdout as unknown as NodeJS.WritableStream,
      stderr: ioM19a.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_l, def) => {
        const next = ansM19a.shift();
        return next === "" || next === undefined ? def : next;
      },
      probeModels: async (o) => {
        probeKeyM19a = o.apiKey ?? "";
        return { ok: true, status: 200, models: ["new-m"], modelContexts: {}, error: null };
      },
    }), 0, ioM19a.stderr.text());
    assert.equal(probeKeyM19a, "local-direct-tok-42");
    assert.equal(readConfigSnapshot(cfgM19Direct).entries.get("DS_API_KEY"), "local-direct-tok-42");
    assert.equal(readConfigSnapshot(cfgM19Direct).entries.get("DS_MODEL"), "new-m");

    // Also works for same-origin local API_KEY_ENV, while changing to a different port still clears auth!
    const cfgM19Env = join(dir, "m19-env", "config");
    mkdirSync(join(dir, "m19-env"), { mode: 0o700 });
    writeFileSync(cfgM19Env, [
      "DS_ENDPOINT=http://127.0.0.1:8000/v1",
      "DS_API_KEY_ENV=LOCAL_API_TOKEN",
      "DS_CONTEXT_WINDOW=131072",
      "",
    ].join("\n"), { mode: 0o600 });
    let probeKeyM19b = "";
    const ansM19b = ["1", "1", "", "", "env-m", "max", ""];
    const ioM19b = captureStreams();
    assert.equal(await setup.runSetup(["--no-doctor", "--config", cfgM19Env], {
      isTTY: true,
      env: { LOCAL_API_TOKEN: "local-env-tok-99" },
      stdout: ioM19b.stdout as unknown as NodeJS.WritableStream,
      stderr: ioM19b.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_l, def) => {
        const next = ansM19b.shift();
        return next === "" || next === undefined ? def : next;
      },
      probeModels: async (o) => {
        probeKeyM19b = o.apiKey ?? "";
        return { ok: true, status: 200, models: ["env-m"], modelContexts: {}, error: null };
      },
    }), 0, ioM19b.stderr.text());
    assert.equal(probeKeyM19b, "local-env-tok-99");
    assert.equal(readConfigSnapshot(cfgM19Env).entries.get("DS_API_KEY_ENV"), "LOCAL_API_TOKEN");

    // Switching port clears old local auth and probes unauthenticated.
    let probeKeyM19Diff = "UNSET";
    const ansM19Diff = ["1", "1", "127.0.0.1", "9001", "diff-m", "max", ""];
    const ioM19Diff = captureStreams();
    assert.equal(await setup.runSetup(["--no-doctor", "--config", cfgM19Env], {
      isTTY: true,
      env: { LOCAL_API_TOKEN: "local-env-tok-99" },
      stdout: ioM19Diff.stdout as unknown as NodeJS.WritableStream,
      stderr: ioM19Diff.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_l, def) => {
        const next = ansM19Diff.shift();
        return next === "" || next === undefined ? def : next;
      },
      probeModels: async (o) => {
        probeKeyM19Diff = o.apiKey ?? "";
        return { ok: true, status: 200, models: ["diff-m"], modelContexts: {}, error: null };
      },
    }), 0, ioM19Diff.stderr.text());
    assert.equal(probeKeyM19Diff, "");
    assert.equal(readConfigSnapshot(cfgM19Env).entries.get("DS_API_KEY_ENV"), "");

    // 4. M20: Non-interactive --preset local preserves existing valid local endpoint & auth when --endpoint is omitted.
    const cfgM20 = join(dir, "m20", "config");
    mkdirSync(join(dir, "m20"), { mode: 0o700 });
    writeFileSync(cfgM20, [
      "DS_ENDPOINT=http://127.0.0.1:1234/custom/v1",
      "DS_API_KEY_ENV=LOCAL_CUSTOM_KEY",
      "DS_MODEL=old",
      "DS_CONTEXT_WINDOW=131072",
      "",
    ].join("\n"), { mode: 0o600 });
    const ioM20 = captureStreams();
    assert.equal(await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfgM20, "--preset", "local", "--model", "new"],
      { isTTY: false, stdout: ioM20.stdout as unknown as NodeJS.WritableStream, stderr: ioM20.stderr as unknown as NodeJS.WritableStream },
    ), 0, ioM20.stderr.text());
    const snapM20 = readConfigSnapshot(cfgM20);
    assert.equal(snapM20.entries.get("DS_ENDPOINT"), "http://127.0.0.1:1234/custom/v1");
    assert.equal(snapM20.entries.get("DS_API_KEY_ENV"), "LOCAL_CUSTOM_KEY");
    assert.equal(snapM20.entries.get("DS_MODEL"), "new");

    // Role override with its own local endpoint + auth preserves both even when Default has hosted auth.
    const cfgM20Role = join(dir, "m20-role", "config");
    mkdirSync(join(dir, "m20-role"), { mode: 0o700 });
    writeFileSync(cfgM20Role, [
      "DS_ENDPOINT=https://api.fireworks.ai/inference/v1",
      "DS_API_KEY_ENV=FIREWORKS_API_KEY",
      "DS_CONTEXT_WINDOW=131072",
      "DS_WORKER_ENDPOINT=http://127.0.0.1:1234/custom/v1",
      "DS_WORKER_API_KEY_ENV=WORKER_LOCAL_KEY",
      "",
    ].join("\n"), { mode: 0o600 });
    const ioM20Role = captureStreams();
    assert.equal(await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfgM20Role, "--role", "worker", "--preset", "local", "--model", "new-w"],
      { isTTY: false, stdout: ioM20Role.stdout as unknown as NodeJS.WritableStream, stderr: ioM20Role.stderr as unknown as NodeJS.WritableStream },
    ), 0, ioM20Role.stderr.text());
    const snapM20Role = readConfigSnapshot(cfgM20Role);
    assert.equal(snapM20Role.entries.get("DS_WORKER_ENDPOINT"), "http://127.0.0.1:1234/custom/v1");
    assert.equal(snapM20Role.entries.get("DS_WORKER_API_KEY_ENV"), "WORKER_LOCAL_KEY");
    assert.equal(snapM20Role.entries.get("DS_WORKER_MODEL"), "new-w");

    // 5. M21: Non-interactive --role direct|critic writes default CONTEXT_WINDOW (131072) when effective context window would be unset.
    for (const r of ["direct", "critic"] as const) {
      const cfgM21 = join(dir, `m21-${r}`, "config");
      const ioM21 = captureStreams();
      assert.equal(await setup.runSetup(
        ["--non-interactive", "--no-doctor", "--config", cfgM21, "--role", r, "--preset", "local", "--model", "demo"],
        { isTTY: false, stdout: ioM21.stdout as unknown as NodeJS.WritableStream, stderr: ioM21.stderr as unknown as NodeJS.WritableStream },
      ), 0, ioM21.stderr.text());
      const snapM21 = readConfigSnapshot(cfgM21);
      assert.equal(snapM21.entries.get(`DS_${r.toUpperCase()}_CONTEXT_WINDOW`), "131072");
      const resolved = resolveRoleConfig(r, snapM21, {}, {});
      assert.equal(resolved.contextWindow, 131072);
      assert.equal(resolved.contextWindowExplicit, true);
    }
    // Also works without --preset when --endpoint/--model are passed directly for --role direct.
    const cfgM21NoPreset = join(dir, "m21-nopreset", "config");
    const ioM21np = captureStreams();
    assert.equal(await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfgM21NoPreset, "--role", "direct", "--endpoint", "http://127.0.0.1:8000/v1", "--model", "demo"],
      { isTTY: false, stdout: ioM21np.stdout as unknown as NodeJS.WritableStream, stderr: ioM21np.stderr as unknown as NodeJS.WritableStream },
    ), 0, ioM21np.stderr.text());
    assert.equal(resolveRoleConfig("direct", readConfigSnapshot(cfgM21NoPreset), {}, {}).contextWindow, 131072);

    // When base DS_CONTEXT_WINDOW is already configured, role setup does not needlessly duplicate it.
    const cfgM21Base = join(dir, "m21-base", "config");
    mkdirSync(join(dir, "m21-base"), { mode: 0o700 });
    writeFileSync(cfgM21Base, "DS_CONTEXT_WINDOW=65536\n", { mode: 0o600 });
    const ioM21Base = captureStreams();
    assert.equal(await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfgM21Base, "--role", "direct", "--preset", "local", "--model", "demo"],
      { isTTY: false, stdout: ioM21Base.stdout as unknown as NodeJS.WritableStream, stderr: ioM21Base.stderr as unknown as NodeJS.WritableStream },
    ), 0, ioM21Base.stderr.text());
    assert.equal(readConfigSnapshot(cfgM21Base).entries.has("DS_DIRECT_CONTEXT_WINDOW"), false);
    assert.equal(resolveRoleConfig("direct", readConfigSnapshot(cfgM21Base), {}, {}).contextWindow, 65536);

    // 6. L4: ANSI-split secrets in /models probe errors/warnings/models are redacted (redact(sanitizeForTty(redact(s)))).
    const cfgL4 = join(dir, "l4", "config");
    mkdirSync(join(dir, "l4"), { mode: 0o700 });
    writeFileSync(cfgL4, "DS_ENDPOINT=http://127.0.0.1:8000/v1\nDS_API_KEY=ansi-split-secret-777\n", { mode: 0o600 });
    const ansL4 = ["1", "1", "", "", "manual-m", "max", ""];
    const ioL4 = captureStreams();
    assert.equal(await setup.runSetup(["--no-doctor", "--config", cfgL4], {
      isTTY: true,
      env: {},
      stdout: ioL4.stdout as unknown as NodeJS.WritableStream,
      stderr: ioL4.stderr as unknown as NodeJS.WritableStream,
      promptLine: async (_l, def) => {
        const next = ansL4.shift();
        return next === "" || next === undefined ? def : next;
      },
      probeModels: async () => ({
        ok: false,
        status: 401,
        models: [],
        modelContexts: {},
        error: "invalid bearer ansi-\x1b[31msplit-secret-\x1b[0m777 rejected",
      }),
    }), 0, ioL4.stderr.text());
    assert.equal(ioL4.stderr.text().includes("ansi-split-secret-777"), false);
    assert.equal(ioL4.stdout.text().includes("ansi-split-secret-777"), false);
    assert.match(ioL4.stderr.text(), /\[REDACTED\]/);

    // 7. L5: runSetup resolves DS_CONFIG / XDG_CONFIG_HOME / HOME from opts.env and passes opts.env to defaultRunDoctor.
    const l5Home = join(dir, "l5-home");
    const l5Xdg = join(dir, "l5-xdg");
    mkdirSync(l5Home, { recursive: true, mode: 0o700 });
    mkdirSync(l5Xdg, { recursive: true, mode: 0o700 });
    const ioL5Xdg = captureStreams();
    assert.equal(await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--preset", "local", "--model", "l5-m"],
      {
        isTTY: false,
        env: { HOME: l5Home, XDG_CONFIG_HOME: l5Xdg },
        stdout: ioL5Xdg.stdout as unknown as NodeJS.WritableStream,
        stderr: ioL5Xdg.stderr as unknown as NodeJS.WritableStream,
      },
    ), 0, ioL5Xdg.stderr.text());
    assert.equal(readConfigSnapshot(join(l5Xdg, "ds-worker", "config")).entries.get("DS_MODEL"), "l5-m");

    const l5DsCfg = join(dir, "l5-ds-config");
    const ioL5Ds = captureStreams();
    assert.equal(await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--preset", "local", "--model", "l5-ds-m"],
      {
        isTTY: false,
        env: { HOME: l5Home, DS_CONFIG: l5DsCfg },
        stdout: ioL5Ds.stdout as unknown as NodeJS.WritableStream,
        stderr: ioL5Ds.stderr as unknown as NodeJS.WritableStream,
      },
    ), 0, ioL5Ds.stderr.text());
    assert.equal(readConfigSnapshot(l5DsCfg).entries.get("DS_MODEL"), "l5-ds-m");

    // defaultRunDoctor receives opts.env (and NOT process.env) for the ds-doctor --offline subprocess.
    const l5DocCfg = join(dir, "l5-doc", "config");
    const ioL5Doc = captureStreams();
    const { createRequire, syncBuiltinESMExports } = await import("node:module");
    const reqMod = createRequire(import.meta.url);
    const cpCjs = reqMod("node:child_process") as typeof import("node:child_process");
    const origSpawnSync = cpCjs.spawnSync;
    let seenDoctorEnv: NodeJS.ProcessEnv | undefined;
    let seenDoctorArgs: readonly string[] | undefined;
    const prevSentinel = process.env.DS_L5_PROCESS_ONLY_SENTINEL;
    process.env.DS_L5_PROCESS_ONLY_SENTINEL = "must-not-leak-from-process-env";
    cpCjs.spawnSync = ((cmd: string, args?: readonly string[], options?: { env?: NodeJS.ProcessEnv }) => {
      if (cmd === process.execPath && Array.isArray(args) && args[0]?.endsWith("ds-doctor.mjs")) {
        seenDoctorArgs = args;
        seenDoctorEnv = options?.env;
        return { status: 0, stdout: "", stderr: "", pid: 0, output: [], signal: null };
      }
      return origSpawnSync(cmd, args as string[], options as never);
    }) as typeof origSpawnSync;
    syncBuiltinESMExports();
    try {
      const rcL5Doc = await setup.runSetup(
        ["--non-interactive", "--config", l5DocCfg, "--endpoint", "https://api.example.com/v1", "--model", "m1", "--api-key-env", "L5_ONLY_ENV_KEY"],
        {
          isTTY: false,
          env: {
            HOME: l5Home,
            XDG_CONFIG_HOME: l5Xdg,
            L5_ONLY_ENV_KEY: "l5-doctor-secret",
          },
          stdout: ioL5Doc.stdout as unknown as NodeJS.WritableStream,
          stderr: ioL5Doc.stderr as unknown as NodeJS.WritableStream,
        },
      );
      assert.equal(rcL5Doc, 0, ioL5Doc.stderr.text());
      assert.ok(seenDoctorArgs?.includes("--offline"));
      assert.equal(seenDoctorEnv?.DS_CONFIG, l5DocCfg);
      assert.equal(seenDoctorEnv?.HOME, l5Home);
      assert.equal(seenDoctorEnv?.XDG_CONFIG_HOME, l5Xdg);
      assert.equal(seenDoctorEnv?.L5_ONLY_ENV_KEY, "l5-doctor-secret");
      assert.equal(seenDoctorEnv?.DS_L5_PROCESS_ONLY_SENTINEL, undefined);
    } finally {
      cpCjs.spawnSync = origSpawnSync;
      syncBuiltinESMExports();
      if (prevSentinel === undefined) delete process.env.DS_L5_PROCESS_ONLY_SENTINEL;
      else process.env.DS_L5_PROCESS_ONLY_SENTINEL = prevSentinel;
    }

    // 8. M12: install.mjs validates CLI flags and target config path BEFORE creating any symlinks or config templates.
    const installScript = fileURLToPath(new URL("../../src/install.mjs", import.meta.url));
    const fakeRoot = join(dir, "fake-root");
    const fakeSkillBin = join(fakeRoot, "skills", "worker", "bin");
    mkdirSync(fakeSkillBin, { recursive: true, mode: 0o700 });
    writeFileSync(join(fakeSkillBin, "ds-worker"), "#!/usr/bin/env bash\n", { mode: 0o755 });
    writeFileSync(join(fakeSkillBin, "ds-doctor"), "#!/usr/bin/env bash\n", { mode: 0o755 });
    writeFileSync(join(fakeRoot, "skills", "worker", "SKILL.md"), "# skill\n", { mode: 0o644 });
    writeFileSync(join(fakeRoot, "skills", "worker", "config.example"), "DS_CONTEXT_WINDOW=131072\n", { mode: 0o600 });

    const emptyHome = join(dir, "m12-empty-home");
    mkdirSync(emptyHome, { recursive: true, mode: 0o700 });
    for (const badArgs of [
      ["--endpoint", "not-a-url"],
      ["--critic-endpoint", "ftp://bad.example/v1"],
      ["--model", "bad\nline"],
      ["--effort", "bad\rval"],
    ]) {
      const resBad = spawnSync(process.execPath, [installScript, ...badArgs], {
        env: {
          PATH: process.env.PATH,
          HOME: emptyHome,
          XDG_CONFIG_HOME: join(emptyHome, ".config"),
          DS_INSTALL_ROOT: fakeRoot,
        },
        encoding: "utf8",
      });
      assert.equal(resBad.status, 2, `expected exit 2 for ${badArgs.join(" ")}, got ${resBad.status}: ${resBad.stderr}`);
      assert.deepEqual(
        readdirSync(emptyHome),
        [],
        `invalid install args (${badArgs.join(" ")}) must leave zero partial artifacts`,
      );
    }

    // Dangling symlink at DS_CONFIG must also exit 2 BEFORE creating any symlinks.
    const symHome = join(dir, "m12-sym-home");
    mkdirSync(join(symHome, ".config", "ds-worker"), { recursive: true, mode: 0o700 });
    symlinkSync(join(dir, "nonexistent-cfg-target"), join(symHome, ".config", "ds-worker", "config"));
    const resSym = spawnSync(process.execPath, [installScript], {
      env: {
        PATH: process.env.PATH,
        HOME: symHome,
        XDG_CONFIG_HOME: join(symHome, ".config"),
        DS_INSTALL_ROOT: fakeRoot,
      },
      encoding: "utf8",
    });
    assert.equal(resSym.status, 2);
    assert.equal(lstatSync(join(symHome, ".local"), { throwIfNoEntry: false }), undefined);
    assert.equal(lstatSync(join(symHome, ".claude"), { throwIfNoEntry: false }), undefined);
    assert.equal(lstatSync(join(symHome, ".codex"), { throwIfNoEntry: false }), undefined);
    assert.equal(lstatSync(join(symHome, ".gemini"), { throwIfNoEntry: false }), undefined);

    // Valid flags still install cleanly.
    const okHome = join(dir, "m12-ok-home");
    mkdirSync(okHome, { recursive: true, mode: 0o700 });
    const resOk = spawnSync(process.execPath, [installScript, "--endpoint", "http://127.0.0.1:8000/v1", "--model", "demo"], {
      env: {
        PATH: process.env.PATH,
        HOME: okHome,
        XDG_CONFIG_HOME: join(okHome, ".config"),
        DS_INSTALL_ROOT: fakeRoot,
      },
      encoding: "utf8",
    });
    assert.equal(resOk.status, 0, resOk.stderr);
    assert.equal(readConfigSnapshot(join(okHome, ".config", "ds-worker", "config")).entries.get("DS_MODEL"), "demo");

    // 9. P5.9 M10 + L6 + M13 + L10:
    // M10: Inherited env DS_CONTEXT_WINDOW prevents non-interactive role setup from writing 131072 override
    const cfgM10 = join(dir, "m10.cfg");
    const ioM10 = captureStreams();
    assert.equal(await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfgM10, "--role", "direct", "--model", "demo"],
      { isTTY: false, env: { HOME: dir, DS_CONTEXT_WINDOW: "32768" }, stdout: ioM10.stdout as unknown as NodeJS.WritableStream, stderr: ioM10.stderr as unknown as NodeJS.WritableStream },
    ), 0, ioM10.stderr.text());
    assert.equal(readConfigSnapshot(cfgM10).entries.has("DS_DIRECT_CONTEXT_WINDOW"), false);

    // L6: --set DS_DIRECT_MODEL / DS_DIRECT_ENDPOINT writes default DS_DIRECT_CONTEXT_WINDOW=131072 when unset
    const cfgL6 = join(dir, "l6.cfg");
    const ioL6 = captureStreams();
    assert.equal(await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfgL6, "--set", "DS_DIRECT_MODEL=demo", "--set", "DS_DIRECT_ENDPOINT=http://127.0.0.1:8000/v1"],
      { isTTY: false, env: { HOME: dir }, stdout: ioL6.stdout as unknown as NodeJS.WritableStream, stderr: ioL6.stderr as unknown as NodeJS.WritableStream },
    ), 0, ioL6.stderr.text());
    assert.equal(readConfigSnapshot(cfgL6).entries.get("DS_DIRECT_CONTEXT_WINDOW"), "131072");

    // M13: Unrelated update fails preflight on remaining syntax error, while targeted repair succeeds
    const cfgM13 = join(dir, "m13.cfg");
    writeFileSync(cfgM13, 'DS_MODEL=old\nDS_API_KEY_ENV="unclosed\n', { mode: 0o600 });
    assert.throws(
      () => setup.validateConfigUpdate(cfgM13, new Map([["DS_MODEL", "new"]]), { env: { HOME: dir } }),
      /syntax error at line 2/i,
    );
    const ioM13Bad = captureStreams();
    assert.equal(await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfgM13, "--set", "DS_MODEL=new"],
      { isTTY: false, env: { HOME: dir }, stdout: ioM13Bad.stdout as unknown as NodeJS.WritableStream, stderr: ioM13Bad.stderr as unknown as NodeJS.WritableStream },
    ), 2);
    const ioM13Fix = captureStreams();
    assert.equal(await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfgM13, "--set", "DS_API_KEY_ENV=GOOD_KEY"],
      { isTTY: false, env: { HOME: dir }, stdout: ioM13Fix.stdout as unknown as NodeJS.WritableStream, stderr: ioM13Fix.stderr as unknown as NodeJS.WritableStream },
    ), 0, ioM13Fix.stderr.text());
    assert.equal(readConfigSnapshot(cfgM13).error, null);
    assert.equal(readConfigSnapshot(cfgM13).entries.get("DS_API_KEY_ENV"), "GOOD_KEY");

    // L10: install.mjs rejects option-like token as missing value (--model --endpoint) with exit 2 and 0 mutations
    const l10Home = join(dir, "l10-empty-home");
    mkdirSync(l10Home, { recursive: true, mode: 0o700 });
    const resL10 = spawnSync(process.execPath, [installScript, "--model", "--endpoint"], {
      env: { PATH: process.env.PATH, HOME: l10Home, XDG_CONFIG_HOME: join(l10Home, ".config"), DS_INSTALL_ROOT: fakeRoot },
      encoding: "utf8",
    });
    assert.equal(resL10.status, 2);
    assert.match(resL10.stderr, /--model needs a value/);
    assert.deepEqual(readdirSync(l10Home), []);
  }));

test("FINAL-r14 B7 (Astra L2): setup rejects option-like values for value-taking flags", () =>
  withTemp(async (dir, setup) => {
    const res = await setup.runSetup(["--non-interactive", "--model", "--endpoint", "http://127.0.0.1:8000/v1"], {
      env: { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: join(dir, ".config") },
    });
    assert.equal(res, 2);
  }));

test("setup accepts none..max effort ladder and legacy aliases while rejecting invalid effort", () =>
  withTemp(async (dir, setup) => {
    const cfg = join(dir, "effort.cfg");
    for (const lvl of ["none", "low", "medium", "high", "max", "off", "minimal", "xhigh"]) {
      const io = captureStreams();
      const rc = await setup.runSetup(
        ["--non-interactive", "--no-doctor", "--config", cfg, "--endpoint", "http://127.0.0.1:8000/v1", "--model", "demo", "--effort", lvl],
        { isTTY: false, env: { HOME: dir }, stdout: io.stdout as unknown as NodeJS.WritableStream, stderr: io.stderr as unknown as NodeJS.WritableStream },
      );
      assert.equal(rc, 0, `${lvl}: ${io.stderr.text()}`);
      assert.equal(readConfigSnapshot(cfg).entries.get("DS_EFFORT"), lvl);
    }
    const ioBad = captureStreams();
    const rcBad = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--endpoint", "http://127.0.0.1:8000/v1", "--model", "demo", "--effort", "ultra"],
      { isTTY: false, env: { HOME: dir }, stdout: ioBad.stdout as unknown as NodeJS.WritableStream, stderr: ioBad.stderr as unknown as NodeJS.WritableStream },
    );
    assert.equal(rcBad, 2);
    assert.match(ioBad.stderr.text(), /DS_EFFORT must be one of/);
  }));

test("setup warns on short or dummy API keys without blocking save or echoing key", () =>
  withTemp(async (dir, setup) => {
    const cfg = join(dir, "dummy-key.cfg");
    const ioShort = captureStreams();
    const rcShort = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--endpoint", "http://127.0.0.1:8000/v1", "--model", "demo", "--api-key-env", "MY_SHORT_KEY"],
      {
        isTTY: false,
        env: { HOME: dir, MY_SHORT_KEY: "z9q" },
        stdout: ioShort.stdout as unknown as NodeJS.WritableStream,
        stderr: ioShort.stderr as unknown as NodeJS.WritableStream,
      },
    );
    assert.equal(rcShort, 0, ioShort.stderr.text());
    assert.match(ioShort.stderr.text(), /warning: DS_API_KEY_ENV is shorter than 8 characters.*over-redaction/);
    assert.ok(!ioShort.stderr.text().includes("z9q"));
    assert.ok(!ioShort.stdout.text().includes("z9q"));

    const ioDummy = captureStreams();
    const rcDummy = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--endpoint", "http://127.0.0.1:8000/v1", "--model", "demo", "--api-key-env", "MY_DUMMY_KEY"],
      {
        isTTY: false,
        env: { HOME: dir, MY_DUMMY_KEY: "changeme" },
        stdout: ioDummy.stdout as unknown as NodeJS.WritableStream,
        stderr: ioDummy.stderr as unknown as NodeJS.WritableStream,
      },
    );
    assert.equal(rcDummy, 0, ioDummy.stderr.text());
    assert.match(ioDummy.stderr.text(), /warning: DS_API_KEY_ENV matches a common placeholder value.*over-redaction/);
    assert.ok(!ioDummy.stderr.text().includes("changeme"));

    const ioDirect = captureStreams();
    const rcDirect = await setup.runSetup(
      ["--no-doctor", "--config", cfg, "--endpoint", "http://127.0.0.1:8000/v1", "--model", "demo", "--prompt-api-key"],
      {
        isTTY: true,
        env: { HOME: dir },
        stdout: ioDirect.stdout as unknown as NodeJS.WritableStream,
        stderr: ioDirect.stderr as unknown as NodeJS.WritableStream,
        promptLine: async (_label, def) => def,
        promptSecret: async () => "vllm",
        probeModels: async () => ({ ok: false, status: null, models: [], modelContexts: {}, error: "offline" }),
      },
    );
    assert.equal(rcDirect, 0, ioDirect.stderr.text());
    assert.match(ioDirect.stderr.text(), /warning: DS_API_KEY matches a common placeholder value.*over-redaction/);
    assert.ok(!ioDirect.stderr.text().includes("vllm"));

    const ioGood = captureStreams();
    const rcGood = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--endpoint", "http://127.0.0.1:8000/v1", "--model", "demo", "--api-key-env", "MY_GOOD_KEY"],
      {
        isTTY: false,
        env: { HOME: dir, MY_GOOD_KEY: "sk-real-looking-key-9876543210" },
        stdout: ioGood.stdout as unknown as NodeJS.WritableStream,
        stderr: ioGood.stderr as unknown as NodeJS.WritableStream,
      },
    );
    assert.equal(rcGood, 0, ioGood.stderr.text());
    assert.doesNotMatch(ioGood.stderr.text(), /over-redaction/);
  }));

test("setup supports custom-anthropic preset with required --endpoint and sets DS_WIRE=anthropic", () =>
  withTemp(async (dir, setup) => {
    const cfg = join(dir, "custom-ant", "config");
    const ioMissing = captureStreams();
    const rcMissing = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--preset", "custom-anthropic", "--model", "my-claude"],
      {
        isTTY: false,
        env: { HOME: dir },
        stdout: ioMissing.stdout as unknown as NodeJS.WritableStream,
        stderr: ioMissing.stderr as unknown as NodeJS.WritableStream,
      },
    );
    assert.equal(rcMissing, 2);
    assert.match(ioMissing.stderr.text(), /--preset custom-anthropic requires --endpoint/);

    const ioOk = captureStreams();
    const rcOk = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--preset", "custom-anthropic", "--endpoint", "https://relay.example/v1", "--model", "my-claude", "--api-key-env", "RELAY_KEY"],
      {
        isTTY: false,
        env: { HOME: dir, RELAY_KEY: "sk-ant-relay-123456" },
        stdout: ioOk.stdout as unknown as NodeJS.WritableStream,
        stderr: ioOk.stderr as unknown as NodeJS.WritableStream,
      },
    );
    assert.equal(rcOk, 0, ioOk.stderr.text());
    const snap = readConfigSnapshot(cfg);
    assert.equal(snap.entries.get("DS_ENDPOINT"), "https://relay.example/v1");
    assert.equal(snap.entries.get("DS_WIRE"), "anthropic");
    assert.equal(snap.entries.get("DS_API_KEY_ENV"), "RELAY_KEY");
  }));

test("setup resets stale DS_WIRE=anthropic when switching presets and passes explicit wire to interactive probe", () =>
  withTemp(async (dir, setup) => {
    const cfg = join(dir, "wire-reset", "config");
    mkdirSync(join(dir, "wire-reset"), { recursive: true, mode: 0o700 });
    writeFileSync(cfg, "DS_ENDPOINT=https://api.anthropic.com/v1\nDS_MODEL=claude-opus-5-6\nDS_WIRE=anthropic\nDS_API_KEY_ENV=ANTHROPIC_API_KEY\n", { mode: 0o600 });

    // Switching Default to openai resets DS_WIRE=chat.
    const io1 = captureStreams();
    const rc1 = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--preset", "openai", "--model", "gpt-6.2-sol"],
      { isTTY: false, env: { HOME: dir, OPENAI_API_KEY: "sk-oai" }, stdout: io1.stdout as unknown as NodeJS.WritableStream, stderr: io1.stderr as unknown as NodeJS.WritableStream },
    );
    assert.equal(rc1, 0, io1.stderr.text());
    assert.equal(readConfigSnapshot(cfg).entries.get("DS_WIRE"), "chat");

    // Non-default role switching to openai when Default has DS_WIRE=anthropic sets DS_WORKER_WIRE=chat.
    writeFileSync(cfg, "DS_ENDPOINT=https://api.anthropic.com/v1\nDS_MODEL=claude-opus-5-6\nDS_WIRE=anthropic\nDS_API_KEY_ENV=ANTHROPIC_API_KEY\n", { mode: 0o600 });
    const io2 = captureStreams();
    const rc2 = await setup.runSetup(
      ["--non-interactive", "--no-doctor", "--config", cfg, "--role", "worker", "--preset", "openai", "--model", "gpt-6.2-sol"],
      { isTTY: false, env: { HOME: dir, OPENAI_API_KEY: "sk-oai" }, stdout: io2.stdout as unknown as NodeJS.WritableStream, stderr: io2.stderr as unknown as NodeJS.WritableStream },
    );
    assert.equal(rc2, 0, io2.stderr.text());
    assert.equal(readConfigSnapshot(cfg).entries.get("DS_WORKER_WIRE"), "chat");

    // Interactive setup with explicit --endpoint and --wire anthropic (no preset) passes wire: "anthropic" to probeModels.
    let probedWire: string | undefined;
    const answers = ["1", "RELAY_KEY", "claude-sonnet-5-6", "high", "200000"];
    const io3 = captureStreams();
    const rc3 = await setup.runSetup(
      ["--no-doctor", "--config", join(dir, "wire-probe", "config"), "--endpoint", "https://proxy.example/v1", "--wire", "anthropic"],
      {
        isTTY: true,
        env: { HOME: dir, RELAY_KEY: "sk-ant-relay-probe" },
        stdout: io3.stdout as unknown as NodeJS.WritableStream,
        stderr: io3.stderr as unknown as NodeJS.WritableStream,
        promptLine: async (_label: string, def: string) => answers.shift() ?? def,
        probeModels: async (opts) => {
          probedWire = opts.wire;
          return { ok: true, status: 200, models: ["claude-sonnet-5-6"], modelContexts: { "claude-sonnet-5-6": 200000 }, error: null };
        },
      },
    );
    assert.equal(rc3, 0, io3.stderr.text());
    assert.equal(probedWire, "anthropic");
  }));

test("interactive setup merges quickModelContexts, rejects out-of-range numeric model picks, and inherits default key for same-origin role probe", () =>
  withTemp(async (dir, setup) => {
    const cfgDir = join(dir, "quick-ctx");
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
    const cfg = join(cfgDir, "config");
    writeFileSync(
      cfg,
      "DS_ENDPOINT=https://api.anthropic.com/v1\nDS_MODEL=claude-opus-5-6\nDS_WIRE=anthropic\nDS_API_KEY_ENV=ANTHROPIC_API_KEY\n",
      { mode: 0o600 },
    );
    let probedKey = "";
    let sawCwDefault = "";
    const answers = [
      "0",                   // inherit base authentication
      "99",                  // invalid out-of-range index -> must re-prompt
      "claude-sonnet-5-6",   // valid model ID
      "high",                // effort
    ];
    const io = captureStreams();
    const rc = await setup.runSetup(
      ["--no-doctor", "--config", cfg, "--role", "reviewer", "--endpoint", "https://api.anthropic.com/v1"],
      {
        isTTY: true,
        env: { HOME: dir, ANTHROPIC_API_KEY: "sk-ant-inherited-key" },
        stdout: io.stdout as unknown as NodeJS.WritableStream,
        stderr: io.stderr as unknown as NodeJS.WritableStream,
        promptLine: async (label: string, def: string) => {
          if (label === "DS_REVIEWER_CONTEXT_WINDOW") {
            sawCwDefault = def;
            return def;
          }
          return answers.shift() ?? def;
        },
        probeModels: async (opts) => {
          probedKey = opts.apiKey ?? "";
          return { ok: false, status: 500, models: [], modelContexts: {}, error: "offline" };
        },
      },
    );
    assert.equal(rc, 0, io.stderr.text());
    assert.equal(probedKey, "sk-ant-inherited-key");
    assert.match(io.stdout.text(), /Invalid selection '99'/);
    assert.equal(readConfigSnapshot(cfg).entries.get("DS_REVIEWER_MODEL"), "claude-sonnet-5-6");
    assert.equal(sawCwDefault, "1000000");
    assert.equal(readConfigSnapshot(cfg).entries.get("DS_REVIEWER_CONTEXT_WINDOW"), "1000000");
  }));

test("preset wire follows updated base and environment, excluding obsolete quick models", async () => {
  const { applyNonInteractivePreset, PRESET_BY_ID } = await import("../../src/setup/setup-args.mts");
  const updates = new Map<string, string>();
  applyNonInteractivePreset(PRESET_BY_ID.get("google")!, "direct", new Map([["DS_DIRECT_WIRE", "responses"]]), updates, {});
  assert.equal(updates.get("DS_DIRECT_WIRE"), "chat");
  for (const useEnv of [true, false]) {
    const changes = new Map<string, string>();
    if (!useEnv) changes.set("DS_WIRE", "anthropic");
    applyNonInteractivePreset(PRESET_BY_ID.get("openai")!, "worker", new Map(), changes, useEnv ? { DS_WIRE: "anthropic" } : {});
    assert.equal(changes.get("DS_WORKER_WIRE"), "chat");
  }
  const quick = [...PRESET_BY_ID.values()].flatMap((preset) => preset.quickModels ?? []);
  for (const id of ["gemini-4-argon", "deepseek-chat", "deepseek-reasoner"]) assert.ok(!quick.includes(id));
});

test("wizard Enter inherits team authentication and wire, prefers live IDs including digits", () =>
  withTemp(async (dir, setup) => {
    for (const [role, id] of [["reviewer", "123"], ["direct", "claude-sonnet-5-6"]] as const) {
      const cfg = join(dir, role);
      const endpoint = "https://api.anthropic.com/v1";
      writeFileSync(cfg, "DS_ENDPOINT=" + endpoint + "\nDS_WIRE=anthropic\nDS_MODEL=base\nDS_API_KEY_ENV=TEAM_KEY\n", { mode: 0o600 });
      const io = captureStreams();
      const env = { HOME: dir, TEAM_KEY: "team-inherited-key" };
      let prompts = 0;
      const rc = await setup.runSetup(["--no-doctor", "--config", cfg, "--role", role, "--endpoint", endpoint], {
        isTTY: true, env, stdout: io.stdout as unknown as NodeJS.WritableStream, stderr: io.stderr as unknown as NodeJS.WritableStream,
        promptLine: async (_label, def) => { assert.ok(++prompts < 10); return def; },
        probeModels: async (opts) => {
          assert.equal(opts.wire, "anthropic");
          assert.equal(opts.apiKey, env.TEAM_KEY);
          return { ok: true, status: 200, models: [id, "other"], modelContexts: { [id]: 32768 }, error: null };
        },
      });
      assert.equal(rc, 0, io.stderr.text());
      const snapshot = readConfigSnapshot(cfg);
      assert.equal(snapshot.entries.has("DS_" + role.toUpperCase() + "_API_KEY_ENV"), false);
      const resolved = resolveRoleConfig(role, snapshot, {}, env);
      assert.equal(resolved.apiKey, env.TEAM_KEY);
      assert.equal(resolved.model, id);
      assert.equal(resolved.contextWindow, 32768);
      assert.equal(resolved.wire, "anthropic");
    }
  }));

test("reviewer inherits environment authentication before saved defaults", () =>
  withTemp(async (dir, setup) => {
    for (const [name, saved, auth] of [
      ["ref", "", { DS_API_KEY_ENV: "TEAM_KEY", TEAM_KEY: "team-secret" }],
      ["direct", "DS_API_KEY_ENV=OLD_KEY", { DS_API_KEY: "team-secret", OLD_KEY: "old-secret" }],
      ["override", "DS_API_KEY=old-secret", { DS_API_KEY_ENV: "TEAM_KEY", TEAM_KEY: "team-secret" }],
    ] as const) {
      const cfg = join(dir, name);
      writeFileSync(cfg, "DS_ENDPOINT=https://api.anthropic.com/v1\nDS_MODEL=base\n" + saved + "\n", { mode: 0o600 });
      const io = captureStreams();
      let probed = "";
      let authDefault = "";
      const rc = await setup.runSetup(["--no-doctor", "--config", cfg, "--role", "reviewer", "--preset", "anthropic"], {
        isTTY: true, env: { HOME: dir, ...auth }, stdout: io.stdout as unknown as NodeJS.WritableStream,
        stderr: io.stderr as unknown as NodeJS.WritableStream,
        promptLine: async (label, def) => {
          if (label === "Auth") authDefault = def;
          return def;
        },
        probeModels: async (opts) => {
          probed = opts.apiKey ?? "";
          return { ok: true, status: 200, models: ["base"], modelContexts: { base: 32768 }, error: null };
        },
      });
      assert.equal(rc, 0, io.stderr.text());
      assert.equal(authDefault, "0");
      assert.equal(probed, "team-secret");
      assert.doesNotMatch(readFileSync(cfg, "utf8"), /DS_REVIEWER_API_KEY|team-secret/);
    }
  }));

test("custom preset retains same-endpoint Responses wire for direct and critic", () =>
  withTemp(async (dir, setup) => {
    for (const role of ["direct", "critic"]) {
      const cfg = join(dir, role);
      const key = "DS_" + role.toUpperCase() + "_WIRE";
      const endpoint = "https://relay.example/v1";
      writeFileSync(cfg, `DS_ENDPOINT=${endpoint}\n${key}=responses\n`, { mode: 0o600 });
      const io = captureStreams();
      let wire = "";
      const rc = await setup.runSetup(["--no-doctor", "--config", cfg, "--role", role, "--preset", "custom", "--endpoint", endpoint], {
        isTTY: true, env: { HOME: dir }, stdout: io.stdout as unknown as NodeJS.WritableStream,
        stderr: io.stderr as unknown as NodeJS.WritableStream,
        promptLine: async (label, def) => {
          if (label.startsWith(key)) wire = def;
          return label === "Auth" ? "3" : def;
        },
        probeModels: async () => ({ ok: true, status: 200, models: ["base"], modelContexts: { base: 32768 }, error: null }),
      });
      assert.equal(rc, 0, io.stderr.text());
      assert.equal(wire, "responses");
      assert.equal(readConfigSnapshot(cfg).entries.get(key), "responses");
    }
  }));
