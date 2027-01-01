import "./isolated-env.mts";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  callAnthropicMessages, callChatCompletions, parseAnthropicMessageJson,
  parseAnthropicSseStream, probeModels, ProtocolError,
} from "../../src/http/http-client.mts";
import { convertMessagesToAnthropic } from "../../src/http/http-client-anthropic-codec.mts";
import { parseAnthropicMaxTokensCapError, isAnthropicEffortUnsupportedError } from "../../src/http/http-client-parameters.mts";

const begin = { type: "message_start" };
const tool = { type: "tool_use", id: "t", name: "list", input: {} };
const start = (content_block: unknown, index = 0) => ({ type: "content_block_start", content_block, index });
const stop = (index = 0) => ({ type: "content_block_stop", index });
const delta = (delta: unknown, index = 0) => ({ type: "content_block_delta", index, delta });
const end = [{ type: "message_delta", delta: { stop_reason: "tool_use" } }, { type: "message_stop" }];
const args = delta({ type: "input_json_delta", partial_json: '{"dir":"."}' });
const stream = (events: unknown[], linger = false) => new ReadableStream<Uint8Array>({
  start(controller) {
    controller.enqueue(Buffer.from(events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join("")));
    if (!linger) controller.close();
  },
  cancel: () => new Promise<void>(() => {}),
});

test("Anthropic block lifecycle, input presence, event and UTF-8 argument limits", async () => {
  const missing = { ...tool, input: undefined };
  for (const input of [null, undefined, []]) {
    assert.throws(() => parseAnthropicMessageJson({ role: "assistant", content: [{ ...tool, input }], stop_reason: "tool_use" }), ProtocolError);
  }
  for (const frames of [
    [start(tool)], [begin, begin], [begin, args], [begin, stop()], [begin, start(tool), stop(), args],
    [begin, start(tool), delta({ type: "text_delta", text: "x" }), stop()],
    [begin, start(missing), stop()], [begin, start(tool)], [begin, start(tool), stop(), stop()],
    [begin, start(tool), delta({ type: "input_json_delta", partial_json: "null" }), stop()],
  ]) {
    const body = stream([...frames, ...end]);
    await assert.rejects(parseAnthropicSseStream(body), ProtocolError);
    assert.equal(body.locked, false);
  }
  const valid = [begin, start(tool), stop(), ...end];
  await assert.rejects(parseAnthropicSseStream(stream(valid), { maxArgsBytes: 1 }), /exceeded 1 bytes/);
  await assert.rejects(parseAnthropicSseStream(stream([{ type: "ping" }, ...valid]), { maxEvents: 5 }), /max events/);
  const body = stream([begin, start(missing), args, stop(), ...end], true);
  const result = await parseAnthropicSseStream(body);
  assert.equal(result.toolCalls[0]?.function.arguments, '{"dir":"."}');
  assert.equal(body.locked, false);
});

test("signed thinking, redaction and interleaved blocks survive SSE and JSON replay", async () => {
  const blocks = [
    { type: "thinking", thinking: "hidden", signature: "sig" },
    { type: "redacted_thinking", data: "opaque" },
    { type: "text", text: "before" }, tool, { type: "text", text: "after" },
  ];
  const sse = await parseAnthropicSseStream(stream([
    begin, start({ type: "thinking", thinking: "" }), delta({ type: "thinking_delta", thinking: "hidden" }),
    delta({ type: "signature_delta", signature: "s" }), delta({ type: "signature_delta", signature: "ig" }), stop(),
    ...blocks.slice(1).flatMap((b, i) => [start(b, i + 1), stop(i + 1)]), ...end,
  ]));
  const json = parseAnthropicMessageJson({ role: "assistant", content: blocks, stop_reason: "tool_use" });
  for (const result of [json, sse]) {
    assert.equal(result.content, "beforeafter");
    const converted = convertMessagesToAnthropic([{ role: "assistant", content: result.content, anthropicContent: result.anthropicContent }]);
    assert.deepEqual(converted.messages[0]?.content, blocks);
  }
});

test("Anthropic only negotiates explicit output bounds and unsupported effort", () => {
  for (const [message, expected] of [
    ["max_tokens: 65536 > 64,000", 64000], ["max_tokens must be < 8192", 8191],
    ["max_tokens must be > 1024", null], ["max_tokens must be less than or equal to 8192", 8192],
    ["input + max_tokens: 65536 > 8192 context window", null],
  ] as const) assert.equal(parseAnthropicMaxTokensCapError(400, message, 65536), expected, message);
  assert.ok(isAnthropicEffortUnsupportedError(400, "This model does not support effort."));
  assert.ok(isAnthropicEffortUnsupportedError(400, "This model doesn't support effort."));
  assert.ok(!isAnthropicEffortUnsupportedError(400, "This model doesn't support effort-level."));
  assert.ok(!isAnthropicEffortUnsupportedError(400, "This model does not support best-effort."));
});

test("negotiated cap persists across turns but respects smaller budgets", async (t) => {
  const seen: number[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const cap = JSON.parse(String(init.body)).max_tokens;
    seen.push(cap);
    return cap > 900 ? Response.json({ error: { message: "max_tokens must be <= 900" } }, { status: 400 })
      : Response.json({ role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" });
  });
  const opts = { endpoint: "https://relay.example/v1", model: "claude", messages: [], maxOutputTokens: 1024 };
  const first = await callAnthropicMessages(opts);
  assert.equal(first.appliedMaxTokens, 900);
  await callAnthropicMessages({ ...opts, negotiated: first.negotiated });
  await callAnthropicMessages({ ...opts, negotiated: first.negotiated, maxOutputTokens: 64 });
  assert.deepEqual(seen, [1024, 900, 900, 64]);
});

test("Anthropic model pages retain limit and metadata, stop at repeated cursors", async (t) => {
  const urls: URL[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    urls.push(new URL(url));
    return Response.json({ data: [{ id: "m" + urls.length, max_input_tokens: 123456 }], has_more: true, last_id: "first" });
  });
  const result = await probeModels({ endpoint: "https://relay.example/v1?limit=1", wire: "anthropic" });
  assert.deepEqual(result.models, ["m1", "m2"]);
  assert.equal(result.modelContexts.m2, 123456);
  assert.equal(urls[1]?.searchParams.get("limit"), "1");
  assert.equal(urls[1]?.searchParams.get("after_id"), "first");
  assert.equal(result.incomplete, true);
});

test("Chat honors none and omits replay fields on loopback", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    assert.equal(body.tool_choice, "none");
    assert.doesNotMatch(String(init.body), /anthropicContent|deepSeekReasoning|reasoning_content|isError|secret/);
    return Response.json({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
  });
  await callChatCompletions({
    endpoint: "http://127.0.0.1/v1", model: "deepseek-v4-pro", toolChoice: "none",
    tools: [{ type: "function", function: { name: "list", description: "", parameters: {} } }],
    messages: [{ role: "assistant", content: null, anthropicContent: [tool], deepSeekReasoning: "secret",
      tool_calls: [{ index: 0, id: "t", type: "function", function: { name: "list", arguments: "{}" } }] },
      { role: "tool", content: "failed", tool_call_id: "t", isError: true }],
  });
});

test("Anthropic rejects malformed initial block fields and missing final text", async () => {
  const finish = [{ type: "message_delta", delta: { stop_reason: "end_turn" } }, { type: "message_stop" }];
  for (const block of [
    { type: "text", text: 123 }, { type: "text", text: "ok", citations: "bad" },
    { type: "thinking", thinking: null }, { type: "thinking", signature: [] }, { type: "text" },
  ]) {
    await assert.rejects(parseAnthropicSseStream(stream([begin, start(block), stop(), ...finish])), ProtocolError);
  }
});

test("empty Anthropic input chunks preserve initial input validation", async () => {
  const empty = delta({ type: "input_json_delta", partial_json: "" });
  const parse = (input: unknown) => parseAnthropicSseStream(stream([begin, start({ ...tool, input }), empty, stop(), ...end]));
  assert.equal((await parse({})).toolCalls[0]?.function.arguments, "{}");
  await assert.rejects(parse(undefined), ProtocolError);
  await assert.rejects(parse({ dir: "." }), /conflicting tool inputs/);
});

test("Anthropic keeps first context and earlier pages after a failed continuation", async (t) => {
  let page = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++page === 3) return new Response("unavailable", { status: 503 });
    return Response.json({ data: [{ id: "shared", max_input_tokens: page * 16384 }, { id: "m" + page }],
      has_more: true, last_id: "m" + page });
  });
  const result = await probeModels({ endpoint: "https://relay.example/v1", wire: "anthropic" });
  assert.ok(result.ok && result.incomplete);
  assert.match(result.warning ?? "", /Incomplete/);
  assert.deepEqual(result.models, ["shared", "m1", "m2"]);
  assert.equal(result.modelContexts.shared, 16384);
});

test("parseAnthropicMessageJson honors custom maxArgsBytes", () => {
  const body = {
    role: "assistant",
    stop_reason: "tool_use",
    content: [{ type: "tool_use", id: "tu_1", name: "write", input: { p: "x".repeat(40) } }],
  };
  assert.throws(
    () => parseAnthropicMessageJson(body, (s) => s, 20),
    (err: unknown) => err instanceof ProtocolError && /exceeded 20 bytes/.test(err.message),
  );
  assert.equal(parseAnthropicMessageJson(body, (s) => s, 100).toolCalls.length, 1);
});
