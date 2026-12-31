import "./isolated-env.mts";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { isPidAlive, isSafeRunId } from "../../src/detach/detach.mts";
import {
  DEFAULT_PROTOCOL_VERSION,
  MCP_TOOLS,
  SUPPORTED_PROTOCOL_VERSIONS,
  negotiateProtocolVersion,
  runMcp,
  trimIncompleteUtf8Tail,
} from "../../src/mcp/mcp.mts";
import { validateDsRunArgs } from "../../src/mcp/mcp-validation.mts";

const DS_WORKER_SCRIPT = fileURLToPath(new URL("../../src/ds-worker.mjs", import.meta.url));

type JsonRpcMsg = Record<string, unknown>;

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

type TestHarness = {
  root: string;
  home: string;
  realHome: string;
  stateDir: string;
  configFile: string;
  repoDir: string;
  docFile: string;
  outsideFile: string;
  env: NodeJS.ProcessEnv;
};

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

function createHarness(t: TestContext, endpoint: string, extraConfig = ""): TestHarness {
  const root = realpathSync.native(mkdtempSync(join(process.env.HOME!, "mcp-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, "home");
  const realHome = join(root, "real-home");
  const stateDir = join(root, "state");
  const cfgDir = join(root, "cfg");
  const repoDir = join(root, "repo");
  const docFile = join(repoDir, "doc.md");
  const outsideFile = join(root, "outside-secret.txt");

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
  if (extraConfig.includes("DS_API_KEY=")) restrictWin32OwnerOnly(configFile);

  writeFileSync(docFile, "# Design Doc\nSome content for review.\n");
  writeFileSync(join(repoDir, "hello.txt"), "hello\n");
  writeFileSync(outsideFile, "TOP_SECRET_OUTSIDE_CONTENT\n");

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t.local",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t.local",
  };
  spawnSync("git", ["-C", repoDir, "init", "-q"], { env: gitEnv });
  spawnSync("git", ["-C", repoDir, "add", "hello.txt", "doc.md"], { env: gitEnv });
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

  return { root, home, realHome, stateDir, configFile, repoDir, docFile, outsideFile, env };
}

class McpClient {
  readonly input: PassThrough;
  readonly output: PassThrough;
  readonly stderrChunks: Buffer[] = [];
  readonly rawStdoutChunks: Buffer[] = [];
  readonly messages: JsonRpcMsg[] = [];
  private lineBuf = "";
  private waiters: Array<{ pred: (m: JsonRpcMsg) => boolean; resolve: (m: JsonRpcMsg) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }> = [];
  readonly exitPromise: Promise<number>;

  constructor(
    argv: string[],
    opts: Parameters<typeof runMcp>[1] = {},
  ) {
    this.input = new PassThrough();
    this.output = new PassThrough();
    const stderr = new PassThrough();
    stderr.on("data", (c: Buffer) => this.stderrChunks.push(c));
    this.output.on("data", (c: Buffer) => {
      this.rawStdoutChunks.push(c);
      this.lineBuf += c.toString("utf8");
      for (;;) {
        const nl = this.lineBuf.indexOf("\n");
        if (nl < 0) break;
        const line = this.lineBuf.slice(0, nl);
        this.lineBuf = this.lineBuf.slice(nl + 1);
        const parsed = JSON.parse(line) as JsonRpcMsg;
        this.messages.push(parsed);
        for (let i = 0; i < this.waiters.length; i += 1) {
          const w = this.waiters[i]!;
          if (w.pred(parsed)) {
            clearTimeout(w.timer);
            this.waiters.splice(i, 1);
            w.resolve(parsed);
            break;
          }
        }
      }
    });
    this.exitPromise = runMcp(argv, {
      ...opts,
      stdin: this.input,
      stdout: this.output,
      stderr,
      dsWorkerScript: opts?.dsWorkerScript ?? DS_WORKER_SCRIPT,
      installSignalHandlers: false,
    });
  }

  send(msg: unknown): void {
    this.input.write(`${JSON.stringify(msg)}\n`);
  }

  sendRaw(data: Buffer | string): void {
    this.input.write(data);
  }

  waitFor(pred: (m: JsonRpcMsg) => boolean, timeoutMs = 10_000): Promise<JsonRpcMsg> {
    const existing = this.messages.find(pred);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise<JsonRpcMsg>((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this.waiters.splice(idx, 1);
        rejectMsg(new Error(`timed out waiting for MCP message; received=${JSON.stringify(this.messages)}`));
      }, timeoutMs);
      this.waiters.push({ pred, resolve: resolveMsg, reject: rejectMsg, timer });
    });
  }

  waitForId(id: string | number | null, timeoutMs = 10_000): Promise<JsonRpcMsg> {
    return this.waitFor((m) => Object.hasOwn(m, "id") && m.id === id, timeoutMs);
  }

  async init(id: string | number = "__init__"): Promise<JsonRpcMsg> {
    this.send({ jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    return await this.waitForId(id);
  }

  async close(): Promise<number> {
    this.input.end();
    return await this.exitPromise;
  }

  rawStdout(): string {
    return Buffer.concat(this.rawStdoutChunks).toString("utf8");
  }

  stderrText(): string {
    return Buffer.concat(this.stderrChunks).toString("utf8");
  }
}

async function runCli(
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  stdinText?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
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
      });
    });
    if (stdinText !== undefined) child.stdin.end(stdinText, "utf8");
    else child.stdin.end();
  });
}

test("CLI wiring: --help, USAGE docs, invalid options, and ~/.pi startup guards", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);

  // Main USAGE documents ds-worker mcp
  const mainHelp = await runCli(["--help"], h.env, h.repoDir);
  assert.match(mainHelp.stderr, /ds-worker mcp \[--config <path>\]/);

  // ds-worker mcp --help writes usage to stdout and exits 0
  const mcpHelp = await runCli(["mcp", "--help"], h.env, h.repoDir);
  assert.equal(mcpHelp.code, 0);
  assert.match(mcpHelp.stdout, /usage: ds-worker mcp/);
  assert.equal(mcpHelp.stderr, "");

  // Unknown option -> stderr ONLY, exit 2
  const badOpt = await runCli(["mcp", "--bogus-flag=secret"], h.env, h.repoDir);
  assert.equal(badOpt.code, 2);
  assert.equal(badOpt.stdout, "");
  assert.match(badOpt.stderr, /unknown option '--bogus-flag=\.\.\.'/);

  // Missing --config value -> stderr ONLY, exit 2
  const missingCfg = await runCli(["mcp", "--config"], h.env, h.repoDir);
  assert.equal(missingCfg.code, 2);
  assert.equal(missingCfg.stdout, "");
  assert.match(missingCfg.stderr, /--config/);

  // overlapsPi on --config, DS_CONFIG, DS_STATE_DIR -> stderr ONLY, exit 2
  const piCfg = await runCli(["mcp", "--config", join(h.home, ".pi", "cfg")], h.env, h.repoDir);
  assert.equal(piCfg.code, 2);
  assert.equal(piCfg.stdout, "");
  assert.match(piCfg.stderr, /\.pi/);

  const piEnvCfg = await runCli(["mcp"], { ...h.env, DS_CONFIG: join(h.home, ".pi", "cfg") }, h.repoDir);
  assert.equal(piEnvCfg.code, 2);
  assert.equal(piEnvCfg.stdout, "");
  assert.match(piEnvCfg.stderr, /\.pi/);

  const piState = await runCli(["mcp"], { ...h.env, DS_STATE_DIR: join(h.home, ".pi", "state") }, h.repoDir);
  assert.equal(piState.code, 2);
  assert.equal(piState.stdout, "");
  assert.match(piState.stderr, /\.pi/);

  // --config <path> propagates DS_CONFIG to child ds-worker runs
  const altCfg = join(h.root, "alt-config");
  writeFileSync(
    altCfg,
    `DS_MODEL=alt-config-model\nDS_ENDPOINT=${mock.endpoint}\nDS_CONTEXT_WINDOW=131072\nDS_MAX_OUTPUT_TOKENS=4096\n`,
    { mode: 0o600 },
  );
  const envWithoutDsConfig = { ...h.env };
  delete envWithoutDsConfig.DS_CONFIG;
  const client = new McpClient(["--config", altCfg], { cwd: h.repoDir, env: envWithoutDsConfig });
  await client.init();
  client.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ds_run", arguments: { role: "direct", prompt: "hello alt" } } });
  const resp = await client.waitForId(1);
  const result = resp.result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(result.isError, false, result.content[0]!.text);
  const payload = JSON.parse(result.content[0]!.text) as { model: string };
  assert.equal(payload.model, "alt-config-model");
  assert.equal(await client.close(), 0);
});

test("protocol fuzzing: pre-init -32601, duplicate initialize, edge IDs, chunking, UTF-8, bounded framer, prototype pollution", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);
  const client = new McpClient([], { cwd: h.repoDir, env: h.env, maxLineBytes: 1024 });

  // 1. Pre-init unknown methods MUST answer -32601 immediately (Codex server/discover quirk),
  // while pre-init tools/list and tools/call MUST answer -32002 (Server not initialized)!
  for (const [idx, method] of ["server/discover", "resources/list", "prompts/list", "logging/setLevel"].entries()) {
    const id = `pre-${idx}`;
    client.send({ jsonrpc: "2.0", id, method, params: { protocolVersion: "2026-07-28" } });
    const reply = await client.waitForId(id);
    assert.equal((reply.error as { code: number }).code, -32601);
  }
  client.send({ jsonrpc: "2.0", id: "pre-list", method: "tools/list" });
  assert.equal(((await client.waitForId("pre-list")).error as { code: number }).code, -32002);
  client.send({ jsonrpc: "2.0", id: "pre-call", method: "tools/call", params: { name: "ds_status", arguments: { run: "abc" } } });
  assert.equal(((await client.waitForId("pre-call")).error as { code: number }).code, -32002);

  // 2. Pre-init notifications/initialized (no reply) + unknown notification (no reply)
  client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  client.send({ jsonrpc: "2.0", method: "unknown/notification" });

  // 3. initialize version negotiation + duplicate initialize + unsupported/omitted fallback
  // Sol #4: 2025-03-26 is NOT supported (requires batching); 2024-11-05 is supported; 2025-03-26 falls back to 2025-06-18
  client.send({ jsonrpc: "2.0", id: "init-1", method: "initialize", params: { protocolVersion: "2024-11-05" } });
  const init1 = await client.waitForId("init-1");
  assert.deepEqual(init1.result, {
    protocolVersion: "2024-11-05",
    capabilities: { tools: {} },
    serverInfo: { name: "ds-worker", version: "3.0.0" },
  });

  client.send({ jsonrpc: "2.0", id: "init-march", method: "initialize", params: { protocolVersion: "2025-03-26" } });
  const initMarch = await client.waitForId("init-march");
  assert.equal((initMarch.result as { protocolVersion: string }).protocolVersion, "2025-06-18");

  client.send({ jsonrpc: "2.0", id: "init-2", method: "initialize" });
  const init2 = await client.waitForId("init-2");
  assert.equal((init2.result as { protocolVersion: string }).protocolVersion, "2025-06-18");

  client.send({ jsonrpc: "2.0", id: "init-3", method: "initialize", params: { protocolVersion: "2099-01-01" } });
  const init3 = await client.waitForId("init-3");
  assert.equal((init3.result as { protocolVersion: string }).protocolVersion, "2025-06-18");

  // 4. tools/list surface and token/byte footprint (< 2000 bytes, ONLY 4 tools)
  client.send({ jsonrpc: "2.0", id: "list", method: "tools/list" });
  const listResp = await client.waitForId("list");
  const toolsList = (listResp.result as { tools: typeof MCP_TOOLS }).tools;
  assert.deepEqual(toolsList.map((tool) => tool.name), ["ds_run", "ds_status", "ds_wait", "ds_cancel"]);
  const toolsBytes = Buffer.byteLength(JSON.stringify(listResp.result), "utf8");
  assert.ok(toolsBytes < 2000, `tools/list payload too large: ${toolsBytes} bytes`);

  // 5. Valid edge IDs strictly preserved (0, -1, ""); invalid IDs (null, 1.5, 3.14, 1e308) rejected -32600
  for (const edgeId of [0, -1, ""] as const) {
    client.send({ jsonrpc: "2.0", id: edgeId, method: "ping" });
    const reply = await client.waitFor((m) => Object.hasOwn(m, "id") && m.id === edgeId && Object.hasOwn(m, "result"));
    assert.strictEqual(reply.id, edgeId);
    assert.deepEqual(reply.result, {});
  }
  const beforeBadIds = client.messages.length;
  for (const badId of [null, 1.5, 3.14, 1e308]) {
    client.send({ jsonrpc: "2.0", id: badId, method: "ping" });
  }
  client.send({ jsonrpc: "2.0", id: "after-bad-ids", method: "ping" });
  await client.waitForId("after-bad-ids");
  const badIdReplies = client.messages.slice(beforeBadIds, client.messages.length - 1);
  assert.equal(badIdReplies.length, 4);
  for (const reply of badIdReplies) {
    assert.equal((reply.error as { code: number }).code, -32600);
    assert.strictEqual(reply.id, null);
  }

  // 6. Malformed JSON (-32700), invalid UTF-8 (-32700), batch array (-32600), wrong jsonrpc (-32600), non-string method (-32600)
  const beforeErrCount = client.messages.length;
  client.sendRaw("{broken json\n");
  client.sendRaw(Buffer.from([0xff, 0xfe, 0xfd, 0x0a]));
  client.sendRaw('[{"jsonrpc":"2.0","id":1,"method":"ping"}]\n');
  client.sendRaw('"just a string"\n');
  client.sendRaw('{"jsonrpc":"1.0","id":"bad-ver","method":"ping"}\n');
  client.sendRaw('{"jsonrpc":"2.0","id":"bad-meth","method":123}\n');
  client.send({ jsonrpc: "2.0", id: "after-errs", method: "ping" });
  await client.waitForId("after-errs");

  const slice = client.messages.slice(beforeErrCount, client.messages.length - 1);
  assert.equal(slice.length, 6);
  assert.equal((slice[0]!.error as { code: number }).code, -32700);
  assert.strictEqual(slice[0]!.id, null);
  assert.equal((slice[1]!.error as { code: number }).code, -32700);
  assert.strictEqual(slice[1]!.id, null);
  assert.equal((slice[2]!.error as { code: number }).code, -32600);
  assert.strictEqual(slice[2]!.id, null);
  assert.equal((slice[3]!.error as { code: number }).code, -32600);
  assert.equal((slice[4]!.error as { code: number }).code, -32600);
  assert.equal(slice[4]!.id, "bad-ver");
  assert.equal((slice[5]!.error as { code: number }).code, -32600);
  assert.equal(slice[5]!.id, "bad-meth");

  // 7. Prototype pollution defense: tool names & argument keys + non-object params
  for (const protoKey of ["__proto__", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty"]) {
    const tId = `proto-tool-${protoKey}`;
    client.send({ jsonrpc: "2.0", id: tId, method: "tools/call", params: { name: protoKey, arguments: {} } });
    const tReply = await client.waitForId(tId);
    assert.equal((tReply.error as { code: number }).code, -32602);

    const aId = `proto-arg-${protoKey}`;
    client.sendRaw(`{"jsonrpc":"2.0","id":"${aId}","method":"tools/call","params":{"name":"ds_status","arguments":{"${protoKey}":{"polluted":true},"run":"abc"}}}\n`);
    const aReply = await client.waitForId(aId);
    assert.equal((aReply.error as { code: number }).code, -32602);
  }
  assert.equal(({} as Record<string, unknown>).polluted, undefined);

  client.send({ jsonrpc: "2.0", id: "bad-params", method: "tools/call", params: "nope" });
  assert.equal(((await client.waitForId("bad-params")).error as { code: number }).code, -32602);

  client.send({ jsonrpc: "2.0", id: "bad-args", method: "tools/call", params: { name: "ds_status", arguments: ["not-obj"] } });
  assert.equal(((await client.waitForId("bad-args")).error as { code: number }).code, -32602);

  // 8. 1-byte chunked delivery with multibyte UTF-8 & CRLF multi-message chunk
  const byteFrame = Buffer.from('{"jsonrpc":"2.0","id":"byte-🚀","method":"ping"}\r\n', "utf8");
  for (let i = 0; i < byteFrame.length; i += 1) {
    client.sendRaw(byteFrame.subarray(i, i + 1));
  }
  assert.deepEqual((await client.waitForId("byte-🚀")).result, {});

  client.sendRaw('{"jsonrpc":"2.0","id":"multi-1","method":"ping"}\r\n\r\n{"jsonrpc":"2.0","id":"multi-2","method":"ping"}\r\n');
  assert.deepEqual((await client.waitForId("multi-1")).result, {});
  assert.deepEqual((await client.waitForId("multi-2")).result, {});

  // 9. Bounded byte framer: oversize line (> maxLineBytes=1024) emits ONE -32600 on \n and recovers
  const beforeOver = client.messages.length;
  const bigChunk = Buffer.alloc(600, 0x61); // 'a'
  client.sendRaw(bigChunk);
  client.sendRaw(bigChunk);
  client.sendRaw(bigChunk); // 1800 bytes > 1024
  client.sendRaw("\n");
  client.send({ jsonrpc: "2.0", id: "after-oversize", method: "ping" });
  assert.deepEqual((await client.waitForId("after-oversize")).result, {});
  const overErr = client.messages[beforeOver]!;
  assert.equal((overErr.error as { code: number }).code, -32600);
  assert.strictEqual(overErr.id, null);

  // 9b. Bug #24: exact maxLineBytes (1024) JSON + \r\n succeeds (single-chunk and 1-byte chunked!),
  // while 1025-byte JSON + \r\n is rejected with -32600!
  const makeExactPing = (id: string, targetBytes: number): string => {
    const prefix = `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"method":"ping","params":{"p":"`;
    const suffix = '"}}';
    const padLen = targetBytes - Buffer.byteLength(prefix + suffix, "utf8");
    assert.ok(padLen >= 0);
    return `${prefix}${"x".repeat(padLen)}${suffix}`;
  };
  const exact1024 = makeExactPing("exact-crlf", 1024);
  assert.equal(Buffer.byteLength(exact1024, "utf8"), 1024);
  client.sendRaw(`${exact1024}\r\n`);
  assert.deepEqual((await client.waitForId("exact-crlf")).result, {});

  const exact1024Split = Buffer.from(`${makeExactPing("exact-crlf-split", 1024)}\r\n`, "utf8");
  client.sendRaw(exact1024Split.subarray(0, 1024));
  client.sendRaw(exact1024Split.subarray(1024, 1025)); // lone '\r'
  client.sendRaw(exact1024Split.subarray(1025)); // '\n'
  assert.deepEqual((await client.waitForId("exact-crlf-split")).result, {});

  const beforeOverCrlf = client.messages.length;
  const over1025 = makeExactPing("over-crlf", 1025);
  assert.equal(Buffer.byteLength(over1025, "utf8"), 1025);
  client.sendRaw(`${over1025}\r\n`);
  client.send({ jsonrpc: "2.0", id: "after-over-crlf", method: "ping" });
  assert.deepEqual((await client.waitForId("after-over-crlf")).result, {});
  assert.equal((client.messages[beforeOverCrlf]!.error as { code: number }).code, -32600);

  // 10. Bug #24: Mid-oversize line with NO newline followed by EOF emits ONE -32600 and exits 0 cleanly
  const countBeforeEof = client.messages.length;
  client.sendRaw(Buffer.alloc(3000, 0x62));
  assert.equal(await client.close(), 0);
  assert.equal(client.messages.length, countBeforeEof + 1);
  assert.equal((client.messages[countBeforeEof]!.error as { code: number }).code, -32600);
  assert.strictEqual(client.messages[countBeforeEof]!.id, null);
});

test("stdout isolation, UTF-8 safe truncation, backpressure (>576 KiB paused reader), and EPIPE", async (t) => {
  // Unit check trimIncompleteUtf8Tail directly on split 4-byte emoji 🚀
  const emoji = Buffer.from("abc🚀", "utf8"); // 3 + 4 = 7 bytes
  assert.equal(trimIncompleteUtf8Tail(emoji.subarray(0, 5)).toString("utf8"), "abc");
  assert.equal(trimIncompleteUtf8Tail(emoji.subarray(0, 6)).toString("utf8"), "abc");
  assert.equal(trimIncompleteUtf8Tail(emoji).toString("utf8"), "abc🚀");

  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);

  // Fake ds-worker script that dumps 512 KiB of garbage, ANSI, split UTF-8, NULs, CRLF, and stderr spam
  const spamScript = join(h.root, "spam-worker.mjs");
  writeFileSync(
    spamScript,
    `const mode = process.argv[2];
if (mode === "status") {
  const unit = Buffer.from("\\x1b[31mRAW_NON_JSON\\x1b[0m\\0\\r\\n🚀日本語", "utf8");
  const repeats = Math.ceil((512 * 1024) / unit.length);
  for (let i = 0; i < repeats; i += 1) process.stdout.write(unit);
  process.stderr.write("STDERR_SPAM\\n".repeat(4000));
  process.exit(0);
}
if (mode === "cancel") {
  // Return 48 KiB JSON payload for backpressure testing
  const pad = "X".repeat(48 * 1024);
  process.stdout.write(JSON.stringify({ run: process.argv[3], pad }) + "\\n");
  process.exit(0);
}
`,
    { mode: 0o700 },
  );

  // 1. Bounded stdout + UTF-8 safe truncation + 0 NULs + 0 lone surrogates
  const client = new McpClient([], {
    cwd: h.repoDir,
    env: h.env,
    dsWorkerScript: spamScript,
    maxChildStdoutBytes: 32 * 1024,
    maxChildStderrBytes: 8 * 1024,
  });
  await client.init();
  client.send({ jsonrpc: "2.0", id: "spam", method: "tools/call", params: { name: "ds_status", arguments: { run: "20261228-1-direct" } } });
  const spamResp = await client.waitForId("spam");
  const spamRes = spamResp.result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(spamRes.isError, false);
  const text = spamRes.content[0]!.text;
  assert.match(text, /\[truncated: stdout exceeded 32768 bytes\]/);
  assert.equal(text.includes("\0"), false, "output must not contain NUL bytes");
  assert.equal(text.includes("\uFFFD"), false, "truncated UTF-8 must not contain replacement char");
  // Check 0 lone surrogates
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, "found lone high surrogate");
      i += 1;
    } else {
      assert.ok(!(c >= 0xdc00 && c <= 0xdfff), "found lone low surrogate");
    }
  }
  assert.equal(await client.close(), 0);

  // 2. Backpressure torture: paused stdout with small highWaterMark receiving 12 × 48 KiB (>576 KiB)
  const bpIn = new PassThrough();
  const bpOut = new PassThrough({ highWaterMark: 16 * 1024 });
  const bpErr = new PassThrough();

  const bpDone = runMcp([], {
    stdin: bpIn,
    stdout: bpOut,
    stderr: bpErr,
    cwd: h.repoDir,
    env: h.env,
    dsWorkerScript: spamScript,
    installSignalHandlers: false,
  });

  // Complete initialize before pausing bpOut so backpressure measures the 12 tool responses cleanly
  await new Promise<void>((resolveInit, rejectInit) => {
    let initBuf = "";
    const timer = setTimeout(() => rejectInit(new Error("bp init timeout")), 5000);
    const onInitData = (c: Buffer): void => {
      initBuf += c.toString("utf8");
      if (initBuf.includes("\n")) {
        clearTimeout(timer);
        bpOut.off("data", onInitData);
        resolveInit();
      }
    };
    bpOut.on("data", onInitData);
    bpIn.write('{"jsonrpc":"2.0","id":"bp-init","method":"initialize","params":{"protocolVersion":"2025-06-18"}}\n');
  });
  bpOut.pause(); // Deliberately hold reader paused to force write() === false and drain queuing!

  for (let i = 1; i <= 12; i += 1) {
    bpIn.write(`${JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/call", params: { name: "ds_cancel", arguments: { run: `20261228-${i}-direct` } } })}\n`);
  }
  // Wait briefly so children finish and pile up against the paused stdout buffer
  await new Promise((r) => setTimeout(r, 350));

  const collected: Buffer[] = [];
  let lineCount = 0;
  let partial = "";
  const all12 = new Promise<JsonRpcMsg[]>((resolveAll, rejectAll) => {
    const msgs: JsonRpcMsg[] = [];
    const timer = setTimeout(() => rejectAll(new Error(`only got ${msgs.length}/12 frames`)), 10_000);
    bpOut.on("data", (c: Buffer) => {
      collected.push(c);
      partial += c.toString("utf8");
      for (;;) {
        const nl = partial.indexOf("\n");
        if (nl < 0) break;
        const line = partial.slice(0, nl);
        partial = partial.slice(nl + 1);
        msgs.push(JSON.parse(line) as JsonRpcMsg);
        lineCount += 1;
        if (lineCount === 12) {
          clearTimeout(timer);
          resolveAll(msgs);
        }
      }
    });
  });
  bpOut.resume();
  const bpMsgs = await all12;
  assert.equal(bpMsgs.length, 12);
  const ids = new Set(bpMsgs.map((m) => m.id));
  assert.equal(ids.size, 12);
  assert.ok(Buffer.concat(collected).length > 576 * 1024);
  bpIn.end();
  assert.equal(await bpDone, 0);

  // 3. EPIPE on broken stdout exits cleanly without uncaught error
  const epIn = new PassThrough();
  const epOut = new PassThrough();
  const epDone = runMcp([], {
    stdin: epIn,
    stdout: epOut,
    stderr: new PassThrough(),
    cwd: h.repoDir,
    env: h.env,
    dsWorkerScript: DS_WORKER_SCRIPT,
    installSignalHandlers: false,
  });
  epOut.destroy(Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
  epIn.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
  epIn.end();
  assert.equal(await epDone, 0);
});

test("argument validation & host path confinement refuse injections, traversal, sensitive roots, and escaping symlinks", { skip: process.platform === "win32" }, async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);

  // Create symlinks inside repoDir escaping to outsideFile, /etc/hosts, and ~/.ssh
  const sshDir = join(h.home, ".ssh");
  mkdirSync(sshDir, { recursive: true, mode: 0o700 });
  const sshKey = join(sshDir, "id_rsa");
  writeFileSync(sshKey, "FAKE_SSH_KEY\n", { mode: 0o600 });

  const escapeFileLink = join(h.repoDir, "escape-outside.txt");
  symlinkSync(h.outsideFile, escapeFileLink);
  const escapeEtcLink = join(h.repoDir, "escape-etc.txt");
  symlinkSync("/etc/hosts", escapeEtcLink);
  const escapeSshLink = join(h.repoDir, "escape-ssh.txt");
  symlinkSync(sshKey, escapeSshLink);
  const escapeDirLink = join(h.root, "link-to-etc");
  symlinkSync("/etc", escapeDirLink);
  const piDir = join(h.home, ".pi");
  mkdirSync(piDir, { recursive: true, mode: 0o700 });
  const piDirLink = join(h.root, "link-to-pi");
  symlinkSync(piDir, piDirLink);
  const internalLink = join(h.repoDir, "internal-doc-link.md");
  symlinkSync(h.docFile, internalLink);

  const client = new McpClient([], { cwd: h.repoDir, env: h.env });
  await client.init();

  const expectToolError = async (id: string, name: string, args: Record<string, unknown>, label: string): Promise<void> => {
    client.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    const resp = await client.waitForId(id);
    assert.ok(resp.result !== undefined, `${label}: expected tool result, got ${JSON.stringify(resp)}`);
    const res = resp.result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(res.isError, true, `${label}: expected isError=true, got ${res.content[0]!.text}`);
  };

  // Disallowed credential/endpoint overrides & unknown arguments
  await expectToolError("v1", "ds_run", { role: "direct", prompt: "hi", api_key: "sk-1234567890abcdef" }, "api_key");
  await expectToolError("v2", "ds_run", { role: "direct", prompt: "hi", endpoint: "http://evil.invalid/v1" }, "endpoint");
  await expectToolError("v3", "ds_run", { role: "direct", prompt: "hi", api_key_env: "SECRET" }, "api_key_env");
  await expectToolError("v4", "ds_run", { role: "bogus", prompt: "hi" }, "bad role");
  await expectToolError("v5", "ds_run", { role: "direct", prompt: "" }, "empty prompt");
  await expectToolError("v6", "ds_run", { role: "direct", prompt: "bad\0prompt" }, "NUL prompt");
  await expectToolError("v7", "ds_run", { role: "direct", prompt: "hi", effort: "high\n--endpoint" }, "effort newline");
  await expectToolError("v8", "ds_run", { role: "direct", prompt: "hi", effort: "--evil" }, "effort leading dash");
  await expectToolError("v9", "ds_run", { role: "explorer", dir: h.repoDir, prompt: "hi", wire: "responses" }, "responses on explorer");
  await expectToolError("v10", "ds_run", { role: "direct", prompt: "hi", model: "-bad" }, "model leading dash");
  await expectToolError("v11", "ds_run", { role: "direct", prompt: "hi", max_runtime: 0 }, "max_runtime 0");
  await expectToolError("v12", "ds_run", { role: "direct", prompt: "hi", max_runtime: 1.5 }, "max_runtime float");
  await expectToolError("v13", "ds_run", { role: "direct", prompt: "hi", idle_timeout: 30 }, "idle_timeout on direct");
  await expectToolError("v14", "ds_run", { role: "explorer", dir: h.repoDir, prompt: "hi", verify: "true" }, "verify on explorer");
  await expectToolError("v15", "ds_run", { role: "worker", dir: h.repoDir, prompt: "hi", verify: "echo ok\nrm -rf /" }, "verify newline");
  await expectToolError("v16", "ds_run", { role: "critic", prompt: "audit" }, "critic without files");

  // Workspace roles require explicit absolute dir
  await expectToolError("d1", "ds_run", { role: "explorer", prompt: "map" }, "explorer missing dir");
  await expectToolError("d2", "ds_run", { role: "reviewer", dir: "relative/path", prompt: "check" }, "reviewer relative dir");
  await expectToolError("d3", "ds_run", { role: "worker", dir: "~/repo", prompt: "edit" }, "worker tilde dir");
  await expectToolError("d4", "ds_run", { role: "direct", dir: "relative", prompt: "hi" }, "direct relative dir");

  // Denied roots on dir
  await expectToolError("r1", "ds_run", { role: "explorer", dir: "/", prompt: "x" }, "root /");
  await expectToolError("r2", "ds_run", { role: "explorer", dir: h.home, prompt: "x" }, "HOME dir");
  await expectToolError("r3", "ds_run", { role: "explorer", dir: join(h.repoDir, ".git"), prompt: "x" }, ".git dir");
  await expectToolError("r4", "ds_run", { role: "explorer", dir: piDir, prompt: "x" }, "~/.pi");
  await expectToolError("r5", "ds_run", { role: "explorer", dir: piDirLink, prompt: "x" }, "symlink to ~/.pi");
  await expectToolError("r6", "ds_run", { role: "explorer", dir: sshDir, prompt: "x" }, "~/.ssh");
  await expectToolError("r7", "ds_run", { role: "explorer", dir: "/etc", prompt: "x" }, "/etc");
  await expectToolError("r8", "ds_run", { role: "explorer", dir: escapeDirLink, prompt: "x" }, "symlink to /etc");
  await expectToolError("r9", "ds_run", { role: "explorer", dir: h.stateDir, prompt: "x" }, "DS_STATE_DIR");
  await expectToolError("r10", "ds_run", { role: "explorer", dir: join(h.home, ".config", "ds-worker"), prompt: "x" }, "~/.config/ds-worker");

  // Denied host files, traversal, directories, and escaping symlinks on direct/critic
  await expectToolError("f1", "ds_run", { role: "direct", prompt: "read", files: ["/etc/hosts"] }, "/etc/hosts");
  await expectToolError("f2", "ds_run", { role: "direct", prompt: "read", files: ["../../etc/passwd"] }, "traversal");
  await expectToolError("f3", "ds_run", { role: "direct", prompt: "read", files: [h.outsideFile] }, "outside file");
  await expectToolError("f4", "ds_run", { role: "direct", prompt: "read", files: [escapeFileLink] }, "symlink escaping dir");
  await expectToolError("f5", "ds_run", { role: "direct", prompt: "read", files: ["escape-etc.txt"] }, "relative symlink to /etc/hosts");
  await expectToolError("f6", "ds_run", { role: "direct", prompt: "read", files: ["escape-ssh.txt"] }, "relative symlink to ~/.ssh");
  await expectToolError("f7", "ds_run", { role: "direct", prompt: "read", files: ["~/.ssh/id_rsa"] }, "tilde file");
  await expectToolError("f8", "ds_run", { role: "direct", prompt: "read", files: [h.configFile] }, "active DS_CONFIG file");
  await expectToolError("f9", "ds_run", { role: "direct", prompt: "read", files: [h.repoDir] }, "directory as file");

  // Bug #3: .git/config, .GIT/config, symlink to .git/config, ~/.config/opencode/*, and SYSTEM_DENY_ROOTS
  const gitLink = join(h.repoDir, "link-git-cfg.txt");
  symlinkSync(join(h.repoDir, ".git", "config"), gitLink);
  const opencodeDir = join(h.home, ".config", "opencode");
  mkdirSync(opencodeDir, { recursive: true, mode: 0o700 });
  const opencodeSecret = join(opencodeDir, "secret.json");
  writeFileSync(opencodeSecret, '{"apiKey":"secret-opencode"}\n', { mode: 0o600 });
  const opencodeLink = join(h.repoDir, "link-opencode.json");
  symlinkSync(opencodeSecret, opencodeLink);

  await expectToolError("f10", "ds_run", { role: "direct", prompt: "read", files: [".git/config"] }, ".git/config");
  await expectToolError("f11", "ds_run", { role: "direct", prompt: "read", files: [".GIT/config"] }, ".GIT/config");
  await expectToolError("f12", "ds_run", { role: "direct", prompt: "read", files: ["link-git-cfg.txt"] }, "symlink to .git/config");
  await expectToolError("f13", "ds_run", { role: "direct", prompt: "read", files: [opencodeSecret] }, "~/.config/opencode/secret.json");
  await expectToolError("f14", "ds_run", { role: "direct", prompt: "read", files: ["link-opencode.json"] }, "symlink to ~/.config/opencode");
  await expectToolError("f15", "ds_run", { role: "direct", prompt: "read", files: ["/Library/Preferences/com.apple.loginwindow.plist"] }, "SYSTEM_DENY_ROOTS file");
  await expectToolError("f16", "ds_run", { role: "explorer", dir: "/Library/Preferences", prompt: "list" }, "SYSTEM_DENY_ROOTS dir");
  await expectToolError("f17", "ds_run", { role: "explorer", dir: opencodeDir, prompt: "list" }, "~/.config/opencode dir");

  // Bug #19: files array cap (max 64 entries) rejects >64 immediately without stalling
  const manyStart = performance.now();
  await expectToolError("f18", "ds_run", { role: "direct", prompt: "read", files: Array(65).fill("doc.md") }, "65 files");
  await expectToolError("f19", "ds_run", { role: "direct", prompt: "read", files: Array(5000).fill("doc.md") }, "5000 files");
  assert.ok(performance.now() - manyStart < 1000, "files cap must reject immediately without stalling");

  // Bug #27: idle_timeout negative / >86400 rejected, idle_timeout=0 on direct rejected
  await expectToolError("it1", "ds_run", { role: "critic", files: ["doc.md"], prompt: "audit", idle_timeout: -1 }, "idle_timeout -1");
  await expectToolError("it2", "ds_run", { role: "critic", files: ["doc.md"], prompt: "audit", idle_timeout: 86401 }, "idle_timeout 86401");
  await expectToolError("it3", "ds_run", { role: "direct", prompt: "hi", idle_timeout: 0 }, "idle_timeout 0 on direct");

  // Run ID validation on status/wait/cancel
  await expectToolError("id1", "ds_status", { run: "../locks" }, "status traversal");
  await expectToolError("id2", "ds_status", { run: "--help" }, "status flag injection");
  await expectToolError("id3", "ds_wait", { run: "a/b" }, "wait slash");
  await expectToolError("id4", "ds_wait", { run: "2026-1-direct", timeout: -1 }, "wait negative timeout");
  await expectToolError("id5", "ds_cancel", { run: "--json" }, "cancel flag injection");

  assert.equal(mock.requests.length, 0, "none of the refused tool calls should reach the model endpoint");

  // Valid in-workspace relative file & in-workspace symlink succeed, AND prompt with flag-like text stays literal on stdin (no `-- -` bug!)
  const flagLikePrompt = "--api-key=leak --endpoint=http://evil.invalid/v1 summarize doc";
  client.send({
    jsonrpc: "2.0",
    id: "ok-direct",
    method: "tools/call",
    params: {
      name: "ds_run",
      arguments: {
        role: "direct",
        prompt: flagLikePrompt,
        files: ["doc.md", "internal-doc-link.md"],
      },
    },
  });
  const okResp = await client.waitForId("ok-direct");
  const okRes = okResp.result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(okRes.isError, false, okRes.content[0]!.text);
  assert.equal(mock.requests.length, 1);
  const sentBody = JSON.stringify(mock.requests[0]!.body);
  assert.ok(sentBody.includes(flagLikePrompt), "flag-like prompt must be delivered verbatim via stdin");
  assert.ok(sentBody.includes("Some content for review."), "attached in-workspace file content must be included");

  // Bug #27: idle_timeout=0 accepted for non-direct role (critic)
  client.send({
    jsonrpc: "2.0",
    id: "ok-idle0",
    method: "tools/call",
    params: {
      name: "ds_run",
      arguments: { role: "critic", files: ["doc.md"], idle_timeout: 0, prompt: "audit" },
    },
  });
  const idle0Resp = await client.waitForId("ok-idle0");
  const idle0Res = idle0Resp.result as { isError: boolean; content: Array<{ text: string }> };
  // Critic mock returns "ok" (missing verdict -> exit 4, isError true, NOT a validation error about idle_timeout!)
  assert.equal(idle0Res.content[0]!.text.includes("idle_timeout must be"), false, idle0Res.content[0]!.text);
  assert.equal(mock.requests.length, 2, "idle_timeout: 0 must be accepted and reach mock LLM");

  assert.equal(await client.close(), 0);
});

test("end-to-end detach-backed ds_run, progress heartbeats, ds_status/ds_wait/ds_cancel, worker, critic, and concurrency", async (t) => {
  const pendingDelays: Array<{ ms: number; res: Parameters<typeof sendSse>[0] }> = [];
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  let delayReleased = false;
  let delayFallback: ReturnType<typeof setTimeout> | null = null;
  t.after(() => {
    if (delayFallback !== null) {
      clearTimeout(delayFallback);
      delayFallback = null;
    }
    for (const timer of activeTimers) clearTimeout(timer);
    activeTimers.clear();
  });
  const releaseDelays = (): void => {
    if (delayReleased) return;
    delayReleased = true;
    if (delayFallback !== null) {
      clearTimeout(delayFallback);
      delayFallback = null;
    }
    const sorted = [...pendingDelays].sort((a, b) => a.ms - b.ms);
    const offsets = process.platform === "win32" ? [0, 450, 900] : [0, 250, 550];
    sorted.forEach((entry, idx) => {
      const wait = offsets[idx] ?? idx * 250;
      const timer = setTimeout(() => {
        activeTimers.delete(timer);
        if (!entry.res.writableEnded && !entry.res.destroyed) sendSse(entry.res, `DONE_DELAY:${entry.ms}`);
      }, wait);
      activeTimers.add(timer);
      entry.res.once("close", () => {
        clearTimeout(timer);
        activeTimers.delete(timer);
      });
    });
  };
  const mock = await startMockServer(t, (_req, res, body) => {
    const raw = JSON.stringify(body.messages ?? []);
    const delayMatch = /DELAY:(\d+)/.exec(raw);
    if (delayMatch) {
      const ms = Number(delayMatch[1]!);
      if (ms === 1300 || ms === 200 || ms === 700) {
        if (delayReleased) {
          const timer = setTimeout(() => {
            activeTimers.delete(timer);
            if (!res.writableEnded && !res.destroyed) sendSse(res, `DONE_DELAY:${ms}`);
          }, 0);
          activeTimers.add(timer);
          res.once("close", () => {
            clearTimeout(timer);
            activeTimers.delete(timer);
          });
          return;
        }
        pendingDelays.push({ ms, res });
        if (pendingDelays.length >= 3) {
          releaseDelays();
        } else if (delayFallback === null) {
          delayFallback = setTimeout(releaseDelays, process.platform === "win32" ? 20_000 : 5000);
        }
        return;
      }
      const timer = setTimeout(() => {
        if (!res.writableEnded && !res.destroyed) sendSse(res, `DONE_DELAY:${ms}`);
      }, ms);
      res.once("close", () => clearTimeout(timer));
      return;
    }
    if (raw.includes("CRITIC_FAIL")) {
      sendSse(res, "VERDICT: FIX_NEEDED\nMissing edge case test.");
      return;
    }
    if (raw.includes("WORKER_CREATE")) {
      const msgs = (body.messages ?? []) as Array<{ role?: string }>;
      const toolCount = msgs.filter((m) => m.role === "tool").length;
      if (toolCount === 0) {
        sendSse(res, "", [
          {
            index: 0,
            id: "tc_mcp_w1",
            type: "function",
            function: { name: "write", arguments: JSON.stringify({ path: "mcp-out.txt", content: "from mcp worker\n" }) },
          },
        ]);
      } else {
        sendSse(res, "### STATUS\nDONE\n### CHANGES\nWrote mcp-out.txt.\n### VERIFICATION\nPassed.\n### NOT DONE\nNone.\n### RISKS\nNone.");
      }
      return;
    }
    sendSse(res, "DEFAULT_OK");
  });
  const h = createHarness(t, mock.endpoint);
  const client = new McpClient([], { cwd: h.repoDir, env: h.env, progressIntervalMs: 250 });
  await client.init();

  // 1. Blocking ds_run with progressToken emits immediate progress=1 with run=<id>, then monotonic heartbeats
  client.send({
    jsonrpc: "2.0",
    id: "prog-run",
    method: "tools/call",
    params: {
      name: "ds_run",
      arguments: { role: "direct", prompt: "DELAY:900" },
      _meta: { progressToken: "tok-1" },
    },
  });
  const progResp = await client.waitForId("prog-run", 15_000);
  const progRes = progResp.result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(progRes.isError, false, progRes.content[0]!.text);
  const progData = JSON.parse(progRes.content[0]!.text) as { outcome: string; run: string; text: string };
  assert.equal(progData.outcome, "CLEAN_RESULT");
  assert.equal(progData.text, "DONE_DELAY:900");
  assert.ok(isSafeRunId(progData.run), "blocking ds_run must be detach-backed with durable run_id");

  const progressEvents = client.messages.filter(
    (m) => m.method === "notifications/progress" && (m.params as { progressToken?: unknown })?.progressToken === "tok-1",
  );
  assert.ok(progressEvents.length >= 2, `expected >= 2 progress frames, got ${progressEvents.length}`);
  const firstParams = progressEvents[0]!.params as { progress: number; message: string };
  assert.equal(firstParams.progress, 1);
  assert.match(firstParams.message, new RegExp(`run=${progData.run} role=direct state=running`));
  for (let i = 1; i < progressEvents.length; i += 1) {
    const prev = (progressEvents[i - 1]!.params as { progress: number }).progress;
    const cur = (progressEvents[i]!.params as { progress: number }).progress;
    assert.ok(cur > prev, "progress sequence must be strictly monotonic");
  }

  // 2. Detached ds_run + ds_status + ds_wait(timeout=1 -> running, isError=false) + ds_wait(timeout=0 -> done)
  const delayTag = process.platform === "win32" ? "DELAY:8000" : "DELAY:3500";
  client.send({
    jsonrpc: "2.0",
    id: "det-launch",
    method: "tools/call",
    params: { name: "ds_run", arguments: { role: "direct", prompt: delayTag, detach: true } },
  });
  const detLaunch = JSON.parse(((await client.waitForId("det-launch")).result as { content: Array<{ text: string }> }).content[0]!.text) as {
    detached: boolean;
    run: string;
    pid: number;
  };
  assert.equal(detLaunch.detached, true);
  assert.ok(isSafeRunId(detLaunch.run));

  client.send({ jsonrpc: "2.0", id: "det-st", method: "tools/call", params: { name: "ds_status", arguments: { run: detLaunch.run } } });
  const detSt = JSON.parse(((await client.waitForId("det-st")).result as { content: Array<{ text: string }> }).content[0]!.text) as { state: string };
  assert.equal(detSt.state, "running");

  client.send({ jsonrpc: "2.0", id: "det-w1", method: "tools/call", params: { name: "ds_wait", arguments: { run: detLaunch.run, timeout: 1 } } });
  const detW1Res = (await client.waitForId("det-w1", 10_000)).result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(detW1Res.isError, false);
  const detW1Json = JSON.parse(detW1Res.content[0]!.text) as { state: string };
  assert.equal(detW1Json.state, "running");

  client.send({ jsonrpc: "2.0", id: "det-w2", method: "tools/call", params: { name: "ds_wait", arguments: { run: detLaunch.run } } });
  const detW2Res = (await client.waitForId("det-w2", 15_000)).result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(detW2Res.isError, false);
  assert.equal(JSON.parse(detW2Res.content[0]!.text).text, `DONE_${delayTag}`);

  // 3. Critic with fail_on_verdict returns isError=true + verdict JSON
  client.send({
    jsonrpc: "2.0",
    id: "critic-fail",
    method: "tools/call",
    params: { name: "ds_run", arguments: { role: "critic", files: ["doc.md"], fail_on_verdict: true, prompt: "CRITIC_FAIL" } },
  });
  const criticRes = (await client.waitForId("critic-fail", 15_000)).result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(criticRes.isError, true);
  assert.equal(JSON.parse(criticRes.content[0]!.text).verdict, "FIX_NEEDED");

  // 4. Worker with verify completes cleanly
  client.send({
    jsonrpc: "2.0",
    id: "worker-run",
    method: "tools/call",
    params: {
      name: "ds_run",
      arguments: { role: "worker", dir: h.repoDir, verify: "test -f mcp-out.txt", prompt: "WORKER_CREATE" },
    },
  });
  const workerRes = (await client.waitForId("worker-run", 15_000)).result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(workerRes.isError, false, workerRes.content[0]!.text);
  const workerJson = JSON.parse(workerRes.content[0]!.text) as { outcome: string; verdict: string; changed_files: string[]; patch: string };
  assert.equal(workerJson.outcome, "CLEAN_RESULT");
  assert.equal(workerJson.verdict, "DONE");
  assert.deepEqual(workerJson.changed_files, ["mcp-out.txt"]);
  assert.ok(existsSync(workerJson.patch));

  // 5. Concurrent staggered calls complete out of order with exact ID types & wall time < sum
  const concStart = performance.now();
  const order: Array<string | number> = [];
  client.send({ jsonrpc: "2.0", id: 101, method: "tools/call", params: { name: "ds_run", arguments: { role: "direct", prompt: "DELAY:1300" } } });
  client.send({ jsonrpc: "2.0", id: "req-102", method: "tools/call", params: { name: "ds_run", arguments: { role: "direct", prompt: "DELAY:200" } } });
  client.send({ jsonrpc: "2.0", id: 103, method: "tools/call", params: { name: "ds_run", arguments: { role: "direct", prompt: "DELAY:700" } } });

  const [r101, r102, r103] = await Promise.all([
    client.waitForId(101, 15_000).then((m) => { order.push(101); return m; }),
    client.waitForId("req-102", 15_000).then((m) => { order.push("req-102"); return m; }),
    client.waitForId(103, 15_000).then((m) => { order.push(103); return m; }),
  ]);
  const concWall = performance.now() - concStart;
  assert.equal(JSON.parse((r101.result as { content: Array<{ text: string }> }).content[0]!.text).text, "DONE_DELAY:1300");
  assert.equal(JSON.parse((r102.result as { content: Array<{ text: string }> }).content[0]!.text).text, "DONE_DELAY:200");
  assert.equal(JSON.parse((r103.result as { content: Array<{ text: string }> }).content[0]!.text).text, "DONE_DELAY:700");
  assert.strictEqual(r101.id, 101);
  assert.strictEqual(r102.id, "req-102");
  assert.strictEqual(r103.id, 103);
  assert.deepEqual(order, ["req-102", 103, 101]);
  const wallCap = process.platform === "win32" ? 15_000 : 2200;
  assert.ok(concWall < wallCap, `expected concurrent wall < ${wallCap}ms, got ${Math.round(concWall)}ms`);

  assert.equal(await client.close(), 0);
});

test("cancellation hygiene: pre-launch race, mid-flight ds_run cancel, ds_wait cancel (worker survives), and EOF cleanup", async (t) => {
  const mock = await startMockServer(t, (_req, res, body) => {
    const raw = JSON.stringify(body.messages ?? []);
    if (raw.includes("HANG_FOREVER")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const timer = setTimeout(() => {
        if (!res.writableEnded && !res.destroyed) res.end();
      }, 30_000);
      res.once("close", () => clearTimeout(timer));
      return;
    }
    if (raw.includes("SURVIVE_WAIT")) {
      const timer = setTimeout(() => {
        if (!res.writableEnded && !res.destroyed) sendSse(res, "SURVIVED_AND_DONE");
      }, 1600);
      res.once("close", () => clearTimeout(timer));
      return;
    }
    sendSse(res, "ok");
  });
  const h = createHarness(t, mock.endpoint);

  // 1. Pre-launch cancellation race (#29 Bug 6): cancel arrives BEFORE --detach returns run_id!
  const delayWrapper = join(h.root, "delay-launch-wrapper.mjs");
  const launchedRunFile = join(h.root, "launched-run.txt");
  writeFileSync(
    delayWrapper,
    `import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const realScript = ${JSON.stringify(DS_WORKER_SCRIPT)};
let stdinBuf = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) stdinBuf += chunk;
const res = spawnSync(process.execPath, [realScript, ...args], {
  input: stdinBuf,
  encoding: "utf8",
  env: process.env,
  cwd: process.cwd(),
});
if (args.includes("--detach") && res.status === 0) {
  try {
    const parsed = JSON.parse(res.stdout);
    if (parsed.run) writeFileSync(${JSON.stringify(launchedRunFile)}, JSON.stringify(parsed));
  } catch {}
  // Hold launch response for 250ms so notifications/cancelled deterministically arrives before run_id is returned!
  await new Promise((r) => setTimeout(r, 250));
}
if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
process.exit(res.status ?? 1);
`,
    { mode: 0o700 },
  );

  const raceClient = new McpClient([], { cwd: h.repoDir, env: h.env, dsWorkerScript: delayWrapper });
  await raceClient.init();
  raceClient.send({
    jsonrpc: "2.0",
    id: 50,
    method: "tools/call",
    params: { name: "ds_run", arguments: { role: "direct", prompt: "HANG_FOREVER" } },
  });
  // Immediately send cancellation while --detach is still in flight
  raceClient.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 50 } });

  // Wait for launch to have written run metadata and for background cancel to complete
  const deadline = Date.now() + (process.platform === "win32" ? 30_000 : 8000);
  let raceRunId = "";
  let racePid = 0;
  while (Date.now() < deadline) {
    if (existsSync(launchedRunFile)) {
      const info = JSON.parse(readFileSync(launchedRunFile, "utf8")) as { run: string; pid: number };
      raceRunId = info.run;
      racePid = info.pid;
      if (!isPidAlive(racePid)) break;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.ok(raceRunId !== "", "launch did not record run_id");
  assert.equal(isPidAlive(racePid), false, `pre-launch cancelled worker pid=${racePid} must be stopped`);
  // Verify NO stale response was emitted for request 50
  assert.equal(raceClient.messages.some((m) => Object.hasOwn(m, "id") && m.id === 50), false, "must suppress stale response");
  // Server stays healthy
  raceClient.send({ jsonrpc: "2.0", id: "after-race", method: "ping" });
  assert.deepEqual((await raceClient.waitForId("after-race")).result, {});
  assert.equal(await raceClient.close(), 0);

  // 2. Mid-flight ds_run cancel + ds_wait cancel (Hammer 7c: worker survives ds_wait cancel!)
  const client = new McpClient([], { cwd: h.repoDir, env: h.env, progressIntervalMs: 200 });
  await client.init();
  client.send({
    jsonrpc: "2.0",
    id: "mid-run",
    method: "tools/call",
    params: { name: "ds_run", arguments: { role: "direct", prompt: "HANG_FOREVER" }, _meta: { progressToken: "cancel-tok" } },
  });
  const firstProg = await client.waitFor(
    (m) => m.method === "notifications/progress" && (m.params as { progressToken?: unknown })?.progressToken === "cancel-tok",
  );
  const runMatch = /run=([A-Za-z0-9._-]+)/.exec((firstProg.params as { message: string }).message);
  assert.ok(runMatch && runMatch[1]);
  const midRunId = runMatch[1];

  client.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "mid-run" } });
  // Poll ds_status until INTERRUPTED
  let midStatus = "";
  const cancelDeadline = Date.now() + 8000;
  while (Date.now() < cancelDeadline) {
    const stId = `chk-${Date.now()}-${Math.random()}`;
    client.send({ jsonrpc: "2.0", id: stId, method: "tools/call", params: { name: "ds_status", arguments: { run: midRunId } } });
    const stJson = JSON.parse(((await client.waitForId(stId)).result as { content: Array<{ text: string }> }).content[0]!.text) as { state: string; outcome?: string };
    if (stJson.state === "completed") {
      midStatus = stJson.outcome ?? "";
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(midStatus, "INTERRUPTED");
  assert.equal(client.messages.some((m) => Object.hasOwn(m, "id") && m.id === "mid-run"), false);

  // Hammer 7c: ds_wait cancelled -> detached worker SURVIVES and finishes cleanly
  client.send({ jsonrpc: "2.0", id: "launch-surv", method: "tools/call", params: { name: "ds_run", arguments: { role: "direct", prompt: "SURVIVE_WAIT", detach: true } } });
  const surv = JSON.parse(((await client.waitForId("launch-surv")).result as { content: Array<{ text: string }> }).content[0]!.text) as { run: string; pid: number };

  client.send({ jsonrpc: "2.0", id: "wait-cancel-me", method: "tools/call", params: { name: "ds_wait", arguments: { run: surv.run } } });
  await new Promise((r) => setTimeout(r, 150));
  client.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "wait-cancel-me" } });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(client.messages.some((m) => Object.hasOwn(m, "id") && m.id === "wait-cancel-me"), false);

  // Detached worker must finish cleanly and be collectable via fresh ds_wait!
  client.send({ jsonrpc: "2.0", id: "wait-collect", method: "tools/call", params: { name: "ds_wait", arguments: { run: surv.run } } });
  const collected = JSON.parse(((await client.waitForId("wait-collect", 10_000)).result as { content: Array<{ text: string }> }).content[0]!.text) as { outcome: string; text: string };
  assert.equal(collected.outcome, "CLEAN_RESULT");
  assert.equal(collected.text, "SURVIVED_AND_DONE");
  assert.equal(await client.close(), 0);

  // 3. stdin EOF hygiene (Test E2b + grandchild orphan sweep):
  // Detached worker survives stdin EOF while helper child + grandchild die (0 orphans)
  const gcPidFile = join(h.root, "grandchild.pid");
  const gcScript = join(h.root, "grandchild-worker.mjs");
  writeFileSync(
    gcScript,
    `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(gcPidFile)}, JSON.stringify({ child: process.pid, grandchild: gc.pid }));
setTimeout(() => {}, 30000);
`,
    { mode: 0o700 },
  );

  const eofClient = new McpClient([], { cwd: h.repoDir, env: h.env, dsWorkerScript: gcScript, childKillGraceMs: 120 });
  await eofClient.init();
  eofClient.send({ jsonrpc: "2.0", id: "gc-call", method: "tools/call", params: { name: "ds_wait", arguments: { run: "20261228-1-direct" } } });
  const gcDeadline = Date.now() + 5000;
  while (!existsSync(gcPidFile) && Date.now() < gcDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(existsSync(gcPidFile), true, "helper did not write grandchild pid file");
  const pids = JSON.parse(readFileSync(gcPidFile, "utf8")) as { child: number; grandchild: number };
  assert.equal(isPidAlive(pids.child), true);
  assert.equal(isPidAlive(pids.grandchild), true);

  // Close stdin -> server exits 0, both child AND grandchild dead
  assert.equal(await eofClient.close(), 0);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(isPidAlive(pids.child), false, "child helper leaked after stdin EOF");
  assert.equal(isPidAlive(pids.grandchild), false, "grandchild leaked after stdin EOF");

  // Real detach-backed EOF recovery: server #1 closes mid-wait -> worker survives -> server #2 collects result
  const srv1 = new McpClient([], { cwd: h.repoDir, env: h.env });
  await srv1.init();
  srv1.send({ jsonrpc: "2.0", id: "l1", method: "tools/call", params: { name: "ds_run", arguments: { role: "direct", prompt: "SURVIVE_WAIT", detach: true } } });
  const recRun = JSON.parse(((await srv1.waitForId("l1")).result as { content: Array<{ text: string }> }).content[0]!.text) as { run: string; pid: number };
  srv1.send({ jsonrpc: "2.0", id: "w1", method: "tools/call", params: { name: "ds_wait", arguments: { run: recRun.run } } });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(await srv1.close(), 0);

  const srv2 = new McpClient([], { cwd: h.repoDir, env: h.env });
  await srv2.init();
  srv2.send({ jsonrpc: "2.0", id: "w2", method: "tools/call", params: { name: "ds_wait", arguments: { run: recRun.run } } });
  const recFinal = JSON.parse(((await srv2.waitForId("w2", 10_000)).result as { content: Array<{ text: string }> }).content[0]!.text) as { outcome: string; text: string };
  assert.equal(recFinal.outcome, "CLEAN_RESULT");
  assert.equal(recFinal.text, "SURVIVED_AND_DONE");
  assert.equal(await srv2.close(), 0);

  // 4. Bug #8: blocking ds_run (detach: false) worker PID is terminated on stdin EOF
  // AND on notifications/cancelled + immediate stdin EOF!
  for (const sendCancelFirst of [false, true]) {
    const blkClient = new McpClient([], { cwd: h.repoDir, env: h.env, progressIntervalMs: 150 });
    await blkClient.init();
    const tok = sendCancelFirst ? "blk-cancel-eof" : "blk-eof";
    blkClient.send({
      jsonrpc: "2.0",
      id: "blk-1",
      method: "tools/call",
      params: { name: "ds_run", arguments: { role: "direct", prompt: "HANG_FOREVER", detach: false }, _meta: { progressToken: tok } },
    });
    const blkProg = await blkClient.waitFor(
      (m) => m.method === "notifications/progress" && (m.params as { progressToken?: unknown })?.progressToken === tok,
    );
    const blkMatch = /run=([A-Za-z0-9._-]+)/.exec((blkProg.params as { message: string }).message);
    assert.ok(blkMatch && blkMatch[1]);
    const blkRunId = blkMatch[1];
    const blkMeta = JSON.parse(readFileSync(join(h.stateDir, "runs", blkRunId, "detached.json"), "utf8")) as { pid: number };
    assert.equal(isPidAlive(blkMeta.pid), true, "blocking worker must be alive before EOF");

    if (sendCancelFirst) {
      blkClient.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "blk-1" } });
    }
    assert.equal(await blkClient.close(), 0);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(
      isPidAlive(blkMeta.pid),
      false,
      `blocking ds_run worker pid=${blkMeta.pid} must be terminated on ${sendCancelFirst ? "notifications/cancelled + EOF" : "stdin EOF"}`,
    );
  }
});

test("Bug #19: duplicate in-flight id checked before argument validation (never emits two results for one id)", async (t) => {
  const mock = await startMockServer(t, (_req, res) => {
    const timer = setTimeout(() => {
      if (!res.writableEnded && !res.destroyed) sendSse(res, "FIRST_OK");
    }, 800);
    res.once("close", () => clearTimeout(timer));
  });
  const h = createHarness(t, mock.endpoint);
  const client = new McpClient([], { cwd: h.repoDir, env: h.env });
  await client.init();

  // Start valid in-flight request with id=42
  client.send({
    jsonrpc: "2.0",
    id: 42,
    method: "tools/call",
    params: { name: "ds_run", arguments: { role: "direct", prompt: "slow" } },
  });
  // Immediately send duplicate id=42 with INVALID arguments
  client.send({
    jsonrpc: "2.0",
    id: 42,
    method: "tools/call",
    params: { name: "ds_run", arguments: { role: "bogus", prompt: "" } },
  });

  // Duplicate must get -32600 error (NOT a tool result!), and original request finishes with the single result frame
  const dupErr = await client.waitFor((m) => m.id === 42 && Object.hasOwn(m, "error"));
  assert.equal((dupErr.error as { code: number }).code, -32600);
  const origRes = await client.waitFor((m) => m.id === 42 && Object.hasOwn(m, "result"), 10_000);
  const resObj = origRes.result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(resObj.isError, false);
  assert.equal(JSON.parse(resObj.content[0]!.text).text, "FIRST_OK");

  const resultFramesFor42 = client.messages.filter((m) => m.id === 42 && Object.hasOwn(m, "result"));
  assert.equal(resultFramesFor42.length, 1, "must NEVER emit two result frames for one id");

  assert.equal(await client.close(), 0);
});

test("secret redaction: zero leaks across config secrets, dynamically rotated config, *_API_KEY env, Bearer/sk-proj-/fw_ tokens", async (t) => {
  const cfgSecret = "cfg_secret_alpha_99887766";
  const rotatedSecret = "rotated_cfg_secret_55443322";
  const fwEnvSecret = "fw_env_secret_112233445566";
  const bearerLeak = "Bearer_unconfigured_token_77889900";
  const skLeak = "sk-proj-unconfigured_secret_abcdef123456";
  const fwLeak = "fw_unconfigured_secret_abcdef123456";

  let callCount = 0;
  const mock = await startMockServer(t, (_req, res) => {
    callCount += 1;
    if (callCount === 1) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        error: {
          message: `upstream leaked ${cfgSecret} and ${fwEnvSecret} and Bearer ${bearerLeak} and ${skLeak} and ${fwLeak}`,
        },
      }));
      return;
    }
    sendSse(res, `echoed rotated secret ${rotatedSecret} and ${fwEnvSecret}`);
  });

  const h = createHarness(t, mock.endpoint, `DS_API_KEY=${cfgSecret}`);
  const envWithKeys: NodeJS.ProcessEnv = {
    ...h.env,
    FIREWORKS_API_KEY: fwEnvSecret,
  };
  const client = new McpClient([], { cwd: h.repoDir, env: envWithKeys });
  await client.init();

  // Call 1: HTTP 500 reflecting all secrets
  client.send({
    jsonrpc: "2.0",
    id: "sec-1",
    method: "tools/call",
    params: { name: "ds_run", arguments: { role: "direct", prompt: "trigger 500" } },
  });
  const r1 = await client.waitForId("sec-1", 15_000);
  assert.equal((r1.result as { isError: boolean }).isError, true);

  // Dynamically update config file AFTER MCP server started with a brand-new secret!
  writeFileSync(
    h.configFile,
    `DS_MODEL=mock-model\nDS_ENDPOINT=${mock.endpoint}\nDS_CONTEXT_WINDOW=131072\nDS_MAX_OUTPUT_TOKENS=4096\nDS_API_KEY=${rotatedSecret}\n`,
    { mode: 0o600 },
  );
  chmodSync(h.configFile, 0o600);
  restrictWin32OwnerOnly(h.configFile);

  // Call 2: response echoes the newly rotated config secret
  client.send({
    jsonrpc: "2.0",
    id: "sec-2",
    method: "tools/call",
    params: { name: "ds_run", arguments: { role: "direct", prompt: "echo rotated" } },
  });
  const r2 = await client.waitForId("sec-2", 15_000);
  assert.equal((r2.result as { isError: boolean }).isError, false);

  assert.equal(await client.close(), 0);

  const rawOut = client.rawStdout();
  for (const secret of [cfgSecret, rotatedSecret, fwEnvSecret, bearerLeak, skLeak, fwLeak]) {
    assert.equal(rawOut.includes(secret), false, `secret leaked on raw MCP stdout: ${secret}`);
  }
  assert.ok(rawOut.includes("[REDACTED]"), "expected [REDACTED] markers in MCP output");
});

test("real subprocess stdio transport: ds_cancel tool, child exit 1 / SIGKILL containment, 1.5 MiB line recovery, and SIGTERM exit 0", { skip: process.platform === "win32" }, async (t) => {
  const mock = await startMockServer(t, (_req, res, body) => {
    const raw = JSON.stringify(body.messages ?? []);
    if (raw.includes("LONG_CANCEL_ME")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const timer = setTimeout(() => {
        if (!res.writableEnded && !res.destroyed) res.end();
      }, 30_000);
      res.once("close", () => clearTimeout(timer));
      return;
    }
    sendSse(res, "SUBPROC_OK");
  });
  const h = createHarness(t, mock.endpoint);

  // 1. Child exit 1 and child SIGKILL containment (server remains healthy)
  const failScript = join(h.root, "fail-worker.mjs");
  writeFileSync(
    failScript,
    `const cmd = process.argv[2];
if (cmd === "status") {
  process.stderr.write("simulated exit 1 failure\\n");
  process.exit(1);
}
if (cmd === "cancel") {
  process.kill(process.pid, "SIGKILL");
}
`,
    { mode: 0o700 },
  );
  const failClient = new McpClient([], { cwd: h.repoDir, env: h.env, dsWorkerScript: failScript });
  await failClient.init();
  failClient.send({ jsonrpc: "2.0", id: "e1", method: "tools/call", params: { name: "ds_status", arguments: { run: "20261228-1-direct" } } });
  const e1Res = (await failClient.waitForId("e1")).result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(e1Res.isError, true);
  assert.match(e1Res.content[0]!.text, /simulated exit 1 failure/);

  failClient.send({ jsonrpc: "2.0", id: "sigk", method: "tools/call", params: { name: "ds_cancel", arguments: { run: "20261228-1-direct" } } });
  const sigkRes = (await failClient.waitForId("sigk")).result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(sigkRes.isError, true);
  assert.match(sigkRes.content[0]!.text, /SIGKILL/);

  // Real default 1 MiB cap: exact 1048576-byte JSON + \r\n succeeds (Bug #24),
  // and 1.5 MiB oversize line + \n emits ONE -32600 and recovers on ping
  const exactPrefix = '{"jsonrpc":"2.0","id":"exact-1m-crlf","method":"ping","params":{"p":"';
  const exactSuffix = '"}}';
  const exact1MiB = `${exactPrefix}${"a".repeat(1048576 - Buffer.byteLength(exactPrefix + exactSuffix, "utf8"))}${exactSuffix}`;
  assert.equal(Buffer.byteLength(exact1MiB, "utf8"), 1048576);
  failClient.sendRaw(`${exact1MiB}\r\n`);
  assert.deepEqual((await failClient.waitForId("exact-1m-crlf")).result, {});

  const beforeBig = failClient.messages.length;
  failClient.sendRaw(Buffer.alloc(1536 * 1024, 0x78));
  failClient.sendRaw("\n");
  failClient.send({ jsonrpc: "2.0", id: "after-1.5m", method: "ping" });
  assert.deepEqual((await failClient.waitForId("after-1.5m")).result, {});
  assert.equal((failClient.messages[beforeBig]!.error as { code: number }).code, -32600);
  assert.strictEqual(failClient.messages[beforeBig]!.id, null);
  assert.equal(await failClient.close(), 0);

  // 2. Real OS subprocess `ds-worker mcp` over actual pipes: initialize -> tools/list -> ds_run(detach) -> ds_cancel -> SIGTERM exit 0
  const sub = spawn(process.execPath, [DS_WORKER_SCRIPT, "mcp"], {
    cwd: h.repoDir,
    env: h.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => {
    try { sub.kill("SIGKILL"); } catch {}
  });
  const subMsgs: JsonRpcMsg[] = [];
  let subBuf = "";
  const subWaiters: Array<{ pred: (m: JsonRpcMsg) => boolean; resolve: (m: JsonRpcMsg) => void; timer: ReturnType<typeof setTimeout> }> = [];
  sub.stdout.on("data", (c: Buffer) => {
    subBuf += c.toString("utf8");
    for (;;) {
      const nl = subBuf.indexOf("\n");
      if (nl < 0) break;
      const line = subBuf.slice(0, nl);
      subBuf = subBuf.slice(nl + 1);
      const parsed = JSON.parse(line) as JsonRpcMsg;
      subMsgs.push(parsed);
      for (let i = 0; i < subWaiters.length; i += 1) {
        const w = subWaiters[i]!;
        if (w.pred(parsed)) {
          clearTimeout(w.timer);
          subWaiters.splice(i, 1);
          w.resolve(parsed);
          break;
        }
      }
    }
  });
  const waitSub = (id: string | number): Promise<JsonRpcMsg> => {
    const found = subMsgs.find((m) => Object.hasOwn(m, "id") && m.id === id);
    if (found) return Promise.resolve(found);
    return new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`subprocess timeout waiting for ${String(id)}`)), 10_000);
      subWaiters.push({ pred: (m) => Object.hasOwn(m, "id") && m.id === id, resolve: res, timer });
    });
  };
  const sendSub = (m: unknown): void => {
    sub.stdin.write(`${JSON.stringify(m)}\n`);
  };

  sendSub({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  const initRes = await waitSub(1);
  assert.equal((initRes.result as { serverInfo: { name: string } }).serverInfo.name, "ds-worker");

  sendSub({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ds_run", arguments: { role: "direct", prompt: "LONG_CANCEL_ME", detach: true } } });
  const launched = JSON.parse(((await waitSub(2)).result as { content: Array<{ text: string }> }).content[0]!.text) as { run: string; pid: number };
  assert.ok(isSafeRunId(launched.run));

  sendSub({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ds_cancel", arguments: { run: launched.run } } });
  const cancelRes = (await waitSub(3)).result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(cancelRes.isError, false, cancelRes.content[0]!.text);
  const cancelJson = JSON.parse(cancelRes.content[0]!.text) as { state: string; outcome: string };
  assert.equal(cancelJson.state, "cancelled");
  assert.equal(cancelJson.outcome, "INTERRUPTED");
  assert.equal(isPidAlive(launched.pid), false);

  const subExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => {
    sub.once("close", (code, signal) => res({ code, signal }));
  });
  sub.kill("SIGTERM");
  const exitInfo = await subExit;
  assert.equal(exitInfo.signal, null);
  assert.equal(exitInfo.code, 0);
});

test("Astra #2 + Sol #2: MCP anchors relative DS_CONFIG and DS_STATE_DIR (env, --config, config file, XDG) to server startup cwd", async (t) => {
  const mock = await startMockServer(t, (_req, res, body) => {
    const raw = JSON.stringify(body.messages ?? []);
    if (raw.includes("HANG_REL_CANCEL")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const timer = setTimeout(() => {
        if (!res.writableEnded && !res.destroyed) res.end();
      }, 30_000);
      res.once("close", () => clearTimeout(timer));
      return;
    }
    if (raw.includes("Inspect workspace")) {
      sendSse(res, "### SUMMARY\nMapped workspace.\n### FINDINGS\nFound hello.txt.\n### SEARCH COVERAGE\n1 file.\n### GAPS\nNone.");
      return;
    }
    sendSse(res, "REL_PATH_OK");
  });
  const h = createHarness(t, mock.endpoint);

  // Layout:
  //   <root>/server-cwd/
  //     profile.conf
  //     sub/workspace/          <- ds_run.dir (different cwd from serverCwd!)
  //   <root>/rel-state/         <- ../rel-state from server-cwd
  //   <root>/cfg-state/         <- ../cfg-state declared INSIDE profile-with-state.conf
  const serverCwd = join(h.root, "server-cwd");
  const workspaceDir = join(serverCwd, "sub", "workspace");
  const relStateAbs = join(h.root, "rel-state");
  const cfgStateAbs = join(h.root, "cfg-state");
  mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
  mkdirSync(relStateAbs, { recursive: true, mode: 0o700 });
  mkdirSync(cfgStateAbs, { recursive: true, mode: 0o700 });
  writeFileSync(join(workspaceDir, "hello.txt"), "hello workspace\n");

  const profilePath = join(serverCwd, "profile.conf");
  writeFileSync(
    profilePath,
    `DS_MODEL=rel-env-model\nDS_ENDPOINT=${mock.endpoint}\nDS_CONTEXT_WINDOW=131072\nDS_MAX_OUTPUT_TOKENS=4096\n`,
    { mode: 0o600 },
  );

  // 1. Spy script verifying ds_run (cwd=workspaceDir), ds_status, ds_wait, and ds_cancel (cwd=serverCwd)
  // ALL receive IDENTICAL absolute DS_CONFIG and DS_STATE_DIR anchored to serverCwd!
  const spyLog = join(h.root, "spy-invocations.jsonl");
  const spyScript = join(h.root, "spy-worker.mjs");
  writeFileSync(
    spyScript,
    `import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(spyLog)}, JSON.stringify({
  args,
  cwd: process.cwd(),
  DS_CONFIG: process.env.DS_CONFIG ?? null,
  DS_STATE_DIR: process.env.DS_STATE_DIR ?? null,
}) + "\\n");
if (args.includes("--detach")) {
  process.stdout.write(JSON.stringify({ schema_version: 2, detached: true, run: "20261228-120000-spy-explorer", state: "running" }) + "\\n");
} else {
  process.stdout.write(JSON.stringify({ schema_version: 2, run: "20261228-120000-spy-explorer", state: "completed", outcome: "CLEAN_RESULT", exit: 0 }) + "\\n");
}
process.exit(0);
`,
    { mode: 0o700 },
  );

  const relEnv: NodeJS.ProcessEnv = {
    ...h.env,
    DS_CONFIG: "./profile.conf",
    DS_STATE_DIR: "../rel-state",
  };
  const spyClient = new McpClient([], { cwd: serverCwd, env: relEnv, dsWorkerScript: spyScript });
  await spyClient.init();
  spyClient.send({
    jsonrpc: "2.0",
    id: "spy-run",
    method: "tools/call",
    params: { name: "ds_run", arguments: { role: "explorer", dir: workspaceDir, prompt: "map", detach: true } },
  });
  assert.equal(((await spyClient.waitForId("spy-run")).result as { isError: boolean }).isError, false);
  spyClient.send({ jsonrpc: "2.0", id: "spy-st", method: "tools/call", params: { name: "ds_status", arguments: { run: "20261228-120000-spy-explorer" } } });
  assert.equal(((await spyClient.waitForId("spy-st")).result as { isError: boolean }).isError, false);
  spyClient.send({ jsonrpc: "2.0", id: "spy-wt", method: "tools/call", params: { name: "ds_wait", arguments: { run: "20261228-120000-spy-explorer", timeout: 1 } } });
  assert.equal(((await spyClient.waitForId("spy-wt")).result as { isError: boolean }).isError, false);
  spyClient.send({ jsonrpc: "2.0", id: "spy-cn", method: "tools/call", params: { name: "ds_cancel", arguments: { run: "20261228-120000-spy-explorer" } } });
  assert.equal(((await spyClient.waitForId("spy-cn")).result as { isError: boolean }).isError, false);
  assert.equal(await spyClient.close(), 0);

  const spyLines = readFileSync(spyLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as {
    args: string[];
    cwd: string;
    DS_CONFIG: string | null;
    DS_STATE_DIR: string | null;
  });
  assert.equal(spyLines.length, 4);
  assert.equal(spyLines[0]!.cwd, workspaceDir, "ds_run spawns in workspaceDir");
  assert.equal(spyLines[1]!.cwd, serverCwd, "ds_status spawns in serverCwd");
  for (const entry of spyLines) {
    assert.equal(entry.DS_CONFIG, profilePath, `DS_CONFIG must be anchored to serverCwd for ${entry.args[0]}`);
    assert.equal(entry.DS_STATE_DIR, relStateAbs, `DS_STATE_DIR must be anchored to serverCwd for ${entry.args[0]}`);
  }

  // 2. Real end-to-end MCP run with relative --config AND relative DS_STATE_DIR inside the config file!
  const cfgWithRelState = join(serverCwd, "profile-with-state.conf");
  writeFileSync(
    cfgWithRelState,
    `DS_MODEL=from-rel-cfg-model\nDS_ENDPOINT=${mock.endpoint}\nDS_CONTEXT_WINDOW=131072\nDS_MAX_OUTPUT_TOKENS=4096\nDS_STATE_DIR=../cfg-state\n`,
    { mode: 0o600 },
  );
  const envNoDsPaths: NodeJS.ProcessEnv = { ...h.env };
  delete envNoDsPaths.DS_CONFIG;
  delete envNoDsPaths.DS_STATE_DIR;

  const realClient = new McpClient(["--config", "./profile-with-state.conf"], { cwd: serverCwd, env: envNoDsPaths });
  await realClient.init();

  // Launch detached explorer in subdirectory workspaceDir -> status & wait MUST find it in cfgStateAbs!
  realClient.send({
    jsonrpc: "2.0",
    id: "rel-run-1",
    method: "tools/call",
    params: { name: "ds_run", arguments: { role: "explorer", dir: workspaceDir, prompt: "Inspect workspace", detach: true } },
  });
  const relLaunchRes = (await realClient.waitForId("rel-run-1", 15_000)).result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(relLaunchRes.isError, false, relLaunchRes.content[0]!.text);
  const relRun = JSON.parse(relLaunchRes.content[0]!.text) as { run: string; run_dir: string };
  assert.equal(relRun.run_dir, join(cfgStateAbs, "runs", relRun.run));

  realClient.send({ jsonrpc: "2.0", id: "rel-st-1", method: "tools/call", params: { name: "ds_status", arguments: { run: relRun.run } } });
  const relStRes = (await realClient.waitForId("rel-st-1", 10_000)).result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(relStRes.isError, false, relStRes.content[0]!.text);

  realClient.send({ jsonrpc: "2.0", id: "rel-wt-1", method: "tools/call", params: { name: "ds_wait", arguments: { run: relRun.run } } });
  const relWtRes = (await realClient.waitForId("rel-wt-1", 15_000)).result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(relWtRes.isError, false, relWtRes.content[0]!.text);
  const relWtJson = JSON.parse(relWtRes.content[0]!.text) as { outcome: string; model: string };
  assert.equal(relWtJson.outcome, "CLEAN_RESULT");
  assert.equal(relWtJson.model, "from-rel-cfg-model");

  // Launch slow run in subdirectory workspaceDir -> ds_cancel MUST find and cancel it in cfgStateAbs!
  realClient.send({
    jsonrpc: "2.0",
    id: "rel-run-2",
    method: "tools/call",
    params: { name: "ds_run", arguments: { role: "direct", dir: workspaceDir, prompt: "HANG_REL_CANCEL", detach: true } },
  });
  const relSlowRes = (await realClient.waitForId("rel-run-2", 15_000)).result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(relSlowRes.isError, false, relSlowRes.content[0]!.text);
  const relSlowRun = JSON.parse(relSlowRes.content[0]!.text) as { run: string; pid: number };

  realClient.send({ jsonrpc: "2.0", id: "rel-cn-2", method: "tools/call", params: { name: "ds_cancel", arguments: { run: relSlowRun.run } } });
  const relCnRes = (await realClient.waitForId("rel-cn-2", 10_000)).result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(relCnRes.isError, false, relCnRes.content[0]!.text);
  assert.equal(JSON.parse(relCnRes.content[0]!.text).state, "cancelled");
  assert.equal(await realClient.close(), 0);

  // 3. Relative XDG_STATE_HOME is also anchored to serverCwd
  const xdgLog = join(h.root, "xdg-invocations.jsonl");
  const xdgSpyScript = join(h.root, "xdg-spy-worker.mjs");
  writeFileSync(
    xdgSpyScript,
    `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(xdgLog)}, JSON.stringify({ DS_STATE_DIR: process.env.DS_STATE_DIR ?? null }) + "\\n");
process.stdout.write(JSON.stringify({ schema_version: 2, run: "20261228-120000-xdg-direct", state: "completed" }) + "\\n");
process.exit(0);
`,
    { mode: 0o700 },
  );
  const xdgEnv: NodeJS.ProcessEnv = { ...envNoDsPaths, DS_CONFIG: "./profile.conf", XDG_STATE_HOME: "./.xdg-state" };
  const xdgClient = new McpClient([], { cwd: serverCwd, env: xdgEnv, dsWorkerScript: xdgSpyScript });
  await xdgClient.init();
  xdgClient.send({ jsonrpc: "2.0", id: "xdg-st", method: "tools/call", params: { name: "ds_status", arguments: { run: "20261228-120000-xdg-direct" } } });
  await xdgClient.waitForId("xdg-st");
  assert.equal(await xdgClient.close(), 0);
  const xdgRec = JSON.parse(readFileSync(xdgLog, "utf8").trim()) as { DS_STATE_DIR: string };
  assert.equal(xdgRec.DS_STATE_DIR, join(serverCwd, ".xdg-state", "ds-worker"));

  // 4. ~/.pi refusal is preserved for relative/tilde DS_STATE_DIR in env or config file
  const piTildeRes = await runCli(["mcp"], { ...h.env, DS_STATE_DIR: "~/.pi/state" }, serverCwd);
  assert.equal(piTildeRes.code, 2);
  assert.match(piTildeRes.stderr, /\.pi/);

  const piCfgFile = join(serverCwd, "pi-state.conf");
  writeFileSync(piCfgFile, "DS_STATE_DIR=~/.pi/state\n", { mode: 0o600 });
  const piFromCfgRes = await runCli(["mcp", "--config", "./pi-state.conf"], envNoDsPaths, serverCwd);
  assert.equal(piFromCfgRes.code, 2);
  assert.match(piFromCfgRes.stderr, /\.pi/);
});

test("Sol #15 + Sol #4: MCP initialize negotiates non-batching SUPPORTED_PROTOCOL_VERSIONS (excluding 2025-03-26)", async (t) => {
  assert.deepEqual([...SUPPORTED_PROTOCOL_VERSIONS], ["2025-06-18", "2024-11-05"]);
  assert.equal(DEFAULT_PROTOCOL_VERSION, "2025-06-18");

  for (const supported of SUPPORTED_PROTOCOL_VERSIONS) {
    assert.equal(negotiateProtocolVersion(supported), supported);
  }
  for (const unsupported of ["2025-03-26", "2099-01-01", "2025-11-05", "1999-01-01", "", "bogus", null, undefined, 123]) {
    assert.equal(negotiateProtocolVersion(unsupported), "2025-06-18");
  }

  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);
  const client = new McpClient([], { cwd: h.repoDir, env: h.env });

  for (const ver of ["2025-06-18", "2024-11-05"] as const) {
    client.send({ jsonrpc: "2.0", id: `sup-${ver}`, method: "initialize", params: { protocolVersion: ver } });
    const reply = await client.waitForId(`sup-${ver}`);
    assert.equal((reply.result as { protocolVersion: string }).protocolVersion, ver);
  }

  for (const ver of ["2025-03-26", "2099-01-01", "2025-11-05", "invalid-version"] as const) {
    client.send({ jsonrpc: "2.0", id: `unsup-${ver}`, method: "initialize", params: { protocolVersion: ver } });
    const reply = await client.waitForId(`unsup-${ver}`);
    assert.equal((reply.result as { protocolVersion: string }).protocolVersion, "2025-06-18");
  }

  assert.equal(await client.close(), 0);
});

test("Sol #17: ds_run advertised JSON Schema expresses role-dependent constraints matching runtime checks", async (t) => {
  type JsonSchemaNode = {
    type?: string;
    enum?: readonly unknown[];
    const?: unknown;
    minLength?: number;
    minimum?: number;
    maximum?: number;
    minItems?: number;
    maxItems?: number;
    items?: JsonSchemaNode;
    required?: readonly string[];
    additionalProperties?: boolean;
    properties?: Readonly<Record<string, JsonSchemaNode>>;
    not?: JsonSchemaNode;
    allOf?: readonly JsonSchemaNode[];
    if?: JsonSchemaNode;
    then?: JsonSchemaNode;
  };

  function validateJsonSchema(schema: JsonSchemaNode, value: unknown): boolean {
    if (schema.const !== undefined && value !== schema.const) return false;
    if (schema.enum !== undefined && !schema.enum.includes(value)) return false;
    if (schema.type !== undefined) {
      if (schema.type === "object" && (value === null || typeof value !== "object" || Array.isArray(value))) return false;
      if (schema.type === "array" && !Array.isArray(value)) return false;
      if (schema.type === "string" && typeof value !== "string") return false;
      if (schema.type === "boolean" && typeof value !== "boolean") return false;
      if (schema.type === "integer" && (typeof value !== "number" || !Number.isInteger(value))) return false;
    }
    if (typeof value === "string" && schema.minLength !== undefined && value.length < schema.minLength) return false;
    if (typeof value === "number") {
      if (schema.minimum !== undefined && value < schema.minimum) return false;
      if (schema.maximum !== undefined && value > schema.maximum) return false;
    }
    if (Array.isArray(value)) {
      if (schema.minItems !== undefined && value.length < schema.minItems) return false;
      if (schema.maxItems !== undefined && value.length > schema.maxItems) return false;
      if (schema.items !== undefined && !value.every((item) => validateJsonSchema(schema.items!, item))) return false;
    }
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const obj = value as Record<string, unknown>;
      if (schema.required !== undefined) {
        for (const req of schema.required) {
          if (!Object.hasOwn(obj, req)) return false;
        }
      }
      if (schema.additionalProperties === false && schema.properties !== undefined) {
        for (const key of Object.keys(obj)) {
          if (!Object.hasOwn(schema.properties, key)) return false;
        }
      }
      if (schema.properties !== undefined) {
        for (const [k, propSchema] of Object.entries(schema.properties)) {
          if (Object.hasOwn(obj, k) && !validateJsonSchema(propSchema, obj[k])) return false;
        }
      }
    }
    if (schema.not !== undefined && validateJsonSchema(schema.not, value)) return false;
    if (schema.if !== undefined && schema.then !== undefined) {
      if (validateJsonSchema(schema.if, value) && !validateJsonSchema(schema.then, value)) return false;
    }
    if (schema.allOf !== undefined) {
      for (const sub of schema.allOf) {
        if (!validateJsonSchema(sub, value)) return false;
      }
    }
    return true;
  }

  const mock = await startMockServer(t, (_req, res) => sendSse(res, "VERDICT: PASS\nAll checks passed."));
  const h = createHarness(t, mock.endpoint);
  const client = new McpClient([], { cwd: h.repoDir, env: h.env });
  await client.init();

  client.send({ jsonrpc: "2.0", id: "list-schema", method: "tools/list" });
  const listResp = await client.waitForId("list-schema");
  const tools = (listResp.result as { tools: Array<{ name: string; inputSchema: JsonSchemaNode }> }).tools;
  const dsRunSchema = tools.find((tool) => tool.name === "ds_run")!.inputSchema;

  assert.equal(dsRunSchema.type, "object");
  assert.ok(Array.isArray(dsRunSchema.allOf) && dsRunSchema.allOf.length >= 4);
  assert.ok(Buffer.byteLength(JSON.stringify(listResp.result), "utf8") < 2000);

  // Schema-INVALID combinations must ALSO be rejected at runtime (before contacting endpoint)!
  const invalidCases: Array<{ label: string; args: Record<string, unknown> }> = [
    { label: "direct + idle_timeout 0", args: { role: "direct", prompt: "hi", idle_timeout: 0 } },
    { label: "direct + idle_timeout 30", args: { role: "direct", prompt: "hi", idle_timeout: 30 } },
    { label: "direct + verify", args: { role: "direct", prompt: "hi", verify: "true" } },
    { label: "explorer missing dir", args: { role: "explorer", prompt: "map" } },
    { label: "explorer + wire responses", args: { role: "explorer", dir: h.repoDir, prompt: "map", wire: "responses" } },
    { label: "explorer + verify", args: { role: "explorer", dir: h.repoDir, prompt: "map", verify: "true" } },
    { label: "reviewer missing dir", args: { role: "reviewer", prompt: "check" } },
    { label: "reviewer + wire responses", args: { role: "reviewer", dir: h.repoDir, prompt: "check", wire: "responses" } },
    { label: "reviewer + verify", args: { role: "reviewer", dir: h.repoDir, prompt: "check", verify: "true" } },
    { label: "critic missing files", args: { role: "critic", prompt: "audit" } },
    { label: "critic empty files", args: { role: "critic", files: [], prompt: "audit" } },
    { label: "critic + verify", args: { role: "critic", files: ["doc.md"], prompt: "audit", verify: "true" } },
    { label: "worker missing dir", args: { role: "worker", prompt: "edit" } },
    { label: "worker + wire responses", args: { role: "worker", dir: h.repoDir, prompt: "edit", wire: "responses" } },
  ];

  for (const [idx, c] of invalidCases.entries()) {
    assert.equal(validateJsonSchema(dsRunSchema, c.args), false, `schema must reject: ${c.label}`);
    client.send({ jsonrpc: "2.0", id: `inv-${idx}`, method: "tools/call", params: { name: "ds_run", arguments: c.args } });
    const resp = await client.waitForId(`inv-${idx}`);
    const res = resp.result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(res.isError, true, `runtime must reject: ${c.label}`);
  }
  assert.equal(mock.requests.length, 0, "no invalid combination should reach model endpoint");

  // Schema-VALID combinations across all 5 roles
  const validSchemaCases: Array<{ label: string; args: Record<string, unknown> }> = [
    { label: "direct basic", args: { role: "direct", prompt: "hi" } },
    { label: "direct with files + responses", args: { role: "direct", prompt: "hi", files: ["doc.md"], wire: "responses" } },
    { label: "critic with files + idle_timeout 0 + responses", args: { role: "critic", prompt: "audit", files: ["doc.md"], idle_timeout: 0, wire: "responses" } },
    { label: "explorer with dir + chat + idle_timeout", args: { role: "explorer", dir: h.repoDir, prompt: "map", wire: "chat", idle_timeout: 60 } },
    { label: "reviewer with dir + files", args: { role: "reviewer", dir: h.repoDir, prompt: "review", files: ["doc.md"] } },
    { label: "worker with dir + verify + chat", args: { role: "worker", dir: h.repoDir, prompt: "edit", verify: "true", wire: "chat" } },
  ];
  for (const c of validSchemaCases) {
    assert.equal(validateJsonSchema(dsRunSchema, c.args), true, `schema must accept: ${c.label}`);
  }

  // Verify runtime also accepts valid direct & critic calls
  client.send({ jsonrpc: "2.0", id: "val-direct", method: "tools/call", params: { name: "ds_run", arguments: { role: "direct", prompt: "hi", files: ["doc.md"] } } });
  assert.equal(((await client.waitForId("val-direct", 15_000)).result as { isError: boolean }).isError, false);

  client.send({ jsonrpc: "2.0", id: "val-critic", method: "tools/call", params: { name: "ds_run", arguments: { role: "critic", prompt: "audit", files: ["doc.md"], idle_timeout: 0 } } });
  assert.equal(((await client.waitForId("val-critic", 15_000)).result as { isError: boolean }).isError, false);

  assert.equal(await client.close(), 0);
});

test("Qwen B3: abnormal wait sidecar SIGKILL cancels detached worker and includes run=<id> in error text", { skip: process.platform === "win32" }, async (t) => {
  const mock = await startMockServer(t, (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const timer = setTimeout(() => {
      if (!res.writableEnded && !res.destroyed) res.end();
    }, 30_000);
    res.once("close", () => clearTimeout(timer));
  });
  const h = createHarness(t, mock.endpoint);

  // Wrapper: real --detach launch & real cancel, but `wait` kills itself with SIGKILL (simulating host OOM killer)
  const launchedFile = join(h.root, "b3-launched.json");
  const cancelCallsFile = join(h.root, "b3-cancels.jsonl");
  const wrapper = join(h.root, "b3-wrapper.mjs");
  writeFileSync(
    wrapper,
    `import { spawnSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const realScript = ${JSON.stringify(DS_WORKER_SCRIPT)};
if (args[0] === "wait") {
  process.kill(process.pid, "SIGKILL");
}
if (args[0] === "cancel") {
  appendFileSync(${JSON.stringify(cancelCallsFile)}, JSON.stringify(args) + "\\n");
}
let stdinBuf = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) stdinBuf += chunk;
const res = spawnSync(process.execPath, [realScript, ...args], {
  input: stdinBuf,
  encoding: "utf8",
  env: process.env,
  cwd: process.cwd(),
});
if (args.includes("--detach") && res.status === 0) {
  writeFileSync(${JSON.stringify(launchedFile)}, res.stdout);
}
if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
process.exit(res.status ?? 1);
`,
    { mode: 0o700 },
  );

  const client = new McpClient([], { cwd: h.repoDir, env: h.env, dsWorkerScript: wrapper });
  await client.init();
  client.send({
    jsonrpc: "2.0",
    id: "b3-wait-kill",
    method: "tools/call",
    params: { name: "ds_run", arguments: { role: "direct", prompt: "OOM_WAIT_SIDECAR" } },
  });
  const resp = await client.waitForId("b3-wait-kill", 15_000);
  const res = resp.result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(res.isError, true);
  assert.equal(existsSync(launchedFile), true, "expected launch metadata to be recorded");
  const launched = JSON.parse(readFileSync(launchedFile, "utf8")) as { run: string; pid: number };
  assert.match(res.content[0]!.text, /SIGKILL/);
  assert.ok(res.content[0]!.text.includes(`run=${launched.run}`), `error text must include run=${launched.run}, got: ${res.content[0]!.text}`);

  // Background cancel must stop the detached worker (not orphan it!)
  const stopDeadline = Date.now() + 8000;
  while (isPidAlive(launched.pid) && Date.now() < stopDeadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(isPidAlive(launched.pid), false, `detached worker pid=${launched.pid} must be cancelled on abnormal wait SIGKILL`);
  assert.equal(existsSync(cancelCallsFile), true, "runCancelDetached should have been invoked");
  assert.match(readFileSync(cancelCallsFile, "utf8"), new RegExp(launched.run));

  // Launch failure when runId is known on stdout must also include run=<id> and cancel blocking run
  const launchFailWrapper = join(h.root, "b3-launch-fail.mjs");
  const lfCancelFile = join(h.root, "b3-lf-cancels.jsonl");
  writeFileSync(
    launchFailWrapper,
    `import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "cancel") {
  appendFileSync(${JSON.stringify(lfCancelFile)}, JSON.stringify(args) + "\\n");
  process.stdout.write(JSON.stringify({ run: args[1], state: "cancelled" }) + "\\n");
  process.exit(0);
}
process.stdout.write(JSON.stringify({ run: "20261228-120000-lf-direct", state: "running" }) + "\\n");
process.exit(1);
`,
    { mode: 0o700 },
  );
  const lfClient = new McpClient([], { cwd: h.repoDir, env: h.env, dsWorkerScript: launchFailWrapper });
  await lfClient.init();
  lfClient.send({
    jsonrpc: "2.0",
    id: "lf-1",
    method: "tools/call",
    params: { name: "ds_run", arguments: { role: "direct", prompt: "launch fail with runId" } },
  });
  const lfResp = await lfClient.waitForId("lf-1", 10_000);
  const lfRes = lfResp.result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(lfRes.isError, true);
  // L7: JSON output preserves valid JSON (no trailing " (run=...)" corrupting JSON!)
  const lfParsed = JSON.parse(lfRes.content[0]!.text) as { run: string; state: string };
  assert.equal(lfParsed.run, "20261228-120000-lf-direct");
  assert.equal(await lfClient.close(), 0);
  assert.equal(existsSync(lfCancelFile), true, "expected cancel on launch failure with known runId");

  assert.equal(await client.close(), 0);
});

test("Astra #12: structure-preserving JSON redaction keeps run/role/numeric exit intact even with dummy API keys 'worker' or '0'", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);

  const mockCli = join(h.root, "astra12-cli.mjs");
  writeFileSync(
    mockCli,
    `const args = process.argv.slice(2);
if (args.includes("--detach")) {
  process.stdout.write(JSON.stringify({
    schema_version: 2,
    detached: true,
    run: "20261228-120000-777-worker",
    role: "worker",
    pid: 12345,
    state: "running",
  }) + "\\n");
  process.exit(0);
}
if (args[0] === "wait") {
  process.stdout.write(JSON.stringify({
    schema_version: 2,
    run: args[1],
    role: "worker",
    outcome: "CLEAN_RESULT",
    execution: "completed",
    verdict: "DONE",
    exit: 0,
    text: "leaked worker and 0 secret",
  }) + "\\n");
  process.exit(0);
}
if (args[0] === "status") {
  process.stdout.write(JSON.stringify({
    schema_version: 2,
    run: args[1],
    state: "completed",
    role: "worker",
    exit: 0,
    outcome: "CLEAN_RESULT",
    result: {
      schema_version: 2,
      run: args[1],
      role: "worker",
      exit: 0,
      text: "nested worker and 0 secret",
    },
  }) + "\\n");
  process.exit(0);
}
process.exit(0);
`,
    { mode: 0o700 },
  );

  for (const dummyKey of ["worker", "0"] as const) {
    const cfg = join(h.root, `astra12-${dummyKey}.conf`);
    writeFileSync(
      cfg,
      `DS_MODEL=mock-model\nDS_ENDPOINT=${mock.endpoint}\nDS_CONTEXT_WINDOW=131072\nDS_API_KEY=${dummyKey}\n`,
      { mode: 0o600 },
    );
    chmodSync(cfg, 0o600);
    const client = new McpClient([], {
      cwd: h.repoDir,
      env: { ...h.env, DS_CONFIG: cfg },
      dsWorkerScript: mockCli,
    });
    await client.init();

    // 1. Detached launch preserves run & role verbatim
    client.send({
      jsonrpc: "2.0",
      id: `det-${dummyKey}`,
      method: "tools/call",
      params: { name: "ds_run", arguments: { role: "worker", dir: h.repoDir, prompt: "hi", detach: true } },
    });
    const detRes = (await client.waitForId(`det-${dummyKey}`)).result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(detRes.isError, false, detRes.content[0]!.text);
    const detJson = JSON.parse(detRes.content[0]!.text) as { run: string; role: string };
    assert.equal(detJson.run, "20261228-120000-777-worker");
    assert.equal(detJson.role, "worker");

    // 2. ds_wait with returned run ID produces valid JSON with numeric exit: 0 and redacted text
    client.send({
      jsonrpc: "2.0",
      id: `wt-${dummyKey}`,
      method: "tools/call",
      params: { name: "ds_wait", arguments: { run: detJson.run } },
    });
    const wtRes = (await client.waitForId(`wt-${dummyKey}`)).result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(wtRes.isError, false, wtRes.content[0]!.text);
    const wtJson = JSON.parse(wtRes.content[0]!.text) as { run: string; role: string; exit: number; text: string };
    assert.equal(wtJson.run, "20261228-120000-777-worker");
    assert.equal(wtJson.role, "worker");
    assert.strictEqual(wtJson.exit, 0);
    assert.ok(wtJson.text.includes("[REDACTED]"), `expected text redaction for dummyKey=${dummyKey}`);

    // 3. ds_status also preserves nested result.run, result.role, numeric exit while redacting result.text
    client.send({
      jsonrpc: "2.0",
      id: `st-${dummyKey}`,
      method: "tools/call",
      params: { name: "ds_status", arguments: { run: detJson.run } },
    });
    const stRes = (await client.waitForId(`st-${dummyKey}`)).result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(stRes.isError, false, stRes.content[0]!.text);
    const stJson = JSON.parse(stRes.content[0]!.text) as { run: string; role: string; exit: number; result: { run: string; role: string; exit: number; text: string } };
    assert.equal(stJson.run, "20261228-120000-777-worker");
    assert.equal(stJson.role, "worker");
    assert.strictEqual(stJson.exit, 0);
    assert.equal(stJson.result.run, "20261228-120000-777-worker");
    assert.equal(stJson.result.role, "worker");
    assert.strictEqual(stJson.result.exit, 0);
    assert.ok(stJson.result.text.includes("[REDACTED]"));

    assert.equal(await client.close(), 0);
  }
});

test("Neon #4: MCP resolves config-file DS_STATE_DIR dynamically per call and adds config DS_STATE_DIR to denied roots", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);

  const serverCwd = join(h.root, "neon4-cwd");
  const stateA = join(h.root, "neon4-state-a");
  const stateB = join(h.root, "neon4-state-b");
  mkdirSync(serverCwd, { recursive: true, mode: 0o700 });
  mkdirSync(stateA, { recursive: true, mode: 0o700 });
  mkdirSync(stateB, { recursive: true, mode: 0o700 });

  const cfgPath = join(serverCwd, "neon4.conf");
  writeFileSync(
    cfgPath,
    `DS_MODEL=mock-model\nDS_ENDPOINT=${mock.endpoint}\nDS_CONTEXT_WINDOW=131072\nDS_STATE_DIR=../neon4-state-a\n`,
    { mode: 0o600 },
  );

  const seenStates: string[] = [];
  const spyLog = join(h.root, "neon4-spy.jsonl");
  const spyScript = join(h.root, "neon4-spy.mjs");
  writeFileSync(
    spyScript,
    `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(spyLog)}, JSON.stringify({ DS_STATE_DIR: process.env.DS_STATE_DIR ?? null }) + "\\n");
process.stdout.write(JSON.stringify({ schema_version: 2, run: "20261228-1-direct", state: "completed" }) + "\\n");
process.exit(0);
`,
    { mode: 0o700 },
  );

  const envNoState: NodeJS.ProcessEnv = { ...h.env };
  delete envNoState.DS_CONFIG;
  delete envNoState.DS_STATE_DIR;

  const client = new McpClient(["--config", "./neon4.conf"], { cwd: serverCwd, env: envNoState, dsWorkerScript: spyScript });
  await client.init();

  // Call 1 sees ../neon4-state-a anchored to serverCwd
  client.send({ jsonrpc: "2.0", id: "n4-1", method: "tools/call", params: { name: "ds_status", arguments: { run: "20261228-1-direct" } } });
  await client.waitForId("n4-1");

  // Dynamically rotate DS_STATE_DIR in config file to ../neon4-state-b while MCP server is running!
  writeFileSync(
    cfgPath,
    `DS_MODEL=mock-model\nDS_ENDPOINT=${mock.endpoint}\nDS_CONTEXT_WINDOW=131072\nDS_STATE_DIR=../neon4-state-b\n`,
    { mode: 0o600 },
  );

  // Call 2 MUST dynamically pick up ../neon4-state-b (not stale startup ../neon4-state-a!)
  client.send({ jsonrpc: "2.0", id: "n4-2", method: "tools/call", params: { name: "ds_status", arguments: { run: "20261228-1-direct" } } });
  await client.waitForId("n4-2");

  // Trying to use stateB as workspace dir MUST be refused (denied root!)
  client.send({ jsonrpc: "2.0", id: "n4-deny-b", method: "tools/call", params: { name: "ds_run", arguments: { role: "explorer", dir: stateB, prompt: "x" } } });
  const denyBRes = (await client.waitForId("n4-deny-b")).result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(denyBRes.isError, true, "rotated config DS_STATE_DIR must be in denied roots");

  assert.equal(await client.close(), 0);

  for (const line of readFileSync(spyLog, "utf8").trim().split("\n")) {
    seenStates.push((JSON.parse(line) as { DS_STATE_DIR: string }).DS_STATE_DIR);
  }
  assert.deepEqual(seenStates, [stateA, stateB]);

  // Even when env.DS_STATE_DIR IS explicitly set (pinned to stateA), config's DS_STATE_DIR (stateB)
  // MUST ALSO be included in collectDeniedRoots()!
  const pinnedClient = new McpClient(["--config", "./neon4.conf"], {
    cwd: serverCwd,
    env: { ...envNoState, DS_STATE_DIR: "../neon4-state-a" },
    dsWorkerScript: spyScript,
  });
  await pinnedClient.init();
  pinnedClient.send({ jsonrpc: "2.0", id: "n4-deny-cfg", method: "tools/call", params: { name: "ds_run", arguments: { role: "explorer", dir: stateB, prompt: "x" } } });
  const denyCfgRes = (await pinnedClient.waitForId("n4-deny-cfg")).result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(denyCfgRes.isError, true, "snapshot.entries.get('DS_STATE_DIR') must be denied even when env DS_STATE_DIR is pinned");
  assert.equal(await pinnedClient.close(), 0);
});

test("Helium #3: MCP allows no-dir no-files direct when started from $HOME or / (using safe temp cwd) while refusing explicit dir/files and denied roots", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "DIRECT_FROM_HOME_OK"));
  const h = createHarness(t, mock.endpoint);

  for (const startCwd of [h.home, "/"] as const) {
    const client = new McpClient([], { cwd: startCwd, env: h.env });
    await client.init();

    // No-dir, no-files `direct` succeeds!
    client.send({
      jsonrpc: "2.0",
      id: `ok-${startCwd}`,
      method: "tools/call",
      params: { name: "ds_run", arguments: { role: "direct", prompt: `hello from ${startCwd}` } },
    });
    const okResp = await client.waitForId(`ok-${startCwd}`, 15_000);
    const okRes = okResp.result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(okRes.isError, false, `direct from ${startCwd} failed: ${okRes.content[0]!.text}`);
    assert.equal(JSON.parse(okRes.content[0]!.text).text, "DIRECT_FROM_HOME_OK");

    // Explicit dir=$HOME or dir=/ is STILL refused!
    client.send({
      jsonrpc: "2.0",
      id: `deny-dir-${startCwd}`,
      method: "tools/call",
      params: { name: "ds_run", arguments: { role: "direct", dir: startCwd, prompt: "nope" } },
    });
    const denyDirRes = (await client.waitForId(`deny-dir-${startCwd}`)).result as { isError: boolean };
    assert.equal(denyDirRes.isError, true, `direct with explicit dir=${startCwd} must still be refused`);

    // direct WITH files from $HOME or / (no safe dir) is STILL refused!
    client.send({
      jsonrpc: "2.0",
      id: `deny-files-${startCwd}`,
      method: "tools/call",
      params: { name: "ds_run", arguments: { role: "direct", files: [h.docFile], prompt: "nope" } },
    });
    const denyFilesRes = (await client.waitForId(`deny-files-${startCwd}`)).result as { isError: boolean };
    assert.equal(denyFilesRes.isError, true, `direct with files from ${startCwd} must still be refused`);

    assert.equal(await client.close(), 0);
  }

  // Starting MCP from /etc (a denied root, NOT $HOME or /) MUST STILL refuse even no-dir no-files direct!
  const etcClient = new McpClient([], { cwd: "/etc", env: h.env });
  await etcClient.init();
  etcClient.send({
    jsonrpc: "2.0",
    id: "deny-etc",
    method: "tools/call",
    params: { name: "ds_run", arguments: { role: "direct", prompt: "nope from /etc" } },
  });
  const etcRes = (await etcClient.waitForId("deny-etc")).result as { isError: boolean };
  assert.equal(etcRes.isError, true, "direct from /etc must remain refused");
  assert.equal(await etcClient.close(), 0);
});

test("Qwen B4 + Helium #13: onEnd discounts single trailing CR at EOF when comparing maxLineBytes", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);

  const makeExactPing = (id: string, targetBytes: number): string => {
    const prefix = `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"method":"ping","params":{"p":"`;
    const suffix = '"}}';
    const padLen = targetBytes - Buffer.byteLength(prefix + suffix, "utf8");
    assert.ok(padLen >= 0);
    return `${prefix}${"x".repeat(padLen)}${suffix}`;
  };

  // 1. Exactly maxLineBytes (1024) + single trailing '\r' + EOF (no '\n') -> accepted!
  const c1 = new McpClient([], { cwd: h.repoDir, env: h.env, maxLineBytes: 1024 });
  const exact1024 = makeExactPing("eof-cr-ok", 1024);
  assert.equal(Buffer.byteLength(exact1024, "utf8"), 1024);
  c1.sendRaw(`${exact1024}\r`);
  assert.equal(await c1.close(), 0);
  const reply1 = c1.messages.find((m) => m.id === "eof-cr-ok");
  assert.ok(reply1 !== undefined, `expected ping reply for exact maxLineBytes + CR at EOF, got: ${JSON.stringify(c1.messages)}`);
  assert.deepEqual(reply1.result, {});

  // 2. maxLineBytes + 1 (1025) + '\r' + EOF -> rejected with -32600!
  const c2 = new McpClient([], { cwd: h.repoDir, env: h.env, maxLineBytes: 1024 });
  const over1025 = makeExactPing("eof-cr-over", 1025);
  assert.equal(Buffer.byteLength(over1025, "utf8"), 1025);
  c2.sendRaw(`${over1025}\r`);
  assert.equal(await c2.close(), 0);
  assert.equal(c2.messages.length, 1);
  assert.equal((c2.messages[0]!.error as { code: number }).code, -32600);
});

test("Qwen B6: shutdown destroys wedged stdout after writer.flush() timeout so process exit never hangs", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);

  // Writable stream that applies backpressure (write returns false and callback never fires)
  // simulating a wedged stdout pipe consumer whose buffer is full.
  let destroyCalls = 0;
  const wedgedOut = new Writable({
    highWaterMark: 16,
    write(_chunk, _enc, _cb) {
      // Deliberately never call _cb() so write() returns false and 'drain' never fires!
    },
    destroy(err, cb) {
      destroyCalls += 1;
      cb(err);
    },
  });

  const stdin = new PassThrough();
  const startMs = performance.now();
  const exitPromise = runMcp([], {
    stdin,
    stdout: wedgedOut,
    stderr: new PassThrough(),
    cwd: h.repoDir,
    env: h.env,
    shutdownFlushTimeoutMs: 120,
    installSignalHandlers: false,
  });

  // Trigger a response larger than highWaterMark (16 bytes) so writer enters waitingDrain=true
  stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}\n');
  await new Promise((r) => setTimeout(r, 30));
  stdin.end();

  const code = await exitPromise;
  const elapsedMs = performance.now() - startMs;
  assert.equal(code, 0);
  assert.ok(elapsedMs < 2000, `shutdown should resolve promptly after flush timeout, took ${Math.round(elapsedMs)}ms`);
  assert.equal(destroyCalls, 1, "wedged stdout.destroy() must be called on flush timeout");
  assert.equal(wedgedOut.destroyed, true);
});

test("M3 (Astra #4): MCP pins resolved child env (DS_STATE_DIR) per ds_run across launch, wait, and cancel even if config changes mid-run", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "PINNED_STATE_OK"));
  const h = createHarness(t, mock.endpoint);
  const stateA = join(h.root, "state-A");
  const stateB = join(h.root, "state-B");
  mkdirSync(stateA, { recursive: true, mode: 0o700 });
  mkdirSync(stateB, { recursive: true, mode: 0o700 });

  const cfgPath = join(h.root, "m3-config");
  const writeCfg = (st: string) => {
    writeFileSync(
      cfgPath,
      `DS_MODEL=mock-model\nDS_ENDPOINT=${mock.endpoint}\nDS_CONTEXT_WINDOW=131072\nDS_STATE_DIR=${st}\n`,
      { mode: 0o600 },
    );
  };
  writeCfg(stateA);

  const envNoState: NodeJS.ProcessEnv = { ...h.env, DS_CONFIG: cfgPath };
  delete envNoState.DS_STATE_DIR;

  const seenFile = join(h.root, "m3-seen.jsonl");
  const wrapper = join(h.root, "m3-wrapper.mjs");
  writeFileSync(
    wrapper,
    `import { spawnSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const realScript = ${JSON.stringify(DS_WORKER_SCRIPT)};
appendFileSync(${JSON.stringify(seenFile)}, JSON.stringify({ cmd: args[0], stateDir: process.env.DS_STATE_DIR }) + "\\n");
if (args.includes("--detach")) {
  // Mutate config file DS_STATE_DIR from stateA -> stateB right after launch!
  writeFileSync(${JSON.stringify(cfgPath)}, ${JSON.stringify(`DS_MODEL=mock-model\nDS_ENDPOINT=${mock.endpoint}\nDS_CONTEXT_WINDOW=131072\nDS_STATE_DIR=${stateB}\n`)}, { mode: 0o600 });
}
let stdinBuf = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) stdinBuf += chunk;
const res = spawnSync(process.execPath, [realScript, ...args], {
  input: stdinBuf,
  encoding: "utf8",
  env: process.env,
  cwd: process.cwd(),
});
if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
process.exit(res.status ?? 1);
`,
    { mode: 0o700 },
  );

  const client = new McpClient([], { cwd: h.repoDir, env: envNoState, dsWorkerScript: wrapper });
  await client.init();
  client.send({
    jsonrpc: "2.0",
    id: "m3-run",
    method: "tools/call",
    params: { name: "ds_run", arguments: { role: "direct", prompt: "pinned state test" } },
  });
  const resp = await client.waitForId("m3-run", process.platform === "win32" ? 30_000 : 15_000);
  const res = resp.result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(res.isError, false, res.content[0]!.text);
  assert.equal(JSON.parse(res.content[0]!.text).text, "PINNED_STATE_OK");
  assert.equal(await client.close(), 0);

  const seen = readFileSync(seenFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { cmd: string; stateDir: string });
  assert.ok(seen.length >= 2);
  assert.equal(seen[0]!.cmd, "direct");
  assert.equal(seen[0]!.stateDir, stateA);
  assert.equal(seen[1]!.cmd, "wait");
  assert.equal(seen[1]!.stateDir, stateA, "paired wait MUST use launch-pinned stateA, not mutated stateB");

  // Also verify abnormal wait cancellation uses launch-pinned stateA after config flips stateA -> stateB!
  writeCfg(stateA);
  const cancelSeenFile = join(h.root, "m3-cancel-seen.jsonl");
  const cancelWrapper = join(h.root, "m3-cancel-wrapper.mjs");
  writeFileSync(
    cancelWrapper,
    `import { appendFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(cancelSeenFile)}, JSON.stringify({ cmd: args[0], stateDir: process.env.DS_STATE_DIR }) + "\\n");
if (args.includes("--detach")) {
  writeFileSync(${JSON.stringify(cfgPath)}, ${JSON.stringify(`DS_MODEL=mock-model\nDS_ENDPOINT=${mock.endpoint}\nDS_CONTEXT_WINDOW=131072\nDS_STATE_DIR=${stateB}\n`)}, { mode: 0o600 });
  process.stdout.write(JSON.stringify({ schema_version: 2, detached: true, run: "20261228-120000-m3-cancel", role: "direct", pid: 999999, state: "running" }) + "\\n");
  process.exit(0);
}
if (args[0] === "wait") {
  process.stdout.write(JSON.stringify({ schema_version: 2, run: args[1], state: "running", wait_cancelled: true, exit: 130 }) + "\\n");
  process.exit(130);
}
if (args[0] === "cancel") {
  process.stdout.write(JSON.stringify({ schema_version: 2, run: args[1], state: "cancelled", exit: 130 }) + "\\n");
  process.exit(0);
}
`,
    { mode: 0o700 },
  );
  const cancelClient = new McpClient([], { cwd: h.repoDir, env: envNoState, dsWorkerScript: cancelWrapper });
  await cancelClient.init();
  cancelClient.send({
    jsonrpc: "2.0",
    id: "m3-cancel-run",
    method: "tools/call",
    params: { name: "ds_run", arguments: { role: "direct", prompt: "pinned state cancel test" } },
  });
  const cResp = await cancelClient.waitForId("m3-cancel-run", process.platform === "win32" ? 20_000 : 10_000);
  assert.equal((cResp.result as { isError: boolean }).isError, true);
  assert.equal(await cancelClient.close(), 0);
  const cSeen = readFileSync(cancelSeenFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { cmd: string; stateDir: string });
  assert.equal(cSeen.length, 3, JSON.stringify(cSeen));
  assert.equal(cSeen[0]!.cmd, "direct");
  assert.equal(cSeen[0]!.stateDir, stateA);
  assert.equal(cSeen[1]!.cmd, "wait");
  assert.equal(cSeen[1]!.stateDir, stateA);
  assert.equal(cSeen[2]!.cmd, "cancel");
  assert.equal(cSeen[2]!.stateDir, stateA, "cancel after abnormal wait MUST use launch-pinned stateA, not mutated stateB");
});

test("H5 (Astra #5 / Sol #5) + L7: interrupted wait (exit 130 wait_cancelled:true) cancels worker and preserves valid JSON, while terminal INTERRUPTED exit 130 does NOT double-cancel", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);

  // 1. Wait helper returns exit 130 with { state: "running", wait_cancelled: true } -> MUST cancel worker & keep valid JSON!
  const cancelLog1 = join(h.root, "h5-cancel-1.jsonl");
  const w1 = join(h.root, "h5-wait-cancelled.mjs");
  writeFileSync(
    w1,
    `import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--detach")) {
  process.stdout.write(JSON.stringify({ schema_version: 2, detached: true, run: "20261228-120000-h5-w1", role: "direct", pid: 999999, state: "running" }) + "\\n");
  process.exit(0);
}
if (args[0] === "wait") {
  // Deliberately omit 'run' in JSON to also verify L7 injects run while keeping valid JSON!
  process.stdout.write(JSON.stringify({ schema_version: 2, state: "running", wait_cancelled: true, exit: 130 }) + "\\n");
  process.exit(130);
}
if (args[0] === "cancel") {
  appendFileSync(${JSON.stringify(cancelLog1)}, JSON.stringify(args) + "\\n");
  process.stdout.write(JSON.stringify({ schema_version: 2, run: args[1], state: "cancelled", exit: 130 }) + "\\n");
  process.exit(0);
}
`,
    { mode: 0o700 },
  );

  const c1 = new McpClient([], { cwd: h.repoDir, env: h.env, dsWorkerScript: w1 });
  await c1.init();
  c1.send({
    jsonrpc: "2.0",
    id: "h5-1",
    method: "tools/call",
    params: { name: "ds_run", arguments: { role: "direct", prompt: "interrupted wait helper" } },
  });
  const r1 = (await c1.waitForId("h5-1", 10_000)).result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(r1.isError, true);
  // L7: valid JSON preserved with run injected!
  const parsed1 = JSON.parse(r1.content[0]!.text) as { run: string; wait_cancelled: boolean; state: string };
  assert.equal(parsed1.run, "20261228-120000-h5-w1");
  assert.equal(parsed1.wait_cancelled, true);
  assert.equal(await c1.close(), 0);
  assert.equal(existsSync(cancelLog1), true, "interrupted wait helper MUST trigger runCancelDetached");
  assert.match(readFileSync(cancelLog1, "utf8"), /20261228-120000-h5-w1/);

  // 2. Terminal worker INTERRUPTED outcome exit 130 -> MUST NOT double-cancel!
  const cancelLog2 = join(h.root, "h5-cancel-2.jsonl");
  const w2 = join(h.root, "h5-terminal-interrupted.mjs");
  writeFileSync(
    w2,
    `import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--detach")) {
  process.stdout.write(JSON.stringify({ schema_version: 2, detached: true, run: "20261228-120000-h5-w2", role: "direct", pid: 999999, state: "running" }) + "\\n");
  process.exit(0);
}
if (args[0] === "wait") {
  process.stdout.write(JSON.stringify({ schema_version: 2, run: args[1], state: "completed", outcome: "INTERRUPTED", execution: "cancelled", exit: 130 }) + "\\n");
  process.exit(130);
}
if (args[0] === "cancel") {
  appendFileSync(${JSON.stringify(cancelLog2)}, JSON.stringify(args) + "\\n");
  process.exit(0);
}
`,
    { mode: 0o700 },
  );

  const c2 = new McpClient([], { cwd: h.repoDir, env: h.env, dsWorkerScript: w2 });
  await c2.init();
  c2.send({
    jsonrpc: "2.0",
    id: "h5-2",
    method: "tools/call",
    params: { name: "ds_run", arguments: { role: "direct", prompt: "terminal interrupted worker" } },
  });
  const r2 = (await c2.waitForId("h5-2", 10_000)).result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(r2.isError, true);
  assert.equal(JSON.parse(r2.content[0]!.text).outcome, "INTERRUPTED");
  assert.equal(await c2.close(), 0);
  assert.equal(existsSync(cancelLog2), false, "terminal INTERRUPTED outcome exit 130 must NOT double-cancel");
});

test("M4 (Qwen #1): detached direct run from $HOME or / survives immediate MCP server shutdown without uv_cwd ENOENT", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "DETACHED_DIRECT_SURVIVED"));
  const h = createHarness(t, mock.endpoint);

  for (const startCwd of [h.home, "/"] as const) {
    const client = new McpClient([], { cwd: startCwd, env: h.env });
    await client.init();
    client.send({
      jsonrpc: "2.0",
      id: `det-m4-${startCwd}`,
      method: "tools/call",
      params: { name: "ds_run", arguments: { role: "direct", detach: true, prompt: `detached from ${startCwd}` } },
    });
    const launchResp = await client.waitForId(`det-m4-${startCwd}`, 15_000);
    const launchRes = launchResp.result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(launchRes.isError, false, launchRes.content[0]!.text);
    const { run } = JSON.parse(launchRes.content[0]!.text) as { run: string };

    // Close MCP server IMMEDIATELY while detached grandchild is still booting Node!
    assert.equal(await client.close(), 0);

    // Wait for the detached direct run via async CLI spawn (so the in-process mock HTTP server keeps serving)
    // -> MUST complete cleanly (never uv_cwd ENOENT crashed!)
    const waitRes = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolveWait) => {
      const proc = spawn(
        process.execPath,
        [DS_WORKER_SCRIPT, "wait", run, "--timeout", "15", "--poll-ms", "50", "--json"],
        { cwd: h.repoDir, env: h.env, stdio: ["ignore", "pipe", "pipe"] },
      );
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
      proc.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
      proc.once("close", (status) => resolveWait({ status, stdout, stderr }));
    });
    assert.equal(waitRes.status, 0, `detached direct from ${startCwd} failed after MCP teardown: stdout=${waitRes.stdout} stderr=${waitRes.stderr}`);
    const waited = JSON.parse(waitRes.stdout) as { outcome: string; text: string };
    assert.equal(waited.outcome, "CLEAN_RESULT");
    assert.equal(waited.text, "DETACHED_DIRECT_SURVIVED");
  }
});

test("P5.9 M5 + L8: explicit ds_status/ds_wait/ds_cancel reuse session-pinned launchEnv across config mutation and progress keeps run ID unredacted under dummy DS_API_KEY=0", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);
  const stateA = join(h.root, "p5p9-state-a");
  const stateB = join(h.root, "p5p9-state-b");
  mkdirSync(stateA, { recursive: true, mode: 0o700 });
  mkdirSync(stateB, { recursive: true, mode: 0o700 });
  writeFileSync(
    h.configFile,
    `DS_ENDPOINT=${mock.endpoint}\nDS_MODEL=mock-model\nDS_API_KEY=0\nDS_CONTEXT_WINDOW=131072\nDS_STATE_DIR=${stateA}\n`,
    { mode: 0o600 },
  );
  const envNoState: NodeJS.ProcessEnv = { ...h.env, DS_API_KEY: "0" };
  delete envNoState.DS_STATE_DIR;

  const seenLog = join(h.root, "p5p9-m5-seen.jsonl");
  const fakeScript = join(h.root, "p5p9-m5-cli.mjs");
  const runId = "20261220-100000-123-direct";
  writeFileSync(
    fakeScript,
    `import { appendFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(seenLog)}, JSON.stringify({ cmd: args[0], stateDir: process.env.DS_STATE_DIR }) + "\\n");
if (args.includes("--detach")) {
  // Mutate config file DS_STATE_DIR from A -> B right after launch!
  writeFileSync(${JSON.stringify(h.configFile)}, ${JSON.stringify(`DS_ENDPOINT=${mock.endpoint}\nDS_MODEL=mock-model\nDS_API_KEY=0\nDS_CONTEXT_WINDOW=131072\nDS_STATE_DIR=${stateB}\n`)}, { mode: 0o600 });
  process.stdout.write(JSON.stringify({ schema_version: 2, detached: true, run: ${JSON.stringify(runId)}, role: "direct", pid: 999999, state: "running" }) + "\\n");
  process.exit(0);
}
if (args[0] === "status") {
  process.stdout.write(JSON.stringify({ schema_version: 2, run: args[1], state: "running" }) + "\\n");
  process.exit(0);
}
if (args[0] === "wait") {
  process.stdout.write(JSON.stringify({ schema_version: 2, run: args[1], state: "completed", outcome: "CLEAN_RESULT", exit: 0 }) + "\\n");
  process.exit(0);
}
if (args[0] === "cancel") {
  process.stdout.write(JSON.stringify({ schema_version: 2, run: args[1], state: "cancelled", exit: 130 }) + "\\n");
  process.exit(0);
}
`,
    { mode: 0o700 },
  );

  const client = new McpClient([], { cwd: h.repoDir, env: envNoState, dsWorkerScript: fakeScript });
  await client.init();
  client.send({
    jsonrpc: "2.0",
    id: "m5-launch",
    method: "tools/call",
    params: {
      name: "ds_run",
      arguments: { role: "direct", detach: true, prompt: "test m5+l8" },
      _meta: { progressToken: "tok-l8" },
    },
  });
  const launchResp = await client.waitForId("m5-launch", 10_000);
  assert.equal((launchResp.result as { isError: boolean }).isError, false);

  // L8: progress notification must keep run=20261220-100000-123-direct intact even with DS_API_KEY=0!
  const progNotif = client.messages.find((m) => m.method === "notifications/progress");
  assert.ok(progNotif, "expected progress notification");
  const progMsg = (progNotif.params as { message: string }).message;
  assert.equal(progMsg, `run=${runId} role=direct state=running`);

  // M5: explicit ds_status, ds_wait, ds_cancel all reuse launch-pinned stateA (not mutated stateB)
  for (const [id, tool, extra] of [
    ["m5-st", "ds_status", {}],
    ["m5-wt", "ds_wait", { timeout: 1 }],
    ["m5-cn", "ds_cancel", {}],
  ] as const) {
    client.send({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: tool, arguments: { run: runId, ...extra } },
    });
    const r = await client.waitForId(id, 10_000);
    assert.equal((r.result as { isError: boolean }).isError, false, JSON.stringify(r));
  }
  assert.equal(await client.close(), 0);
  const seen = readFileSync(seenLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { cmd: string; stateDir: string });
  assert.deepEqual(seen.map((s) => s.cmd), ["direct", "status", "wait", "cancel"]);
  for (const entry of seen) {
    assert.equal(entry.stateDir, stateA, `${entry.cmd} must reuse launch-pinned stateA`);
  }
});

test("FINAL-r14 B5 (Neon M1, Astra M6): isTerminalWaitOutput rejects REFUSED and mismatched runId, and Linux blocks /proc and /sys", { skip: process.platform === "win32" }, async () => {
  const { isTerminalWaitOutput } = await import("../../src/mcp/mcp-protocol.mts");
  const { collectDeniedRoots } = await import("../../src/mcp/mcp-validation.mts");

  assert.equal(isTerminalWaitOutput(JSON.stringify({ run: "r1", outcome: "REFUSED", execution: "refused" }), "r1"), false);
  assert.equal(isTerminalWaitOutput(JSON.stringify({ run: "r2", outcome: "CLEAN_RESULT", execution: "completed" }), "r1"), false);
  assert.equal(isTerminalWaitOutput(JSON.stringify({ run: "r1", outcome: "CLEAN_RESULT", execution: "completed" }), "r1"), true);

  const origPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  try {
    const roots = collectDeniedRoots("/nonexistent/ds.config", process.env, "/tmp");
    assert.ok(roots.includes("/proc"), `expected /proc in denied roots, got ${roots.join(", ")}`);
    assert.ok(roots.includes("/sys"), `expected /sys in denied roots, got ${roots.join(", ")}`);
  } finally {
    if (origPlatform) Object.defineProperty(process, "platform", origPlatform);
  }
});

test("FINAL-r15 B5 (R15-M11, L1): isTruncatedTerminalWaitPrefix rejects REFUSED/mismatched run and mcp --config --help exits 2", async () => {
  const { isTruncatedTerminalWaitPrefix, isTerminalWaitOutput } = await import("../../src/mcp/mcp-protocol.mts");
  const { runMcp } = await import("../../src/mcp/mcp.mts");
  assert.equal(isTruncatedTerminalWaitPrefix('{"run":"r1","outcome":"CLEAN_RESULT"', "r1"), true);
  assert.equal(isTruncatedTerminalWaitPrefix('{"run":"r1","outcome":"REFUSED"', "r1"), false);
  assert.equal(isTruncatedTerminalWaitPrefix('{"run":"r2","outcome":"CLEAN_RESULT"', "r1"), false);
  assert.equal(isTerminalWaitOutput(JSON.stringify({ run: "r1", outcome: "SANDBOX_NOT_APPLIED", execution: "refused" }), "r1"), true);
  assert.equal(isTerminalWaitOutput(JSON.stringify({ outcome: "REFUSED", execution: "refused" }), "r1"), false);

  let errOut = "";
  const rc = await runMcp(["--config", "--help"], {
    stderr: { write: (s: string) => { errOut += s; return true; } } as unknown as NodeJS.WritableStream,
  });
  assert.equal(rc, 2);
  assert.match(errOut, /missing or invalid value for --config/);
});

test("FINAL-r16 B5 (Astra M4, L3): shutdown retries failed in-flight auto-cancel and explicit ds_cancel success skips shutdown retry", async (t) => {
  const mock = await startMockServer(t, (_req, res) => sendSse(res, "ok"));
  const h = createHarness(t, mock.endpoint);
  const eventsLog = join(h.root, "r16-m4-l3.jsonl");
  const fakeScript = join(h.root, "r16-m4-l3-cli.mjs");
  const runM4 = "20261229-140000-m4-direct";
  const runL3 = "20261229-140000-l3-direct";
  writeFileSync(
    fakeScript,
    `import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const cmd = args[0];
const run = args[1];
const promptText = args.includes("--detach") ? readFileSync(0, "utf8") : "";
appendFileSync(${JSON.stringify(eventsLog)}, JSON.stringify({ cmd, run, promptText }) + "\\n");
if (args.includes("--detach")) {
  const id = promptText.includes("l3") ? ${JSON.stringify(runL3)} : ${JSON.stringify(runM4)};
  process.stdout.write(JSON.stringify({ schema_version: 2, detached: true, run: id, role: "direct", pid: 999999, state: "running" }) + "\\n");
  process.exit(0);
}
if (cmd === "wait") {
  process.stdout.write(JSON.stringify({ outcome: "REFUSED", execution: "refused", exit: 2 }) + "\\n");
  process.exit(2);
}
if (cmd === "cancel") {
  if (run === ${JSON.stringify(runM4)}) {
    await new Promise((r) => setTimeout(r, 250));
    process.stdout.write(JSON.stringify({ state: "error", error: "transient" }) + "\\n");
    process.exit(2);
  }
  const seen = readFileSync(${JSON.stringify(eventsLog)}, "utf8").trim().split("\\n").map((l) => JSON.parse(l));
  const l3CancelCount = seen.filter((e) => e.cmd === "cancel" && e.run === ${JSON.stringify(runL3)}).length;
  if (l3CancelCount === 1) {
    // Fail the first automatic cancel so runL3 stays tracked in blockingRunEnvs.
    process.stdout.write(JSON.stringify({ state: "error", error: "transient" }) + "\\n");
    process.exit(2);
  }
  process.stdout.write(JSON.stringify({ state: "cancelled", run, exit: 130 }) + "\\n");
  process.exit(0);
}
`,
    { mode: 0o700 },
  );

  // M4: shutdown while auto-cancel is in-flight waits then retries failed cancel -> total 2 cancels
  const c1 = new McpClient([], { cwd: h.repoDir, env: h.env, dsWorkerScript: fakeScript });
  await c1.init();
  c1.send({ jsonrpc: "2.0", id: "m4", method: "tools/call", params: { name: "ds_run", arguments: { role: "direct", detach: false, prompt: "run m4" } } });
  await c1.waitForId("m4", 10_000);
  // Immediately close while cancel #1 is still sleeping (250ms)
  await c1.close();
  const events1 = readFileSync(eventsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { cmd: string; run?: string });
  const m4Cancels = events1.filter((e) => e.cmd === "cancel" && e.run === runM4).length;
  assert.equal(m4Cancels, 2, `expected shutdown retry after failed in-flight cancel, got ${m4Cancels}: ${JSON.stringify(events1)}`);

  // L3: explicit ds_cancel succeeding clears blockingRunEnvs so shutdown does not cancel a 3rd time
  writeFileSync(eventsLog, "");
  const c2 = new McpClient([], { cwd: h.repoDir, env: h.env, dsWorkerScript: fakeScript });
  await c2.init();
  c2.send({ jsonrpc: "2.0", id: "l3-run", method: "tools/call", params: { name: "ds_run", arguments: { role: "direct", detach: false, prompt: "run l3" } } });
  await c2.waitForId("l3-run", 10_000);
  // Allow automatic cancel #1 (fails exit 2) to finish before issuing explicit ds_cancel #2 (succeeds exit 0).
  await new Promise((r) => setTimeout(r, 150));
  c2.send({ jsonrpc: "2.0", id: "l3-cancel", method: "tools/call", params: { name: "ds_cancel", arguments: { run: runL3 } } });
  const cr = await c2.waitForId("l3-cancel", 10_000);
  assert.equal((cr.result as { isError: boolean }).isError, false);
  await c2.close();
  const events2 = readFileSync(eventsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { cmd: string; run?: string });
  const l3Cancels = events2.filter((e) => e.cmd === "cancel" && e.run === runL3).length;
  assert.equal(l3Cancels, 2, `expected auto-cancel #1 (fail) + explicit ds_cancel #2 (ok), zero shutdown cancel #3; got ${l3Cancels}: ${JSON.stringify(events2)}`);
});

test("MCP validateDsRunArgs accepts none..max effort ladder and legacy aliases while rejecting invalid values within 2000-byte tool budget", () => {
  const toolsBytes = Buffer.byteLength(JSON.stringify({ tools: MCP_TOOLS }), "utf8");
  assert.ok(toolsBytes < 2000, `MCP_TOOLS payload too large: ${toolsBytes} bytes`);
  const tmpDir = mkdtempSync(join(tmpdir(), "ds-mcp-effort-"));
  try {
    const workDir = join(tmpDir, "work");
    const cfgDir = join(tmpDir, "cfg");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(cfgDir, { recursive: true });
    const cfgPath = join(cfgDir, "config");
    for (const lvl of ["none", "low", "medium", "high", "max", "off", "minimal", "xhigh"]) {
      const res = validateDsRunArgs({ role: "direct", prompt: "hi", effort: lvl.toUpperCase() }, workDir, cfgPath, process.env);
      assert.equal(res.ok, true, res.ok ? lvl : `${lvl}: ${res.error}`);
      if (res.ok) assert.equal(res.value.effort, lvl);
    }
    const bad = validateDsRunArgs({ role: "direct", prompt: "hi", effort: "ultra" }, workDir, cfgPath, process.env);
    assert.equal(bad.ok, false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP validateDsRunArgs accepts boolean allow_dotenv and rejects non-boolean within 2000-byte tool budget", () => {
  const toolsBytes = Buffer.byteLength(JSON.stringify({ tools: MCP_TOOLS }), "utf8");
  assert.ok(toolsBytes < 2000, `MCP_TOOLS payload too large: ${toolsBytes} bytes`);
  const tmpDir = mkdtempSync(join(tmpdir(), "ds-mcp-dotenv-"));
  try {
    const workDir = join(tmpDir, "work");
    const cfgDir = join(tmpDir, "cfg");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(cfgDir, { recursive: true });
    const cfgPath = join(cfgDir, "config");
    const yes = validateDsRunArgs({ role: "direct", prompt: "hi", allow_dotenv: true }, workDir, cfgPath, process.env);
    assert.equal(yes.ok, true);
    if (yes.ok) assert.equal(yes.value.allowDotenv, true);
    const no = validateDsRunArgs({ role: "direct", prompt: "hi", allow_dotenv: false }, workDir, cfgPath, process.env);
    assert.equal(no.ok, true);
    if (no.ok) assert.equal(no.value.allowDotenv, false);
    const omitted = validateDsRunArgs({ role: "direct", prompt: "hi" }, workDir, cfgPath, process.env);
    assert.equal(omitted.ok, true);
    if (omitted.ok) assert.equal(omitted.value.allowDotenv, false);
    const bad = validateDsRunArgs({ role: "direct", prompt: "hi", allow_dotenv: "yes" }, workDir, cfgPath, process.env);
    assert.equal(bad.ok, false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP ds_run forwards --allow-dotenv only when allow_dotenv is true", async (t) => {
  const h = createHarness(t, "http://127.0.0.1:1/v1");
  const spyLog = join(h.root, "dotenv-spy.jsonl");
  const spyScript = join(h.root, "dotenv-spy.mjs");
  writeFileSync(
    spyScript,
    `import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(spyLog)}, JSON.stringify({ args }) + "\\n");
process.stdout.write(JSON.stringify({ schema_version: 2, detached: true, run: "20261228-120000-spy-direct", state: "running" }) + "\\n");
process.exit(0);
`,
    { mode: 0o700 },
  );
  const client = new McpClient([], { cwd: h.repoDir, env: h.env, dsWorkerScript: spyScript });
  await client.init();
  const cases: Array<{ id: string; extra: Record<string, unknown> }> = [
    { id: "dotenv-true", extra: { allow_dotenv: true } },
    { id: "dotenv-false", extra: { allow_dotenv: false } },
    { id: "dotenv-omit", extra: {} },
  ];
  for (const c of cases) {
    client.send({
      jsonrpc: "2.0",
      id: c.id,
      method: "tools/call",
      params: { name: "ds_run", arguments: { role: "direct", prompt: "hi", detach: true, ...c.extra } },
    });
    const res = await client.waitForId(c.id);
    assert.equal((res.result as { isError: boolean }).isError, false, JSON.stringify(res));
  }
  assert.equal(await client.close(), 0);
  const rows = readFileSync(spyLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { args: string[] });
  assert.equal(rows.length, 3);
  assert.ok(rows[0]!.args.includes("--allow-dotenv"));
  assert.equal(rows[1]!.args.includes("--allow-dotenv"), false);
  assert.equal(rows[2]!.args.includes("--allow-dotenv"), false);
});

test("win32 native: MCP tools/list (<2000B), ds_run, and ds_cancel work natively on Windows", { skip: process.platform !== "win32" }, async (t) => {
  const mock = await startMockServer(t, (_req, res, body) => {
    const raw = JSON.stringify(body.messages ?? []);
    if (raw.includes("WIN_MCP_HANG")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const timer = setTimeout(() => {
        if (!res.writableEnded && !res.destroyed) res.end();
      }, 30_000);
      res.once("close", () => clearTimeout(timer));
      return;
    }
    sendSse(res, "WIN_MCP_OK");
  });
  const h = createHarness(t, mock.endpoint);
  const client = new McpClient([], { cwd: h.repoDir, env: h.env });
  await client.init();

  client.send({ jsonrpc: "2.0", id: "list", method: "tools/list" });
  const listResp = await client.waitForId("list");
  const listPayload = listResp.result as { tools: unknown[] };
  assert.equal(listPayload.tools.length, 4);
  assert.ok(Buffer.byteLength(JSON.stringify(listPayload), "utf8") < 2000);

  client.send({
    jsonrpc: "2.0",
    id: "win-run",
    method: "tools/call",
    params: { name: "ds_run", arguments: { role: "direct", prompt: "hello win" } },
  });
  const runResp = await client.waitForId("win-run", 15_000);
  const runRes = runResp.result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(runRes.isError, false, runRes.content[0]!.text);
  assert.equal(JSON.parse(runRes.content[0]!.text).text, "WIN_MCP_OK");

  client.send({
    jsonrpc: "2.0",
    id: "win-det",
    method: "tools/call",
    params: { name: "ds_run", arguments: { role: "direct", prompt: "WIN_MCP_HANG", detach: true } },
  });
  const detResp = await client.waitForId("win-det", 15_000);
  const detInfo = JSON.parse((detResp.result as { content: Array<{ text: string }> }).content[0]!.text) as { run: string; pid: number };

  client.send({
    jsonrpc: "2.0",
    id: "win-cancel",
    method: "tools/call",
    params: { name: "ds_cancel", arguments: { run: detInfo.run } },
  });
  const cancelResp = await client.waitForId("win-cancel", 15_000);
  const cancelRes = cancelResp.result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(cancelRes.isError, false, cancelRes.content[0]!.text);
  assert.equal(JSON.parse(cancelRes.content[0]!.text).state, "cancelled");
  assert.equal(isPidAlive(detInfo.pid), false);
  assert.equal(await client.close(), 0);
});
