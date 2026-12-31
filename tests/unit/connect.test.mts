import "./isolated-env.mts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Connect from "../../src/connect/connect.mts";

delete process.env.CODEX_HOME;

const CONNECT_URL = new URL("../../src/connect/connect.mjs", import.meta.url).href;

let cachedWinSid: string | null = null;
function restrictWin32OwnerOnly(filePath: string): void {
  if (process.platform !== "win32") return;
  if (cachedWinSid === null) {
    const who = spawnSync("whoami.exe", ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true });
    const m = /"(S-1-\d+(?:-\d+)+)"/.exec(who.stdout ?? "");
    if (!m) throw new Error("failed to resolve Windows user SID");
    cachedWinSid = m[1]!;
  }
  const res = spawnSync("icacls.exe", [filePath, "/inheritance:r", "/grant:r", `*${cachedWinSid}:(F)`], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.status !== 0) throw new Error(`icacls failed: ${res.stderr}`);
}

function captureStreams() {
  let out = "";
  let err = "";
  return {
    stdout: { write: (s: string) => { out += s; }, text: () => out },
    stderr: { write: (s: string) => { err += s; }, text: () => err },
  };
}

function withEnv(fn: (ctx: { root: string; home: string; xdg: string; skill: string; connect: typeof Connect }) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "ds-unit-connect-"));
  const home = join(root, "home");
  const xdg = join(root, "xdg");
  const skill = join(root, "skill");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(xdg, { recursive: true, mode: 0o700 });
  mkdirSync(skill, { recursive: true, mode: 0o700 });
  writeFileSync(join(skill, "SKILL.md"), "# skill\n");
  return Promise.resolve()
    .then(async () => {
      const connect = (await import(CONNECT_URL)) as typeof Connect;
      await fn({ root, home, xdg, skill, connect });
    })
    .finally(() => rmSync(root, { recursive: true, force: true }));
}

test("connect list, link individual/all, and unlink only ds-worker symlinks", () =>
  withEnv(async ({ home, xdg, skill, connect }) => {
    const ioList = captureStreams();
    assert.equal(await connect.runConnect(["list"], {
      home, xdgConfigHome: xdg, skillDir: skill, isTTY: false,
      stdout: ioList.stdout as unknown as NodeJS.WritableStream,
      stderr: ioList.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    assert.match(ioList.stdout.text(), /Core \(Big-3 default/);
    assert.match(ioList.stdout.text(), /Optional \(extra tools\)/);
    assert.match(ioList.stdout.text(), /\[1\]\s+claude\s+not linked/);
    assert.match(ioList.stdout.text(), /\[3\]\s+agy\s+not linked/);
    assert.match(ioList.stdout.text(), /\[4\]\s+gemini\s+not linked/);
    assert.match(ioList.stdout.text(), /\[5\]\s+opencode\s+not linked/);
    assert.match(ioList.stdout.text(), /\[7\]\s+hermes\s+not linked/);

    // Link claude and opencode explicitly.
    const ioLink = captureStreams();
    assert.equal(await connect.runConnect(["claude", "opencode"], {
      home, xdgConfigHome: xdg, skillDir: skill, isTTY: false,
      stdout: ioLink.stdout as unknown as NodeJS.WritableStream,
      stderr: ioLink.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    assert.equal(readlinkSync(join(home, ".claude", "skills", "worker")), skill);
    assert.equal(readlinkSync(join(xdg, "opencode", "skills", "worker")), skill);
    assert.equal(lstatSync(join(home, ".codex", "skills", "worker"), { throwIfNoEntry: false }), undefined);

    // Link all, then verify all 7 tools including agy, omp, and hermes are linked.
    const ioAll = captureStreams();
    assert.equal(await connect.runConnect(["all"], {
      home, xdgConfigHome: xdg, skillDir: skill, isTTY: false,
      stdout: ioAll.stdout as unknown as NodeJS.WritableStream,
      stderr: ioAll.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    assert.equal(readlinkSync(join(home, ".codex", "skills", "worker")), skill);
    assert.equal(readlinkSync(join(home, ".gemini", "config", "skills", "worker")), skill);
    assert.equal(readlinkSync(join(home, ".gemini", "skills", "worker")), skill);
    assert.equal(readlinkSync(join(home, ".omp", "agent", "skills", "worker")), skill);
    assert.equal(readlinkSync(join(home, ".hermes", "skills", "worker")), skill);

    const statuses = connect.getConnectStatuses({ home, xdgConfigHome: xdg, skillDir: skill });
    assert.equal(statuses.length, 7);
    assert.ok(statuses.every((s) => s.status === "linked"));

    const resUn = connect.applyConnectAction(["agy", "omp", "hermes"], true, { home, xdgConfigHome: xdg, skillDir: skill });
    assert.equal(resUn.ok, true);
    assert.equal(resUn.statuses.find((s) => s.id === "agy")?.status, "not linked");
    assert.equal(resUn.statuses.find((s) => s.id === "omp")?.status, "not linked");
    assert.equal(resUn.statuses.find((s) => s.id === "hermes")?.status, "not linked");
    assert.equal(resUn.statuses.find((s) => s.id === "claude")?.status, "linked");

    // Unlink opencode only.
    const ioUnlink = captureStreams();
    assert.equal(await connect.runConnect(["opencode", "--unlink"], {
      home, xdgConfigHome: xdg, skillDir: skill, isTTY: false,
      stdout: ioUnlink.stdout as unknown as NodeJS.WritableStream,
      stderr: ioUnlink.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    assert.equal(lstatSync(join(xdg, "opencode", "skills", "worker"), { throwIfNoEntry: false }), undefined);
    assert.equal(readlinkSync(join(home, ".claude", "skills", "worker")), skill);
  }));

test("connect backs up regular file, keeps real directory, and never unlinks foreign targets", { skip: process.platform === "win32" }, () =>
  withEnv(async ({ root, home, xdg, skill, connect }) => {
    const claudeDest = join(home, ".claude", "skills", "worker");
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    writeFileSync(claudeDest, "my-regular-file\n");

    const codexDest = join(home, ".codex", "skills", "worker");
    mkdirSync(codexDest, { recursive: true });
    writeFileSync(join(codexDest, "SKILL.md"), "my-real-dir\n");

    const otherTarget = join(root, "other-skill");
    mkdirSync(otherTarget, { recursive: true });
    const geminiDest = join(home, ".gemini", "skills", "worker");
    mkdirSync(join(home, ".gemini", "skills"), { recursive: true });
    symlinkSync(otherTarget, geminiDest);

    // Unlink refuses to touch foreign symlink and real dir.
    const ioUn = captureStreams();
    assert.equal(await connect.runConnect(["codex", "gemini", "--unlink"], {
      home, xdgConfigHome: xdg, skillDir: skill, isTTY: false,
      stdout: ioUn.stdout as unknown as NodeJS.WritableStream,
      stderr: ioUn.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    assert.equal(readFileSync(join(codexDest, "SKILL.md"), "utf8"), "my-real-dir\n");
    assert.equal(readlinkSync(geminiDest), otherTarget);
    assert.match(ioUn.stderr.text(), /kept codex/);
    assert.match(ioUn.stderr.text(), /kept gemini/);

    // Link backs up regular file, keeps real dir, replaces other symlink.
    const ioLink = captureStreams();
    assert.equal(await connect.runConnect(["claude", "codex", "gemini"], {
      home, xdgConfigHome: xdg, skillDir: skill, isTTY: false,
      stdout: ioLink.stdout as unknown as NodeJS.WritableStream,
      stderr: ioLink.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    assert.equal(readlinkSync(claudeDest), skill);
    assert.match(ioLink.stdout.text(), /backed up/);
    assert.match(ioLink.stdout.text(), /KEPT\s+codex/);
    assert.equal(readFileSync(join(codexDest, "SKILL.md"), "utf8"), "my-real-dir\n");
    assert.equal(readlinkSync(geminiDest), skill);
  }));

test("connect interactive selection, invalid args, and ~/.pi overlap refusal", () =>
  withEnv(async ({ home, xdg, skill, connect }) => {
    const ioBad = captureStreams();
    assert.equal(await connect.runConnect(["bogus"], {
      home, xdgConfigHome: xdg, skillDir: skill, isTTY: false,
      stdout: ioBad.stdout as unknown as NodeJS.WritableStream,
      stderr: ioBad.stderr as unknown as NodeJS.WritableStream,
    }), 2);

    const ioNonTty = captureStreams();
    assert.equal(await connect.runConnect([], {
      home, xdgConfigHome: xdg, skillDir: skill, isTTY: false,
      stdout: ioNonTty.stdout as unknown as NodeJS.WritableStream,
      stderr: ioNonTty.stderr as unknown as NodeJS.WritableStream,
    }), 2);

    const ioTty = captureStreams();
    assert.equal(await connect.runConnect([], {
      home, xdgConfigHome: xdg, skillDir: skill, isTTY: true,
      stdout: ioTty.stdout as unknown as NodeJS.WritableStream,
      stderr: ioTty.stderr as unknown as NodeJS.WritableStream,
      promptLine: async () => "1 3",
    }), 0);
    assert.equal(readlinkSync(join(home, ".claude", "skills", "worker")), skill);
    assert.equal(readlinkSync(join(home, ".gemini", "config", "skills", "worker")), skill);

    // XDG_CONFIG_HOME overlapping ~/.pi must be refused.
    const ioPi = captureStreams();
    assert.equal(await connect.runConnect(["opencode"], {
      home, xdgConfigHome: join(home, ".pi"), skillDir: skill, isTTY: false,
      stdout: ioPi.stdout as unknown as NodeJS.WritableStream,
      stderr: ioPi.stderr as unknown as NodeJS.WritableStream,
    }), 2);
    assert.match(ioPi.stderr.text(), /overlaps ~\/\.pi/);
  }));

test("connect tool tiers (core vs extra), core group linking, and agy/gemini paths", () =>
  withEnv(async ({ home, xdg, skill, connect }) => {
    const coreTools = connect.CONNECT_TOOLS.filter((t) => t.tier === "core").map((t) => t.id);
    const extraTools = connect.CONNECT_TOOLS.filter((t) => t.tier === "extra").map((t) => t.id);
    assert.deepEqual(coreTools, ["claude", "codex", "agy", "gemini"]);
    assert.deepEqual(extraTools, ["opencode", "omp", "hermes"]);

    const initial = connect.getConnectStatuses({ home, xdgConfigHome: xdg, skillDir: skill });
    assert.equal(initial.find((s) => s.id === "claude")?.tier, "core");
    assert.equal(initial.find((s) => s.id === "codex")?.tier, "core");
    assert.equal(initial.find((s) => s.id === "agy")?.tier, "core");
    assert.equal(initial.find((s) => s.id === "agy")?.path, join(home, ".gemini", "config", "skills", "worker"));
    assert.equal(initial.find((s) => s.id === "gemini")?.tier, "core");
    assert.equal(initial.find((s) => s.id === "gemini")?.path, join(home, ".gemini", "skills", "worker"));
    assert.equal(initial.find((s) => s.id === "opencode")?.tier, "extra");
    assert.equal(initial.find((s) => s.id === "omp")?.tier, "extra");
    assert.equal(initial.find((s) => s.id === "hermes")?.tier, "extra");

    // Link Big-3 core tools only; optional extra tools and ~/.pi must remain untouched.
    const ioCore = captureStreams();
    assert.equal(await connect.runConnect(["core"], {
      home, xdgConfigHome: xdg, skillDir: skill, isTTY: false,
      stdout: ioCore.stdout as unknown as NodeJS.WritableStream,
      stderr: ioCore.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    assert.equal(readlinkSync(join(home, ".claude", "skills", "worker")), skill);
    assert.equal(readlinkSync(join(home, ".codex", "skills", "worker")), skill);
    assert.equal(readlinkSync(join(home, ".gemini", "config", "skills", "worker")), skill);
    assert.equal(readlinkSync(join(home, ".gemini", "skills", "worker")), skill);
    assert.equal(lstatSync(join(xdg, "opencode"), { throwIfNoEntry: false }), undefined);
    assert.equal(lstatSync(join(home, ".omp"), { throwIfNoEntry: false }), undefined);
    assert.equal(lstatSync(join(home, ".hermes"), { throwIfNoEntry: false }), undefined);
    assert.equal(lstatSync(join(home, ".pi"), { throwIfNoEntry: false }), undefined);

    const afterCore = connect.getConnectStatuses({ home, xdgConfigHome: xdg, skillDir: skill });
    assert.ok(afterCore.filter((s) => s.tier === "core").every((s) => s.status === "linked"));
    assert.ok(afterCore.filter((s) => s.tier === "extra").every((s) => s.status === "not linked"));

    // Unlink Big-3 core tools via `core --unlink`.
    const ioUnCore = captureStreams();
    assert.equal(await connect.runConnect(["core", "--unlink"], {
      home, xdgConfigHome: xdg, skillDir: skill, isTTY: false,
      stdout: ioUnCore.stdout as unknown as NodeJS.WritableStream,
      stderr: ioUnCore.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    const afterUnCore = connect.getConnectStatuses({ home, xdgConfigHome: xdg, skillDir: skill });
    assert.ok(afterUnCore.every((s) => s.status === "not linked"));

    // Interactive "core" selection links Big-3 core tools only.
    const ioTtyCore = captureStreams();
    assert.equal(await connect.runConnect([], {
      home, xdgConfigHome: xdg, skillDir: skill, isTTY: true,
      stdout: ioTtyCore.stdout as unknown as NodeJS.WritableStream,
      stderr: ioTtyCore.stderr as unknown as NodeJS.WritableStream,
      promptLine: async () => "core",
    }), 0);
    assert.equal(readlinkSync(join(home, ".gemini", "config", "skills", "worker")), skill);
    assert.equal(readlinkSync(join(home, ".gemini", "skills", "worker")), skill);
    assert.equal(lstatSync(join(xdg, "opencode"), { throwIfNoEntry: false }), undefined);

    // Help text documents core group and distinguishes core vs optional extra tools.
    const ioHelp = captureStreams();
    assert.equal(await connect.runConnect(["--help"], {
      home, xdgConfigHome: xdg, skillDir: skill, isTTY: false,
      stdout: ioHelp.stdout as unknown as NodeJS.WritableStream,
      stderr: ioHelp.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    assert.match(ioHelp.stdout.text(), /core tools/i);
    assert.match(ioHelp.stdout.text(), /optional extra tools/i);
    assert.match(ioHelp.stdout.text(), /ds-worker connect core/);
    assert.match(ioHelp.stdout.text(), /ds-worker connect codex --mcp/);
  }));

test("connect codex --mcp creates 0600 config.toml, links skill, resolves command path, and is idempotent", { skip: process.platform === "win32" }, () =>
  withEnv(async ({ root, home, xdg, skill, connect }) => {
    const codexHome = join(root, "codex-home");
    const codexConfig = join(codexHome, "config.toml");

    // 1. Default command falls back to <skillDir>/bin/ds-worker when ~/.local/bin/ds-worker does not exist.
    const io1 = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home,
      xdgConfigHome: xdg,
      skillDir: skill,
      codexHome,
      env: { HOME: home },
      isTTY: false,
      stdout: io1.stdout as unknown as NodeJS.WritableStream,
      stderr: io1.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    assert.equal(readlinkSync(join(home, ".codex", "skills", "worker")), skill);
    assert.equal(statSync(codexHome).mode & 0o777, 0o700);
    assert.equal(statSync(codexConfig).mode & 0o777, 0o600);
    const created = readFileSync(codexConfig, "utf8");
    assert.equal(created, [
      "[mcp_servers.ds-worker]",
      `command = ${JSON.stringify(join(skill, "bin", "ds-worker"))}`,
      'args = ["mcp"]',
      "tool_timeout_sec = 3600",
      "startup_timeout_sec = 15",
      'env_vars = ["DS_CONFIG", "DS_STATE_DIR", "DS_ALLOW_DOTENV", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "DS_API_KEY"]',
      "",
    ].join("\n"));

    // Idempotent second run writes no backup and keeps file identical.
    const ioIdem = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home,
      xdgConfigHome: xdg,
      skillDir: skill,
      codexHome,
      env: { HOME: home },
      isTTY: false,
      stdout: ioIdem.stdout as unknown as NodeJS.WritableStream,
      stderr: ioIdem.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    assert.match(ioIdem.stdout.text(), /already configured/);
    assert.equal(readdirSync(codexHome).filter((f) => f.startsWith("config.toml.bak.")).length, 0);

    // 2. When ~/.local/bin/ds-worker exists, it is preferred over <skillDir>/bin/ds-worker.
    const localBin = join(home, ".local", "bin", "ds-worker");
    mkdirSync(join(home, ".local", "bin"), { recursive: true, mode: 0o700 });
    writeFileSync(localBin, "#!/usr/bin/env node\n", { mode: 0o755 });
    const io2 = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home,
      xdgConfigHome: xdg,
      skillDir: skill,
      codexHome,
      env: { HOME: home },
      isTTY: false,
      stdout: io2.stdout as unknown as NodeJS.WritableStream,
      stderr: io2.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    assert.match(readFileSync(codexConfig, "utf8"), new RegExp(`command = ${JSON.stringify(localBin).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.equal(readdirSync(codexHome).filter((f) => f.startsWith("config.toml.bak.")).length, 1);

    // 3. Explicit commandPath option overrides auto-detection (including spaces/quotes escaping).
    const customCmd = join(root, 'bin "quoted"', "ds-worker");
    const io3 = captureStreams();
    assert.equal(await connect.runConnect(["--mcp", "codex"], {
      home,
      xdgConfigHome: xdg,
      skillDir: skill,
      codexHome,
      commandPath: customCmd,
      env: { HOME: home },
      isTTY: false,
      stdout: io3.stdout as unknown as NodeJS.WritableStream,
      stderr: io3.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    assert.ok(readFileSync(codexConfig, "utf8").includes(`command = ${JSON.stringify(customCmd)}`));
  }));

test("connect codex --mcp updates existing config.toml preserving comments, multi-line strings/arrays, 0600 mode, and backup", { skip: process.platform === "win32" }, () =>
  withEnv(async ({ root, home, xdg, skill, connect }) => {
    const codexHome = join(root, "codex-home");
    const codexConfig = join(codexHome, "config.toml");
    mkdirSync(codexHome, { recursive: true, mode: 0o700 });

    const original = [
      'model = "o3"',
      "",
      "# [mcp_servers.ds-worker]",
      '# command = "/commented/out"',
      "",
      'prompt_doc = """',
      "fake header inside multiline basic string:",
      "[mcp_servers.ds-worker]",
      'command = "/fake/basic"',
      '"""',
      "",
      "literal_doc = '''",
      "[mcp_servers.ds-worker]",
      "command = '/fake/literal'",
      "'''",
      "",
      "items = [",
      '  "[mcp_servers.ds-worker]",',
      '  "keep",',
      "]",
      "",
      "# comment directly above ds-worker",
      "[mcp_servers.ds-worker]",
      'command = "/old/ds-worker"',
      'args = ["old"]',
      "tool_timeout_sec = 60",
      "",
      "# comment directly before next table",
      "[mcp_servers.other]",
      'command = "/usr/bin/other"',
      "",
    ].join("\n");
    writeFileSync(codexConfig, original, { mode: 0o600 });

    const cmd = join(root, "bin", "ds-worker");
    const io = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home,
      xdgConfigHome: xdg,
      skillDir: skill,
      codexHome,
      commandPath: cmd,
      env: { HOME: home },
      isTTY: false,
      stdout: io.stdout as unknown as NodeJS.WritableStream,
      stderr: io.stderr as unknown as NodeJS.WritableStream,
    }), 0);

    // Preserves 0600 mode on updated file and backup.
    assert.equal(statSync(codexConfig).mode & 0o777, 0o600);
    const backups = readdirSync(codexHome).filter((f) => f.startsWith("config.toml.bak."));
    assert.equal(backups.length, 1);
    const backupPath = join(codexHome, backups[0]!);
    assert.equal(statSync(backupPath).mode & 0o777, 0o600);
    assert.equal(readFileSync(backupPath, "utf8"), original);

    const updated = readFileSync(codexConfig, "utf8");
    assert.ok(updated.includes("# [mcp_servers.ds-worker]\n# command = \"/commented/out\""));
    assert.ok(updated.includes('command = "/fake/basic"'));
    assert.ok(updated.includes("command = '/fake/literal'"));
    assert.ok(updated.includes('  "[mcp_servers.ds-worker]",'));
    assert.ok(updated.includes("# comment directly above ds-worker\n[mcp_servers.ds-worker]\n"));
    assert.ok(updated.includes(`command = ${JSON.stringify(cmd)}\nargs = ["mcp"]\ntool_timeout_sec = 3600\nstartup_timeout_sec = 15\n`));
    assert.ok(!updated.includes('command = "/old/ds-worker"'));
    assert.ok(updated.includes("# comment directly before next table\n[mcp_servers.other]\ncommand = \"/usr/bin/other\"\n"));
  }));

test("connect codex --mcp handles quoted tables, dotted keys (root & [mcp_servers]), CRLF, and missing trailing newline", () =>
  withEnv(async ({ root, home, xdg, skill, connect }) => {
    const cmd = join(root, "bin", "ds-worker");

    // 1. Quoted [mcp_servers."ds-worker"] + comment right before next header without blank line.
    const h1 = join(root, "c1");
    mkdirSync(h1, { recursive: true, mode: 0o700 });
    writeFileSync(join(h1, "config.toml"), [
      '[mcp_servers."ds-worker"]',
      'command = "/old"',
      "# next comment",
      "[mcp_servers.other]",
      'command = "/other"',
    ].join("\n"), { mode: 0o600 });
    const io1 = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome: h1, commandPath: cmd, env: { HOME: home }, isTTY: false,
      stdout: io1.stdout as unknown as NodeJS.WritableStream,
      stderr: io1.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    const out1 = readFileSync(join(h1, "config.toml"), "utf8");
    assert.ok(out1.includes(`[mcp_servers.ds-worker]\ncommand = ${JSON.stringify(cmd)}`));
    assert.ok(!out1.includes('[mcp_servers."ds-worker"]'));
    assert.ok(out1.includes("# next comment\n[mcp_servers.other]\n"));

    // 2. Single-quoted [mcp_servers.'ds-worker'] with CRLF.
    const h2 = join(root, "c2");
    mkdirSync(h2, { recursive: true, mode: 0o700 });
    writeFileSync(join(h2, "config.toml"), [
      'model = "o3"',
      "",
      "[mcp_servers.'ds-worker']",
      'command = "/old"',
      "",
    ].join("\r\n"), { mode: 0o600 });
    const io2 = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome: h2, commandPath: cmd, env: { HOME: home }, isTTY: false,
      stdout: io2.stdout as unknown as NodeJS.WritableStream,
      stderr: io2.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    const out2 = readFileSync(join(h2, "config.toml"), "utf8");
    assert.ok(out2.includes("\r\n"));
    assert.equal(out2.replace(/\r\n/g, "").includes("\n"), false);
    assert.ok(out2.includes(`model = "o3"\r\n\r\n[mcp_servers.ds-worker]\r\ncommand = ${JSON.stringify(cmd)}\r\n`));

    // 3. Root dotted mcp_servers.ds-worker.* before root key (must NOT hijack model = "o3" into the table).
    const h3 = join(root, "c3");
    mkdirSync(h3, { recursive: true, mode: 0o700 });
    writeFileSync(join(h3, "config.toml"), [
      'mcp_servers.ds-worker.command = "/old"',
      'mcp_servers."ds-worker".args = [',
      '  "mcp",',
      "]",
      'model = "o3"',
    ].join("\n"), { mode: 0o600 }); // intentionally missing trailing newline
    const io3 = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome: h3, commandPath: cmd, env: { HOME: home }, isTTY: false,
      stdout: io3.stdout as unknown as NodeJS.WritableStream,
      stderr: io3.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    const out3 = readFileSync(join(h3, "config.toml"), "utf8");
    assert.ok(out3.startsWith('model = "o3"\n\n[mcp_servers.ds-worker]\n'));
    assert.ok(out3.endsWith("\n"));
    assert.ok(!out3.includes("/old"));

    // 4. Dotted under [mcp_servers] interleaved with unrelated sibling key (must preserve sibling under [mcp_servers]).
    const h4 = join(root, "c4");
    mkdirSync(h4, { recursive: true, mode: 0o700 });
    writeFileSync(join(h4, "config.toml"), [
      "[mcp_servers]",
      'ds-worker.command = "/old"',
      'other.command = "/keep-other"',
      "'ds-worker'.args = [\"old\"]",
    ].join("\n"), { mode: 0o600 });
    const io4 = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome: h4, commandPath: cmd, env: { HOME: home }, isTTY: false,
      stdout: io4.stdout as unknown as NodeJS.WritableStream,
      stderr: io4.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    const out4 = readFileSync(join(h4, "config.toml"), "utf8");
    assert.ok(out4.startsWith('[mcp_servers]\nother.command = "/keep-other"\n\n[mcp_servers.ds-worker]\n'));
    assert.ok(!out4.includes("/old"));

    // 5. Missing trailing newline on unrelated config gets clean blank line separator + trailing newline.
    const h5 = join(root, "c5");
    mkdirSync(h5, { recursive: true, mode: 0o700 });
    writeFileSync(join(h5, "config.toml"), 'model = "o3"', { mode: 0o600 });
    const io5 = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome: h5, commandPath: cmd, env: { HOME: home }, isTTY: false,
      stdout: io5.stdout as unknown as NodeJS.WritableStream,
      stderr: io5.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    const out5 = readFileSync(join(h5, "config.toml"), "utf8");
    assert.ok(out5.startsWith('model = "o3"\n\n[mcp_servers.ds-worker]\n'));
    assert.ok(out5.endsWith("\n"));
  }));

test("connect codex --mcp refuses duplicate/ambiguous/sub-table definitions with exit 2 and leaves file untouched", () =>
  withEnv(async ({ root, home, xdg, skill, connect }) => {
    const cases: Array<{ name: string; content: string; pattern: RegExp }> = [
      {
        name: "duplicate unquoted + quoted tables",
        content: '[mcp_servers.ds-worker]\ncommand = "a"\n\n[mcp_servers."ds-worker"]\ncommand = "b"\n',
        pattern: /duplicate \[mcp_servers\.ds-worker\]/,
      },
      {
        name: "mixed table + dotted key",
        content: 'mcp_servers.ds-worker.command = "a"\n\n[mcp_servers.ds-worker]\nargs = ["mcp"]\n',
        pattern: /mixed \[mcp_servers\.ds-worker\]/,
      },
      {
        name: "unmanaged sub-table [mcp_servers.ds-worker.env]",
        content: '[mcp_servers.ds-worker]\ncommand = "a"\n\n[mcp_servers.ds-worker.env]\nFOO = "bar"\n',
        pattern: /unmanaged sub-table \[mcp_servers\.ds-worker\.env\]/,
      },
      {
        name: "dotted keys spanning root and [mcp_servers]",
        content: 'mcp_servers.ds-worker.command = "a"\n\n[mcp_servers]\nds-worker.args = ["mcp"]\n',
        pattern: /span multiple sections/,
      },
      {
        name: "inline mcp_servers table containing ds-worker",
        content: 'mcp_servers = { "ds-worker" = { command = "a" } }\n',
        pattern: /ambiguous inline mcp_servers/,
      },
      {
        name: "unterminated multiline string",
        content: 'note = """\nunclosed\n',
        pattern: /unterminated TOML/,
      },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i]!;
      const codexHome = join(root, `ambig-${i}`);
      const codexConfig = join(codexHome, "config.toml");
      mkdirSync(codexHome, { recursive: true, mode: 0o700 });
      writeFileSync(codexConfig, c.content, { mode: 0o600 });

      const ioUp = captureStreams();
      assert.equal(await connect.runConnect(["codex", "--mcp"], {
        home, xdgConfigHome: xdg, skillDir: skill, codexHome, env: { HOME: home }, isTTY: false,
        stdout: ioUp.stdout as unknown as NodeJS.WritableStream,
        stderr: ioUp.stderr as unknown as NodeJS.WritableStream,
      }), 2, `upsert should refuse: ${c.name}`);
      assert.match(ioUp.stderr.text(), c.pattern, `upsert stderr for ${c.name}`);
      assert.equal(readFileSync(codexConfig, "utf8"), c.content, `file must be untouched for ${c.name}`);
      assert.equal(readdirSync(codexHome).filter((f) => f.startsWith("config.toml.bak.")).length, 0);

      // Unlink must also refuse ambiguous/sub-table configs without mutating them.
      const ioUn = captureStreams();
      assert.equal(await connect.runConnect(["codex", "--mcp", "--unlink"], {
        home, xdgConfigHome: xdg, skillDir: skill, codexHome, env: { HOME: home }, isTTY: false,
        stdout: ioUn.stdout as unknown as NodeJS.WritableStream,
        stderr: ioUn.stderr as unknown as NodeJS.WritableStream,
      }), 2, `unlink should refuse: ${c.name}`);
      assert.equal(readFileSync(codexConfig, "utf8"), c.content, `file must remain untouched on unlink for ${c.name}`);
    }
  }));

test("connect codex --mcp refuses symlinked config.toml, symlinked parent dir, non-regular file, and ~/.pi overlap", { skip: process.platform === "win32" }, () =>
  withEnv(async ({ root, home, xdg, skill, connect }) => {
    // 1. Symlinked config.toml (target must remain untouched on both install and unlink).
    const symHome = join(root, "sym-config-home");
    const targetFile = join(root, "secret-target.toml");
    mkdirSync(symHome, { recursive: true, mode: 0o700 });
    writeFileSync(targetFile, '[mcp_servers.ds-worker]\ncommand = "/original"\n', { mode: 0o600 });
    symlinkSync(targetFile, join(symHome, "config.toml"));

    const ioSymUp = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome: symHome, env: { HOME: home }, isTTY: false,
      stdout: ioSymUp.stdout as unknown as NodeJS.WritableStream,
      stderr: ioSymUp.stderr as unknown as NodeJS.WritableStream,
    }), 2);
    assert.match(ioSymUp.stderr.text(), /must not be a symlink/);
    assert.equal(readFileSync(targetFile, "utf8"), '[mcp_servers.ds-worker]\ncommand = "/original"\n');

    const ioSymUn = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp", "--unlink"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome: symHome, env: { HOME: home }, isTTY: false,
      stdout: ioSymUn.stdout as unknown as NodeJS.WritableStream,
      stderr: ioSymUn.stderr as unknown as NodeJS.WritableStream,
    }), 2);
    assert.match(ioSymUn.stderr.text(), /must not be a symlink/);
    assert.equal(readFileSync(targetFile, "utf8"), '[mcp_servers.ds-worker]\ncommand = "/original"\n');

    // 2. Symlinked parent directory (CODEX_HOME is a symlink).
    const realParent = join(root, "real-codex");
    const linkParent = join(root, "link-codex");
    mkdirSync(realParent, { recursive: true, mode: 0o700 });
    symlinkSync(realParent, linkParent);
    const ioParent = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome: linkParent, env: { HOME: home }, isTTY: false,
      stdout: ioParent.stdout as unknown as NodeJS.WritableStream,
      stderr: ioParent.stderr as unknown as NodeJS.WritableStream,
    }), 2);
    assert.match(ioParent.stderr.text(), /non-symlink/);
    assert.equal(lstatSync(join(realParent, "config.toml"), { throwIfNoEntry: false }), undefined);

    // 3. Non-regular config.toml (directory).
    const dirHome = join(root, "dir-config-home");
    mkdirSync(join(dirHome, "config.toml"), { recursive: true, mode: 0o700 });
    const ioDir = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome: dirHome, env: { HOME: home }, isTTY: false,
      stdout: ioDir.stdout as unknown as NodeJS.WritableStream,
      stderr: ioDir.stderr as unknown as NodeJS.WritableStream,
    }), 2);
    assert.match(ioDir.stderr.text(), /not a regular file/);

    // 4. CODEX_HOME overlapping ~/.pi (install and unlink).
    const piCodex = join(home, ".pi", "codex");
    const ioPiUp = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome: piCodex, env: { HOME: home }, isTTY: false,
      stdout: ioPiUp.stdout as unknown as NodeJS.WritableStream,
      stderr: ioPiUp.stderr as unknown as NodeJS.WritableStream,
    }), 2);
    assert.match(ioPiUp.stderr.text(), /overlaps ~\/\.pi/);
    assert.equal(lstatSync(join(home, ".pi"), { throwIfNoEntry: false }), undefined);

    const ioPiUn = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp", "--unlink"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome: join(home, ".pi"), env: { HOME: home }, isTTY: false,
      stdout: ioPiUn.stdout as unknown as NodeJS.WritableStream,
      stderr: ioPiUn.stderr as unknown as NodeJS.WritableStream,
    }), 2);
    assert.match(ioPiUn.stderr.text(), /overlaps ~\/\.pi/);

    // 5. Control chars / NUL in commandPath refused.
    const okHome = join(root, "ctrl-home");
    const ioCtrl = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome: okHome, commandPath: "/bin/bad\nline", env: { HOME: home }, isTTY: false,
      stdout: ioCtrl.stdout as unknown as NodeJS.WritableStream,
      stderr: ioCtrl.stderr as unknown as NodeJS.WritableStream,
    }), 2);
    assert.match(ioCtrl.stderr.text(), /control characters/);
    assert.equal(lstatSync(join(okHome, "config.toml"), { throwIfNoEntry: false }), undefined);
  }));

test("connect codex --mcp extracts env_vars from DS_CONFIG snapshot + env without leaking any secret values", () =>
  withEnv(async ({ root, home, xdg, skill, connect }) => {
    const codexHome = join(root, "codex-env");
    const dsConfigDir = join(root, "ds-cfg");
    const dsConfigFile = join(dsConfigDir, "config");
    mkdirSync(dsConfigDir, { recursive: true, mode: 0o700 });

    const secretDirect = "fw_live_TOP_SECRET_DIRECT_KEY_12345";
    const secretFireworks = "fw_live_TOP_SECRET_FIREWORKS_67890";
    const secretCritic = "sk-proj-TOP_SECRET_CRITIC_ABCDE";
    const secretEnvDirect = "sk-proj-TOP_SECRET_ENV_DIRECT_99999";

    writeFileSync(dsConfigFile, [
      "DS_ENDPOINT=https://api.fireworks.ai/inference/v1",
      "DS_API_KEY_ENV=FIREWORKS_API_KEY",
      "DS_CRITIC_API_KEY_ENV=OPENAI_API_KEY",
      "DS_REVIEWER_API_KEY_ENV=FIREWORKS_API_KEY",
      "DS_EXPLORER_API_KEY_ENV=invalid-name-with-hyphen",
      `DS_API_KEY=${secretDirect}`,
      "",
    ].join("\n"), { mode: 0o600 });
    chmodSync(dsConfigFile, 0o600);
    restrictWin32OwnerOnly(dsConfigFile);

    const env: NodeJS.ProcessEnv = {
      HOME: home,
      DS_CONFIG: dsConfigFile,
      DS_WORKER_API_KEY_ENV: "DEEPSEEK_API_KEY",
      DS_DIRECT_API_KEY_ENV: "123_INVALID",
      DS_API_KEY: secretEnvDirect,
      DS_CRITIC_API_KEY: secretCritic,
      FIREWORKS_API_KEY: secretFireworks,
      OPENAI_API_KEY: secretCritic,
    };

    const io = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home,
      xdgConfigHome: xdg,
      skillDir: skill,
      codexHome,
      configPath: dsConfigFile,
      env,
      isTTY: false,
      stdout: io.stdout as unknown as NodeJS.WritableStream,
      stderr: io.stderr as unknown as NodeJS.WritableStream,
    }), 0);

    const text = readFileSync(join(codexHome, "config.toml"), "utf8");
    const match = /^env_vars = \[(.+)\]$/m.exec(text);
    assert.ok(match, "env_vars line should exist");
    const parsed = JSON.parse(`[${match[1]}]`) as string[];
    assert.deepEqual(parsed, [
      "DS_CONFIG",
      "DS_STATE_DIR",
      "DS_ALLOW_DOTENV",
      "XDG_CONFIG_HOME",
      "XDG_STATE_HOME",
      "FIREWORKS_API_KEY",
      "OPENAI_API_KEY",
      "DEEPSEEK_API_KEY",
      "DS_API_KEY",
      "DS_CRITIC_API_KEY",
    ]);

    // Zero secret values may ever appear in config.toml.
    for (const secret of [secretDirect, secretFireworks, secretCritic, secretEnvDirect]) {
      assert.equal(text.includes(secret), false, `secret must never appear in config.toml: ${secret}`);
    }
  }));

test("connect codex --mcp --unlink removes only MCP entry, keeps Codex skill symlink, and is idempotent", { skip: process.platform === "win32" }, () =>
  withEnv(async ({ root, home, xdg, skill, connect }) => {
    const codexHome = join(root, "codex-unlink");
    const codexConfig = join(codexHome, "config.toml");

    // 1. Unlink when config.toml does not exist -> skip & exit 0, do not create file.
    const ioMissing = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp", "--unlink"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome, env: { HOME: home }, isTTY: false,
      stdout: ioMissing.stdout as unknown as NodeJS.WritableStream,
      stderr: ioMissing.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    assert.match(ioMissing.stdout.text(), /^skip\s+codex mcp/m);
    assert.equal(lstatSync(codexConfig, { throwIfNoEntry: false }), undefined);

    // 2. Seed unrelated config, run --mcp (links skill + adds MCP), then --mcp --unlink.
    mkdirSync(codexHome, { recursive: true, mode: 0o700 });
    const base = [
      'model = "o3"',
      "",
      "# keep comment",
      "[mcp_servers.other]",
      'command = "/usr/bin/other"',
      "",
    ].join("\n");
    writeFileSync(codexConfig, base, { mode: 0o600 });

    const ioAdd = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome, env: { HOME: home }, isTTY: false,
      stdout: ioAdd.stdout as unknown as NodeJS.WritableStream,
      stderr: ioAdd.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    assert.equal(readlinkSync(join(home, ".codex", "skills", "worker")), skill);
    assert.ok(readFileSync(codexConfig, "utf8").includes("[mcp_servers.ds-worker]"));

    const ioRemove = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp", "--unlink"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome, env: { HOME: home }, isTTY: false,
      stdout: ioRemove.stdout as unknown as NodeJS.WritableStream,
      stderr: ioRemove.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    assert.match(ioRemove.stdout.text(), /removed codex mcp/);
    assert.equal(readFileSync(codexConfig, "utf8"), base);
    assert.equal(statSync(codexConfig).mode & 0o777, 0o600);
    // Codex skill symlink MUST stay intact!
    assert.equal(readlinkSync(join(home, ".codex", "skills", "worker")), skill);

    // 3. Second --mcp --unlink is idempotent skip (exit 0).
    const ioAgain = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp", "--unlink"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome, env: { HOME: home }, isTTY: false,
      stdout: ioAgain.stdout as unknown as NodeJS.WritableStream,
      stderr: ioAgain.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    assert.match(ioAgain.stdout.text(), /^skip\s+codex mcp/m);

    // 4. Unlink also cleanly removes dotted ds-worker entries while preserving siblings.
    writeFileSync(codexConfig, [
      "[mcp_servers]",
      'ds-worker.command = "/old"',
      'other.command = "/keep"',
      'ds-worker.args = ["mcp"]',
      "",
    ].join("\n"), { mode: 0o600 });
    const ioDotUnlink = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp", "--unlink"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome, env: { HOME: home }, isTTY: false,
      stdout: ioDotUnlink.stdout as unknown as NodeJS.WritableStream,
      stderr: ioDotUnlink.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    assert.equal(readFileSync(codexConfig, "utf8"), '[mcp_servers]\nother.command = "/keep"\n');
  }));

test("connect list displays Codex MCP status (not configured / configured / error) and --mcp rejects non-codex targets", () =>
  withEnv(async ({ root, home, xdg, skill, connect }) => {
    const codexHome = join(root, "codex-list");
    const codexConfig = join(codexHome, "config.toml");

    const ioBefore = captureStreams();
    assert.equal(await connect.runConnect(["list"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome, env: { HOME: home }, isTTY: false,
      stdout: ioBefore.stdout as unknown as NodeJS.WritableStream,
      stderr: ioBefore.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    assert.match(ioBefore.stdout.text(), /Core \(Big-3 default/);
    assert.match(ioBefore.stdout.text(), /Optional \(extra tools\)/);
    assert.ok(ioBefore.stdout.text().includes(`codex mcp: not configured (${codexConfig})`));

    // Configure via CODEX_HOME env var.
    const ioSet = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home, xdgConfigHome: xdg, skillDir: skill, env: { HOME: home, CODEX_HOME: codexHome }, isTTY: false,
      stdout: ioSet.stdout as unknown as NodeJS.WritableStream,
      stderr: ioSet.stderr as unknown as NodeJS.WritableStream,
    }), 0);

    const ioAfter = captureStreams();
    assert.equal(await connect.runConnect(["list"], {
      home, xdgConfigHome: xdg, skillDir: skill, env: { HOME: home, CODEX_HOME: codexHome }, isTTY: false,
      stdout: ioAfter.stdout as unknown as NodeJS.WritableStream,
      stderr: ioAfter.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    assert.ok(ioAfter.stdout.text().includes(`codex mcp: configured (${codexConfig})`));

    // Error status in list when config.toml has duplicate sections.
    writeFileSync(codexConfig, '[mcp_servers.ds-worker]\ncommand = "a"\n\n[mcp_servers."ds-worker"]\ncommand = "b"\n', { mode: 0o600 });
    const ioErr = captureStreams();
    assert.equal(await connect.runConnect(["list"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome, env: { HOME: home }, isTTY: false,
      stdout: ioErr.stdout as unknown as NodeJS.WritableStream,
      stderr: ioErr.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    assert.match(ioErr.stdout.text(), /codex mcp: error \(.*duplicate/);

    // Reject --mcp with non-codex tools, groups, list, or bare --mcp (even on TTY).
    const invalidArgvs: string[][] = [
      ["claude", "--mcp"],
      ["all", "--mcp"],
      ["core", "--mcp"],
      ["--mcp"],
      ["--mcp", "--unlink"],
      ["codex", "claude", "--mcp"],
      ["list", "--mcp"],
    ];
    for (const argv of invalidArgvs) {
      const ioBad = captureStreams();
      assert.equal(await connect.runConnect(argv, {
        home, xdgConfigHome: xdg, skillDir: skill, codexHome, env: { HOME: home }, isTTY: true,
        stdout: ioBad.stdout as unknown as NodeJS.WritableStream,
        stderr: ioBad.stderr as unknown as NodeJS.WritableStream,
      }), 2, `should reject argv: ${argv.join(" ")}`);
      assert.match(ioBad.stderr.text(), /--mcp is only supported with 'codex'/);
    }
  }));

test("connect codex --mcp edge cases: both-quoted header, CRLF unlink, >2 MiB refusal, real skill dir kept, bad DS_CONFIG fallback", () =>
  withEnv(async ({ root, home, xdg, skill, connect }) => {
    const cmd = join(root, "bin", "ds-worker");

    // 1. Both-quoted ["mcp_servers"."ds-worker"] + CRLF unlink preserves CRLF.
    const c1 = join(root, "edge-1");
    mkdirSync(c1, { recursive: true, mode: 0o700 });
    writeFileSync(join(c1, "config.toml"), [
      'model = "o3"',
      "",
      '["mcp_servers"."ds-worker"]',
      'command = "/old"',
      "",
      "[mcp_servers.other]",
      'command = "/other"',
      "",
    ].join("\r\n"), { mode: 0o600 });
    const ioUnCrlf = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp", "--unlink"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome: c1, env: { HOME: home }, isTTY: false,
      stdout: ioUnCrlf.stdout as unknown as NodeJS.WritableStream,
      stderr: ioUnCrlf.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    assert.equal(readFileSync(join(c1, "config.toml"), "utf8"), 'model = "o3"\r\n\r\n[mcp_servers.other]\r\ncommand = "/other"\r\n');

    // 2. Oversized config.toml (> 2 MiB) refused with exit 2 and left untouched.
    const c2 = join(root, "edge-2");
    mkdirSync(c2, { recursive: true, mode: 0o700 });
    const huge = `# ${"a".repeat(2 * 1024 * 1024 + 1024)}\n`;
    writeFileSync(join(c2, "config.toml"), huge, { mode: 0o600 });
    const ioHuge = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome: c2, commandPath: cmd, env: { HOME: home }, isTTY: false,
      stdout: ioHuge.stdout as unknown as NodeJS.WritableStream,
      stderr: ioHuge.stderr as unknown as NodeJS.WritableStream,
    }), 2);
    assert.match(ioHuge.stderr.text(), /2 MiB/);
    assert.equal(statSync(join(c2, "config.toml")).size, Buffer.byteLength(huge));

    // 3. Real directory at ~/.codex/skills/worker is kept while config.toml is still configured,
    //    and a DS_CONFIG with security error (0644 direct key) does not crash or leak secrets.
    const codexSkillDir = join(home, ".codex", "skills", "worker");
    mkdirSync(codexSkillDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(codexSkillDir, "SKILL.md"), "custom-codex-skill\n");

    const badCfgDir = join(root, "bad-cfg");
    const badCfgFile = join(badCfgDir, "config");
    mkdirSync(badCfgDir, { recursive: true, mode: 0o700 });
    const leakedSecret = "fw_live_MUST_NOT_LEAK_FROM_BAD_CFG";
    writeFileSync(badCfgFile, `DS_API_KEY=${leakedSecret}\nDS_API_KEY_ENV=IGNORED_FROM_ERR_SNAP\n`, { mode: 0o644 });
    chmodSync(badCfgFile, 0o644);
    if (process.platform === "win32") {
      spawnSync("icacls.exe", [badCfgFile, "/grant", "*S-1-1-0:(R)"], { encoding: "utf8", windowsHide: true });
    }

    const c3 = join(root, "edge-3");
    const ioKept = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home,
      xdgConfigHome: xdg,
      skillDir: skill,
      codexHome: c3,
      configPath: badCfgFile,
      commandPath: cmd,
      env: { HOME: home, DS_API_KEY_ENV: "FROM_ENV_API_KEY" },
      isTTY: false,
      stdout: ioKept.stdout as unknown as NodeJS.WritableStream,
      stderr: ioKept.stderr as unknown as NodeJS.WritableStream,
    }), 0);
    assert.match(ioKept.stdout.text(), /KEPT\s+codex/);
    assert.equal(readFileSync(join(codexSkillDir, "SKILL.md"), "utf8"), "custom-codex-skill\n");
    const cfg3 = readFileSync(join(c3, "config.toml"), "utf8");
    assert.ok(cfg3.includes('"FROM_ENV_API_KEY"'));
    assert.equal(cfg3.includes("IGNORED_FROM_ERR_SNAP"), false);
    assert.equal(cfg3.includes(leakedSecret), false);
  }));

test("connect codex --mcp refuses inline/non-table/array mcp_servers on upsert (while unlink/list stay clean) and refuses DS_CONFIG overlapping ~/.pi", () =>
  withEnv(async ({ root, home, xdg, skill, connect }) => {
    const cmd = join(root, "bin", "ds-worker");

    // 1. Inline mcp_servers without ds-worker, non-table mcp_servers, and [[mcp_servers]] array table:
    //    upsert MUST refuse (exit 2, file untouched, no backup, no skill mutated);
    //    unlink MUST cleanly skip (exit 0, untouched);
    //    list MUST report "not configured" (exit 0).
    const upsertOnlyRefusals: Array<{ name: string; content: string; pattern: RegExp }> = [
      {
        name: "empty inline mcp_servers = {}",
        content: "mcp_servers = {}\n",
        pattern: /defines 'mcp_servers' as an inline value/,
      },
      {
        name: "inline mcp_servers without ds-worker",
        content: 'mcp_servers = { other = { command = "/usr/bin/other" } }\n',
        pattern: /defines 'mcp_servers' as an inline value/,
      },
      {
        name: "non-table mcp_servers scalar",
        content: 'mcp_servers = "invalid"\n',
        pattern: /defines 'mcp_servers' as an inline value/,
      },
      {
        name: "array table [[mcp_servers]]",
        content: '[[mcp_servers]]\ncommand = "/usr/bin/other"\n',
        pattern: /defines \[\[mcp_servers\]\] as an array table/,
      },
    ];

    for (let i = 0; i < upsertOnlyRefusals.length; i += 1) {
      const c = upsertOnlyRefusals[i]!;
      const codexHome = join(root, `inline-refuse-${i}`);
      const codexConfig = join(codexHome, "config.toml");
      mkdirSync(codexHome, { recursive: true, mode: 0o700 });
      writeFileSync(codexConfig, c.content, { mode: 0o600 });

      const ioUp = captureStreams();
      assert.equal(await connect.runConnect(["codex", "--mcp"], {
        home, xdgConfigHome: xdg, skillDir: skill, codexHome, commandPath: cmd, env: { HOME: home }, isTTY: false,
        stdout: ioUp.stdout as unknown as NodeJS.WritableStream,
        stderr: ioUp.stderr as unknown as NodeJS.WritableStream,
      }), 2, `upsert must refuse: ${c.name}`);
      assert.match(ioUp.stderr.text(), c.pattern, `upsert stderr for ${c.name}`);
      assert.equal(readFileSync(codexConfig, "utf8"), c.content, `file untouched for ${c.name}`);
      assert.equal(readdirSync(codexHome).filter((f) => f.startsWith("config.toml.bak.")).length, 0);
      assert.equal(lstatSync(join(home, ".codex", "skills", "worker"), { throwIfNoEntry: false }), undefined);

      const ioUn = captureStreams();
      assert.equal(await connect.runConnect(["codex", "--mcp", "--unlink"], {
        home, xdgConfigHome: xdg, skillDir: skill, codexHome, env: { HOME: home }, isTTY: false,
        stdout: ioUn.stdout as unknown as NodeJS.WritableStream,
        stderr: ioUn.stderr as unknown as NodeJS.WritableStream,
      }), 0, `unlink must skip cleanly: ${c.name}`);
      assert.match(ioUn.stdout.text(), /^skip\s+codex mcp/m);
      assert.equal(readFileSync(codexConfig, "utf8"), c.content);

      const ioList = captureStreams();
      assert.equal(await connect.runConnect(["list"], {
        home, xdgConfigHome: xdg, skillDir: skill, codexHome, env: { HOME: home }, isTTY: false,
        stdout: ioList.stdout as unknown as NodeJS.WritableStream,
        stderr: ioList.stderr as unknown as NodeJS.WritableStream,
      }), 0, `list must succeed: ${c.name}`);
      assert.ok(ioList.stdout.text().includes(`codex mcp: not configured (${codexConfig})`));
    }

    // 2. DS_CONFIG overlapping ~/.pi (via env.DS_CONFIG, opts.configPath, or XDG_CONFIG_HOME)
    //    must be refused with exit 2 BEFORE reading config or mutating skill/config.toml.
    const piCfgHome = join(root, "pi-cfg-codex");
    const piCases: Array<{ name: string; opts: Partial<Connect.ConnectOptions> }> = [
      { name: "env.DS_CONFIG in ~/.pi", opts: { env: { HOME: home, DS_CONFIG: join(home, ".pi", "config") } } },
      { name: "opts.configPath in ~/.pi", opts: { configPath: join(home, ".pi", "config"), env: { HOME: home } } },
      { name: "xdgConfigHome in ~/.pi", opts: { xdgConfigHome: join(home, ".pi"), env: { HOME: home } } },
    ];
    for (const pc of piCases) {
      const ioPi = captureStreams();
      assert.equal(await connect.runConnect(["codex", "--mcp"], {
        home,
        xdgConfigHome: xdg,
        skillDir: skill,
        codexHome: piCfgHome,
        commandPath: cmd,
        isTTY: false,
        stdout: ioPi.stdout as unknown as NodeJS.WritableStream,
        stderr: ioPi.stderr as unknown as NodeJS.WritableStream,
        ...pc.opts,
      }), 2, `must refuse ${pc.name}`);
      assert.match(ioPi.stderr.text(), /overlaps ~\/\.pi/, `stderr for ${pc.name}`);
      assert.equal(lstatSync(join(piCfgHome, "config.toml"), { throwIfNoEntry: false }), undefined);
      assert.equal(lstatSync(join(home, ".codex", "skills", "worker"), { throwIfNoEntry: false }), undefined);
    }
  }));

test("connect #4: skips secret-like *_API_KEY_ENV values from DS_CONFIG and env while preserving COMMAND_CODE_API_KEY", () =>
  withEnv(async ({ root, home, xdg, skill, connect }) => {
    const codexHome = join(root, "codex-secret-filter");
    const dsConfigDir = join(root, "ds-cfg");
    const dsConfigFile = join(dsConfigDir, "config");
    mkdirSync(dsConfigDir, { recursive: true, mode: 0o700 });

    const leakedCandidates = [
      "fw_3Zabcd1234567890",
      "sk_live_1234567890abcdef",
      "ghp_1234567890abcdef1234",
      "hf_1234567890abcdef1234",
      "AIzaSyD1234567890abcdef",
    ];
    writeFileSync(dsConfigFile, [
      "DS_API_KEY_ENV=fw_3Zabcd1234567890",
      "DS_CRITIC_API_KEY_ENV=COMMAND_CODE_API_KEY",
      "DS_WORKER_API_KEY_ENV=sk_live_1234567890abcdef",
      "DS_REVIEWER_API_KEY_ENV=FIREWORKS_API_KEY",
      "DS_EXPLORER_API_KEY_ENV=ghp_1234567890abcdef1234",
      "",
    ].join("\n"), { mode: 0o600 });

    const env: NodeJS.ProcessEnv = {
      HOME: home,
      DS_CONFIG: dsConfigFile,
      DS_DIRECT_API_KEY_ENV: "hf_1234567890abcdef1234",
      DS_API_KEY_ENV: "AIzaSyD1234567890abcdef",
    };

    const io = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home,
      xdgConfigHome: xdg,
      skillDir: skill,
      codexHome,
      configPath: dsConfigFile,
      env,
      isTTY: false,
      stdout: io.stdout as unknown as NodeJS.WritableStream,
      stderr: io.stderr as unknown as NodeJS.WritableStream,
    }), 0, io.stderr.text());

    const tomlText = readFileSync(join(codexHome, "config.toml"), "utf8");
    const match = /^env_vars = \[(.+)\]$/m.exec(tomlText);
    assert.ok(match);
    const parsed = JSON.parse(`[${match[1]}]`) as string[];
    assert.ok(parsed.includes("COMMAND_CODE_API_KEY"));
    assert.ok(parsed.includes("FIREWORKS_API_KEY"));
    for (const secret of leakedCandidates) {
      assert.equal(tomlText.includes(secret), false, `secret-like value must never be copied into config.toml: ${secret}`);
    }
  }));

test("connect #13: inlineTableHasKey parses 4/5/7/8-quote TOML 1.0 multiline basic and literal strings (verified with python tomllib)", () =>
  withEnv(async ({ root, home, connect }) => {
    const withDsWorker: Array<{ name: string; toml: string }> = [
      { name: '4-quote basic """hi""""', toml: 'mcp_servers = { a = """hi"""", ds-worker = { command = "x" } }\n' },
      { name: '5-quote basic """hi"""""', toml: 'mcp_servers = { a = """hi""""", ds-worker = { command = "x" } }\n' },
      { name: '7-quote basic """""""', toml: 'mcp_servers = { a = """"""" , ds-worker = { command = "x" } }\n' },
      { name: '8-quote basic """"""""', toml: 'mcp_servers = { a = """""""" , ds-worker = { command = "x" } }\n' },
      { name: "4-quote literal '''hi''''", toml: "mcp_servers = { a = '''hi'''', ds-worker = { command = \"x\" } }\n" },
      { name: "5-quote literal '''hi'''''", toml: "mcp_servers = { a = '''hi''''', ds-worker = { command = \"x\" } }\n" },
      { name: "7-quote literal '''''''", toml: "mcp_servers = { a = ''''''' , ds-worker = { command = \"x\" } }\n" },
      { name: "8-quote literal ''''''''", toml: "mcp_servers = { a = '''''''' , ds-worker = { command = \"x\" } }\n" },
    ];
    const withoutDsWorker: Array<{ name: string; toml: string }> = [
      { name: '4-quote basic without ds-worker', toml: 'mcp_servers = { a = """hi"""", other = { command = "x" } }\n' },
      { name: "7-quote literal without ds-worker", toml: "mcp_servers = { a = ''''''' , other = { command = \"x\" } }\n" },
    ];

    const hasPythonTomllib = spawnSync("python3", ["-c", "import tomllib"], { encoding: "utf8" }).status === 0;
    const assertTomlValid = (label: string, content: string): void => {
      if (!hasPythonTomllib) return;
      const py = spawnSync(
        "python3",
        ["-c", "import sys, tomllib; tomllib.loads(sys.stdin.read())"],
        { input: content, encoding: "utf8" },
      );
      assert.equal(py.status, 0, `python tomllib rejected ${label}: ${py.stderr}`);
    };

    for (let i = 0; i < withDsWorker.length; i += 1) {
      const c = withDsWorker[i]!;
      assertTomlValid(c.name, c.toml);
      assert.throws(
        () => connect.updateCodexMcpToml(c.toml, { mode: "remove" }),
        /ambiguous inline mcp_servers/,
        `remove must detect ds-worker in ${c.name}`,
      );
      assert.throws(
        () => connect.updateCodexMcpToml(c.toml, { mode: "upsert", commandPath: "/bin/ds-worker", envVars: [] }),
        /ambiguous inline mcp_servers/,
        `upsert must detect ds-worker in ${c.name}`,
      );
      const codexHome = join(root, `ml-with-${i}`);
      mkdirSync(codexHome, { recursive: true, mode: 0o700 });
      writeFileSync(join(codexHome, "config.toml"), c.toml, { mode: 0o600 });
      const status = connect.getCodexMcpStatus({ home, codexHome, env: { HOME: home } });
      assert.equal(status.state, "error", `getCodexMcpStatus must not miss ds-worker in ${c.name}`);
      if (status.state === "error") {
        assert.match(status.reason, /ambiguous inline mcp_servers/);
      }
    }

    for (let i = 0; i < withoutDsWorker.length; i += 1) {
      const c = withoutDsWorker[i]!;
      assertTomlValid(c.name, c.toml);
      const res = connect.updateCodexMcpToml(c.toml, { mode: "remove" });
      assert.equal(res.existed, false, c.name);
      assert.equal(res.changed, false, c.name);
      const codexHome = join(root, `ml-without-${i}`);
      mkdirSync(codexHome, { recursive: true, mode: 0o700 });
      writeFileSync(join(codexHome, "config.toml"), c.toml, { mode: 0o600 });
      const status = connect.getCodexMcpStatus({ home, codexHome, env: { HOME: home } });
      assert.equal(status.state, "not configured", c.name);
    }

    // Verify generated upsert TOML parses cleanly under Python tomllib.
    const generated = connect.updateCodexMcpToml('model = "o3"\n', {
      mode: "upsert",
      commandPath: "/usr/local/bin/ds-worker",
      envVars: ["DS_CONFIG", "COMMAND_CODE_API_KEY"],
    });
    assertTomlValid("generated upsert TOML", generated.text);
  }));

test("connect #28: refuses inline env = { ... } inside [mcp_servers.ds-worker] cleanly without wiping user env config", () =>
  withEnv(async ({ root, home, xdg, skill, connect }) => {
    const cases: Array<{ name: string; content: string }> = [
      {
        name: "inline env = { ... } inside [mcp_servers.ds-worker]",
        content: [
          "[mcp_servers.ds-worker]",
          'command = "/old/ds-worker"',
          'args = ["mcp"]',
          'env = { CUSTOM_FLAG = "1", FOO = "bar" }',
          "",
        ].join("\n"),
      },
      {
        name: "dotted mcp_servers.ds-worker.env = { ... }",
        content: [
          'mcp_servers.ds-worker.command = "/old/ds-worker"',
          'mcp_servers.ds-worker.env = { FOO = "bar" }',
          "",
        ].join("\n"),
      },
      {
        name: "whole inline mcp_servers.ds-worker = { ..., env = { ... } }",
        content: 'mcp_servers.ds-worker = { command = "/old/ds-worker", env = { FOO = "bar" } }\n',
      },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i]!;
      const codexHome = join(root, `inline-env-${i}`);
      const codexConfig = join(codexHome, "config.toml");
      mkdirSync(codexHome, { recursive: true, mode: 0o700 });
      writeFileSync(codexConfig, c.content, { mode: 0o600 });

      const ioUp = captureStreams();
      assert.equal(await connect.runConnect(["codex", "--mcp"], {
        home, xdgConfigHome: xdg, skillDir: skill, codexHome, env: { HOME: home }, isTTY: false,
        stdout: ioUp.stdout as unknown as NodeJS.WritableStream,
        stderr: ioUp.stderr as unknown as NodeJS.WritableStream,
      }), 2, `upsert must refuse ${c.name}`);
      assert.match(ioUp.stderr.text(), /unmanaged nested key 'mcp_servers\.ds-worker\.env'/);
      assert.equal(readFileSync(codexConfig, "utf8"), c.content, `config must stay untouched for ${c.name}`);
      assert.equal(readdirSync(codexHome).filter((f) => f.startsWith("config.toml.bak.")).length, 0);

      const ioUn = captureStreams();
      assert.equal(await connect.runConnect(["codex", "--mcp", "--unlink"], {
        home, xdgConfigHome: xdg, skillDir: skill, codexHome, env: { HOME: home }, isTTY: false,
        stdout: ioUn.stdout as unknown as NodeJS.WritableStream,
        stderr: ioUn.stderr as unknown as NodeJS.WritableStream,
      }), 2, `unlink must refuse ${c.name}`);
      assert.equal(readFileSync(codexConfig, "utf8"), c.content, `config must stay untouched on unlink for ${c.name}`);
    }
  }));

test("connect Sol #1: aborts on concurrent TOML edits in both connect and unlink, enforces lock file, and recovers stale locks", { skip: process.platform === "win32" }, () =>
  withEnv(async ({ root, home, xdg, skill, connect }) => {
    const cmd = join(root, "bin", "ds-worker");

    // 1. Race during `connect codex --mcp` right after backup: must abort and preserve concurrent edit.
    const hUp = join(root, "race-up");
    const cfgUp = join(hUp, "config.toml");
    mkdirSync(hUp, { recursive: true, mode: 0o700 });
    writeFileSync(cfgUp, 'model = "old"\n', { mode: 0o600 });
    let upErr = "";
    let upOut = "";
    let injectedUp = false;
    const rcUp = await connect.runConnect(["codex", "--mcp"], {
      home,
      xdgConfigHome: xdg,
      skillDir: skill,
      codexHome: hUp,
      commandPath: cmd,
      env: { HOME: home },
      isTTY: false,
      stdout: {
        write: (s: string) => {
          upOut += s;
          if (!injectedUp && s.includes("backed up ")) {
            injectedUp = true;
            writeFileSync(cfgUp, 'model = "concurrent"\n', { mode: 0o600 });
          }
        },
      } as unknown as NodeJS.WritableStream,
      stderr: { write: (s: string) => { upErr += s; } } as unknown as NodeJS.WritableStream,
    });
    assert.equal(injectedUp, true, "test hook should fire on backup");
    assert.equal(rcUp, 2, `expected conflict exit 2, stdout=${upOut} stderr=${upErr}`);
    assert.match(upErr, /modified concurrently/i);
    assert.equal(readFileSync(cfgUp, "utf8"), 'model = "concurrent"\n');
    assert.equal(lstatSync(`${cfgUp}.lock`, { throwIfNoEntry: false }), undefined, "lock file must be released");
    assert.equal(readdirSync(hUp).filter((f) => f.startsWith(".config.toml.tmp-")).length, 0, "temp file must be cleaned up");

    // 2. Race during `connect codex --mcp --unlink` right after backup: must abort and preserve concurrent edit.
    const hUn = join(root, "race-un");
    const cfgUn = join(hUn, "config.toml");
    mkdirSync(hUn, { recursive: true, mode: 0o700 });
    writeFileSync(cfgUn, [
      'model = "old"',
      "",
      "[mcp_servers.ds-worker]",
      `command = ${JSON.stringify(cmd)}`,
      'args = ["mcp"]',
      "",
    ].join("\n"), { mode: 0o600 });
    const concurrentUnContent = [
      'model = "concurrent"',
      "",
      "[mcp_servers.ds-worker]",
      `command = ${JSON.stringify(cmd)}`,
      'args = ["mcp"]',
      "",
    ].join("\n");
    let unErr = "";
    let injectedUn = false;
    const rcUn = await connect.runConnect(["codex", "--mcp", "--unlink"], {
      home,
      xdgConfigHome: xdg,
      skillDir: skill,
      codexHome: hUn,
      env: { HOME: home },
      isTTY: false,
      stdout: {
        write: (s: string) => {
          if (!injectedUn && s.includes("backed up ")) {
            injectedUn = true;
            writeFileSync(cfgUn, concurrentUnContent, { mode: 0o600 });
          }
        },
      } as unknown as NodeJS.WritableStream,
      stderr: { write: (s: string) => { unErr += s; } } as unknown as NodeJS.WritableStream,
    });
    assert.equal(injectedUn, true);
    assert.equal(rcUn, 2);
    assert.match(unErr, /modified concurrently/i);
    assert.equal(readFileSync(cfgUn, "utf8"), concurrentUnContent);
    assert.equal(lstatSync(`${cfgUn}.lock`, { throwIfNoEntry: false }), undefined, "lock file must be released on unlink conflict");
    assert.equal(readdirSync(hUn).filter((f) => f.startsWith(".config.toml.tmp-")).length, 0, "temp file must be cleaned up");

    // 3. Same-length & same-mtime concurrent edit is still caught by sha256 verification.
    const hHash = join(root, "race-hash");
    const cfgHash = join(hHash, "config.toml");
    mkdirSync(hHash, { recursive: true, mode: 0o700 });
    writeFileSync(cfgHash, 'model = "old1"\n', { mode: 0o600 });
    const origSt = statSync(cfgHash);
    let hashErr = "";
    let injectedHash = false;
    const rcHash = await connect.runConnect(["codex", "--mcp"], {
      home,
      xdgConfigHome: xdg,
      skillDir: skill,
      codexHome: hHash,
      commandPath: cmd,
      env: { HOME: home },
      isTTY: false,
      stdout: {
        write: (s: string) => {
          if (!injectedHash && s.includes("backed up ")) {
            injectedHash = true;
            writeFileSync(cfgHash, 'model = "new2"\n', { mode: 0o600 });
            utimesSync(cfgHash, origSt.atime, origSt.mtime);
          }
        },
      } as unknown as NodeJS.WritableStream,
      stderr: { write: (s: string) => { hashErr += s; } } as unknown as NodeJS.WritableStream,
    });
    assert.equal(injectedHash, true);
    assert.equal(rcHash, 2);
    assert.match(hashErr, /modified concurrently/i);
    assert.equal(readFileSync(cfgHash, "utf8"), 'model = "new2"\n');

    // 4. Absent file that concurrently appears before publication must NOT be overwritten.
    const hAppear = join(root, "race-appear");
    const cfgAppear = join(hAppear, "config.toml");
    let appearErr = "";
    let injectedAppear = false;
    const rcAppear = await connect.runConnect(["codex", "--mcp"], {
      home,
      xdgConfigHome: xdg,
      skillDir: skill,
      codexHome: hAppear,
      commandPath: cmd,
      env: { HOME: home },
      isTTY: false,
      stdout: {
        write: (s: string) => {
          if (!injectedAppear && /linked\s+codex|already linked/.test(s)) {
            injectedAppear = true;
            writeFileSync(cfgAppear, 'model = "appeared-concurrently"\n', { mode: 0o600 });
          }
        },
      } as unknown as NodeJS.WritableStream,
      stderr: { write: (s: string) => { appearErr += s; } } as unknown as NodeJS.WritableStream,
    });
    assert.equal(injectedAppear, true);
    assert.equal(rcAppear, 2);
    assert.match(appearErr, /modified concurrently/i);
    assert.equal(readFileSync(cfgAppear, "utf8"), 'model = "appeared-concurrently"\n');
    assert.equal(lstatSync(`${cfgAppear}.lock`, { throwIfNoEntry: false }), undefined);

    // 5. Exclusive lock enforcement & stale lock recovery.
    const hLock = join(root, "lock-home");
    const cfgLock = join(hLock, "config.toml");
    const lockFile = `${cfgLock}.lock`;
    mkdirSync(hLock, { recursive: true, mode: 0o700 });
    writeFileSync(cfgLock, 'model = "o3"\n', { mode: 0o600 });

    // 5a. Live PID lock (even backdated > 60s) must NOT be broken.
    const oldTime = new Date(Date.now() - 120_000);
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, createdAtMs: Date.now() - 120_000 }), { mode: 0o600 });
    utimesSync(lockFile, oldTime, oldTime);
    const ioLive = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome: hLock, commandPath: cmd, env: { HOME: home }, isTTY: false,
      stdout: ioLive.stdout as unknown as NodeJS.WritableStream,
      stderr: ioLive.stderr as unknown as NodeJS.WritableStream,
    }), 2);
    assert.match(ioLive.stderr.text(), /leftover lock|concurrent Codex config update/i);
    assert.equal(readFileSync(cfgLock, "utf8"), 'model = "o3"\n');
    assert.ok(lstatSync(lockFile, { throwIfNoEntry: false })?.isFile(), "live lock must stay intact");

    // 5b. Fresh empty lock (< 60s) must NOT be broken.
    writeFileSync(lockFile, "", { mode: 0o600 });
    const ioFresh = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome: hLock, commandPath: cmd, env: { HOME: home }, isTTY: false,
      stdout: ioFresh.stdout as unknown as NodeJS.WritableStream,
      stderr: ioFresh.stderr as unknown as NodeJS.WritableStream,
    }), 2);
    assert.match(ioFresh.stderr.text(), /leftover lock|concurrent Codex config update/i);
    rmSync(lockFile, { force: true });

    // 5c. Symlinked lock must NEVER be followed or broken.
    const victimLock = join(root, "victim-lock");
    writeFileSync(victimLock, "do-not-touch\n", { mode: 0o600 });
    symlinkSync(victimLock, lockFile);
    const ioSymLock = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome: hLock, commandPath: cmd, env: { HOME: home }, isTTY: false,
      stdout: ioSymLock.stdout as unknown as NodeJS.WritableStream,
      stderr: ioSymLock.stderr as unknown as NodeJS.WritableStream,
    }), 2);
    assert.equal(readFileSync(victimLock, "utf8"), "do-not-touch\n");
    rmSync(lockFile, { force: true });

    // 5d. Dead PID lock recovers cleanly on connect, and lock file is removed afterward.
    writeFileSync(lockFile, JSON.stringify({ pid: 999_999_999, createdAtMs: Date.now() }), { mode: 0o600 });
    const ioDead = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome: hLock, commandPath: cmd, env: { HOME: home }, isTTY: false,
      stdout: ioDead.stdout as unknown as NodeJS.WritableStream,
      stderr: ioDead.stderr as unknown as NodeJS.WritableStream,
    }), 0, ioDead.stderr.text());
    assert.ok(readFileSync(cfgLock, "utf8").includes("[mcp_servers.ds-worker]"));
    assert.equal(lstatSync(lockFile, { throwIfNoEntry: false }), undefined);

    // 5e. Old empty lock (> 60s) recovers cleanly on unlink, and lock file is removed afterward.
    writeFileSync(lockFile, "", { mode: 0o600 });
    utimesSync(lockFile, oldTime, oldTime);
    const ioOldUn = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp", "--unlink"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome: hLock, env: { HOME: home }, isTTY: false,
      stdout: ioOldUn.stdout as unknown as NodeJS.WritableStream,
      stderr: ioOldUn.stderr as unknown as NodeJS.WritableStream,
    }), 0, ioOldUn.stderr.text());
    assert.equal(readFileSync(cfgLock, "utf8"), 'model = "o3"\n');
    assert.equal(lstatSync(lockFile, { throwIfNoEntry: false }), undefined);
  }));

test("connect Sol #5: forwards populated mixed-case API_KEY_ENV while still excluding hard secret prefixes and unset secret-like names", () =>
  withEnv(async ({ root, home, xdg, skill, connect }) => {
    const dsConfigDir = join(root, "sol5-cfg");
    const dsConfigFile = join(dsConfigDir, "config");
    mkdirSync(dsConfigDir, { recursive: true, mode: 0o700 });
    writeFileSync(dsConfigFile, [
      "DS_API_KEY_ENV=team_internalApiKey",
      "DS_CRITIC_API_KEY_ENV=team_unsetMixedKey",
      "DS_WORKER_API_KEY_ENV=fw_3Zabcd1234567890",
      "",
    ].join("\n"), { mode: 0o600 });

    const codexHome = join(root, "sol5-codex");
    const io = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home,
      xdgConfigHome: xdg,
      skillDir: skill,
      codexHome,
      configPath: dsConfigFile,
      env: {
        HOME: home,
        DS_CONFIG: dsConfigFile,
        team_internalApiKey: "secret-team-key-value-never-write",
        fw_3Zabcd1234567890: "even-if-populated-must-reject-prefix",
      },
      isTTY: false,
      stdout: io.stdout as unknown as NodeJS.WritableStream,
      stderr: io.stderr as unknown as NodeJS.WritableStream,
    }), 0, io.stderr.text());

    const toml = readFileSync(join(codexHome, "config.toml"), "utf8");
    const m = /^env_vars = \[(.+)\]$/m.exec(toml);
    assert.ok(m);
    const parsed = JSON.parse(`[${m[1]}]`) as string[];
    assert.ok(parsed.includes("team_internalApiKey"), "populated mixed-case env var name must be forwarded");
    assert.equal(parsed.includes("team_unsetMixedKey"), false, "unset mixed-case secret-like name must remain excluded");
    assert.equal(parsed.includes("fw_3Zabcd1234567890"), false, "hard credential prefix must remain excluded even if populated");
    assert.equal(toml.includes("secret-team-key-value-never-write"), false, "secret value must never be written");
  }));

test("connect Sol #2: preserves user-configured keys in [mcp_servers.ds-worker] (enabled, enabled_tools, disabled_tools) on upsert while still refusing env", () =>
  withEnv(async ({ root, home, xdg, skill, connect }) => {
    const cmd = join(root, "bin", "ds-worker");
    const codexHome = join(root, "sol2-codex");
    const codexConfig = join(codexHome, "config.toml");
    mkdirSync(codexHome, { recursive: true, mode: 0o700 });

    const original = [
      'model = "o3"',
      "",
      "[mcp_servers.ds-worker]",
      "# user comment inside ds-worker table",
      "enabled = false",
      'command = "/old/ds-worker"',
      'args = ["old"]',
      'enabled_tools = ["ds_status"]',
      "disabled_tools = [",
      '  "ds_cancel",',
      "]",
      "tool_timeout_sec = 30",
      "",
      "[mcp_servers.other]",
      'command = "/usr/bin/other"',
      "",
    ].join("\n");
    writeFileSync(codexConfig, original, { mode: 0o600 });

    const io1 = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome, commandPath: cmd, env: { HOME: home }, isTTY: false,
      stdout: io1.stdout as unknown as NodeJS.WritableStream,
      stderr: io1.stderr as unknown as NodeJS.WritableStream,
    }), 0, io1.stderr.text());

    const updated = readFileSync(codexConfig, "utf8");
    assert.ok(updated.includes("# user comment inside ds-worker table"));
    assert.match(updated, /^enabled = false$/m);
    assert.match(updated, /^enabled_tools = \["ds_status"\]$/m);
    assert.ok(updated.includes('disabled_tools = [\n  "ds_cancel",\n]'));
    assert.ok(updated.includes(`command = ${JSON.stringify(cmd)}`));
    assert.match(updated, /^args = \["mcp"\]$/m);
    assert.match(updated, /^tool_timeout_sec = 3600$/m);
    assert.match(updated, /^startup_timeout_sec = 15$/m);
    assert.match(updated, /^env_vars = \[/m);
    assert.ok(!updated.includes("/old/ds-worker"));
    assert.ok(updated.includes('[mcp_servers.other]\ncommand = "/usr/bin/other"\n'));

    // Validate with python tomllib if available.
    const hasPy = spawnSync("python3", ["-c", "import tomllib"], { encoding: "utf8" }).status === 0;
    if (hasPy) {
      const py = spawnSync(
        "python3",
        ["-c", "import sys, json, tomllib; d = tomllib.loads(sys.stdin.read()); print(json.dumps(d['mcp_servers']['ds-worker']))"],
        { input: updated, encoding: "utf8" },
      );
      assert.equal(py.status, 0, py.stderr);
      const parsed = JSON.parse(py.stdout) as Record<string, unknown>;
      assert.equal(parsed.enabled, false);
      assert.deepEqual(parsed.enabled_tools, ["ds_status"]);
      assert.deepEqual(parsed.disabled_tools, ["ds_cancel"]);
      assert.equal(parsed.command, cmd);
      assert.deepEqual(parsed.args, ["mcp"]);
      assert.equal(parsed.tool_timeout_sec, 3600);
      assert.equal(parsed.startup_timeout_sec, 15);
    }

    // Second run is idempotent (no extra backup, preserves user fields identically).
    const backupsBefore = readdirSync(codexHome).filter((f) => f.startsWith("config.toml.bak.")).length;
    const io2 = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome, commandPath: cmd, env: { HOME: home }, isTTY: false,
      stdout: io2.stdout as unknown as NodeJS.WritableStream,
      stderr: io2.stderr as unknown as NodeJS.WritableStream,
    }), 0, io2.stderr.text());
    assert.match(io2.stdout.text(), /already configured/);
    assert.equal(readdirSync(codexHome).filter((f) => f.startsWith("config.toml.bak.")).length, backupsBefore);
    assert.equal(readFileSync(codexConfig, "utf8"), updated);

    // Dotted keys with user-configured enabled/enabled_tools are also preserved on upsert.
    const dottedHome = join(root, "sol2-dotted");
    const dottedCfg = join(dottedHome, "config.toml");
    mkdirSync(dottedHome, { recursive: true, mode: 0o700 });
    writeFileSync(dottedCfg, [
      "[mcp_servers]",
      'ds-worker.command = "/old"',
      "ds-worker.enabled = false",
      'ds-worker.enabled_tools = ["ds_status"]',
      "",
    ].join("\n"), { mode: 0o600 });
    const ioDot = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome: dottedHome, commandPath: cmd, env: { HOME: home }, isTTY: false,
      stdout: ioDot.stdout as unknown as NodeJS.WritableStream,
      stderr: ioDot.stderr as unknown as NodeJS.WritableStream,
    }), 0, ioDot.stderr.text());
    const dottedOut = readFileSync(dottedCfg, "utf8");
    assert.match(dottedOut, /^enabled = false$/m);
    assert.match(dottedOut, /^enabled_tools = \["ds_status"\]$/m);
    assert.ok(dottedOut.includes(`command = ${JSON.stringify(cmd)}`));

    // Still refuses unmanaged inline env = { ... } even alongside enabled = false.
    const envHome = join(root, "sol2-env-refuse");
    const envCfg = join(envHome, "config.toml");
    mkdirSync(envHome, { recursive: true, mode: 0o700 });
    const envContent = '[mcp_servers.ds-worker]\nenabled = false\nenv = { FOO = "bar" }\n';
    writeFileSync(envCfg, envContent, { mode: 0o600 });
    const ioEnv = captureStreams();
    assert.equal(await connect.runConnect(["codex", "--mcp"], {
      home, xdgConfigHome: xdg, skillDir: skill, codexHome: envHome, commandPath: cmd, env: { HOME: home }, isTTY: false,
      stdout: ioEnv.stdout as unknown as NodeJS.WritableStream,
      stderr: ioEnv.stderr as unknown as NodeJS.WritableStream,
    }), 2);
    assert.match(ioEnv.stderr.text(), /unmanaged nested key 'mcp_servers\.ds-worker\.env'/);
    assert.equal(readFileSync(envCfg, "utf8"), envContent);
  }));

test("connect Carbon #7: linkTool uses atomic rename without stray temp links and handles read-only FS errors cleanly without throwing", { skip: process.platform === "win32" }, () =>
  withEnv(async ({ root, home, xdg, skill, connect }) => {
    // 1. Replacing an existing other symlink leaves zero .link.tmp-* files behind.
    const otherTarget = join(root, "other-skill");
    mkdirSync(otherTarget, { recursive: true });
    const claudeSkillsDir = join(home, ".claude", "skills");
    const claudeDest = join(claudeSkillsDir, "worker");
    mkdirSync(claudeSkillsDir, { recursive: true, mode: 0o700 });
    symlinkSync(otherTarget, claudeDest);

    const resReplace = connect.applyConnectAction(["claude"], false, { home, xdgConfigHome: xdg, skillDir: skill });
    assert.equal(resReplace.ok, true);
    assert.equal(readlinkSync(claudeDest), skill);
    assert.deepEqual(readdirSync(claudeSkillsDir).filter((f) => f.startsWith(".link.tmp-")), []);

    // 2. Read-only parent directory returns structured failure (no uncaught throw, no .link.tmp-* leaked).
    const roSkillsDir = join(home, ".hermes", "skills");
    mkdirSync(roSkillsDir, { recursive: true, mode: 0o700 });
    chmodSync(roSkillsDir, 0o500);
    try {
      const resRo = connect.applyConnectAction(["hermes"], false, { home, xdgConfigHome: xdg, skillDir: skill });
      assert.equal(resRo.ok, false);
      assert.ok(resRo.messages.some((m) => /failed to link hermes/i.test(m) && /permission denied/i.test(m)));
      assert.equal(resRo.messages.some((m) => m.includes(".link.tmp-")), false);

      const ioCli = captureStreams();
      const rc = await connect.runConnect(["hermes"], {
        home, xdgConfigHome: xdg, skillDir: skill, isTTY: false,
        stdout: ioCli.stdout as unknown as NodeJS.WritableStream,
        stderr: ioCli.stderr as unknown as NodeJS.WritableStream,
      });
      assert.equal(rc, 2);
      assert.match(ioCli.stderr.text(), /failed to link hermes.*permission denied/i);
    } finally {
      chmodSync(roSkillsDir, 0o700);
    }
  }));

test("connect P5.8 M11: exclusive symlinkSync on absent destination backs up concurrently created regular file and keeps concurrently created directory", { skip: process.platform === "win32" }, () =>
  withEnv(async ({ root, home, xdg, skill, connect }) => {
    const require = createRequire(import.meta.url);
    const fsCjs = require("node:fs") as typeof import("node:fs");
    const origSymlink = fsCjs.symlinkSync;

    // 1. Concurrent regular file appears after initial absent lstatSync and before symlinkSync(skill, dest):
    //    must hit EEXIST, re-lstat, back up the regular file without data loss, and then link cleanly.
    const claudeDest = join(home, ".claude", "skills", "worker");
    let injectedFile = false;
    fsCjs.symlinkSync = ((target, path, type) => {
      if (!injectedFile && String(path) === claudeDest) {
        injectedFile = true;
        writeFileSync(claudeDest, "precious-concurrent-file-content\n", { mode: 0o600 });
      }
      return origSymlink(target, path, type);
    }) as typeof origSymlink;
    syncBuiltinESMExports();
    try {
      const resFile = connect.applyConnectAction(["claude"], false, { home, xdgConfigHome: xdg, skillDir: skill });
      assert.equal(injectedFile, true, "test hook must observe direct symlinkSync(target, dest)");
      assert.equal(resFile.ok, true, resFile.messages.join("; "));
      assert.equal(readlinkSync(claudeDest), skill);
      const backups = readdirSync(join(home, ".claude", "skills")).filter((f) => f.startsWith("worker.bak."));
      assert.equal(backups.length, 1, `expected backup file, got ${JSON.stringify(backups)}`);
      assert.equal(
        readFileSync(join(home, ".claude", "skills", backups[0]!), "utf8"),
        "precious-concurrent-file-content\n",
      );
      assert.ok(resFile.messages.some((m) => m.includes("backed up ")));
    } finally {
      fsCjs.symlinkSync = origSymlink;
      syncBuiltinESMExports();
    }

    // 2. Concurrent real directory appears before symlinkSync(skill, dest): must return KEPT and preserve dir contents.
    const codexDest = join(home, ".codex", "skills", "worker");
    let injectedDir = false;
    fsCjs.symlinkSync = ((target, path, type) => {
      if (!injectedDir && String(path) === codexDest) {
        injectedDir = true;
        mkdirSync(codexDest, { recursive: true, mode: 0o700 });
        writeFileSync(join(codexDest, "user.txt"), "keep-my-dir\n");
      }
      return origSymlink(target, path, type);
    }) as typeof origSymlink;
    syncBuiltinESMExports();
    try {
      const resDir = connect.applyConnectAction(["codex"], false, { home, xdgConfigHome: xdg, skillDir: skill });
      assert.equal(injectedDir, true);
      assert.equal(resDir.ok, true, resDir.messages.join("; "));
      assert.ok(resDir.messages.some((m) => m.includes("KEPT")));
      assert.equal(lstatSync(codexDest).isDirectory(), true);
      assert.equal(readFileSync(join(codexDest, "user.txt"), "utf8"), "keep-my-dir\n");
    } finally {
      fsCjs.symlinkSync = origSymlink;
      syncBuiltinESMExports();
    }

    // 3. Concurrent already-valid symlink appears before symlinkSync(skill, dest): must report already linked cleanly.
    const geminiDest = join(home, ".gemini", "skills", "worker");
    let injectedLink = false;
    fsCjs.symlinkSync = ((target, path, type) => {
      if (!injectedLink && String(path) === geminiDest) {
        injectedLink = true;
        origSymlink(skill, geminiDest);
      }
      return origSymlink(target, path, type);
    }) as typeof origSymlink;
    syncBuiltinESMExports();
    try {
      const resLink = connect.applyConnectAction(["gemini"], false, { home, xdgConfigHome: xdg, skillDir: skill });
      assert.equal(injectedLink, true);
      assert.equal(resLink.ok, true, resLink.messages.join("; "));
      assert.ok(resLink.messages.some((m) => m.includes("already linked")));
      assert.equal(readlinkSync(geminiDest), skill);
      assert.deepEqual(readdirSync(join(home, ".gemini", "skills")).filter((f) => f.startsWith(".link.tmp-")), []);
    } finally {
      fsCjs.symlinkSync = origSymlink;
      syncBuiltinESMExports();
    }
  }));

test("connect P5.9 H4: atomic move-to-backup preserves concurrent regular file edits and foreign-symlink replacement never clobbers concurrent regular file", { skip: process.platform === "win32" }, () =>
  withEnv(async ({ root, home, xdg, skill, connect }) => {
    const require = createRequire(import.meta.url);
    const fsCjs = require("node:fs") as typeof import("node:fs");
    const origSymlink = fsCjs.symlinkSync;
    const origRename = fsCjs.renameSync;

    // 1. Existing regular file v1 replaced by editor-v2 right before renameSync(dest, backupPath) -> backup preserves editor-v2
    const claudeDir = join(home, ".claude", "skills");
    const claudeDest = join(claudeDir, "worker");
    mkdirSync(claudeDir, { recursive: true, mode: 0o700 });
    writeFileSync(claudeDest, "v1\n", { mode: 0o600 });
    let injectedV2 = false;
    fsCjs.renameSync = ((from, to) => {
      if (!injectedV2 && String(from) === claudeDest && String(to).includes(".bak.")) {
        injectedV2 = true;
        writeFileSync(claudeDest, "editor-v2\n", { mode: 0o600 });
      }
      return origRename(from, to);
    }) as typeof origRename;
    syncBuiltinESMExports();
    try {
      const res = connect.applyConnectAction(["claude"], false, { home, xdgConfigHome: xdg, skillDir: skill });
      assert.equal(injectedV2, true);
      assert.equal(res.ok, true, res.messages.join("; "));
      assert.equal(readlinkSync(claudeDest), skill);
      const baks = readdirSync(claudeDir).filter((f) => f.startsWith("worker.bak."));
      assert.equal(baks.length, 1);
      assert.equal(readFileSync(join(claudeDir, baks[0]!), "utf8"), "editor-v2\n");
    } finally {
      fsCjs.renameSync = origRename;
      syncBuiltinESMExports();
    }

    // 2. Foreign symlink replaced by concurrent regular file right before exclusive symlinkSync(skill, dest) -> aborts without clobbering!
    const codexDir = join(home, ".codex", "skills");
    const codexDest = join(codexDir, "worker");
    mkdirSync(codexDir, { recursive: true, mode: 0o700 });
    const otherTarget = join(root, "foreign-target");
    mkdirSync(otherTarget, { recursive: true });
    symlinkSync(otherTarget, codexDest);
    let injectedReg = false;
    fsCjs.symlinkSync = ((target, path, type) => {
      if (!injectedReg && String(path) === codexDest) {
        injectedReg = true;
        writeFileSync(codexDest, "concurrent-regular-file\n", { mode: 0o600 });
      }
      return origSymlink(target, path, type);
    }) as typeof origSymlink;
    syncBuiltinESMExports();
    try {
      const res2 = connect.applyConnectAction(["codex"], false, { home, xdgConfigHome: xdg, skillDir: skill });
      assert.equal(injectedReg, true);
      assert.equal(res2.ok, false, "must abort when concurrent regular file appears before symlinkSync");
      assert.equal(lstatSync(codexDest).isFile(), true, "concurrent regular file must NOT be overwritten");
      assert.equal(readFileSync(codexDest, "utf8"), "concurrent-regular-file\n");
    } finally {
      fsCjs.symlinkSync = origSymlink;
      syncBuiltinESMExports();
    }

    // 3. Foreign symlink replaced by regular file before renameSync(dest, aside), then .bak reservation throws ENOSPC:
    //    finally MUST NOT delete the moved regular file (restored to dest or preserved on disk)!
    const origWrite = fsCjs.writeFileSync;
    const agyDir = join(home, ".gemini", "config", "skills");
    const agyDest = join(agyDir, "worker");
    mkdirSync(agyDir, { recursive: true, mode: 0o700 });
    symlinkSync(otherTarget, agyDest);
    let swappedToReg = false;
    let threwEnospc = false;
    fsCjs.renameSync = ((from, to) => {
      if (!swappedToReg && String(from) === agyDest && String(to).includes(".link.aside-")) {
        swappedToReg = true;
        fsCjs.unlinkSync(agyDest);
        origWrite(agyDest, "precious-under-enospc\n", { mode: 0o600 });
      }
      return origRename(from, to);
    }) as typeof origRename;
    fsCjs.writeFileSync = ((p, data, opts) => {
      if (swappedToReg && !threwEnospc && String(p).includes("worker.bak.")) {
        threwEnospc = true;
        throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      }
      return origWrite(p, data, opts as never);
    }) as typeof origWrite;
    syncBuiltinESMExports();
    try {
      const res3 = connect.applyConnectAction(["agy"], false, { home, xdgConfigHome: xdg, skillDir: skill });
      assert.equal(swappedToReg, true);
      assert.equal(threwEnospc, true);
      assert.equal(res3.ok, false);
      assert.equal(readFileSync(agyDest, "utf8"), "precious-under-enospc\n", "moved regular file must be restored/preserved on .bak ENOSPC");
    } finally {
      fsCjs.renameSync = origRename;
      fsCjs.writeFileSync = origWrite;
      syncBuiltinESMExports();
    }
  }));

test("FINAL-r15 B3 (R15-M2): unlinkTool leaves foreign symlinks untouched without moving aside", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-connect-r15-"));
  const connect = await import(CONNECT_URL) as typeof Connect;
  try {
    const home = join(dir, "home");
    const xdg = join(dir, "xdg");
    const skill = join(dir, "skill");
    const other = join(dir, "other-skill");
    mkdirSync(skill, { recursive: true });
    mkdirSync(other, { recursive: true });
    const claudeDir = join(home, ".claude", "skills");
    mkdirSync(claudeDir, { recursive: true });
    const dest = join(claudeDir, "worker");
    symlinkSync(other, dest);

    const fsCjs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
    const origRename = fsCjs.renameSync;
    let renamed = false;
    fsCjs.renameSync = ((from: Parameters<typeof origRename>[0], to: Parameters<typeof origRename>[1]) => {
      if (String(from) === dest) renamed = true;
      return origRename(from, to);
    }) as typeof origRename;
    syncBuiltinESMExports();
    try {
      const res = connect.applyConnectAction(["claude"], true, { home, xdgConfigHome: xdg, skillDir: skill });
      assert.equal(res.ok, true);
      assert.equal(renamed, false, "foreign symlink must never be moved aside during --unlink");
      assert.equal(readlinkSync(dest), other);
    } finally {
      fsCjs.renameSync = origRename;
      syncBuiltinESMExports();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FINAL-r16 B7 (Astra M6): unlinkTool returns false on realpath EIO (pre/post-move) and aside unlinkSync EIO", { skip: process.platform === "win32" }, async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ds-connect-r16-")));
  const connect = await import(CONNECT_URL) as typeof Connect;
  const fsCjs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const origRealpath = fsCjs.realpathSync;
  const origUnlink = fsCjs.unlinkSync;
  try {
    const home = join(dir, "home");
    const xdg = join(dir, "xdg");
    const skill = join(dir, "skill");
    mkdirSync(skill, { recursive: true });
    const claudeDir = join(home, ".claude", "skills");
    mkdirSync(claudeDir, { recursive: true });
    const dest = join(claudeDir, "worker");
    symlinkSync(skill, dest);

    // 1. Pre-move realpath EIO must return ok=false (never ok=true / kept)
    const origNative = origRealpath.native;
    const patchNative = (fn: (p: Parameters<typeof origNative>[0]) => string): void => {
      const wrapped = Object.assign(((...a: unknown[]) => (origRealpath as (...x: unknown[]) => string)(...a)) as typeof origRealpath, {
        native: fn as typeof origNative,
      });
      fsCjs.realpathSync = wrapped;
      syncBuiltinESMExports();
    };
    patchNative((p) => {
      if (String(p) === dest) throw Object.assign(new Error("EIO realpath"), { code: "EIO" });
      return origNative(p);
    });
    const r1 = connect.applyConnectAction(["claude"], true, { home, xdgConfigHome: xdg, skillDir: skill });
    assert.equal(r1.ok, false);
    assert.equal(readlinkSync(dest), skill);

    // 2. Post-move aside realpath EIO must restore and return ok=false
    patchNative((p) => {
      if (String(p).includes(".link.aside-")) throw Object.assign(new Error("EIO aside"), { code: "EIO" });
      return origNative(p);
    });
    const r2 = connect.applyConnectAction(["claude"], true, { home, xdgConfigHome: xdg, skillDir: skill });
    assert.equal(r2.ok, false);
    assert.equal(readlinkSync(dest), skill);

    // 3. aside unlinkSync EIO must restore and return ok=false
    fsCjs.realpathSync = origRealpath;
    fsCjs.unlinkSync = ((p: Parameters<typeof origUnlink>[0]) => {
      if (String(p).includes(".link.aside-")) throw Object.assign(new Error("EIO unlink"), { code: "EIO" });
      return origUnlink(p);
    }) as typeof origUnlink;
    syncBuiltinESMExports();
    const r3 = connect.applyConnectAction(["claude"], true, { home, xdgConfigHome: xdg, skillDir: skill });
    assert.equal(r3.ok, false);
    assert.equal(readlinkSync(dest), skill);
  } finally {
    fsCjs.realpathSync = origRealpath;
    fsCjs.unlinkSync = origUnlink;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("win32 native: connect links and unlinks directory junctions unprivileged", { skip: process.platform !== "win32" }, () =>
  withEnv(async ({ home, xdg, skill, connect }) => {
    const dest = join(home, ".claude", "skills", "worker");
    const linked = connect.applyConnectAction(["claude"], false, { home, xdgConfigHome: xdg, skillDir: skill });
    assert.equal(linked.ok, true, linked.messages.join("; "));
    assert.equal(lstatSync(dest).isSymbolicLink(), true);
    assert.equal(linked.statuses.find((s) => s.id === "claude")?.status, "linked");

    const unlinked = connect.applyConnectAction(["claude"], true, { home, xdgConfigHome: xdg, skillDir: skill });
    assert.equal(unlinked.ok, true, unlinked.messages.join("; "));
    assert.equal(lstatSync(dest, { throwIfNoEntry: false }), undefined);
    assert.equal(unlinked.statuses.find((s) => s.id === "claude")?.status, "not linked");
  }));
