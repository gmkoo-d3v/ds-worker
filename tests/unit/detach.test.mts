import "./isolated-env.mts";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer as createPipeServer } from "node:net";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CANCEL_KILL_WAIT_MS,
  DetachRefusalError,
  RESULT_MAX_BYTES,
  STAGED_RESULT_FILENAME,
  STILL_RUNNING_EXIT,
  allocateDetachedRunDir,
  classifyDetachedRunPsArgs,
  inspectDetachedRun,
  isPidAlive,
  isSafeRunId,
  matchesDetachedRunArgs,
  matchesDetachedRunPsArgs,
  parsePsStatAndField,
  readDetachedMeta,
  readDetachedMetaDetailed,
  readOrPromoteFinalizedResult,
  readOrPromoteFinalizedResultDetailed,
  readResultFile,
  readTailNoFollow,
  resolveDetachedRunDir,
  runCancel,
  runStatus,
  serializeBoundedResultJson,
  spawnDetachedRun,
  startProgressHeartbeat,
  verifyDetachedProcessIdentity,
  writeDetachedMetaAtomic,
} from "../../src/detach/detach.mts";
import { lock, readLifecycle, writeLifecycle } from "../../src/apply/apply.mts";
import { readConfigSnapshot } from "../../src/config/config.mts";
import { runGc } from "../../src/gc/gc.mts";
import { validateNonWorkerResultV2, validateWorkerResultV2 } from "../../src/outcome/outcome.mts";

const DS_WORKER_SCRIPT = fileURLToPath(new URL("../../src/ds-worker.mjs", import.meta.url));

type MockControls = {
  endpoint: string;
  requests: Array<{ url: string; body: Record<string, unknown> }>;
  close: () => Promise<void>;
};

async function startMockServer(
  t: TestContext,
  handler: (req: IncomingMessage, res: ServerResponse, body: Record<string, unknown>) => void,
): Promise<MockControls> {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    requests.push({ url: req.url ?? "", body });
    handler(req, res, body);
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const close = async (): Promise<void> => {
    server.closeAllConnections();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  };
  t.after(async () => {
    await close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return {
    endpoint: `http://127.0.0.1:${addr.port}/v1`,
    requests,
    close,
  };
}

type TestHarness = {
  root: string;
  home: string;
  realHome: string;
  stateDir: string;
  configFile: string;
  repoDir: string;
  docFile: string;
  env: NodeJS.ProcessEnv;
};

function createHarness(t: TestContext, endpoint: string, extraConfig = ""): TestHarness {
  const root = realpathSync.native(mkdtempSync(join(process.env.HOME!, "detach-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, "home");
  const realHome = join(root, "real-home");
  const stateDir = join(root, "state");
  const cfgDir = join(root, "cfg");
  const repoDir = join(root, "repo");
  const docFile = join(root, "doc.md");

  for (const dir of [
    home,
    join(home, ".config", "ds-worker"),
    realHome,
    join(realHome, ".config", "ds-worker"),
    stateDir,
    cfgDir,
    repoDir,
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }

  // Trusted home config disables Seatbelt so worker tests work even inside nested sandboxes.
  const trustedCfg = join(realHome, ".config", "ds-worker", "config");
  writeFileSync(trustedCfg, "DS_WORKER_SANDBOX=off\n", { mode: 0o600 });
  chmodSync(trustedCfg, 0o600);

  const configFile = join(cfgDir, "config");
  const cfgText = [
    "DS_MODEL=mock-model",
    `DS_ENDPOINT=${endpoint}`,
    "DS_CONTEXT_WINDOW=131072",
    "DS_MAX_OUTPUT_TOKENS=4096",
    "DS_TOKEN_BUDGET=200000",
    extraConfig,
  ].filter(Boolean).join("\n") + "\n";
  writeFileSync(configFile, cfgText, { mode: 0o600 });
  chmodSync(configFile, 0o600);

  writeFileSync(docFile, "# Design Doc\nSome content for review.\n");
  writeFileSync(join(repoDir, "hello.txt"), "hello\n");
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t.local",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t.local",
  };
  spawnSync("git", ["-C", repoDir, "init", "-q"], { env: gitEnv });
  spawnSync("git", ["-C", repoDir, "add", "hello.txt"], { env: gitEnv });
  spawnSync("git", ["-C", repoDir, "commit", "-qm", "init"], { env: gitEnv });

  const hookFile = join(root, "trusted-home.cjs");
  writeFileSync(
    hookFile,
    `const os = require("node:os");
const orig = os.userInfo;
os.userInfo = function (...args) {
  const info = orig.apply(this, args);
  return process.env.TEST_REAL_HOME ? { ...info, homedir: process.env.TEST_REAL_HOME } : info;
};
require("node:module").syncBuiltinESMExports();
`,
    { mode: 0o600 },
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    DS_STATE_DIR: stateDir,
    DS_CONFIG: configFile,
    TEST_REAL_HOME: realHome,
    NODE_OPTIONS: `--require=${hookFile}`,
  };
  for (const k of Object.keys(env)) {
    if (k.startsWith("DS_") && k !== "DS_STATE_DIR" && k !== "DS_CONFIG") {
      delete env[k];
    }
  }

  return { root, home, realHome, stateDir, configFile, repoDir, docFile, env };
}

async function withProcfsDenied<T>(
  pid: number,
  code: "EACCES" | "ENOENT",
  fn: () => T | Promise<T>,
  allowInitialCmdlineReads = 0,
): Promise<T> {
  if (process.platform !== "linux") return await fn();
  const cjsReq = createRequire(import.meta.url);
  const fsCjs = cjsReq("node:fs") as typeof import("node:fs");
  const origReadFileSync = fsCjs.readFileSync;
  const statPath = `/proc/${pid}/stat`;
  const cmdlinePath = `/proc/${pid}/cmdline`;
  let cmdlineReads = 0;
  fsCjs.readFileSync = (function (this: unknown, p: unknown, ...rest: unknown[]) {
    if (p === statPath || p === cmdlinePath) {
      if (cmdlineReads >= allowInitialCmdlineReads) {
        const err = Object.assign(new Error(`${code}: ${String(p)}`), { code });
        throw err;
      }
      if (p === cmdlinePath) cmdlineReads += 1;
    }
    return (origReadFileSync as (...a: unknown[]) => unknown).apply(this, [p, ...rest]);
  }) as typeof fsCjs.readFileSync;
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    fsCjs.readFileSync = origReadFileSync;
    syncBuiltinESMExports();
  }
}

function withProcfsDeniedEnv(
  root: string,
  env: NodeJS.ProcessEnv,
  pid: number,
  code: "EACCES" | "ENOENT",
): NodeJS.ProcessEnv {
  if (process.platform !== "linux") return env;
  const hookPath = join(root, `proc-deny-${pid}-${code}.cjs`);
  writeFileSync(
    hookPath,
    `const fs = require("node:fs");
const orig = fs.readFileSync;
const statPath = ${JSON.stringify(`/proc/${pid}/stat`)};
const cmdlinePath = ${JSON.stringify(`/proc/${pid}/cmdline`)};
fs.readFileSync = function (p, ...rest) {
  if (p === statPath || p === cmdlinePath) {
    const err = new Error(${JSON.stringify(code)} + ": " + String(p));
    err.code = ${JSON.stringify(code)};
    throw err;
  }
  return orig.call(this, p, ...rest);
};
require("node:module").syncBuiltinESMExports();
`,
    { mode: 0o600 },
  );
  const existing = env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ` : "";
  return { ...env, NODE_OPTIONS: `${existing}--require=${hookPath}` };
}

async function runCli(
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  stdinText?: string,
): Promise<{ code: number; stdout: string; stderr: string; elapsedMs: number }> {
  const start = performance.now();
  return await new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [DS_WORKER_SCRIPT, ...args], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => outChunks.push(c));
    child.stderr.on("data", (c: Buffer) => errChunks.push(c));
    child.once("error", rejectRun);
    child.once("close", (code) => {
      resolveRun({
        code: code ?? 1,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        elapsedMs: performance.now() - start,
      });
    });
    if (stdinText !== undefined) {
      child.stdin.end(stdinText, "utf8");
    } else {
      child.stdin.end();
    }
  });
}

function sendSse(res: ServerResponse, text: string, toolCalls?: unknown[]): void {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  if (toolCalls) {
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: toolCalls }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
  } else {
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
  }
  res.end("data: [DONE]\n\n");
}

function listRuns(stateDir: string): string[] {
  const runs = join(stateDir, "runs");
  if (!existsSync(runs)) return [];
  return readdirSync(runs);
}

test("run-ID validation refuses path traversal, symlinks escaping runs dir, and ~/.pi", { skip: process.platform === "win32" }, (t) => {
  assert.equal(isSafeRunId("20261228-120000-1234-direct"), true);
  assert.equal(isSafeRunId(""), false);
  assert.equal(isSafeRunId("."), false);
  assert.equal(isSafeRunId(".."), false);
  assert.equal(isSafeRunId("foo..bar"), false);
  assert.equal(isSafeRunId("../locks"), false);
  assert.equal(isSafeRunId("a/b"), false);
  assert.equal(isSafeRunId("bad\0id"), false);
  assert.equal(isSafeRunId("has space"), false);

  const root = realpathSync.native(mkdtempSync(join(process.env.HOME!, "detach-sec-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const stateDir = join(root, "state");
  const runsDir = join(stateDir, "runs");
  const validRun = join(runsDir, "20261228-120000-999-direct");
  const outsideDir = join(root, "outside");
  const piDir = join(process.env.HOME!, ".pi", "secret-dir");

  mkdirSync(validRun, { recursive: true, mode: 0o700 });
  mkdirSync(outsideDir, { recursive: true, mode: 0o700 });
  mkdirSync(piDir, { recursive: true, mode: 0o700 });
  t.after(() => rmSync(join(process.env.HOME!, ".pi"), { recursive: true, force: true }));

  symlinkSync(outsideDir, join(runsDir, "escape-link"));
  symlinkSync(piDir, join(runsDir, "pi-link"));
  symlinkSync(validRun, join(runsDir, "internal-link"));

  // Valid run ID and valid absolute path succeed
  const okById = resolveDetachedRunDir(stateDir, "20261228-120000-999-direct", root);
  assert.equal(okById.run, "20261228-120000-999-direct");
  assert.equal(okById.runDir, validRun);

  const okByPath = resolveDetachedRunDir(stateDir, validRun, root);
  assert.equal(okByPath.run, "20261228-120000-999-direct");
  assert.equal(okByPath.runDir, validRun);

  // Refusals (all must throw DetachRefusalError with code 2)
  const badArgs = [
    "",
    "..",
    "../locks",
    `${runsDir}/../outside`,
    "escape-link",
    "pi-link",
    "internal-link",
    outsideDir,
    piDir,
    join(process.env.HOME!, ".pi"),
    "does-not-exist",
    "bad/nested/path",
  ];
  for (const arg of badArgs) {
    assert.throws(
      () => resolveDetachedRunDir(stateDir, arg, root),
      (err: unknown) => err instanceof DetachRefusalError && err.code === 2,
      `expected refusal for '${arg}'`,
    );
  }

  // Symlinked runs directory itself is refused
  const badState = join(root, "bad-state");
  mkdirSync(badState, { recursive: true, mode: 0o700 });
  symlinkSync(outsideDir, join(badState, "runs"));
  assert.throws(
    () => resolveDetachedRunDir(badState, "anything", root),
    (err: unknown) => err instanceof DetachRefusalError && err.code === 2,
  );
});

test("startProgressHeartbeat emits periodic stderr heartbeats and respects quiet/0", async () => {
  const lines: string[] = [];
  const stop = startProgressHeartbeat("explorer", 0.05, false, performance.now(), (line) => lines.push(line));
  await new Promise((r) => setTimeout(r, 170));
  stop();
  const countAfterStop = lines.length;
  assert.ok(countAfterStop >= 2, `expected >= 2 heartbeats, got ${countAfterStop}`);
  assert.match(lines[0]!, /^\[ds-worker\] explorer running \(\d+s elapsed\)\n$/);

  await new Promise((r) => setTimeout(r, 120));
  assert.equal(lines.length, countAfterStop, "heartbeat must stop after cleanup");

  const quietLines: string[] = [];
  const stopQuiet = startProgressHeartbeat("explorer", 0.05, true, performance.now(), (line) => quietLines.push(line));
  const stopZero = startProgressHeartbeat("explorer", 0, false, performance.now(), (line) => quietLines.push(line));
  await new Promise((r) => setTimeout(r, 120));
  stopQuiet();
  stopZero();
  assert.equal(quietLines.length, 0);
});

test("synchronous validation refuses bad --detach invocations immediately without creating run dirs", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);

  // 1. critic missing --file
  const r1 = await runCli(["critic", "--detach", "--json", "Audit me"], h.env, h.repoDir);
  assert.equal(r1.code, 2);
  assert.equal(JSON.parse(r1.stdout).outcome, "REFUSED");
  assert.deepEqual(listRuns(h.stateDir), []);

  // 2. --api-key forbidden on argv
  const r2 = await runCli(["direct", "--detach", "--api-key", "sk-nope", "--json", "hi"], h.env, h.repoDir);
  assert.equal(r2.code, 2);
  assert.deepEqual(listRuns(h.stateDir), []);

  // 3. bad --endpoint scheme
  const r3 = await runCli(["direct", "--detach", "--endpoint", "ftp://127.0.0.1:9999/v1", "--json", "hi"], h.env, h.repoDir);
  assert.equal(r3.code, 2);
  assert.deepEqual(listRuns(h.stateDir), []);

  // 4. missing DS_CONTEXT_WINDOW for direct
  const noCtxCfg = join(h.root, "noctx-config");
  writeFileSync(noCtxCfg, `DS_MODEL=mock-model\nDS_ENDPOINT=${mock.endpoint}\n`, { mode: 0o600 });
  const r4 = await runCli(["direct", "--detach", "--json", "hi"], { ...h.env, DS_CONFIG: noCtxCfg }, h.repoDir);
  assert.equal(r4.code, 2);
  assert.equal(JSON.parse(r4.stdout).outcome, "REFUSED");
  assert.deepEqual(listRuns(h.stateDir), []);

  // 5. combining --detach with --internal-detached-run
  const r5 = await runCli(["direct", "--detach", "--internal-detached-run", "fake-run", "hi"], h.env, h.repoDir);
  assert.equal(r5.code, 2);
  assert.deepEqual(listRuns(h.stateDir), []);

  // 6. path-traversal --internal-detached-run
  const r6 = await runCli(["direct", "--internal-detached-run", "../escape", "hi"], h.env, h.repoDir);
  assert.equal(r6.code, 2);

  assert.equal(mock.requests.length, 0, "refused invocations must never contact endpoint");
});

test("end-to-end --detach, heartbeat, status, wait --timeout (exit 7), and completion", async (t) => {
  const promptMarker = "UNIQUE_PROMPT_MARKER_NOT_IN_ARGV_918273";
  const mock = await startMockServer(t, (_req, res, body) => {
    const raw = JSON.stringify(body.messages ?? []);
    if (raw.includes(promptMarker)) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Streaming " }, finish_reason: null }] })}\n\n`);
      const timer = setTimeout(() => {
        if (res.writableEnded || res.destroyed) return;
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "done!" }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 } })}\n\n`);
        res.end("data: [DONE]\n\n");
      }, process.platform === "win32" ? 6000 : 2800);
      res.once("close", () => clearTimeout(timer));
      return;
    }
    sendSse(res, "unexpected");
  });
  const h = createHarness(t, mock.endpoint);

  // Launch detached direct run with 1s progress heartbeat
  const launch = await runCli(
    ["direct", "--detach", "--json", "--progress-interval", "1", `Please say hi (${promptMarker})`],
    h.env,
    h.repoDir,
  );
  assert.equal(launch.code, 0, `detach failed: ${launch.stderr}`);
  assert.ok(launch.elapsedMs < 2000, `detach parent should return immediately, took ${launch.elapsedMs}ms`);

  const launched = JSON.parse(launch.stdout) as {
    schema_version: number;
    detached: boolean;
    run: string;
    role: string;
    pid: number;
    state: string;
    run_dir: string;
    result_path: string;
    stderr_log: string;
  };
  assert.equal(launched.schema_version, 2);
  assert.equal(launched.detached, true);
  assert.equal(launched.role, "direct");
  assert.equal(launched.state, "running");
  assert.ok(launched.pid > 1);
  assert.ok(isSafeRunId(launched.run));

  // Verify permissions & GC protection while active
  if (process.platform !== "win32") {
    assert.equal(statSync(launched.run_dir).mode & 0o777, 0o700);
    assert.equal(statSync(join(launched.run_dir, "detached.json")).mode & 0o777, 0o600);
    assert.equal(statSync(launched.stderr_log).mode & 0o777, 0o600);
  }
  const detachedMetaRaw = readFileSync(join(launched.run_dir, "detached.json"), "utf8");
  assert.ok(!detachedMetaRaw.includes(promptMarker), "prompt must not be stored in detached.json");

  // Verify prompt did not leak into process argv via ps
  const psCheck = spawnSync("ps", ["-p", String(launched.pid), "-o", "args="], { encoding: "utf8" });
  if (psCheck.status === 0 && psCheck.stdout.trim() !== "") {
    assert.ok(!psCheck.stdout.includes(promptMarker), "prompt leaked into detached child argv!");
  }

  // GC must not delete active detached run even with --older-than 1ms and --include-unapplied
  const gcRes = runGc(h.stateDir, { olderThanMs: 1, dryRun: false, includeUnapplied: true, sandbox: "off" });
  assert.equal(gcRes.deleted.length, 0);
  assert.ok(existsSync(launched.run_dir));

  // status sees running
  const st1 = await runCli(["status", launched.run, "--json"], h.env, h.repoDir);
  assert.equal(st1.code, 0, st1.stderr);
  const st1Json = JSON.parse(st1.stdout) as { state: string; pid: number };
  assert.equal(st1Json.state, "running");
  assert.equal(st1Json.pid, launched.pid);

  // wait --timeout 1 returns exit 7 (STILL_RUNNING) while mock server is still streaming
  const w1 = await runCli(["wait", launched.run, "--timeout", "1", "--poll-ms", "100", "--json"], h.env, h.repoDir);
  assert.equal(w1.code, STILL_RUNNING_EXIT, `expected exit 7, got ${w1.code}: ${w1.stdout} ${w1.stderr}`);
  const w1Json = JSON.parse(w1.stdout) as {
    schema_version: number;
    run: string;
    state: string;
    pid: number;
    elapsed_sec: number;
    last_progress: string | null;
  };
  assert.equal(w1Json.schema_version, 2);
  assert.equal(w1Json.run, launched.run);
  assert.equal(w1Json.state, "running");
  assert.equal(w1Json.pid, launched.pid);
  assert.equal(typeof w1Json.elapsed_sec, "number");

  // Subsequent wait completes with exit 0 and returns full result.json
  const w2 = await runCli(["wait", launched.run, "--timeout", "15", "--poll-ms", "100", "--json"], h.env, h.repoDir);
  assert.equal(w2.code, 0, `wait completion failed: ${w2.stdout} ${w2.stderr}`);
  const w2Json = JSON.parse(w2.stdout) as {
    schema_version: number;
    role: string;
    outcome: string;
    exit: number;
    run: string;
    text: string;
  };
  assert.equal(w2Json.schema_version, 2);
  assert.equal(w2Json.role, "direct");
  assert.equal(w2Json.outcome, "CLEAN_RESULT");
  assert.equal(w2Json.exit, 0);
  assert.equal(w2Json.run, launched.run);
  assert.equal(w2Json.text, "Streaming done!");

  // Verify real progress heartbeat was written to detached.stderr.log
  const stderrLogText = readFileSync(launched.stderr_log, "utf8");
  assert.match(stderrLogText, /\[ds-worker\] direct running \(\d+s elapsed\)/);

  // status after completion reports completed + result
  const st2 = await runCli(["status", launched.run, "--json"], h.env, h.repoDir);
  assert.equal(st2.code, 0);
  const st2Json = JSON.parse(st2.stdout) as { state: string; outcome: string; exit: number; result: { text: string } };
  assert.equal(st2Json.state, "completed");
  assert.equal(st2Json.outcome, "CLEAN_RESULT");
  assert.equal(st2Json.exit, 0);
  assert.equal(st2Json.result.text, "Streaming done!");

  // detached.json was updated to completed
  const finalMeta = readDetachedMeta(launched.run_dir);
  assert.ok(finalMeta !== null);
  assert.equal(finalMeta.state, "completed");
  assert.equal(finalMeta.exit, 0);
  assert.equal(finalMeta.outcome, "CLEAN_RESULT");
  assert.ok(typeof finalMeta.finished_at === "string" && finalMeta.finished_at.length > 0);
});

test("detached worker completes, writes valid result.json, and applies cleanly via ds-worker apply", async (t) => {
  const mock = await startMockServer(t, (_req, res, body) => {
    const msgs = (body.messages ?? []) as Array<{ role?: string }>;
    const toolCount = msgs.filter((m) => m.role === "tool").length;
    if (toolCount === 0) {
      sendSse(res, "", [
        {
          index: 0,
          id: "tc_w1",
          type: "function",
          function: { name: "write", arguments: JSON.stringify({ path: "detached-out.txt", content: "hello detached worker\n" }) },
        },
      ]);
    } else {
      sendSse(res, "### STATUS\nDONE\n### CHANGES\nWrote detached-out.txt.\n### VERIFICATION\nVerified.\n### NOT DONE\nNone.\n### RISKS\nNone.");
    }
  });
  const h = createHarness(t, mock.endpoint);

  const launch = await runCli(
    ["worker", "--detach", "--dir", h.repoDir, "--json", "--fail-on-verdict", "Create detached-out.txt"],
    h.env,
    h.repoDir,
  );
  assert.equal(launch.code, 0, launch.stderr);
  const { run, run_dir } = JSON.parse(launch.stdout) as { run: string; run_dir: string };

  const waited = await runCli(["wait", run, "--timeout", "15", "--poll-ms", "100", "--json"], h.env, h.repoDir);
  assert.equal(waited.code, 0, `worker wait failed: ${waited.stdout} ${waited.stderr}`);
  const result = JSON.parse(waited.stdout) as {
    outcome: string;
    verdict: string;
    changed_files: string[];
    patch: string;
    run: string;
  };
  assert.equal(result.outcome, "CLEAN_RESULT");
  assert.equal(result.verdict, "DONE");
  assert.deepEqual(result.changed_files, ["detached-out.txt"]);
  assert.equal(result.patch, join(run_dir, "change.patch"));
  assert.equal(result.run, run);

  const applied = await runCli(["apply", run], h.env, h.repoDir);
  assert.equal(applied.code, 0, `apply failed: ${applied.stderr}`);
  assert.equal(readFileSync(join(h.repoDir, "detached-out.txt"), "utf8"), "hello detached worker\n");
});

test("detached critic honors --fail-on-verdict (exit 6) on wait and human --detach output lists next commands", async (t) => {
  const mock = await startMockServer(t, (_req, res) => {
    sendSse(res, "VERDICT: FIX_NEEDED\nNeeds more tests.");
  });
  const h = createHarness(t, mock.endpoint);

  const launch = await runCli(
    ["critic", "--detach", "--file", h.docFile, "--fail-on-verdict", "Audit this doc"],
    h.env,
    h.repoDir,
  );
  assert.equal(launch.code, 0, launch.stderr);
  assert.match(launch.stdout, /ds-worker status /);
  assert.match(launch.stdout, /ds-worker wait /);
  assert.match(launch.stdout, /ds-worker cancel /);
  const runMatch = /detached run=([A-Za-z0-9._-]+)/.exec(launch.stdout);
  assert.ok(runMatch && runMatch[1], `could not extract run id from: ${launch.stdout}`);
  const run = runMatch[1];

  const waited = await runCli(["wait", run, "--timeout", "15", "--poll-ms", "50", "--json"], h.env, h.repoDir);
  assert.equal(waited.code, 6, `expected exit 6, got ${waited.code}`);
  const res = JSON.parse(waited.stdout) as { verdict: string; exit: number };
  assert.equal(res.verdict, "FIX_NEEDED");
  assert.equal(res.exit, 6);
});

test("cancel cleanly stops a slow detached run and refuses invalid PIDs", async (t) => {
  let reqArrived: () => void = () => {};
  const arrivedPromise = new Promise<void>((r) => { reqArrived = r; });

  const mock = await startMockServer(t, (_req, res) => {
    reqArrived();
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const timer = setTimeout(() => {
      if (!res.writableEnded && !res.destroyed) res.end();
    }, 30_000);
    res.once("close", () => clearTimeout(timer));
  });
  const h = createHarness(t, mock.endpoint);

  const launch = await runCli(["direct", "--detach", "--json", "Take forever"], h.env, h.repoDir);
  assert.equal(launch.code, 0, launch.stderr);
  const { run, pid, run_dir } = JSON.parse(launch.stdout) as { run: string; pid: number; run_dir: string };

  await Promise.race([
    arrivedPromise,
    new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for detached run to reach mock server")), 5000);
      timer.unref();
    }),
  ]);
  assert.equal(isPidAlive(pid), true);

  const cancelled = await runCli(["cancel", run, "--json"], h.env, h.repoDir);
  assert.equal(cancelled.code, 0, `cancel failed: ${cancelled.stdout} ${cancelled.stderr}`);
  const cancelJson = JSON.parse(cancelled.stdout) as {
    state: string;
    signalled: boolean;
    stopped: boolean;
    outcome: string;
    exit: number;
  };
  assert.equal(cancelJson.state, "cancelled");
  assert.equal(cancelJson.signalled, true);
  assert.equal(cancelJson.stopped, true);
  assert.equal(cancelJson.outcome, "INTERRUPTED");
  assert.equal(cancelJson.exit, 130);
  assert.equal(isPidAlive(pid), false);

  const resFile = readResultFile(run_dir);
  assert.ok(resFile !== null);
  assert.equal(resFile.data.outcome, "INTERRUPTED");
  assert.equal(resFile.data.execution, "cancelled");
  assert.equal(resFile.data.exit, 130);

  // Calling cancel again reports already completed and exits 0
  const cancelAgain = await runCli(["cancel", run, "--json"], h.env, h.repoDir);
  assert.equal(cancelAgain.code, 0);
  const againJson = JSON.parse(cancelAgain.stdout) as { already_completed: boolean; state: string };
  assert.equal(againJson.state, "completed");
  assert.equal(againJson.already_completed, true);

  // Refuse invalid PIDs (pid <= 1)
  const badPidRun = join(h.stateDir, "runs", "20261228-120000-badpid-direct");
  mkdirSync(badPidRun, { recursive: true, mode: 0o700 });
  writeDetachedMetaAtomic(badPidRun, {
    schema_version: 1,
    run: "20261228-120000-badpid-direct",
    role: "direct",
    pid: 1,
    started_at: new Date().toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(badPidRun, "result.json"),
    stdout_log: join(badPidRun, "detached.stdout.log"),
    stderr_log: join(badPidRun, "detached.stderr.log"),
  });
  const badCancel = await runCli(["cancel", "20261228-120000-badpid-direct", "--json"], h.env, h.repoDir);
  assert.equal(badCancel.code, 2);
});

test("SIGINT to ds-worker wait exits 130 without killing the detached worker", { skip: process.platform === "win32" }, async (t) => {
  let reqArrived: () => void = () => {};
  const arrivedPromise = new Promise<void>((r) => { reqArrived = r; });

  const mock = await startMockServer(t, (_req, res) => {
    reqArrived();
    const timer = setTimeout(() => {
      if (!res.writableEnded && !res.destroyed) sendSse(res, "Still finished cleanly!");
    }, 2500);
    res.once("close", () => clearTimeout(timer));
  });
  const h = createHarness(t, mock.endpoint);

  const launch = await runCli(["direct", "--detach", "--json", "Keep running after wait SIGINT"], h.env, h.repoDir);
  assert.equal(launch.code, 0, launch.stderr);
  const { run, pid } = JSON.parse(launch.stdout) as { run: string; pid: number };

  await Promise.race([
    arrivedPromise,
    new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for detached run to reach mock server")), 5000);
      timer.unref();
    }),
  ]);

  // Deterministically signal waitChild only after waitCmd has armed its SIGINT listener.
  const armedFile = join(h.root, "wait-sigint-armed");
  const armHook = join(h.root, "arm-hook.cjs");
  writeFileSync(
    armHook,
    `const fs = require("node:fs");
const origOn = process.on.bind(process);
process.on = function (ev, ...rest) {
  const r = origOn(ev, ...rest);
  if (ev === "SIGINT" && process.env.TEST_ARMED_FILE && !fs.existsSync(process.env.TEST_ARMED_FILE)) {
    fs.writeFileSync(process.env.TEST_ARMED_FILE, "1");
  }
  return r;
};
`,
    { mode: 0o600 },
  );

  const waitEnv: NodeJS.ProcessEnv = {
    ...h.env,
    TEST_ARMED_FILE: armedFile,
    NODE_OPTIONS: `${h.env.NODE_OPTIONS ?? ""} --require=${armHook}`.trim(),
  };

  const waitChild = spawn(process.execPath, [DS_WORKER_SCRIPT, "wait", run, "--timeout", "30", "--poll-ms", "50", "--json"], {
    cwd: h.repoDir,
    env: waitEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const waitExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    waitChild.once("close", (code, signal) => resolveExit({ code, signal }));
  });

  const armDeadline = Date.now() + 5000;
  while (!existsSync(armedFile) && Date.now() < armDeadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(existsSync(armedFile), true, "wait process did not arm SIGINT handler in time");

  waitChild.kill("SIGINT");
  const exitInfo = await waitExit;
  assert.equal(exitInfo.signal, null, `wait exited via raw signal ${String(exitInfo.signal)} instead of handling SIGINT`);
  assert.equal(exitInfo.code, 130);

  // Detached worker must still be alive or completed cleanly (NOT killed!)
  const finalWait = await runCli(["wait", run, "--timeout", "15", "--poll-ms", "50", "--json"], h.env, h.repoDir);
  assert.equal(finalWait.code, 0, `detached worker should still complete after wait SIGINT (pid=${pid}): ${finalWait.stdout}`);
  assert.equal(JSON.parse(finalWait.stdout).text, "Still finished cleanly!");
});

test("PID reuse safety: cancel refuses to signal unrelated live PID and status reports crashed", async (t) => {
  assert.equal(matchesDetachedRunArgs(["node", "ds-worker.mjs", "direct", "--internal-detached-run", "2026-1-direct"], "2026-1-direct"), true);
  assert.equal(matchesDetachedRunArgs(["node", "ds-worker.mjs", "direct", "--internal-detached-run", "2026-1-direct-extra"], "2026-1-direct"), false);
  assert.equal(matchesDetachedRunArgs(["node", "-e", "setTimeout(()=>{}, 30000)"], "2026-1-direct"), false);

  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);

  // Spawn an unrelated live process simulating OS PID reuse after a worker died without result.json
  const unrelated = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  const unrelatedPid = unrelated.pid!;
  t.after(() => {
    try { unrelated.kill("SIGKILL"); } catch {}
  });
  assert.equal(isPidAlive(unrelatedPid), true);

  const reusedRun = "20261228-120000-reused-direct";
  const reusedDir = join(h.stateDir, "runs", reusedRun);
  mkdirSync(reusedDir, { recursive: true, mode: 0o700 });
  writeLifecycle(reusedDir, "active");
  writeDetachedMetaAtomic(reusedDir, {
    schema_version: 1,
    run: reusedRun,
    role: "direct",
    pid: unrelatedPid,
    started_at: new Date(Date.now() - 5000).toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(reusedDir, "result.json"),
    stdout_log: join(reusedDir, "detached.stdout.log"),
    stderr_log: join(reusedDir, "detached.stderr.log"),
  });

  // status must NOT report "running" for an unrelated PID
  const st = await runCli(["status", reusedRun, "--json"], h.env, h.repoDir);
  assert.equal(st.code, 1);
  assert.equal(JSON.parse(st.stdout).state, "crashed");

  // cancel must refuse to signal the unrelated process (it must stay alive!)
  const cn = await runCli(["cancel", reusedRun, "--json"], h.env, h.repoDir);
  assert.equal(cn.code, 1);
  const cnJson = JSON.parse(cn.stdout) as { state: string; signalled: boolean; pid_mismatch?: boolean };
  assert.equal(cnJson.state, "crashed");
  assert.equal(cnJson.signalled, false);
  assert.equal(cnJson.pid_mismatch, true);

  // Verify unrelated process is still alive after cancel
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(isPidAlive(unrelatedPid), true, "cancel must never kill an unrelated reused PID!");
});

function assertUnconfirmed(code: number, out: string, child: import("node:child_process").ChildProcess) {
  const value = JSON.parse(out);
  assert.equal(code, 1, out);
  assert.equal(value.state, "unconfirmed");
  assert.equal(value.signalled, false);
  assert.equal(value.stopped, false);
  assert.equal(value.escalated_sigkill, undefined);
  assert.equal(child.exitCode, null);
  assert.equal(isPidAlive(child.pid!), true);
}

for (const acknowledged of [true, false]) {
  test("Windows cancel handles exit during pipe request, acknowledged=" + acknowledged, { skip: process.platform !== "win32" }, async (t) => {
    const h = createHarness(t, "http://127.0.0.1:9/v1");
    const script = join(h.root, "ds-worker.mjs");
    writeFileSync(script, 'process.stdin.once("data", () => process.exit(0));');
    const { run, runDir } = allocateDetachedRunDir(h.stateDir, "direct", {
      dir: h.repoDir, failOnVerdict: false, jsonMode: true, scriptPath: script,
    });
    const child = spawn(process.execPath, [script, "direct", "--internal-detached-run", run, "-"], {
      windowsHide: true, stdio: ["pipe", "ignore", "ignore"],
    });
    t.after(() => closeFixture(child));
    const pid = child.pid!;
    const nonce = randomBytes(32).toString("hex");
    writeFileSync(join(runDir, ".cancel-" + pid), nonce);
    writeDetachedMetaAtomic(runDir, {
      schema_version: 1, run, role: "direct", pid, started_at: new Date().toISOString(),
      state: "running", dir: h.repoDir, fail_on_verdict: false, json_mode: true,
      result_path: join(runDir, "result.json"), stdout_log: join(runDir, "detached.stdout.log"),
      stderr_log: join(runDir, "detached.stderr.log"), script_path: script,
    });
    const server = createPipeServer(socket => {
      socket.once("data", async bytes => {
        assert.equal(bytes.toString(), run + ":" + pid);
        if (!acknowledged) {
          writeFileSync(join(runDir, STAGED_RESULT_FILENAME), JSON.stringify({
            schema_version: 2, run, role: "direct", outcome: "CLEAN_RESULT", execution: "completed",
            verdict: null, exit: 0, status: "completed", errors: [], sweep_ok: true, survivors: [],
            changed_files: null, patch: null, patch_sha256: null, verify: null, verify_changes: null, text: "done",
          }));
        }
        const exited = once(child, "exit");
        child.stdin.end("stop");
        await exited;
        socket.end(acknowledged ? "aborted" : "");
      });
    });
    server.listen("\\\\.\\pipe\\ds-worker-" + nonce);
    await once(server, "listening");
    t.after(() => { server.close(); });
    const result = await runCli(["cancel", run, "--json"], h.env, h.repoDir);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const json = JSON.parse(result.stdout);
    assert.equal(json.signalled, acknowledged);
    if (acknowledged) {
      assert.equal(json.stopped, true);
      assert.equal(json.outcome, "INTERRUPTED");
      assert.equal(json.exit, 130);
    } else {
      assert.equal(json.already_completed, true);
      assert.equal(existsSync(join(runDir, STAGED_RESULT_FILENAME)), false);
    }
    assert.equal(readResultFile(runDir)?.data.exit, acknowledged ? 130 : 0);
  });
}

function closeFixture(child: import("node:child_process").ChildProcess): void {
  if (child.exitCode === null && child.signalCode === null) child.kill();
}

test("cancel fallback writes finalized lifecycle and valid v2 worker result.json when child exits without writing result", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);

  const runId = "20261228-120000-fastterm-worker";
  const runDir = join(h.stateDir, "runs", runId);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  writeLifecycle(runDir, "active");

  // Spawn a dummy detached ds-worker.mjs process with matching --internal-detached-run argv
  // that exits immediately on SIGTERM without writing result.json.
  const dummyScript = join(h.root, "ds-worker.mjs");
  writeFileSync(dummyScript, "setTimeout(() => {}, 30000);\n", { mode: 0o700 });
  const dummy = spawn(
    process.execPath,
    [dummyScript, "worker", "--internal-detached-run", runId],
    { detached: true, stdio: "ignore" },
  );
  const dummyPid = dummy.pid!;
  dummy.unref();
  t.after(() => {
    if (process.platform === "win32") return closeFixture(dummy);
    try { process.kill(dummyPid, "SIGKILL"); } catch {}
  });
  assert.equal(isPidAlive(dummyPid), true);

  writeDetachedMetaAtomic(runDir, {
    schema_version: 1,
    run: runId,
    role: "worker",
    pid: dummyPid,
    started_at: new Date(Date.now() - 2000).toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(runDir, "result.json"),
    stdout_log: join(runDir, "detached.stdout.log"),
    stderr_log: join(runDir, "detached.stderr.log"),
  });

  const cancelled = await runCli(["cancel", runId, "--json"], h.env, h.repoDir);
  if (process.platform === "win32") {
    assertUnconfirmed(cancelled.code, cancelled.stdout, dummy);
    assert.equal(readResultFile(runDir), null);
    assert.equal(readLifecycle(runDir)?.state, "active");
    return;
  }
  assert.equal(cancelled.code, 0, `cancel failed: ${cancelled.stdout} ${cancelled.stderr}`);
  const cnJson = JSON.parse(cancelled.stdout) as { state: string; signalled: boolean; stopped: boolean; outcome: string; exit: number };
  assert.equal(cnJson.state, "cancelled");
  assert.equal(cnJson.signalled, true);
  assert.equal(cnJson.stopped, true);
  assert.equal(cnJson.outcome, "INTERRUPTED");
  assert.equal(cnJson.exit, 130);

  // Verify result.json, lifecycle.json, and detached.json are all consistent and valid v2
  const res = readResultFile(runDir);
  assert.ok(res !== null, "cancel fallback must write result.json");
  const valid = validateWorkerResultV2(res.data);
  assert.equal(valid.ok, true, `cancelled worker result.json failed validateWorkerResultV2: ${valid.ok ? "" : valid.reason}`);
  assert.equal(readLifecycle(runDir)?.state, "finalized");
  assert.equal(readDetachedMeta(runDir)?.state, "completed");

  // Subsequent status reports completed (INTERRUPTED, exit 130), NOT crashed
  const st = await runCli(["status", runId, "--json"], h.env, h.repoDir);
  assert.equal(st.code, 0, st.stdout);
  const stJson = JSON.parse(st.stdout) as { state: string; outcome: string; exit: number };
  assert.equal(stJson.state, "completed");
  assert.equal(stJson.outcome, "INTERRUPTED");
  assert.equal(stJson.exit, 130);

  // Backdate lifecycle.json and verify ds-worker gc reclaims the cancelled worker run directory
  const lcPath = join(runDir, "lifecycle.json");
  const lcData = JSON.parse(readFileSync(lcPath, "utf8")) as { updated_at: string };
  lcData.updated_at = new Date(Date.now() - 86_400_000).toISOString();
  writeFileSync(lcPath, `${JSON.stringify(lcData, null, 2)}\n`, { mode: 0o600 });
  const gcRes = runGc(h.stateDir, { olderThanMs: 1000, dryRun: false, includeUnapplied: false, sandbox: "off" });
  assert.equal(gcRes.deleted.some((d) => d.name === runId), true, `expected gc to delete ${runId}, got: ${JSON.stringify(gcRes)}`);
  assert.equal(existsSync(runDir), false);
});

test("status and wait detect crashed runs and redact API secrets from stderr tail", { skip: process.platform === "win32" }, async (t) => {
  const configSecret = "sk-config-super-secret-88776655";
  const envSecret = "sk-custom-env-secret-44332211";
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint, `DS_API_KEY="${configSecret}"`);

  // Spawn a short-lived process and wait for it to exit so we get a guaranteed dead PID > 1
  const sleeper = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const deadPid = sleeper.pid!;
  await new Promise<void>((r) => sleeper.once("close", () => r()));
  assert.equal(isPidAlive(deadPid), false);

  const crashedRun = "20261228-120000-crashed-direct";
  const crashedDir = join(h.stateDir, "runs", crashedRun);
  mkdirSync(crashedDir, { recursive: true, mode: 0o700 });
  writeLifecycle(crashedDir, "active");
  writeFileSync(
    join(crashedDir, "detached.stderr.log"),
    `line1 before crash\nfatal error with ${configSecret} and ${envSecret}\n`,
    { mode: 0o600 },
  );
  writeDetachedMetaAtomic(crashedDir, {
    schema_version: 1,
    run: crashedRun,
    role: "direct",
    pid: deadPid,
    started_at: new Date(Date.now() - 5000).toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(crashedDir, "result.json"),
    stdout_log: join(crashedDir, "detached.stdout.log"),
    stderr_log: join(crashedDir, "detached.stderr.log"),
    api_key_env: "MY_DETACH_TEST_KEY",
  });

  const envWithCustomKey = { ...h.env, MY_DETACH_TEST_KEY: envSecret };

  // status --json reports crashed (exit 1) and redacts both secrets
  const stJson = await runCli(["status", crashedRun, "--json"], envWithCustomKey, h.repoDir);
  assert.equal(stJson.code, 1);
  assert.ok(!stJson.stdout.includes(configSecret), "status JSON leaked config secret");
  assert.ok(!stJson.stdout.includes(envSecret), "status JSON leaked api_key_env secret");
  assert.ok(!stJson.stderr.includes(configSecret));
  assert.ok(!stJson.stderr.includes(envSecret));
  const parsedSt = JSON.parse(stJson.stdout) as { state: string; stderr_tail: string[] };
  assert.equal(parsedSt.state, "crashed");
  assert.ok(parsedSt.stderr_tail.some((l) => l.includes("[REDACTED]")));

  // status text mode also redacts both secrets
  const stText = await runCli(["status", crashedRun], envWithCustomKey, h.repoDir);
  assert.equal(stText.code, 1);
  assert.ok(!stText.stdout.includes(configSecret));
  assert.ok(!stText.stdout.includes(envSecret));
  assert.match(stText.stdout, /state=crashed/);

  // wait --json reports crashed (exit 1) and redacts both secrets
  const wtJson = await runCli(["wait", crashedRun, "--timeout", "2", "--json"], envWithCustomKey, h.repoDir);
  assert.equal(wtJson.code, 1);
  assert.ok(!wtJson.stdout.includes(configSecret));
  assert.ok(!wtJson.stdout.includes(envSecret));
  assert.equal(JSON.parse(wtJson.stdout).state, "crashed");

  // Symlinked stderr log is never followed by readTailNoFollow
  const victim = join(h.root, "victim.txt");
  writeFileSync(victim, "TOP_SECRET_VICTIM_CONTENT\n");
  const linkLog = join(crashedDir, "sym.stderr.log");
  symlinkSync(victim, linkLog);
  assert.equal(readTailNoFollow(linkLog), "");
});

test("Bug #7: matchesDetachedRunArgs and cancel reject spoofed /bin/sh -c and missing-ps lock fallback", { skip: process.platform === "win32" }, async (t) => {
  const runId = "20261228-120000-spoof-direct";

  // Unit assertions on matchesDetachedRunArgs
  assert.equal(matchesDetachedRunArgs(["/opt/homebrew/bin/node", "/a/b/ds-worker.mjs", "direct", "--internal-detached-run", runId], runId), true);
  assert.equal(matchesDetachedRunArgs(["node.exe", "--no-warnings", "--experimental-strip-types", "/a/ds-worker.mts", "worker", "--internal-detached-run", runId], runId), true);
  assert.equal(matchesDetachedRunArgs(["node", "-r", "/tmp/hook.cjs", "ds-worker", "explorer", "--internal-detached-run", runId], runId), true);
  assert.equal(matchesDetachedRunArgs(["/bin/sh", "-c", "sleep", "30;", "true", "#", "--internal-detached-run", runId], runId), false);
  assert.equal(matchesDetachedRunArgs(["/bin/sh", "-c", "node", "ds-worker.mjs", "direct", "--internal-detached-run", runId], runId), false);
  assert.equal(matchesDetachedRunArgs(["node", "-e", "setTimeout(()=>{},30000)", "--", "worker", "--internal-detached-run", runId], runId), false);
  assert.equal(matchesDetachedRunArgs(["node", "/tmp/other.mjs", "direct", "--internal-detached-run", runId], runId), false);
  assert.equal(matchesDetachedRunArgs(["node", "ds-worker.mjs", "direct", "prompt-text", "--internal-detached-run", runId], runId), false);

  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);

  // 1. Live /bin/sh -c "... # --internal-detached-run <run>" must NEVER be killed by cancel
  const shChild = spawn("/bin/sh", ["-c", `sleep 30; true # --internal-detached-run ${runId}`], {
    detached: true,
    stdio: "ignore",
  });
  const shPid = shChild.pid!;
  shChild.unref();
  t.after(() => {
    try { process.kill(-shPid, "SIGKILL"); } catch {}
    try { process.kill(shPid, "SIGKILL"); } catch {}
  });
  assert.equal(isPidAlive(shPid), true);

  const spoofDir = join(h.stateDir, "runs", runId);
  mkdirSync(spoofDir, { recursive: true, mode: 0o700 });
  writeLifecycle(spoofDir, "active");
  writeDetachedMetaAtomic(spoofDir, {
    schema_version: 1,
    run: runId,
    role: "direct",
    pid: shPid,
    started_at: new Date(Date.now() - 5000).toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(spoofDir, "result.json"),
    stdout_log: join(spoofDir, "detached.stdout.log"),
    stderr_log: join(spoofDir, "detached.stderr.log"),
  });

  const shCancel = await runCli(["cancel", runId, "--json"], h.env, h.repoDir);
  assert.equal(shCancel.code, 1, shCancel.stdout);
  const shJson = JSON.parse(shCancel.stdout) as { state: string; signalled: boolean; pid_mismatch?: boolean };
  assert.equal(shJson.state, "crashed");
  assert.equal(shJson.signalled, false);
  assert.equal(shJson.pid_mismatch, true);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(isPidAlive(shPid), true, "cancel must NEVER kill spoofed /bin/sh process!");

  // 2. Missing ps (PATH=/nonexistent) + numeric lock holding unrelated live PID must NEVER kill it!
  const sleepRunId = "20261228-120000-nops-direct";
  const sleepDir = join(h.stateDir, "runs", sleepRunId);
  mkdirSync(sleepDir, { recursive: true, mode: 0o700 });
  writeLifecycle(sleepDir, "active");

  const sleeper = spawn("/bin/sleep", ["30"], { detached: true, stdio: "ignore" });
  const sleeperPid = sleeper.pid!;
  sleeper.unref();
  t.after(() => {
    try { process.kill(-sleeperPid, "SIGKILL"); } catch {}
    try { process.kill(sleeperPid, "SIGKILL"); } catch {}
  });
  assert.equal(isPidAlive(sleeperPid), true);

  // Plant a worker lock whose numeric pid matches sleeperPid (simulating PID reuse with missing ps)
  const releaseLock = lock(h.stateDir, sleepDir, sleepDir, [], "reader");
  const locksDir = join(h.stateDir, "locks");
  const lockSub = readdirSync(locksDir).find((entry) => !entry.startsWith("."));
  assert.ok(lockSub, "expected lock entry");
  writeFileSync(join(locksDir, lockSub, "pid"), `${sleeperPid} deadbeef reader\n`, { mode: 0o600 });
  t.after(() => {
    try { releaseLock(); } catch {}
  });

  writeDetachedMetaAtomic(sleepDir, {
    schema_version: 1,
    run: sleepRunId,
    role: "direct",
    pid: sleeperPid,
    started_at: new Date(Date.now() - 5000).toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(sleepDir, "result.json"),
    stdout_log: join(sleepDir, "detached.stdout.log"),
    stderr_log: join(sleepDir, "detached.stderr.log"),
  });

  const noPsEnv: NodeJS.ProcessEnv = { ...h.env, PATH: "/nonexistent" };
  if (process.platform === "linux") {
    assert.equal(
      verifyDetachedProcessIdentity(h.stateDir, sleepDir, { pid: sleeperPid, run: sleepRunId }, noPsEnv),
      "mismatch",
    );
    await withProcfsDenied(sleeperPid, "ENOENT", () => {
      assert.equal(
        verifyDetachedProcessIdentity(h.stateDir, sleepDir, { pid: sleeperPid, run: sleepRunId }, noPsEnv),
        "unverified",
      );
    });
  }
  await withProcfsDenied(sleeperPid, "EACCES", () => {
    assert.equal(
      verifyDetachedProcessIdentity(h.stateDir, sleepDir, { pid: sleeperPid, run: sleepRunId }, noPsEnv),
      "unverified",
    );
  });
  const noPsCliEnv = withProcfsDeniedEnv(h.root, noPsEnv, sleeperPid, "EACCES");
  const noPsCancel = await runCli(["cancel", sleepRunId, "--json"], noPsCliEnv, h.repoDir);
  assert.equal(noPsCancel.code, 1, noPsCancel.stdout);
  const noPsJson = JSON.parse(noPsCancel.stdout) as { state: string; signalled: boolean; pid_unverified?: boolean };
  assert.equal(noPsJson.state, "unverified");
  assert.equal(noPsJson.signalled, false);
  assert.equal(noPsJson.pid_unverified, true);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(isPidAlive(sleeperPid), true, "cancel must NEVER kill unverified PID when ps is missing!");
});

test("Bug #10: wait && apply never races premature result.json or active worker lock", async (t) => {
  let seq = 0;
  const mock = await startMockServer(t, (_req, res, body) => {
    const msgs = (body.messages ?? []) as Array<{ role?: string }>;
    const toolCount = msgs.filter((m) => m.role === "tool").length;
    if (toolCount === 0) {
      seq += 1;
      sendSse(res, "", [
        {
          index: 0,
          id: `tc_race_${seq}`,
          type: "function",
          function: { name: "write", arguments: JSON.stringify({ path: `race-${seq}.txt`, content: `ok-${seq}\n` }) },
        },
      ]);
    } else {
      sendSse(res, "### STATUS\nDONE\n### CHANGES\nWrote file.\n### VERIFICATION\nVerified.\n### NOT DONE\nNone.\n### RISKS\nNone.");
    }
  });
  const h = createHarness(t, mock.endpoint);

  // 1. Direct unit check: inspectDetachedRun does NOT report completed while worker lock is still live
  const lockedRunId = "20261228-120000-lockgate-worker";
  const lockedRunDir = join(h.stateDir, "runs", lockedRunId);
  mkdirSync(lockedRunDir, { recursive: true, mode: 0o700 });
  writeLifecycle(lockedRunDir, "finalized");
  writeFileSync(
    join(lockedRunDir, "result.json"),
    JSON.stringify({
      schema_version: 2,
      role: "worker",
      run: lockedRunId,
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
      patch: join(lockedRunDir, "change.patch"),
      patch_sha256: "b".repeat(64),
      target: h.repoDir,
      errors: [],
      base_tree: "a".repeat(40),
      work_tree: "a".repeat(40),
    }),
    { mode: 0o600 },
  );
  const releaseWorkerLock = lock(h.stateDir, lockedRunDir, lockedRunDir, [], "worker");
  const snap = readConfigSnapshot(h.configFile);
  try {
    const whileLocked = inspectDetachedRun(h.stateDir, lockedRunDir, lockedRunId, snap, h.env);
    assert.equal(whileLocked.inspection.state, "running", "must wait until worker lock is released");
  } finally {
    releaseWorkerLock();
  }
  const afterUnlocked = inspectDetachedRun(h.stateDir, lockedRunDir, lockedRunId, snap, h.env);
  assert.equal(afterUnlocked.inspection.state, "completed");

  // 2. End-to-end tight wait && apply loop (4 consecutive runs)
  for (let i = 1; i <= 4; i += 1) {
    const launch = await runCli(
      ["worker", "--detach", "--dir", h.repoDir, "--json", `Create race-${i}.txt`],
      h.env,
      h.repoDir,
    );
    assert.equal(launch.code, 0, launch.stderr);
    const { run } = JSON.parse(launch.stdout) as { run: string };
    const waited = await runCli(["wait", run, "--timeout", "15", "--poll-ms", "50", "--json"], h.env, h.repoDir);
    assert.equal(waited.code, 0, `wait #${i} failed: ${waited.stdout} ${waited.stderr}`);
    const applied = await runCli(["apply", run], h.env, h.repoDir);
    assert.equal(applied.code, 0, `apply #${i} failed immediately after wait: ${applied.stderr}`);
  }
});

test("Bug #17: cancel signals process group (no orphan grandchildren) and never misreports CLEAN_RESULT/FAILED as cancelled", { skip: process.platform === "win32" }, async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);

  // 1. Grandchild process group termination
  const pgRunId = "20261228-120000-pgroup-worker";
  const pgRunDir = join(h.stateDir, "runs", pgRunId);
  mkdirSync(pgRunDir, { recursive: true, mode: 0o700 });
  writeLifecycle(pgRunDir, "active");

  const gcPidFile = join(h.root, "pg-grandchild.pid");
  const gcPidTmp = join(h.root, "pg-grandchild.pid.tmp");
  const pgWorkerScript = join(h.root, "ds-worker.mjs");
  writeFileSync(
    pgWorkerScript,
    `import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
const gc = spawn("/bin/sleep", ["25"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(gcPidTmp)}, String(gc.pid));
renameSync(${JSON.stringify(gcPidTmp)}, ${JSON.stringify(gcPidFile)});
setTimeout(() => {}, 30000);
`,
    { mode: 0o700 },
  );
  const pgWorker = spawn(process.execPath, [pgWorkerScript, "worker", "--internal-detached-run", pgRunId], {
    detached: true,
    stdio: "ignore",
  });
  const pgPid = pgWorker.pid!;
  pgWorker.unref();
  t.after(() => {
    try { process.kill(-pgPid, "SIGKILL"); } catch {}
    try { process.kill(pgPid, "SIGKILL"); } catch {}
  });
  const gcWaitEnd = Date.now() + 5000;
  let gcPid = 0;
  while (Date.now() < gcWaitEnd) {
    if (existsSync(gcPidFile)) {
      const parsedPid = Number(readFileSync(gcPidFile, "utf8").trim());
      if (Number.isInteger(parsedPid) && parsedPid > 1) {
        gcPid = parsedPid;
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(gcPid > 1, "dummy worker did not record grandchild PID");
  assert.ok(isPidAlive(gcPid), `grandchild pid=${gcPid} should be alive before cancel`);

  writeDetachedMetaAtomic(pgRunDir, {
    schema_version: 1,
    run: pgRunId,
    role: "worker",
    pid: pgPid,
    started_at: new Date(Date.now() - 1000).toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(pgRunDir, "result.json"),
    stdout_log: join(pgRunDir, "detached.stdout.log"),
    stderr_log: join(pgRunDir, "detached.stderr.log"),
  });

  const pgCancel = await runCli(["cancel", pgRunId, "--json"], h.env, h.repoDir);
  assert.equal(pgCancel.code, 0, pgCancel.stdout);
  assert.equal(JSON.parse(pgCancel.stdout).stopped, true);
  // Wait briefly for kernel to reap SIGTERM'd sleep
  const reapEnd = Date.now() + 2000;
  while (isPidAlive(gcPid) && Date.now() < reapEnd) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(isPidAlive(pgPid), false, "detached worker should be dead");
  assert.equal(isPidAlive(gcPid), false, "grandchild sleep process must NOT be orphaned!");

  // 2. Race where child writes CLEAN_RESULT or FAILED right as SIGTERM arrives:
  // cancel must report state="completed", already_completed=true, stopped=false,
  // and must NEVER overwrite detached.json with INTERRUPTED/130.
  for (const [label, outcome, exitCode] of [
    ["clean", "CLEAN_RESULT", 0],
    ["failed", "FAILED", 1],
  ] as const) {
    const raceRunId = `20261228-120000-race-${label}-direct`;
    const raceRunDir = join(h.stateDir, "runs", raceRunId);
    mkdirSync(raceRunDir, { recursive: true, mode: 0o700 });
    writeLifecycle(raceRunDir, "active");

    const raceDir = join(h.root, `race-${label}`);
    mkdirSync(raceDir, { recursive: true, mode: 0o700 });
    const raceScript = join(raceDir, "ds-worker.mjs");
    const armedPath = join(raceDir, "armed");
    writeFileSync(
      raceScript,
      `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {
  writeFileSync(${JSON.stringify(join(raceRunDir, "result.json"))}, JSON.stringify({
    schema_version: 2,
    role: "direct",
    run: ${JSON.stringify(raceRunId)},
    outcome: ${JSON.stringify(outcome)},
    execution: ${JSON.stringify(outcome === "CLEAN_RESULT" ? "completed" : "failed")},
    verdict: null,
    exit: ${exitCode},
    status: ${JSON.stringify(outcome === "CLEAN_RESULT" ? "completed" : "failed")},
    sweep_ok: true,
    survivors: [],
    verify: null,
    verify_changes: null,
    changed_files: null,
    patch: null,
    patch_sha256: null,
    errors: [],
    text: "finished just before cancel",
  }));
  process.exit(${exitCode});
});
writeFileSync(${JSON.stringify(armedPath)}, "1");
setTimeout(() => {}, 30000);
`,
      { mode: 0o700 },
    );
    const raceChild = spawn(process.execPath, [raceScript, "direct", "--internal-detached-run", raceRunId], {
      detached: true,
      stdio: "ignore",
    });
    const racePid = raceChild.pid!;
    raceChild.unref();
    t.after(() => {
      try { process.kill(-racePid, "SIGKILL"); } catch {}
    });
    const armWaitEnd = Date.now() + 5000;
    while (!existsSync(armedPath) && Date.now() < armWaitEnd) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(existsSync(armedPath), true);

    writeDetachedMetaAtomic(raceRunDir, {
      schema_version: 1,
      run: raceRunId,
      role: "direct",
      pid: racePid,
      started_at: new Date(Date.now() - 1000).toISOString(),
      state: "running",
      dir: h.repoDir,
      fail_on_verdict: false,
      json_mode: true,
      result_path: join(raceRunDir, "result.json"),
      stdout_log: join(raceRunDir, "detached.stdout.log"),
      stderr_log: join(raceRunDir, "detached.stderr.log"),
    });

    const cn = await runCli(["cancel", raceRunId, "--json"], h.env, h.repoDir);
    assert.equal(cn.code, 0, cn.stdout);
    const cnJson = JSON.parse(cn.stdout) as {
      state: string;
      already_completed?: boolean;
      stopped: boolean;
      outcome: string;
      exit: number;
    };
    assert.equal(cnJson.state, "completed", `${label}: must not misreport ${outcome} as cancelled`);
    assert.equal(cnJson.already_completed, true);
    assert.equal(cnJson.stopped, false);
    assert.equal(cnJson.outcome, outcome);
    assert.equal(cnJson.exit, exitCode);

    const metaAfter = readDetachedMeta(raceRunDir);
    assert.ok(metaAfter !== null);
    assert.equal(metaAfter.state, "completed");
    assert.equal(metaAfter.outcome, outcome);
    assert.equal(metaAfter.exit, exitCode);

    // Calling cancel on the now already-completed run also reports completed/stopped=false
    const cnAgain = await runCli(["cancel", raceRunId, "--json"], h.env, h.repoDir);
    assert.equal(cnAgain.code, 0, cnAgain.stdout);
    const cnAgainJson = JSON.parse(cnAgain.stdout) as { state: string; already_completed?: boolean; stopped: boolean; outcome: string; exit: number };
    assert.equal(cnAgainJson.state, "completed");
    assert.equal(cnAgainJson.already_completed, true);
    assert.equal(cnAgainJson.stopped, false);
    assert.equal(cnAgainJson.outcome, outcome);
    assert.equal(cnAgainJson.exit, exitCode);
  }
});

test("Bug #18: ps EPERM startup grace window reports running during startup while keeping cancel strict", { skip: process.platform === "win32" }, async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);

  // Fake ps shim that simulates Seatbelt EPERM
  const fakeBin = join(h.root, "fake-bin");
  mkdirSync(fakeBin, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(fakeBin, "ps"),
    "#!/bin/sh\necho 'ps: Operation not permitted' >&2\nexit 1\n",
    { mode: 0o755 },
  );
  const baseEpermEnv: NodeJS.ProcessEnv = { ...h.env, PATH: `${fakeBin}:${h.env.PATH ?? "/usr/bin:/bin"}` };

  const liveProc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  const livePid = liveProc.pid!;
  t.after(() => {
    try { liveProc.kill("SIGKILL"); } catch {}
  });
  assert.equal(isPidAlive(livePid), true);
  const epermEnv = withProcfsDeniedEnv(h.root, baseEpermEnv, livePid, "EACCES");

  const runId = "20261228-120000-eperm-direct";
  const runDir = join(h.stateDir, "runs", runId);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  writeLifecycle(runDir, "active");

  // 1. Freshly started (< 3s ago), no lock yet, ps returns EPERM -> status reports "running"
  writeDetachedMetaAtomic(runDir, {
    schema_version: 1,
    run: runId,
    role: "direct",
    pid: livePid,
    started_at: new Date().toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(runDir, "result.json"),
    stdout_log: join(runDir, "detached.stdout.log"),
    stderr_log: join(runDir, "detached.stderr.log"),
  });

  const stGrace = await runCli(["status", runId, "--json"], epermEnv, h.repoDir);
  assert.equal(stGrace.code, 0, stGrace.stdout);
  assert.equal(JSON.parse(stGrace.stdout).state, "running");

  // 2. cancel MUST still refuse to kill the unverified PID under EPERM (Bug #7 strictness!)
  const cnEperm = await runCli(["cancel", runId, "--json"], epermEnv, h.repoDir);
  assert.equal(cnEperm.code, 1, cnEperm.stdout);
  const cnEpermJson = JSON.parse(cnEperm.stdout) as { state: string; signalled: boolean; pid_unverified?: boolean };
  assert.equal(cnEpermJson.state, "unverified");
  assert.equal(cnEpermJson.signalled, false);
  assert.equal(cnEpermJson.pid_unverified, true);
  assert.equal(isPidAlive(livePid), true, "cancel must never kill unverified PID under ps EPERM");

  // 3. Past the startup grace window with no lock -> status reports "crashed"
  writeDetachedMetaAtomic(runDir, {
    schema_version: 1,
    run: runId,
    role: "direct",
    pid: livePid,
    started_at: new Date(Date.now() - 10_000).toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(runDir, "result.json"),
    stdout_log: join(runDir, "detached.stdout.log"),
    stderr_log: join(runDir, "detached.stderr.log"),
  });
  const stExpired = await runCli(["status", runId, "--json"], epermEnv, h.repoDir);
  assert.equal(stExpired.code, 1, stExpired.stdout);
  assert.equal(JSON.parse(stExpired.stdout).state, "crashed");
  // Unverified PID must NOT have had its lifecycle finalized by status
  assert.equal(readLifecycle(runDir)?.state, "active");
});

test("Bug #25: status and cancel finalize active lifecycle of provably dead SIGKILLed detached runs", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);

  for (const subcmd of ["status", "cancel"] as const) {
    const victim = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    const deadPid = victim.pid!;
    victim.kill("SIGKILL");
    await new Promise<void>((r) => victim.once("close", () => r()));
    assert.equal(isPidAlive(deadPid), false);

    const runId = `20261228-120000-sigkill-${subcmd}-direct`;
    const runDir = join(h.stateDir, "runs", runId);
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    writeLifecycle(runDir, "active");
    writeDetachedMetaAtomic(runDir, {
      schema_version: 1,
      run: runId,
      role: "direct",
      pid: deadPid,
      started_at: new Date(Date.now() - 5000).toISOString(),
      state: "running",
      dir: h.repoDir,
      fail_on_verdict: false,
      json_mode: true,
      result_path: join(runDir, "result.json"),
      stdout_log: join(runDir, "detached.stdout.log"),
      stderr_log: join(runDir, "detached.stderr.log"),
    });

    const res = await runCli([subcmd, runId, "--json"], h.env, h.repoDir);
    assert.equal(res.code, 1, res.stdout);
    assert.equal(JSON.parse(res.stdout).state, "crashed");

    const lc = readLifecycle(runDir);
    assert.ok(lc !== null);
    assert.equal(lc.state, "finalized");
    assert.equal(lc.note, "crashed");

    // Subsequent status still reports crashed (exit 1)
    const st2 = await runCli(["status", runId, "--json"], h.env, h.repoDir);
    assert.equal(st2.code, 1);
    assert.equal(JSON.parse(st2.stdout).state, "crashed");

    // Backdating lifecycle.json past TTL allows gc to reclaim the finalized crashed run cleanly
    const lcPath = join(runDir, "lifecycle.json");
    const lcObj = JSON.parse(readFileSync(lcPath, "utf8")) as { updated_at: string };
    lcObj.updated_at = new Date(Date.now() - 86_400_000).toISOString();
    writeFileSync(lcPath, `${JSON.stringify(lcObj, null, 2)}\n`, { mode: 0o600 });
    const gcRes = runGc(h.stateDir, { olderThanMs: 1000, dryRun: false, includeUnapplied: false, sandbox: "off" });
    assert.equal(gcRes.deleted.some((d) => d.name === runId), true, `gc should reclaim ${runId}: ${JSON.stringify(gcRes)}`);
    assert.equal(existsSync(runDir), false);
  }
});

test("Bugs #3, #9, #27: CLI --dir canonicalization on symlinked workspace, --file .git/opencode/SYSTEM_DENY_ROOTS refusals, and --idle-timeout 0/overflow", { skip: process.platform === "win32" }, async (t) => {
  const mock = await startMockServer(t, (_req, res, body) => {
    const msgs = (body.messages ?? []) as Array<{ role?: string }>;
    const toolCount = msgs.filter((m) => m.role === "tool").length;
    if (toolCount === 0) {
      sendSse(res, "", [
        {
          index: 0,
          id: "tc_exp_1",
          type: "function",
          function: { name: "read", arguments: JSON.stringify({ path: "hello.txt" }) },
        },
      ]);
    } else {
      sendSse(res, "### SUMMARY\nRead hello.txt.\n### FINDINGS\nFound hello.\n### SEARCH COVERAGE\n1 file.\n### GAPS\nNone.");
    }
  });
  const h = createHarness(t, mock.endpoint);

  // Bug #9: explorer with symlinked --dir path (like /tmp/... -> /private/tmp/... on macOS) works on relative read
  // while preserving user-facing JSON .dir matching caller's resolved path!
  const symlinkWorkspace = join(h.root, "ws-link");
  symlinkSync(h.repoDir, symlinkWorkspace);
  const exp = await runCli(
    ["explorer", "--dir", symlinkWorkspace, "--idle-timeout", "0", "--json", "--quiet", "Read hello.txt"],
    h.env,
    h.repoDir,
  );
  assert.equal(exp.code, 0, `explorer via symlinked --dir failed: ${exp.stdout} ${exp.stderr}`);
  const expJson = JSON.parse(exp.stdout) as { outcome: string; tools: unknown[]; dir: string };
  assert.equal(expJson.outcome, "CLEAN_RESULT");
  assert.equal(expJson.tools.length, 1);
  assert.equal(expJson.dir, symlinkWorkspace);

  // Directional DS_STATE_DIR overlap check:
  // (a) stateDir inside dir -> "overlaps protected path" (exit 2)
  const nestedState = join(h.repoDir, "nested-state");
  const rStateInDir = await runCli(
    ["worker", "--dir", h.repoDir, "--json", "--quiet", "x"],
    { ...h.env, DS_STATE_DIR: nestedState },
    h.repoDir,
  );
  assert.equal(rStateInDir.code, 2);
  assert.match(rStateInDir.stderr + rStateInDir.stdout, /overlaps protected path/);

  // (b) dir inside stateDir -> "is inside DS_STATE_DIR" (exit 2)
  const subInsideState = join(h.stateDir, "runs");
  mkdirSync(subInsideState, { recursive: true, mode: 0o700 });
  const rDirInState = await runCli(
    ["explorer", "--dir", subInsideState, "--json", "--quiet", "x"],
    h.env,
    h.repoDir,
  );
  assert.equal(rDirInState.code, 2);
  assert.match(rDirInState.stderr + rDirInState.stdout, /is inside DS_STATE_DIR/);

  // Bug #3: CLI --file refuses .git/config, .GIT/config, and ~/.config/opencode/*
  const gitCfg = join(h.repoDir, ".git", "config");
  const rGit = await runCli(["direct", "--file", gitCfg, "--json", "read"], h.env, h.repoDir);
  assert.equal(rGit.code, 2, rGit.stdout);
  assert.match(rGit.stderr + rGit.stdout, /\.git/);

  const opencodeDir = join(h.home, ".config", "opencode");
  mkdirSync(opencodeDir, { recursive: true, mode: 0o700 });
  const opencodeSecret = join(opencodeDir, "secret.json");
  writeFileSync(opencodeSecret, '{"token":"secret"}\n', { mode: 0o600 });
  const rOpen = await runCli(["direct", "--file", opencodeSecret, "--json", "read"], h.env, h.repoDir);
  assert.equal(rOpen.code, 2, rOpen.stdout);

  // Bug #27: --help documents --idle-timeout 0 and huge values are refused
  const help = await runCli(["--help"], h.env, h.repoDir);
  assert.match(help.stderr, /0 disables idle timeout; bounded by --max-runtime/);
  const rOverflow = await runCli(["explorer", "--dir", h.repoDir, "--idle-timeout", "99999999999999999999", "--json", "hi"], h.env, h.repoDir);
  assert.equal(rOverflow.code, 2);
  const rProgOverflow = await runCli(["direct", "--progress-interval", "99999999999999999999", "--json", "hi"], h.env, h.repoDir);
  assert.equal(rProgOverflow.code, 2);
});

test("Astra #1: macOS ps process identity supports spaces in Node and ds-worker paths while rejecting spoofs", { skip: process.platform === "win32" }, async (t) => {
  const runId = "20261228-120000-space-direct";
  const spacedNode = "/opt/My Node/bin/node";
  const spacedScript = "/Users/example/My Projects/ds-worker/skills/worker/lib/ds-worker.mjs";
  const spacedV3Script = "/Users/example/My Projects/ds-worker v3/skills/worker/lib/ds-worker.mts";

  // 1. Pure parser helpers: parsePsStatAndField
  assert.deepEqual(parsePsStatAndField("S+   /opt/My Node/bin/node\n"), {
    stat: "S+",
    field: "/opt/My Node/bin/node",
  });
  assert.deepEqual(parsePsStatAndField("Z+\n"), { stat: "Z+", field: "" });
  assert.equal(parsePsStatAndField("   \n"), null);

  // 2. Pure parser helpers: matchesDetachedRunArgs (exact argv tokens, e.g. Linux /proc/<pid>/cmdline)
  assert.equal(
    matchesDetachedRunArgs([spacedNode, spacedScript, "direct", "--internal-detached-run", runId], runId),
    true,
  );
  assert.equal(
    matchesDetachedRunArgs([spacedNode, "--no-warnings", spacedV3Script, "worker", "--internal-detached-run", runId], runId),
    true,
  );

  // 3. Pure parser helpers: matchesDetachedRunPsArgs with spaces in BOTH node path and script path
  const validPsLine = `${spacedNode} ${spacedScript} direct --internal-detached-run ${runId} --max-runtime 3600 --progress-interval 60 --json -`;
  assert.equal(matchesDetachedRunPsArgs(validPsLine, runId, spacedNode), true);
  assert.equal(matchesDetachedRunPsArgs(validPsLine, runId, "node"), true);
  assert.equal(matchesDetachedRunPsArgs(validPsLine, runId), true);

  // Spaces in node path, hook flag path, and script path with "ds-worker v3" ancestor directory
  const validWithFlags = `${spacedNode} --no-warnings -r /Users/example/My Hooks/hook.cjs --experimental-strip-types ${spacedV3Script} worker --internal-detached-run ${runId} --dir /Users/example/My Repo --verify npm test -`;
  assert.equal(matchesDetachedRunPsArgs(validWithFlags, runId, spacedNode), true);
  assert.equal(matchesDetachedRunPsArgs(validWithFlags, runId), true);

  const validWithEqFlag = `${spacedNode} --require=/Users/example/My Hooks/hook.cjs ${spacedScript} explorer --internal-detached-run ${runId}`;
  assert.equal(matchesDetachedRunPsArgs(validWithEqFlag, runId, spacedNode), true);

  // Bare node + spaced script path
  assert.equal(
    matchesDetachedRunPsArgs(`node ${spacedScript} direct --internal-detached-run ${runId}`, runId, "node"),
    true,
  );
  // Windows-style spaced paths
  assert.equal(
    matchesDetachedRunPsArgs(
      `C:\\Program Files\\nodejs\\node.exe C:\\My Projects\\ds-worker.mjs direct --internal-detached-run ${runId}`,
      runId,
      "C:\\Program Files\\nodejs\\node.exe",
    ),
    true,
  );

  // 4. Pure parser helpers: spoof rejections
  assert.equal(
    matchesDetachedRunPsArgs(`/bin/sh -c sleep 30; true # --internal-detached-run ${runId}`, runId, "/bin/sh"),
    false,
  );
  assert.equal(
    matchesDetachedRunPsArgs(`/bin/sh -c ${spacedNode} ${spacedScript} direct --internal-detached-run ${runId}`, runId, "/bin/sh"),
    false,
  );
  assert.equal(
    matchesDetachedRunPsArgs(`/bin/sh -c ${spacedNode} ${spacedScript} direct --internal-detached-run ${runId}`, runId),
    false,
  );
  assert.equal(
    matchesDetachedRunPsArgs(`${spacedNode} -e setTimeout(()=>{},30000) -- worker --internal-detached-run ${runId}`, runId, spacedNode),
    false,
  );
  assert.equal(
    matchesDetachedRunPsArgs(`${spacedNode} -e setTimeout(()=>{},30000) ${spacedScript} direct --internal-detached-run ${runId}`, runId, spacedNode),
    false,
  );
  assert.equal(
    matchesDetachedRunPsArgs(`${spacedNode} --eval=foo ${spacedScript} direct --internal-detached-run ${runId}`, runId, spacedNode),
    false,
  );
  assert.equal(
    matchesDetachedRunPsArgs(`${spacedNode} /Users/example/My Projects/other.mjs direct --internal-detached-run ${runId}`, runId, spacedNode),
    false,
  );
  assert.equal(
    matchesDetachedRunPsArgs(`${spacedNode} /Users/example/My Projects/other.mjs ${spacedScript} direct --internal-detached-run ${runId}`, runId, spacedNode),
    false,
  );
  assert.equal(
    matchesDetachedRunPsArgs(`${spacedNode} /Users/example/My Projects/fake ds-worker.mjs direct --internal-detached-run ${runId}`, runId, spacedNode),
    false,
  );
  assert.equal(
    matchesDetachedRunPsArgs(`${spacedNode} ${spacedScript} direct prompt-text --internal-detached-run ${runId}`, runId, spacedNode),
    false,
  );
  assert.equal(
    matchesDetachedRunPsArgs(`${spacedNode} ${spacedScript} direct --file /tmp/a.md explain --internal-detached-run ${runId}`, runId, spacedNode),
    false,
  );
  assert.equal(
    matchesDetachedRunPsArgs(`${spacedNode} ${spacedScript} worker --verify echo --internal-detached-run ${runId}`, runId, spacedNode),
    false,
  );
  assert.equal(
    matchesDetachedRunPsArgs(`${spacedNode} ${spacedScript} direct --internal-detached-run ${runId}-extra`, runId, spacedNode),
    false,
  );
  assert.equal(
    matchesDetachedRunPsArgs(`/other/bin/node ${spacedScript} direct --internal-detached-run ${runId}`, runId, spacedNode),
    false,
  );

  // 5. Real live OS process test with spaces in BOTH Node binary path AND ds-worker.mjs script path
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);

  const liveNodeDir = join(h.root, "My Node Bin");
  const liveProjDir = join(h.root, "My Projects", "ds-worker", "skills", "worker", "lib");
  mkdirSync(liveNodeDir, { recursive: true, mode: 0o700 });
  mkdirSync(liveProjDir, { recursive: true, mode: 0o700 });
  const liveNodeBin = join(liveNodeDir, "node");
  symlinkSync(process.execPath, liveNodeBin);
  const liveScript = join(liveProjDir, "ds-worker.mjs");
  writeFileSync(liveScript, "setTimeout(() => {}, 30000);\n", { mode: 0o700 });

  const liveRunId = "20261228-120000-livespace-direct";
  const liveRunDir = join(h.stateDir, "runs", liveRunId);
  mkdirSync(liveRunDir, { recursive: true, mode: 0o700 });
  writeLifecycle(liveRunDir, "active");

  const liveChild = spawn(
    liveNodeBin,
    [liveScript, "direct", "--internal-detached-run", liveRunId, "--max-runtime", "60", "--json", "-"],
    { detached: true, stdio: "ignore" },
  );
  const liveExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    liveChild.once("exit", (code, signal) => resolveExit({ code, signal }));
  });
  const livePid = liveChild.pid!;
  liveChild.unref();
  t.after(() => {
    try { process.kill(-livePid, "SIGKILL"); } catch {}
    try { process.kill(livePid, "SIGKILL"); } catch {}
  });
  assert.equal(isPidAlive(livePid), true);

  writeDetachedMetaAtomic(liveRunDir, {
    schema_version: 1,
    run: liveRunId,
    role: "direct",
    pid: livePid,
    started_at: new Date(Date.now() - 10_000).toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(liveRunDir, "result.json"),
    stdout_log: join(liveRunDir, "detached.stdout.log"),
    stderr_log: join(liveRunDir, "detached.stderr.log"),
  });

  // Must verify as live match (NOT crashed/mismatch!)
  assert.equal(
    verifyDetachedProcessIdentity(h.stateDir, liveRunDir, { pid: livePid, run: liveRunId }, h.env),
    "match",
  );

  // status must report running (exit 0), NOT crashed (exit 1)
  const stLive = await runCli(["status", liveRunId, "--json"], h.env, h.repoDir);
  assert.equal(stLive.code, 0, `expected status 0 running for spaced paths, got ${stLive.code}: ${stLive.stdout} ${stLive.stderr}`);
  assert.equal(JSON.parse(stLive.stdout).state, "running");

  // wait --timeout 1 must report STILL_RUNNING_EXIT (7), NOT crashed (exit 1)
  const wtLive = await runCli(["wait", liveRunId, "--timeout", "1", "--poll-ms", "100", "--json"], h.env, h.repoDir);
  assert.equal(wtLive.code, STILL_RUNNING_EXIT, `expected exit 7 running, got ${wtLive.code}: ${wtLive.stdout} ${wtLive.stderr}`);
  assert.equal(JSON.parse(wtLive.stdout).state, "running");

  // cancel cleanly stops the verified spaced-path process
  const cnLive = await runCli(["cancel", liveRunId, "--json"], h.env, h.repoDir);
  assert.equal(cnLive.code, 0, cnLive.stdout);
  assert.equal(JSON.parse(cnLive.stdout).stopped, true);
  assert.equal(isPidAlive(livePid), false);

  // Live spoof rejection: node -e using the SAME spaced node binary + spaced script path must STILL be rejected!
  const spoofRunId = "20261228-120000-livespoof-direct";
  const spoofRunDir = join(h.stateDir, "runs", spoofRunId);
  mkdirSync(spoofRunDir, { recursive: true, mode: 0o700 });
  writeLifecycle(spoofRunDir, "active");

  const spoofNode = spawn(
    liveNodeBin,
    ["-e", "setTimeout(() => {}, 30000)", liveScript, "direct", "--internal-detached-run", spoofRunId],
    { detached: true, stdio: "ignore" },
  );
  const spoofPid = spoofNode.pid!;
  spoofNode.unref();
  t.after(() => {
    try { process.kill(-spoofPid, "SIGKILL"); } catch {}
    try { process.kill(spoofPid, "SIGKILL"); } catch {}
  });
  writeDetachedMetaAtomic(spoofRunDir, {
    schema_version: 1,
    run: spoofRunId,
    role: "direct",
    pid: spoofPid,
    started_at: new Date(Date.now() - 10_000).toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(spoofRunDir, "result.json"),
    stdout_log: join(spoofRunDir, "detached.stdout.log"),
    stderr_log: join(spoofRunDir, "detached.stderr.log"),
  });

  assert.equal(
    verifyDetachedProcessIdentity(h.stateDir, spoofRunDir, { pid: spoofPid, run: spoofRunId }, h.env),
    "mismatch",
  );
  const cnSpoof = await runCli(["cancel", spoofRunId, "--json"], h.env, h.repoDir);
  assert.equal(cnSpoof.code, 1, cnSpoof.stdout);
  const cnSpoofJson = JSON.parse(cnSpoof.stdout) as { state: string; signalled: boolean; pid_mismatch?: boolean };
  assert.equal(cnSpoofJson.state, "crashed");
  assert.equal(cnSpoofJson.signalled, false);
  assert.equal(cnSpoofJson.pid_mismatch, true);
  assert.equal(isPidAlive(spoofPid), true, "cancel must never kill spoofed node -e process");
});

test("Astra #2 + Neon #3 + Qwen B2: post-SIGTERM unverified refuses synthesis/SIGKILL with exit 1; wedged worker escalates to SIGKILL", { skip: process.platform === "win32" }, async (t) => {
  assert.ok(CANCEL_KILL_WAIT_MS >= 1000);
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);

  // 1. Astra #2: initial ps returns match -> SIGTERM sent -> subsequent ps returns EPERM ("unverified")
  // while process is still alive (trapping SIGTERM). Must NEVER synthesize INTERRUPTED/sweep_ok:true,
  // must NEVER send SIGKILL, must exit 1 with state="cancelling", stopped=false, pid_unverified=true!
  const unvRunId = "20261228-120000-postunv-direct";
  const unvRunDir = join(h.stateDir, "runs", unvRunId);
  mkdirSync(unvRunDir, { recursive: true, mode: 0o700 });
  writeLifecycle(unvRunDir, "active");

  const trapScript = join(h.root, "trap-dir", "ds-worker.mjs");
  mkdirSync(join(h.root, "trap-dir"), { recursive: true, mode: 0o700 });
  const trapArmed = join(h.root, "trap-armed");
  writeFileSync(
    trapScript,
    `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
writeFileSync(${JSON.stringify(trapArmed)}, "1");
setTimeout(() => {}, 30000);
`,
    { mode: 0o700 },
  );
  const trapChild = spawn(
    process.execPath,
    [trapScript, "direct", "--internal-detached-run", unvRunId],
    { detached: true, stdio: "ignore" },
  );
  const trapPid = trapChild.pid!;
  trapChild.unref();
  t.after(() => {
    try { process.kill(-trapPid, "SIGKILL"); } catch {}
    try { process.kill(trapPid, "SIGKILL"); } catch {}
  });
  const armEnd = Date.now() + 5000;
  while (!existsSync(trapArmed) && Date.now() < armEnd) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(existsSync(trapArmed), true, "trapped child did not arm SIGTERM handler");

  writeDetachedMetaAtomic(unvRunDir, {
    schema_version: 1,
    run: unvRunId,
    role: "direct",
    pid: trapPid,
    started_at: new Date(Date.now() - 2000).toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(unvRunDir, "result.json"),
    stdout_log: join(unvRunDir, "detached.stdout.log"),
    stderr_log: join(unvRunDir, "detached.stderr.log"),
    script_path: trapScript,
  });

  // Stateful ps shim: first 2 calls (initial comm= and args=) succeed via real /bin/ps,
  // all subsequent calls (post-SIGTERM) fail with EPERM!
  const fakeBin = join(h.root, "post-unv-bin");
  mkdirSync(fakeBin, { recursive: true, mode: 0o700 });
  const countFile = join(h.root, "ps-call-count");
  writeFileSync(
    join(fakeBin, "ps"),
    process.platform === "linux"
      ? `#!/bin/sh
echo 'ps: Operation not permitted' >&2
exit 1
`
      : `#!/bin/sh
n=0
if [ -f ${JSON.stringify(countFile)} ]; then
  n=$(cat ${JSON.stringify(countFile)})
fi
n=$((n + 1))
printf '%s' "$n" > ${JSON.stringify(countFile)}
if [ "$n" -le 2 ]; then
  exec /bin/ps "$@"
fi
echo 'ps: Operation not permitted' >&2
exit 1
`,
    { mode: 0o755 },
  );
  const postUnvEnv: NodeJS.ProcessEnv = { ...h.env, PATH: `${fakeBin}:${h.env.PATH ?? "/usr/bin:/bin"}` };
  const snap = readConfigSnapshot(h.configFile);
  let unvOut = "";
  const unvCode = await withProcfsDenied(
    trapPid,
    "EACCES",
    () =>
      runCancel(h.stateDir, [unvRunId, "--json"], {
        cwd: h.repoDir,
        snapshot: snap,
        env: postUnvEnv,
        stdout: { write: (chunk: string) => { unvOut += chunk; return true; } },
      }),
    1,
  );
  assert.equal(unvCode, 1, `expected exit 1 on post-SIGTERM unverified, got ${unvCode}: ${unvOut}`);
  const unvJson = JSON.parse(unvOut) as {
    state: string;
    signalled: boolean;
    stopped: boolean;
    pid_unverified?: boolean;
  };
  assert.equal(unvJson.state, "cancelling");
  assert.equal(unvJson.signalled, true);
  assert.equal(unvJson.stopped, false);
  assert.equal(unvJson.pid_unverified, true);
  assert.equal(readResultFile(unvRunDir), null, "must NEVER synthesize result.json on post-SIGTERM unverified");
  assert.equal(readDetachedMeta(unvRunDir)?.state, "running", "must NOT mark detached.json completed");
  assert.equal(isPidAlive(trapPid), true, "must NEVER send SIGKILL when post-SIGTERM identity is unverified");

  // 2. Qwen B2: wedged worker ignoring SIGTERM with verified match -> escalates to SIGKILL
  // after CANCEL_WAIT_MS and writes clean INTERRUPTED result!
  const wedgeRunId = "20261228-120000-wedged-direct";
  const wedgeRunDir = join(h.stateDir, "runs", wedgeRunId);
  mkdirSync(wedgeRunDir, { recursive: true, mode: 0o700 });
  writeLifecycle(wedgeRunDir, "active");

  const wedgeArmed = join(h.root, "wedge-armed");
  const wedgeScript = join(h.root, "wedge-dir", "ds-worker.mjs");
  mkdirSync(join(h.root, "wedge-dir"), { recursive: true, mode: 0o700 });
  writeFileSync(
    wedgeScript,
    `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
writeFileSync(${JSON.stringify(wedgeArmed)}, "1");
setTimeout(() => {}, 30000);
`,
    { mode: 0o700 },
  );
  const wedgeChild = spawn(
    process.execPath,
    [wedgeScript, "direct", "--internal-detached-run", wedgeRunId],
    { detached: true, stdio: "ignore" },
  );
  const wedgeExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    wedgeChild.once("exit", (code, signal) => resolveExit({ code, signal }));
  });
  const wedgePid = wedgeChild.pid!;
  wedgeChild.unref();
  t.after(() => {
    try { process.kill(-wedgePid, "SIGKILL"); } catch {}
    try { process.kill(wedgePid, "SIGKILL"); } catch {}
  });
  const wArmEnd = Date.now() + 5000;
  while (!existsSync(wedgeArmed) && Date.now() < wArmEnd) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(existsSync(wedgeArmed), true);

  writeDetachedMetaAtomic(wedgeRunDir, {
    schema_version: 1,
    run: wedgeRunId,
    role: "direct",
    pid: wedgePid,
    started_at: new Date(Date.now() - 2000).toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(wedgeRunDir, "result.json"),
    stdout_log: join(wedgeRunDir, "detached.stdout.log"),
    stderr_log: join(wedgeRunDir, "detached.stderr.log"),
    script_path: wedgeScript,
  });

  let wedgeOut = "";
  const wedgeCode = await runCancel(h.stateDir, [wedgeRunId, "--json"], {
    cwd: h.repoDir,
    snapshot: snap,
    env: h.env,
    stdout: { write: (chunk: string) => { wedgeOut += chunk; return true; } },
  });
  assert.equal(wedgeCode, 0, `expected exit 0 after SIGKILL escalation, got ${wedgeCode}: ${wedgeOut}`);
  const wedgeJson = JSON.parse(wedgeOut) as {
    state: string;
    signalled: boolean;
    stopped: boolean;
    outcome: string;
    exit: number;
    escalated_sigkill?: boolean;
  };
  assert.equal(wedgeJson.state, "cancelled");
  assert.equal(wedgeJson.signalled, true);
  assert.equal(wedgeJson.stopped, true);
  assert.equal(wedgeJson.outcome, "INTERRUPTED");
  assert.equal(wedgeJson.exit, 130);
  assert.equal(wedgeJson.escalated_sigkill, true);
  const wedgeExited = await Promise.race([
    wedgeExit,
    new Promise<null>((r) => setTimeout(() => r(null), 2000)),
  ]);
  assert.ok(wedgeExited !== null, "wedged worker must exit after SIGKILL escalation");
  assert.equal(wedgeExited.signal, "SIGKILL", "wedged worker must be terminated specifically by SIGKILL");
  assert.equal(isPidAlive(wedgePid), false, "wedged worker must be terminated by SIGKILL escalation");
  const wedgeRes = readResultFile(wedgeRunDir);
  assert.ok(wedgeRes !== null);
  assert.equal(wedgeRes.data.outcome, "INTERRUPTED");
  assert.equal(readDetachedMeta(wedgeRunDir)?.state, "completed");
});

test("Neon #1 + Astra #16: ps identity blocks relative/prefix/flag spoofing, matches space+dash via script_path, and returns unverified when ambiguous", { skip: process.platform === "win32" }, async (t) => {
  const runId = "20261228-120000-neon1-direct";
  const nodeBin = "/usr/local/bin/node";
  const realScript = "/opt/ds-worker/skills/worker/lib/ds-worker.mjs";
  const dashScript = "/opt/Work -Copy/lib/ds-worker.mjs";

  // Neon #1: relative script spoofing, prefix command spoofing, and flags before --internal-detached-run MUST mismatch!
  const spoofLines = [
    `${nodeBin} ./ds-worker.mjs direct --internal-detached-run ${runId}`,
    `${nodeBin} ds-worker.mjs direct --internal-detached-run ${runId}`,
    `${nodeBin} skills/worker/lib/ds-worker.mjs direct --internal-detached-run ${runId}`,
    `${nodeBin} other.mjs skills/worker/lib/ds-worker.mjs direct --internal-detached-run ${runId}`,
    `${nodeBin} /tmp/other.mjs skills/worker/lib/ds-worker.mjs direct --internal-detached-run ${runId}`,
    `${nodeBin} /tmp/other.mjs ./ds-worker.mjs direct --internal-detached-run ${runId}`,
    `${nodeBin} ${realScript} direct --model foo --internal-detached-run ${runId}`,
    `${nodeBin} ${realScript} direct --json --internal-detached-run ${runId}`,
    `${nodeBin} ${realScript} --internal-detached-run ${runId}`,
  ];
  for (const line of spoofLines) {
    assert.equal(classifyDetachedRunPsArgs(line, runId, nodeBin), "mismatch", `expected mismatch for: ${line}`);
    assert.equal(matchesDetachedRunPsArgs(line, runId, nodeBin), false, `expected false for: ${line}`);
  }

  // Astra #16: space+dash install path `/opt/Work -Copy/lib/ds-worker.mjs`
  const dashLine = `${nodeBin} ${dashScript} direct --internal-detached-run ${runId} --max-runtime 3600 -`;
  assert.equal(classifyDetachedRunPsArgs(dashLine, runId, nodeBin, dashScript), "match");
  assert.equal(matchesDetachedRunPsArgs(dashLine, runId, nodeBin, dashScript), true);
  assert.equal(classifyDetachedRunPsArgs(dashLine, runId, nodeBin, realScript), "mismatch");
  // Without script_path, genuinely ambiguous space+dash path returns "unverified" (NOT "mismatch"!)
  assert.equal(classifyDetachedRunPsArgs(dashLine, runId, nodeBin), "unverified");
  assert.equal(matchesDetachedRunPsArgs(dashLine, runId, nodeBin), false);

  // Live OS process in a real `Work -Copy` directory
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);
  const dashDir = join(h.root, "Work -Copy", "lib");
  mkdirSync(dashDir, { recursive: true, mode: 0o700 });
  const liveDashScript = join(dashDir, "ds-worker.mjs");
  writeFileSync(liveDashScript, "setTimeout(() => {}, 30000);\n", { mode: 0o700 });

  const liveRunId = "20261228-120000-dashcopy-direct";
  const liveRunDir = join(h.stateDir, "runs", liveRunId);
  mkdirSync(liveRunDir, { recursive: true, mode: 0o700 });
  writeLifecycle(liveRunDir, "active");

  const child = spawn(
    process.execPath,
    [liveDashScript, "direct", "--internal-detached-run", liveRunId, "--max-runtime", "60", "-"],
    { detached: true, stdio: "ignore" },
  );
  const childExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    child.once("exit", (code, signal) => resolveExit({ code, signal }));
  });
  const pid = child.pid!;
  child.unref();
  t.after(() => {
    try { process.kill(-pid, "SIGKILL"); } catch {}
    try { process.kill(pid, "SIGKILL"); } catch {}
  });

  // Without script_path on macOS ps, verify returns "unverified" (not "mismatch") and status does NOT finalize lifecycle!
  if (process.platform === "darwin") {
    writeDetachedMetaAtomic(liveRunDir, {
      schema_version: 1,
      run: liveRunId,
      role: "direct",
      pid,
      started_at: new Date(Date.now() - 10_000).toISOString(),
      state: "running",
      dir: h.repoDir,
      fail_on_verdict: false,
      json_mode: true,
      result_path: join(liveRunDir, "result.json"),
      stdout_log: join(liveRunDir, "detached.stdout.log"),
      stderr_log: join(liveRunDir, "detached.stderr.log"),
    });
    assert.equal(
      verifyDetachedProcessIdentity(h.stateDir, liveRunDir, { pid, run: liveRunId }, h.env),
      "unverified",
    );
    const snap = readConfigSnapshot(h.configFile);
    let stNoPathOut = "";
    runStatus(h.stateDir, [liveRunId, "--json"], {
      cwd: h.repoDir,
      snapshot: snap,
      env: h.env,
      stdout: { write: (c: string) => { stNoPathOut += c; return true; } },
    });
    assert.equal(readLifecycle(liveRunDir)?.state, "active", `unverified must not finalize lifecycle: ${stNoPathOut}`);
  }

  // With script_path recorded (as spawnDetachedRun always does), matches cleanly -> status running (0), cancel stops cleanly!
  writeDetachedMetaAtomic(liveRunDir, {
    schema_version: 1,
    run: liveRunId,
    role: "direct",
    pid,
    started_at: new Date(Date.now() - 10_000).toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(liveRunDir, "result.json"),
    stdout_log: join(liveRunDir, "detached.stdout.log"),
    stderr_log: join(liveRunDir, "detached.stderr.log"),
    script_path: liveDashScript,
  });
  assert.equal(
    verifyDetachedProcessIdentity(h.stateDir, liveRunDir, { pid, run: liveRunId, script_path: liveDashScript }, h.env),
    "match",
  );
  const snap = readConfigSnapshot(h.configFile);
  let stOut = "";
  const stCode = runStatus(h.stateDir, [liveRunId, "--json"], {
    cwd: h.repoDir,
    snapshot: snap,
    env: h.env,
    stdout: { write: (c: string) => { stOut += c; return true; } },
  });
  assert.equal(stCode, 0, stOut);
  assert.equal(JSON.parse(stOut).state, "running");

  let cnOut = "";
  const cnCode = await runCancel(h.stateDir, [liveRunId, "--json"], {
    cwd: h.repoDir,
    snapshot: snap,
    env: h.env,
    stdout: { write: (c: string) => { cnOut += c; return true; } },
  });
  assert.equal(cnCode, 0, cnOut);
  assert.equal(JSON.parse(cnOut).stopped, true);
  const childExited = await Promise.race([
    childExit,
    new Promise<null>((r) => setTimeout(() => r(null), 2000)),
  ]);
  assert.ok(childExited !== null, "dash-path child should exit on cancel");
  assert.equal(isPidAlive(pid), false);

  // Verify real detached spawn records script_path in detached.json
  const realLaunch = await runCli(["direct", "--detach", "--json", "record script_path"], h.env, h.repoDir);
  assert.equal(realLaunch.code, 0, realLaunch.stderr);
  const realLaunched = JSON.parse(realLaunch.stdout) as { run: string; run_dir: string };
  const recordedMeta = readDetachedMeta(realLaunched.run_dir);
  assert.ok(recordedMeta !== null && typeof recordedMeta.script_path === "string" && recordedMeta.script_path.startsWith("/"));
  await runCli(["wait", realLaunched.run, "--timeout", "10", "--poll-ms", "50", "--json"], h.env, h.repoDir);
});

test("Astra #4: staged .result.staged.json is promoted and returned as completed when worker dies before rename", { skip: process.platform === "win32" }, async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);
  const snap = readConfigSnapshot(h.configFile);

  const sleeper = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const deadPid = sleeper.pid!;
  await new Promise<void>((r) => sleeper.once("close", () => r()));

  // 1. Valid .result.staged.json with completed detached.json -> atomically promoted to result.json
  const runId = "20261228-120000-staged-direct";
  const runDir = join(h.stateDir, "runs", runId);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  writeLifecycle(runDir, "finalized");
  writeDetachedMetaAtomic(runDir, {
    schema_version: 1,
    run: runId,
    role: "direct",
    pid: deadPid,
    started_at: new Date(Date.now() - 3000).toISOString(),
    state: "completed",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(runDir, "result.json"),
    stdout_log: join(runDir, "detached.stdout.log"),
    stderr_log: join(runDir, "detached.stderr.log"),
    exit: 0,
    outcome: "CLEAN_RESULT",
    verdict: null,
    finished_at: new Date().toISOString(),
  });
  writeFileSync(
    join(runDir, STAGED_RESULT_FILENAME),
    JSON.stringify({
      schema_version: 2,
      role: "direct",
      outcome: "CLEAN_RESULT",
      execution: "completed",
      verdict: null,
      exit: 0,
      status: "completed",
      errors: [],
      sweep_ok: true,
      survivors: [],
      changed_files: null,
      patch: null,
      patch_sha256: null,
      verify: null,
      verify_changes: null,
      run: runId,
      text: "recovered from staged result",
    }),
    { mode: 0o600 },
  );

  const { inspection } = inspectDetachedRun(h.stateDir, runDir, runId, snap, h.env);
  assert.equal(inspection.state, "completed");
  assert.equal(inspection.outcome, "CLEAN_RESULT");
  assert.equal(inspection.exit, 0);
  assert.equal(inspection.result.text, "recovered from staged result");
  assert.equal(existsSync(join(runDir, "result.json")), true, "staged result should be promoted to result.json");
  assert.equal(existsSync(join(runDir, STAGED_RESULT_FILENAME)), false, "staged file should be unlinked after promotion");

  // 2. M7 (Astra #10): ENOTSUP on linkSync falls back to renameSync (publishing real result.json on disk);
  //    if publication on disk fails (read-only dir), NEVER return an in-memory-only completed result!
  {
    const req = createRequire(import.meta.url);
    const fsCjs = req("node:fs") as { linkSync: typeof import("node:fs").linkSync };
    const origLink = fsCjs.linkSync;

    // 2a. ENOTSUP on linkSync in writable dir -> falls back to renameSync and confirms on-disk result.json
    const enotsupRunId = "20261228-120000-staged-enotsup-direct";
    const enotsupRunDir = join(h.stateDir, "runs", enotsupRunId);
    mkdirSync(enotsupRunDir, { recursive: true, mode: 0o700 });
    writeLifecycle(enotsupRunDir, "finalized");
    writeDetachedMetaAtomic(enotsupRunDir, {
      schema_version: 1,
      run: enotsupRunId,
      role: "direct",
      pid: deadPid,
      started_at: new Date(Date.now() - 3000).toISOString(),
      state: "completed",
      dir: h.repoDir,
      fail_on_verdict: false,
      json_mode: true,
      result_path: join(enotsupRunDir, "result.json"),
      stdout_log: join(enotsupRunDir, "detached.stdout.log"),
      stderr_log: join(enotsupRunDir, "detached.stderr.log"),
      exit: 0,
      outcome: "CLEAN_RESULT",
      verdict: null,
      finished_at: new Date().toISOString(),
    });
    writeFileSync(
      join(enotsupRunDir, STAGED_RESULT_FILENAME),
      JSON.stringify({
        schema_version: 2, role: "direct", outcome: "CLEAN_RESULT", execution: "completed",
        verdict: null, exit: 0, status: "completed", errors: [], sweep_ok: true, survivors: [],
        changed_files: null, patch: null, patch_sha256: null, verify: null, verify_changes: null,
        run: enotsupRunId, text: "enotsup-rename-fallback",
      }),
      { mode: 0o600 },
    );
    fsCjs.linkSync = (function (this: unknown, src: Parameters<typeof origLink>[0], dst: Parameters<typeof origLink>[1]) {
      if (String(dst) === join(enotsupRunDir, "result.json")) {
        throw Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP" });
      }
      return origLink.call(this, src, dst);
    }) as typeof origLink;
    syncBuiltinESMExports();
    try {
      const enInsp = inspectDetachedRun(h.stateDir, enotsupRunDir, enotsupRunId, snap, h.env).inspection;
      assert.equal(enInsp.state, "completed");
      assert.equal(enInsp.result.text, "enotsup-rename-fallback");
      assert.equal(existsSync(join(enotsupRunDir, "result.json")), true, "renameSync fallback must publish result.json on disk");
    } finally {
      fsCjs.linkSync = origLink;
      syncBuiltinESMExports();
    }

    // 2b. Read-only directory (both linkSync and renameSync fail with EACCES) -> must NOT lie that result.json exists!
    if (process.getuid?.() !== 0) {
      const roRunId = "20261228-120000-staged-ro-direct";
      const roRunDir = join(h.stateDir, "runs", roRunId);
      mkdirSync(roRunDir, { recursive: true, mode: 0o700 });
      t.after(() => { try { chmodSync(roRunDir, 0o700); } catch {} });
      writeLifecycle(roRunDir, "finalized");
      writeDetachedMetaAtomic(roRunDir, {
        schema_version: 1,
        run: roRunId,
        role: "direct",
        pid: deadPid,
        started_at: new Date(Date.now() - 3000).toISOString(),
        state: "completed",
        dir: h.repoDir,
        fail_on_verdict: false,
        json_mode: true,
        result_path: join(roRunDir, "result.json"),
        stdout_log: join(roRunDir, "detached.stdout.log"),
        stderr_log: join(roRunDir, "detached.stderr.log"),
        exit: 0,
        outcome: "CLEAN_RESULT",
        verdict: null,
        finished_at: new Date().toISOString(),
      });
      writeFileSync(
        join(roRunDir, STAGED_RESULT_FILENAME),
        JSON.stringify({
          schema_version: 2, role: "direct", outcome: "CLEAN_RESULT", execution: "completed",
          verdict: null, exit: 0, status: "completed", errors: [], sweep_ok: true, survivors: [],
          changed_files: null, patch: null, patch_sha256: null, verify: null, verify_changes: null,
          run: roRunId, text: "ro-staged",
        }),
        { mode: 0o600 },
      );
      chmodSync(roRunDir, 0o500);
      try {
        assert.equal(readOrPromoteFinalizedResult(roRunDir, roRunId, true), null, "failed disk publication must return null");
        assert.throws(
          () => inspectDetachedRun(h.stateDir, roRunDir, roRunId, snap, h.env),
          (err: unknown) => err instanceof DetachRefusalError && err.code === 1 && /could not finalize result/i.test(err.message),
          "must surface publish_error instead of falsely reporting completed or crashed",
        );
        assert.equal(existsSync(join(roRunDir, "result.json")), false);
      } finally {
        chmodSync(roRunDir, 0o700);
      }
    }
  }

  // 3. Mismatched `run` or symlink `.result.staged.json` is rejected (never promoted!)
  const badRunId = "20261228-120000-staged-bad-direct";
  const badRunDir = join(h.stateDir, "runs", badRunId);
  mkdirSync(badRunDir, { recursive: true, mode: 0o700 });
  writeLifecycle(badRunDir, "finalized");
  writeDetachedMetaAtomic(badRunDir, {
    schema_version: 1,
    run: badRunId,
    role: "direct",
    pid: deadPid,
    started_at: new Date(Date.now() - 3000).toISOString(),
    state: "completed",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(badRunDir, "result.json"),
    stdout_log: join(badRunDir, "detached.stdout.log"),
    stderr_log: join(badRunDir, "detached.stderr.log"),
    exit: 0,
    outcome: "CLEAN_RESULT",
    verdict: null,
    finished_at: new Date().toISOString(),
  });
  writeFileSync(
    join(badRunDir, STAGED_RESULT_FILENAME),
    JSON.stringify({ schema_version: 2, role: "direct", outcome: "CLEAN_RESULT", exit: 0, run: "other-run-id", text: "wrong run" }),
    { mode: 0o600 },
  );
  assert.throws(
    () => inspectDetachedRun(h.stateDir, badRunDir, badRunId, snap, h.env),
    (err: unknown) => err instanceof DetachRefusalError && err.code === 1 && /staged result is invalid or corrupt/i.test(err.message),
  );
  assert.equal(existsSync(join(badRunDir, "result.json")), false);

  const symRunId = "20261228-120000-staged-sym-direct";
  const symRunDir = join(h.stateDir, "runs", symRunId);
  mkdirSync(symRunDir, { recursive: true, mode: 0o700 });
  writeLifecycle(symRunDir, "finalized");
  writeDetachedMetaAtomic(symRunDir, {
    schema_version: 1,
    run: symRunId,
    role: "direct",
    pid: deadPid,
    started_at: new Date(Date.now() - 3000).toISOString(),
    state: "completed",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(symRunDir, "result.json"),
    stdout_log: join(symRunDir, "detached.stdout.log"),
    stderr_log: join(symRunDir, "detached.stderr.log"),
    exit: 0,
    outcome: "CLEAN_RESULT",
    verdict: null,
    finished_at: new Date().toISOString(),
  });
  const decoy = join(h.root, "staged-decoy.json");
  writeFileSync(decoy, JSON.stringify({ schema_version: 2, role: "direct", outcome: "CLEAN_RESULT", exit: 0, run: symRunId, text: "decoy" }), { mode: 0o600 });
  symlinkSync(decoy, join(symRunDir, STAGED_RESULT_FILENAME));
  assert.throws(
    () => inspectDetachedRun(h.stateDir, symRunDir, symRunId, snap, h.env),
    (err: unknown) => err instanceof DetachRefusalError && err.code === 1 && /staged result is invalid or corrupt/i.test(err.message),
  );
  assert.equal(existsSync(join(symRunDir, "result.json")), false);
});

test("Astra #10: RESULT_MAX_BYTES enforced UTF-8-safely before publishing result.json", async (t) => {
  assert.equal(RESULT_MAX_BYTES, 16 * 1024 * 1024);

  // 1. Unit check on serializeBoundedResultJson with multi-byte UTF-8 emojis & JSON-escaped chars
  const smallLimit = 512;
  const bigEmojiRecord = {
    schema_version: 2,
    role: "direct",
    outcome: "CLEAN_RESULT",
    exit: 0,
    run: "20261228-120000-big-direct",
    text: "🚀\n\"\\".repeat(200),
  };
  const serialized = serializeBoundedResultJson(bigEmojiRecord, (s) => s, smallLimit);
  assert.ok(Buffer.byteLength(serialized, "utf8") <= smallLimit, `expected <= ${smallLimit} bytes, got ${Buffer.byteLength(serialized, "utf8")}`);
  const parsed = JSON.parse(serialized) as { text: string; outcome: string; run: string };
  assert.equal(parsed.outcome, "CLEAN_RESULT");
  assert.equal(parsed.run, "20261228-120000-big-direct");
  assert.match(parsed.text, /truncated: result\.json exceeded 16 MiB limit/);
  assert.equal(parsed.text.includes("\uFFFD"), false, "must not split UTF-8 characters");
  for (let i = 0; i < parsed.text.length; i += 1) {
    const c = parsed.text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = parsed.text.charCodeAt(i + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, "must not leave lone high surrogate");
      i += 1;
    } else {
      assert.ok(!(c >= 0xdc00 && c <= 0xdfff), "must not leave lone low surrogate");
    }
  }

  // 2. End-to-end detached direct run returning >16 MiB response text stays <= 16 MiB & readable by status/wait!
  const hugeText = "A".repeat(16 * 1024 * 1024 + 8192);
  const mock = await startMockServer(t, (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      choices: [{ index: 0, message: { role: "assistant", content: hugeText }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 100, total_tokens: 110 },
    }));
  });
  const h = createHarness(t, mock.endpoint);
  const bigCfg = join(h.root, "big-cfg");
  writeFileSync(
    bigCfg,
    `DS_MODEL=mock-model\nDS_ENDPOINT=${mock.endpoint}\nDS_CONTEXT_WINDOW=10000000\nDS_MAX_OUTPUT_TOKENS=5000000\nDS_TOKEN_BUDGET=20000000\n`,
    { mode: 0o600 },
  );
  const bigEnv = { ...h.env, DS_CONFIG: bigCfg };

  const launch = await runCli(["direct", "--detach", "--json", "return 16 MiB"], bigEnv, h.repoDir);
  assert.equal(launch.code, 0, launch.stderr);
  const { run, run_dir } = JSON.parse(launch.stdout) as { run: string; run_dir: string };

  const waited = await runCli(["wait", run, "--timeout", "20", "--poll-ms", "100", "--json"], bigEnv, h.repoDir);
  assert.equal(waited.code, 0, `wait failed on 16 MiB result: ${waited.stderr}`);
  const resultStat = statSync(join(run_dir, "result.json"));
  assert.ok(resultStat.size <= RESULT_MAX_BYTES, `result.json exceeded 16 MiB: ${resultStat.size}`);
  const readBack = readResultFile(run_dir);
  assert.ok(readBack !== null, "readResultFile must read bounded result.json");
  assert.match(String(readBack.data.text), /truncated: result\.json exceeded 16 MiB limit/);

  const st = await runCli(["status", run, "--json"], bigEnv, h.repoDir);
  assert.equal(st.code, 0, st.stderr);
  assert.equal(JSON.parse(st.stdout).state, "completed");
});

test("Astra #11: runCancel fails with exit 1 and does NOT mark detached.json completed when synthetic result.json write fails", { skip: process.platform === "win32" }, async (t) => {
  if (process.getuid?.() === 0) return; // root bypasses chmod 0500 write denial
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);
  const snap = readConfigSnapshot(h.configFile);

  const runId = "20261228-120000-nowrite-direct";
  const runDir = join(h.stateDir, "runs", runId);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  t.after(() => { try { chmodSync(runDir, 0o700); } catch {} });
  writeLifecycle(runDir, "active");

  const dummyScript = join(h.root, "nowrite-worker", "ds-worker.mjs");
  mkdirSync(join(h.root, "nowrite-worker"), { recursive: true, mode: 0o700 });
  writeFileSync(dummyScript, "setTimeout(() => {}, 30000);\n", { mode: 0o700 });
  const child = spawn(
    process.execPath,
    [dummyScript, "direct", "--internal-detached-run", runId],
    { detached: true, stdio: "ignore" },
  );
  const childExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    child.once("exit", (code, signal) => resolveExit({ code, signal }));
  });
  const pid = child.pid!;
  child.unref();
  t.after(() => {
    try { process.kill(-pid, "SIGKILL"); } catch {}
    try { process.kill(pid, "SIGKILL"); } catch {}
  });

  writeDetachedMetaAtomic(runDir, {
    schema_version: 1,
    run: runId,
    role: "direct",
    pid,
    started_at: new Date(Date.now() - 1000).toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(runDir, "result.json"),
    stdout_log: join(runDir, "detached.stdout.log"),
    stderr_log: join(runDir, "detached.stderr.log"),
    script_path: dummyScript,
  });

  // Make runDir read-only so creating `.result-*` fails cleanly (simulating ENOSPC/EACCES write failure)
  chmodSync(runDir, 0o500);

  let out = "";
  let code = -1;
  try {
    code = await runCancel(h.stateDir, [runId, "--json"], {
      cwd: h.repoDir,
      snapshot: snap,
      env: h.env,
      stdout: { write: (c: string) => { out += c; return true; } },
    });
  } finally {
    chmodSync(runDir, 0o700);
  }
  assert.equal(code, 1, `expected exit 1 on synthetic result write failure, got ${code}: ${out}`);
  const parsed = JSON.parse(out) as { state: string; stopped: boolean; error?: string };
  assert.equal(parsed.state, "error");
  assert.equal(parsed.stopped, true);
  assert.ok(typeof parsed.error === "string" && parsed.error.length > 0);
  assert.equal(readResultFile(runDir), null);
  assert.equal(readDetachedMeta(runDir)?.state, "running", "must NOT mark detached.json completed when result.json write failed");
});

test("Qwen B5: allocateDetachedRunDir writes starting/pid=0 placeholder handled cleanly by status and cancel", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);
  const snap = readConfigSnapshot(h.configFile);

  // 1. allocateDetachedRunDir immediately creates detached.json placeholder with state="starting", pid=0
  const alloc = allocateDetachedRunDir(h.stateDir, "direct", { dir: h.repoDir, jsonMode: true });
  const initMeta = readDetachedMeta(alloc.runDir);
  assert.ok(initMeta !== null);
  assert.equal(initMeta.state, "starting");
  assert.equal(initMeta.pid, 0);

  // 2. Dead launcher (lifecycle.pid dead, no worker lock): status reports crashed & finalizes lifecycle;
  // cancel reports crashed (exit 1, NOT exit 2 invalid pid)
  const dead = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const deadPid = dead.pid!;
  await new Promise<void>((r) => dead.once("close", () => r()));
  writeFileSync(
    join(alloc.runDir, "lifecycle.json"),
    `${JSON.stringify({ schema_version: 1, state: "active", pid: deadPid, updated_at: new Date(Date.now() - 5000).toISOString() }, null, 2)}\n`,
    { mode: 0o600 },
  );

  const deadInsp = inspectDetachedRun(h.stateDir, alloc.runDir, alloc.run, snap, h.env).inspection;
  assert.equal(deadInsp.state, "crashed");
  assert.equal(readLifecycle(alloc.runDir)?.state, "finalized");

  // Reset lifecycle to active deadPid to verify runCancel also handles starting/pid=0 cleanly
  writeFileSync(
    join(alloc.runDir, "lifecycle.json"),
    `${JSON.stringify({ schema_version: 1, state: "active", pid: deadPid, updated_at: new Date(Date.now() - 5000).toISOString() }, null, 2)}\n`,
    { mode: 0o600 },
  );
  let cnDeadOut = "";
  const cnDeadCode = await runCancel(h.stateDir, [alloc.run, "--json"], {
    cwd: h.repoDir,
    snapshot: snap,
    env: h.env,
    stdout: { write: (c: string) => { cnDeadOut += c; return true; } },
  });
  assert.equal(cnDeadCode, 1, cnDeadOut);
  assert.equal(JSON.parse(cnDeadOut).state, "crashed");
  assert.equal(readLifecycle(alloc.runDir)?.state, "finalized");

  // 3. Starting placeholder where worker ALREADY started and acquired run lock:
  // inspectDetachedRun sees running with worker PID, and runCancel verifies & cancels it!
  const alloc2 = allocateDetachedRunDir(h.stateDir, "direct", { dir: h.repoDir, jsonMode: true });
  const workerScript = join(h.root, "b5-worker", "ds-worker.mjs");
  mkdirSync(join(h.root, "b5-worker"), { recursive: true, mode: 0o700 });
  const ready = join(h.root, "b5-ready");
  const applyUrl = new URL("../../src/apply/apply.mjs", import.meta.url).href;
  writeFileSync(workerScript, `
    import { writeFileSync } from "node:fs";
    import { lock } from ${JSON.stringify(applyUrl)};
    const key = ${JSON.stringify(alloc2.runDir)};
    const release = lock(${JSON.stringify(h.stateDir)}, key, key, [], "reader");
    writeFileSync(${JSON.stringify(ready)}, "ready");
    setTimeout(release, 30000);
  `, { mode: 0o700 });
  writeDetachedMetaAtomic(alloc2.runDir, {
    ...readDetachedMeta(alloc2.runDir)!,
    script_path: workerScript,
  });

  const liveChild = spawn(
    process.execPath,
    [workerScript, "direct", "--internal-detached-run", alloc2.run],
    { detached: true, stdio: "ignore" },
  );
  const liveExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    liveChild.once("exit", (code, signal) => resolveExit({ code, signal }));
  });
  const livePid = liveChild.pid!;
  liveChild.unref();
  t.after(() => {
    if (process.platform === "win32") return closeFixture(liveChild);
    try { process.kill(-livePid, "SIGKILL"); } catch {}
    try { process.kill(livePid, "SIGKILL"); } catch {}
  });
  const deadline = Date.now() + 10000;
  while (!existsSync(ready) && liveChild.exitCode === null && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(existsSync(ready), "child reader lock did not become ready");

  const liveInsp = inspectDetachedRun(h.stateDir, alloc2.runDir, alloc2.run, snap, h.env).inspection;
  assert.equal(liveInsp.state, "running");
  assert.equal(liveInsp.pid, livePid);

  let cnLiveOut = "";
  const cnLiveCode = await runCancel(h.stateDir, [alloc2.run, "--json"], {
    cwd: h.repoDir,
    snapshot: snap,
    env: h.env,
    stdout: { write: (c: string) => { cnLiveOut += c; return true; } },
  });
  if (process.platform === "win32") {
    assertUnconfirmed(cnLiveCode, cnLiveOut, liveChild);
    closeFixture(liveChild);
  } else {
    assert.equal(cnLiveCode, 0, cnLiveOut);
    assert.equal(JSON.parse(cnLiveOut).state, "cancelled");
    assert.equal(JSON.parse(cnLiveOut).stopped, true);
  }
  const liveExited = await Promise.race([
    liveExit,
    new Promise<null>((r) => setTimeout(() => r(null), 2000)),
  ]);
  assert.ok(liveExited !== null, "starting lock-holder worker should exit on cancel");
  assert.equal(isPidAlive(livePid), false);
});

test("Astra #21 + Helium #12: --help short-circuits preMaxRaw, missing/overflow --max-runtime messages, and MAX_SAFE_INTEGER cap prevents detached precision loss", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);

  // 1. -h / --help short-circuits BEFORE preMaxRaw validation even with bad DS_MAX_RUNTIME or --max-runtime 0
  const helpBadEnv = await runCli(["direct", "--help"], { ...h.env, DS_MAX_RUNTIME: "not-a-number" }, h.repoDir);
  assert.equal(helpBadEnv.code, 2);
  assert.match(helpBadEnv.stderr, /ds-worker — standalone/);
  assert.doesNotMatch(helpBadEnv.stderr, /time limits must be whole seconds/);

  const helpAfterZero = await runCli(["direct", "--max-runtime", "0", "-h"], h.env, h.repoDir);
  assert.equal(helpAfterZero.code, 2);
  assert.match(helpAfterZero.stderr, /ds-worker — standalone/);
  assert.doesNotMatch(helpAfterZero.stderr, /must be greater than zero/);

  // 2. Missing value for --max-runtime reports "--max-runtime needs a value"
  const missingMax = await runCli(["direct", "--max-runtime"], h.env, h.repoDir);
  assert.equal(missingMax.code, 2);
  assert.match(missingMax.stderr, /--max-runtime needs a value/);

  // 3. Distinct out-of-range vs zero errors, capped at Number.MAX_SAFE_INTEGER (9007199254740991)
  const zeroMax = await runCli(["direct", "--max-runtime", "0", "hi"], h.env, h.repoDir);
  assert.equal(zeroMax.code, 2);
  assert.match(zeroMax.stderr, /--max-runtime must be greater than zero/);

  const overflowMax = await runCli(["direct", "--max-runtime", "9223372036854775807", "hi"], h.env, h.repoDir);
  assert.equal(overflowMax.code, 2);
  assert.match(overflowMax.stderr, /--max-runtime is out of range/);

  const justOverSafeMax = await runCli(["direct", "--max-runtime", "9007199254740992", "hi"], h.env, h.repoDir);
  assert.equal(justOverSafeMax.code, 2);
  assert.match(justOverSafeMax.stderr, /--max-runtime is out of range/);

  const overflowIdle = await runCli(["explorer", "--dir", h.repoDir, "--idle-timeout", "9223372036854775807", "hi"], h.env, h.repoDir);
  assert.equal(overflowIdle.code, 2);
  assert.match(overflowIdle.stderr, /--idle-timeout is out of range/);

  const overflowProg = await runCli(["direct", "--progress-interval", "9223372036854775807", "hi"], h.env, h.repoDir);
  assert.equal(overflowProg.code, 2);
  assert.match(overflowProg.stderr, /--progress-interval is out of range/);

  // 4. Exact Number.MAX_SAFE_INTEGER round-trips cleanly through --detach -> buildDetachedChildArgs -> child parseArgs!
  const safeMax = String(Number.MAX_SAFE_INTEGER);
  const detLaunch = await runCli(
    ["direct", "--detach", "--max-runtime", safeMax, "--progress-interval", safeMax, "--json", "max safe int roundtrip"],
    h.env,
    h.repoDir,
  );
  assert.equal(detLaunch.code, 0, detLaunch.stderr);
  const { run } = JSON.parse(detLaunch.stdout) as { run: string };
  const detWait = await runCli(["wait", run, "--timeout", "10", "--poll-ms", "50", "--json"], h.env, h.repoDir);
  assert.equal(detWait.code, 0, detWait.stdout + detWait.stderr);
  assert.equal(JSON.parse(detWait.stdout).outcome, "CLEAN_RESULT");
});

test("H3 (Astra #2): macOS ps non-zombie empty-args S+ with live PID returns unverified (NEVER dead) and blocks synthetic INTERRUPTED", { skip: process.platform === "win32" }, async (t) => {
  if (process.platform === "linux") return;
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);
  const snap = readConfigSnapshot(h.configFile);

  const runId = "20261228-120000-h3-splus";
  const runDir = join(h.stateDir, "runs", runId);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  writeLifecycle(runDir, "active");

  const dummyScript = join(h.root, "h3-bin", "ds-worker.mjs");
  mkdirSync(join(h.root, "h3-bin"), { recursive: true, mode: 0o700 });
  writeFileSync(dummyScript, "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);\n", { mode: 0o700 });

  const child = spawn(
    process.execPath,
    [dummyScript, "direct", "--internal-detached-run", runId],
    { detached: true, stdio: "ignore" },
  );
  const pid = child.pid!;
  child.unref();
  t.after(() => {
    try { process.kill(-pid, "SIGKILL"); } catch {}
    try { process.kill(pid, "SIGKILL"); } catch {}
  });

  writeDetachedMetaAtomic(runDir, {
    schema_version: 1,
    run: runId,
    role: "direct",
    pid,
    started_at: new Date(Date.now() - 5000).toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(runDir, "result.json"),
    stdout_log: join(runDir, "detached.stdout.log"),
    stderr_log: join(runDir, "detached.stderr.log"),
    script_path: dummyScript,
  });

  // Fake ps: outputs non-zombie "S+" with empty field on post-SIGTERM calls (after initial match)
  const fakeBin = join(h.root, "h3-fake-bin");
  mkdirSync(fakeBin, { recursive: true, mode: 0o700 });
  const counterFile = join(h.root, "h3-ps-calls");
  writeFileSync(counterFile, "0");
  writeFileSync(
    join(fakeBin, "ps"),
    `#!/bin/sh
n=$(cat ${JSON.stringify(counterFile)})
n=$((n + 1))
echo "$n" > ${JSON.stringify(counterFile)}
if [ "$n" -le 2 ]; then
  exec /bin/ps "$@"
fi
echo "S+"
exit 0
`,
    { mode: 0o755 },
  );
  const fakeEnv = { ...h.env, PATH: `${fakeBin}:${h.env.PATH ?? "/usr/bin:/bin"}` };

  // Direct verify check once ps returns S+ -> must be "unverified", NEVER "dead"!
  const fakeSplusBin = join(h.root, "h3-splus-only");
  mkdirSync(fakeSplusBin, { recursive: true, mode: 0o700 });
  writeFileSync(join(fakeSplusBin, "ps"), "#!/bin/sh\necho 'S+'\nexit 0\n", { mode: 0o755 });
  assert.equal(
    verifyDetachedProcessIdentity(h.stateDir, runDir, { pid, run: runId, script_path: dummyScript }, { ...h.env, PATH: `${fakeSplusBin}:/usr/bin:/bin` }),
    "unverified",
  );

  // Confirmed zombie Z+ still returns "dead"
  const fakeZombieBin = join(h.root, "h3-zombie-only");
  mkdirSync(fakeZombieBin, { recursive: true, mode: 0o700 });
  writeFileSync(join(fakeZombieBin, "ps"), "#!/bin/sh\necho 'Z+'\nexit 0\n", { mode: 0o755 });
  assert.equal(
    verifyDetachedProcessIdentity(h.stateDir, runDir, { pid, run: runId, script_path: dummyScript }, { ...h.env, PATH: `${fakeZombieBin}:/usr/bin:/bin` }),
    "dead",
  );

  // runCancel sees initial match, sends SIGTERM, then gets S+ empty args -> MUST exit 1 state=cancelling, NEVER synthesize INTERRUPTED!
  let cancelOut = "";
  const cancelCode = await runCancel(h.stateDir, [runId, "--json"], {
    cwd: h.repoDir,
    snapshot: snap,
    env: fakeEnv,
    stdout: { write: (c: string) => { cancelOut += c; return true; } },
  });
  assert.equal(cancelCode, 1, cancelOut);
  const parsed = JSON.parse(cancelOut) as { state: string; stopped: boolean; pid_unverified?: boolean };
  assert.equal(parsed.state, "cancelling");
  assert.equal(parsed.stopped, false);
  assert.equal(parsed.pid_unverified, true);
  assert.equal(existsSync(join(runDir, "result.json")), false, "must NOT synthesize INTERRUPTED on S+ empty args");
});

test("H2 + M5 (Astra #3/#8, Sol #4, Qwen #3): FIRST status/wait/cancel recovers staged CLEAN_RESULT even with active lifecycle or running detached.json", { skip: process.platform === "win32" }, async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);
  const snap = readConfigSnapshot(h.configFile);

  const dead = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const deadPid = dead.pid!;
  await new Promise<void>((r) => dead.once("close", () => r()));

  const makeValidDirectStaged = (runId: string, text: string) => ({
    schema_version: 2,
    role: "direct",
    run: runId,
    outcome: "CLEAN_RESULT",
    execution: "completed",
    verdict: null,
    exit: 0,
    status: "completed",
    errors: [],
    sweep_ok: true,
    survivors: [],
    changed_files: null,
    patch: null,
    patch_sha256: null,
    verify: null,
    verify_changes: null,
    text,
  });

  // 1. Window B (Astra #8 / Sol #4): dead worker + active lifecycle + running detached.json + valid staged CLEAN_RESULT
  //    FIRST inspectDetachedRun MUST return completed (NOT crashed!), promote result.json, finalize lifecycle without crashed note!
  const runB = "20261228-120000-winb-direct";
  const dirB = join(h.stateDir, "runs", runB);
  mkdirSync(dirB, { recursive: true, mode: 0o700 });
  writeFileSync(join(dirB, "lifecycle.json"), JSON.stringify({ state: "active", pid: deadPid, updated_at: new Date(Date.now() - 3000).toISOString() }), { mode: 0o600 });
  writeDetachedMetaAtomic(dirB, {
    schema_version: 1, run: runB, role: "direct", pid: deadPid,
    started_at: new Date(Date.now() - 3000).toISOString(), state: "running", dir: h.repoDir,
    fail_on_verdict: false, json_mode: true, result_path: join(dirB, "result.json"),
    stdout_log: join(dirB, "detached.stdout.log"), stderr_log: join(dirB, "detached.stderr.log"),
  });
  writeFileSync(join(dirB, STAGED_RESULT_FILENAME), JSON.stringify(makeValidDirectStaged(runB, "window-b-first-call")), { mode: 0o600 });

  const firstB = inspectDetachedRun(h.stateDir, dirB, runB, snap, h.env).inspection;
  assert.equal(firstB.state, "completed", "FIRST inspection must recover staged result instead of crashing");
  assert.equal(firstB.outcome, "CLEAN_RESULT");
  assert.equal(firstB.result.text, "window-b-first-call");
  assert.equal(existsSync(join(dirB, "result.json")), true);
  assert.equal(readLifecycle(dirB)?.state, "finalized");
  assert.equal(readLifecycle(dirB)?.note, undefined, "lifecycle note must NOT be 'crashed'");
  assert.equal(readDetachedMeta(dirB)?.state, "completed");

  // 2. Window B foreground run (NO detached.json): dead active + valid staged CLEAN_RESULT -> FIRST inspectDetachedRun returns completed!
  const runFg = "20261228-120000-winb-fg";
  const dirFg = join(h.stateDir, "runs", runFg);
  mkdirSync(dirFg, { recursive: true, mode: 0o700 });
  writeFileSync(join(dirFg, "lifecycle.json"), JSON.stringify({ state: "active", pid: deadPid, updated_at: new Date(Date.now() - 3000).toISOString() }), { mode: 0o600 });
  writeFileSync(join(dirFg, STAGED_RESULT_FILENAME), JSON.stringify(makeValidDirectStaged(runFg, "window-b-fg")), { mode: 0o600 });

  const firstFg = inspectDetachedRun(h.stateDir, dirFg, runFg, snap, h.env).inspection;
  assert.equal(firstFg.state, "completed");
  assert.equal(firstFg.result.text, "window-b-fg");
  assert.equal(existsSync(join(dirFg, "result.json")), true);

  // 3. Window C (Astra #3 / Qwen #3): cancel when worker staged CLEAN_RESULT + finalized lifecycle + detached.json still running -> already_completed exit 0!
  const runC = "20261228-120000-winc-cancel";
  const dirC = join(h.stateDir, "runs", runC);
  mkdirSync(dirC, { recursive: true, mode: 0o700 });
  writeLifecycle(dirC, "finalized");
  writeDetachedMetaAtomic(dirC, {
    schema_version: 1, run: runC, role: "direct", pid: deadPid,
    started_at: new Date(Date.now() - 3000).toISOString(), state: "running", dir: h.repoDir,
    fail_on_verdict: false, json_mode: true, result_path: join(dirC, "result.json"),
    stdout_log: join(dirC, "detached.stdout.log"), stderr_log: join(dirC, "detached.stderr.log"),
  });
  writeFileSync(join(dirC, STAGED_RESULT_FILENAME), JSON.stringify(makeValidDirectStaged(runC, "window-c-real-result")), { mode: 0o600 });

  let cancelOutC = "";
  const cancelCodeC = await runCancel(h.stateDir, [runC, "--json"], {
    cwd: h.repoDir, snapshot: snap, env: h.env,
    stdout: { write: (c: string) => { cancelOutC += c; return true; } },
  });
  assert.equal(cancelCodeC, 0, cancelOutC);
  const parsedC = JSON.parse(cancelOutC) as { state: string; already_completed?: boolean; outcome: string };
  assert.equal(parsedC.state, "completed");
  assert.equal(parsedC.already_completed, true);
  assert.equal(parsedC.outcome, "CLEAN_RESULT");
  assert.equal(JSON.parse(readFileSync(join(dirC, "result.json"), "utf8")).outcome, "CLEAN_RESULT");

  // 4. Post-SIGTERM race (Astra #3 exact repro): worker receives SIGTERM, stages CLEAN_RESULT + finalizes lifecycle, exits before updating detached.json -> cancel MUST return already_completed (NOT synthetic INTERRUPTED!)
  const runSig = "20261228-120000-sig-staged";
  const dirSig = join(h.stateDir, "runs", runSig);
  mkdirSync(dirSig, { recursive: true, mode: 0o700 });
  writeLifecycle(dirSig, "active");
  const sigScript = join(h.root, "sig-staged-bin", "ds-worker.mjs");
  mkdirSync(join(h.root, "sig-staged-bin"), { recursive: true, mode: 0o700 });
  writeFileSync(
    sigScript,
    `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {
  writeFileSync(${JSON.stringify(join(dirSig, STAGED_RESULT_FILENAME))}, ${JSON.stringify(JSON.stringify(makeValidDirectStaged(runSig, "survived-sigterm")))}, { mode: 0o600 });
  writeFileSync(${JSON.stringify(join(dirSig, "lifecycle.json"))}, JSON.stringify({ state: "finalized", pid: process.pid, updated_at: new Date().toISOString() }), { mode: 0o600 });
  process.exit(0);
});
setInterval(() => {}, 1000);
`,
    { mode: 0o700 },
  );
  const sigChild = spawn(process.execPath, [sigScript, "direct", "--internal-detached-run", runSig], { detached: true, stdio: "ignore" });
  const sigPid = sigChild.pid!;
  sigChild.unref();
  t.after(() => { try { process.kill(-sigPid, "SIGKILL"); } catch {} });
  await new Promise((r) => setTimeout(r, 150));
  writeDetachedMetaAtomic(dirSig, {
    schema_version: 1, run: runSig, role: "direct", pid: sigPid,
    started_at: new Date(Date.now() - 1000).toISOString(), state: "running", dir: h.repoDir,
    fail_on_verdict: false, json_mode: true, result_path: join(dirSig, "result.json"),
    stdout_log: join(dirSig, "detached.stdout.log"), stderr_log: join(dirSig, "detached.stderr.log"),
    script_path: sigScript,
  });

  let sigOut = "";
  const sigCode = await runCancel(h.stateDir, [runSig, "--json"], {
    cwd: h.repoDir, snapshot: snap, env: h.env,
    stdout: { write: (c: string) => { sigOut += c; return true; } },
  });
  assert.equal(sigCode, 0, sigOut);
  const parsedSig = JSON.parse(sigOut) as { state: string; already_completed?: boolean; outcome: string };
  assert.equal(parsedSig.state, "completed");
  assert.equal(parsedSig.already_completed, true);
  assert.equal(parsedSig.outcome, "CLEAN_RESULT");
  const diskSig = JSON.parse(readFileSync(join(dirSig, "result.json"), "utf8")) as { outcome: string; text: string };
  assert.equal(diskSig.outcome, "CLEAN_RESULT");
  assert.equal(diskSig.text, "survived-sigterm");
});

test("H4: starting/pid=0 TOCTOU re-reads detached.json on launcher exit in both inspectDetachedRun and runCancel", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);
  const snap = readConfigSnapshot(h.configFile);

  const dead = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const deadLauncherPid = dead.pid!;
  await new Promise<void>((r) => dead.once("close", () => r()));

  const alloc = allocateDetachedRunDir(h.stateDir, "direct", { dir: h.repoDir, jsonMode: true });
  const workerScript = join(h.root, "h4-bin", "ds-worker.mjs");
  mkdirSync(join(h.root, "h4-bin"), { recursive: true, mode: 0o700 });
  writeFileSync(workerScript, "setTimeout(() => {}, 30000);\n", { mode: 0o700 });
  const liveWorker = spawn(process.execPath, [workerScript, "direct", "--internal-detached-run", alloc.run], { detached: true, stdio: "ignore" });
  const liveWorkerExit = new Promise<void>((resolveExit) => {
    liveWorker.once("exit", () => resolveExit());
  });
  const workerPid = liveWorker.pid!;
  liveWorker.unref();
  t.after(() => { if (process.platform === "win32") return closeFixture(liveWorker); try { process.kill(-workerPid, "SIGKILL"); } catch {} });

  // Simulate TOCTOU: first readDetachedMeta returns starting/pid:0, while lifecycle has deadLauncherPid;
  // immediately before the re-read, detached.json is updated on disk to running/workerPid!
  writeFileSync(
    join(alloc.runDir, "lifecycle.json"),
    JSON.stringify({ state: "active", pid: deadLauncherPid, updated_at: new Date().toISOString() }),
    { mode: 0o600 },
  );
  const req = createRequire(import.meta.url);
  const fsCjs = req("node:fs") as { openSync: typeof import("node:fs").openSync };
  const origOpen = fsCjs.openSync;
  let detachedOpens = 0;
  let swapped = false;
  fsCjs.openSync = (function (this: unknown, p: Parameters<typeof origOpen>[0], flags: Parameters<typeof origOpen>[1], mode?: Parameters<typeof origOpen>[2]) {
    const s = String(p);
    if (s === join(alloc.runDir, "detached.json")) {
      detachedOpens += 1;
    }
    const fd = origOpen.call(this, p, flags, mode as never);
    if (s === join(alloc.runDir, "lifecycle.json") && detachedOpens >= 1 && !swapped) {
      swapped = true;
      writeDetachedMetaAtomic(alloc.runDir, {
        ...readDetachedMeta(alloc.runDir)!,
        pid: workerPid,
        state: "running",
        script_path: workerScript,
      });
    }
    return fd;
  }) as typeof origOpen;
  syncBuiltinESMExports();
  let insp;
  try {
    insp = inspectDetachedRun(h.stateDir, alloc.runDir, alloc.run, snap, h.env).inspection;
  } finally {
    fsCjs.openSync = origOpen;
    syncBuiltinESMExports();
  }
  assert.equal(swapped, true);
  assert.equal(insp.state, "running", "must re-read detached.json instead of crashing on dead launcher");
  assert.equal(insp.pid, workerPid);

  // Now test the same TOCTOU inside runCancel (!launcherAlive branch):
  writeDetachedMetaAtomic(alloc.runDir, {
    ...readDetachedMeta(alloc.runDir)!,
    pid: 0,
    state: "starting",
    script_path: workerScript,
  });
  let cancelSwapped = false;
  let lcOpens = 0;
  fsCjs.openSync = (function (this: unknown, p: Parameters<typeof origOpen>[0], flags: Parameters<typeof origOpen>[1], mode?: Parameters<typeof origOpen>[2]) {
    const s = String(p);
    const fd = origOpen.call(this, p, flags, mode as never);
    if (s === join(alloc.runDir, "lifecycle.json")) {
      lcOpens += 1;
      if (lcOpens === 2 && !cancelSwapped) {
        cancelSwapped = true;
        writeDetachedMetaAtomic(alloc.runDir, {
          ...readDetachedMeta(alloc.runDir)!,
          pid: workerPid,
          state: "running",
          script_path: workerScript,
        });
      }
    }
    return fd;
  }) as typeof origOpen;
  syncBuiltinESMExports();
  let cnOut = "";
  let cnCode = -1;
  try {
    cnCode = await runCancel(h.stateDir, [alloc.run, "--json"], {
      cwd: h.repoDir, snapshot: snap, env: h.env,
      stdout: { write: (c: string) => { cnOut += c; return true; } },
    });
  } finally {
    fsCjs.openSync = origOpen;
    syncBuiltinESMExports();
  }
  assert.equal(cancelSwapped, true);
  if (process.platform === "win32") {
    assertUnconfirmed(cnCode, cnOut, liveWorker);
    closeFixture(liveWorker);
  } else {
    assert.equal(cnCode, 0, cnOut);
    assert.equal(JSON.parse(cnOut).state, "cancelled");
  }
  await Promise.race([liveWorkerExit, new Promise<void>((r) => setTimeout(r, 2000))]);
  assert.equal(isPidAlive(workerPid), false);

  // Also verify H4 part 1: starting/pid:0 with result.json present while worker lock is STILL held
  // (!isRunFinalizationComplete) MUST return state="running" (never fall through to crashed)!
  const alloc3 = allocateDetachedRunDir(h.stateDir, "direct", { dir: h.repoDir, jsonMode: true });
  writeFileSync(
    join(alloc3.runDir, "lifecycle.json"),
    JSON.stringify({ state: "active", pid: deadLauncherPid, updated_at: new Date().toISOString() }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(alloc3.runDir, "result.json"),
    JSON.stringify({
      schema_version: 2, role: "direct", run: alloc3.run, outcome: "CLEAN_RESULT",
      execution: "completed", verdict: null, exit: 0, status: "completed", errors: [],
      sweep_ok: true, survivors: [], changed_files: null, patch: null, patch_sha256: null,
      verify: null, verify_changes: null, text: "still-holding-lock",
    }),
    { mode: 0o600 },
  );
  const relHold = lock(h.stateDir, alloc3.runDir, alloc3.runDir, [], "reader");
  try {
    const lockedInsp = inspectDetachedRun(h.stateDir, alloc3.runDir, alloc3.run, snap, h.env).inspection;
    assert.equal(lockedInsp.state, "running", "starting/pid:0 with result.json + live lock must stay running, never crashed");
  } finally {
    relHold();
  }
  const unlockedInsp = inspectDetachedRun(h.stateDir, alloc3.runDir, alloc3.run, snap, h.env).inspection;
  assert.equal(unlockedInsp.state, "completed");
});

test("M1: real runStatus --json preserves nested result structural slots even when DS_API_KEY is 'worker' or 'change.patch'", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);

  const runId = "20261228-120000-m1-worker";
  const runDir = join(h.stateDir, "runs", runId);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  writeLifecycle(runDir, "finalized");
  const resultRecord = {
    schema_version: 2,
    role: "worker",
    run: runId,
    outcome: "CLEAN_RESULT",
    execution: "completed",
    verdict: "DONE",
    exit: 0,
    status: "completed",
    errors: [],
    sweep_ok: true,
    survivors: [],
    changed_files: ["src/a.ts"],
    patch: join(runDir, "change.patch"),
    patch_sha256: "0".repeat(64),
    base_tree: "a".repeat(40),
    work_tree: "b".repeat(40),
    raw_log: join(runDir, "raw.json"),
    stderr_log: join(runDir, "stderr.log"),
    verify: { command: "npm test", exit: 0, log: join(runDir, "worker.verify") },
    verify_changes: { state: "ok", dirty: false, paths: [] },
    target: h.repoDir,
    text: "secret leak worker and change.patch inside text",
  };
  writeFileSync(join(runDir, "result.json"), JSON.stringify(resultRecord, null, 2), { mode: 0o600 });

  for (const dummyKey of ["worker", "change.patch"] as const) {
    const cfg = join(h.root, `m1-${dummyKey.replace(/\./g, "_")}.conf`);
    writeFileSync(cfg, `DS_MODEL=mock\nDS_ENDPOINT=${mock.endpoint}\nDS_API_KEY=${dummyKey}\n`, { mode: 0o600 });
    const snap = readConfigSnapshot(cfg);
    let out = "";
    const code = runStatus(h.stateDir, [runId, "--json"], {
      cwd: h.repoDir,
      snapshot: snap,
      env: { ...h.env, DS_CONFIG: cfg },
      stdout: { write: (c: string) => { out += c; return true; } },
    });
    assert.equal(code, 0);
    const parsed = JSON.parse(out) as {
      role: string;
      outcome: string;
      verdict: string;
      patch: string;
      result: {
        role: string;
        outcome: string;
        verdict: string;
        patch: string;
        raw_log: string;
        verify: { log: string };
        text: string;
      };
    };
    assert.equal(parsed.role, "worker");
    assert.equal(parsed.patch, join(runDir, "change.patch"));
    assert.equal(parsed.result.role, "worker", `nested result.role corrupted for key=${dummyKey}`);
    assert.equal(parsed.result.outcome, "CLEAN_RESULT");
    assert.equal(parsed.result.verdict, "DONE");
    assert.equal(parsed.result.patch, join(runDir, "change.patch"), `nested result.patch corrupted for key=${dummyKey}`);
    assert.equal(parsed.result.raw_log, join(runDir, "raw.json"));
    assert.equal(parsed.result.verify.log, join(runDir, "worker.verify"));
    assert.equal(parsed.result.text.includes(dummyKey), false, `secret ${dummyKey} must still be redacted in result.text`);
    assert.ok(parsed.result.text.includes("[REDACTED]"));
  }
});

test("M6 (Astra #9 / Sol #6): serializeBoundedResultJson ALWAYS stays <= 16 MiB AND schema-valid even with >16 MiB ignored or changed_files", () => {
  const root = process.platform === "win32" ? "C:\\tmp" : "/tmp";
  const baseWorker = (overrides: Record<string, unknown>) => ({
    schema_version: 2,
    role: "worker",
    run: "20261228-120000-m6-worker",
    outcome: "CLEAN_RESULT",
    execution: "completed",
    verdict: "DONE",
    exit: 0,
    status: "completed",
    agent: "ds-worker-v3",
    model: "mock",
    dir: join(root, "repo"),
    work_dir: join(root, "state", "runs", "20261228-120000-m6-worker", "work"),
    session: null,
    tools: [0, 1],
    tokens: { total: 100 },
    text: "### STATUS\nDONE\n",
    errors: [],
    sweep_ok: true,
    survivors: [],
    changed_files: ["a.ts"],
    excluded: [],
    flagged: [],
    ignored: [],
    patch: join(root, "state", "runs", "20261228-120000-m6-worker", "change.patch"),
    patch_sha256: "0".repeat(64),
    raw_log: join(root, "state", "runs", "20261228-120000-m6-worker", "raw.json"),
    stderr_log: join(root, "state", "runs", "20261228-120000-m6-worker", "stderr.log"),
    verify: null,
    verify_changes: null,
    sandbox: "none",
    target: join(root, "repo"),
    prefix: "",
    base_tree: "a".repeat(40),
    work_tree: "b".repeat(40),
    ...overrides,
  });

  // 1. Astra #9 exact repro: 70,000 long `ignored` entries (> 16 MiB) -> capped cleanly, stays CLEAN_RESULT, valid v2, <= 16 MiB!
  const hugeIgnored = Array.from({ length: 70_000 }, (_, i) => `dist/${"x".repeat(230)}${i}.js`);
  const recIgnored = baseWorker({ ignored: hugeIgnored });
  assert.equal(validateWorkerResultV2(recIgnored).ok, true);
  const serIgnored = serializeBoundedResultJson(recIgnored, (s) => s, RESULT_MAX_BYTES);
  assert.ok(Buffer.byteLength(serIgnored, "utf8") <= RESULT_MAX_BYTES, `exceeded 16 MiB: ${Buffer.byteLength(serIgnored, "utf8")}`);
  const parsedIgnored = JSON.parse(serIgnored) as Record<string, unknown>;
  assert.equal(validateWorkerResultV2(parsedIgnored).ok, true, `schema invalid: ${JSON.stringify(validateWorkerResultV2(parsedIgnored))}`);
  assert.equal(parsedIgnored.outcome, "CLEAN_RESULT");
  assert.deepEqual(parsedIgnored.errors, [], "must NEVER inject errors onto CLEAN_RESULT");
  assert.deepEqual(parsedIgnored.changed_files, ["a.ts"]);

  // 2. Sol #6 exact repro: 18,000 long `changed_files` entries (> 16 MiB) -> degrades to compact schema-valid FAILED record <= 16 MiB!
  const hugeChanged = Array.from({ length: 18_000 }, (_, i) => `pkg/${"y".repeat(950)}-${i}.ts`);
  const recChanged = baseWorker({ changed_files: hugeChanged });
  assert.equal(validateWorkerResultV2(recChanged).ok, true);
  const serChanged = serializeBoundedResultJson(recChanged, (s) => s, RESULT_MAX_BYTES);
  assert.ok(Buffer.byteLength(serChanged, "utf8") <= RESULT_MAX_BYTES, `exceeded 16 MiB: ${Buffer.byteLength(serChanged, "utf8")}`);
  const parsedChanged = JSON.parse(serChanged) as Record<string, unknown>;
  assert.equal(validateWorkerResultV2(parsedChanged).ok, true, `fallback schema invalid: ${JSON.stringify(validateWorkerResultV2(parsedChanged))}`);
  assert.equal(parsedChanged.outcome, "FAILED");
  assert.equal(parsedChanged.exit, 1);
  assert.equal(parsedChanged.changed_files, null);
  assert.equal(parsedChanged.patch, null);
  assert.deepEqual(parsedChanged.errors, ["result.json exceeded 16 MiB limit"]);

  // 3. Non-worker fallback also passes validateNonWorkerResultV2
  const bigDirect = {
    schema_version: 2,
    role: "direct",
    run: "20261228-120000-m6-direct",
    outcome: "CLEAN_RESULT",
    execution: "completed",
    verdict: null,
    exit: 0,
    status: "completed",
    errors: [],
    sweep_ok: true,
    survivors: [],
    changed_files: null,
    patch: null,
    patch_sha256: null,
    verify: null,
    verify_changes: null,
    text: "ok",
    extra_blob: "z".repeat(17 * 1024 * 1024),
  };
  const serDirect = serializeBoundedResultJson(bigDirect, (s) => s, RESULT_MAX_BYTES);
  assert.ok(Buffer.byteLength(serDirect, "utf8") <= RESULT_MAX_BYTES);
  const parsedDirect = JSON.parse(serDirect) as Record<string, unknown>;
  assert.equal(validateNonWorkerResultV2(parsedDirect).ok, true);
  assert.equal(parsedDirect.outcome, "FAILED");
});

test("M10 (Astra #6): spawnDetachedRun cleans up spawned child, stdin, and runDir on metadata ENOSPC or stdin EPIPE", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);
  const req = createRequire(import.meta.url);
  const fsCjs = req("node:fs") as { renameSync: typeof import("node:fs").renameSync };
  const origRename = fsCjs.renameSync;

  // 1. Metadata write ENOSPC after spawn -> kills child, closes stdin, unrefs, removes runDir, rejects!
  const alloc1 = allocateDetachedRunDir(h.stateDir, "direct", { dir: h.repoDir, jsonMode: true });
  const pidFile1 = join(h.root, "m10-child1.pid");
  const pidFile1Tmp = join(h.root, "m10-child1.pid.tmp");
  const waitStdinScript = join(h.root, "m10-wait-stdin.mjs");
  writeFileSync(
    waitStdinScript,
    `import { renameSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile1Tmp)}, String(process.pid));
renameSync(${JSON.stringify(pidFile1Tmp)}, ${JSON.stringify(pidFile1)});
process.stdin.resume();
setInterval(() => {}, 1000);
`,
    { mode: 0o700 },
  );
  let failMeta = true;
  fsCjs.renameSync = (function (this: unknown, from: Parameters<typeof origRename>[0], to: Parameters<typeof origRename>[1]) {
    if (failMeta && String(to) === join(alloc1.runDir, "detached.json")) {
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    }
    return origRename.call(this, from, to);
  }) as typeof origRename;
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      () => spawnDetachedRun({
        entryScript: waitStdinScript,
        safeArgs: ["direct", "--internal-detached-run", alloc1.run, "-"],
        prompt: "hello",
        run: alloc1.run,
        runDir: alloc1.runDir,
        role: "direct",
        dir: h.repoDir,
        failOnVerdict: false,
        jsonMode: true,
        cwd: h.repoDir,
        env: h.env,
      }),
      (err: unknown) => err instanceof DetachRefusalError && /ENOSPC/.test(err.message),
    );
  } finally {
    failMeta = false;
    fsCjs.renameSync = origRename;
    syncBuiltinESMExports();
  }
  assert.equal(existsSync(alloc1.runDir), false, "runDir must be cleaned up when metadata write fails");
  if (existsSync(pidFile1)) {
    const leakedPid = Number(readFileSync(pidFile1, "utf8").trim());
    if (Number.isInteger(leakedPid) && leakedPid > 1) {
      assert.equal(isPidAlive(leakedPid), false, `spawned child pid=${leakedPid} must be terminated on metadata failure`);
    }
  }

  // 2. Prompt stdin delivery failure (child exits immediately without reading large prompt -> EPIPE/early exit) -> rejects, never returns running!
  const alloc2 = allocateDetachedRunDir(h.stateDir, "direct", { dir: h.repoDir, jsonMode: true });
  const crashImmediatelyScript = join(h.root, "m10-crash-fast.mjs");
  writeFileSync(crashImmediatelyScript, "process.exit(42);\n", { mode: 0o700 });
  await assert.rejects(
    () => spawnDetachedRun({
      entryScript: crashImmediatelyScript,
      safeArgs: ["direct", "--internal-detached-run", alloc2.run, "-"],
      prompt: "P".repeat(2 * 1024 * 1024),
      run: alloc2.run,
      runDir: alloc2.runDir,
      role: "direct",
      dir: h.repoDir,
      failOnVerdict: false,
      jsonMode: true,
      cwd: h.repoDir,
      env: h.env,
    }),
    DetachRefusalError,
  );
  assert.equal(existsSync(alloc2.runDir), false, "runDir must be cleaned up when prompt delivery fails");
});

test("P5.9 H3 + M1 + M3 + M4 + L4: cancel aborts on staged publish EIO, lifecycle EIO recovers idempotently, S+ empty-args live lock stays running, foreign run rejected, and missing-meta cancel recovers valid role", { skip: process.platform === "win32" }, async (t) => {
  const req = createRequire(import.meta.url);
  const fsCjs = req("node:fs") as {
    linkSync: typeof import("node:fs").linkSync;
    renameSync: typeof import("node:fs").renameSync;
  };
  const cpCjs = req("node:child_process") as {
    spawnSync: typeof import("node:child_process").spawnSync;
  };
  const origLink = fsCjs.linkSync;
  const origRename = fsCjs.renameSync;
  const origSpawnSync = cpCjs.spawnSync;

  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);
  const snap = readConfigSnapshot(h.configFile);
  const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const deadPid = deadChild.pid!;
  await new Promise<void>((r) => deadChild.once("close", () => r()));

  // 1. H3: runCancel with EIO on linkSync during staged promotion aborts with exit 1 and NEVER synthesizes INTERRUPTED
  {
    const runId = "20261228-120000-h3-eio-direct";
    const runDir = join(h.stateDir, "runs", runId);
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    writeLifecycle(runDir, "finalized");
    const validClean = {
      schema_version: 2, role: "direct", run: runId, outcome: "CLEAN_RESULT", execution: "completed",
      verdict: null, exit: 0, status: "completed", errors: [], sweep_ok: true, survivors: [],
      changed_files: null, patch: null, patch_sha256: null, verify: null, verify_changes: null, text: "real-clean",
    };
    writeFileSync(join(runDir, STAGED_RESULT_FILENAME), JSON.stringify(validClean), { mode: 0o600 });
    writeDetachedMetaAtomic(runDir, {
      schema_version: 1, run: runId, role: "direct", pid: deadPid, started_at: new Date(Date.now() - 2000).toISOString(),
      state: "running", dir: h.repoDir, fail_on_verdict: false, json_mode: true,
      result_path: join(runDir, "result.json"), stdout_log: join(runDir, "o"), stderr_log: join(runDir, "e"),
    });

    let outText = "";
    fsCjs.linkSync = (function (this: unknown, s: Parameters<typeof origLink>[0], d: Parameters<typeof origLink>[1]) {
      if (String(d) === join(runDir, "result.json")) throw Object.assign(new Error("EIO"), { code: "EIO" });
      return origLink.call(this, s, d);
    }) as typeof origLink;
    syncBuiltinESMExports();
    let rc: number;
    try {
      rc = await runCancel(h.stateDir, [runId, "--json"], {
        cwd: h.repoDir, snapshot: snap, env: h.env,
        stdout: { write: (s: string) => { outText += s; return true; } },
      });
    } finally {
      fsCjs.linkSync = origLink;
      syncBuiltinESMExports();
    }
    assert.equal(rc, 1, outText);
    assert.equal(JSON.parse(outText).state, "error");
    assert.equal(existsSync(join(runDir, "result.json")), false, "must NEVER synthesize INTERRUPTED over staged CLEAN_RESULT");
    assert.equal(existsSync(join(runDir, STAGED_RESULT_FILENAME)), true);
  }

  // 2. M1: lifecycle write EIO during staged recovery fails first inspectDetachedRun; retry recovers lifecycle -> finalized!
  {
    const runId = "20261228-120000-m1-lceio-direct";
    const runDir = join(h.stateDir, "runs", runId);
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    writeLifecycle(runDir, "active");
    writeFileSync(join(runDir, STAGED_RESULT_FILENAME), JSON.stringify({
      schema_version: 2, role: "direct", run: runId, outcome: "CLEAN_RESULT", execution: "completed",
      verdict: null, exit: 0, status: "completed", errors: [], sweep_ok: true, survivors: [],
      changed_files: null, patch: null, patch_sha256: null, verify: null, verify_changes: null, text: "recovered",
    }), { mode: 0o600 });
    writeDetachedMetaAtomic(runDir, {
      schema_version: 1, run: runId, role: "direct", pid: deadPid, started_at: new Date(Date.now() - 2000).toISOString(),
      state: "running", dir: h.repoDir, fail_on_verdict: false, json_mode: true,
      result_path: join(runDir, "result.json"), stdout_log: join(runDir, "o"), stderr_log: join(runDir, "e"),
    });

    const lcFile = join(runDir, "lifecycle.json");
    fsCjs.renameSync = (function (this: unknown, from: Parameters<typeof origRename>[0], to: Parameters<typeof origRename>[1]) {
      if (String(to) === lcFile) throw Object.assign(new Error("EIO"), { code: "EIO" });
      return origRename.call(this, from, to);
    }) as typeof origRename;
    syncBuiltinESMExports();
    try {
      assert.throws(
        () => inspectDetachedRun(h.stateDir, runDir, runId, snap, h.env),
        (err: unknown) => err instanceof DetachRefusalError && err.code === 1 && /could not finalize result/i.test(err.message),
        "must surface writeLifecycle EIO via DetachRefusalError(1) rather than returning crashed",
      );
      assert.equal(existsSync(join(runDir, "result.json")), true);
      assert.equal(readLifecycle(runDir)?.state, "active");
    } finally {
      fsCjs.renameSync = origRename;
      syncBuiltinESMExports();
    }
    const retry = inspectDetachedRun(h.stateDir, runDir, runId, snap, h.env).inspection;
    assert.equal(retry.state, "completed");
    assert.equal(readLifecycle(runDir)?.state, "finalized", "retry must idempotently recover lifecycle.json to finalized");
  }

  // 3. M3: live PID + matching live lock + macOS ps S+ empty args (unavailable) -> running (never crashed)
  if (process.platform !== "linux") {
    const liveProc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    const livePid = liveProc.pid!;
    t.after(() => { try { liveProc.kill("SIGKILL"); } catch {} });
    const runId = "20261228-120000-m3-unavail-worker";
    const runDir = join(h.stateDir, "runs", runId);
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    writeLifecycle(runDir, "active");
    const relLock = lock(h.stateDir, runDir, runDir, [], "worker");
    const lockSub = readdirSync(join(h.stateDir, "locks")).find((e) => !e.startsWith("."));
    writeFileSync(join(h.stateDir, "locks", lockSub!, "pid"), `${livePid} deadbeef worker\n`, { mode: 0o600 });
    t.after(() => { try { relLock(); } catch {} });
    writeDetachedMetaAtomic(runDir, {
      schema_version: 1, run: runId, role: "worker", pid: livePid, started_at: new Date(Date.now() - 10_000).toISOString(),
      state: "running", dir: h.repoDir, fail_on_verdict: false, json_mode: true,
      result_path: join(runDir, "result.json"), stdout_log: join(runDir, "o"), stderr_log: join(runDir, "e"),
    });
    cpCjs.spawnSync = (function (this: unknown, cmd: string, args?: readonly string[], opts?: unknown) {
      if (cmd === "ps" && Array.isArray(args) && args.includes(String(livePid))) {
        return { status: 0, stdout: "S+\n", stderr: "", pid: 0, output: [], signal: null };
      }
      return origSpawnSync.call(this, cmd, args as string[], opts as never);
    }) as typeof origSpawnSync;
    syncBuiltinESMExports();
    try {
      assert.equal(verifyDetachedProcessIdentity(h.stateDir, runDir, { pid: livePid, run: runId }, h.env), "unverified");
      const insp = inspectDetachedRun(h.stateDir, runDir, runId, snap, h.env).inspection;
      assert.equal(insp.state, "running", "live matching lock under ps S+ empty args must report running, not crashed");
    } finally {
      cpCjs.spawnSync = origSpawnSync;
      syncBuiltinESMExports();
    }
  }

  // 4. M4: direct result.json with foreign run ID is rejected by readOrPromoteFinalizedResult
  {
    const runId = "20261228-120000-m4-real-direct";
    const runDir = join(h.stateDir, "runs", runId);
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    writeLifecycle(runDir, "finalized");
    writeFileSync(join(runDir, "result.json"), JSON.stringify({
      schema_version: 2, role: "direct", run: "other-run", outcome: "CLEAN_RESULT", execution: "completed",
      verdict: null, exit: 0, status: "completed", errors: [], sweep_ok: true, survivors: [],
      changed_files: null, patch: null, patch_sha256: null, verify: null, verify_changes: null, text: "foreign",
    }), { mode: 0o600 });
    assert.equal(readOrPromoteFinalizedResult(runDir, runId, true), null);
  }

  // 5. L4: runCancel without detached.json recovers real role from run-ID suffix (never schema-invalid "reader") and refuses unrecoverable names
  {
    const fakeDsWorker = join(h.root, "ds-worker.mjs");
    writeFileSync(fakeDsWorker, 'process.on("SIGTERM", () => process.exit(143)); setInterval(() => {}, 10000);\n', { mode: 0o700 });

    const plantReaderLock = (dir: string, targetPid: number): (() => void) => {
      const rel = lock(h.stateDir, dir, dir, [], "reader");
      for (const e of readdirSync(join(h.stateDir, "locks"))) {
        const pf = join(h.stateDir, "locks", e, "pid");
        try {
          if (readFileSync(pf, "utf8").startsWith(`${process.pid} `)) {
            writeFileSync(pf, `${targetPid} deadbeef reader\n`, { mode: 0o600 });
          }
        } catch {}
      }
      return rel;
    };

    // 5a. Unrecoverable run suffix -> refuses with exit 2
    const badRunId = "20261228-120000-l4-unknown";
    const badRunDir = join(h.stateDir, "runs", badRunId);
    mkdirSync(badRunDir, { recursive: true, mode: 0o700 });
    writeLifecycle(badRunDir, "active");
    const badWorker = spawn(process.execPath, [fakeDsWorker, "direct", "--internal-detached-run", badRunId, "-"], {
      detached: true, stdio: "ignore", env: h.env,
    });
    t.after(() => { try { process.kill(-badWorker.pid!, "SIGKILL"); } catch {} });
    const relBad = plantReaderLock(badRunDir, badWorker.pid!);
    t.after(() => { try { relBad(); } catch {} });
    await assert.rejects(
      () => runCancel(h.stateDir, [badRunId, "--json"], { cwd: h.repoDir, snapshot: snap, env: h.env }),
      (err: unknown) => err instanceof DetachRefusalError && err.code === 2,
    );

    // 5b. Recoverable reader role suffix (-direct) -> writes valid v2 role="direct" (NOT schema-invalid "reader")
    const okRunId = "20261228-120000-l4-ok-direct";
    const okRunDir = join(h.stateDir, "runs", okRunId);
    mkdirSync(okRunDir, { recursive: true, mode: 0o700 });
    writeLifecycle(okRunDir, "active");
    const okWorker = spawn(process.execPath, [fakeDsWorker, "direct", "--internal-detached-run", okRunId, "-"], {
      detached: true, stdio: "ignore", env: h.env,
    });
    t.after(() => { try { process.kill(-okWorker.pid!, "SIGKILL"); } catch {} });
    const relOk = plantReaderLock(okRunDir, okWorker.pid!);
    t.after(() => { try { relOk(); } catch {} });
    let cancelOut = "";
    const rcOk = await runCancel(h.stateDir, [okRunId, "--json"], {
      cwd: h.repoDir, snapshot: snap, env: h.env,
      stdout: { write: (s: string) => { cancelOut += s; return true; } },
    });
    assert.equal(rcOk, 0, cancelOut);
    const writtenRes = JSON.parse(readFileSync(join(okRunDir, "result.json"), "utf8")) as Record<string, unknown>;
    assert.equal(writtenRes.role, "direct");
    assert.equal(validateNonWorkerResultV2(writtenRes).ok, true, JSON.stringify(validateNonWorkerResultV2(writtenRes)));
  }
});

test("FINAL-r14 B4 (Astra M1, M8): schema-invalid result.json returns publish_error and dead-active repair never overwrites applied lifecycle", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);
  const badRunId = "20261229-120000-badschema-direct";
  const badRunDir = join(h.stateDir, "runs", badRunId);
  mkdirSync(badRunDir, { recursive: true, mode: 0o700 });
  writeLifecycle(badRunDir, "finalized");
  writeFileSync(join(badRunDir, "result.json"), JSON.stringify({ schema_version: 2, role: "direct", run: badRunId, outcome: "CLEAN_RESULT" }), { mode: 0o600 });
  const badRes = readOrPromoteFinalizedResultDetailed(badRunDir, badRunId, true);
  assert.equal(badRes.status, "publish_error");

  const appliedRunId = "20261229-120000-applied-direct";
  const appliedRunDir = join(h.stateDir, "runs", appliedRunId);
  mkdirSync(appliedRunDir, { recursive: true, mode: 0o700 });
  writeLifecycle(appliedRunDir, "applied");
  writeFileSync(
    join(appliedRunDir, "result.json"),
    JSON.stringify({
      schema_version: 2,
      role: "direct",
      run: appliedRunId,
      outcome: "CLEAN_RESULT",
      execution: "completed",
      verdict: null,
      exit: 0,
      status: "completed",
      sweep_ok: true,
      survivors: [],
      verify: null,
      verify_changes: null,
      changed_files: null,
      patch: null,
      patch_sha256: null,
      errors: [],
      text: "done",
    }),
    { mode: 0o600 },
  );
  const okRes = readOrPromoteFinalizedResultDetailed(appliedRunDir, appliedRunId, true);
  assert.equal(okRes.status, "ok");
  assert.equal(readLifecycle(appliedRunDir)?.state, "applied");
});

test("FINAL-r15 B4 (R15-H3, M8): repair lock contention returns completed (not crashed) and mismatched role returns publish_error", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);
  const snap = readConfigSnapshot(h.configFile);
  const runId = "20261229-130000-busy-direct";
  const runDir = join(h.stateDir, "runs", runId);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  writeLifecycle(runDir, "active");
  writeDetachedMetaAtomic(runDir, {
    schema_version: 1,
    run: runId,
    role: "direct",
    pid: 999999,
    started_at: new Date(Date.now() - 5000).toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(runDir, "result.json"),
    stdout_log: join(runDir, "detached.stdout.log"),
    stderr_log: join(runDir, "detached.stderr.log"),
  });
  writeFileSync(
    join(runDir, "result.json"),
    JSON.stringify({
      schema_version: 2,
      role: "direct",
      run: runId,
      outcome: "CLEAN_RESULT",
      execution: "completed",
      verdict: null,
      exit: 0,
      status: "completed",
      sweep_ok: true,
      survivors: [],
      verify: null,
      verify_changes: null,
      changed_files: null,
      patch: null,
      patch_sha256: null,
      errors: [],
      text: "done",
    }),
    { mode: 0o600 },
  );
  // Hold an apply lock during inspection: must return completed, NOT crashed (R15-H3)
  const releaseApply = lock(h.stateDir, runDir, runDir, [], "apply");
  try {
    const inspected = inspectDetachedRun(h.stateDir, runDir, runId, snap, h.env);
    assert.equal(inspected.inspection.state, "completed");
  } finally {
    releaseApply();
  }

  // R15-M8: critic run with direct result.json must return publish_error
  const misId = "20261229-130000-role-critic";
  const misDir = join(h.stateDir, "runs", misId);
  mkdirSync(misDir, { recursive: true, mode: 0o700 });
  writeLifecycle(misDir, "finalized");
  writeDetachedMetaAtomic(misDir, {
    schema_version: 1,
    run: misId,
    role: "critic",
    pid: 999999,
    started_at: new Date(Date.now() - 5000).toISOString(),
    state: "completed",
    dir: h.repoDir,
    fail_on_verdict: true,
    json_mode: true,
    result_path: join(misDir, "result.json"),
    stdout_log: join(misDir, "detached.stdout.log"),
    stderr_log: join(misDir, "detached.stderr.log"),
  });
  writeFileSync(
    join(misDir, "result.json"),
    JSON.stringify({
      schema_version: 2,
      role: "direct",
      run: misId,
      outcome: "CLEAN_RESULT",
      execution: "completed",
      verdict: null,
      exit: 0,
      status: "completed",
      sweep_ok: true,
      survivors: [],
      verify: null,
      verify_changes: null,
      changed_files: null,
      patch: null,
      patch_sha256: null,
      errors: [],
      text: "spoofed role",
    }),
    { mode: 0o600 },
  );
  assert.equal(readOrPromoteFinalizedResultDetailed(misDir, misId, true).status, "publish_error");
});

test("FINAL-r16 B3+B4 (Astra H2, H3, Neon M4): mismatched run/unknown role meta refused, critic rejects worker staged before promotion, and pre-lock lifecycle EIO returns publish_error", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);
  const snap = readConfigSnapshot(h.configFile);
  const fsCjs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const origOpen = fsCjs.openSync;

  // 1. Astra H2: Run A dir with Run B metadata is refused (never trusts foreign meta.run or role: "unknown")
  const runA = "20261229-140000-r16a-direct";
  const runB = "20261229-140000-r16b-direct";
  const dirA = join(h.stateDir, "runs", runA);
  mkdirSync(dirA, { recursive: true, mode: 0o700 });
  writeDetachedMetaAtomic(dirA, {
    schema_version: 1,
    run: runB,
    role: "direct",
    pid: 999999,
    started_at: new Date().toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(dirA, "result.json"),
    stdout_log: join(dirA, "detached.stdout.log"),
    stderr_log: join(dirA, "detached.stderr.log"),
  });
  let cancelOut = "";
  await assert.rejects(
    () => runCancel(h.stateDir, [runA, "--json"], {
      cwd: h.repoDir,
      snapshot: snap,
      env: h.env,
      stdout: { write: (s: string) => { cancelOut += s; return true; } },
    }),
    /invalid or mismatched detached\.json/,
  );
  assert.equal(cancelOut, "");

  // unknown role rejected
  const runU = "20261229-140000-r16u-critic";
  const dirU = join(h.stateDir, "runs", runU);
  mkdirSync(dirU, { recursive: true, mode: 0o700 });
  writeDetachedMetaAtomic(dirU, {
    schema_version: 1,
    run: runU,
    role: "unknown",
    pid: 999999,
    started_at: new Date().toISOString(),
    state: "completed",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(dirU, "result.json"),
    stdout_log: join(dirU, "detached.stdout.log"),
    stderr_log: join(dirU, "detached.stderr.log"),
  });
  assert.equal(readDetachedMeta(dirU, runU), null);
  assert.equal(readOrPromoteFinalizedResultDetailed(dirU, runU, true).status, "publish_error");

  // 2. Astra H3: critic run with worker staged result rejects BEFORE promoting to result.json
  const runC = "20261229-140000-r16c-critic";
  const dirC = join(h.stateDir, "runs", runC);
  mkdirSync(dirC, { recursive: true, mode: 0o700 });
  writeLifecycle(dirC, "finalized");
  writeDetachedMetaAtomic(dirC, {
    schema_version: 1,
    run: runC,
    role: "critic",
    pid: 999999,
    started_at: new Date().toISOString(),
    state: "completed",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(dirC, "result.json"),
    stdout_log: join(dirC, "detached.stdout.log"),
    stderr_log: join(dirC, "detached.stderr.log"),
  });
  writeFileSync(join(dirC, ".result.staged.json"), JSON.stringify({
    schema_version: 2,
    role: "worker",
    run: runC,
    outcome: "CLEAN_RESULT",
    execution: "completed",
    verdict: "DONE",
    exit: 0,
    status: "completed",
    sweep_ok: true,
    survivors: [],
    changed_files: [],
    patch: join(dirC, "change.patch"),
    patch_sha256: "0".repeat(64),
    base_tree: "a".repeat(40),
    work_tree: "b".repeat(40),
    target: h.repoDir,
    verify: null,
    verify_changes: null,
    errors: [],
    text: "wrong role",
  }));
  assert.equal(readOrPromoteFinalizedResultDetailed(dirC, runC, true).status, "publish_error");
  assert.equal(existsSync(join(dirC, "result.json")), false, "mismatched staged result must NOT be promoted");
  assert.equal(existsSync(join(dirC, ".result.staged.json")), true);

  // 3. Neon M4: pre-lock lifecycle.json EIO returns publish_error (never bypasses active guard)
  const runL = "20261229-140000-r16l-direct";
  const dirL = join(h.stateDir, "runs", runL);
  mkdirSync(dirL, { recursive: true, mode: 0o700 });
  writeLifecycle(dirL, "active");
  writeDetachedMetaAtomic(dirL, {
    schema_version: 1,
    run: runL,
    role: "direct",
    pid: 999999,
    started_at: new Date().toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(dirL, "result.json"),
    stdout_log: join(dirL, "detached.stdout.log"),
    stderr_log: join(dirL, "detached.stderr.log"),
  });
  const lcPath = join(dirL, "lifecycle.json");
  fsCjs.openSync = ((p: Parameters<typeof origOpen>[0], ...rest: unknown[]) => {
    if (String(p) === lcPath) throw Object.assign(new Error("EIO lc"), { code: "EIO" });
    return (origOpen as (...a: unknown[]) => number)(p, ...rest);
  }) as typeof origOpen;
  syncBuiltinESMExports();
  try {
    const res = readOrPromoteFinalizedResultDetailed(dirL, runL, false);
    assert.equal(res.status, "publish_error");
  } finally {
    fsCjs.openSync = origOpen;
    syncBuiltinESMExports();
  }
});

test("FINAL-r16 B4 (Neon M2, Astra M2, Astra L1, Astra L2): fallback cancel apply-lock recovery, linkSync ENOSPC keeps active lifecycle, release EIO exits 1, and closeSync EIO hygiene", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);
  const snap = readConfigSnapshot(h.configFile);
  const fsCjs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const origClose = fsCjs.closeSync;
  const origLink = fsCjs.linkSync;
  const origRename = fsCjs.renameSync;
  const origOpen = fsCjs.openSync;

  // 1. Astra M2: inspectDetachedRun under held apply lock returns "running" (never "crashed")
  const runLock = "20261229-150000-r16m2-direct";
  const dirLock = join(h.stateDir, "runs", runLock);
  mkdirSync(dirLock, { recursive: true, mode: 0o700 });
  writeLifecycle(dirLock, "active");
  writeDetachedMetaAtomic(dirLock, {
    schema_version: 1,
    run: runLock,
    role: "direct",
    pid: 999999,
    started_at: new Date().toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(dirLock, "result.json"),
    stdout_log: join(dirLock, "detached.stdout.log"),
    stderr_log: join(dirLock, "detached.stderr.log"),
  });
  const relApply = lock(h.stateDir, dirLock, dirLock, [], "apply");
  try {
    const inspected = inspectDetachedRun(h.stateDir, dirLock, runLock, snap, h.env);
    assert.equal(inspected.inspection.state, "running");
  } finally {
    relApply();
  }

  // 2. Astra M2: synthetic cancel linkSync ENOSPC leaves lifecycle.json active (never finalized without result.json)
  const runEnospc = "20261229-150000-r16enospc-direct";
  const dirEnospc = join(h.stateDir, "runs", runEnospc);
  mkdirSync(dirEnospc, { recursive: true, mode: 0o700 });
  writeLifecycle(dirEnospc, "active");
  const dummyScript = join(h.root, "ds-worker.mjs");
  writeFileSync(dummyScript, "setInterval(() => {}, 1000);\n", { mode: 0o700 });
  const sleeper1 = spawn(process.execPath, [dummyScript, "direct", "--internal-detached-run", runEnospc], {
    detached: true,
    stdio: "ignore",
  });
  sleeper1.unref();
  t.after(() => { if (process.platform === "win32") return closeFixture(sleeper1); try { process.kill(-sleeper1.pid!, "SIGKILL"); } catch {} });
  writeDetachedMetaAtomic(dirEnospc, {
    schema_version: 1,
    run: runEnospc,
    role: "direct",
    pid: sleeper1.pid!,
    started_at: new Date().toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(dirEnospc, "result.json"),
    stdout_log: join(dirEnospc, "detached.stdout.log"),
    stderr_log: join(dirEnospc, "detached.stderr.log"),
  });
  fsCjs.linkSync = ((src: Parameters<typeof origLink>[0], dst: Parameters<typeof origLink>[1]) => {
    if (String(dst) === join(dirEnospc, "result.json")) {
      throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    }
    return origLink(src, dst);
  }) as typeof origLink;
  syncBuiltinESMExports();
  try {
    let enOut = "";
    const rc = await runCancel(h.stateDir, [runEnospc, "--json"], {
      cwd: h.repoDir,
      snapshot: snap,
      env: h.env,
      stdout: { write: (s: string) => { enOut += s; return true; } },
    });
    if (process.platform === "win32") assertUnconfirmed(rc, enOut, sleeper1);
    assert.equal(rc, 1, enOut);
    assert.equal(existsSync(join(dirEnospc, "result.json")), false);
    assert.equal(JSON.parse(readFileSync(join(dirEnospc, "lifecycle.json"), "utf8")).state, "active");
  } finally {
    fsCjs.linkSync = origLink;
    syncBuiltinESMExports();
  }

  // 3. Astra L2 + Neon M2: fallback lock release EIO exits 1 (never hidden behind exit 0)
  const runRel = "20261229-150000-r16rel-direct";
  const dirRel = join(h.stateDir, "runs", runRel);
  mkdirSync(dirRel, { recursive: true, mode: 0o700 });
  writeLifecycle(dirRel, "active");
  const sleeper2 = spawn(process.execPath, [dummyScript, "direct", "--internal-detached-run", runRel], {
    detached: true,
    stdio: "ignore",
  });
  sleeper2.unref();
  t.after(() => { if (process.platform === "win32") return closeFixture(sleeper2); try { process.kill(-sleeper2.pid!, "SIGKILL"); } catch {} });
  writeDetachedMetaAtomic(dirRel, {
    schema_version: 1,
    run: runRel,
    role: "direct",
    pid: sleeper2.pid!,
    started_at: new Date().toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(dirRel, "result.json"),
    stdout_log: join(dirRel, "detached.stdout.log"),
    stderr_log: join(dirRel, "detached.stderr.log"),
  });
  let injectedRelEio = false;
  fsCjs.renameSync = ((from: Parameters<typeof origRename>[0], to: Parameters<typeof origRename>[1]) => {
    if (!injectedRelEio && String(to).includes(".release-")) {
      injectedRelEio = true;
      // Inject a raced valid result.json before failing lock release
      writeFileSync(join(dirRel, "result.json"), JSON.stringify({
        schema_version: 2,
        role: "direct",
        run: runRel,
        outcome: "INTERRUPTED",
        execution: "cancelled",
        verdict: null,
        exit: 130,
        status: "failed",
        sweep_ok: true,
        survivors: [],
        changed_files: null,
        patch: null,
        patch_sha256: null,
        verify: null,
        verify_changes: null,
        errors: ["cancelled"],
        text: "",
      }), { mode: 0o600 });
      throw Object.assign(new Error("EIO release"), { code: "EIO" });
    }
    return origRename(from, to);
  }) as typeof origRename;
  syncBuiltinESMExports();
  try {
    let relOut = "";
    const rc = await runCancel(h.stateDir, [runRel, "--json"], {
      cwd: h.repoDir,
      snapshot: snap,
      env: h.env,
      stdout: { write: (s: string) => { relOut += s; return true; } },
    });
    if (process.platform === "win32") {
      assertUnconfirmed(rc, relOut, sleeper2);
      assert.equal(injectedRelEio, false);
      assert.equal(readResultFile(dirRel), null);
    } else {
      assert.equal(injectedRelEio, true);
      assert.equal(rc, 1, relOut);
      assert.equal(JSON.parse(relOut).state, "error");
    }
  } finally {
    fsCjs.renameSync = origRename;
    syncBuiltinESMExports();
  }

  // 4. Astra L1: readTailNoFollow ignores closeSync EIO and readDetachedMetaDetailed returns read_error
  const tailPath = join(dirLock, "detached.stderr.log");
  writeFileSync(tailPath, "line1\nline2\n");
  let tailFd = -1;
  fsCjs.openSync = ((p: Parameters<typeof origOpen>[0], ...rest: unknown[]) => {
    const fd = (origOpen as (...a: unknown[]) => number)(p, ...rest);
    if (String(p) === tailPath || String(p) === join(dirLock, "detached.json")) tailFd = fd;
    return fd;
  }) as typeof origOpen;
  fsCjs.closeSync = ((fd: number) => {
    if (fd === tailFd) {
      tailFd = -1;
      origClose(fd);
      throw Object.assign(new Error("EIO close"), { code: "EIO" });
    }
    return origClose(fd);
  }) as typeof origClose;
  syncBuiltinESMExports();
  try {
    assert.equal(readTailNoFollow(tailPath), "line1\nline2");
    assert.equal(readDetachedMetaDetailed(dirLock, runLock).status, "read_error");
  } finally {
    fsCjs.openSync = origOpen;
    fsCjs.closeSync = origClose;
    syncBuiltinESMExports();
  }
});

test("detached child refuses with finalized REFUSED exit 2 when DS_ALLOW_DOTENV drifts across launch handoff", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "unexpected model call"));
  const h = createHarness(t, mock.endpoint);
  writeFileSync(join(h.repoDir, ".env"), "SECRET_KEY=SENTINEL_DETACH_DRIFT_555\n");
  const baseCfg = readFileSync(h.configFile, "utf8").replace(/^DS_ALLOW_DOTENV=.*$/gm, "").trimEnd();

  const cases: Array<{ role: "worker" | "explorer" | "reviewer"; fromVal: "1" | "0"; toVal: "0" | "1" }> = [
    { role: "worker", fromVal: "1", toVal: "0" },
    { role: "worker", fromVal: "0", toVal: "1" },
    { role: "explorer", fromVal: "1", toVal: "0" },
    { role: "explorer", fromVal: "0", toVal: "1" },
    { role: "reviewer", fromVal: "1", toVal: "0" },
    { role: "reviewer", fromVal: "0", toVal: "1" },
  ];

  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i]!;
    const initialCfg = `${baseCfg}\nDS_ALLOW_DOTENV=${c.fromVal}\n`;
    const flippedCfg = `${baseCfg}\nDS_ALLOW_DOTENV=${c.toVal}\n`;
    writeFileSync(h.configFile, initialCfg, { mode: 0o600 });

    const swapHook = join(h.root, `swap-dotenv-${i}.cjs`);
    writeFileSync(
      swapHook,
      `const cp = require("node:child_process");
const fs = require("node:fs");
const origSpawn = cp.spawn;
let flipped = false;
cp.spawn = function (cmd, args, opts) {
  if (!flipped && Array.isArray(args) && args.includes("--internal-detached-run")) {
    flipped = true;
    const cfg = ${JSON.stringify(h.configFile)};
    const tmp = cfg + ".swap-${i}";
    fs.writeFileSync(tmp, ${JSON.stringify(flippedCfg)}, { mode: 0o600 });
    fs.renameSync(tmp, cfg);
  }
  return origSpawn.call(this, cmd, args, opts);
};
require("node:module").syncBuiltinESMExports();
`,
      { mode: 0o600 },
    );

    const swapEnv: NodeJS.ProcessEnv = {
      ...h.env,
      NODE_OPTIONS: `${h.env.NODE_OPTIONS} --require=${swapHook}`,
    };
    const launch = await runCli(
      [c.role, "--detach", "--dir", h.repoDir, "--json", "Read .env"],
      swapEnv,
      h.repoDir,
    );
    assert.equal(launch.code, 0, `${c.role} ${c.fromVal}->${c.toVal} launch failed: ${launch.stderr} ${launch.stdout}`);
    const launched = JSON.parse(launch.stdout) as { run: string; run_dir: string };
    const meta = readDetachedMeta(launched.run_dir, launched.run);
    assert.equal(meta?.block_project_secrets, c.fromVal === "0", `${c.role} ${c.fromVal}->${c.toVal} parent metadata`);

    const waited = await runCli(
      ["wait", launched.run, "--timeout", "10", "--poll-ms", "50", "--json"],
      h.env,
      h.repoDir,
    );
    assert.equal(waited.code, 2, `${c.role} ${c.fromVal}->${c.toVal} wait exit: ${waited.stdout} ${waited.stderr}`);
    const waitJson = JSON.parse(waited.stdout) as { outcome: string; exit: number; errors: string[] };
    assert.equal(waitJson.outcome, "REFUSED");
    assert.equal(waitJson.exit, 2);
    assert.ok(
      waitJson.errors.some((e) => /DS_ALLOW_DOTENV secret-file policy drifted during detached launch/.test(e)),
      `${c.role} ${c.fromVal}->${c.toVal} missing drift error: ${JSON.stringify(waitJson.errors)}`,
    );
    assert.equal(waited.stdout.includes("SENTINEL_DETACH_DRIFT_555"), false);
    assert.equal(waited.stderr.includes("SENTINEL_DETACH_DRIFT_555"), false);

    const status = await runCli(["status", launched.run, "--json"], h.env, h.repoDir);
    assert.equal(status.code, 0, status.stdout);
    const statusJson = JSON.parse(status.stdout) as { state: string; exit: number; outcome: string };
    assert.equal(statusJson.state, "completed");
    assert.equal(statusJson.exit, 2);
    assert.equal(statusJson.outcome, "REFUSED");
    assert.equal(readLifecycle(launched.run_dir)?.state, "finalized");
  }
  assert.equal(mock.requests.length, 0, "no model request may be sent when detached secret policy drifts");
});

test("detached child fails closed on EIO or malformed block_project_secrets while allowing valid legacy metadata", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "### SUMMARY\nLegacy ok.\n### FINDINGS\nNone.\n### SEARCH COVERAGE\n1 file.\n### GAPS\nNone."));
  const h = createHarness(t, mock.endpoint);
  writeFileSync(join(h.repoDir, ".env"), "SECRET_KEY=SENTINEL_META_FAILCLOSED_888\n");
  const baseCfg = readFileSync(h.configFile, "utf8").replace(/^DS_ALLOW_DOTENV=.*$/gm, "").trimEnd();
  writeFileSync(h.configFile, `${baseCfg}\nDS_ALLOW_DOTENV=0\n`, { mode: 0o600 });

  const eioMarker = join(h.root, "child-eio-fired");
  const eioHook = join(h.root, "child-meta-eio.cjs");
  writeFileSync(
    eioHook,
    `const fs = require("node:fs");
const origOpenSync = fs.openSync;
const isChild = process.argv.includes("--internal-detached-run");
let fired = false;
if (isChild) {
  fs.openSync = function (p, ...rest) {
    if (!fired && String(p).endsWith("detached.json")) {
      fired = true;
      fs.writeFileSync(${JSON.stringify(eioMarker)}, "1");
      const err = new Error("injected detached.json EIO");
      err.code = "EIO";
      throw err;
    }
    return origOpenSync.call(this, p, ...rest);
  };
  require("node:module").syncBuiltinESMExports();
}
`,
    { mode: 0o600 },
  );

  const eioEnv: NodeJS.ProcessEnv = {
    ...h.env,
    NODE_OPTIONS: `${h.env.NODE_OPTIONS} --require=${eioHook}`,
  };
  const launchEio = await runCli(
    ["explorer", "--detach", "--dir", h.repoDir, "--json", "List files"],
    eioEnv,
    h.repoDir,
  );
  assert.equal(launchEio.code, 0, `${launchEio.stderr} ${launchEio.stdout}`);
  const eioLaunched = JSON.parse(launchEio.stdout) as { run: string; run_dir: string };
  const waitEio = await runCli(
    ["wait", eioLaunched.run, "--timeout", "10", "--poll-ms", "50", "--json"],
    h.env,
    h.repoDir,
  );
  assert.equal(existsSync(eioMarker), true, "expected child EIO hook to fire");
  assert.equal(waitEio.code, 2, `${waitEio.stdout} ${waitEio.stderr}`);
  const waitEioJson = JSON.parse(waitEio.stdout) as { outcome: string; exit: number; errors: string[] };
  assert.equal(waitEioJson.outcome, "REFUSED");
  assert.equal(waitEioJson.exit, 2);
  assert.ok(
    waitEioJson.errors.some((e) => /detached run metadata validation failed \(read_error\)/.test(e)),
    JSON.stringify(waitEioJson.errors),
  );
  assert.equal(readLifecycle(eioLaunched.run_dir)?.state, "finalized");
  assert.equal(readDetachedMetaDetailed(eioLaunched.run_dir, eioLaunched.run).status, "ok");
  assert.equal(mock.requests.length, 0);

  const badRunId = "20261230-120000-malformed-explorer";
  const badRunDir = join(h.stateDir, "runs", badRunId);
  mkdirSync(badRunDir, { recursive: true, mode: 0o700 });
  writeLifecycle(badRunDir, "active");
  writeFileSync(
    join(badRunDir, "detached.json"),
    `${JSON.stringify({
      schema_version: 1,
      run: badRunId,
      role: "explorer",
      pid: process.pid,
      started_at: new Date().toISOString(),
      state: "running",
      dir: h.repoDir,
      fail_on_verdict: false,
      json_mode: true,
      result_path: join(badRunDir, "result.json"),
      stdout_log: join(badRunDir, "detached.stdout.log"),
      stderr_log: join(badRunDir, "detached.stderr.log"),
      block_project_secrets: "true",
    })}\n`,
    { mode: 0o600 },
  );
  const badMetaRes = readDetachedMetaDetailed(badRunDir, badRunId);
  assert.equal(badMetaRes.status, "invalid");
  assert.match(badMetaRes.error, /block_project_secrets must be a boolean/);

  const badChild = await runCli(
    ["explorer", "--internal-detached-run", badRunId, "--dir", h.repoDir, "--json", "List files"],
    h.env,
    h.repoDir,
  );
  assert.equal(badChild.code, 2, `${badChild.stdout} ${badChild.stderr}`);
  const badResult = readResultFile(badRunDir);
  assert.ok(badResult !== null);
  assert.equal(badResult.data.outcome, "REFUSED");
  assert.equal(badResult.data.exit, 2);
  assert.ok(
    Array.isArray(badResult.data.errors)
      && (badResult.data.errors as string[]).some((e) => /detached run metadata validation failed \(invalid\)/.test(e)),
    JSON.stringify(badResult.data.errors),
  );
  assert.equal(readLifecycle(badRunDir)?.state, "finalized");
  assert.equal(mock.requests.length, 0);

  const legacyRunId = "20261230-120001-legacy-explorer";
  const legacyRunDir = join(h.stateDir, "runs", legacyRunId);
  mkdirSync(legacyRunDir, { recursive: true, mode: 0o700 });
  writeLifecycle(legacyRunDir, "active");
  writeDetachedMetaAtomic(legacyRunDir, {
    schema_version: 1,
    run: legacyRunId,
    role: "explorer",
    pid: process.pid,
    started_at: new Date().toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(legacyRunDir, "result.json"),
    stdout_log: join(legacyRunDir, "detached.stdout.log"),
    stderr_log: join(legacyRunDir, "detached.stderr.log"),
  });
  const legacyMetaRes = readDetachedMetaDetailed(legacyRunDir, legacyRunId);
  assert.equal(legacyMetaRes.status, "ok");
  assert.equal(legacyMetaRes.meta.block_project_secrets, undefined);

  const legacyChild = await runCli(
    ["explorer", "--internal-detached-run", legacyRunId, "--dir", h.repoDir, "--json", "List files"],
    h.env,
    h.repoDir,
  );
  assert.equal(legacyChild.code, 0, `${legacyChild.stdout} ${legacyChild.stderr}`);
  const legacyResult = readResultFile(legacyRunDir);
  assert.ok(legacyResult !== null);
  assert.equal(legacyResult.data.outcome, "CLEAN_RESULT");
  assert.equal(legacyResult.data.exit, 0);
  assert.equal(readLifecycle(legacyRunDir)?.state, "finalized");
});

test("win32 native: detach lifecycle (--detach, status, wait, cancel) and policy drift fail-closed", { skip: process.platform !== "win32" }, async (t) => {
  const mock = await startMockServer(t, (_req, res, body) => {
    const raw = JSON.stringify(body.messages ?? []);
    if (raw.includes("HANG_WIN")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const timer = setTimeout(() => {
        if (!res.writableEnded && !res.destroyed) res.end();
      }, 30_000);
      res.once("close", () => clearTimeout(timer));
      return;
    }
    sendSse(res, "WIN_DETACH_OK");
  });
  const h = createHarness(t, mock.endpoint);

  const launch = await runCli(["direct", "--detach", "--json", "HANG_WIN"], h.env, h.repoDir);
  assert.equal(launch.code, 0, launch.stderr || launch.stdout);
  const info = JSON.parse(launch.stdout) as { run: string; pid: number; state: string };
  assert.equal(info.state, "running");
  assert.ok(isSafeRunId(info.run));

  const st = await runCli(["status", info.run, "--json"], h.env, h.repoDir);
  assert.equal(st.code, 0, st.stderr || st.stdout);
  assert.equal(JSON.parse(st.stdout).state, "running");

  const wt = await runCli(["wait", info.run, "--timeout", "1", "--poll-ms", "100", "--json"], h.env, h.repoDir);
  assert.equal(wt.code, STILL_RUNNING_EXIT, wt.stderr || wt.stdout);

  const cn = await runCli(["cancel", info.run, "--json"], h.env, h.repoDir);
  assert.equal(cn.code, 0, cn.stderr || cn.stdout);
  assert.equal(JSON.parse(cn.stdout).state, "cancelled");
  assert.equal(isPidAlive(info.pid), false);
  assert.equal(JSON.parse(cn.stdout).stopped, true);
  assert.equal(JSON.parse(cn.stdout).signalled, true);
  assert.equal(readResultFile(join(h.stateDir, "runs", info.run))?.data.outcome, "INTERRUPTED");

  const driftRun = "20261230-150000-windrift-explorer";
  const driftDir = join(h.stateDir, "runs", driftRun);
  mkdirSync(driftDir, { recursive: true });
  writeLifecycle(driftDir, "active");
  writeDetachedMetaAtomic(driftDir, {
    schema_version: 1,
    run: driftRun,
    role: "explorer",
    pid: process.pid,
    started_at: new Date().toISOString(),
    state: "running",
    dir: h.repoDir,
    fail_on_verdict: false,
    json_mode: true,
    result_path: join(driftDir, "result.json"),
    stdout_log: join(driftDir, "detached.stdout.log"),
    stderr_log: join(driftDir, "detached.stderr.log"),
    block_project_secrets: true,
  });
  const driftChild = await runCli(
    ["explorer", "--internal-detached-run", driftRun, "--dir", h.repoDir, "--json", "List"],
    { ...h.env, DS_ALLOW_DOTENV: "1" },
    h.repoDir,
  );
  assert.equal(driftChild.code, 2);
  const driftRes = readResultFile(driftDir);
  assert.ok(driftRes !== null);
  assert.equal(driftRes.data.outcome, "REFUSED");
});
