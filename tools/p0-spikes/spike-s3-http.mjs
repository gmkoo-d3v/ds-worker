import assert from "node:assert/strict";
import http from "node:http";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseChatSseStream, splitSseFixture } from "./sse-lib.mjs";

const QUERY_KEY_RE = /^(api[_-]?key|key|token|access[_-]?token|secret|auth)$/i;
const ALLOWED_TOOLS = new Set(["read", "grep", "glob", "list", "edit", "write", "bash"]);

export function validateEndpoint(raw, hasApiKey) {
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("protocol must be http or https");
  if (url.username || url.password) throw new Error("URL userinfo forbidden");
  for (const k of url.searchParams.keys()) {
    if (QUERY_KEY_RE.test(k)) throw new Error(`URL query key forbidden: ${k}`);
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (hasApiKey && url.protocol === "http:" && !loopback) {
    throw new Error("refusing API key over non-loopback http://");
  }
  return url;
}

export function redact(text, secret) {
  if (!secret) return text;
  let out = text;
  for (const variant of new Set([secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)])) {
    if (variant) out = out.split(variant).join("[REDACTED]");
  }
  return out;
}

function normalizeEndpoint(raw) {
  if (!raw) return "";
  const u = new URL(raw);
  u.pathname = u.pathname.replace(/\/+$/, "");
  u.hash = "";
  return u.href;
}

export function resolveRoleAuth(def, role) {
  if (def.apiKey && def.apiKeyEnv) throw new Error("default apiKey and apiKeyEnv are mutually exclusive");
  if (role.apiKey && role.apiKeyEnv) throw new Error("role apiKey and apiKeyEnv are mutually exclusive");
  const endpoint = role.endpoint || def.endpoint;
  const endpointChanged = Boolean(role.endpoint && normalizeEndpoint(role.endpoint) !== normalizeEndpoint(def.endpoint));
  const roleSpecifiedAuth = Boolean(role.apiKey || role.apiKeyEnv);
  if (roleSpecifiedAuth) {
    return { endpoint, apiKey: role.apiKey || "", apiKeyEnv: role.apiKeyEnv || "" };
  }
  if (endpointChanged) {
    return { endpoint, apiKey: "", apiKeyEnv: "" };
  }
  return { endpoint, apiKey: def.apiKey || "", apiKeyEnv: def.apiKeyEnv || "" };
}

export function checkDirectKeyFileMode(filePath) {
  const st = lstatSync(filePath);
  if (st.isSymbolicLink()) throw new Error("config file must not be a symlink");
  if (!st.isFile()) throw new Error("config file must be a regular file");
  if ((st.mode & 0o777) !== 0o600) {
    throw new Error(`config file mode ${(st.mode & 0o777).toString(8)} invalid; require exact 0600`);
  }
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new Error("config file owner mismatch");
  }
}

export function buildChatRequest({ model, messages, tools, effort, stream }) {
  const body = { model, messages, stream: Boolean(stream) };
  if (tools && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = "auto";
  }
  if (effort) body.reasoning_effort = effort;
  return body;
}

export function buildResponsesRequest({ model, input, effort }) {
  const body = { model, input, store: false };
  if (effort) body.reasoning = { effort };
  return body;
}

export function parseResponses(body) {
  if (!body || typeof body !== "object") throw new Error("invalid responses body");
  if (body.status !== "completed") throw new Error(`responses status not completed: ${String(body.status)}`);
  if (!Array.isArray(body.output)) throw new Error("responses output array missing");
  const allowedItem = new Set(["message", "reasoning"]);
  const texts = [];
  for (const item of body.output) {
    if (!allowedItem.has(item?.type)) throw new Error(`unknown responses output item type: ${item?.type}`);
    if (item.type === "message") {
      if (!Array.isArray(item.content)) throw new Error("message.content missing");
      for (const c of item.content) {
        if (c?.type !== "output_text" || typeof c.text !== "string") {
          throw new Error(`unsupported/refusal message content type: ${c?.type}`);
        }
        texts.push(c.text);
      }
    }
  }
  return texts.join("");
}

async function callChatWithFallback(endpoint, opts, { signal, path = "/chat/completions" } = {}) {
  const res = await fetch(`${endpoint}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    redirect: "error",
    signal,
    body: JSON.stringify(buildChatRequest({ ...opts, stream: true })),
  });
  if (res.status === 400 || res.status === 501) {
    await res.body?.cancel();
    const fb = await fetch(`${endpoint}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      redirect: "error",
      signal,
      body: JSON.stringify(buildChatRequest({ ...opts, stream: false })),
    });
    if (!fb.ok) throw new Error(`fallback failed: ${fb.status}`);
    const j = await fb.json();
    return { mode: "fallback", content: j.choices[0].message.content, toolCalls: j.choices[0].message.tool_calls ?? [] };
  }
  if (!res.ok) throw new Error(`chat failed: ${res.status}`);
  return { mode: "stream", ...(await parseChatSseStream(res.body)) };
}

async function callResponses(endpoint, opts, { signal } = {}) {
  const res = await fetch(`${endpoint}/responses`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    redirect: "error",
    signal,
    body: JSON.stringify(buildResponsesRequest(opts)),
  });
  if (!res.ok) throw new Error(`responses failed: ${res.status}`);
  return parseResponses(await res.json());
}

function makeChunkedStream(buf, chunkSize) {
  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < buf.length; i += chunkSize) {
        controller.enqueue(buf.subarray(i, i + chunkSize));
      }
      controller.close();
    },
  });
}

async function replayFixtureByStep(fixPath, chunkSize) {
  const raw = readFileSync(fixPath, "utf8");
  const steps = splitSseFixture(raw);
  assert.ok(steps.length >= 2, `expected multi-step fixture in ${fixPath}`);
  let totalToolCalls = 0;
  let editCalls = 0;
  for (const [idx, step] of steps.entries()) {
    const parsed = await parseChatSseStream(makeChunkedStream(Buffer.from(step.sse, "utf8"), chunkSize));
    assert.equal(parsed.sawDone, true, `step ${idx + 1} missing [DONE]`);
    assert.notEqual(parsed.finishReason, null, `step ${idx + 1} missing finishReason`);
    const ids = new Set();
    for (const tc of parsed.toolCalls) {
      assert.ok(tc.id !== "", `step ${idx + 1} empty toolCall id`);
      assert.ok(!ids.has(tc.id), `step ${idx + 1} duplicate toolCall id ${tc.id}`);
      ids.add(tc.id);
      assert.ok(ALLOWED_TOOLS.has(tc.function.name), `step ${idx + 1} unexpected tool ${tc.function.name}`);
      const parsedArgs = JSON.parse(tc.function.arguments);
      assert.equal(typeof parsedArgs, "object", `step ${idx + 1} args must be JSON object`);
      assert.notEqual(parsedArgs, null);
      totalToolCalls += 1;
      if (tc.function.name === "edit") editCalls += 1;
    }
  }
  return { steps: steps.length, totalToolCalls, editCalls };
}

const captured = { requests: [], leakHits: 0 };
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const body = rawBody ? JSON.parse(rawBody) : {};
    captured.requests.push({ url: req.url, body, rawBody });

    if (req.url === "/v1/leaked") {
      captured.leakHits += 1;
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("LEAKED_TARGET_REACHED");
      return;
    }
    if (req.url === "/v1/redirect") {
      res.writeHead(302, { Location: `http://127.0.0.1:${port}/v1/leaked` });
      res.end();
      return;
    }
    if (req.url === "/v1/chat/completions") {
      if (body.model === "no-stream" && body.stream) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "stream unsupported" } }));
        return;
      }
      if (!body.stream) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "fallback-ok" }, finish_reason: "stop" }] }));
        return;
      }
      if (body.model === "bad-json") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end("data: {not-valid-json\n\n");
        return;
      }
      if (body.model === "truncated") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
        return;
      }
      if (body.model === "text-leak") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: '<tool_call>{"name":"bash"}</tool_call>' }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
        return;
      }
      if (body.model === "slow") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('data: {"choices":[{"delta":{"content":"start"}}]}\n\n');
        const t = setInterval(() => res.write('data: {"choices":[{"delta":{"content":"."}}]}\n\n'), 50);
        req.on("close", () => clearInterval(t));
        return;
      }
      // 1-byte split SSE with UTF-8 multibyte + interleaved tool_calls + repeated id/name + CRLF
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const payload = [
        ": keepalive",
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "secret-thought" } }] })}`,
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c0", function: { name: "read", arguments: '{"p":"' } }] } }] })}`,
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 1, id: "c1", function: { name: "grep", arguments: '{"q":"한글' } }] } }] })}`,
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c0", function: { name: "read", arguments: 'a.txt"}' } }] } }] })}`,
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 1, id: "c1", function: { name: "grep", arguments: '🚀"}' } }] } }] })}`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "완료🚀" }, finish_reason: "tool_calls" }] })}`,
        "data: [DONE]",
        "",
      ].join("\r\n\r\n");
      const bytes = Buffer.from(payload, "utf8");
      const stepSize = body.model === "one-byte" ? 1 : 11;
      let offset = 0;
      const sendNext = () => {
        if (offset >= bytes.length) { res.end(); return; }
        res.write(bytes.subarray(offset, offset + stepSize));
        offset += stepSize;
        if (stepSize === 1) queueMicrotask(sendNext);
        else setTimeout(sendNext, 1);
      };
      sendNext();
      return;
    }
    if (req.url === "/v1/responses") {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (body.model === "ok") {
        res.end(JSON.stringify({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "VERDICT: PASS" }] }] }));
      } else if (body.model === "missing-status") {
        res.end(JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text: "VERDICT: PASS" }] }] }));
      } else if (body.model === "bad-status") {
        res.end(JSON.stringify({ status: "failed", output: [] }));
      } else if (body.model === "missing-output") {
        res.end(JSON.stringify({ status: "completed" }));
      } else if (body.model === "refusal") {
        res.end(JSON.stringify({ status: "completed", output: [{ type: "message", content: [{ type: "refusal", refusal: "no" }] }] }));
      } else {
        res.end(JSON.stringify({ status: "completed", output: [{ type: "unexpected_item" }] }));
      }
      return;
    }
    if (req.url === "/v1/auth-err") {
      res.writeHead(401, { "Content-Type": "application/json" });
      const auth = req.headers.authorization ?? "";
      res.end(JSON.stringify({ error: { message: `raw=${auth} enc=${encodeURIComponent(auth)} json=${JSON.stringify(auth)}` } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const base = `http://127.0.0.1:${port}/v1`;
const tmp = mkdtempSync(join(tmpdir(), "ds-s3-"));

try {
  // 1. 1-byte AND 11-byte split SSE with UTF-8 multibyte + interleaved tool_calls + no id/name duplication
  for (const model of ["one-byte", "eleven-byte"]) {
    const sseOut = await callChatWithFallback(base, { model, messages: [{ role: "user", content: "hi" }], effort: "max" });
    assert.equal(sseOut.mode, "stream");
    assert.equal(sseOut.content, "완료🚀");
    assert.equal(sseOut.sawDone, true);
    assert.deepEqual(sseOut.toolCalls, [
      { id: "c0", type: "function", function: { name: "read", arguments: '{"p":"a.txt"}' } },
      { id: "c1", type: "function", function: { name: "grep", arguments: '{"q":"한글🚀"}' } },
    ]);
  }
  console.log("PASS 1-byte & 11-byte split SSE + UTF-8 multibyte + interleaved tool_calls + no id/name duplication");

  // 2. Per-step 17-byte replay of BOTH real S1 fixtures (NO ENOENT skip!)
  const loopStats = await replayFixtureByStep(resolve(import.meta.dirname, "fixtures/local-sse-tool-loop.sse"), 17);
  const recStats = await replayFixtureByStep(resolve(import.meta.dirname, "fixtures/local-sse-recovery.sse"), 17);
  assert.ok(recStats.editCalls >= 2, `expected >= 2 edit calls in recovery fixture, got ${recStats.editCalls}`);
  console.log(`PASS per-step 17-byte replay: tool-loop=${JSON.stringify(loopStats)} recovery=${JSON.stringify(recStats)}`);

  // 3. Malformed SSE JSON + truncated stream fail closed + <tool_call> text ignored
  await assert.rejects(() => callChatWithFallback(base, { model: "bad-json", messages: [] }));
  await assert.rejects(() => callChatWithFallback(base, { model: "truncated", messages: [] }), /truncated SSE/);
  const leakOut = await callChatWithFallback(base, { model: "text-leak", messages: [] });
  assert.equal(leakOut.toolCalls.length, 0);
  console.log("PASS malformed/truncated SSE fail-closed + <tool_call> text ignored");

  // 4. Genuine stream:true -> stream:false fallback
  const fbOut = await callChatWithFallback(base, { model: "no-stream", messages: [{ role: "user", content: "hi" }] });
  assert.equal(fbOut.mode, "fallback");
  assert.equal(fbOut.content, "fallback-ok");
  console.log("PASS genuine stream:true -> stream:false fallback");

  // 5. Responses adapter (store:false, reasoning omit/set, fail-closed missing status / bad status / missing output / refusal / unknown)
  captured.requests.length = 0;
  assert.equal(await callResponses(base, { model: "ok", input: "doc", effort: "high" }), "VERDICT: PASS");
  const reqWithEffort = captured.requests.at(-1).body;
  assert.equal(reqWithEffort.store, false);
  assert.equal("previous_response_id" in reqWithEffort, false);
  assert.deepEqual(reqWithEffort.reasoning, { effort: "high" });

  assert.equal(await callResponses(base, { model: "ok", input: "doc", effort: "" }), "VERDICT: PASS");
  assert.equal("reasoning" in captured.requests.at(-1).body, false);

  await assert.rejects(() => callResponses(base, { model: "missing-status", input: "doc" }), /not completed/);
  await assert.rejects(() => callResponses(base, { model: "bad-status", input: "doc" }), /not completed/);
  await assert.rejects(() => callResponses(base, { model: "missing-output", input: "doc" }), /output array missing/);
  await assert.rejects(() => callResponses(base, { model: "refusal", input: "doc" }), /refusal/);
  await assert.rejects(() => callResponses(base, { model: "unknown", input: "doc" }), /unknown responses output item type/);
  console.log("PASS responses adapter (store:false, reasoning omit/set, fail-closed status/missing/refusal/unknown)");

  // 6. AbortSignal routed through actual adapter callChatWithFallback
  const ac = new AbortController();
  const t0 = performance.now();
  setTimeout(() => ac.abort(), 30);
  await assert.rejects(() => callChatWithFallback(base, { model: "slow", messages: [] }, { signal: ac.signal }));
  const abortMs = Math.round(performance.now() - t0);
  assert.ok(abortMs < 250, `abort took ${abortMs}ms`);
  console.log(`PASS adapter-level AbortSignal (${abortMs}ms)`);

  // 7. Redirect routed through actual adapter callChatWithFallback (control=1, blocked=0)
  captured.leakHits = 0;
  const posRedir = await fetch(`${base}/redirect`, { redirect: "follow" });
  assert.equal(await posRedir.text(), "LEAKED_TARGET_REACHED");
  assert.equal(captured.leakHits, 1);
  captured.leakHits = 0;
  await assert.rejects(() => callChatWithFallback(base, { model: "m", messages: [] }, { path: "/redirect" }));
  assert.equal(captured.leakHits, 0);
  console.log("PASS adapter-level redirect:'error' rejects 302 to reachable target (control=1, blocked=0)");

  // 8. Endpoint & key guards
  assert.throws(() => validateEndpoint("http://api.example.com/v1", true), /non-loopback/);
  assert.ok(validateEndpoint("http://api.example.com/v1", false));
  assert.ok(validateEndpoint("http://127.0.0.1:8888/v1", true));
  assert.ok(validateEndpoint("http://[::1]:8888/v1", true));
  assert.throws(() => validateEndpoint("https://user:pass@api.example.com/v1", true), /userinfo/);
  assert.throws(() => validateEndpoint("https://api.example.com/v1?API_KEY=abc", true), /query key/);
  assert.throws(() => validateEndpoint("https://api.example.com/v1?access_token=abc", true), /query key/);
  assert.throws(() => validateEndpoint("https://api.example.com/v1?apikey=abc", true), /query key/);
  console.log("PASS endpoint URL/key guards");

  // 9. Redaction with key containing quote + backslash (raw + URL-encoded + JSON-escaped)
  const dummyKey = ['fake', 'tok', 'a/b+c"d\\e'].join("_");
  const jsonEscapedKey = JSON.stringify(dummyKey).slice(1, -1);
  assert.notEqual(jsonEscapedKey, dummyKey, "dummyKey must trigger real JSON escaping");
  const authErr = await fetch(`${base}/auth-err`, { headers: { Authorization: `Bearer ${encodeURIComponent(dummyKey)}` } });
  const rawErr = await authErr.text();
  const safeErr = redact(redact(rawErr, encodeURIComponent(dummyKey)), dummyKey);
  assert.ok(!safeErr.includes(dummyKey) && !safeErr.includes(encodeURIComponent(dummyKey)) && !safeErr.includes(jsonEscapedKey));
  // Also directly assert redact() masks all 3 forms of dummyKey
  const synthetic = `raw=${dummyKey} enc=${encodeURIComponent(dummyKey)} json=${jsonEscapedKey}`;
  const masked = redact(synthetic, dummyKey);
  assert.equal(masked, "raw=[REDACTED] enc=[REDACTED] json=[REDACTED]");
  console.log("PASS error redaction (raw + URL-encoded + JSON-escaped verified with quote/backslash)");

  // 10. resolveRoleAuth
  assert.throws(() => resolveRoleAuth({ endpoint: base, apiKey: dummyKey, apiKeyEnv: "X" }, {}), /default apiKey and apiKeyEnv/);
  assert.throws(() => resolveRoleAuth({ endpoint: base, apiKey: "", apiKeyEnv: "" }, { apiKey: "a", apiKeyEnv: "B" }), /role apiKey and apiKeyEnv/);
  const diffEp = resolveRoleAuth({ endpoint: "http://127.0.0.1:8888/v1", apiKey: dummyKey, apiKeyEnv: "" }, { endpoint: "https://other.example.com/v1" });
  assert.deepEqual(diffEp, { endpoint: "https://other.example.com/v1", apiKey: "", apiKeyEnv: "" });
  const sameSlash = resolveRoleAuth({ endpoint: "http://127.0.0.1:8888/v1", apiKey: dummyKey, apiKeyEnv: "" }, { endpoint: "http://127.0.0.1:8888/v1/" });
  assert.equal(sameSlash.apiKey, dummyKey);
  const roleOverrideEnv = resolveRoleAuth({ endpoint: base, apiKey: dummyKey, apiKeyEnv: "" }, { apiKeyEnv: "OPENAI_API_KEY" });
  assert.deepEqual(roleOverrideEnv, { endpoint: base, apiKey: "", apiKeyEnv: "OPENAI_API_KEY" });
  console.log("PASS resolveRoleAuth (slash normalize, mutual exclusion, replace auth, no cross-endpoint leak)");

  // 11. Config file lstat 0600 check
  const cfg = join(tmp, "config");
  const symCfg = join(tmp, "sym-config");
  writeFileSync(cfg, "DS_API_KEY=dummy\n");
  for (const mode of [0o644, 0o640, 0o604]) {
    chmodSync(cfg, mode);
    assert.throws(() => checkDirectKeyFileMode(cfg), /0600/);
  }
  chmodSync(cfg, 0o600);
  checkDirectKeyFileMode(cfg);
  symlinkSync(cfg, symCfg);
  assert.throws(() => checkDirectKeyFileMode(symCfg), /symlink/);
  console.log("PASS config lstat 0600 check (0644/0640/0604/symlink rejected, 0600 accepted)");

  console.log("\nS3 SUMMARY: ALL PASS");
} finally {
  rmSync(tmp, { recursive: true, force: true });
  server.close();
}
