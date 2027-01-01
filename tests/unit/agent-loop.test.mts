import "./isolated-env.mts";
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { estimateTokens, RefusalError, loadAttachmentsNoFollow, runAgentLoop, stripThinkBlocks } from "../../src/runtime/agent-loop.mts";
import type { ResolvedRoleConfig } from "../../src/config/config.mts";

const REL_FIXTURES_DIR = fileURLToPath(new URL("../../../../../tools/p0-spikes/fixtures", import.meta.url));
const FIXTURES_DIR = [
  REL_FIXTURES_DIR,
  resolve(process.cwd(), "tools/p0-spikes/fixtures"),
  resolve(process.cwd(), "ds-worker/tools/p0-spikes/fixtures"),
].find((dir) => existsSync(dir)) ?? REL_FIXTURES_DIR;

function splitSseFixture(rawText: string): string[] {
  const steps: string[] = [];
  let cur: string[] = [];
  for (const line of rawText.split(/\r?\n/)) {
    if (/^: === .* ===$/.test(line)) {
      if (cur.length > 0) steps.push(`${cur.join("\n")}\n`);
      cur = [];
    } else if (line !== "" || cur.length > 0) {
      cur.push(line);
    }
  }
  if (cur.length > 0) steps.push(`${cur.join("\n")}\n`);
  return steps;
}

function baseConfig(role: ResolvedRoleConfig["role"], endpoint: string, overrides: Partial<ResolvedRoleConfig> = {}): ResolvedRoleConfig {
  return {
    role,
    model: "local",
    endpoint,
    normalizedEndpoint: endpoint,
    apiKey: "",
    apiKeyEnv: "",
    effort: "",
    wire: "chat",
    contextWindow: 131_072,
    contextWindowExplicit: true,
    maxOutputTokens: 1024,
    tokenBudget: 100_000,
    streamOptionsUsage: "auto",
    ...overrides,
  };
}

test("stripThinkBlocks removes <think> outside fences only and loadAttachmentsNoFollow rejects nlink>1", { skip: process.platform === "win32" }, () => {
  const raw = "<think>secret</think>visible\n```md\n<think>keep-in-fence</think>\n```\n";
  const cleaned = stripThinkBlocks(raw);
  assert.ok(!cleaned.includes("secret"));
  assert.ok(cleaned.includes("visible"));
  assert.ok(cleaned.includes("keep-in-fence"));

  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-att-")));
  const a = join(dir, "a.md");
  const b = join(dir, "b.md");
  const sym = join(dir, "sym.md");
  const okFile = join(dir, "plain.md");
  const gitDir = join(dir, ".git");
  const gitConfig = join(gitDir, "config");
  const gitAlias = join(dir, "git-alias");
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(a, "hi");
  writeFileSync(okFile, "safe-content");
  writeFileSync(gitConfig, "[core]\n");
  linkSync(a, b);
  symlinkSync(a, sym);
  symlinkSync(gitDir, gitAlias);
  const fakeHome = join(dir, "home");
  const opencodeFile = join(fakeHome, ".config", "opencode", "secret.json");
  const sshFile = join(fakeHome, ".ssh", "id_rsa");
  mkdirSync(join(fakeHome, ".config", "opencode"), { recursive: true });
  mkdirSync(join(fakeHome, ".ssh"), { recursive: true });
  writeFileSync(opencodeFile, '{"key":"secret"}');
  writeFileSync(sshFile, "PRIVATE");
  const prevHome = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    const loaded = loadAttachmentsNoFollow([okFile]);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0]!.content, "safe-content");
    assert.throws(() => loadAttachmentsNoFollow([a]), RefusalError);
    assert.throws(() => loadAttachmentsNoFollow([sym]), RefusalError);
    assert.throws(() => loadAttachmentsNoFollow([join(fakeHome, ".pi", "agent", "auth.json")]), RefusalError);
    assert.throws(() => loadAttachmentsNoFollow([gitConfig]), RefusalError);
    assert.throws(() => loadAttachmentsNoFollow([join(dir, ".GIT", "config")]), RefusalError);
    assert.throws(() => loadAttachmentsNoFollow([join(gitAlias, "config")]), RefusalError);
    assert.throws(() => loadAttachmentsNoFollow([opencodeFile]), RefusalError);
    assert.throws(() => loadAttachmentsNoFollow([sshFile]), RefusalError);
    assert.throws(() => loadAttachmentsNoFollow(["/Library/Keychains/System.keychain"]), RefusalError);
    assert.throws(() => loadAttachmentsNoFollow(["/Library/Preferences/com.apple.loginwindow.plist"]), RefusalError);
    assert.throws(() => loadAttachmentsNoFollow(["/private/var/db/dslocal/nodes/Default/users/root.plist"]), RefusalError);
    assert.throws(() => loadAttachmentsNoFollow(["/usr/local/etc/secret.conf"]), RefusalError);
    assert.throws(() => loadAttachmentsNoFollow(["/System/Volumes/Data/Library/Keychains/x"]), RefusalError);
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agent-loop replays local-sse-c-leak-audit.sse at 1-byte chunks with resentReasoningLeak=false and omits unset effort", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-loop-audit-")));
  const work = join(root, "work");
  const tmp = join(root, "tmp");
  const home = join(root, "home");
  mkdirSync(work, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(work, "hello.txt"), "hello-audit\n");

  const steps = splitSseFixture(readFileSync(join(FIXTURES_DIR, "local-sse-c-leak-audit.sse"), "utf8"));
  assert.equal(steps.length, 2);
  let turn = 0;
  const seenRequests: Array<Record<string, unknown>> = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      seenRequests.push(body);
      const sse = Buffer.from(steps[Math.min(turn, steps.length - 1)]!, "utf8");
      turn += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      let i = 0;
      const writeNext = () => {
        if (i >= sse.length) {
          res.end();
          return;
        }
        res.write(sse.subarray(i, i + 1));
        i += 1;
        setImmediate(writeNext);
      };
      writeNext();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const endpoint = `http://127.0.0.1:${port}/v1`;

  try {
    const res = await runAgentLoop({
      config: baseConfig("worker", endpoint),
      task: "Audit hello.txt",
      hands: {
        role: "worker",
        rootDir: work,
        cwd: work,
        runDir: root,
        tmpDir: tmp,
        fakeHome: home,
        stateDir: root,
        sandbox: "off",
        cancel: new AbortController().signal,
        redact: (s) => s,
      },
      cancel: new AbortController().signal,
      redact: (s) => s,
    });
    assert.equal(res.outcome, "CLEAN_RESULT");
    assert.equal(res.verdict, "DONE");
    assert.equal(res.turns, 2);
    assert.equal(res.toolCallsExecuted, 1);
    assert.equal(res.spentTokens, 145);

    // Effort omitted when not configured
    assert.equal("reasoning_effort" in seenRequests[0]!, false);

    // Second request must NOT contain any leaked reasoning or <think> markers, and must NOT have executed the fake <tool_call> bash
    const secondJson = JSON.stringify(seenRequests[1]!);
    assert.equal(secondJson.includes("SECRET_REASONING_MARKER_42"), false);
    assert.equal(secondJson.includes("INNER_THINK_MARKER_99"), false);
    const msgs = seenRequests[1]!.messages as Array<{ role: string; content?: string; tool_calls?: Array<{ function: { name: string } }> }>;
    const executedNames = msgs.flatMap((m) => m.tool_calls?.map((tc) => tc.function.name) ?? []);
    assert.deepEqual(executedNames, ["read"]);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent-loop enforces pre-batch validation, 3-strike MODEL_PROTOCOL_ERROR, TOKEN_BUDGET_EXCEEDED, and critic fail-closed", async () => {
  let reqMode: "bad-batch" | "budget-exceed" | "critic-bad" = "bad-batch";
  let reqCount = 0;
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-loop-edge-")));
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "x.txt"), "ok\n");

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      reqCount += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (reqMode === "bad-batch") {
        // One valid read + one forbidden bash for explorer -> 0 tools executed!
        const payload = {
          choices: [{
            delta: {
              tool_calls: [
                { index: 0, id: "c1", function: { name: "read", arguments: '{"path":"x.txt"}' } },
                { index: 1, id: "c2", function: { name: "bash", arguments: '{"command":"echo hi"}' } },
              ],
            },
            finish_reason: "tool_calls",
          }],
        };
        res.end(`data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`);
        return;
      }
      if (reqMode === "budget-exceed") {
        const payload = {
          choices: [{
            delta: { content: "### STATUS\nDONE\nOk.\n\n### CHANGES\n- none\n\n### VERIFICATION\n- ok\n\n### NOT DONE\n- none\n\n### RISKS\n- none\n" },
            finish_reason: "stop",
          }],
          usage: { prompt_tokens: 4900, completion_tokens: 200, total_tokens: 5100 },
        };
        res.end(`data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`);
        return;
      }
      const payload = {
        choices: [{ delta: { content: "Looks good overall!\nVERDICT: PASS" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      };
      res.end(`data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const endpoint = `http://127.0.0.1:${port}/v1`;
  const hands = {
    role: "explorer" as const,
    rootDir: work,
    cwd: work,
    runDir: root,
    tmpDir: root,
    fakeHome: root,
    stateDir: root,
    sandbox: "off" as const,
    cancel: new AbortController().signal,
    redact: (s: string) => s,
  };

  try {
    // 1. 3 consecutive invalid batches -> MODEL_PROTOCOL_ERROR, 0 tools executed
    reqMode = "bad-batch";
    const rBad = await runAgentLoop({
      config: baseConfig("explorer", endpoint),
      task: "Explore",
      hands,
      cancel: new AbortController().signal,
      redact: (s) => s,
    });
    assert.equal(rBad.outcome, "MODEL_PROTOCOL_ERROR");
    assert.equal(rBad.exitCode, 1);
    assert.equal(rBad.toolCallsExecuted, 0);
    assert.equal(rBad.verdict, null);

    // 2a. Pre-request reserve > tokenBudget skips sending any request
    reqCount = 0;
    const rPreBud = await runAgentLoop({
      config: baseConfig("worker", endpoint, { maxOutputTokens: 100, tokenBudget: 50 }),
      task: "Too tiny budget",
      hands: { ...hands, role: "worker" },
      cancel: new AbortController().signal,
      redact: (s) => s,
    });
    assert.equal(rPreBud.outcome, "TOKEN_BUDGET_EXCEEDED");
    assert.equal(reqCount, 0);

    // 2b. Post-response final spent > tokenBudget -> TOKEN_BUDGET_EXCEEDED even on DONE report
    reqMode = "budget-exceed";
    const rBud = await runAgentLoop({
      config: baseConfig("worker", endpoint, { maxOutputTokens: 100, tokenBudget: 5000 }),
      task: "Small task",
      hands: { ...hands, role: "worker" },
      cancel: new AbortController().signal,
      redact: (s) => s,
    });
    assert.equal(rBud.outcome, "TOKEN_BUDGET_EXCEEDED");
    assert.equal(rBud.exitCode, 1);
    assert.equal(rBud.verdict, null);

    // 3. critic without --file -> RefusalError (exit 2)
    await assert.rejects(
      () => runAgentLoop({
        config: baseConfig("critic", endpoint),
        task: "Review",
        attachments: [],
        cancel: new AbortController().signal,
        redact: (s) => s,
      }),
      (err: unknown) => err instanceof RefusalError && err.exitCode === 2,
    );

    // 4. critic without explicit contextWindow -> RefusalError (exit 2)
    await assert.rejects(
      () => runAgentLoop({
        config: baseConfig("critic", endpoint, { contextWindow: null, contextWindowExplicit: false }),
        task: "Review",
        attachments: [{ path: "doc.md", content: "# Doc", bytes: 5 }],
        cancel: new AbortController().signal,
        redact: (s) => s,
      }),
      (err: unknown) => err instanceof RefusalError && err.exitCode === 2,
    );

    // 5. critic line-1 mismatch -> FINAL_ARTIFACT_MISSING (exit 4)
    reqMode = "critic-bad";
    const rCrit = await runAgentLoop({
      config: baseConfig("critic", endpoint),
      task: "Review doc",
      attachments: [{ path: "doc.md", content: "# Doc", bytes: 5 }],
      cancel: new AbortController().signal,
      redact: (s) => s,
    });
    assert.equal(rCrit.outcome, "FINAL_ARTIFACT_MISSING");
    assert.equal(rCrit.exitCode, 4);
    assert.equal(rCrit.verdict, null);

    // 6. r02 regressions: WRAP_UP retry keeps tools:[], over-budget tool turn executes 0 tools,
    //    critic budget pre-check sends 0 requests, direct think-only -> exit 4, critic tool_calls -> exit 1
    let r02Case: "wrapup-proto" | "over-budget-tool" | "direct-think-only" | "critic-tool-call" = "wrapup-proto";
    const r02SeenTools: number[] = [];
    let r02Hits = 0;
    const r02Server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        r02Hits += 1;
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { tools?: unknown[] };
        r02SeenTools.push(Array.isArray(body.tools) ? body.tools.length : 0);
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (r02Case === "wrapup-proto") {
          if (r02Hits === 1) {
            res.end("data: {bad-json\n\n");
            return;
          }
          res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "### SUMMARY\nok\n### FINDINGS\nok\n### SEARCH COVERAGE\nok\n### GAPS\nnone\n" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } })}\n\ndata: [DONE]\n\n`);
          return;
        }
        if (r02Case === "over-budget-tool") {
          res.end(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "w1", function: { name: "write", arguments: '{"path":"over.txt","content":"BAD"}' } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 2000, completion_tokens: 1200, total_tokens: 3200 } })}\n\ndata: [DONE]\n\n`);
          return;
        }
        if (r02Case === "direct-think-only") {
          res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "<think>secret only</think>" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`);
          return;
        }
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "VERDICT: PASS", tool_calls: [{ index: 0, id: "x1", function: { name: "bash", arguments: '{"command":"id"}' } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } })}\n\ndata: [DONE]\n\n`);
      });
    });
    await new Promise<void>((r) => r02Server.listen(0, "127.0.0.1", r));
    const r02Port = (r02Server.address() as { port: number }).port;
    const r02Endpoint = `http://127.0.0.1:${r02Port}/v1`;
    try {
      // 6a. WRAP_UP + ProtocolError retry keeps tools=[] on turn 2
      r02Case = "wrapup-proto"; r02Hits = 0; r02SeenTools.length = 0;
      const rWrap = await runAgentLoop({
        config: baseConfig("explorer", r02Endpoint),
        task: "Wrap up",
        hands,
        maxTurns: 10,
        deadlineMs: performance.now() + 5000,
        totalReserveMs: 10000,
        cancel: new AbortController().signal,
        redact: (s) => s,
      });
      assert.equal(rWrap.outcome, "CLEAN_RESULT");
      assert.deepEqual(r02SeenTools, [0, 0]);
      assert.ok(rWrap.spentTokens > 20, "the malformed first request was charged");

      // 6b. Over-budget tool-call turn executes 0 tools
      r02Case = "over-budget-tool"; r02Hits = 0;
      const rOver = await runAgentLoop({
        config: baseConfig("worker", r02Endpoint, { maxOutputTokens: 100, tokenBudget: 3000 }),
        task: "Write file",
        hands: { ...hands, role: "worker" },
        cancel: new AbortController().signal,
        redact: (s) => s,
      });
      assert.equal(rOver.outcome, "TOKEN_BUDGET_EXCEEDED");
      assert.equal(rOver.toolCallsExecuted, 0);
      assert.equal(existsSync(join(work, "over.txt")), false);

      // 6c. critic budget pre-check sends 0 HTTP requests
      r02Hits = 0;
      const rCritBud = await runAgentLoop({
        config: baseConfig("critic", r02Endpoint, { maxOutputTokens: 100, tokenBudget: 50 }),
        task: "Review",
        attachments: [{ path: "doc.md", content: "# Doc", bytes: 5 }],
        cancel: new AbortController().signal,
        redact: (s) => s,
      });
      assert.equal(rCritBud.outcome, "TOKEN_BUDGET_EXCEEDED");
      assert.equal(r02Hits, 0);

      // 6d. direct returning only <think>...</think> -> FINAL_ARTIFACT_MISSING (exit 4)
      r02Case = "direct-think-only"; r02Hits = 0;
      const rDir = await runAgentLoop({
        config: baseConfig("direct", r02Endpoint),
        task: "Answer",
        cancel: new AbortController().signal,
        redact: (s) => s,
      });
      assert.equal(rDir.outcome, "FINAL_ARTIFACT_MISSING");
      assert.equal(rDir.exitCode, 4);

      // 6e. critic receiving unexpected tool_calls on chat wire -> MODEL_PROTOCOL_ERROR
      r02Case = "critic-tool-call"; r02Hits = 0;
      const rCritTc = await runAgentLoop({
        config: baseConfig("critic", r02Endpoint),
        task: "Review",
        attachments: [{ path: "doc.md", content: "# Doc", bytes: 5 }],
        cancel: new AbortController().signal,
        redact: (s) => s,
      });
      assert.equal(rCritTc.outcome, "MODEL_PROTOCOL_ERROR");
      assert.equal(rCritTc.exitCode, 1);
    } finally {
      await new Promise<void>((r) => r02Server.close(() => r()));
    }
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

test("failed mutations skip dependent tools and usage estimates include tool definitions", async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-batch-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const requests: Array<{ messages: Array<{ content: string }>; tools: unknown[] }> = [];
  const calls = [
    { id: "a", function: { name: "edit", arguments: JSON.stringify({ path: "missing", oldText: "x", newText: "y" }) } },
    { id: "b", function: { name: "write", arguments: JSON.stringify({ path: "dependent", content: "bad" }) } },
  ];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    return Response.json(requests.length === 1
      ? { choices: [{ message: { tool_calls: calls }, finish_reason: "tool_calls" }] }
      : { choices: [{ message: { content: "### STATUS\nDONE\n### CHANGES\n### VERIFICATION\n### NOT DONE\n### RISKS" }, finish_reason: "stop" }], usage: { total_tokens: 1 } });
  });
  const result = await runAgentLoop({
    config: baseConfig("worker", "http://localhost/v1"),
    task: "Edit", cancel: signal, redact: (s) => s,
    hands: { role: "worker", rootDir: root, cwd: root, runDir: root, stateDir: root, tmpDir: root,
      fakeHome: root, sandbox: "off", cancel: signal, redact: (s) => s },
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[1]!.messages.at(-1)?.content, "SKIPPED");
  assert.equal(result.toolCallsExecuted, 1);
  assert.equal(existsSync(join(root, "dependent")), false);
  assert.ok(result.spentTokens >= estimateTokens(JSON.stringify(requests[0]!.messages) + JSON.stringify(requests[0]!.tools)));
});

test("single-turn usage charges the greater of partial counts and reported total", async (t) => {
  let usage = { completion_tokens: 500, total_tokens: 10_100 };
  t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage,
  }));
  const run = () => runAgentLoop({
    config: baseConfig("direct", "http://localhost/v1", { tokenBudget: 10_000 }),
    task: "Answer", cancel: new AbortController().signal, redact: (s) => s,
  });
  const exceeded = await run();
  assert.equal(exceeded.spentTokens, 10_100);
  assert.equal(exceeded.outcome, "TOKEN_BUDGET_EXCEEDED");
  usage = { prompt_tokens: 100, completion_tokens: 400, total_tokens: 10 } as typeof usage;
  assert.equal((await run()).spentTokens, 500);
  // P5.9 M6: contradictory total_tokens < completion_tokens without prompt_tokens falls back to H7 prompt estimate
  usage = { completion_tokens: 500, total_tokens: 10 };
  assert.ok((await run()).spentTokens > 500);
  usage = { completion_tokens: 500, total_tokens: 0 };
  assert.ok((await run()).spentTokens > 500);
});

test("critic and direct charge protocol failures on both wires, including missing usage", async (t) => {
  let usage: { total_tokens: number } | undefined = { total_tokens: 321 };
  t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { role: "user", content: "invalid" }, finish_reason: "stop" }], status: "failed", usage,
  }));
  for (const role of ["critic", "direct"] as const) {
    for (const wire of ["chat", "responses"] as const) {
      const run = () => runAgentLoop({
        config: baseConfig(role, "http://localhost/v1", { wire }), task: "Review",
        attachments: [{ path: "doc.md", content: "doc", bytes: 3 }],
        cancel: new AbortController().signal, redact: (s) => s,
      });
      usage = { total_tokens: 321 };
      const failed = await run();
      assert.equal(failed.exitCode, 1);
      assert.equal(failed.spentTokens, 321);
      usage = undefined;
      assert.ok((await run()).spentTokens > 1024);
    }
  }
});

test("protocol failures, wrap-up and format recovery share cap + 1 and charge reported usage", async (t) => {
  const cancel = new AbortController().signal;
  let hits = 0;
  t.mock.method(globalThis, "fetch", async () => {
    hits++;
    return Response.json({ choices: [{ message: { content: "partial" }, finish_reason: hits === 1 ? "length" : "stop" }],
      usage: { total_tokens: 100 } });
  });
  const result = await runAgentLoop({
    config: baseConfig("explorer", "http://localhost/v1"), task: "Explore", maxTurns: 1, cancel, redact: (s) => s,
    hands: { role: "explorer", rootDir: ".", cwd: ".", runDir: ".", stateDir: ".", tmpDir: ".", fakeHome: ".",
      sandbox: "off", cancel, redact: (s) => s },
  });
  assert.equal(hits, 2);
  assert.equal(result.spentTokens, 200);
  assert.equal(result.outcome, "FINAL_ARTIFACT_MISSING");
});

test("agent-loop does not double-count nested reasoning_tokens on Chat or Responses wires and still charges separate top-level reasoning_tokens", async (t) => {
  let wireReply: () => Response;
  t.mock.method(globalThis, "fetch", async () => wireReply());

  // 1. Astra #4 reproducer: input=100, output=1700, nested reasoning=1650, total=1800, budget=2500 -> CLEAN_RESULT (spent=1800)
  wireReply = () => Response.json({
    choices: [{ message: { role: "assistant", content: "ok-chat" }, finish_reason: "stop" }],
    usage: {
      prompt_tokens: 100,
      completion_tokens: 1700,
      completion_tokens_details: { reasoning_tokens: 1650 },
      total_tokens: 1800,
    },
  });
  const chatAstra = await runAgentLoop({
    config: baseConfig("direct", "http://localhost/v1", { wire: "chat", maxOutputTokens: 100, tokenBudget: 2500 }),
    task: "Answer",
    cancel: new AbortController().signal,
    redact: (s) => s,
  });
  assert.equal(chatAstra.outcome, "CLEAN_RESULT");
  assert.equal(chatAstra.spentTokens, 1800);

  wireReply = () => Response.json({
    status: "completed",
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok-resp" }] }],
    usage: {
      input_tokens: 100,
      output_tokens: 1700,
      output_tokens_details: { reasoning_tokens: 1650 },
      total_tokens: 1800,
    },
  });
  const respAstra = await runAgentLoop({
    config: baseConfig("direct", "http://localhost/v1", { wire: "responses", maxOutputTokens: 100, tokenBudget: 2500 }),
    task: "Answer",
    cancel: new AbortController().signal,
    redact: (s) => s,
  });
  assert.equal(respAstra.outcome, "CLEAN_RESULT");
  assert.equal(respAstra.spentTokens, 1800);

  // 2. Sol #6 reproducer (with and without total_tokens): input=900, output=300, nested reasoning=250, budget=1300 -> CLEAN_RESULT (spent=1200)
  for (const includeTotal of [true, false]) {
    wireReply = () => Response.json({
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: {
        prompt_tokens: 900,
        completion_tokens: 300,
        completion_tokens_details: { reasoning_tokens: 250 },
        ...(includeTotal ? { total_tokens: 1200 } : {}),
      },
    });
    const chatSol = await runAgentLoop({
      config: baseConfig("direct", "http://localhost/v1", { wire: "chat", maxOutputTokens: 100, tokenBudget: 1300 }),
      task: "Answer",
      cancel: new AbortController().signal,
      redact: (s) => s,
    });
    assert.equal(chatSol.outcome, "CLEAN_RESULT", `chat includeTotal=${includeTotal}`);
    assert.equal(chatSol.spentTokens, 1200, `chat includeTotal=${includeTotal}`);

    wireReply = () => Response.json({
      status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
      usage: {
        input_tokens: 900,
        output_tokens: 300,
        output_tokens_details: { reasoning_tokens: 250 },
        ...(includeTotal ? { total_tokens: 1200 } : {}),
      },
    });
    const respSol = await runAgentLoop({
      config: baseConfig("direct", "http://localhost/v1", { wire: "responses", maxOutputTokens: 100, tokenBudget: 1300 }),
      task: "Answer",
      cancel: new AbortController().signal,
      redact: (s) => s,
    });
    assert.equal(respSol.outcome, "CLEAN_RESULT", `resp includeTotal=${includeTotal}`);
    assert.equal(respSol.spentTokens, 1200, `resp includeTotal=${includeTotal}`);
  }

  // 3. Top-level reasoning_tokens already included in completion_tokens (proven by total_tokens) is NOT double-counted
  wireReply = () => Response.json({
    choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 1700, reasoning_tokens: 1650, total_tokens: 1800 },
  });
  const topIncluded = await runAgentLoop({
    config: baseConfig("direct", "http://localhost/v1", { wire: "chat", maxOutputTokens: 100, tokenBudget: 2500 }),
    task: "Answer",
    cancel: new AbortController().signal,
    redact: (s) => s,
  });
  assert.equal(topIncluded.outcome, "CLEAN_RESULT");
  assert.equal(topIncluded.spentTokens, 1800);

  // 4. Standalone non-included top-level reasoning_tokens (no total_tokens) IS charged separately
  wireReply = () => Response.json({
    choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 200, reasoning_tokens: 500 },
  });
  const separateOver = await runAgentLoop({
    config: baseConfig("direct", "http://localhost/v1", { wire: "chat", maxOutputTokens: 100, tokenBudget: 750 }),
    task: "Answer",
    cancel: new AbortController().signal,
    redact: (s) => s,
  });
  assert.equal(separateOver.outcome, "TOKEN_BUDGET_EXCEEDED");
  assert.equal(separateOver.spentTokens, 800);

  const separateUnder = await runAgentLoop({
    config: baseConfig("direct", "http://localhost/v1", { wire: "chat", maxOutputTokens: 100, tokenBudget: 900 }),
    task: "Answer",
    cancel: new AbortController().signal,
    redact: (s) => s,
  });
  assert.equal(separateUnder.outcome, "CLEAN_RESULT");
  assert.equal(separateUnder.spentTokens, 800);
});

test("SSE partial trailing usage cannot bypass token budget in runAgentLoop (Sol #1 + Astra #7)", async (t) => {
  const sseStream = (frames: unknown[]) => {
    const body = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n";
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from(body, "utf8"));
          controller.close();
        },
      }),
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    );
  };

  let nextFrames: unknown[] = [];
  t.mock.method(globalThis, "fetch", async () => sseStream(nextFrames));

  // Sol #1: { total_tokens: 9001 } followed by { completion_tokens: 1 } against budget 4096 -> TOKEN_BUDGET_EXCEEDED
  nextFrames = [
    { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage: { total_tokens: 9001 } },
    { choices: [], usage: { completion_tokens: 1 } },
  ];
  const sol1 = await runAgentLoop({
    config: baseConfig("direct", "http://localhost/v1", { maxOutputTokens: 100, tokenBudget: 4096 }),
    task: "Answer",
    cancel: new AbortController().signal,
    redact: (s) => s,
  });
  assert.equal(sol1.outcome, "TOKEN_BUDGET_EXCEEDED");
  assert.equal(sol1.exitCode, 1);
  assert.equal(sol1.spentTokens, 9001);

  // Astra #7: { prompt_tokens: 1500, completion_tokens: 75, total_tokens: 1575 } followed by { completion_tokens: 75 } against budget 1300
  nextFrames = [
    { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1500, completion_tokens: 75, total_tokens: 1575 } },
    { choices: [], usage: { completion_tokens: 75 } },
  ];
  const astra7 = await runAgentLoop({
    config: baseConfig("direct", "http://localhost/v1", { maxOutputTokens: 100, tokenBudget: 1300 }),
    task: "Answer",
    cancel: new AbortController().signal,
    redact: (s) => s,
  });
  assert.equal(astra7.outcome, "TOKEN_BUDGET_EXCEEDED");
  assert.equal(astra7.exitCode, 1);
  assert.equal(astra7.spentTokens, 1575);
});

test("tool-using roles enforce contextWindow request sizing, clamp maxOutputTokens, and refuse impossible windows locally (Astra #15 + Sol #6)", async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-ctx-size-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "big.txt"), "x".repeat(6000));
  writeFileSync(join(root, "huge.txt"), "y".repeat(16000));
  const cancel = new AbortController().signal;
  const hands = (role: "worker" | "explorer") => ({
    role,
    rootDir: root,
    cwd: root,
    runDir: root,
    tmpDir: root,
    fakeHome: root,
    stateDir: root,
    sandbox: "off" as const,
    cancel,
    redact: (s: string) => s,
  });

  const seenBodies: Array<Record<string, unknown>> = [];
  let mode: "astra15" | "wrapup-turn2" | "overflow-turn2" = "astra15";

  t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    seenBodies.push(body);
    const estMsg = estimateTokens(JSON.stringify(body.messages ?? []));
    const estTools = Array.isArray(body.tools) && body.tools.length > 0 ? estimateTokens(JSON.stringify(body.tools)) : 0;
    const maxTok = Number(body.max_tokens ?? 0);
    if (estMsg + estTools + maxTok > 4096) {
      return Response.json({ error: { message: "context_length_exceeded" } }, { status: 400 });
    }
    if (mode === "wrapup-turn2" && seenBodies.length === 1) {
      return Response.json({
        choices: [{
          message: { role: "assistant", content: null, tool_calls: [{ id: "r1", type: "function", function: { name: "read", arguments: '{"path":"big.txt"}' } }] },
          finish_reason: "tool_calls",
        }],
        usage: { total_tokens: 100 },
      });
    }
    if (mode === "overflow-turn2" && seenBodies.length === 1) {
      return Response.json({
        choices: [{
          message: { role: "assistant", content: null, tool_calls: [{ id: "r2", type: "function", function: { name: "read", arguments: '{"path":"huge.txt"}' } }] },
          finish_reason: "tool_calls",
        }],
        usage: { total_tokens: 100 },
      });
    }
    return Response.json({
      choices: [{
        message: { role: "assistant", content: "### STATUS\nDONE\nCompleted.\n\n### CHANGES\nnone\n\n### VERIFICATION\nNOT VERIFIED\n\n### NOT DONE\nnone\n\n### RISKS\nnone\n" },
        finish_reason: "stop",
      }],
      usage: { total_tokens: 200 },
    });
  });

  // 1. Astra #15: worker with contextWindow=4096, maxOutputTokens=8192 clamps max_tokens so messages+tools+max_tokens <= 4096
  seenBodies.length = 0;
  mode = "astra15";
  const astraRes = await runAgentLoop({
    config: baseConfig("worker", "http://localhost/v1", { contextWindow: 4096, maxOutputTokens: 8192, tokenBudget: 400_000 }),
    task: "Small edit",
    hands: hands("worker"),
    cancel,
    redact: (s) => s,
  });
  assert.equal(astraRes.outcome, "CLEAN_RESULT");
  assert.equal(astraRes.verdict, "DONE");
  assert.equal(seenBodies.length, 1);
  assert.ok(Array.isArray(seenBodies[0]!.tools) && (seenBodies[0]!.tools as unknown[]).length > 0);
  const sentMax = Number(seenBodies[0]!.max_tokens);
  assert.ok(sentMax > 0 && sentMax < 8192, `expected clamped max_tokens < 8192, got ${sentMax}`);
  const est1 = estimateTokens(JSON.stringify(seenBodies[0]!.messages)) + estimateTokens(JSON.stringify(seenBodies[0]!.tools));
  assert.ok(est1 + sentMax <= 4096, `request exceeded contextWindow: ${est1} + ${sentMax} > 4096`);

  // 2. Sol #6: explorer with contextWindow=1024, maxOutputTokens=8192 fails cleanly locally with RefusalError and 0 HTTP requests
  seenBodies.length = 0;
  await assert.rejects(
    () => runAgentLoop({
      config: baseConfig("explorer", "http://localhost/v1", { contextWindow: 1024, maxOutputTokens: 8192, tokenBudget: 400_000 }),
      task: "Explore repo",
      hands: hands("explorer"),
      cancel,
      redact: (s) => s,
    }),
    (err: unknown) => err instanceof RefusalError && err.exitCode === 2 && /context window 1024/i.test(err.message),
  );
  assert.equal(seenBodies.length, 0);

  // 3. Turn 1 tool output grows messages past 85% with tools -> Turn 2 wraps up without tools and clamps max_tokens within 4096
  seenBodies.length = 0;
  mode = "wrapup-turn2";
  const wrapRes = await runAgentLoop({
    config: baseConfig("worker", "http://localhost/v1", { contextWindow: 4096, maxOutputTokens: 8192, tokenBudget: 400_000 }),
    task: "Read big.txt",
    hands: hands("worker"),
    cancel,
    redact: (s) => s,
  });
  assert.equal(wrapRes.outcome, "CLEAN_RESULT");
  assert.equal(seenBodies.length, 2);
  assert.equal("tools" in seenBodies[1]!, false);
  const est2 = estimateTokens(JSON.stringify(seenBodies[1]!.messages));
  assert.ok(est2 + Number(seenBodies[1]!.max_tokens) <= 4096);

  // 4. Turn 1 tool output overflows contextWindow even without tools -> Turn 2 fails locally before dispatching HTTP
  seenBodies.length = 0;
  mode = "overflow-turn2";
  const overflowRes = await runAgentLoop({
    config: baseConfig("worker", "http://localhost/v1", { contextWindow: 4096, maxOutputTokens: 8192, tokenBudget: 400_000 }),
    task: "Read huge.txt",
    hands: hands("worker"),
    cancel,
    redact: (s) => s,
  });
  assert.equal(overflowRes.outcome, "FAILED");
  assert.equal(overflowRes.exitCode, 1);
  assert.equal(seenBodies.length, 1);
  assert.match(overflowRes.errors[0] ?? "", /exceeds context window 4096/i);
});

test("worker report validation rejects 4-space indented Markdown code-block headings via reportCompleteV2 (Astra #6)", async (t) => {
  const cancel = new AbortController().signal;
  const indentedReport = [
    "### STATUS",
    "DONE",
    "",
    "### CHANGES",
    "none",
    "",
    "    ### VERIFICATION",
    "    ### NOT DONE",
    "    ### RISKS",
    "",
  ].join("\n");
  const validReport = [
    "### STATUS",
    "DONE",
    "All good.",
    "",
    "### CHANGES",
    "none",
    "",
    "### VERIFICATION",
    "NOT VERIFIED",
    "",
    "### NOT DONE",
    "none",
    "",
    "### RISKS",
    "none",
    "",
  ].join("\n");

  let replies: string[] = [];
  let idx = 0;
  t.mock.method(globalThis, "fetch", async () => {
    const content = replies[Math.min(idx, replies.length - 1)]!;
    idx += 1;
    return Response.json({
      choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { total_tokens: 50 },
    });
  });

  const hands = {
    role: "worker" as const,
    rootDir: ".",
    cwd: ".",
    runDir: ".",
    tmpDir: ".",
    fakeHome: ".",
    stateDir: ".",
    sandbox: "off" as const,
    cancel,
    redact: (s: string) => s,
  };

  // Both initial and recovery replies use 4-space indented headings -> FINAL_ARTIFACT_MISSING (exit 4, verdict null)
  replies = [indentedReport, indentedReport];
  idx = 0;
  const rejected = await runAgentLoop({
    config: baseConfig("worker", "http://localhost/v1"),
    task: "Report",
    hands,
    cancel,
    redact: (s) => s,
  });
  assert.equal(rejected.outcome, "FINAL_ARTIFACT_MISSING");
  assert.equal(rejected.exitCode, 4);
  assert.equal(rejected.verdict, null);
  assert.equal(rejected.turns, 2);

  // Recovery reply fixes indentation -> CLEAN_RESULT (verdict DONE, turns 2)
  replies = [indentedReport, validReport];
  idx = 0;
  const recovered = await runAgentLoop({
    config: baseConfig("worker", "http://localhost/v1"),
    task: "Report",
    hands,
    cancel,
    redact: (s) => s,
  });
  assert.equal(recovered.outcome, "CLEAN_RESULT");
  assert.equal(recovered.verdict, "DONE");
  assert.equal(recovered.turns, 2);
});

test("loadAttachmentsNoFollow blocks /etc, /private/etc, DS_CONFIG, and DS_STATE_DIR (Helium #2)", () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-att-deny-")));
  const customCfg = join(dir, "custom-ds-config");
  const envStateDir = join(dir, "env-state");
  const fileStateDir = join(dir, "file-state");
  const okFile = join(dir, "allowed.md");
  mkdirSync(envStateDir, { recursive: true });
  mkdirSync(fileStateDir, { recursive: true });
  writeFileSync(customCfg, `DS_STATE_DIR=${fileStateDir}\n`);
  const envStateFile = join(envStateDir, "run.json");
  const fileStateFile = join(fileStateDir, "run.json");
  writeFileSync(envStateFile, "{}");
  writeFileSync(fileStateFile, "{}");
  writeFileSync(okFile, "safe-ok");

  const prevCfg = process.env.DS_CONFIG;
  const prevState = process.env.DS_STATE_DIR;
  try {
    // System /etc and /private/etc always refused
    assert.throws(() => loadAttachmentsNoFollow(["/etc/hosts"]), RefusalError);
    assert.throws(() => loadAttachmentsNoFollow(["/private/etc/hosts"]), RefusalError);
    assert.throws(() => loadAttachmentsNoFollow(["/System/Volumes/Data/etc/hosts"]), RefusalError);
    assert.throws(() => loadAttachmentsNoFollow(["/System/Volumes/Data/private/etc/hosts"]), RefusalError);

    // Custom DS_CONFIG and DS_STATE_DIR configured inside DS_CONFIG are both refused
    process.env.DS_CONFIG = customCfg;
    delete process.env.DS_STATE_DIR;
    assert.throws(() => loadAttachmentsNoFollow([customCfg]), RefusalError);
    assert.throws(() => loadAttachmentsNoFollow([fileStateFile]), RefusalError);
    assert.equal(loadAttachmentsNoFollow([okFile])[0]!.content, "safe-ok");

    // Explicit DS_STATE_DIR env override is also refused
    process.env.DS_STATE_DIR = envStateDir;
    assert.throws(() => loadAttachmentsNoFollow([envStateFile]), RefusalError);
    assert.equal(loadAttachmentsNoFollow([okFile])[0]!.content, "safe-ok");
  } finally {
    if (prevCfg === undefined) delete process.env.DS_CONFIG;
    else process.env.DS_CONFIG = prevCfg;
    if (prevState === undefined) delete process.env.DS_STATE_DIR;
    else process.env.DS_STATE_DIR = prevState;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runAgentLoop persists negotiated chat params across tool turns and format-recovery retries (GLM #1)", async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-neg-loop-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "a.txt"), "hello\n");
  const cancel = new AbortController().signal;

  let http400s = 0;
  let turnSuccesses = 0;
  const seenBodies: Array<Record<string, unknown>> = [];

  t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    seenBodies.push(body);
    if (body.max_tokens !== undefined) {
      http400s += 1;
      return Response.json({ error: { param: "max_tokens", message: "Unsupported parameter: 'max_tokens'" } }, { status: 400 });
    }
    if (body.stream === true) {
      http400s += 1;
      return Response.json({ error: { param: "stream", code: "unsupported_value", message: "stream must be false" } }, { status: 400 });
    }
    if (body.reasoning_effort === "max") {
      http400s += 1;
      return Response.json({ error: { param: "reasoning_effort", message: "Invalid value: 'max'. Supported: low, medium, high" } }, { status: 400 });
    }
    turnSuccesses += 1;
    if (turnSuccesses === 1) {
      return Response.json({
        choices: [{
          message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"a.txt"}' } }] },
          finish_reason: "tool_calls",
        }],
        usage: { total_tokens: 50 },
      });
    }
    if (turnSuccesses === 2) {
      // Missing required headings -> triggers format-recovery 0-tool turn
      return Response.json({
        choices: [{ message: { role: "assistant", content: "incomplete report" }, finish_reason: "stop" }],
        usage: { total_tokens: 50 },
      });
    }
    return Response.json({
      choices: [{
        message: { role: "assistant", content: "### STATUS\nDONE\nOk.\n\n### CHANGES\nnone\n\n### VERIFICATION\nNOT VERIFIED\n\n### NOT DONE\nnone\n\n### RISKS\nnone\n" },
        finish_reason: "stop",
      }],
      usage: { total_tokens: 50 },
    });
  });

  const res = await runAgentLoop({
    config: baseConfig("worker", "http://localhost/v1", { effort: "max", maxOutputTokens: 256 }),
    task: "Read a.txt",
    hands: {
      role: "worker",
      rootDir: root,
      cwd: root,
      runDir: root,
      tmpDir: root,
      fakeHome: root,
      stateDir: root,
      sandbox: "off",
      cancel,
      redact: (s) => s,
    },
    cancel,
    redact: (s) => s,
  });

  assert.equal(res.outcome, "CLEAN_RESULT");
  assert.equal(res.verdict, "DONE");
  assert.equal(res.turns, 3);
  // Only 3 initial negotiation 400s on turn 1; turns 2 and 3 incurred ZERO 400s!
  assert.equal(http400s, 3);
  assert.equal(seenBodies.length, 6);
  // Turn 2 and Turn 3 requests immediately used negotiated params
  for (const body of seenBodies.slice(-2)) {
    assert.equal(body.max_completion_tokens, 256);
    assert.equal(body.max_tokens, undefined);
    assert.equal(body.stream, false);
    assert.equal(body.reasoning_effort, "high");
  }
});

test("Responses wire empty output and refusal classify as FINAL_ARTIFACT_MISSING (exit 4) for critic and direct (GLM #2)", async (t) => {
  let payload: unknown = {};
  t.mock.method(globalThis, "fetch", async () => Response.json(payload));

  for (const role of ["critic", "direct"] as const) {
    const run = () => runAgentLoop({
      config: baseConfig(role, "http://localhost/v1", { wire: "responses" }),
      task: "Check",
      attachments: role === "critic" ? [{ path: "doc.md", content: "# Doc", bytes: 5 }] : [],
      cancel: new AbortController().signal,
      redact: (s) => s,
    });

    payload = { status: "completed", output: [], usage: { input_tokens: 20, output_tokens: 0, total_tokens: 20 } };
    const emptyRes = await run();
    assert.equal(emptyRes.outcome, "FINAL_ARTIFACT_MISSING", `${role} empty`);
    assert.equal(emptyRes.exitCode, 4, `${role} empty`);
    assert.equal(emptyRes.spentTokens, 20, `${role} empty`);

    payload = {
      status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "policy" }] }],
      usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 },
    };
    const refusalRes = await run();
    assert.equal(refusalRes.outcome, "FINAL_ARTIFACT_MISSING", `${role} refusal`);
    assert.equal(refusalRes.exitCode, 4, `${role} refusal`);
    assert.equal(refusalRes.spentTokens, 25, `${role} refusal`);

    // Non-EMPTY_OUTPUT Responses protocol error (e.g. incomplete/content_filter) remains FAILED (exit 1)
    payload = {
      status: "incomplete",
      incomplete_details: { reason: "content_filter" },
      output: [],
      usage: { input_tokens: 20, output_tokens: 1, total_tokens: 21 },
    };
    const incRes = await run();
    assert.equal(incRes.outcome, "FAILED", `${role} incomplete`);
    assert.equal(incRes.exitCode, 1, `${role} incomplete`);
  }
});

test("format recovery checks post-append estPrompt against tokenBudget and contextWindow before retrying (Helium #10)", async (t) => {
  const cancel = new AbortController().signal;
  const hands = {
    role: "worker" as const,
    rootDir: ".",
    cwd: ".",
    runDir: ".",
    tmpDir: ".",
    fakeHome: ".",
    stateDir: ".",
    sandbox: "off" as const,
    cancel,
    redact: (s: string) => s,
  };

  let hits = 0;
  let replyContent = "";
  t.mock.method(globalThis, "fetch", async () => {
    hits += 1;
    return Response.json({
      choices: [{ message: { role: "assistant", content: replyContent }, finish_reason: "stop" }],
      usage: { total_tokens: 200 },
    });
  });

  // 1. Huge incomplete finalText pushes post-append reserve over tokenBudget, even though pre-append estPrompt + 64 + maxOutputTokens fit
  hits = 0;
  replyContent = "missing headings ".repeat(600); // ~3900 est tokens
  const budgetRes = await runAgentLoop({
    config: baseConfig("worker", "http://localhost/v1", { contextWindow: 131_072, maxOutputTokens: 256, tokenBudget: 3500 }),
    task: "Short task",
    hands,
    cancel,
    redact: (s) => s,
  });
  assert.equal(hits, 1);
  assert.equal(budgetRes.outcome, "FINAL_ARTIFACT_MISSING");
  assert.equal(budgetRes.exitCode, 4);

  // 2. Huge incomplete finalText pushes post-append prompt >= contextWindow -> returns FINAL_ARTIFACT_MISSING locally without a second turn
  hits = 0;
  replyContent = "missing headings ".repeat(600); // ~3900 est tokens
  const ctxRes = await runAgentLoop({
    config: baseConfig("worker", "http://localhost/v1", { contextWindow: 4096, maxOutputTokens: 256, tokenBudget: 400_000 }),
    task: "Short task",
    hands,
    cancel,
    redact: (s) => s,
  });
  assert.equal(hits, 1);
  assert.equal(ctxRes.outcome, "FINAL_ARTIFACT_MISSING");
  assert.equal(ctxRes.exitCode, 4);
});

test("partial usage without total_tokens substitutes prompt/output estimates before charging tokenBudget (H7 / Sol #2)", async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-h7-")));
  writeFileSync(join(root, "note.txt"), "hello\n");
  const cancel = new AbortController().signal;
  const hands = {
    role: "explorer" as const,
    rootDir: root,
    cwd: root,
    runDir: root,
    tmpDir: root,
    fakeHome: root,
    stateDir: root,
    sandbox: "off" as const,
    cancel,
    redact: (s: string) => s,
  };

  try {
    let hits = 0;
    let handler = async (): Promise<Response> => {
      hits += 1;
      if (hits === 1) {
        return Response.json({
          choices: [{
            message: {
              role: "assistant",
              content: null,
              tool_calls: [{ id: "tc1", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "note.txt" }) } }],
            },
            finish_reason: "tool_calls",
          }],
          usage: { completion_tokens: 25 },
        });
      }
      return Response.json({
        choices: [{
          message: { role: "assistant", content: "### FINDINGS\nok\n### EVIDENCE\nok\n### OPEN QUESTIONS\nnone" },
          finish_reason: "stop",
        }],
        usage: { completion_tokens: 25 },
      });
    };
    t.mock.method(globalThis, "fetch", async () => handler());

    // Sol #2 repro: budget 3,500 with ~2,500+ est input tokens and completion_tokens-only usage must stop after turn 1
    const res = await runAgentLoop({
      config: baseConfig("explorer", "http://localhost/v1", { tokenBudget: 3500, maxOutputTokens: 256 }),
      task: `Inspect workspace ${"context ".repeat(300)}`,
      hands,
      cancel,
      redact: (s) => s,
    });
    assert.equal(hits, 1);
    assert.equal(res.outcome, "TOKEN_BUDGET_EXCEEDED");
    assert.ok(res.spentTokens > 2000, `expected prompt estimate + 25 charged, got ${res.spentTokens}`);

    // Missing completion_tokens (prompt_tokens only, no total_tokens) substitutes output estimate
    let directHits = 0;
    const bigReply = "answer token ".repeat(200);
    handler = async () => {
      directHits += 1;
      return Response.json({
        choices: [{ message: { role: "assistant", content: bigReply }, finish_reason: "stop" }],
        usage: { prompt_tokens: 100 },
      });
    };
    const directRes = await runAgentLoop({
      config: baseConfig("direct", "http://localhost/v1", { tokenBudget: 50_000, maxOutputTokens: 2048 }),
      task: "Answer",
      cancel,
      redact: (s) => s,
    });
    assert.equal(directHits, 1);
    assert.equal(directRes.outcome, "CLEAN_RESULT");
    assert.equal(directRes.spentTokens, 100 + estimateTokens(bigReply));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("split SSE usage frames clear reasoning_tokens_separate in agent-loop without double charging (M15 / Astra #12)", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    const sse = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }], usage: { reasoning_tokens: 1650, total_tokens: 1800 } })}`,
      "",
      `data: ${JSON.stringify({ choices: [{ delta: { content: "!" }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 1700, total_tokens: 1800 } })}`,
      "",
      "data: [DONE]",
      "",
      "",
    ].join("\n");
    return new Response(new ReadableStream({
      start(c) {
        c.enqueue(Buffer.from(sse, "utf8"));
        c.close();
      },
    }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
  });

  const res = await runAgentLoop({
    config: baseConfig("direct", "http://localhost/v1", { tokenBudget: 2500, maxOutputTokens: 1700 }),
    task: "Answer",
    cancel: new AbortController().signal,
    redact: (s) => s,
  });
  assert.equal(res.outcome, "CLEAN_RESULT");
  assert.equal(res.spentTokens, 1800);
});

test("stripThinkBlocks preserves line-1 indentation so 4-space indented ### STATUS is never promoted (M16 / Astra #11)", async (t) => {
  const indentedReport = [
    "    ### STATUS",
    "    DONE",
    "",
    "### CHANGES",
    "none",
    "### VERIFICATION",
    "none",
    "### NOT DONE",
    "none",
    "### RISKS",
    "none",
  ].join("\n");

  // Direct unit check on stripThinkBlocks
  assert.equal(stripThinkBlocks(indentedReport), indentedReport);
  assert.equal(stripThinkBlocks(`<think>secret</think>\n\n${indentedReport}\n\n`), indentedReport);

  // End-to-end agent-loop check: must NOT accept indented code block as CLEAN_RESULT
  t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { role: "assistant", content: indentedReport }, finish_reason: "stop" }],
    usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 },
  }));

  const cancel = new AbortController().signal;
  const res = await runAgentLoop({
    config: baseConfig("worker", "http://localhost/v1"),
    task: "Edit",
    hands: {
      role: "worker",
      rootDir: ".",
      cwd: ".",
      runDir: ".",
      tmpDir: ".",
      fakeHome: ".",
      stateDir: ".",
      sandbox: "off",
      cancel,
      redact: (s) => s,
    },
    cancel,
    redact: (s) => s,
  });
  assert.equal(res.outcome, "FINAL_ARTIFACT_MISSING");
  assert.equal(res.exitCode, 4);
  assert.equal(res.verdict, null);
});

test("stripThinkBlocks preserves literal/unterminated and inline-backticked <think> tags (M17 / GLM #2.1)", async (t) => {
  // Trigger A: inline backticked <think> in ### CHANGES must NOT delete rest of report
  const triggerA = [
    "### STATUS",
    "DONE",
    "All requested edits were applied.",
    "",
    "### CHANGES",
    "- src/chat.tsx — render `<think>` reasoning in a collapsible panel",
    "",
    "### VERIFICATION",
    "unit tests passed",
    "",
    "### NOT DONE",
    "none",
    "",
    "### RISKS",
    "none",
  ].join("\n");
  assert.equal(stripThinkBlocks(triggerA), triggerA);

  // Trigger B: unbackticked lone <think> in ### RISKS must NOT truncate disclosure
  const triggerB = [
    "### STATUS",
    "DONE",
    "",
    "### CHANGES",
    "updated parser",
    "",
    "### VERIFICATION",
    "passed",
    "",
    "### NOT DONE",
    "none",
    "",
    "### RISKS",
    "Upstream models may emit a literal <think> marker in prose; callers should preserve it.",
  ].join("\n");
  assert.equal(stripThinkBlocks(triggerB), triggerB);

  // Trigger C: direct answer with unbackticked lone <think>
  const triggerC = "DeepSeek-R1 wraps its reasoning in a <think> block before answering.";
  assert.equal(stripThinkBlocks(triggerC), triggerC);

  // Inline backticked pair `<think>` and `</think>` preserved intact
  const inlinePair = "Handle `<think>` and `</think>` tags (and `<think>inline</think>`).";
  assert.equal(stripThinkBlocks(inlinePair), inlinePair);

  // Prose <think> followed only by fenced or backticked </think> stays intact
  const fencedCloser = "Mentions <think> in prose.\n```xml\n</think>\n```\nStill here.";
  assert.equal(stripThinkBlocks(fencedCloser), fencedCloser);
  const tickCloser = "Mentions <think> in prose and `</think>` in inline code.";
  assert.equal(stripThinkBlocks(tickCloser), tickCloser);

  // Real balanced <think>...</think> followed later by lone <think> strips only the balanced pair
  assert.equal(
    stripThinkBlocks("<think>hidden</think>\nVisible mention of <think> stays."),
    "Visible mention of <think> stays.",
  );

  // Unclosed code fence inside <think>...</think> and blockquote line ending </think> must NOT mask </think>
  const unclosedFenceInThink = [
    "<think>",
    "Let me draft:",
    "```ts",
    "const secret = 1;",
    "</think>",
    "### STATUS",
    "DONE",
    "### CHANGES",
    "ok",
    "### VERIFICATION",
    "ok",
    "### NOT DONE",
    "none",
    "### RISKS",
    "none",
  ].join("\n");
  const expectedReport = "### STATUS\nDONE\n### CHANGES\nok\n### VERIFICATION\nok\n### NOT DONE\nnone\n### RISKS\nnone";
  assert.equal(stripThinkBlocks(unclosedFenceInThink), expectedReport);

  const unclosedFenceThenRealFence = [
    "<think>",
    "Draft:",
    "```ts",
    "const secret = 1;",
    "</think>",
    "### STATUS",
    "DONE",
    "### CHANGES",
    "```ts",
    "const kept = 2;",
    "```",
    "### VERIFICATION",
    "ok",
    "### NOT DONE",
    "none",
    "### RISKS",
    "none",
  ].join("\n");
  const strippedWithFence = stripThinkBlocks(unclosedFenceThenRealFence);
  assert.equal(strippedWithFence.includes("secret"), false);
  assert.ok(strippedWithFence.startsWith("### STATUS\nDONE\n"));
  assert.ok(strippedWithFence.includes("```ts\nconst kept = 2;\n```"));

  const blockquoteCloserInThink = "<think>\n### STATUS\nBLOCKED\n> quoted </think>\n" + expectedReport;
  assert.equal(stripThinkBlocks(blockquoteCloserInThink), expectedReport);

  // Linear O(N) performance on many lone <think> tags
  const manyUnclosed = "a <think> ".repeat(5000);
  const t0 = performance.now();
  assert.equal(stripThinkBlocks(manyUnclosed), manyUnclosed);
  assert.ok(performance.now() - t0 < 100, "stripThinkBlocks must be linear on repeated lone <think>");

  // End-to-end worker run with Trigger A succeeds as CLEAN_RESULT / DONE
  const cancel = new AbortController().signal;
  let reply = triggerA;
  t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { role: "assistant", content: reply }, finish_reason: "stop" }],
    usage: { prompt_tokens: 20, completion_tokens: 40, total_tokens: 60 },
  }));
  const workerRes = await runAgentLoop({
    config: baseConfig("worker", "http://localhost/v1"),
    task: "Edit",
    hands: {
      role: "worker",
      rootDir: ".",
      cwd: ".",
      runDir: ".",
      tmpDir: ".",
      fakeHome: ".",
      stateDir: ".",
      sandbox: "off",
      cancel,
      redact: (s) => s,
    },
    cancel,
    redact: (s) => s,
  });
  assert.equal(workerRes.outcome, "CLEAN_RESULT");
  assert.equal(workerRes.verdict, "DONE");
  assert.equal(workerRes.turns, 1);
  assert.equal(workerRes.finalText, triggerA);

  // End-to-end direct run with Trigger C preserves the full sentence
  reply = triggerC;
  const directRes = await runAgentLoop({
    config: baseConfig("direct", "http://localhost/v1"),
    task: "Explain",
    cancel,
    redact: (s) => s,
  });
  assert.equal(directRes.outcome, "CLEAN_RESULT");
  assert.equal(directRes.finalText, triggerC);
});

test("runAgentLoop never re-sends rejected stream_options across JSON turns or ProtocolError retries (L1 / Astra #15 / Sol #11)", async (t) => {
  const seenHasStreamOptions: boolean[] = [];
  let acceptedCalls = 0;

  t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const hasSO = "stream_options" in body;
    seenHasStreamOptions.push(hasSO);
    if (hasSO) {
      return Response.json(
        { error: { param: "stream_options", message: "Unsupported parameter: 'stream_options'" } },
        { status: 400 },
      );
    }
    acceptedCalls += 1;
    if (acceptedCalls === 1) {
      // Turn 1: triggers ProtocolError (malformed JSON) after stream_options was rejected
      return new Response("{broken", { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (acceptedCalls === 2) {
      // Turn 2: valid JSON response missing headings -> triggers format recovery turn 3
      return Response.json({
        choices: [{ message: { role: "assistant", content: "missing headings" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      });
    }
    // Turn 3: complete valid JSON report
    return Response.json({
      choices: [{
        message: {
          role: "assistant",
          content: "### STATUS\nDONE\n### CHANGES\nnone\n### VERIFICATION\nnone\n### NOT DONE\nnone\n### RISKS\nnone",
        },
        finish_reason: "stop",
      }],
      usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 },
    });
  });

  const cancel = new AbortController().signal;
  const res = await runAgentLoop({
    config: baseConfig("worker", "http://localhost/v1"),
    task: "Edit",
    hands: {
      role: "worker",
      rootDir: ".",
      cwd: ".",
      runDir: ".",
      tmpDir: ".",
      fakeHome: ".",
      stateDir: ".",
      sandbox: "off",
      cancel,
      redact: (s) => s,
    },
    cancel,
    redact: (s) => s,
  });

  assert.equal(res.outcome, "CLEAN_RESULT");
  assert.equal(res.verdict, "DONE");
  assert.equal(res.turns, 3);
  // stream_options rejected ONCE on turn 1, then omitted on turn 1 retry, turn 2 (JSON), and turn 3 (recovery JSON)
  assert.deepEqual(seenHasStreamOptions, [true, false, false, false]);
});

test("P5.9 M6 + M8: partial zero completion_tokens adds output estimate, and Linux attachment deny roots block /proc and /sys", async (t) => {
  const bigBody = "A".repeat(300);
  let usage: Record<string, number> | undefined;
  let handler = async (): Promise<Response> => Response.json({
    choices: [{ message: { role: "assistant", content: bigBody }, finish_reason: "stop" }],
    ...(usage !== undefined ? { usage } : {}),
  });
  t.mock.method(globalThis, "fetch", async () => handler());
  const runOnce = () => runAgentLoop({
    config: baseConfig("direct", "http://localhost/v1"),
    task: "Reply",
    cancel: new AbortController().signal,
    redact: (s) => s,
  });

  usage = undefined;
  const noUsageSpent = (await runOnce()).spentTokens;
  usage = { completion_tokens: 0 };
  const partialZeroCompSpent = (await runOnce()).spentTokens;
  assert.equal(partialZeroCompSpent, noUsageSpent, "partial {completion_tokens:0} alongside non-empty output must include output estimate");

  // M9 3a: quoted > Example <think> ... > Example </think> around DONE report succeeds on turn 1 in runAgentLoop
  const quotedDone = "> Example <think>\n### STATUS\nDONE\n### CHANGES\nnone\n### VERIFICATION\nnone\n### NOT DONE\nnone\n### RISKS\nnone\n> Example </think>";
  let quotedCalls = 0;
  handler = async () => {
    quotedCalls += 1;
    return Response.json({
      choices: [{ message: { role: "assistant", content: quotedDone }, finish_reason: "stop" }],
      usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 },
    });
  };
  const qCancel = new AbortController().signal;
  const qRes = await runAgentLoop({
    config: baseConfig("worker", "http://localhost/v1"),
    task: "Report",
    hands: { role: "worker", rootDir: ".", cwd: ".", runDir: ".", tmpDir: ".", fakeHome: ".", stateDir: ".", sandbox: "off", cancel: qCancel, redact: (s) => s },
    cancel: qCancel,
    redact: (s) => s,
  });
  assert.equal(qRes.outcome, "CLEAN_RESULT");
  assert.equal(qRes.verdict, "DONE");
  assert.equal(quotedCalls, 1);

  // M8: Linux /proc and /sys are refused by loadAttachmentsNoFollow
  const origPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  try {
    assert.throws(
      () => loadAttachmentsNoFollow(["/proc/self/environ"]),
      (err: unknown) => err instanceof RefusalError && /denied path/i.test(err.message),
    );
    assert.throws(
      () => loadAttachmentsNoFollow(["/sys/kernel/notes"]),
      (err: unknown) => err instanceof RefusalError && /denied path/i.test(err.message),
    );
  } finally {
    if (origPlatform) Object.defineProperty(process, "platform", origPlatform);
  }
});

test("FINAL-r14 B6 + B7 (Astra M4, L3): zero prompt_tokens/completion_tokens substitute estimates without total_tokens, and toolsExecuted records tool names", async (t) => {
  const { runAgentLoop } = await import("../../src/runtime/agent-loop.mts");
  const { createServer } = await import("node:http");
  let callCount = 0;
  const server = createServer((_req, res) => {
    callCount += 1;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (callCount === 1) {
      res.write('data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":0,"completion_tokens":0}}\n\n');
    } else {
      res.write('data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\n');
    }
    res.write("data: [DONE]\n\n");
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const res = await runAgentLoop({
    config: {
      role: "direct",
      model: "mock",
      endpoint: `http://127.0.0.1:${port}/v1`,
      normalizedEndpoint: `http://127.0.0.1:${port}/v1`,
      apiKey: "",
      apiKeyEnv: "",
      effort: "",
      wire: "chat",
      contextWindow: 16384,
      contextWindowExplicit: true,
      maxOutputTokens: 256,
      tokenBudget: 100000,
      streamOptionsUsage: "off",
    },
    task: "hello world test prompt",
    cancel: new AbortController().signal,
    redact: (s) => s,
  });
  assert.equal(res.outcome, "CLEAN_RESULT");
  assert.ok(res.spentTokens > 0, `expected positive estimated tokens when prompt_tokens=0 & completion_tokens=0 without total_tokens, got ${res.spentTokens}`);
  assert.deepEqual(res.toolsExecuted, []);
});

test("FINAL-r15 B6 (R15-M9): explicit zero prompt_tokens or completion_tokens apply independent estimates even with positive total_tokens", async (t) => {
  const { runAgentLoop } = await import("../../src/runtime/agent-loop.mts");
  const { createServer } = await import("node:http");
  let usage: Record<string, number> = { prompt_tokens: 0, completion_tokens: 25, total_tokens: 25 };
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "x".repeat(300) }, finish_reason: "stop" }], usage })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const cfg = {
    role: "direct" as const,
    model: "mock",
    endpoint: `http://127.0.0.1:${port}/v1`,
    normalizedEndpoint: `http://127.0.0.1:${port}/v1`,
    apiKey: "",
    apiKeyEnv: "",
    effort: "",
    wire: "chat" as const,
    contextWindow: 16384,
    contextWindowExplicit: true,
    maxOutputTokens: 256,
    tokenBudget: 100000,
    streamOptionsUsage: "off" as const,
  };
  const r1 = await runAgentLoop({ config: cfg, task: "prompt text for estimate", cancel: new AbortController().signal, redact: (s) => s });
  assert.equal(r1.outcome, "CLEAN_RESULT");
  assert.ok(r1.spentTokens > 25, `expected prompt estimate added when prompt_tokens=0, total=25; got ${r1.spentTokens}`);

  usage = { prompt_tokens: 148, completion_tokens: 0, total_tokens: 148 };
  const r2 = await runAgentLoop({ config: cfg, task: "prompt text for estimate", cancel: new AbortController().signal, redact: (s) => s });
  assert.equal(r2.outcome, "CLEAN_RESULT");
  assert.ok(r2.spentTokens > 148, `expected completion estimate added when completion_tokens=0, total=148; got ${r2.spentTokens}`);
});

test("FINAL-r16 B6 (Astra M5): Responses reasoning-only EMPTY_OUTPUT charges observed reasoning tokens", async (t) => {
  const { runAgentLoop } = await import("../../src/runtime/agent-loop.mts");
  const { createServer } = await import("node:http");
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      status: "completed",
      output: [
        { type: "reasoning", summary: [{ type: "summary_text", text: "r".repeat(600) }] },
        { type: "message", role: "assistant", content: [] },
      ],
      usage: { input_tokens: 800, output_tokens: 0, total_tokens: 800 },
    }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const res = await runAgentLoop({
    config: {
      role: "direct" as const,
      model: "mock",
      endpoint: `http://127.0.0.1:${port}/v1`,
      normalizedEndpoint: `http://127.0.0.1:${port}/v1`,
      apiKey: "",
      apiKeyEnv: "",
      effort: "",
      wire: "responses" as const,
      contextWindow: 16384,
      contextWindowExplicit: true,
      maxOutputTokens: 256,
      tokenBudget: 1000,
      streamOptionsUsage: "off" as const,
    },
    task: "hello",
    cancel: new AbortController().signal,
    redact: (s) => s,
  });
  assert.equal(res.outcome, "TOKEN_BUDGET_EXCEEDED", JSON.stringify(res));
  assert.ok(res.spentTokens > 1000, `expected >1000 spentTokens including reasoning summary, got ${res.spentTokens}`);
});

test("FINAL-r17 (Neon MEDIUM-1): INCOMPLETE, pre-refusal output_text, and refusal-only replies charge tokens under separate reasoning_tokens", async (t) => {
  const { runAgentLoop } = await import("../../src/runtime/agent-loop.mts");
  const { createServer } = await import("node:http");
  let mode: "incomplete" | "pre-refusal" | "refusal-only" = "incomplete";
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (mode === "incomplete") {
      res.end(JSON.stringify({
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "a".repeat(1200) }] }],
        usage: { input_tokens: 800, output_tokens: 0, reasoning_tokens: 50, total_tokens: 850 },
      }));
    } else if (mode === "pre-refusal") {
      res.end(JSON.stringify({
        status: "completed",
        output: [{
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "a".repeat(1200) }, { type: "refusal", refusal: "" }],
        }],
        usage: { input_tokens: 800, output_tokens: 0, reasoning_tokens: 10, total_tokens: 810 },
      }));
    } else {
      res.end(JSON.stringify({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "r".repeat(600) }] }],
        usage: { input_tokens: 800, output_tokens: 0, total_tokens: 800 },
      }));
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const runCase = () => runAgentLoop({
    config: {
      role: "direct" as const,
      model: "mock",
      endpoint: `http://127.0.0.1:${port}/v1`,
      normalizedEndpoint: `http://127.0.0.1:${port}/v1`,
      apiKey: "",
      apiKeyEnv: "",
      effort: "",
      wire: "responses" as const,
      contextWindow: 16384,
      contextWindowExplicit: true,
      maxOutputTokens: 500,
      tokenBudget: 1000,
      streamOptionsUsage: "off" as const,
    },
    task: "hello",
    cancel: new AbortController().signal,
    redact: (s) => s,
  });

  mode = "incomplete";
  const rInc = await runCase();
  assert.equal(rInc.outcome, "TOKEN_BUDGET_EXCEEDED", JSON.stringify(rInc));
  assert.ok(rInc.spentTokens > 1000, JSON.stringify(rInc));

  mode = "pre-refusal";
  const rPre = await runCase();
  assert.equal(rPre.outcome, "TOKEN_BUDGET_EXCEEDED", JSON.stringify(rPre));
  assert.ok(rPre.spentTokens > 1000, JSON.stringify(rPre));

  mode = "refusal-only";
  const rRef = await runCase();
  assert.equal(rRef.outcome, "TOKEN_BUDGET_EXCEEDED", JSON.stringify(rRef));
  assert.ok(rRef.spentTokens > 1000, JSON.stringify(rRef));
});

test("FINAL-r17b Option A (Astra #8): Responses refusal BEFORE trailing reasoning item still charges reasoning tokens", async (t) => {
  const { runAgentLoop } = await import("../../src/runtime/agent-loop.mts");
  const { createServer } = await import("node:http");
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      status: "completed",
      output: [
        { type: "message", role: "assistant", content: [{ type: "refusal", refusal: "no" }] },
        { type: "reasoning", summary: [{ type: "summary_text", text: "r".repeat(600) }] },
      ],
      usage: { input_tokens: 800, output_tokens: 0, total_tokens: 800 },
    }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const res = await runAgentLoop({
    config: {
      role: "direct" as const,
      model: "mock",
      endpoint: `http://127.0.0.1:${port}/v1`,
      normalizedEndpoint: `http://127.0.0.1:${port}/v1`,
      apiKey: "",
      apiKeyEnv: "",
      effort: "",
      wire: "responses" as const,
      contextWindow: 16384,
      contextWindowExplicit: true,
      maxOutputTokens: 256,
      tokenBudget: 1000,
      streamOptionsUsage: "off" as const,
    },
    task: "hello",
    cancel: new AbortController().signal,
    redact: (s) => s,
  });
  assert.equal(res.outcome, "TOKEN_BUDGET_EXCEEDED", JSON.stringify(res));
  assert.ok(res.spentTokens > 1000, `expected >1000 spentTokens including trailing reasoning summary, got ${res.spentTokens}`);
});

test("runAgentLoop supports wire='anthropic' for worker tools and direct single-turn", async (t) => {
  const seenPaths: string[] = [];
  let turn = 0;
  const server = http.createServer((req, res) => {
    seenPaths.push(req.url ?? "");
    let body = "";
    req.on("data", (c) => { body += String(c); });
    req.on("end", () => {
      turn += 1;
      res.writeHead(200, { "content-type": "application/json" });
      if (turn === 1) {
        res.end(JSON.stringify({
          id: "msg_1", type: "message", role: "assistant", stop_reason: "tool_use",
          content: [{ type: "tool_use", id: "tu_1", name: "list", input: {} }],
          usage: { input_tokens: 10, output_tokens: 5 },
        }));
      } else {
        res.end(JSON.stringify({
          id: "msg_2", type: "message", role: "assistant", stop_reason: "end_turn",
          content: [{ type: "text", text: "### STATUS\nDONE\n### CHANGES\n- none\n### VERIFICATION\nnot run\n### NOT DONE\nnone\n### RISKS\nnone\n" }],
          usage: { input_tokens: 12, output_tokens: 8 },
        }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const dir = mkdtempSync(join(tmpdir(), "ds-ant-loop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cancel = new AbortController().signal;
  const redact = (s: string) => s;
  const workerRes = await runAgentLoop({
    config: {
      ...baseConfig("worker", `http://127.0.0.1:${port}/v1`, { wire: "anthropic", contextWindow: 200000 }),
    },
    task: "list files",
    hands: { role: "worker", rootDir: dir, cwd: dir, runDir: dir, tmpDir: dir, stateDir: dir, fakeHome: dir, sandbox: "off", cancel, redact },
    cancel,
    redact,
  });
  assert.equal(workerRes.outcome, "CLEAN_RESULT", JSON.stringify(workerRes));
  assert.deepEqual(workerRes.toolsExecuted, ["list"]);
  assert.deepEqual(seenPaths, ["/v1/messages", "/v1/messages"]);

  const directRes = await runAgentLoop({
    config: baseConfig("direct", `http://127.0.0.1:${port}/v1`, { wire: "anthropic", contextWindow: 200000 }),
    task: "hi",
    cancel,
    redact,
  });
  assert.equal(directRes.outcome, "CLEAN_RESULT", JSON.stringify(directRes));
});

test("runAgentLoop keeps tools and sends tool_choice=none on anthropic wrap-up turn after tool calls", async (t) => {
  const bodies: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      bodies.push(JSON.parse(raw) as Record<string, unknown>);
      res.writeHead(200, { "content-type": "application/json" });
      if (bodies.length === 1) {
        res.end(JSON.stringify({
          id: "msg_w1", type: "message", role: "assistant", stop_reason: "tool_use",
          content: [{ type: "tool_use", id: "tu_w1", name: "list", input: { dir: "." } }],
          usage: { input_tokens: 100, output_tokens: 20 },
        }));
      } else {
        res.end(JSON.stringify({
          id: "msg_w2", type: "message", role: "assistant", stop_reason: "end_turn",
          content: [{ type: "text", text: "### STATUS\nDONE\n### CHANGES\n- none\n### VERIFICATION\nnot run\n### NOT DONE\nnone\n### RISKS\nnone\n" }],
          usage: { input_tokens: 120, output_tokens: 25 },
        }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const dir = mkdtempSync(join(tmpdir(), "ds-ant-wrap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cancel = new AbortController().signal;
  const redact = (s: string) => s;
  const res = await runAgentLoop({
    config: baseConfig("worker", `http://127.0.0.1:${port}/v1`, {
      wire: "anthropic",
      contextWindow: 200000,
      maxOutputTokens: 2048,
      tokenBudget: 100_000,
    }),
    maxTurns: 2,
    task: "list files",
    hands: { role: "worker", rootDir: dir, cwd: dir, runDir: dir, tmpDir: dir, stateDir: dir, fakeHome: dir, sandbox: "off", cancel, redact },
    cancel,
    redact,
  });
  assert.equal(res.outcome, "CLEAN_RESULT", JSON.stringify(res));
  assert.equal(bodies.length, 2);
  assert.ok(Array.isArray(bodies[1]!.tools) && bodies[1]!.tools.length > 0);
  assert.deepEqual(bodies[1]!.tool_choice, { type: "none" });
});

test("Anthropic terminal reasons skip protocol retries, failed tool results preserve signed history and fit the window", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ds-terminal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cancel = new AbortController().signal;
  const redact = (s: string) => s;
  const opts = {
    task: "list files", cancel, redact,
    hands: { role: "worker", rootDir: dir, cwd: dir, runDir: dir, tmpDir: dir, stateDir: dir, fakeHome: dir, sandbox: "off", cancel, redact } as const,
    config: baseConfig("worker", "https://relay.example/v1", { wire: "anthropic", contextWindow: 5200, maxOutputTokens: 4000 }),
  };
  const blocks = [{ type: "thinking", thinking: "hidden", signature: "signature" },
    { type: "tool_use", name: "list", id: "t", input: { unexpected: true } }];
  const responses = [
    { stop_reason: "refusal", content: [] },
    { stop_reason: "model_context_window_exceeded", content: [] },
    { stop_reason: "tool_use", content: blocks },
    { stop_reason: "refusal", content: [] },
  ];
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    requests.push(String(init.body));
    return Response.json({ role: "assistant", ...responses.shift() });
  });
  for (const expected of [/refusal/, /model_context_window_exceeded/]) {
    const result = await runAgentLoop(opts);
    assert.equal(result.turns, 1);
    assert.match(result.errors.join(" "), expected);
  }
  const result = await runAgentLoop({ ...opts, maxTurns: 2 });
  assert.equal(result.turns, 2);
  assert.equal(result.toolCallsExecuted, 0);
  const body = JSON.parse(requests[3]!);
  assert.deepEqual(body.messages[1].content, blocks);
  assert.equal(body.messages[2].content[0].is_error, true);
  assert.deepEqual(body.tool_choice, { type: "none" });
  assert.ok(estimateTokens(JSON.stringify(body.messages)) + estimateTokens(body.system) +
    estimateTokens(JSON.stringify(body.tools)) + body.max_tokens <= 5200);
});

test("DeepSeek tool turns replay only reasoning_content", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ds-replay-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cancel = new AbortController().signal;
  const redact = (s: string) => s;
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    requests.push(String(init.body));
    return Response.json({ choices: [requests.length === 1
      ? { finish_reason: "tool_calls", message: { role: "assistant", content: null, reasoning_content: "private",
        tool_calls: [{ id: "t", type: "function", function: { name: "list", arguments: "{}" } }] } }
      : { finish_reason: "stop", message: { role: "assistant", content: "### STATUS\nDONE\n### CHANGES\nnone\n### VERIFICATION\nnone\n### NOT DONE\nnone\n### RISKS\nnone" } }] });
  });
  const result = await runAgentLoop({
    config: baseConfig("worker", "https://api.deepseek.com/v1", { model: "deepseek-v4-pro" }),
    task: "list files", cancel, redact,
    hands: { role: "worker", rootDir: dir, cwd: dir, runDir: dir, tmpDir: dir, stateDir: dir, fakeHome: dir, sandbox: "off", cancel, redact },
  });
  assert.equal(result.outcome, "CLEAN_RESULT");
  assert.equal(JSON.parse(requests[1]!).messages[2].reasoning_content, "private");
  assert.doesNotMatch(result.finalText, /private/);
});

test("single-turn protocol errors charge the negotiated Anthropic output cap", async (t) => {
  let cap = 256;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) =>
    JSON.parse(String(init.body)).max_tokens > cap
      ? new Response("max_tokens must be <= " + cap, { status: 400 })
      : new Response("{", { headers: { "content-type": "application/json" } }));
  const run = () => runAgentLoop({
    config: baseConfig("direct", "https://relay.example/v1", { wire: "anthropic" }),
    task: "hello", cancel: new AbortController().signal, redact: (s) => s,
  });
  const first = await run();
  assert.match(first.errors.join(" "), /malformed JSON/);
  cap = 512;
  assert.equal((await run()).spentTokens - first.spentTokens, 256);
});
