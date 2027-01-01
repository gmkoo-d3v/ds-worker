import "../isolated-env.mts";
import { runAgentLoop } from "../../../src/runtime/agent-loop.mts";
import { executeFileTool, TOOL_NAMES_WORKER, validateToolCallArgs } from "../../../src/tools/tools.mts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { test } from "node:test";
import fc from "fast-check";
import {
  buildRedactor, ConfigError, evaluateVerifyNetworkPolicy, readConfigSnapshot,
  redactJsonValue, resolveRoleConfig, V3_ROLES,
} from "../../../src/config/config.mts";
import { parseChatSseStream, ProtocolError } from "../../../src/http/http-client.mts";
import { runSetup } from "../../../src/setup/setup.mts";

const runs = { numRuns: 64, seed: 0x342 };
const scratch = () => realpathSync.native(mkdtempSync(join(process.env.HOME!, "property-")));
const sink = new Writable({ write(_data, _encoding, done) { done(); } });

for (const blank of ["API_KEY", "API_KEY_ENV"]) {
  test(`setup: explicit empty ${blank} survives rebinding without its old counterpart`, async () => {
    const file = join(scratch(), "config");
    await fc.assert(fc.asyncProperty(fc.constantFrom(...V3_ROLES), fc.boolean(), async (role, viaRole) => {
      const prefix = `DS_${role.toUpperCase()}_`;
      const stale = blank === "API_KEY" ? "API_KEY_ENV" : "API_KEY";
      const old = viaRole ? `${prefix}ENDPOINT=https://old.test\n` : "";
      writeFileSync(file, `DS_ENDPOINT=https://old.test\n${old}${prefix}${stale}=PREVIOUS\n`, { mode: 0o600 });
      const code = await runSetup([
        "--config", file, "--non-interactive", "--no-doctor", "--endpoint", "https://new.test",
        "--api-key-env", "NEW", "--set", `${prefix}${blank}=`,
        ...(viaRole ? ["--set", `${prefix}ENDPOINT=https://new.test`] : []),
      ], { stdout: sink, stderr: sink });
      assert.equal(code, 0);
      const snapshot = readConfigSnapshot(file);
      assert.equal(snapshot.entries.get(prefix + blank), "");
      assert.equal(snapshot.presentKeys.has(prefix + stale), false);
      const env = { PREVIOUS: "old-key", NEW: "new-key" };
      assert.equal(resolveRoleConfig(role, snapshot, {}, env).apiKey, "");
      assert.equal(resolveRoleConfig(role === "worker" ? "critic" : "worker", snapshot, {}, env).apiKey, "new-key");
    }), runs);
  });
}

test("a cached loopback grant is invalidated by any stat identity change", { skip: process.platform === "win32" }, () => {
  const trustedHome = scratch();
  const trustedPath = join(trustedHome, "config");
  writeFileSync(trustedPath, "DS_VERIFY_NETWORK=none\n", { mode: 0o600 });
  const activeSnapshot = readConfigSnapshot(trustedPath);
  activeSnapshot.entries.set("DS_VERIFY_NETWORK", "loopback");
  const stat = activeSnapshot.stat!;
  const fields = ["dev", "ino", "uid", "mode", "size", "mtimeMs", "ctimeMs"] as const;
  fc.assert(fc.property(fc.constantFrom(...fields), fc.integer({ min: 1, max: 64 }), (field, offset) => {
    const original = stat[field];
    stat[field] += offset;
    try {
      const policy = evaluateVerifyNetworkPolicy({ trustedHome, trustedPath, activePath: trustedPath, activeSnapshot });
      assert.equal(policy.error, null);
      assert.equal(policy.value, "none", field);
    } finally {
      stat[field] = original;
    }
  }), runs);
});

test("explicit trustedHome excludes .pi and its canonical aliases", { skip: process.platform === "win32" }, () => {
  const trustedHome = scratch();
  const dir = join(trustedHome, "dir");
  mkdirSync(dir);
  symlinkSync(dir, join(trustedHome, ".pi"));
  fc.assert(fc.property(fc.boolean(), fc.nat(20), (alias, n) => {
    const trustedPath = join(trustedHome, alias ? ".pi" : "dir", `config-${n}`);
    writeFileSync(trustedPath, "DS_VERIFY_NETWORK=loopback\n", { mode: 0o600 });
    const policy = evaluateVerifyNetworkPolicy({ trustedHome, trustedPath, activePath: trustedPath });
    assert.match(policy.error ?? "", /overlaps ~\/.pi/);
    assert.equal(policy.value, "none");
  }), runs);
});

function stream(text: string, widths: readonly number[]) {
  const bytes = Buffer.from(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let at = 0, i = 0; at < bytes.length; i++) {
        const width = widths[i % widths.length]!;
        controller.enqueue(bytes.subarray(at, at + width));
        at += width;
      }
      controller.close();
    },
  });
}

const widths = fc.oneof(fc.constant([1]), fc.array(fc.integer({ min: 1, max: 79 }), { minLength: 1, maxLength: 16 }));
const frame = (obj: unknown) => `data: ${JSON.stringify(obj)}\r\n\r\n`;
const done = "data: [DONE]\r\n\r\n";
const choice = (delta: object, finish_reason: string | null = null) => frame({ choices: [{ delta, finish_reason }] });

for (const event of ["", "event: error\r\n"]) {
  test(`SSE ${event.trim() || "in-band"} errors preserve their own usage`, async () => {
    await fc.assert(fc.asyncProperty(widths, fc.integer({ min: 2, max: 99999 }), async (chunks, total_tokens) => {
      const data = frame({ choices: [], usage: { total_tokens: 1 } }) + event
        + frame({ error: { message: "실패 secret" }, usage: { total_tokens } });
      await assert.rejects(parseChatSseStream(stream(data, chunks), { redact: buildRedactor(["secret"]) }), (err) => {
        assert.ok(err instanceof ProtocolError);
        assert.doesNotMatch(err.message, /secret/);
        assert.deepEqual(err.usage, { total_tokens });
        return true;
      });
    }), runs);
  });
}

test("SSE named error events with plain text, JSON primitive, or [DONE] redact secrets and preserve prior usage", async () => {
  const payloadArb = fc.constantFrom(
    "upstream timeout secret",
    '"rate limit secret"',
    "[DONE]",
  );
  await fc.assert(fc.asyncProperty(widths, payloadArb, fc.integer({ min: 2, max: 99999 }), async (chunks, payload, total_tokens) => {
    const data = frame({ choices: [], usage: { total_tokens } })
      + `event: error\r\ndata: ${payload}\r\n\r\n`;
    await assert.rejects(parseChatSseStream(stream(data, chunks), { redact: buildRedactor(["secret"]) }), (err) => {
      assert.ok(err instanceof ProtocolError);
      assert.match(err.message, /^SSE error event:/);
      assert.doesNotMatch(err.message, /secret/);
      assert.deepEqual(err.usage, { total_tokens });
      return true;
    });
  }), runs);
});

test("result paths survive common-token redaction only at exact schema paths, never nested or in arrays", () => {
  const topPaths = ["patch", "raw_log", "stderr_log", "run", "work_dir", "target"];
  const allNames = [...topPaths, "log", "diff_path", "summary", "error", "message"];
  fc.assert(fc.property(fc.constantFrom("worker", "patch", "log", "state"), fc.string(), (secret, suffix) => {
    const value = `/state/worker/log/change.patch/${suffix}`;
    const entries = (keys: string[], s: string) => Object.fromEntries(keys.map((k) => [k, s]));
    const redact = buildRedactor([secret]);
    const input = {
      ...entries(topPaths, value),
      verify: { log: value, command: value },
      verify_changes: { state: "ok", diff_path: value, paths: [value], ignored: [value] },
      changed_files: [value],
      details: { ...entries(allNames, value), paths: [value] },
      nested: [entries(allNames, value)],
    };
    const defaultOut = redactJsonValue(input, redact);
    assert.deepEqual(defaultOut, {
      ...entries(topPaths, value),
      verify: { log: value, command: redact(value) },
      verify_changes: { state: "ok", diff_path: value, paths: [redact(value)], ignored: [redact(value)] },
      changed_files: [redact(value)],
      details: { ...entries(allNames, redact(value)), paths: [redact(value)] },
      nested: [entries(allNames, redact(value))],
    });
    const applyOut = redactJsonValue(input, redact, { preserveApplyPaths: true });
    assert.deepEqual(applyOut, {
      ...entries(topPaths, value),
      verify: { log: value, command: redact(value) },
      verify_changes: { state: "ok", diff_path: value, paths: [value], ignored: [value] },
      changed_files: [value],
      details: { ...entries(allNames, redact(value)), paths: [redact(value)] },
      nested: [entries(allNames, redact(value))],
    });
    const adversarial = {
      "verify.log": value,
      "verify_changes.state": value,
      "verify_changes.diff_path": value,
      "verify_changes.paths": [value],
      "verify_changes.ignored": [value],
      "": { patch: value, verify: { log: value } },
      arr: [{ patch: value, verify: { log: value }, "": { patch: value } }],
    };
    const adversarialRedacted = {
      "verify.log": redact(value),
      "verify_changes.state": redact(value),
      "verify_changes.diff_path": redact(value),
      "verify_changes.paths": [redact(value)],
      "verify_changes.ignored": [redact(value)],
      "": { patch: redact(value), verify: { log: redact(value) } },
      arr: [{ patch: redact(value), verify: { log: redact(value) }, "": { patch: redact(value) } }],
    };
    assert.deepEqual(redactJsonValue(adversarial, redact), adversarialRedacted);
    assert.deepEqual(redactJsonValue(adversarial, redact, { preserveApplyPaths: true }), adversarialRedacted);
    assert.ok(!redact(value).includes(secret));
  }), runs);
});

test("five layers bind credentials to the last uninterrupted endpoint, including blank clears", () => {
  const endpoints = ["https://a.test/v1", "https://A.test:443/v1/", "https://b.test/v1", "https://a.test/v2"];
  const endpoint = fc.constantFrom(undefined, ...endpoints);
  const origin = (url: string | undefined) => url === endpoints[1] ? endpoints[0] : url;
  const layer = fc.record({ url: endpoint, auth: fc.constantFrom("absent", "direct", "ref", "blank") });
  const empty = readConfigSnapshot(join(scratch(), "missing"));
  fc.assert(fc.property(fc.constantFrom(...V3_ROLES), fc.tuple(layer, layer, layer, layer), endpoint,
    fc.constantFrom(undefined, "", "CLI"), (role, layers, cliUrl, cliRef) => {
      const file: Record<string, string> = {};
      const env: Record<string, string> = { CLI: "cli" };
      const urls: (string | undefined)[] = [];
      const keys: (string | undefined)[] = [];
      for (const [i, { url, auth }] of layers.entries()) {
        const prefix = i < 2 ? "DS_" : "DS_" + role.toUpperCase() + "_";
        const map = i % 2 ? env : file;
        if (url) map[prefix + "ENDPOINT"] = url;
        const ref = "AUTH_" + i;
        if (auth === "direct") map[prefix + "API_KEY"] = ref;
        if (auth === "ref" || auth === "blank") map[prefix + "API_KEY_ENV"] = auth === "blank" ? "" : ref;
        env[ref] = ref;
        urls.push(url ?? urls.at(-1));
        keys.push(auth === "absent" ? undefined : auth === "blank" ? "" : ref);
      }
      urls.push(cliUrl ?? urls.at(-1));
      keys.push(cliRef === "CLI" ? "cli" : cliRef);
      // Search backwards only as far as the last destination change. A role
      // without its own URL was bound in the file, before environment overrides.
      let expected = "";
      for (let i = 4; i >= 0 && origin(urls[i]) === origin(urls[4]); --i) {
        if (i === 2 && !layers[2].url && origin(urls[0]) !== origin(urls[1])) continue;
        if (keys[i] !== undefined) { expected = keys[i]!; break; }
      }
      const snapshot = { ...empty, entries: new Map(Object.entries(file)), presentKeys: new Set(Object.keys(file)) };
      const result = resolveRoleConfig(role, snapshot, { endpoint: cliUrl, apiKeyEnv: cliRef }, env);
      assert.equal(result.endpoint, urls[4] ?? "");
      assert.equal(result.apiKey, expected);
    }), runs);
});

test("a malformed base file URL cannot transfer secrets to a replacement environment URL", () => {
  const snapshot = readConfigSnapshot(join(scratch(), "missing"));
  fc.assert(fc.property(fc.constantFrom(...V3_ROLES), fc.constantFrom("bad", "file:///x", "https://", "http://x:0"),
    fc.nat(1000), (role, bad, id) => {
      const entries = new Map([["DS_ENDPOINT", bad], ["DS_API_KEY", "base"], ["DS_" + role.toUpperCase() + "_API_KEY", "role"]]);
      const file = { ...snapshot, entries, presentKeys: new Set(entries.keys()) };
      const env = { DS_ENDPOINT: "https://host.test/" + id };
      assert.throws(() => resolveRoleConfig(role, file, {}, {}), ConfigError);
      assert.throws(() => resolveRoleConfig(role, file, { endpoint: bad }, env), ConfigError);
      assert.equal(resolveRoleConfig(role, file, {}, env).apiKey, "");
    }), runs);
});

test("UTF-8 content and trailing usage survive arbitrary byte splits, bad counts are ignored", async () => {
  await fc.assert(fc.asyncProperty(widths, fc.string(), fc.constantFrom(NaN, -1, -1e100, "NaN", null),
    fc.constantFrom(1, 1234, Number.MAX_SAFE_INTEGER), async (chunks, text, invalid, total_tokens) => {
      const content = "가😃" + text;
      const data = choice({ role: "assistant", content }) + choice({}, "stop")
        + frame({ choices: [], usage: { total_tokens, prompt_tokens: invalid, completion_tokens: invalid } }) + done;
      const reply = await parseChatSseStream(stream(data, chunks));
      assert.equal(reply.content, content);
      assert.deepEqual(reply.usage, { total_tokens });
    }), runs);
});

test("invalid SSE sequences never yield a successful answer", async () => {
  const stop = choice({ content: "ok" }, "stop");
  const broken = fc.constantFrom(
    "data: {oops\n\n" + stop + done, choice({ role: "user" }, "stop") + done,
    'data: {"usage":{"total_tokens":NaN}}\n\n' + stop + done,
    stop + choice({ content: "late" }) + done, stop + choice({ reasoning: "late" }) + done,
    stop + choice({ tool_calls: [{ index: 0 }] }) + done, stop + choice({}, "tool_calls") + done,
    stop + done + done, stop, choice({ content: "no finish" }) + done,
    choice({ content: { text: "wrong shape" } }) + stop + done,
  );
  await fc.assert(fc.asyncProperty(widths, broken, async (chunks, data) => {
    await assert.rejects(parseChatSseStream(stream(data, chunks)), ProtocolError);
  }), runs);
});

test("line limits count payload bytes consistently when CRLF is split", async () => {
  await fc.assert(fc.asyncProperty(fc.string(), async (suffix) => {
    const line = choice({ content: "界" + suffix }, "stop");
    const maxLineBytes = Buffer.byteLength(line.trimEnd());
    const opts = { maxLineBytes };
    const expected = await parseChatSseStream(stream(line + done, [1024]), opts);
    assert.deepEqual(await parseChatSseStream(stream(line + done, [maxLineBytes + 1]), opts), expected);
    await assert.rejects(parseChatSseStream(stream(line + done, [1]), { maxLineBytes: maxLineBytes - 1 }), ProtocolError);
  }), runs);
});

test("all seven tools reject malformed arguments and file operations cannot escape the root", { skip: process.platform === "win32" }, () => {
  const root = scratch();
  const ctx = { rootDir: root, cwd: root, role: "worker" as const, rejectHardlinks: true };
  symlinkSync("..", join(root, "outside"));
  const args = {
    read: { path: "file" }, grep: { pattern: "word" }, glob: { pattern: "*" }, list: {},
    edit: { path: "file", oldText: "x", newText: "y" }, write: { path: "file", content: "x" }, bash: { command: "true" },
  };
  fc.assert(fc.property(fc.constantFrom(...TOOL_NAMES_WORKER), fc.constantFrom(null, [], 0, "", { unknown: true }),
    fc.constantFrom("../", "dir/../../", "outside/", ".git/"), fc.nat(), (name, bad, prefix, id) => {
      assert.equal(validateToolCallArgs("worker", name, args[name]).ok, true);
      assert.equal(validateToolCallArgs("worker", name, bad).ok, false);
      assert.equal(validateToolCallArgs("critic", name, args[name]).ok, false);
      if (name === "bash") return;
      const path = prefix + id;
      const result = executeFileTool(ctx, name, { ...args[name], path });
      assert.equal(result.ok, false, name + " " + path);
      assert.ok(!existsSync(join(root, "..", String(id))));
    }), runs);
});

function agentOptions(root: string) {
  const cancel = new AbortController().signal;
  const redact = buildRedactor([]);
  const config = resolveRoleConfig("worker", readConfigSnapshot(join(root, "absent")),
    { endpoint: "http://localhost/v1", model: "mock" }, {});
  return {
    config, cancel, redact, task: "check",
    hands: { role: "worker" as const, rootDir: root, cwd: root, runDir: root, tmpDir: root,
      stateDir: root, fakeHome: root, sandbox: "off" as const, cancel, redact },
  };
}

const call = (id: string, name: string, args: string) => ({ id, function: { name, arguments: args } });
const write = call("write", "write", '{"path":"dependent","content":"bad"}');
const toolsReply = (tool_calls: unknown[], total_tokens = 12) => Response.json({
  choices: [{ message: { tool_calls }, finish_reason: "tool_calls" }], usage: { total_tokens },
});

test("invalid batches, turn caps and exhausted budgets prevent every queued mutation", async (t) => {
  const root = scratch();
  let response: () => Response;
  t.mock.method(globalThis, "fetch", async () => response());
  const opts = agentOptions(root);
  await fc.assert(fc.asyncProperty(fc.constantFrom(...TOOL_NAMES_WORKER, "unknown"), fc.integer({ min: 1, max: 6 }),
    fc.constantFrom("{", "null", "[]", '{"other":1}'), fc.boolean(), async (name, maxTurns, args, over) => {
      const overTokens = opts.config.tokenBudget + 1;
      response = () => over ? toolsReply([write], overTokens) : toolsReply([write, call("invalid", name, args)]);
      const res = await runAgentLoop({ ...opts, maxTurns });
      assert.equal(res.outcome, over ? "TOKEN_BUDGET_EXCEEDED" : "MODEL_PROTOCOL_ERROR");
      assert.equal(res.turns, over ? 1 : Math.min(maxTurns + 1, 3));
      assert.equal(res.spentTokens, over ? overTokens : 12 * res.turns);
      assert.equal(res.toolCallsExecuted, 0);
      assert.ok(!existsSync(join(root, "dependent")));
    }), runs);
});

test("successful tools exhaust the turn cap, then wrap-up and recovery stay tool-free", async (t) => {
  const root = scratch();
  const requests: boolean[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    requests.push("tools" in JSON.parse(String(init.body)));
    return toolsReply([call("list", "list", "{}")]);
  });
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 7 }), async (maxTurns) => {
    requests.length = 0;
    const result = await runAgentLoop({ ...agentOptions(root), maxTurns });
    assert.equal(result.outcome, "MODEL_PROTOCOL_ERROR");
    assert.equal(result.toolCallsExecuted, maxTurns - 1);
    assert.deepEqual(requests, [...Array(maxTurns - 1).fill(true), false, false]);
  }), runs);
});

test("a failed mutation marks each dependent tool SKIPPED and preserves call ids", async (t) => {
  const root = scratch();
  let calls: ReturnType<typeof call>[];
  let hits = 0;
  let replies: { tool_call_id: string; content: string }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (++hits === 1) return toolsReply(calls);
    replies = JSON.parse(String(init.body)).messages.slice(-calls.length);
    const content = "### STATUS\nDONE\n### CHANGES\n### VERIFICATION\n### NOT DONE\n### RISKS";
    return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
  });
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 7 }), fc.boolean(), async (count, edit) => {
    hits = 0;
    calls = [edit ? call("bad", "edit", '{"path":"missing","oldText":"a","newText":"b"}')
      : call("bad", "write", '{"path":"../escape","content":"bad"}'),
      ...Array.from({ length: count }, (_, i) => ({ ...write, id: "later-" + i }))];
    const res = await runAgentLoop(agentOptions(root));
    assert.equal(res.outcome, "CLEAN_RESULT");
    assert.equal(res.toolCallsExecuted, 1);
    assert.deepEqual(replies.map((r) => r.tool_call_id), calls.map((c) => c.id));
    assert.ok(replies.slice(1).every((r) => r.content === "SKIPPED"));
    assert.ok(!existsSync(join(root, "dependent")));
    assert.ok(!existsSync(join(root, "../escape")));
  }), runs);
});

test("oversized usage cannot overflow spentTokens to JSON null", async (t) => {
  const opts = agentOptions(scratch());
  let amount = 0;
  t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: amount, completion_tokens: amount },
  }));
  await fc.assert(fc.asyncProperty(fc.double({ min: 1e308, max: Number.MAX_VALUE, noNaN: true }), async (value) => {
    amount = value;
    const res = await runAgentLoop(opts);
    assert.equal(res.outcome, "TOKEN_BUDGET_EXCEEDED");
    assert.ok(Number.isFinite(res.spentTokens));
  }), runs);
});
