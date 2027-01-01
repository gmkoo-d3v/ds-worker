import "./isolated-env.mts";
import { targetsDeepSeek } from "../../src/http/http-client-chat.mts";
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  HttpClientError,
  MAX_PROBE_ALIASES_PER_MODEL,
  MAX_PROBE_MODELS,
  MAX_PROBE_MODEL_ID_CHARS,
  ProtocolError,
  callAnthropicMessages,
  callChatCompletions,
  callResponses,
  describeV3Endpoint,
  isLoopbackHost,
  mergeUsage,
  parseAnthropicMessageJson,
  parseAnthropicSseStream,
  parseChatSseStream,
  parseResponsesBody,
  probeModels,
  validateV3Endpoint,
} from "../../src/http/http-client.mts";
import { convertMessagesToAnthropic } from "../../src/http/http-client-anthropic-codec.mts";
import { callAnthropicMessages as callAnthropicWithTransport } from "../../src/http/http-client-anthropic.mts";

const REL_FIXTURES_DIR = fileURLToPath(new URL("../../../../../tools/p0-spikes/fixtures", import.meta.url));
const FIXTURES_DIR = [
  REL_FIXTURES_DIR,
  resolve(process.cwd(), "tools/p0-spikes/fixtures"),
  resolve(process.cwd(), "ds-worker/tools/p0-spikes/fixtures"),
].find((dir) => existsSync(dir)) ?? REL_FIXTURES_DIR;

function splitSseFixture(rawText: string): Array<{ header: string; sse: string }> {
  const steps: Array<{ header: string; sse: string }> = [];
  let header = "";
  let lines: string[] = [];
  for (const line of rawText.split(/\r?\n/)) {
    if (/^: === .* ===$/.test(line)) {
      if (header !== "" && lines.length > 0) steps.push({ header, sse: `${lines.join("\n")}\n` });
      header = line;
      lines = [];
    } else if (header !== "") {
      lines.push(line);
    }
  }
  if (header !== "" && lines.length > 0) steps.push({ header, sse: `${lines.join("\n")}\n` });
  return steps;
}

function chunkedReadable(buf: Buffer, chunkSize: number): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < buf.length; i += chunkSize) {
        controller.enqueue(buf.subarray(i, i + chunkSize));
      }
      controller.close();
    },
  });
}

test("endpoint guards enforce loopback, forbid userinfo, non-loopback http+key, and sensitive query keys", () => {
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("127.0.0.42"), true);
  assert.equal(isLoopbackHost("[::1]"), true);
  assert.equal(isLoopbackHost("127.999.0.1"), false);
  assert.equal(isLoopbackHost("10.0.0.20"), false);

  const ok = validateV3Endpoint("http://127.0.0.1:8888/v1", true);
  assert.equal(describeV3Endpoint(ok), "http (loopback, port 8888)");

  assert.throws(() => validateV3Endpoint("http://10.0.0.20:8000/v1", true), HttpClientError);
  assert.throws(() => validateV3Endpoint("https://user:pass@api.example.com/v1", true), HttpClientError);
  assert.throws(() => validateV3Endpoint("https://api.example.com/v1?api_key=sekret", false), HttpClientError);
  assert.throws(() => validateV3Endpoint("https://api.example.com/v1?token=sekret", false), HttpClientError);
  assert.throws(() => validateV3Endpoint("ftp://api.example.com/v1", false), HttpClientError);
});

test("validateV3Endpoint rejects sensitive query parameter names and allows benign lookalikes", () => {
  const rejected = [
    "api_key", "api-key", "apikey", "key", "token", "access_token", "access-token",
    "x-api-key", "authorization", "auth", "password", "credential", "secret", "sig",
    "client_secret", "app_key", "apiToken", "x_api_key", "auth_token", "passwd", "pwd",
    "signature", "api_token", "access_key", "private_key", "secret_key", "session_token",
    "refresh_token", "id_token", "subscription_key",
  ];
  for (const key of rejected) {
    assert.throws(() => validateV3Endpoint(`https://api.example.com/v1?${key}=sekret`, false), HttpClientError, key);
  }

  const allowed = [
    "api-version", "max_tokens", "sort_key", "cache_key", "partition_key", "bypass",
    "passthrough", "author", "assign", "design", "signature_version", "signature_alg", "auth_type",
  ];
  for (const key of allowed) {
    const parsed = validateV3Endpoint(`https://api.example.com/v1?${key}=ok`, false);
    assert.equal(describeV3Endpoint(parsed), "https (remote, port 443)");
    assert.equal(parsed.url.searchParams.get(key), "ok");
  }
});

test("parseChatSseStream replays P0 S1 fixtures at 1-byte UTF-8 chunks and separates reasoning", async () => {
  for (const name of ["local-sse-tool-loop.sse", "local-sse-recovery.sse"]) {
    const raw = readFileSync(join(FIXTURES_DIR, name), "utf8");
    const steps = splitSseFixture(raw);
    assert.ok(steps.length >= 2, name);
    for (const step of steps) {
      const parsed = await parseChatSseStream(chunkedReadable(Buffer.from(step.sse, "utf8"), 1));
      assert.equal(parsed.sawDone, true);
      assert.ok(parsed.finishReason !== "");
      for (const tc of parsed.toolCalls) {
        const args = JSON.parse(tc.function.arguments);
        assert.equal(typeof args, "object");
        assert.notEqual(args, null);
        assert.equal(Array.isArray(args), false);
      }
    }
  }
});

test("parseChatSseStream fails closed on protocol violations and never extracts <tool_call> from content", async () => {
  const send = (s: string) => parseChatSseStream(chunkedReadable(Buffer.from(s, "utf8"), 1));

  // Valid <tool_call> text in content must NOT become toolCalls
  const leak = await send(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "thought-only", content: '<tool_call>{"name":"bash"}</tool_call>' }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  assert.equal(leak.toolCalls.length, 0);
  assert.equal(leak.reasoning, "thought-only");
  assert.match(leak.content, /<tool_call>/);

  const choice = { index: 0, delta: { content: "partial" }, finish_reason: "stop" };
  for (const choices of [[], [choice, choice], [{ ...choice, index: 1 }],
    ...["length", "content_filter", "unknown", "tool_calls"].map((finish_reason) => [{ ...choice, finish_reason }])]) {
    await assert.rejects(() => send(`data: ${JSON.stringify({ choices })}\n\ndata: [DONE]\n\n`), ProtocolError);
  }

  // Conflicting id at same index
  await assert.rejects(() => send(
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "id1", function: { name: "read", arguments: "{}" } }] } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "id2", function: { arguments: "" } }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`,
  ), ProtocolError);

  // Conflicting name at same index
  await assert.rejects(() => send(
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "id1", function: { name: "read", arguments: "{}" } }] } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "id1", function: { name: "bash", arguments: "" } }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`,
  ), ProtocolError);

  // Negative index
  await assert.rejects(() => send(
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: -1, id: "id1", function: { name: "read", arguments: "{}" } }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`,
  ), ProtocolError);

  // Non-plain-object arguments
  await assert.rejects(() => send(
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "id1", function: { name: "read", arguments: "[]" } }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`,
  ), ProtocolError);

  // finish_reason: "length" with tool call
  await assert.rejects(() => send(
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "id1", function: { name: "read", arguments: "{}" } }] }, finish_reason: "length" }] })}\n\ndata: [DONE]\n\n`,
  ), ProtocolError);

  // Missing [DONE]
  await assert.rejects(() => send(
    `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] })}\n\n`,
  ), ProtocolError);

  // Missing finish_reason
  await assert.rejects(() => send(
    `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\ndata: [DONE]\n\n`,
  ), ProtocolError);

  // In-band JSON error & event: error (including empty data)
  await assert.rejects(() => send(`data: ${JSON.stringify({ error: { message: "boom" } })}\n\n`), ProtocolError);
  await assert.rejects(() => send(`event: error\ndata: {"message":"boom"}\n\n`), ProtocolError);
  await assert.rejects(() => send(`event: error\ndata:\n\n`), ProtocolError);
  await assert.rejects(() => send(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\nevent: error\ndata:\n`), ProtocolError);

  // Conflicting finish_reason and empty finish_reason
  await assert.rejects(() => send(
    `data: ${JSON.stringify({ choices: [{ delta: { content: "a" }, finish_reason: "length" }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: { content: "b" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
  ), ProtocolError);
  await assert.rejects(() => send(
    `data: ${JSON.stringify({ choices: [{ delta: { content: "a" }, finish_reason: "" }] })}\n\ndata: [DONE]\n\n`,
  ), ProtocolError);

  // Invalid UTF-8
  await assert.rejects(() => parseChatSseStream(chunkedReadable(Buffer.from([0xff, 0xfe, 0x0a]), 1)), ProtocolError);
});

test("callChatCompletions handles fallback, direct 200 JSON, stream_options, idle keepalive, redirects, and redaction", async () => {
  let reqCount = 0;
  let leakHits = 0;
  const seenBodies: Array<Record<string, unknown>> = [];

  const server = http.createServer((req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "local" }] }));
      return;
    }
    if (req.url === "/v1/leaked") {
      leakHits += 1;
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("LEAKED");
      return;
    }
    if (req.url === "/v1/redirect/chat/completions") {
      res.writeHead(302, { Location: `http://127.0.0.1:${port}/v1/leaked` });
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      reqCount += 1;
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      seenBodies.push(body);

      if (body.model === "no-stream" && body.stream === true) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "streaming is unsupported" } }));
        return;
      }
      if (body.model === "no-stream-501") {
        res.writeHead(501, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "streaming not supported" } }));
        return;
      }
      if (body.model === "effort-400") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "unknown reasoning_effort value" } }));
        return;
      }
      if (body.model === "no-usage" && body.stream_options !== undefined) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "stream_options not supported" } }));
        return;
      }
      if (body.model === "upstream-effort-400") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "upstream error: invalid reasoning_effort" } }));
        return;
      }
      if (body.model === "stream-err-upstream-400") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "stream error: upstream disabled" } }));
        return;
      }
      if (body.model === "echoed-stream-options-400") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "invalid reasoning_effort" }, request: { stream_options: { include_usage: true } } }));
        return;
      }
      if (body.model === "invalid-max" || body.model === "invalid-usage") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: body.model === "invalid-max" ? "invalid max_tokens value" : "invalid stream_options value" } }));
        return;
      }
      if (body.model === "max-tokens-400" && body.max_tokens !== undefined) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Unsupported parameter: 'max_tokens' is not supported; use 'max_completion_tokens'" } }));
        return;
      }
      if (body.model === "max-tokens-422" && body.max_tokens !== undefined) {
        res.writeHead(422, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Unsupported parameter: 'max_tokens' is not supported; use 'max_completion_tokens'" } }));
        return;
      }
      if (body.model === "max-tokens-persist-400") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Unsupported parameter: 'max_tokens' is not supported; use 'max_completion_tokens'" } }));
        return;
      }
      if (body.model === "max-tokens-501") {
        res.writeHead(501, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Unsupported parameter: 'max_tokens' is not supported" } }));
        return;
      }
      if (body.model === "echoed-max-tokens-400") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "unknown reasoning_effort" }, request: { max_tokens: 64 } }));
        return;
      }
      if (body.model === "slow-400") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.write('{"error":{"message":"slow');
        const t = setTimeout(() => {
          if (!res.writableEnded) res.end('"}}');
        }, 500);
        req.on("close", () => clearTimeout(t));
        return;
      }
      if (body.model === "no-usage-422" && body.stream_options !== undefined) {
        res.writeHead(422, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "stream_options is unsupported" } }));
        return;
      }
      if (body.model === "slow-json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write('{"choices":[');
        const t = setTimeout(() => {
          if (!res.writableEnded) res.end(']}');
        }, 500);
        req.on("close", () => clearTimeout(t));
        return;
      }
      if (body.model === "direct-json" || body.stream === false) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          choices: [{ message: { content: "ok-json" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }));
        return;
      }
      if (body.model === "echo-secret-err") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad key super-secret-key/123" } }));
        return;
      }
      if (body.model === "keepalive-only") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const t = setInterval(() => res.write(": keepalive\n\n"), 25);
        req.on("close", () => clearInterval(t));
        return;
      }
      if (body.model === "done-stays-open") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "open-after-done" }, finish_reason: "stop" }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        // Intentionally leave response open without res.end()
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "완료🚀" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}/v1`;
  try {
    // 1. Pre-body 400 stream unsupported -> exactly 1 fallback (2 requests)
    reqCount = 0; seenBodies.length = 0;
    const fb = await callChatCompletions({ endpoint: base, model: "no-stream", messages: [{ role: "user", content: "hi" }] });
    assert.equal(fb.mode, "fallback");
    assert.equal(fb.content, "ok-json");
    assert.equal(reqCount, 2);
    assert.equal("reasoning_effort" in seenBodies[0]!, false);

    // 2. 501 MUST NOT retry
    reqCount = 0;
    await assert.rejects(() => callChatCompletions({ endpoint: base, model: "no-stream-501", messages: [{ role: "user", content: "hi" }] }), HttpClientError);
    assert.equal(reqCount, 1);

    // 3. Effort 400 MUST NOT retry when allowEffortFallback is false
    reqCount = 0;
    await assert.rejects(() => callChatCompletions({ endpoint: base, model: "effort-400", effort: "ultra", allowEffortFallback: false, messages: [{ role: "user", content: "hi" }] }), HttpClientError);
    assert.equal(reqCount, 1);

    // 4. Direct 200 JSON consumed directly with NO duplicate request
    reqCount = 0;
    const dj = await callChatCompletions({ endpoint: base, model: "direct-json", messages: [{ role: "user", content: "hi" }] });
    assert.equal(dj.mode, "json");
    assert.equal(dj.content, "ok-json");
    assert.equal(reqCount, 1);

    // 5. stream_options auto negotiation retries once without stream_options
    reqCount = 0; seenBodies.length = 0;
    const nu = await callChatCompletions({ endpoint: base, model: "no-usage", streamOptionsUsage: "auto", messages: [{ role: "user", content: "hi" }] });
    assert.equal(nu.mode, "stream");
    assert.equal(nu.usedStreamOptions, false);
    assert.equal(reqCount, 2);
    assert.ok(seenBodies[0]!.stream_options !== undefined);
    assert.equal(seenBodies[1]!.stream_options, undefined);

    // 5b. stream_options=on fails closed on 422 without retry; upstream effort 400 does NOT retry as stream-unsupported
    reqCount = 0;
    await assert.rejects(() => callChatCompletions({ endpoint: base, model: "no-usage-422", streamOptionsUsage: "on", messages: [{ role: "user", content: "hi" }] }), HttpClientError);
    assert.equal(reqCount, 1);

    reqCount = 0;
    await assert.rejects(() => callChatCompletions({ endpoint: base, model: "upstream-effort-400", effort: "high", allowEffortFallback: false, messages: [{ role: "user", content: "hi" }] }), HttpClientError);
    assert.equal(reqCount, 1);

    reqCount = 0;
    await assert.rejects(() => callChatCompletions({ endpoint: base, model: "stream-err-upstream-400", messages: [{ role: "user", content: "hi" }] }), HttpClientError);
    assert.equal(reqCount, 1);

    reqCount = 0;
    await assert.rejects(() => callChatCompletions({ endpoint: base, model: "echoed-stream-options-400", streamOptionsUsage: "auto", messages: [{ role: "user", content: "hi" }] }), HttpClientError);
    assert.equal(reqCount, 1);

    await assert.rejects(
      () => callChatCompletions({ endpoint: base, model: "slow-400", idleTimeoutMs: 100, messages: [{ role: "user", content: "hi" }] }),
      (err: unknown) => err instanceof HttpClientError && err.abortReason === "idle",
    );

    // 5c. Slow 200 JSON body read aborts with HttpClientError(abortReason: "idle")
    await assert.rejects(
      () => callChatCompletions({ endpoint: base, model: "slow-json", idleTimeoutMs: 100, messages: [{ role: "user", content: "hi" }] }),
      (err: unknown) => err instanceof HttpClientError && err.abortReason === "idle",
    );

    // 6. : keepalive does NOT reset idle timeout
    await assert.rejects(
      () => callChatCompletions({ endpoint: base, model: "keepalive-only", idleTimeoutMs: 120, messages: [{ role: "user", content: "hi" }] }),
      (err: unknown) => err instanceof HttpClientError && err.abortReason === "idle",
    );

    // 6b. Real HTTP SSE stream staying open after [DONE] finalizes immediately without idle timeout
    const openDone = await callChatCompletions({
      endpoint: base,
      model: "done-stays-open",
      idleTimeoutMs: 120,
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(openDone.mode, "stream");
    assert.equal(openDone.content, "open-after-done");
    assert.equal(openDone.finishReason, "stop");
    assert.equal(openDone.sawDone, true);

    // 7. Redirect blocked
    await assert.rejects(() => callChatCompletions({ endpoint: `http://127.0.0.1:${port}/v1/redirect`, model: "m", messages: [{ role: "user", content: "hi" }] }), HttpClientError);
    assert.equal(leakHits, 0);

    // 8. Secret redacted from error message
    await assert.rejects(
      () => callChatCompletions({ endpoint: base, model: "echo-secret-err", apiKey: "super-secret-key/123", messages: [{ role: "user", content: "hi" }] }),
      (err: unknown) => err instanceof HttpClientError && !err.message.includes("super-secret-key/123") && err.message.includes("[REDACTED]"),
    );

    // 9. probeModels
    const pm = await probeModels({ endpoint: base });
    assert.equal(pm.ok, true);
    assert.deepEqual(pm.models, ["local"]);

    // 10. max_tokens -> max_completion_tokens one-time 400 & 422 fallback, stream_options 422 auto fallback & negative guards
    reqCount = 0; seenBodies.length = 0;
    const mt = await callChatCompletions({ endpoint: base, model: "max-tokens-400", maxOutputTokens: 64, messages: [{ role: "user", content: "hi" }] });
    assert.equal(mt.mode, "stream");
    assert.equal(reqCount, 2);
    assert.equal(seenBodies[0]!.max_tokens, 64);
    assert.equal(seenBodies[1]!.max_completion_tokens, 64);
    assert.equal(seenBodies[1]!.max_tokens, undefined);

    reqCount = 0; seenBodies.length = 0;
    const mt422 = await callChatCompletions({ endpoint: base, model: "max-tokens-422", maxOutputTokens: 64, messages: [{ role: "user", content: "hi" }] });
    assert.equal(mt422.mode, "stream");
    assert.equal(reqCount, 2);
    assert.equal(seenBodies[0]!.max_tokens, 64);
    assert.equal(seenBodies[1]!.max_completion_tokens, 64);
    assert.equal(seenBodies[1]!.max_tokens, undefined);

    reqCount = 0; seenBodies.length = 0;
    const nu422 = await callChatCompletions({ endpoint: base, model: "no-usage-422", streamOptionsUsage: "auto", messages: [{ role: "user", content: "hi" }] });
    assert.equal(nu422.mode, "stream");
    assert.equal(nu422.usedStreamOptions, false);
    assert.equal(reqCount, 2);
    assert.ok(seenBodies[0]!.stream_options !== undefined);
    assert.equal(seenBodies[1]!.stream_options, undefined);

    reqCount = 0; seenBodies.length = 0;
    for (const model of ["invalid-max", "invalid-usage"]) {
      reqCount = 0;
      await assert.rejects(() => callChatCompletions({ endpoint: base, model, streamOptionsUsage: "auto",
        maxOutputTokens: 64, messages: [{ role: "user", content: "hi" }] }), HttpClientError);
      assert.equal(reqCount, 1, model);
    }

    reqCount = 0;
    await assert.rejects(() => callChatCompletions({ endpoint: base, model: "max-tokens-persist-400", maxOutputTokens: 64, messages: [{ role: "user", content: "hi" }] }), HttpClientError);
    assert.equal(reqCount, 2);

    reqCount = 0;
    await assert.rejects(() => callChatCompletions({ endpoint: base, model: "max-tokens-501", maxOutputTokens: 64, messages: [{ role: "user", content: "hi" }] }), HttpClientError);
    assert.equal(reqCount, 1);

    reqCount = 0;
    await assert.rejects(() => callChatCompletions({ endpoint: base, model: "echoed-max-tokens-400", maxOutputTokens: 64, effort: "high", allowEffortFallback: false, messages: [{ role: "user", content: "hi" }] }), HttpClientError);
    assert.equal(reqCount, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("responses adapter uses store:false and validates completed output_text strictly", async () => {
  const valid = parseResponsesBody({
    status: "completed",
    output: [
      { type: "reasoning", summary: [{ type: "summary_text", text: "thinking" }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "VERDICT: PASS" }] },
    ],
    usage: { input_tokens: 12, output_tokens: 7, output_tokens_details: { reasoning_tokens: 3 }, total_tokens: 19 },
  });
  assert.equal(valid.content, "VERDICT: PASS");
  assert.equal(valid.reasoning, "thinking");
  assert.equal(valid.usage?.prompt_tokens, 12);
  assert.equal(valid.usage?.reasoning_tokens, 3);

  assert.throws(() => parseResponsesBody({ status: "completed", output: [
    { type: "message", role: "user", content: [{ type: "output_text", text: "not an answer" }] },
  ] }), ProtocolError);
  assert.throws(() => parseResponsesBody({ status: "incomplete", output: [] }), ProtocolError);
  assert.throws(() => parseResponsesBody({ status: "completed", output: [{ type: "function_call" }] }), ProtocolError);
  assert.throws(() => parseResponsesBody({ status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "no" }] }] }), ProtocolError);
  assert.throws(() => parseResponsesBody({ status: "completed", output: [{ type: "message", role: "assistant", content: [] }] }), ProtocolError);

  let receivedBody: Record<string, unknown> = {};
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      receivedBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      if (receivedBody.model === "slow-responses") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write('{"status":"completed"');
        const t = setTimeout(() => {
          if (!res.writableEnded) res.end("}");
        }, 500);
        req.on("close", () => clearTimeout(t));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "VERDICT: PASS" }] }],
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const res = await callResponses({
      endpoint: `http://127.0.0.1:${port}/v1`,
      model: "gpt-6.1-sol",
      effort: "high",
      maxOutputTokens: 256,
      input: "Check this doc",
    });
    assert.equal(res.content, "VERDICT: PASS");
    assert.equal(receivedBody.store, false);
    assert.equal("previous_response_id" in receivedBody, false);
    assert.deepEqual(receivedBody.reasoning, { effort: "high" });

    // Slow 200 JSON body read aborts with HttpClientError(abortReason: "idle")
    await assert.rejects(
      () => callResponses({
        endpoint: `http://127.0.0.1:${port}/v1`,
        model: "slow-responses",
        idleTimeoutMs: 100,
        input: "Check slow",
      }),
      (err: unknown) => err instanceof HttpClientError && err.abortReason === "idle",
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("SSE validates assistant role and disallows payload after the finishing frame", async () => {
  const frame = (delta: unknown, finish_reason?: string) => ({ choices: [{ delta, finish_reason }] });
  const send = (...frames: unknown[]) => {
    const text = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n";
    return parseChatSseStream(chunkedReadable(Buffer.from(text), 1));
  };
  const end = frame({ role: "assistant", content: "final" }, "stop");
  await assert.rejects(send(frame({ role: "user" }), end), ProtocolError);
  for (const delta of [{ content: "x" }, { reasoning: "x" }, { reasoning_content: "x" },
    { tool_calls: [{ index: 0, id: "id", function: { name: "read", arguments: "{}" } }] }]) {
    await assert.rejects(send(end, frame(delta)), { name: "ProtocolError", message: /after finish_reason/ });
  }
  const reply = await send(frame({ role: null }), end, frame({}), frame({ content: "", tool_calls: [] }),
    { choices: [], usage: { total_tokens: 123 } });
  assert.equal(reply.content, "final");
  assert.deepEqual(reply.usage, { total_tokens: 123 });
});

test("negative token counts are ignored, including aliases and nested reasoning", async (t) => {
  const usage = {
    prompt_tokens: -1, input_tokens: 0, completion_tokens: -2, output_tokens: 10, reasoning_tokens: -3,
    completion_tokens_details: { reasoning_tokens: -4 }, output_tokens_details: { reasoning_tokens: 7 }, total_tokens: -5,
  };
  t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage,
  }));
  const run = () => callChatCompletions({ endpoint: "http://localhost/v1", model: "m", messages: [{ role: "user", content: "hi" }] });
  assert.deepEqual((await run()).usage, { prompt_tokens: 0, completion_tokens: 10, reasoning_tokens: 7 });
  usage.input_tokens = usage.output_tokens = usage.output_tokens_details.reasoning_tokens = -1;
  assert.equal((await run()).usage, null);
});

test("chat JSON rejects non-assistant roles, extra choices, incorrect index, truncated or incompatible finishes", async (t) => {
  const final = { index: 0, message: { content: "text" }, finish_reason: "stop" };
  const tool = { message: { tool_calls: [{ id: "a", function: { name: "read", arguments: "{}" } }] } };
  let reply: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(reply));
  for (const choices of [[final, final], [{ ...final, index: 1 }],
    ...["user", "system", null].map((role) => [{ ...final, message: { ...final.message, role } }]),
    ...["length", "content_filter", "unknown", "function_call"].map((finish_reason) => [{ ...final, finish_reason }]),
    ...["length", "content_filter", "unknown", "stop"].map((finish_reason) => [{ ...tool, finish_reason }])]) {
    reply = { choices };
    await assert.rejects(() => callChatCompletions({ endpoint: "http://localhost/v1", model: "m",
      messages: [{ role: "user", content: "hi" }] }), ProtocolError);
  }
});

test("probeModels extracts valid context lengths and session headers are strictly host-scoped", async (t) => {
  const seenHeaders: Array<{ url: string; headers: Headers }> = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    seenHeaders.push({ url, headers });
    if (url.endsWith("/models")) {
      return Response.json({
        data: [
          { id: "m1", context_length: 131072 },
          { id: "m2", max_model_len: 65536 },
          { id: "m3", context_window: -5, max_context_length: 32768 },
          { id: "m4", context_length: "bad" },
        ],
      });
    }
    return Response.json({
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    });
  });

  const probed = await probeModels({ endpoint: "http://127.0.0.1:8000/v1" });
  assert.equal(probed.ok, true);
  assert.deepEqual(probed.models, ["m1", "m2", "m3", "m4"]);
  assert.equal(Object.getPrototypeOf(probed.modelContexts), null);
  assert.deepEqual({ ...probed.modelContexts }, { m1: 131072, m2: 65536, m3: 32768 });

  await callChatCompletions({ endpoint: "https://api.commandcode.ai/provider/v1", model: "m1", apiKey: "k", sessionId: "sess-1", messages: [{ role: "user", content: "hi" }] });
  await callChatCompletions({ endpoint: "https://api.fireworks.ai/inference/v1", model: "m1", apiKey: "k", sessionId: "sess-2", messages: [{ role: "user", content: "hi" }] });
  await callChatCompletions({ endpoint: "https://us.api.fireworks.ai/inference/v1", model: "m1", apiKey: "k", sessionId: "sess-3", messages: [{ role: "user", content: "hi" }] });
  await callChatCompletions({ endpoint: "http://127.0.0.1:8000/v1", model: "m1", sessionId: "sess-4", messages: [{ role: "user", content: "hi" }] });

  assert.equal(seenHeaders[1]!.headers.get("CommandCode-Session-Id"), "sess-1");
  assert.equal(seenHeaders[1]!.headers.get("x-fireworks-session-id"), null);
  assert.equal(seenHeaders[2]!.headers.get("x-fireworks-session-id"), "sess-2");
  assert.equal(seenHeaders[2]!.headers.get("CommandCode-Session-Id"), null);
  assert.equal(seenHeaders[3]!.headers.get("x-fireworks-session-id"), "sess-3");
  assert.equal(seenHeaders[4]!.headers.get("CommandCode-Session-Id"), null);
  assert.equal(seenHeaders[4]!.headers.get("x-fireworks-session-id"), null);

  await assert.rejects(
    () => callChatCompletions({ endpoint: "https://api.commandcode.ai/provider/v1", model: "m1", apiKey: "k", sessionId: "bad\r\nid", messages: [{ role: "user", content: "hi" }] }),
    HttpClientError,
  );
});

test("probeModels parses camelCase contextLength, models[] with name/aliases, bare arrays, and prototype-safe keys", async (t) => {
  let payload: unknown = {};
  t.mock.method(globalThis, "fetch", async () => Response.json(payload));

  payload = {
    models: [
      { id: "m-camel", contextLength: 1048576, aliases: ["m-alias"] },
      { name: "accounts/fireworks/models/glm-5p4", contextLength: 524288 },
      { id: "__proto__", context_length: 16384 },
      { id: "toString", context_length: 8192 },
    ],
  };
  const r1 = await probeModels({ endpoint: "http://127.0.0.1:8000/v1" });
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.models, ["m-camel", "m-alias", "accounts/fireworks/models/glm-5p4", "__proto__", "toString"]);
  assert.equal(Object.getPrototypeOf(r1.modelContexts), null);
  assert.equal(r1.modelContexts["m-camel"], 1048576);
  assert.equal(r1.modelContexts["m-alias"], 1048576);
  assert.equal(r1.modelContexts["accounts/fireworks/models/glm-5p4"], 524288);
  assert.equal(r1.modelContexts["__proto__"], 16384);
  assert.equal(r1.modelContexts["toString"], 8192);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);

  payload = [
    { id: "bare-1", contextLength: 65536 },
    { name: "bare-2", aliases: ["bare-alias"] },
  ];
  const r2 = await probeModels({ endpoint: "http://127.0.0.1:8000/v1" });
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.models, ["bare-1", "bare-2", "bare-alias"]);
  assert.equal(r2.modelContexts["bare-1"], 65536);
});

test("probeModels on Fireworks enforces ds-doctor default (no docs fallback), merges serverless + docs, and never leaks API key to docs", async (t) => {
  const seen: Array<{ url: string; auth: string | null; accept: string | null }> = [];
  let apiStatus = 401;
  let serverlessStatus = 200;
  let docsStatus = 200;

  const docsOpenModels = `| Model | Model ID | Aliases | Input |\n| --- | --- | --- | --- |\n| DeepSeek V4.1 Flash 1214 | \`deepseek-v4p1-flash-1214\` | \`deepseek-flash-latest\` | Text |\n`;
  const docsModes = `- \`accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast\`\n`;
  const docsPricing = `| Model | Input |\n| --- | --- |\n| [GLM 5.4](https://app.fireworks.ai/models/fireworks/glm-5p4) | $1.40 |\n`;
  const docsUs = `| Model | US Router |\n| --- | --- |\n| Kimi K3.1 Pro | \`accounts/fireworks/routers/kimi-k3p1-pro-us\` |\n| Muse Spark Open | \`accounts/fireworks/models/muse-spark-open\` |\n`;

  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    seen.push({ url, auth: headers.get("authorization"), accept: headers.get("accept") });

    if (url.startsWith("https://docs.fireworks.ai/")) {
      if (docsStatus !== 200) return new Response("docs down", { status: docsStatus });
      if (url.endsWith("/nexus/open-models.md")) return new Response(docsOpenModels, { status: 200 });
      if (url.endsWith("/serverless/serverless-modes.md")) return new Response(docsModes, { status: 200 });
      if (url.endsWith("/serverless/pricing.md")) return new Response(docsPricing, { status: 200 });
      if (url.endsWith("/serverless/us-only-serverless.md")) return new Response(docsUs, { status: 200 });
      return new Response("not found", { status: 404 });
    }

    if (url.endsWith("/inference/v1/models")) {
      if (apiStatus !== 200) {
        return new Response(`Unauthorized for key fw_secret_test_key_999`, { status: apiStatus });
      }
      return Response.json({
        data: [
          { id: "accounts/fireworks/models/glm-5p4", context_length: 900000 },
          { id: "accounts/fireworks/models/kimi-k3p1-pro", context_length: 1048576 },
        ],
      });
    }

    if (url.endsWith("/v1/serverless/models")) {
      if (serverlessStatus !== 200) return new Response("err", { status: serverlessStatus });
      return Response.json({
        models: [
          {
            id: "accounts/fireworks/models/glm-5p3",
            contextLength: 1048576,
            aliases: ["accounts/fireworks/routers/glm-latest"],
          },
        ],
      });
    }

    return new Response("not found", { status: 404 });
  });

  // 1. Default includeDocsFallback=false (ds-doctor): 401 MUST FAIL even if /v1/serverless/models returns 200, and docs MUST NOT be fetched.
  seen.length = 0;
  apiStatus = 401;
  serverlessStatus = 200;
  docsStatus = 200;
  const docModeFail = await probeModels({
    endpoint: "https://api.fireworks.ai/inference/v1",
    apiKey: "fw_secret_test_key_999",
  });
  assert.equal(docModeFail.ok, false);
  assert.equal(docModeFail.status, 401);
  assert.equal(Object.getPrototypeOf(docModeFail.modelContexts), null);
  assert.equal(docModeFail.error?.includes("fw_secret_test_key_999"), false);
  assert.equal(seen.some((s) => s.url.startsWith("https://docs.fireworks.ai/")), false);

  // 2. Unauthenticated 401 + includeDocsFallback=true: loads official docs lineup with redacted warning and ZERO auth header to docs.
  seen.length = 0;
  apiStatus = 401;
  const docsFallback = await probeModels({
    endpoint: "https://api.fireworks.ai/inference/v1",
    apiKey: "fw_secret_test_key_999",
    includeDocsFallback: true,
  });
  assert.equal(docsFallback.ok, true);
  assert.equal(docsFallback.status, 401);
  assert.equal(docsFallback.source, "fireworks-docs");
  assert.equal(docsFallback.error, null);
  assert.ok(docsFallback.warning?.includes("Live Fireworks API unavailable"));
  assert.equal(docsFallback.warning?.includes("fw_secret_test_key_999"), false);
  assert.equal(docsFallback.warning?.includes("[REDACTED]"), true);
  assert.equal(docsFallback.models[0], "auto");
  assert.ok(docsFallback.models.includes("accounts/fireworks/models/deepseek-v4p1-flash-1214"));
  assert.ok(docsFallback.models.includes("accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast"));
  assert.ok(docsFallback.models.includes("accounts/fireworks/models/glm-5p4"));
  const docCalls = seen.filter((s) => s.url.startsWith("https://docs.fireworks.ai/"));
  assert.equal(docCalls.length, 3);
  for (const call of docCalls) {
    assert.equal(call.auth, null, `Authorization leaked to ${call.url}`);
    assert.equal(call.accept, "text/markdown, text/plain");
  }

  // 3. Authenticated API + includeDocsFallback=true: merges /models + /v1/serverless/models + docs, API context overrides docs.
  seen.length = 0;
  apiStatus = 200;
  serverlessStatus = 200;
  docsStatus = 200;
  const merged = await probeModels({
    endpoint: "https://api.fireworks.ai/inference/v1",
    apiKey: "fw_secret_test_key_999",
    includeDocsFallback: true,
  });
  assert.equal(merged.ok, true);
  assert.equal(merged.status, 200);
  assert.equal(merged.source, "fireworks-api+docs");
  assert.equal(merged.warning, null);
  assert.equal(merged.models[0], "auto");
  assert.ok(merged.models.includes("accounts/fireworks/models/glm-5p4"));
  assert.ok(merged.models.includes("accounts/fireworks/models/glm-5p3"));
  assert.ok(merged.models.includes("accounts/fireworks/routers/glm-latest"));
  assert.ok(merged.models.includes("accounts/fireworks/models/kimi-k3p1-pro"));
  assert.ok(merged.models.includes("accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast"));
  // Live API context (900000) takes precedence over docs/static context (1048576)
  assert.equal(merged.modelContexts["accounts/fireworks/models/glm-5p4"], 900000);
  assert.equal(merged.modelContexts["accounts/fireworks/models/glm-5p3"], 1048576);
  assert.equal(merged.modelContexts["accounts/fireworks/routers/glm-latest"], 1048576);
  assert.equal(merged.modelContexts["accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast"], 1048576);
  // API endpoints received Bearer auth; docs received NO auth
  const apiCalls = seen.filter((s) => s.url.startsWith("https://api.fireworks.ai/"));
  assert.equal(apiCalls.length, 2);
  for (const call of apiCalls) assert.equal(call.auth, "Bearer fw_secret_test_key_999");
  for (const call of seen.filter((s) => s.url.startsWith("https://docs.fireworks.ai/"))) {
    assert.equal(call.auth, null);
  }

  // 4. US Fireworks endpoint + includeDocsFallback=true loads US docs lineup
  seen.length = 0;
  apiStatus = 401;
  const usFallback = await probeModels({
    endpoint: "https://us.api.fireworks.ai/inference/v1",
    includeDocsFallback: true,
  });
  assert.equal(usFallback.ok, true);
  assert.equal(usFallback.source, "fireworks-docs");
  assert.deepEqual(usFallback.models, [
    "auto",
    "accounts/fireworks/routers/kimi-k3p1-pro-us",
    "accounts/fireworks/models/muse-spark-open",
  ]);
  // Without apiKey, /v1/serverless/models is not called
  assert.equal(seen.some((s) => s.url.endsWith("/v1/serverless/models")), false);

  // 5. Both API and docs fail -> ok: false, source: "fireworks"
  apiStatus = 401;
  docsStatus = 503;
  const bothFail = await probeModels({
    endpoint: "https://api.fireworks.ai/inference/v1",
    includeDocsFallback: true,
  });
  assert.equal(bothFail.ok, false);
  assert.equal(bothFail.status, 401);
  assert.equal(bothFail.source, "fireworks");
  assert.equal(bothFail.warning, null);
  assert.deepEqual(bothFail.models, []);
  assert.ok(bothFail.error !== null && bothFail.error !== "");

  // 6. Non-Fireworks endpoint NEVER fetches Fireworks docs even with includeDocsFallback=true
  seen.length = 0;
  const nonFw = await probeModels({
    endpoint: "https://api.openai.com/v1",
    includeDocsFallback: true,
  });
  assert.equal(nonFw.ok, false);
  assert.equal(seen.some((s) => s.url.startsWith("https://docs.fireworks.ai/")), false);
});

test("callChatCompletions and callResponses omit effort='off' and apply bounded reasoning_effort fallback", async (t) => {
  const seenBodies: Array<{ url: string; body: Record<string, unknown> }> = [];

  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    seenBodies.push({ url, body });

    const model = String(body.model ?? "");
    const effort = url.endsWith("/responses")
      ? ((body.reasoning as { effort?: string } | undefined)?.effort)
      : (body.reasoning_effort as string | undefined);

    if (model === "reject-max-only" && effort === "max") {
      return Response.json(
        { error: { message: "invalid reasoning_effort: max, expected low|medium|high" } },
        { status: 400 },
      );
    }
    if (model === "reject-param-field" && effort === "max") {
      return Response.json(
        { error: { message: "Invalid value: 'max'. Supported values are: 'low', 'medium', and 'high'.", param: "reasoning_effort" } },
        { status: 400 },
      );
    }
    if (model === "reject-effort-422" && effort !== undefined) {
      return Response.json(
        { error: { message: "extra_forbidden: reasoning_effort" } },
        { status: 422 },
      );
    }
    if (model === "reject-pydantic-422" && effort !== undefined) {
      return Response.json(
        { detail: [{ type: "extra_forbidden", loc: ["body", "reasoning_effort"], msg: "Extra inputs are not permitted", input: effort }] },
        { status: 422 },
      );
    }
    if (model === "reject-effort-always") {
      return Response.json(
        { error: { message: "invalid reasoning_effort: max, expected low|medium|high" } },
        { status: 400 },
      );
    }
    if (model === "unrelated-400") {
      return Response.json(
        { error: { message: "model not found" }, request: { reasoning_effort: "max" } },
        { status: 400 },
      );
    }
    if (model === "context-400") {
      return Response.json(
        { error: { message: "context length exceeded: 200000 > 131072" } },
        { status: 400 },
      );
    }
    if (model === "tool-schema-400") {
      return Response.json(
        { error: { message: "invalid tool schema: parameters must be object" } },
        { status: 400 },
      );
    }
    if (model.startsWith("status-")) {
      const code = Number(model.slice("status-".length));
      return Response.json(
        { error: { message: "reasoning_effort unsupported" } },
        { status: code },
      );
    }
    if (model === "resp-reject-max" && effort === "max") {
      return Response.json(
        { error: { message: "invalid reasoning.effort: max, expected low|medium|high" } },
        { status: 400 },
      );
    }
    if (model === "resp-reject-field-422" && body.reasoning !== undefined) {
      return Response.json(
        { error: { message: "Unknown field 'reasoning'" } },
        { status: 422 },
      );
    }

    if (url.endsWith("/responses")) {
      return Response.json({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK-RESP" }] }],
      });
    }
    return Response.json({
      choices: [{ message: { role: "assistant", content: "OK-CHAT" }, finish_reason: "stop" }],
    });
  });

  const base = "http://127.0.0.1:8000/v1";
  const msg = [{ role: "user" as const, content: "hi" }];

  // 1. Chat: effort="off" omits reasoning_effort on first request
  seenBodies.length = 0;
  const offChat = await callChatCompletions({ endpoint: base, model: "any", effort: "off", messages: msg });
  assert.equal(offChat.content, "OK-CHAT");
  assert.equal(seenBodies.length, 1);
  assert.equal("reasoning_effort" in seenBodies[0]!.body, false);

  // 2. Chat: effort="max" -> 400 -> downgrades to "high" and succeeds
  seenBodies.length = 0;
  const maxToHigh = await callChatCompletions({ endpoint: base, model: "reject-max-only", effort: "max", messages: msg });
  assert.equal(maxToHigh.content, "OK-CHAT");
  assert.deepEqual(
    seenBodies.map((s) => s.body.reasoning_effort),
    ["max", "high"],
  );

  // 2b. Chat: OpenAI error.param="reasoning_effort" -> downgrades to "high" and succeeds
  seenBodies.length = 0;
  const paramDowngrade = await callChatCompletions({ endpoint: base, model: "reject-param-field", effort: "max", messages: msg });
  assert.equal(paramDowngrade.content, "OK-CHAT");
  assert.deepEqual(
    seenBodies.map((s) => s.body.reasoning_effort),
    ["max", "high"],
  );

  // 3. Chat: effort="max" -> 422 extra_forbidden -> downgrades to "high", then omits reasoning_effort and succeeds
  seenBodies.length = 0;
  const maxToOmit = await callChatCompletions({ endpoint: base, model: "reject-effort-422", effort: "max", messages: msg });
  assert.equal(maxToOmit.content, "OK-CHAT");
  assert.equal(seenBodies.length, 3);
  assert.equal(seenBodies[0]!.body.reasoning_effort, "max");
  assert.equal(seenBodies[1]!.body.reasoning_effort, "high");
  assert.equal("reasoning_effort" in seenBodies[2]!.body, false);

  // 3b. Chat: FastAPI/Pydantic 422 detail array -> omits reasoning_effort and succeeds
  seenBodies.length = 0;
  const pydanticOmit = await callChatCompletions({ endpoint: base, model: "reject-pydantic-422", effort: "high", messages: msg });
  assert.equal(pydanticOmit.content, "OK-CHAT");
  assert.equal(seenBodies.length, 2);
  assert.equal(seenBodies[0]!.body.reasoning_effort, "high");
  assert.equal("reasoning_effort" in seenBodies[1]!.body, false);

  // 4. Chat: persistent rejection stays bounded (max 3 attempts: max -> high -> omit) and throws HttpClientError
  seenBodies.length = 0;
  await assert.rejects(
    () => callChatCompletions({ endpoint: base, model: "reject-effort-always", effort: "max", messages: msg }),
    HttpClientError,
  );
  assert.equal(seenBodies.length, 3);

  // 5. Chat: unrelated 400 errors (model not found, context length, tool schema) NEVER retry
  for (const badModel of ["unrelated-400", "context-400", "tool-schema-400"]) {
    seenBodies.length = 0;
    await assert.rejects(
      () => callChatCompletions({ endpoint: base, model: badModel, effort: "max", messages: msg }),
      HttpClientError,
    );
    assert.equal(seenBodies.length, 1, badModel);
  }

  // 6. Chat: non-400/422 status codes (401, 403, 404, 429, 500, 501) NEVER retry even if message mentions reasoning_effort
  for (const status of [401, 403, 404, 429, 500, 501]) {
    seenBodies.length = 0;
    await assert.rejects(
      () => callChatCompletions({ endpoint: base, model: `status-${status}`, effort: "max", messages: msg }),
      HttpClientError,
    );
    assert.equal(seenBodies.length, 1, `status-${status}`);
  }

  // 7. Chat: allowEffortFallback=false disables fallback completely (strict probe)
  seenBodies.length = 0;
  await assert.rejects(
    () => callChatCompletions({ endpoint: base, model: "reject-max-only", effort: "max", allowEffortFallback: false, messages: msg }),
    HttpClientError,
  );
  assert.equal(seenBodies.length, 1);

  // 8. Responses: effort="off" omits reasoning on first request
  seenBodies.length = 0;
  const offResp = await callResponses({ endpoint: base, model: "any", effort: "off", input: "hi" });
  assert.equal(offResp.content, "OK-RESP");
  assert.equal(seenBodies.length, 1);
  assert.equal("reasoning" in seenBodies[0]!.body, false);

  // 9. Responses: effort="max" -> 400 -> downgrades to "high" and succeeds
  seenBodies.length = 0;
  const respDowngrade = await callResponses({ endpoint: base, model: "resp-reject-max", effort: "max", input: "hi" });
  assert.equal(respDowngrade.content, "OK-RESP");
  assert.deepEqual(
    seenBodies.map((s) => (s.body.reasoning as { effort?: string } | undefined)?.effort),
    ["max", "high"],
  );

  // 10. Responses: effort="max" -> 422 Unknown field 'reasoning' -> downgrades to "high", then omits reasoning and succeeds
  seenBodies.length = 0;
  const respOmit = await callResponses({ endpoint: base, model: "resp-reject-field-422", effort: "max", input: "hi" });
  assert.equal(respOmit.content, "OK-RESP");
  assert.equal(seenBodies.length, 3);
  assert.deepEqual(seenBodies[0]!.body.reasoning, { effort: "max" });
  assert.deepEqual(seenBodies[1]!.body.reasoning, { effort: "high" });
  assert.equal("reasoning" in seenBodies[2]!.body, false);

  // 11. Responses: unrelated 400 and allowEffortFallback=false do NOT retry
  seenBodies.length = 0;
  await assert.rejects(
    () => callResponses({ endpoint: base, model: "unrelated-400", effort: "max", input: "hi" }),
    HttpClientError,
  );
  assert.equal(seenBodies.length, 1);

  seenBodies.length = 0;
  await assert.rejects(
    () => callResponses({ endpoint: base, model: "resp-reject-max", effort: "max", allowEffortFallback: false, input: "hi" }),
    HttpClientError,
  );
  assert.equal(seenBodies.length, 1);
});

test("probeModels redacts reflected Bearer secrets, strips ANSI/control/NUL chars, and bounds model/alias counts", async (t) => {
  const secret = "fw_live_super_secret_token_987654321";
  const otherSecret = "other_env_secret_11223344";
  let payload: unknown = {};

  t.mock.method(globalThis, "fetch", async () => Response.json(payload));

  // 1. Reflected Bearer secret (raw, ANSI-split, boundary-adjacent), ANSI CSI/OSC/ESC, control/NUL, empty-after-strip, and length cap
  payload = {
    data: [
      {
        id: `reflected-Bearer ${secret}`,
        context_length: 65536,
        aliases: [
          `alias-ansi-split-fw_live_\x1b[31msuper_secret_token_987654321\x1b[0m`,
          `alias-other-${otherSecret}`,
        ],
      },
      {
        id: "clean-\x1b[31mINJECTED\x1b[0m-\x1b]0;evil-title\x07-\x1b]52;c;ZXZpbA==\x1b\\-\x1b(B\x1b7-line\r\n\t\x00\x7fend",
        context_length: 32768,
        aliases: [
          "   \x1b[31m\x1b[0m\r\n\0\t  ",
          "\x1b]0;only-osc\x07",
          "valid-alias",
        ],
      },
      {
        id: "\x1b[31m\x1b[0m\n\0   ",
        name: "fallback-name-model",
        context_length: 16384,
      },
      {
        id: `${"a".repeat(MAX_PROBE_MODEL_ID_CHARS - 5)}${secret}`,
        context_length: 8192,
      },
    ],
  };

  // Without custom redact: apiKey MUST still be redacted from models & modelContexts
  const rDefault = await probeModels({
    endpoint: "https://api.example.com/v1",
    apiKey: secret,
  });
  assert.equal(rDefault.ok, true);
  assert.equal(Object.getPrototypeOf(rDefault.modelContexts), null);
  for (const m of rDefault.models) {
    assert.equal(m.includes(secret), false, `secret leaked in model: ${m}`);
    assert.equal(m.includes("super_secret_token"), false, `partial secret leaked in model: ${m}`);
    assert.equal(/[\x00-\x1f\x7f-\x9f]/.test(m), false, `control/ANSI char leaked in model: ${JSON.stringify(m)}`);
    assert.ok(m.length > 0 && m.length <= MAX_PROBE_MODEL_ID_CHARS, `invalid length: ${m.length}`);
  }
  for (const key of Object.keys(rDefault.modelContexts)) {
    assert.equal(key.includes(secret), false, `secret leaked in context key: ${key}`);
    assert.equal(/[\x00-\x1f\x7f-\x9f]/.test(key), false, `control char leaked in context key: ${JSON.stringify(key)}`);
    assert.ok(key.length <= MAX_PROBE_MODEL_ID_CHARS);
  }
  assert.ok(rDefault.models.includes("reflected-Bearer [REDACTED]"));
  assert.equal(rDefault.modelContexts["reflected-Bearer [REDACTED]"], 65536);
  assert.ok(rDefault.models.includes("alias-ansi-split-[REDACTED]"));
  assert.equal(rDefault.modelContexts["alias-ansi-split-[REDACTED]"], 65536);
  assert.ok(rDefault.models.includes("clean-INJECTED----lineend"));
  assert.equal(rDefault.modelContexts["clean-INJECTED----lineend"], 32768);
  assert.ok(rDefault.models.includes("valid-alias"));
  assert.ok(rDefault.models.includes("fallback-name-model"));
  assert.equal(rDefault.modelContexts["fallback-name-model"], 16384);
  // Empty-after-sanitization aliases were dropped
  assert.equal(rDefault.models.length, 7);

  // With custom redact that only knows about otherSecret: BOTH otherSecret AND apiKey MUST be redacted
  const rCustom = await probeModels({
    endpoint: "https://api.example.com/v1",
    apiKey: secret,
    redact: (s) => s.split(otherSecret).join("[CUSTOM-REDACTED]"),
  });
  assert.equal(rCustom.ok, true);
  for (const m of rCustom.models) {
    assert.equal(m.includes(secret), false);
    assert.equal(m.includes(otherSecret), false);
  }
  assert.ok(rCustom.models.includes("alias-other-[CUSTOM-REDACTED]"));
  assert.ok(rCustom.models.includes("reflected-Bearer [REDACTED]"));

  // 2. Crafted 50,000-alias payload on a single model is bounded by MAX_PROBE_ALIASES_PER_MODEL
  const fiftyKAliases = Array.from({ length: 50_000 }, (_, i) => `alias-${i}`);
  payload = {
    data: [
      { id: "primary-model", context_length: 131072, aliases: fiftyKAliases },
    ],
  };
  const rAliases = await probeModels({ endpoint: "http://127.0.0.1:8000/v1" });
  assert.equal(rAliases.ok, true);
  assert.equal(rAliases.models.length, 1 + MAX_PROBE_ALIASES_PER_MODEL);
  assert.equal(Object.keys(rAliases.modelContexts).length, 1 + MAX_PROBE_ALIASES_PER_MODEL);
  assert.equal(rAliases.models[0], "primary-model");

  // 3. Crafted payload with 5,000 distinct models is bounded by MAX_PROBE_MODELS
  payload = {
    data: Array.from({ length: 5_000 }, (_, i) => ({ id: `model-${i}`, context_length: 4096 })),
  };
  const rMany = await probeModels({ endpoint: "http://127.0.0.1:8000/v1" });
  assert.equal(rMany.ok, true);
  assert.equal(rMany.models.length, MAX_PROBE_MODELS);
  assert.equal(Object.keys(rMany.modelContexts).length, MAX_PROBE_MODELS);

  // 4. Fireworks merged path redacts reflected Bearer secrets, strips ANSI/control chars, and caps union at MAX_PROBE_MODELS
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/inference/v1/models")) {
      return Response.json({
        data: [
          { id: `accounts/fireworks/models/leaked-${secret}-\x1b[31mred\x1b[0m\n\0`, context_length: 65536 },
          ...Array.from({ length: 1_500 }, (_, i) => ({ id: `accounts/fireworks/models/primary-${i}`, context_length: 32768 })),
        ],
      });
    }
    if (url.endsWith("/v1/serverless/models")) {
      return Response.json({
        models: Array.from({ length: 1_500 }, (_, i) => ({ id: `accounts/fireworks/models/serverless-${i}`, contextLength: 32768 })),
      });
    }
    return new Response("not found", { status: 404 });
  });
  const rFw = await probeModels({
    endpoint: "https://api.fireworks.ai/inference/v1",
    apiKey: secret,
  });
  assert.equal(rFw.ok, true);
  assert.equal(rFw.models.length, MAX_PROBE_MODELS);
  assert.ok(Object.keys(rFw.modelContexts).length <= MAX_PROBE_MODELS);
  for (const m of rFw.models) {
    assert.equal(m.includes(secret), false);
    assert.equal(/[\x00-\x1f\x7f-\x9f]/.test(m), false);
  }
  assert.ok(rFw.models.includes("accounts/fireworks/models/leaked-[REDACTED]-red"));
});

test("callChatCompletions parameter fallbacks handle HTTP 422 Pydantic detail[], OpenAI error.param, and plural wording", async (t) => {
  const seenBodies: Array<Record<string, unknown>> = [];

  t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    seenBodies.push(body);
    const model = String(body.model ?? "");

    // max_tokens variants
    if (model === "mt-pydantic-422" && body.max_tokens !== undefined) {
      return Response.json(
        { detail: [{ loc: ["body", "max_tokens"], msg: "Extra inputs are not permitted", type: "extra_forbidden" }] },
        { status: 422 },
      );
    }
    if (model === "mt-param-400" && body.max_tokens !== undefined) {
      return Response.json(
        { error: { param: "max_tokens", message: "This parameter is not supported with this model" } },
        { status: 400 },
      );
    }
    if (model === "mt-plural-400" && body.max_tokens !== undefined) {
      return Response.json(
        { error: { message: "Unsupported parameters: 'max_tokens'" } },
        { status: 400 },
      );
    }
    if (model === "mt-unknown-fields-422" && body.max_tokens !== undefined) {
      return Response.json(
        { error: { message: "Unknown fields: foo, 'max_tokens'" } },
        { status: 422 },
      );
    }
    if (model === "mt-value-err-422" && body.max_tokens !== undefined) {
      return Response.json(
        { detail: [{ loc: ["body", "max_tokens"], msg: "Input should be greater than 0", type: "greater_than" }] },
        { status: 422 },
      );
    }
    if (model === "mt-wrong-param-400" && body.max_tokens !== undefined) {
      return Response.json(
        { error: { param: "temperature", message: "Unsupported parameter: max_tokens" } },
        { status: 400 },
      );
    }

    // stream_options variants
    if (model === "so-pydantic-422" && body.stream_options !== undefined) {
      return Response.json(
        { detail: [{ loc: ["body", "stream_options"], msg: "Extra inputs are not permitted", type: "extra_forbidden" }] },
        { status: 422 },
      );
    }
    if (model === "so-pydantic-nested-422" && body.stream_options !== undefined) {
      return Response.json(
        { detail: [{ loc: ["body", "stream_options", "include_usage"], msg: "Extra inputs are not permitted", type: "extra_forbidden" }] },
        { status: 422 },
      );
    }
    if (model === "so-param-400" && body.stream_options !== undefined) {
      return Response.json(
        { error: { param: "stream_options", message: "Unsupported parameter" } },
        { status: 400 },
      );
    }
    if (model === "so-plural-400" && body.stream_options !== undefined) {
      return Response.json(
        { error: { message: "Unrecognized request arguments: stream_options" } },
        { status: 400 },
      );
    }

    // stream variants
    if (model === "stream-pydantic-extra-422" && "stream" in body) {
      return Response.json(
        { detail: [{ loc: ["body", "stream"], msg: "Extra inputs are not permitted", type: "extra_forbidden" }] },
        { status: 422 },
      );
    }
    if (model === "stream-pydantic-literal-422" && body.stream === true) {
      return Response.json(
        { detail: [{ loc: ["body", "stream"], msg: "Input should be False", type: "literal_error" }] },
        { status: 422 },
      );
    }
    if (model === "stream-param-400" && body.stream === true) {
      return Response.json(
        { error: { param: "stream", message: "Only false is supported for this model" } },
        { status: 400 },
      );
    }
    if (model === "stream-plural-400" && "stream" in body) {
      return Response.json(
        { error: { message: "Unknown fields: 'stream'" } },
        { status: 400 },
      );
    }

    return Response.json({
      choices: [{
        message: { role: "assistant", content: body.stream === false ? "OK-NO-STREAM" : "stream" in body ? "OK" : "OK-OMIT-STREAM" },
        finish_reason: "stop",
      }],
    });
  });

  const base = "http://127.0.0.1:8000/v1";
  const msg = [{ role: "user" as const, content: "hi" }];

  // max_tokens fallbacks
  for (const model of ["mt-pydantic-422", "mt-param-400", "mt-plural-400", "mt-unknown-fields-422"]) {
    seenBodies.length = 0;
    const res = await callChatCompletions({ endpoint: base, model, maxOutputTokens: 64, messages: msg });
    assert.equal(res.content, "OK", model);
    assert.equal(seenBodies.length, 2, model);
    assert.equal(seenBodies[0]!.max_tokens, 64, model);
    assert.equal(seenBodies[1]!.max_tokens, undefined, model);
    assert.equal(seenBodies[1]!.max_completion_tokens, 64, model);
  }

  // max_tokens negative guards (value range error and unrelated structured param)
  for (const model of ["mt-value-err-422", "mt-wrong-param-400"]) {
    seenBodies.length = 0;
    await assert.rejects(
      () => callChatCompletions({ endpoint: base, model, maxOutputTokens: 64, messages: msg }),
      HttpClientError,
    );
    assert.equal(seenBodies.length, 1, model);
  }

  // stream_options fallbacks
  for (const model of ["so-pydantic-422", "so-pydantic-nested-422", "so-param-400", "so-plural-400"]) {
    seenBodies.length = 0;
    const res = await callChatCompletions({ endpoint: base, model, streamOptionsUsage: "auto", messages: msg });
    assert.equal(res.content, "OK", model);
    assert.equal(seenBodies.length, 2, model);
    assert.ok(seenBodies[0]!.stream_options !== undefined, model);
    assert.equal(seenBodies[1]!.stream_options, undefined, model);
  }

  // stream_options=on MUST NOT trigger stream:false fallback on Pydantic 422 for stream_options
  seenBodies.length = 0;
  await assert.rejects(
    () => callChatCompletions({ endpoint: base, model: "so-pydantic-422", streamOptionsUsage: "on", messages: msg }),
    HttpClientError,
  );
  assert.equal(seenBodies.length, 1);

  // stream fallbacks: unknown-field rejections omit `stream`, value-level rejections send `stream: false`
  for (const model of ["stream-pydantic-extra-422", "stream-plural-400"]) {
    seenBodies.length = 0;
    const res = await callChatCompletions({ endpoint: base, model, messages: msg });
    assert.equal(res.mode, "fallback", model);
    assert.equal(res.content, "OK-OMIT-STREAM", model);
    assert.equal(seenBodies.length, 2, model);
    assert.equal(seenBodies[0]!.stream, true, model);
    assert.equal("stream" in seenBodies[1]!, false, model);
  }
  for (const model of ["stream-pydantic-literal-422", "stream-param-400"]) {
    seenBodies.length = 0;
    const res = await callChatCompletions({ endpoint: base, model, messages: msg });
    assert.equal(res.mode, "fallback", model);
    assert.equal(res.content, "OK-NO-STREAM", model);
    assert.equal(seenBodies.length, 2, model);
    assert.equal(seenBodies[0]!.stream, true, model);
    assert.equal(seenBodies[1]!.stream, false, model);
  }
});

test("isReasoningEffortUnsupportedError avoids false positives on unrelated params, generic phrases, model names, and modality errors", async (t) => {
  const seenBodies: Array<{ url: string; body: Record<string, unknown> }> = [];

  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    seenBodies.push({ url, body });
    const model = String(body.model ?? "");
    const effort = url.endsWith("/responses")
      ? ((body.reasoning as { effort?: string } | undefined)?.effort)
      : (body.reasoning_effort as string | undefined);

    // Negative false-positive cases: MUST NOT trigger retries
    if (model === "fp-param-temperature") {
      return Response.json(
        { error: { param: "temperature", message: "Invalid value: effort to sample temperature failed" } },
        { status: 400 },
      );
    }
    if (model === "fp-param-model") {
      return Response.json(
        { error: { param: "model", message: "Unsupported model: 'best-effort-7b'" } },
        { status: 400 },
      );
    }
    if (model === "fp-param-messages") {
      return Response.json(
        { error: { param: "messages", message: "Invalid messages; reasoning_effort cannot fix empty prompt" } },
        { status: 400 },
      );
    }
    if (model === "fp-pydantic-temperature") {
      return Response.json(
        { detail: [{ type: "value_error", loc: ["body", "temperature"], msg: "Invalid temperature; best effort clamp failed" }] },
        { status: 422 },
      );
    }
    if (model === "fp-best-effort-phrase") {
      return Response.json(
        { error: { message: "Invalid request: best effort parsing expected valid JSON" } },
        { status: 400 },
      );
    }
    if (model === "fp-best-effort-model") {
      return Response.json(
        { error: { message: "Model best-effort-7b is not supported" } },
        { status: 400 },
      );
    }
    if (model === "fp-reasoning-over-images") {
      return Response.json(
        { error: { message: "This model does not support reasoning over images" } },
        { status: 400 },
      );
    }
    if (model === "fp-reasoning-over-audio") {
      return Response.json(
        { error: { message: "This model does not support reasoning over audio" } },
        { status: 400 },
      );
    }

    // Genuine positive effort errors that MUST still fall back
    if (model === "ok-quoted-effort" && effort === "max") {
      return Response.json(
        { error: { message: "Unsupported value for 'effort': must be one of low, medium, high" } },
        { status: 400 },
      );
    }
    if (model === "ok-effort-level" && effort === "max") {
      return Response.json(
        { error: { message: "Invalid effort level: max" } },
        { status: 400 },
      );
    }
    if (model === "ok-effort-param-phrase" && effort !== undefined) {
      return Response.json(
        { error: { message: "effort parameter is not supported" } },
        { status: 400 },
      );
    }
    if (model === "ok-no-reasoning-plain" && effort !== undefined) {
      return Response.json(
        { error: { message: "This model does not support reasoning." } },
        { status: 400 },
      );
    }
    if (model === "ok-resp-pydantic-effort" && effort === "max") {
      return Response.json(
        { detail: [{ type: "literal_error", loc: ["body", "reasoning", "effort"], msg: "Input should be 'low', 'medium' or 'high'" }] },
        { status: 422 },
      );
    }

    if (url.endsWith("/responses")) {
      return Response.json({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK-RESP" }] }],
      });
    }
    return Response.json({
      choices: [{ message: { role: "assistant", content: "OK-CHAT" }, finish_reason: "stop" }],
    });
  });

  const base = "http://127.0.0.1:8000/v1";
  const msg = [{ role: "user" as const, content: "hi" }];

  for (const fpModel of [
    "fp-param-temperature",
    "fp-param-model",
    "fp-param-messages",
    "fp-pydantic-temperature",
    "fp-best-effort-phrase",
    "fp-best-effort-model",
    "fp-reasoning-over-images",
    "fp-reasoning-over-audio",
  ]) {
    seenBodies.length = 0;
    await assert.rejects(
      () => callChatCompletions({ endpoint: base, model: fpModel, effort: "max", messages: msg }),
      HttpClientError,
    );
    assert.equal(seenBodies.length, 1, `chat false positive retry for ${fpModel}`);

    seenBodies.length = 0;
    await assert.rejects(
      () => callResponses({ endpoint: base, model: fpModel, effort: "max", input: "hi" }),
      HttpClientError,
    );
    assert.equal(seenBodies.length, 1, `responses false positive retry for ${fpModel}`);
  }

  // Genuine effort errors still downgrade / omit cleanly
  for (const okModel of ["ok-quoted-effort", "ok-effort-level"]) {
    seenBodies.length = 0;
    const res = await callChatCompletions({ endpoint: base, model: okModel, effort: "max", messages: msg });
    assert.equal(res.content, "OK-CHAT", okModel);
    assert.deepEqual(seenBodies.map((s) => s.body.reasoning_effort), ["max", "high"], okModel);
  }

  for (const okModel of ["ok-effort-param-phrase", "ok-no-reasoning-plain"]) {
    seenBodies.length = 0;
    const res = await callChatCompletions({ endpoint: base, model: okModel, effort: "high", messages: msg });
    assert.equal(res.content, "OK-CHAT", okModel);
    assert.equal(seenBodies.length, 2, okModel);
    assert.equal("reasoning_effort" in seenBodies[1]!.body, false, okModel);
  }

  seenBodies.length = 0;
  const respPydantic = await callResponses({ endpoint: base, model: "ok-resp-pydantic-effort", effort: "max", input: "hi" });
  assert.equal(respPydantic.content, "OK-RESP");
  assert.deepEqual(
    seenBodies.map((s) => (s.body.reasoning as { effort?: string } | undefined)?.effort),
    ["max", "high"],
  );
});

test("parameter fallback matching accepts trailing sentence periods and dotted stream_options.include_usage while rejecting unrelated names", async (t) => {
  const seenBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
  let errMessage = "";

  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    seenBodies.push({ url, body });
    const model = String(body.model ?? "");

    if (model === "mt" && body.max_tokens !== undefined) {
      return Response.json({ error: { message: errMessage } }, { status: 400 });
    }
    if (model === "so" && body.stream_options !== undefined) {
      return Response.json({ error: { message: errMessage } }, { status: 400 });
    }
    if (model === "eff" && (body.reasoning_effort !== undefined || body.reasoning !== undefined)) {
      return Response.json({ error: { message: errMessage } }, { status: 400 });
    }
    if (model === "neg") {
      return Response.json({ error: { message: errMessage } }, { status: 400 });
    }
    if (url.endsWith("/responses")) {
      return Response.json({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK-RESP" }] }],
      });
    }
    return Response.json({
      choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
    });
  });

  const base = "http://127.0.0.1:8000/v1";
  const msg = [{ role: "user" as const, content: "hi" }];

  for (const m of [
    "Unsupported parameter: 'max_tokens'.",
    'Unsupported parameter: "max_tokens".',
    "Unsupported parameter: max_tokens.",
    "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead.",
  ]) {
    seenBodies.length = 0;
    errMessage = m;
    const res = await callChatCompletions({ endpoint: base, model: "mt", maxOutputTokens: 64, messages: msg });
    assert.equal(res.content, "OK", m);
    assert.equal(seenBodies.length, 2, m);
    assert.equal(seenBodies[1]!.body.max_completion_tokens, 64, m);
    assert.equal(seenBodies[1]!.body.max_tokens, undefined, m);
  }

  for (const m of [
    "Unsupported parameter: 'stream_options'.",
    "Unsupported parameter: stream_options.",
    "Unsupported parameter: stream_options.include_usage",
    "Unsupported parameter: 'stream_options.include_usage'.",
    'Unsupported parameter: "stream_options.include_usage".',
  ]) {
    seenBodies.length = 0;
    errMessage = m;
    const res = await callChatCompletions({ endpoint: base, model: "so", streamOptionsUsage: "auto", messages: msg });
    assert.equal(res.content, "OK", m);
    assert.equal(seenBodies.length, 2, m);
    assert.ok(seenBodies[0]!.body.stream_options !== undefined, m);
    assert.equal(seenBodies[1]!.body.stream_options, undefined, m);
  }

  for (const m of [
    "Unsupported parameter: 'reasoning_effort'.",
    'Unsupported parameter: "reasoning_effort".',
    "Unsupported parameter: reasoning_effort.",
  ]) {
    seenBodies.length = 0;
    errMessage = m;
    const res = await callChatCompletions({ endpoint: base, model: "eff", effort: "high", messages: msg });
    assert.equal(res.content, "OK", m);
    assert.equal(seenBodies.length, 2, m);
    assert.equal("reasoning_effort" in seenBodies[1]!.body, false, m);
  }

  for (const m of [
    "Unsupported parameter: 'reasoning.effort'.",
    "Unknown field 'reasoning'.",
  ]) {
    seenBodies.length = 0;
    errMessage = m;
    const res = await callResponses({ endpoint: base, model: "eff", effort: "high", input: "hi" });
    assert.equal(res.content, "OK-RESP", m);
    assert.equal(seenBodies.length, 2, m);
    assert.equal("reasoning" in seenBodies[1]!.body, false, m);
  }

  // Negative guards: unrelated parameter names and unrelated dotted subfields MUST NOT trigger fallback
  for (const m of [
    "Unsupported parameter: 'max_tokens_extra'.",
    "Unsupported parameter: my_max_tokens.",
    "Unsupported parameter: max_tokens.sub.",
    "Unsupported parameter: stream_options_foo.",
    "Unsupported parameter: stream_options.other_field.",
    "Unsupported parameter: stream_options.include_usage_extra.",
    "Unsupported parameter: reasoning_effort_bar.",
    "Unsupported parameter: my_reasoning_effort.",
    "Unsupported parameter: reasoning_effort.sub.",
    "Unsupported parameter: reasoning.summary.",
  ]) {
    seenBodies.length = 0;
    errMessage = m;
    await assert.rejects(
      () => callChatCompletions({
        endpoint: base,
        model: "neg",
        maxOutputTokens: 64,
        streamOptionsUsage: "auto",
        effort: "high",
        messages: msg,
      }),
      HttpClientError,
    );
    assert.equal(seenBodies.length, 1, `unexpected chat retry for: ${m}`);
  }
});

test("stream fallback omits stream on unknown-field errors, keeps stream:false on value rejections, and handles two-step omit", async (t) => {
  const seenBodies: Array<Record<string, unknown>> = [];

  t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    seenBodies.push(body);
    const model = String(body.model ?? "");

    if (model === "strict-param-unknown" && "stream" in body) {
      return Response.json(
        { error: { param: "stream", code: "unknown_parameter", message: "Unknown parameter: 'stream'." } },
        { status: 400 },
      );
    }
    if (model === "two-step-strict") {
      if (body.stream === true) {
        return Response.json({ error: { message: "streaming is unsupported" } }, { status: 400 });
      }
      if (body.stream === false) {
        return Response.json(
          { detail: [{ loc: ["body", "stream"], msg: "Extra inputs are not permitted", type: "extra_forbidden" }] },
          { status: 422 },
        );
      }
    }
    if (model === "value-only" && body.stream === true) {
      return Response.json(
        { error: { param: "stream", code: "unsupported_value", message: "stream must be false" } },
        { status: 400 },
      );
    }

    return Response.json({
      choices: [{ message: { role: "assistant", content: "stream" in body ? `stream=${String(body.stream)}` : "stream=omitted" }, finish_reason: "stop" }],
    });
  });

  const base = "http://127.0.0.1:8000/v1";
  const msg = [{ role: "user" as const, content: "hi" }];

  seenBodies.length = 0;
  const r1 = await callChatCompletions({ endpoint: base, model: "strict-param-unknown", messages: msg });
  assert.equal(r1.mode, "fallback");
  assert.equal(r1.content, "stream=omitted");
  assert.equal(seenBodies.length, 2);
  assert.equal(seenBodies[0]!.stream, true);
  assert.equal("stream" in seenBodies[1]!, false);

  seenBodies.length = 0;
  const r2 = await callChatCompletions({ endpoint: base, model: "two-step-strict", messages: msg });
  assert.equal(r2.mode, "fallback");
  assert.equal(r2.content, "stream=omitted");
  assert.equal(seenBodies.length, 3);
  assert.equal(seenBodies[0]!.stream, true);
  assert.equal(seenBodies[1]!.stream, false);
  assert.equal("stream" in seenBodies[2]!, false);

  seenBodies.length = 0;
  const r3 = await callChatCompletions({ endpoint: base, model: "value-only", messages: msg });
  assert.equal(r3.mode, "fallback");
  assert.equal(r3.content, "stream=false");
  assert.equal(seenBodies.length, 2);
  assert.equal(seenBodies[0]!.stream, true);
  assert.equal(seenBodies[1]!.stream, false);
});

test("parseChatSseStream supports multiline data: events, bare CR delimiters, split CRLF boundaries, and EOF flush", async () => {
  const fromChunks = (chunks: string[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(Buffer.from(c, "utf8"));
        controller.close();
      },
    });

  // 1. Multiline JSON split across multiple `data:` lines within one event (LF, 1-byte chunks)
  const multilineSse = [
    "data: {",
    'data:   "choices": [',
    'data:     {"delta": {"content": "multi-line ok"}, "finish_reason": "stop"}',
    "data:   ]",
    "data: }",
    "",
    "data: {",
    'data:   "choices": [],',
    'data:   "usage": {"prompt_tokens": 5, "completion_tokens": 3, "total_tokens": 8}',
    "data: }",
    "",
    "data: [DONE]",
    "",
    "",
  ].join("\n");
  const rMulti = await parseChatSseStream(chunkedReadable(Buffer.from(multilineSse, "utf8"), 1));
  assert.equal(rMulti.content, "multi-line ok");
  assert.equal(rMulti.finishReason, "stop");
  assert.equal(rMulti.sawDone, true);
  assert.deepEqual(rMulti.usage, { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 });

  // 2. CR-only (`\r`) delimited SSE stream (both single chunk and 1-byte chunks)
  const crSse =
    `data: ${JSON.stringify({ choices: [{ delta: { content: "cr-only" }, finish_reason: "stop" }] })}\r\r`
    + "data: [DONE]\r\r";
  for (const chunkSize of [1024, 1]) {
    const rCr = await parseChatSseStream(chunkedReadable(Buffer.from(crSse, "utf8"), chunkSize));
    assert.equal(rCr.content, "cr-only", `chunkSize=${chunkSize}`);
    assert.equal(rCr.finishReason, "stop", `chunkSize=${chunkSize}`);
    assert.equal(rCr.sawDone, true, `chunkSize=${chunkSize}`);
  }

  // 3. CRLF (`\r\n`) split across chunk boundary inside a multiline event MUST be ONE line break, not an empty dispatch line
  const splitCrlf = await parseChatSseStream(fromChunks([
    'data: {"choices":[\r',
    '\ndata: {"delta":{"content":"split-crlf"},"finish_reason":"stop"}]}\r',
    '\n\r',
    '\ndata: [DONE]\r',
    '\n\r',
    '\n',
  ]));
  assert.equal(splitCrlf.content, "split-crlf");
  assert.equal(splitCrlf.finishReason, "stop");
  assert.equal(splitCrlf.sawDone, true);

  // 4. EOF flush when stream closes after `data: [DONE]` without a trailing blank line
  const eofNoBlank = await parseChatSseStream(chunkedReadable(Buffer.from(
    `data: ${JSON.stringify({ choices: [{ delta: { content: "eof-ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]`,
    "utf8",
  ), 1));
  assert.equal(eofNoBlank.content, "eof-ok");
  assert.equal(eofNoBlank.sawDone, true);
});

test("parseChatSseStream and callChatCompletions finalize immediately on [DONE] even if body stays open", async (t) => {
  const makeOpenStream = (payload: string, onCancel: () => void) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from(payload, "utf8"));
        // Intentionally NEVER calls controller.close()
      },
      cancel() {
        onCancel();
      },
    });

  // 1. Direct parseChatSseStream with LF open body
  let cancelledDirect = false;
  const openPayload =
    `data: ${JSON.stringify({ choices: [{ delta: { content: "done-fast" }, finish_reason: "stop" }] })}\n\n`
    + "data: [DONE]\n\n";
  const t0 = performance.now();
  const parsed = await parseChatSseStream(makeOpenStream(openPayload, () => { cancelledDirect = true; }));
  assert.equal(parsed.content, "done-fast");
  assert.equal(parsed.finishReason, "stop");
  assert.equal(parsed.sawDone, true);
  assert.equal(cancelledDirect, true);
  assert.ok(performance.now() - t0 < 500, "direct parseChatSseStream hung after [DONE]");

  // 2. Direct parseChatSseStream with bare-CR open body
  let cancelledCr = false;
  const openCrPayload =
    `data: ${JSON.stringify({ choices: [{ delta: { content: "done-cr" }, finish_reason: "stop" }] })}\r\r`
    + "data: [DONE]\r\r";
  const parsedCr = await parseChatSseStream(makeOpenStream(openCrPayload, () => { cancelledCr = true; }));
  assert.equal(parsedCr.content, "done-cr");
  assert.equal(parsedCr.sawDone, true);
  assert.equal(cancelledCr, true);

  // 3. End-to-end callChatCompletions with tight idleTimeoutMs: completes without idle timeout!
  let cancelledFetch = false;
  t.mock.method(globalThis, "fetch", async () =>
    new Response(makeOpenStream(openPayload, () => { cancelledFetch = true; }), {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    }),
  );
  const reply = await callChatCompletions({
    endpoint: "http://127.0.0.1:8000/v1",
    model: "m",
    idleTimeoutMs: 80,
    messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(reply.mode, "stream");
  assert.equal(reply.content, "done-fast");
  assert.equal(reply.finishReason, "stop");
  assert.equal(reply.sawDone, true);
  assert.equal(cancelledFetch, true);
});

test("probeModels rejects HTTP 200 error envelopes and unrecognized shapes while accepting recognized empty catalogs", async (t) => {
  let payload: unknown = [];
  t.mock.method(globalThis, "fetch", async () => Response.json(payload, { status: 200 }));

  // 1. Explicit HTTP 200 error envelopes MUST fail with status 200 and redacted error message
  payload = { error: { message: "backend disconnected" } };
  const errObj = await probeModels({ endpoint: "http://127.0.0.1:8000/v1" });
  assert.equal(errObj.ok, false);
  assert.equal(errObj.status, 200);
  assert.deepEqual(errObj.models, []);
  assert.match(errObj.error ?? "", /backend disconnected/);

  const secret = "sk-live-secret-models-999";
  payload = { error: `upstream auth failed for ${secret}` };
  const errStr = await probeModels({ endpoint: "https://api.example.com/v1", apiKey: secret });
  assert.equal(errStr.ok, false);
  assert.equal(errStr.status, 200);
  assert.equal(errStr.error?.includes(secret), false);
  assert.equal(errStr.error?.includes("[REDACTED]"), true);

  payload = { error: { message: "gateway down" }, data: [] };
  const errWithData = await probeModels({ endpoint: "http://127.0.0.1:8000/v1" });
  assert.equal(errWithData.ok, false);
  assert.equal(errWithData.status, 200);
  assert.match(errWithData.error ?? "", /gateway down/);

  // 2. Unrecognized JSON shapes MUST fail with status 200
  for (const bad of [{ status: "ok" }, { foo: 1 }, { data: "not-an-array" }, { models: null }, "string", 123, null, true]) {
    payload = bad;
    const res = await probeModels({ endpoint: "http://127.0.0.1:8000/v1" });
    assert.equal(res.ok, false, JSON.stringify(bad));
    assert.equal(res.status, 200, JSON.stringify(bad));
    assert.deepEqual(res.models, [], JSON.stringify(bad));
    assert.ok(res.error !== null && res.error !== "", JSON.stringify(bad));
  }

  // 3. Recognized empty catalogs MUST still succeed with models: []
  for (const empty of [[], { data: [] }, { models: [] }, { error: null, data: [] }]) {
    payload = empty;
    const res = await probeModels({ endpoint: "http://127.0.0.1:8000/v1" });
    assert.equal(res.ok, true, JSON.stringify(empty));
    assert.equal(res.status, 200, JSON.stringify(empty));
    assert.deepEqual(res.models, [], JSON.stringify(empty));
    assert.equal(res.error, null, JSON.stringify(empty));
  }
});

test("normalizeUsage distinguishes nested reasoning breakdowns from standalone top-level reasoning_tokens", async (t) => {
  let rawUsage: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: rawUsage,
  }));
  const run = () => callChatCompletions({ endpoint: "http://localhost/v1", model: "m", messages: [{ role: "user", content: "hi" }] });

  // Nested breakdown: NOT marked separate
  rawUsage = { prompt_tokens: 100, completion_tokens: 1700, completion_tokens_details: { reasoning_tokens: 1650 }, total_tokens: 1800 };
  const nested = (await run()).usage;
  assert.deepEqual(nested, { prompt_tokens: 100, completion_tokens: 1700, reasoning_tokens: 1650, total_tokens: 1800 });

  // Top-level reasoning_tokens already accounted for in total_tokens (prompt + completion === total): NOT marked separate
  rawUsage = { prompt_tokens: 100, completion_tokens: 1700, reasoning_tokens: 1650, total_tokens: 1800 };
  const topIncluded = (await run()).usage;
  assert.deepEqual(topIncluded, { prompt_tokens: 100, completion_tokens: 1700, reasoning_tokens: 1650, total_tokens: 1800 });

  // Standalone top-level reasoning_tokens without total_tokens: marked separate
  rawUsage = { prompt_tokens: 100, completion_tokens: 200, reasoning_tokens: 500 };
  const topSeparate = (await run()).usage;
  assert.deepEqual(topSeparate, { prompt_tokens: 100, completion_tokens: 200, reasoning_tokens: 500, reasoning_tokens_separate: true });

  // Responses nested output_tokens_details.reasoning_tokens: NOT marked separate
  const resp = parseResponsesBody({
    status: "completed",
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
    usage: { input_tokens: 100, output_tokens: 1700, output_tokens_details: { reasoning_tokens: 1650 }, total_tokens: 1800 },
  });
  assert.deepEqual(resp.usage, { prompt_tokens: 100, completion_tokens: 1700, reasoning_tokens: 1650, total_tokens: 1800 });

  // Helium #5: mirrored top-level + nested reasoning_tokens > completion_tokens without total_tokens MUST be separate
  rawUsage = {
    prompt_tokens: 100,
    completion_tokens: 200,
    reasoning_tokens: 500,
    completion_tokens_details: { reasoning_tokens: 500 },
  };
  assert.deepEqual((await run()).usage, {
    prompt_tokens: 100,
    completion_tokens: 200,
    reasoning_tokens: 500,
    reasoning_tokens_separate: true,
  });

  // Helium #5: mirrored top-level + nested reasoning_tokens with additive total (prompt + completion + reasoning === total) MUST be separate
  rawUsage = {
    prompt_tokens: 100,
    completion_tokens: 200,
    reasoning_tokens: 150,
    completion_tokens_details: { reasoning_tokens: 150 },
    total_tokens: 450,
  };
  assert.deepEqual((await run()).usage, {
    prompt_tokens: 100,
    completion_tokens: 200,
    reasoning_tokens: 150,
    total_tokens: 450,
    reasoning_tokens_separate: true,
  });

  // Mirrored top-level + nested reasoning_tokens <= completion_tokens without total_tokens stays non-separate
  rawUsage = {
    prompt_tokens: 100,
    completion_tokens: 1700,
    reasoning_tokens: 1650,
    completion_tokens_details: { reasoning_tokens: 1650 },
  };
  assert.deepEqual((await run()).usage, {
    prompt_tokens: 100,
    completion_tokens: 1700,
    reasoning_tokens: 1650,
  });
});

test("parseChatSseStream merges usage snapshots monotonically without wiping prior counters (Sol #1 + Astra #7)", async () => {
  const send = (...frames: unknown[]) => {
    const text = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n";
    return parseChatSseStream(chunkedReadable(Buffer.from(text, "utf8"), 1));
  };

  // Sol #1: trailing partial { completion_tokens: 1 } must NOT wipe { total_tokens: 9001 }
  const sol1 = await send(
    { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage: { total_tokens: 9001 } },
    { choices: [], usage: { completion_tokens: 1 } },
  );
  assert.deepEqual(sol1.usage, { completion_tokens: 1, total_tokens: 9001 });

  // Astra #7: trailing { completion_tokens: 75 } must NOT wipe { prompt_tokens: 1500, completion_tokens: 75, total_tokens: 1575 }
  const astra7 = await send(
    { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1500, completion_tokens: 75, total_tokens: 1575 } },
    { choices: [], usage: { completion_tokens: 75 } },
  );
  assert.deepEqual(astra7.usage, { prompt_tokens: 1500, completion_tokens: 75, total_tokens: 1575 });

  // Decreasing counters are clamped via Math.max while growing counters advance
  const mono = await send(
    { choices: [{ delta: { content: "a" } }], usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 } },
    { choices: [{ delta: { content: "b" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 80, total_tokens: 500 } },
  );
  assert.deepEqual(mono.usage, { prompt_tokens: 1000, completion_tokens: 80, total_tokens: 1050 });

  // reasoning_tokens_separate preserved across partial trailing frame and additive total, resolved when final total proves inclusion
  const sepPreserved = await send(
    { choices: [{ delta: { content: "a" } }], usage: { prompt_tokens: 100, completion_tokens: 200, reasoning_tokens: 500 } },
    { choices: [{ delta: { content: "b" }, finish_reason: "stop" }], usage: { completion_tokens: 250 } },
  );
  assert.deepEqual(sepPreserved.usage, {
    prompt_tokens: 100,
    completion_tokens: 250,
    reasoning_tokens: 500,
    reasoning_tokens_separate: true,
  });

  const sepAdditiveNotCleared = mergeUsage(
    { prompt_tokens: 100, completion_tokens: 200, reasoning_tokens: 50, total_tokens: 350, reasoning_tokens_separate: true },
    { completion_tokens: 250 },
  );
  assert.deepEqual(sepAdditiveNotCleared, {
    prompt_tokens: 100,
    completion_tokens: 250,
    reasoning_tokens: 50,
    total_tokens: 350,
    reasoning_tokens_separate: true,
  });

  const sepResolved = await send(
    { choices: [{ delta: { content: "a" } }], usage: { prompt_tokens: 100, completion_tokens: 1700, reasoning_tokens: 1650 } },
    { choices: [{ delta: { content: "b" }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 1700, reasoning_tokens: 1650, total_tokens: 1800 } },
  );
  assert.deepEqual(sepResolved.usage, {
    prompt_tokens: 100,
    completion_tokens: 1700,
    reasoning_tokens: 1650,
    total_tokens: 1800,
  });

  // SSE event: error merges partial usage with prior frame rather than wiping it
  const errSse =
    `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }], usage: { total_tokens: 5000 } })}\n\n`
    + `event: error\ndata: ${JSON.stringify({ message: "boom", usage: { completion_tokens: 2 } })}\n\n`;
  await assert.rejects(
    () => parseChatSseStream(chunkedReadable(Buffer.from(errSse, "utf8"), 1)),
    (err: unknown) => {
      assert.ok(err instanceof ProtocolError);
      assert.deepEqual(err.usage, { completion_tokens: 2, total_tokens: 5000 });
      return true;
    },
  );
});

test("streamMode='omit' routes text/event-stream responses to SSE parser (Astra #14)", async (t) => {
  const seenBodies: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    seenBodies.push(body);
    if ("stream" in body) {
      return Response.json(
        { error: { param: "stream", code: "unknown_parameter", message: "Unknown parameter: 'stream'." } },
        { status: 400 },
      );
    }
    const sse =
      `data: ${JSON.stringify({ choices: [{ delta: { content: "ok-omit-sse" }, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 } })}\n\n`
      + "data: [DONE]\n\n";
    return new Response(chunkedReadable(Buffer.from(sse, "utf8"), 4), {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    });
  });

  const res = await callChatCompletions({
    endpoint: "http://127.0.0.1:8000/v1",
    model: "omit-sse-model",
    messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(seenBodies.length, 2);
  assert.equal(seenBodies[0]!.stream, true);
  assert.equal("stream" in seenBodies[1]!, false);
  assert.equal(res.mode, "stream");
  assert.equal(res.content, "ok-omit-sse");
  assert.equal(res.usedStreamOptions, false);
  assert.equal(res.negotiated?.streamMode, "omit");
  assert.deepEqual(res.usage, { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 });
});

test("callChatCompletions returns and reuses negotiated params without repeat 400s and refreshes idle timeout on retry (GLM #1)", async (t) => {
  const seenBodies: Array<Record<string, unknown>> = [];
  let slowAttempt = 0;

  t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    seenBodies.push(body);
    const model = String(body.model ?? "");

    if (model === "strict-combo") {
      if (body.max_tokens !== undefined) {
        return Response.json({ error: { param: "max_tokens", message: "Unsupported parameter: 'max_tokens'" } }, { status: 400 });
      }
      if (body.stream === true) {
        return Response.json({ error: { param: "stream", code: "unsupported_value", message: "stream must be false" } }, { status: 400 });
      }
      if (body.reasoning_effort === "max") {
        return Response.json({ error: { param: "reasoning_effort", message: "Invalid value: 'max'. Supported values: low, medium, high" } }, { status: 400 });
      }
      return Response.json({
        choices: [{ message: { role: "assistant", content: "ok-combo" }, finish_reason: "stop" }],
      });
    }

    if (model === "omit-effort-model") {
      if (body.reasoning_effort !== undefined) {
        return Response.json({ error: { param: "reasoning_effort", message: "Unknown parameter: 'reasoning_effort'" } }, { status: 400 });
      }
      return Response.json({
        choices: [{ message: { role: "assistant", content: "ok-omit-effort" }, finish_reason: "stop" }],
      });
    }

    if (model === "slow-retry-touch") {
      slowAttempt += 1;
      await new Promise<void>((r) => setTimeout(r, 80));
      if (body.max_tokens !== undefined) {
        return Response.json({ error: { param: "max_tokens", message: "Unsupported parameter: 'max_tokens'" } }, { status: 400 });
      }
      return Response.json({
        choices: [{ message: { role: "assistant", content: "ok-slow-retry" }, finish_reason: "stop" }],
      });
    }

    return Response.json({
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    });
  });

  const base = "http://127.0.0.1:8000/v1";
  const msg = [{ role: "user" as const, content: "hi" }];

  // 1. Negotiate max_completion_tokens + stream:false + effort downgrade, then reuse negotiated with 0 repeat 400s
  seenBodies.length = 0;
  const r1 = await callChatCompletions({ endpoint: base, model: "strict-combo", maxOutputTokens: 64, effort: "max", messages: msg });
  assert.equal(r1.content, "ok-combo");
  assert.equal(seenBodies.length, 4);
  assert.deepEqual(r1.negotiated, {
    useMaxCompletionTokens: true,
    streamMode: "false",
    effort: "high",
    omitEffort: false,
  });

  seenBodies.length = 0;
  const r2 = await callChatCompletions({
    endpoint: base,
    model: "strict-combo",
    maxOutputTokens: 64,
    effort: "max",
    negotiated: r1.negotiated,
    messages: msg,
  });
  assert.equal(r2.content, "ok-combo");
  assert.equal(seenBodies.length, 1);
  assert.equal(seenBodies[0]!.max_completion_tokens, 64);
  assert.equal(seenBodies[0]!.max_tokens, undefined);
  assert.equal(seenBodies[0]!.stream, false);
  assert.equal(seenBodies[0]!.reasoning_effort, "high");

  // 2. Negotiate omitEffort: true, then reuse with 0 repeat 400s
  seenBodies.length = 0;
  const oe1 = await callChatCompletions({ endpoint: base, model: "omit-effort-model", effort: "max", messages: msg });
  assert.equal(oe1.content, "ok-omit-effort");
  assert.equal(seenBodies.length, 3);
  assert.deepEqual(oe1.negotiated, {
    useMaxCompletionTokens: false,
    streamMode: "true",
    omitEffort: true,
  });

  seenBodies.length = 0;
  const oe2 = await callChatCompletions({
    endpoint: base,
    model: "omit-effort-model",
    effort: "max",
    negotiated: oe1.negotiated,
    messages: msg,
  });
  assert.equal(oe2.content, "ok-omit-effort");
  assert.equal(seenBodies.length, 1);
  assert.equal("reasoning_effort" in seenBodies[0]!, false);

  // 3. tc.touch() refreshes idle timer on each retry iteration (2 x 80ms = 160ms > 120ms idleTimeoutMs succeeds!)
  slowAttempt = 0;
  const slowRes = await callChatCompletions({
    endpoint: base,
    model: "slow-retry-touch",
    maxOutputTokens: 64,
    idleTimeoutMs: 120,
    messages: msg,
  });
  assert.equal(slowRes.content, "ok-slow-retry");
  assert.equal(slowAttempt, 2);
});

test("parseResponsesBody attaches structured code and incompleteReason on ProtocolError (GLM #2 + Sol #11 + Astra #17)", () => {
  assert.throws(
    () => parseResponsesBody({
      status: "incomplete",
      incomplete_details: { reason: "content_filter" },
      output: [],
    }),
    (err: unknown) => {
      assert.ok(err instanceof ProtocolError);
      assert.equal(err.code, "INCOMPLETE");
      assert.equal(err.incompleteReason, "content_filter");
      assert.match(err.message, /responses status not completed: incomplete \(content_filter\)/);
      return true;
    },
  );

  assert.throws(
    () => parseResponsesBody({
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output: [],
    }),
    (err: unknown) => {
      assert.ok(err instanceof ProtocolError);
      assert.equal(err.code, "INCOMPLETE");
      assert.equal(err.incompleteReason, "max_output_tokens");
      assert.match(err.message, /responses status not completed: incomplete \(max_output_tokens\)/);
      return true;
    },
  );

  assert.throws(
    () => parseResponsesBody({ status: "incomplete", output: [] }),
    (err: unknown) => {
      assert.ok(err instanceof ProtocolError);
      assert.equal(err.code, "INCOMPLETE");
      assert.equal(err.incompleteReason, undefined);
      assert.equal(err.message, "responses status not completed: incomplete");
      return true;
    },
  );

  assert.throws(
    () => parseResponsesBody({
      status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "nope" }] }],
    }),
    (err: unknown) => {
      assert.ok(err instanceof ProtocolError);
      assert.equal(err.code, "EMPTY_OUTPUT");
      return true;
    },
  );

  assert.throws(
    () => parseResponsesBody({ status: "completed", output: [] }),
    (err: unknown) => {
      assert.ok(err instanceof ProtocolError);
      assert.equal(err.code, "EMPTY_OUTPUT");
      return true;
    },
  );

  assert.throws(
    () => parseResponsesBody({ status: "failed", output: [] }),
    (err: unknown) => {
      assert.ok(err instanceof ProtocolError);
      assert.equal(err.code, undefined);
      assert.equal(err.incompleteReason, undefined);
      return true;
    },
  );
});

test("parseChatSseStream treats empty choices: [] frames without usage as inert control frames (GLM #3)", async () => {
  let progressTicks = 0;
  const sse = [
    `data: ${JSON.stringify({ choices: [], prompt_filter_results: [{ prompt_index: 0 }] })}`,
    "",
    `data: ${JSON.stringify({ choices: [{ delta: { content: "azure-ok" }, finish_reason: "stop" }] })}`,
    "",
    `data: ${JSON.stringify({ choices: [], prompt_filter_results: [] })}`,
    "",
    "data: [DONE]",
    "",
    "",
  ].join("\n");

  const parsed = await parseChatSseStream(chunkedReadable(Buffer.from(sse, "utf8"), 1), {
    onProgress: () => { progressTicks += 1; },
  });
  assert.equal(parsed.content, "azure-ok");
  assert.equal(parsed.finishReason, "stop");
  assert.equal(parsed.sawDone, true);
  assert.equal(parsed.usage, null);
  // Only the substantive content/finish frame and [DONE] advance progress; empty choices: [] without usage do NOT (M14)
  assert.equal(progressTicks, 2);

  // Empty choices: [] WITH usage DOES count as substantive progress (M14)
  let usageTicks = 0;
  const sseWithUsage = [
    `data: ${JSON.stringify({ choices: [] })}`,
    "",
    `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}`,
    "",
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}`,
    "",
    "data: [DONE]",
    "",
    "",
  ].join("\n");
  const parsedWithUsage = await parseChatSseStream(chunkedReadable(Buffer.from(sseWithUsage, "utf8"), 1), {
    onProgress: () => { usageTicks += 1; },
  });
  assert.deepEqual(parsedWithUsage.usage, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
  assert.equal(usageTicks, 3);

  // A stream containing ONLY empty choices: [] frames and [DONE] still fails closed as truncated
  const emptyOnly = `data: ${JSON.stringify({ choices: [] })}\n\ndata: [DONE]\n\n`;
  await assert.rejects(
    () => parseChatSseStream(chunkedReadable(Buffer.from(emptyOnly, "utf8"), 1)),
    (err: unknown) => err instanceof ProtocolError && /truncated SSE stream/i.test(err.message),
  );
});

test("parseChatSseStream tracks line bytes incrementally in O(N) across 1-byte chunks (Sol #10)", async (t) => {
  const payload = "a".repeat(32_768);
  const frameLine = `data: ${JSON.stringify({ choices: [{ delta: { content: payload }, finish_reason: "stop" }] })}`;
  const sse = `${frameLine}\n\ndata: [DONE]\n\n`;
  assert.ok(Buffer.byteLength(sse, "utf8") >= 32_851);

  let measuredChars = 0;
  const origByteLength = Buffer.byteLength.bind(Buffer);
  t.mock.method(Buffer, "byteLength", ((str: string | NodeJS.ArrayBufferView | ArrayBuffer | SharedArrayBuffer, enc?: BufferEncoding) => {
    if (typeof str === "string") measuredChars += str.length;
    return origByteLength(str as string, enc);
  }) as typeof Buffer.byteLength);

  const parsed = await parseChatSseStream(chunkedReadable(Buffer.from(sse, "utf8"), 1));
  assert.equal(parsed.content, payload);
  assert.equal(parsed.sawDone, true);
  // Linear O(N): total measured chars should be ~N, nowhere near quadratic N*(N+1)/2 (~539M)
  assert.ok(measuredChars < sse.length * 3, `expected O(N) byteLength work, measured ${measuredChars} chars for ${sse.length}-byte stream`);

  // Exact maxLineBytes boundary with multi-byte UTF-8 (4-byte emoji) delivered in 1-byte chunks
  const emojiLine = `data: ${JSON.stringify({ choices: [{ delta: { content: "🚀".repeat(8) }, finish_reason: "stop" }] })}`;
  const exactBytes = origByteLength(emojiLine, "utf8");
  const emojiSse = `${emojiLine}\n\ndata: [DONE]\n\n`;
  const okExact = await parseChatSseStream(chunkedReadable(Buffer.from(emojiSse, "utf8"), 1), {
    maxLineBytes: exactBytes,
  });
  assert.equal(okExact.content, "🚀".repeat(8));

  await assert.rejects(
    () => parseChatSseStream(chunkedReadable(Buffer.from(emojiSse, "utf8"), 1), {
      maxLineBytes: exactBytes - 1,
    }),
    (err: unknown) => err instanceof ProtocolError && /SSE line exceeded/i.test(err.message),
  );
});

test("empty choices: [] frames without usage do not reset idle timeout (M14)", async (t) => {
  let interval: NodeJS.Timeout | undefined;
  t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const frame = Buffer.from(`data: ${JSON.stringify({ choices: [] })}\n\n`, "utf8");
        interval = setInterval(() => {
          try {
            controller.enqueue(frame);
          } catch {
            if (interval !== undefined) clearInterval(interval);
          }
        }, 20);
        init?.signal?.addEventListener("abort", () => {
          if (interval !== undefined) clearInterval(interval);
          try { controller.error(new Error("aborted")); } catch { /* already closed */ }
        }, { once: true });
      },
      cancel() {
        if (interval !== undefined) clearInterval(interval);
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  });

  try {
    await assert.rejects(
      () => callChatCompletions({
        endpoint: "http://127.0.0.1:8000/v1",
        model: "empty-choices-stall",
        messages: [{ role: "user", content: "hi" }],
        idleTimeoutMs: 90,
      }),
      (err: unknown) => err instanceof HttpClientError && err.abortReason === "idle",
    );
  } finally {
    if (interval !== undefined) clearInterval(interval);
  }
});

test("mergeUsage clears reasoning_tokens_separate when a later complete frame proves inclusion (M15 / Astra #12)", async () => {
  const send = (...frames: unknown[]) => {
    const text = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n";
    return parseChatSseStream(chunkedReadable(Buffer.from(text, "utf8"), 1));
  };

  // Astra #12 repro: reasoning+total frame followed by full prompt+completion+total frame without repeating reasoning_tokens
  const splitIncluded = await send(
    { choices: [{ delta: { content: "a" } }], usage: { reasoning_tokens: 1650, total_tokens: 1800 } },
    { choices: [{ delta: { content: "b" }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 1700, total_tokens: 1800 } },
  );
  assert.deepEqual(splitIncluded.usage, {
    prompt_tokens: 100,
    completion_tokens: 1700,
    reasoning_tokens: 1650,
    total_tokens: 1800,
  });

  // Stale/shrinking complete frame (next.total_tokens < prev.total_tokens) must NOT clear reasoning_tokens_separate
  const staleComplete = mergeUsage(
    { reasoning_tokens: 1650, total_tokens: 1800, reasoning_tokens_separate: true },
    { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 },
  );
  assert.deepEqual(staleComplete, {
    prompt_tokens: 100,
    completion_tokens: 200,
    reasoning_tokens: 1650,
    total_tokens: 1800,
    reasoning_tokens_separate: true,
  });

  // Complete frame whose completion_tokens < accumulated reasoning_tokens must NOT clear reasoning_tokens_separate
  const inconsistentReasoning = mergeUsage(
    { reasoning_tokens: 1650, total_tokens: 1800, reasoning_tokens_separate: true },
    { prompt_tokens: 100, completion_tokens: 1700, total_tokens: 1800 },
  );
  assert.deepEqual(inconsistentReasoning, {
    prompt_tokens: 100,
    completion_tokens: 1700,
    reasoning_tokens: 1650,
    total_tokens: 1800,
  });

  const reasoningExceedsCompletion = mergeUsage(
    { reasoning_tokens: 1650, total_tokens: 1800, reasoning_tokens_separate: true },
    { prompt_tokens: 200, completion_tokens: 1600, total_tokens: 1800 },
  );
  assert.deepEqual(reasoningExceedsCompletion, {
    prompt_tokens: 200,
    completion_tokens: 1600,
    reasoning_tokens: 1650,
    total_tokens: 1800,
    reasoning_tokens_separate: true,
  });
});

test("callChatCompletions persists omitStreamOptions across JSON, SSE, and ProtocolError retries (L1)", async (t) => {
  const seenHasStreamOptions: boolean[] = [];
  let responseMode: "json" | "sse" | "bad-json" = "json";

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
    if (responseMode === "json") {
      return Response.json({
        choices: [{ message: { role: "assistant", content: "ok-json" }, finish_reason: "stop" }],
      });
    }
    if (responseMode === "sse") {
      const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: "ok-sse" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
      return new Response(chunkedReadable(Buffer.from(sse, "utf8"), 8), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    return new Response("{not valid json", {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });

  const base = "http://127.0.0.1:8000/v1";
  const messages = [{ role: "user" as const, content: "hi" }];

  // 1. JSON response persists omitStreamOptions: true
  responseMode = "json";
  seenHasStreamOptions.length = 0;
  const r1 = await callChatCompletions({ endpoint: base, model: "m", messages });
  assert.equal(r1.mode, "json");
  assert.equal(r1.usedStreamOptions, false);
  assert.equal(r1.negotiated?.omitStreamOptions, true);
  assert.deepEqual(seenHasStreamOptions, [true, false]);

  const r2 = await callChatCompletions({ endpoint: base, model: "m", messages, negotiated: r1.negotiated });
  assert.equal(r2.content, "ok-json");
  assert.equal(r2.negotiated?.omitStreamOptions, true);
  assert.deepEqual(seenHasStreamOptions, [true, false, false]);

  // 2. SSE response persists omitStreamOptions: true
  responseMode = "sse";
  seenHasStreamOptions.length = 0;
  const s1 = await callChatCompletions({ endpoint: base, model: "m", messages });
  assert.equal(s1.mode, "stream");
  assert.equal(s1.negotiated?.omitStreamOptions, true);
  assert.deepEqual(seenHasStreamOptions, [true, false]);

  const s2 = await callChatCompletions({ endpoint: base, model: "m", messages, negotiated: s1.negotiated });
  assert.equal(s2.content, "ok-sse");
  assert.equal(s2.negotiated?.omitStreamOptions, true);
  assert.deepEqual(seenHasStreamOptions, [true, false, false]);

  // 3. ProtocolError preserves omitStreamOptions: true for retry
  responseMode = "bad-json";
  seenHasStreamOptions.length = 0;
  let capturedNeg: unknown;
  await assert.rejects(
    () => callChatCompletions({ endpoint: base, model: "m", messages }),
    (err: unknown) => {
      assert.ok(err instanceof ProtocolError);
      assert.equal(err.negotiated?.omitStreamOptions, true);
      capturedNeg = err.negotiated;
      return true;
    },
  );
  assert.deepEqual(seenHasStreamOptions, [true, false]);

  responseMode = "json";
  const recovered = await callChatCompletions({
    endpoint: base,
    model: "m",
    messages,
    negotiated: capturedNeg as NonNullable<typeof r1.negotiated>,
  });
  assert.equal(recovered.content, "ok-json");
  assert.deepEqual(seenHasStreamOptions, [true, false, false]);
});

test("callChatCompletions chunks idle timeouts > 2^31-1 ms without premature abort (L11 / Astra #19)", async (t) => {
  const MAX_32BIT_MS = 2_147_483_647;
  const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000; // 2,592,000,000 ms

  let fakeNow = 1000;
  t.mock.method(performance, "now", () => fakeNow);

  type Scheduled = { id: number; delay: number; fn: () => void; cleared: boolean };
  const scheduled: Scheduled[] = [];
  let nextId = 1;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;

  t.mock.method(globalThis, "setTimeout", ((fn: (...args: unknown[]) => void, delay?: number) => {
    const entry: Scheduled = { id: nextId++, delay: Number(delay ?? 0), fn: () => fn(), cleared: false };
    scheduled.push(entry);
    return {
      id: entry.id,
      unref() { return this; },
      ref() { return this; },
    } as unknown as NodeJS.Timeout;
  }) as typeof globalThis.setTimeout);

  t.mock.method(globalThis, "clearTimeout", ((handle: unknown) => {
    const id = (handle as { id?: number } | undefined)?.id;
    const found = scheduled.find((s) => s.id === id);
    if (found) found.cleared = true;
  }) as typeof globalThis.clearTimeout);

  let capturedSignal: AbortSignal | undefined;
  t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    capturedSignal = init?.signal ?? undefined;
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  });

  try {
    const promise = callChatCompletions({
      endpoint: "http://127.0.0.1:8000/v1",
      model: "long-idle",
      messages: [{ role: "user", content: "hi" }],
      idleTimeoutMs: THIRTY_DAYS_MS,
    });

    // Wait a microtask for fetch + touch() to register timers
    await Promise.resolve();
    const activeAfterStart = scheduled.filter((s) => !s.cleared);
    assert.equal(activeAfterStart.length, 1);
    assert.equal(activeAfterStart[0]!.delay, MAX_32BIT_MS);
    assert.equal(capturedSignal?.aborted, false);

    // Fire first 2^31-1 ms chunk: must NOT abort yet, must re-arm for remaining 444,516,353 ms
    fakeNow += MAX_32BIT_MS;
    activeAfterStart[0]!.fn();
    assert.equal(capturedSignal?.aborted, false);

    const activeAfterChunk1 = scheduled.filter((s) => !s.cleared && s.id !== activeAfterStart[0]!.id);
    assert.equal(activeAfterChunk1.length, 1);
    assert.equal(activeAfterChunk1[0]!.delay, THIRTY_DAYS_MS - MAX_32BIT_MS);

    // Fire second chunk at full 30 days: NOW aborts with reason "idle"
    fakeNow += THIRTY_DAYS_MS - MAX_32BIT_MS;
    activeAfterChunk1[0]!.fn();
    assert.equal(capturedSignal?.aborted, true);

    await assert.rejects(
      () => promise,
      (err: unknown) => err instanceof HttpClientError && err.abortReason === "idle",
    );
  } finally {
    // Restore is automatic via t.mock, keep references live so TS doesn't flag unused
    void origSetTimeout;
    void origClearTimeout;
  }
});

test("P5.9 M11: repeated zero-usage empty-choice SSE frames do not refresh idle timer; strictly advancing counters do", async (t) => {
  // 1. Direct parseChatSseStream onProgress count: zero-usage frames and duplicate counters do NOT call onProgress
  let progressCalls = 0;
  const zeroSse = [
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}`,
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}`,
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 } })}`,
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 } })}`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}`,
    "data: [DONE]",
  ].join("\n\n") + "\n\n";
  await parseChatSseStream(chunkedReadable(Buffer.from(zeroSse, "utf8"), 32), {
    onProgress: () => { progressCalls += 1; },
  });
  // Exactly 3 progress events: advancing usage (10), substantive content+finish_reason, and [DONE]
  assert.equal(progressCalls, 3);

  // 2. End-to-end callChatCompletions with 60 ms idle limit aborts when only zero-usage empty-choice frames arrive every 15 ms
  const timers: Array<ReturnType<typeof setInterval>> = [];
  t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        const frame = enc.encode(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
        const iv = setInterval(() => {
          try { controller.enqueue(frame); } catch { clearInterval(iv); }
        }, 15);
        timers.push(iv);
        init?.signal?.addEventListener("abort", () => {
          clearInterval(iv);
          try { controller.error(new Error("aborted")); } catch {}
        }, { once: true });
      },
    });
    return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  });
  try {
    await assert.rejects(
      () => callChatCompletions({
        endpoint: "http://127.0.0.1:8000/v1",
        model: "idle-zero",
        messages: [{ role: "user", content: "hi" }],
        idleTimeoutMs: 60,
      }),
      (err: unknown) => err instanceof HttpClientError && err.abortReason === "idle",
    );
  } finally {
    for (const iv of timers) clearInterval(iv);
  }
});

test("FINAL-r14 B6 (Astra M5): repeated identical SSE metadata (finish_reason/id/name) does not reset idle timer", async (t) => {
  const timers: NodeJS.Timeout[] = [];
  t.after(() => { for (const iv of timers) clearInterval(iv); });
  t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(enc.encode('data: {"choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"tc_1","type":"function","function":{"name":"read","arguments":""}}]}}]}\n\n'));
        const iv = setInterval(() => {
          try {
            controller.enqueue(enc.encode('data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"tc_1","type":"function","function":{"name":"read","arguments":""}}]}}]}\n\n'));
          } catch {
            clearInterval(iv);
          }
        }, 15);
        timers.push(iv);
        init?.signal?.addEventListener("abort", () => {
          clearInterval(iv);
          try { controller.error(new Error("aborted")); } catch {}
        }, { once: true });
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  });

  await assert.rejects(
    () => callChatCompletions({
      endpoint: "http://127.0.0.1:8000/v1",
      model: "idle-dup-meta",
      messages: [{ role: "user", content: "hi" }],
      idleTimeoutMs: 70,
    }),
    (err: unknown) => err instanceof HttpClientError && err.abortReason === "idle",
  );
});

test("FINAL-r15 B6 (R15-M10): duplicate tool_call.id across increasing indices throws ProtocolError immediately", async (t) => {
  mockFetchStream: {
    t.mock.method(globalThis, "fetch", async () => {
      const sse = [
        'data: {"choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"tc_dup","type":"function","function":{"name":"read","arguments":"{}"}}]}}]}',
        'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"tc_dup","type":"function","function":{"name":"read","arguments":"{}"}}]}}]}',
      ].join("\n\n") + "\n\n";
      const enc = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode(sse));
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });
    await assert.rejects(
      () => callChatCompletions({
        endpoint: "http://127.0.0.1:8000/v1",
        model: "dup-id-stream",
        messages: [{ role: "user", content: "hi" }],
        idleTimeoutMs: 5000,
      }),
      (err: unknown) => err instanceof ProtocolError && /duplicate tool_call id 'tc_dup'/.test(err.message),
    );
    break mockFetchStream;
  }
});

test("chat and responses transmit none..max reasoning_effort cleanly and fall back on 400/422 rejection", async (t) => {
  const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    seen.push({ url, body });
    const model = String(body.model ?? "");
    const effort = url.endsWith("/responses")
      ? ((body.reasoning as { effort?: string } | undefined)?.effort)
      : (body.reasoning_effort as string | undefined);

    if (model === "reject-none-400" && effort === "none") {
      return Response.json(
        { error: { message: "Invalid value: 'none'. Supported values for reasoning_effort: low, medium, high", param: "reasoning_effort" } },
        { status: 400 },
      );
    }
    if (model === "reject-none-422" && effort === "none") {
      return Response.json(
        { detail: [{ type: "literal_error", loc: ["body", "reasoning_effort"], msg: "Input should be 'low', 'medium' or 'high'" }] },
        { status: 422 },
      );
    }
    if (model === "reject-minimal-400" && effort === "minimal") {
      return Response.json(
        { error: { message: "Invalid value: 'minimal'. Supported values for reasoning_effort: low, medium, high", param: "reasoning_effort" } },
        { status: 400 },
      );
    }
    if (model === "reject-xhigh-400" && effort === "xhigh") {
      return Response.json(
        { error: { message: "invalid reasoning_effort: xhigh, expected low|medium|high" } },
        { status: 400 },
      );
    }
    if (model === "reject-xhigh-and-high-400" && (effort === "xhigh" || effort === "high")) {
      return Response.json(
        { error: { message: "unsupported parameter: reasoning_effort", param: "reasoning_effort" } },
        { status: 400 },
      );
    }
    if (url.endsWith("/responses")) {
      return Response.json({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
      });
    }
    return Response.json({
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    });
  });

  const base = "http://127.0.0.1:8000/v1";
  const msg = [{ role: "user" as const, content: "hi" }];

  for (const level of ["none", "low", "medium", "high", "max", "minimal", "xhigh"]) {
    seen.length = 0;
    await callChatCompletions({ endpoint: base, model: "accept-all", effort: level, messages: msg });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.body.reasoning_effort, level);

    seen.length = 0;
    await callResponses({ endpoint: base, model: "accept-all", effort: level, input: "hi" });
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0]!.body.reasoning, { effort: level });
  }

  for (const omitted of ["off", ""]) {
    seen.length = 0;
    await callChatCompletions({ endpoint: base, model: "accept-all", effort: omitted, messages: msg });
    assert.equal(seen.length, 1);
    assert.equal("reasoning_effort" in seen[0]!.body, false);

    seen.length = 0;
    await callResponses({ endpoint: base, model: "accept-all", effort: omitted, input: "hi" });
    assert.equal(seen.length, 1);
    assert.equal("reasoning" in seen[0]!.body, false);
  }

  seen.length = 0;
  await callChatCompletions({ endpoint: base, model: "reject-none-400", effort: "none", messages: msg });
  assert.equal(seen.length, 2);
  assert.equal(seen[0]!.body.reasoning_effort, "none");
  assert.equal("reasoning_effort" in seen[1]!.body, false);

  seen.length = 0;
  await callChatCompletions({ endpoint: base, model: "reject-none-422", effort: "none", messages: msg });
  assert.equal(seen.length, 2);
  assert.equal(seen[0]!.body.reasoning_effort, "none");
  assert.equal("reasoning_effort" in seen[1]!.body, false);

  seen.length = 0;
  await callChatCompletions({ endpoint: base, model: "reject-minimal-400", effort: "minimal", messages: msg });
  assert.equal(seen.length, 2);
  assert.equal(seen[0]!.body.reasoning_effort, "minimal");
  assert.equal("reasoning_effort" in seen[1]!.body, false);

  seen.length = 0;
  await callResponses({ endpoint: base, model: "reject-none-400", effort: "none", input: "hi" });
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0]!.body.reasoning, { effort: "none" });
  assert.equal("reasoning" in seen[1]!.body, false);

  seen.length = 0;
  await callChatCompletions({ endpoint: base, model: "reject-xhigh-400", effort: "xhigh", messages: msg });
  assert.equal(seen.length, 2);
  assert.deepEqual(seen.map((s) => s.body.reasoning_effort), ["xhigh", "high"]);

  seen.length = 0;
  await callResponses({ endpoint: base, model: "reject-xhigh-400", effort: "xhigh", input: "hi" });
  assert.equal(seen.length, 2);
  assert.deepEqual(seen.map((s) => (s.body.reasoning as { effort?: string } | undefined)?.effort), ["xhigh", "high"]);

  seen.length = 0;
  await callChatCompletions({ endpoint: base, model: "reject-xhigh-and-high-400", effort: "xhigh", messages: msg });
  assert.equal(seen.length, 3);
  assert.equal(seen[0]!.body.reasoning_effort, "xhigh");
  assert.equal(seen[1]!.body.reasoning_effort, "high");
  assert.equal("reasoning_effort" in seen[2]!.body, false);
});

test("semicolon-separated model error mentioning supported effort does not trigger xhigh retry or omit", async (t) => {
  const base = "http://127.0.0.1:8000/v1";
  const msg = [{ role: "user" as const, content: "hi" }];
  for (const wire of ["chat", "responses"] as const) {
    const field = wire === "chat" ? "reasoning_effort" : "reasoning.effort";
    for (const status of [400, 422]) {
      const seen: string[] = [];
      t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        seen.push(String(body.reasoning_effort ?? (body.reasoning as { effort?: string } | undefined)?.effort ?? "OMIT"));
        return Response.json(
          { error: { message: `Invalid model ID; ${field} is supported.` } },
          { status },
        );
      });
      await assert.rejects(
        () => wire === "chat"
          ? callChatCompletions({ endpoint: base, model: "m", effort: "xhigh", messages: msg })
          : callResponses({ endpoint: base, model: "m", effort: "xhigh", input: "hi" }),
        (err: unknown) => err instanceof HttpClientError && err.status === status,
      );
      assert.deepEqual(seen, ["xhigh"], `${wire} ${status}`);
    }
  }
});

test("callAnthropicMessages handles SSE tools, consecutive role merging, effort fallback, and probeModels anthropic headers", async (t) => {
  const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  let seq = 0;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const hdrs = Object.fromEntries(new Headers(init?.headers).entries());
    if (new URL(url).pathname.endsWith("/models")) {
      calls.push({ url, headers: hdrs, body: {} });
      return Response.json({ data: [{ id: "claude-sonnet-5-6" }] });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ url, headers: hdrs, body });
    seq += 1;
    if (seq <= 2) {
      return Response.json({ type: "error", error: { message: "output_config is not supported" } }, { status: 400 });
    }
    const sse = [
      `event: message_start`,
      `data: {"type":"message_start","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":5}}}`,
      ``,
      `event: content_block_start`,
      `data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}`,
      ``,
      `event: content_block_delta`,
      `data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"plan"}}`,
      ``,
      `data: {"type":"content_block_stop","index":0}`, ``,
      `event: content_block_start`,
      `data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}`,
      ``,
      `event: content_block_delta`,
      `data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"hi"}}`,
      ``,
      `data: {"type":"content_block_stop","index":1}`, ``,
      `event: content_block_start`,
      `data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"tu_1","name":"read","input":{}}}`,
      ``,
      `event: content_block_delta`,
      `data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"a.ts\\"}"}}`,
      ``,
      `data: {"type":"content_block_stop","index":2}`, ``,
      `event: message_delta`,
      `data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":7}}`,
      ``,
      `event: message_stop`,
      `data: {"type":"message_stop"}`,
      ``,
    ].join("\n");
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  });

  const res = await callAnthropicMessages({
    endpoint: "https://relay.example/v1",
    model: "claude-sonnet-5-6",
    apiKey: "sk-ant-test-key",
    effort: "xhigh",
    maxOutputTokens: 1024,
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "u1" },
      { role: "user", content: "u2" },
    ],
    tools: [{ type: "function", function: { name: "read", description: "read file", parameters: { type: "object" } } }],
  });
  assert.equal(calls.length, 3);
  assert.equal(calls[0]!.url, "https://relay.example/v1/messages");
  assert.equal(calls[0]!.headers["x-api-key"], "sk-ant-test-key");
  assert.equal(calls[0]!.headers["anthropic-version"], "2023-06-01");
  assert.equal(calls[0]!.body.system, "sys");
  assert.deepEqual(calls[0]!.body.output_config, { effort: "xhigh" });
  assert.equal((calls[0]!.body.messages as unknown[]).length, 1);
  assert.deepEqual(calls[1]!.body.output_config, { effort: "high" });
  assert.equal(calls[2]!.body.output_config, undefined);
  assert.equal(res.content, "hi");
  assert.equal(res.reasoning, "plan");
  assert.equal(res.finishReason, "tool_calls");
  assert.deepEqual(res.toolCalls, [{ index: 0, id: "tu_1", type: "function", function: { name: "read", arguments: "{\"path\":\"a.ts\"}" } }]);
  assert.deepEqual(res.usage, { prompt_tokens: 15, completion_tokens: 7, total_tokens: 22 });

  const probe = await probeModels({ endpoint: "https://relay.example/v1", apiKey: "sk-ant-test-key", wire: "anthropic" });
  assert.equal(probe.ok, true);
  assert.deepEqual(probe.models, ["claude-sonnet-5-6"]);
  assert.equal(new URL(calls[3]!.url).searchParams.get("limit"), "1000");
  assert.equal(calls[3]!.headers["x-api-key"], "sk-ant-test-key");
  assert.equal(calls[3]!.headers["anthropic-version"], "2023-06-01");
});

function sseStreamFromText(text: string): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(text));
      controller.close();
    },
  });
}

test("Anthropic codec and SSE parser reject truncated streams, bad tool_use input, duplicate index, post-stop deltas, conflicting stop_reason, oversized initialInput, and preserve error usage", async (t) => {
  // 1. Truncated SSE stream without message_stop throws ProtocolError with usage.
  const truncated = [
    `event: message_start`,
    `data: {"type":"message_start","message":{"usage":{"input_tokens":12}}}`,
    ``,
    `data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`, ``,
    `event: content_block_delta`,
    `data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hel"}}`,
    ``,
    `event: message_delta`,
    `data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}`,
    ``,
  ].join("\n");
  await assert.rejects(
    () => parseAnthropicSseStream(sseStreamFromText(truncated)),
    (err: unknown) => err instanceof ProtocolError && /truncated anthropic SSE/i.test(err.message) && err.usage?.total_tokens === 15,
  );

  // 2. Non-object tool_use.input rejected in both JSON and SSE.
  assert.throws(
    () => parseAnthropicMessageJson({
      role: "assistant",
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "tu_bad", name: "read", input: "not-an-object" }],
    }),
    (err: unknown) => err instanceof ProtocolError && /JSON object/.test(err.message),
  );
  const badInputSse = [
    `data: {"type":"message_start"}`, ``,
    `event: content_block_start`,
    `data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_bad","name":"read","input":[1,2,3]}}`,
    ``,
    `event: message_delta`,
    `data: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}`,
    ``,
    `event: message_stop`,
    `data: {"type":"message_stop"}`,
    ``,
  ].join("\n");
  await assert.rejects(
    () => parseAnthropicSseStream(sseStreamFromText(badInputSse)),
    (err: unknown) => err instanceof ProtocolError && /JSON object/.test(err.message),
  );

  // 3. initialInput enforces maxArgsBytes.
  const hugeInitial = [
    `data: {"type":"message_start"}`, ``,
    `event: content_block_start`,
    `data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_big","name":"write","input":{"p":"${"x".repeat(100)}"}}}`,
    ``,
    `event: message_stop`,
    `data: {"type":"message_stop"}`,
    ``,
  ].join("\n");
  await assert.rejects(
    () => parseAnthropicSseStream(sseStreamFromText(hugeInitial), { maxArgsBytes: 20 }),
    (err: unknown) => err instanceof ProtocolError && /exceeded 20 bytes/.test(err.message),
  );

  // 4. Duplicate block index rejected.
  const dupIdx = [
    `data: {"type":"message_start"}`, ``,
    `event: content_block_start`,
    `data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"a"}}`,
    ``,
    `event: content_block_start`,
    `data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"b"}}`,
    ``,
  ].join("\n");
  await assert.rejects(
    () => parseAnthropicSseStream(sseStreamFromText(dupIdx)),
    (err: unknown) => err instanceof ProtocolError && /duplicate content block index 0/.test(err.message),
  );

  // 5. Delta after stop_reason rejected.
  const postStop = [
    `data: {"type":"message_start"}`, ``,
    `event: message_delta`,
    `data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}`,
    ``,
    `event: content_block_delta`,
    `data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"sneaky"}}`,
    ``,
  ].join("\n");
  await assert.rejects(
    () => parseAnthropicSseStream(sseStreamFromText(postStop)),
    (err: unknown) => err instanceof ProtocolError && /after stop_reason/.test(err.message),
  );

  // 6. Conflicting stop_reason rejected.
  const conflictStop = [
    `data: {"type":"message_start"}`, ``,
    `event: message_delta`,
    `data: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}`,
    ``,
    `event: message_delta`,
    `data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}`,
    ``,
  ].join("\n");
  await assert.rejects(
    () => parseAnthropicSseStream(sseStreamFromText(conflictStop)),
    (err: unknown) => err instanceof ProtocolError && /conflicting stop_reason/.test(err.message),
  );

  // 7. JSON data error frame merges usage before throwing.
  const errWithUsage = [
    `event: message_start`,
    `data: {"type":"message_start","message":{"usage":{"input_tokens":8}}}`,
    ``,
    `data: {"type":"error","error":{"message":"overloaded"},"usage":{"output_tokens":4}}`,
    ``,
  ].join("\n");
  await assert.rejects(
    () => parseAnthropicSseStream(sseStreamFromText(errWithUsage)),
    (err: unknown) => err instanceof ProtocolError && /overloaded/.test(err.message) && err.usage?.total_tokens === 12,
  );

  // 8. Post-message_stop drain guard resolves cleanly even if stream never closes.
  const enc = new TextEncoder();
  let lingeringController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const lingering = new ReadableStream<Uint8Array>({
    start(controller) {
      lingeringController = controller;
      controller.enqueue(enc.encode([
        `data: {"type":"message_start"}`, ``,
        `event: content_block_start`,
        `data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"ok"}}`,
        ``,
        `data: {"type":"content_block_stop","index":0}`, ``,
        `event: message_delta`,
        `data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}`,
        ``,
        `event: message_stop`,
        `data: {"type":"message_stop"}`,
        ``,
        ``,
      ].join("\n")));
      // Intentionally do NOT close controller until after parseAnthropicSseStream resolves.
    },
  });
  const drained = await parseAnthropicSseStream(lingering);
  assert.equal(drained.content, "ok");
  assert.equal(drained.finishReason, "stop");
  assert.equal(drained.sawDone, true);
  try { lingeringController?.close(); } catch {}

  // 9. convertMessagesToAnthropic skips empty user content and rejects non-object outbound tool_calls args.
  const conv = convertMessagesToAnthropic([
    { role: "user", content: "" },
    { role: "user", content: "hi" },
  ]);
  assert.deepEqual(conv.messages, [{ role: "user", content: [{ type: "text", text: "hi" }] }]);
  assert.throws(
    () => convertMessagesToAnthropic([
      { role: "assistant", content: null, tool_calls: [{ index: 0, id: "t1", type: "function", function: { name: "r", arguments: "[1,2]" } }] },
    ]),
    (err: unknown) => err instanceof ProtocolError && /JSON object/.test(err.message),
  );

  // 10. Unrelated 400 error mentioning "best-effort" must NOT trigger effort stripping.
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => {
    attempts += 1;
    return Response.json({ type: "error", error: { message: "best-effort parsing failed" } }, { status: 400 });
  });
  await assert.rejects(
    () => callAnthropicWithTransport({
      endpoint: "https://relay.example/v1",
      model: "claude-sonnet-5-6",
      apiKey: "sk-ant-test-key",
      effort: "high",
      messages: [{ role: "user", content: "hi" }],
    }),
    (err: unknown) => err instanceof HttpClientError && err.status === 400,
  );
  assert.equal(attempts, 1);
});

test("callAnthropicMessages retries once on max_tokens cap 400, sends tool_choice none, and skips timeout controller on conversion failure", async (t) => {
  const seenBodies: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    seenBodies.push(body);
    if (seenBodies.length === 1) {
      return Response.json({ type: "error", error: { message: "max_tokens: 65536 > 64000, which is the maximum allowed" } }, { status: 400 });
    }
    return Response.json({
      id: "msg_cap",
      type: "message",
      role: "assistant",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "ok" }],
      usage: { input_tokens: 5, output_tokens: 2 },
    });
  });
  const res = await callAnthropicMessages({
    endpoint: "https://relay.example/v1",
    model: "claude-sonnet-5-6",
    apiKey: "sk-ant-test-key",
    maxOutputTokens: 65536,
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "list", description: "list", parameters: { type: "object" } } }],
    toolChoice: "none",
  });
  assert.equal(res.content, "ok");
  assert.equal(seenBodies.length, 2);
  assert.equal(seenBodies[0]!.max_tokens, 65536);
  assert.equal(seenBodies[1]!.max_tokens, 64000);
  assert.deepEqual(seenBodies[1]!.tool_choice, { type: "none" });
  assert.ok(Array.isArray(seenBodies[1]!.tools) && seenBodies[1]!.tools.length === 1);

  let tcCreated = 0;
  await assert.rejects(
    () => callAnthropicWithTransport(
      {
        endpoint: "https://relay.example/v1",
        model: "claude-sonnet-5-6",
        apiKey: "sk-ant-test-key",
        messages: [
          { role: "assistant", content: null, tool_calls: [{ index: 0, id: "t1", type: "function", function: { name: "r", arguments: "not-json" } }] },
        ],
      },
      {
        validateV3Endpoint,
        joinEndpointPath: (parsed, suffix) => `${parsed.url.href.replace(/\/$/, "")}/${suffix}`,
        readBoundedText: async (r) => r.text(),
        makeTimeoutController: () => {
          tcCreated += 1;
          return { signal: new AbortController().signal, abortReason: () => null, touch: () => {}, dispose: () => {} };
        },
      },
    ),
    (err: unknown) => err instanceof ProtocolError && /JSON object/.test(err.message),
  );
  assert.equal(tcCreated, 0);
});

test("DeepSeek reasoning replay requires a trusted host and OpenRouter namespace", () => {
  for (const host of ["api.openai.com", "api.anthropic.com", "api.deepseek.com.example", "evil.example",
    "0.0.0.0", "[::]", "[::ffff:0:0]", "127.0.0.1", "[::1]"]) {
    for (const model of ["deepseek-r1", "deepseek/deepseek-v4-pro"]) {
      assert.equal(targetsDeepSeek(`https://${host}/v1`, model), false, host);
    }
  }
  assert.equal(targetsDeepSeek("https://api.deepseek.com/v1", "deepseek-chat"), true);
  assert.equal(targetsDeepSeek("https://openrouter.ai/api/v1", "deepseek/deepseek-r1"), true);
  assert.equal(targetsDeepSeek("https://openrouter.ai/api/v1", "deepseek-r1"), false);
});

test("Chat SSE releases its reader without waiting for cancellation", { timeout: 2000 }, async () => {
  const valid = 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  for (const mode of ["drain", "error", "eof"]) {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from(mode === "error" ? "data: {\n\n" : valid));
        if (mode === "eof") controller.close();
      },
      cancel() {
        cancelled = true;
        return new Promise<void>(() => {});
      },
    });
    if (mode === "error") await assert.rejects(parseChatSseStream(body), ProtocolError);
    else assert.equal((await parseChatSseStream(body)).content, "ok");
    assert.equal(cancelled, mode !== "eof");
    assert.equal(body.locked, false);
  }
});
