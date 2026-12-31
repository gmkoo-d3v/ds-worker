import "./isolated-env.mts";
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  FIREWORKS_FALLBACK_MODELS,
  FIREWORKS_MODEL_CONTEXTS,
  FIREWORKS_US_FALLBACK_MODELS,
  fetchFireworksDocsCatalog,
  isFireworksEndpoint,
  parseFireworksDocsCatalog,
} from "../../src/http/fireworks-catalog.mts";

const SAMPLE_OPEN_MODELS = `# Open Models

Use \`auto\` or pick a pinned model:

| Model | Model ID | Aliases | Input |
| - | - | - | - |
| DeepSeek V4.1 Flash 1214 | \`deepseek-v4p1-flash-1214\` | \`deepseek-flash-latest\` | Text, Image |
| DeepSeek V4.1 Flash 1017 | \`deepseek-v4p1-flash-1017\` | — | Text, Image |
| DeepSeek V4.1 Flash | \`deepseek-v4p1-flash\` | — | Text |
| GLM 5.3 | \`glm-5p3\` | \`glm-latest\` | Text |
| GLM 5.3 Flash | \`glm-5p3-flash\` | — | Text |
| Kimi K3.1 Pro | \`kimi-k3p1-pro\` | \`kimi-latest\` | Text, Image |
| Kimi K3 | \`kimi-k3\` | — | Text |
| MiniMax M4 | \`minimax-m4\` | — | Text |
| MiniMax M3.1 Flash | \`minimax-m3p1-flash\` | — | Text |
| MiniMax M3 | \`minimax-m3\` | — | Text |
| Ember-1 | \`ember-1\` | — | Text |
| Muse Spark Open | \`muse-spark-open\` | — | Text |
| Rune | \`rune\` | — | Text |
`;

const SAMPLE_SERVERLESS_MODES = `# Serverless Modes

## Ultra-fast
- \`accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast\`
- \`accounts/fireworks/routers/glm-5p3-flash-ultrafast\`
- \`accounts/fireworks/routers/kimi-k3p1-pro-ultrafast\`

## Fast
- \`accounts/fireworks/routers/kimi-k3-fast\`
- \`accounts/fireworks/routers/glm-5p3-fast\`

## Flex
- \`accounts/fireworks/routers/deepseek-v4p1-flash-1214-flex\`
`;

const SAMPLE_PRICING = `# Serverless Pricing

## Headline Models

| Model | Context | Input | Output |
| - | - | - | - |
| [DeepSeek V4.1 Flash 1214](https://app.fireworks.ai/models/fireworks/deepseek-v4p1-flash-1214) | 1M | $0.20 | $0.60 |
| [DeepSeek V4.1 Flash 1214 Ultra\u2011fast (Preview)](https://app.fireworks.ai/models/fireworks/deepseek-v4p1-flash-1214) | 1M | $0.50 | $1.50 |
| [GLM 5.4](https://app.fireworks.ai/models/fireworks/glm-5p4) | 1M | $1.40 | $4.40 |
| [Qwen 4 Max](https://app.fireworks.ai/models/fireworks/qwen4-max) | 1M | $1.20 | $3.60 |
| [HY4 Flash](https://app.fireworks.ai/models/fireworks/hy4-flash) | 512K | $0.15 | $0.45 |
| [Qwen 3.8 Max](https://app.fireworks.ai/models/fireworks/qwen3p8-max) | 256K | $0.80 | $2.40 |
| [Nemotron 3.5 Lightning](https://app.fireworks.ai/models/fireworks/nemotron-3p5-lightning) | 256K | $0.20 | $0.60 |
| [Future Model X1](https://app.fireworks.ai/models/fireworks/future-model-x1) | 384K | $0.30 | $0.90 |
| Future Model X1 Fast | 384K | $0.60 | $1.80 |
| [Muse Spark Open](https://app.fireworks.ai/models/fireworks/muse-spark-open) | 1M | $0.40 | $1.20 |
| [Rune](https://app.fireworks.ai/models/fireworks/rune) | 32K | $0.05 | $0.05 |
| [Qwen3 Embedding 8B](https://app.fireworks.ai/models/fireworks/qwen3-embedding-8b) | 32K | $0.01 | — |
| [Whisper v3 Turbo](https://app.fireworks.ai/models/fireworks/whisper-v3-turbo) | — | $0.01 | — |

## Embeddings

| Model | Price |
| --- | --- |
| [Nomic Embed Text v1.5](https://app.fireworks.ai/models/fireworks/nomic-embed-text-v1.5) | $0.008 |
| [Custom Embedder](https://app.fireworks.ai/models/fireworks/custom-vec-v1) | $0.01 |

## Decision Models

| Model | Price |
| --- | --- |
| [Router Decision](https://app.fireworks.ai/models/fireworks/fireworks-decision-v1) | $0.02 |
`;

const SAMPLE_US_ONLY = `# US-Only Serverless

Contact us via \`contact-us\` if you need dedicated clusters.

| Model | Standard Model ID | US-Only Router ID |
| - | - | - |
| DeepSeek V4.1 Flash 1214 | \`accounts/fireworks/models/deepseek-v4p1-flash-1214\` | \`accounts/fireworks/routers/deepseek-v4p1-flash-1214-us\` |
| DeepSeek V4.1 Flash 1017 | \`accounts/fireworks/models/deepseek-v4p1-flash-1017\` | \`accounts/fireworks/routers/deepseek-v4p1-flash-1017-us\` |
| DeepSeek V4.1 Flash | \`accounts/fireworks/models/deepseek-v4p1-flash\` | \`deepseek-v4p1-flash-us\` |
| Kimi K3.1 Pro | \`accounts/fireworks/models/kimi-k3p1-pro\` | \`accounts/fireworks/routers/kimi-k3p1-pro-us\` |
| Kimi K3 | \`accounts/fireworks/models/kimi-k3\` | \`kimi-k3-us\` |
| GLM 5.3 | \`accounts/fireworks/models/glm-5p3\` | \`accounts/fireworks/routers/glm-5p3-us\` |
| GLM 5.3 Flash | \`accounts/fireworks/models/glm-5p3-flash\` | \`accounts/fireworks/routers/glm-5p3-flash-us\` |
| Muse Spark Open | — | \`accounts/fireworks/models/muse-spark-open\` |
`;

test("isFireworksEndpoint strictly matches official https Fireworks hosts only", () => {
  assert.equal(isFireworksEndpoint("https://api.fireworks.ai/inference/v1"), "global");
  assert.equal(isFireworksEndpoint("https://API.FIREWORKS.AI/inference/v1"), "global");
  assert.equal(isFireworksEndpoint("https://api.fireworks.ai:443/inference/v1"), "global");
  assert.equal(isFireworksEndpoint("https://us.api.fireworks.ai/inference/v1"), "us");

  for (const rejected of [
    "",
    "not-a-url",
    "http://api.fireworks.ai/inference/v1",
    "http://us.api.fireworks.ai/inference/v1",
    "https://api.fireworks.ai.evil.com/inference/v1",
    "https://evilapi.fireworks.ai/inference/v1",
    "https://eu.api.fireworks.ai/inference/v1",
    "https://user:pass@api.fireworks.ai/inference/v1",
    "https://api.fireworks.ai:8443/inference/v1",
    "https://api.fireworks.ai/inference/v1\r\n",
    "https://api.openai.com/v1",
    "http://127.0.0.1:8000/v1",
  ]) {
    assert.equal(isFireworksEndpoint(rejected), null, rejected);
  }
});

test("fallback lineups and verified context map maintain ordering and prototype safety", () => {
  assert.equal(FIREWORKS_FALLBACK_MODELS[0], "auto");
  assert.equal(FIREWORKS_US_FALLBACK_MODELS[0], "auto");

  for (const required of [
    "accounts/fireworks/models/deepseek-v4p1-flash-1214",
    "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
    "accounts/fireworks/models/deepseek-v4p1-flash-1017",
    "accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast",
    "accounts/fireworks/models/deepseek-v4p1-flash",
    "accounts/fireworks/models/glm-5p4",
    "accounts/fireworks/models/glm-5p3",
    "accounts/fireworks/models/glm-5p3-flash",
    "accounts/fireworks/routers/glm-5p3-flash-ultrafast",
    "accounts/fireworks/routers/glm-5p3-fast",
    "accounts/fireworks/models/kimi-k3p1-pro",
    "accounts/fireworks/routers/kimi-k3p1-pro-ultrafast",
    "accounts/fireworks/models/kimi-k3",
    "accounts/fireworks/routers/kimi-k3-fast",
    "accounts/fireworks/models/qwen4-max",
    "accounts/fireworks/models/minimax-m4",
    "accounts/fireworks/models/minimax-m3p1-flash",
    "accounts/fireworks/models/minimax-m3",
    "accounts/fireworks/models/ember-1",
    "accounts/fireworks/models/muse-spark-open",
  ]) {
    assert.ok(FIREWORKS_FALLBACK_MODELS.includes(required), `missing fallback model: ${required}`);
  }

  // -latest aliases must be strictly at the end of FIREWORKS_FALLBACK_MODELS
  assert.deepEqual(
    FIREWORKS_FALLBACK_MODELS.slice(-3),
    ["deepseek-flash-latest", "glm-latest", "kimi-latest"],
  );

  // US fallback lineup
  for (const requiredUs of [
    "accounts/fireworks/routers/deepseek-v4p1-flash-1214-us",
    "accounts/fireworks/routers/deepseek-v4p1-flash-1017-us",
    "accounts/fireworks/routers/deepseek-v4p1-flash-us",
    "accounts/fireworks/routers/kimi-k3p1-pro-us",
    "accounts/fireworks/routers/kimi-k3-us",
    "accounts/fireworks/routers/glm-5p3-us",
    "accounts/fireworks/routers/glm-5p3-flash-us",
    "accounts/fireworks/models/muse-spark-open",
  ]) {
    assert.ok(FIREWORKS_US_FALLBACK_MODELS.includes(requiredUs), `missing US fallback model: ${requiredUs}`);
  }

  // Prototype safety & verified context windows
  assert.equal(Object.getPrototypeOf(FIREWORKS_MODEL_CONTEXTS), null);
  assert.equal(Object.isFrozen(FIREWORKS_MODEL_CONTEXTS), true);
  assert.equal(Object.hasOwn(FIREWORKS_MODEL_CONTEXTS, "toString"), false);
  assert.equal(FIREWORKS_MODEL_CONTEXTS["accounts/fireworks/models/deepseek-v4p1-flash-1214"], 1048576);
  assert.equal(FIREWORKS_MODEL_CONTEXTS["accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast"], 1048576);
  assert.equal(FIREWORKS_MODEL_CONTEXTS["accounts/fireworks/models/glm-5p4"], 1048576);
  assert.equal(FIREWORKS_MODEL_CONTEXTS["accounts/fireworks/models/kimi-k3p1-pro"], 1048576);
  assert.equal(FIREWORKS_MODEL_CONTEXTS["accounts/fireworks/models/qwen4-max"], 1048576);
  assert.equal(FIREWORKS_MODEL_CONTEXTS["accounts/fireworks/models/minimax-m3"], 524288);
  assert.equal(FIREWORKS_MODEL_CONTEXTS["accounts/fireworks/models/hy4-flash"], 524288);
  assert.equal(FIREWORKS_MODEL_CONTEXTS["accounts/fireworks/models/qwen3p8-max"], 262144);
  assert.equal(FIREWORKS_MODEL_CONTEXTS["accounts/fireworks/models/nemotron-3-ultra"], 262144);
  assert.equal(FIREWORKS_MODEL_CONTEXTS["accounts/fireworks/models/nemotron-3p5-lightning"], 262144);
});

test("parseFireworksDocsCatalog parses global docs, excludes non-chat models, orders cleanly, and extracts contexts", () => {
  const parsed = parseFireworksDocsCatalog(
    {
      openModels: SAMPLE_OPEN_MODELS,
      serverlessModes: SAMPLE_SERVERLESS_MODES,
      pricing: SAMPLE_PRICING,
    },
    "global",
  );

  assert.equal(Object.getPrototypeOf(parsed.modelContexts), null);
  assert.equal(parsed.models[0], "auto");

  // Explicit versioned + ultrafast + fast + pricing headline models extracted
  for (const expected of [
    "accounts/fireworks/models/deepseek-v4p1-flash-1214",
    "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
    "accounts/fireworks/models/deepseek-v4p1-flash-1017",
    "accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast",
    "accounts/fireworks/models/deepseek-v4p1-flash",
    "accounts/fireworks/models/glm-5p4",
    "accounts/fireworks/models/glm-5p3",
    "accounts/fireworks/routers/glm-5p3-fast",
    "accounts/fireworks/models/glm-5p3-flash",
    "accounts/fireworks/routers/glm-5p3-flash-ultrafast",
    "accounts/fireworks/models/kimi-k3p1-pro",
    "accounts/fireworks/routers/kimi-k3p1-pro-ultrafast",
    "accounts/fireworks/models/kimi-k3",
    "accounts/fireworks/routers/kimi-k3-fast",
    "accounts/fireworks/models/qwen4-max",
    "accounts/fireworks/models/qwen3p8-max",
    "accounts/fireworks/models/minimax-m4",
    "accounts/fireworks/models/minimax-m3p1-flash",
    "accounts/fireworks/models/minimax-m3",
    "accounts/fireworks/models/ember-1",
    "accounts/fireworks/models/hy4-flash",
    "accounts/fireworks/models/muse-spark-open",
    "accounts/fireworks/models/nemotron-3p5-lightning",
    "accounts/fireworks/models/future-model-x1",
    "accounts/fireworks/routers/future-model-x1-fast",
    "accounts/fireworks/routers/deepseek-v4p1-flash-1214-flex",
    "deepseek-flash-latest",
    "glm-latest",
    "kimi-latest",
  ]) {
    assert.ok(parsed.models.includes(expected), `expected model missing: ${expected}`);
  }

  // Bogus non-chat models must NEVER appear
  for (const forbidden of [
    "accounts/fireworks/models/rune",
    "accounts/fireworks/models/qwen3-embedding-8b",
    "accounts/fireworks/models/whisper-v3-turbo",
    "accounts/fireworks/models/nomic-embed-text-v1.5",
    "accounts/fireworks/models/custom-vec-v1",
    "accounts/fireworks/models/fireworks-decision-v1",
  ]) {
    assert.equal(parsed.models.includes(forbidden), false, `forbidden model leaked: ${forbidden}`);
  }

  // Ordering checks:
  // auto < DeepSeek < GLM < Kimi < Qwen < MiniMax < Others < flex routers < -latest aliases
  const idx = (m: string) => parsed.models.indexOf(m);
  assert.equal(idx("auto"), 0);
  assert.ok(idx("accounts/fireworks/models/deepseek-v4p1-flash-1214") < idx("accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast"));
  assert.ok(idx("accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast") < idx("accounts/fireworks/models/glm-5p4"));
  assert.ok(idx("accounts/fireworks/models/glm-5p4") < idx("accounts/fireworks/models/glm-5p3"));
  assert.ok(idx("accounts/fireworks/models/glm-5p3") < idx("accounts/fireworks/models/kimi-k3p1-pro"));
  assert.ok(idx("accounts/fireworks/models/kimi-k3p1-pro") < idx("accounts/fireworks/models/qwen4-max"));
  assert.ok(idx("accounts/fireworks/models/qwen4-max") < idx("accounts/fireworks/models/minimax-m4"));
  assert.ok(idx("accounts/fireworks/models/minimax-m4") < idx("accounts/fireworks/models/ember-1"));
  assert.ok(idx("accounts/fireworks/models/ember-1") < idx("accounts/fireworks/routers/deepseek-v4p1-flash-1214-flex"));
  assert.ok(idx("accounts/fireworks/routers/deepseek-v4p1-flash-1214-flex") < idx("deepseek-flash-latest"));
  assert.ok(idx("deepseek-flash-latest") < idx("glm-latest"));
  assert.ok(idx("glm-latest") < idx("kimi-latest"));

  // Verified + doc-parsed context windows
  assert.equal(parsed.modelContexts["accounts/fireworks/models/deepseek-v4p1-flash-1214"], 1048576);
  assert.equal(parsed.modelContexts["accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast"], 1048576);
  assert.equal(parsed.modelContexts["accounts/fireworks/models/hy4-flash"], 524288);
  assert.equal(parsed.modelContexts["accounts/fireworks/models/qwen3p8-max"], 262144);
  assert.equal(parsed.modelContexts["accounts/fireworks/models/future-model-x1"], 384 * 1024);
  assert.equal(parsed.modelContexts["accounts/fireworks/routers/future-model-x1-fast"], 384 * 1024);

  // Empty / non-model docs return empty list (never fabricating ["auto"])
  const empty = parseFireworksDocsCatalog({ pricing: "<html>404 Not Found</html>" }, "global");
  assert.deepEqual(empty.models, []);
  assert.equal(Object.getPrototypeOf(empty.modelContexts), null);
});

test("parseFireworksDocsCatalog filters strictly to US routers and US-only models for region='us'", () => {
  const parsed = parseFireworksDocsCatalog(
    {
      usOnly: SAMPLE_US_ONLY,
      pricing: SAMPLE_PRICING,
    },
    "us",
  );

  assert.equal(Object.getPrototypeOf(parsed.modelContexts), null);
  assert.deepEqual(parsed.models, [
    "auto",
    "accounts/fireworks/routers/deepseek-v4p1-flash-1214-us",
    "accounts/fireworks/routers/deepseek-v4p1-flash-1017-us",
    "accounts/fireworks/routers/deepseek-v4p1-flash-us",
    "accounts/fireworks/routers/glm-5p3-us",
    "accounts/fireworks/routers/glm-5p3-flash-us",
    "accounts/fireworks/routers/kimi-k3p1-pro-us",
    "accounts/fireworks/routers/kimi-k3-us",
    "accounts/fireworks/models/muse-spark-open",
  ]);
  assert.equal(parsed.modelContexts["accounts/fireworks/routers/deepseek-v4p1-flash-1214-us"], 1048576);
  assert.equal(parsed.modelContexts["accounts/fireworks/models/muse-spark-open"], 1048576);
});

test("fetchFireworksDocsCatalog enforces no-auth, redirect:error, size bounds, partial tolerance, and URL guards", async () => {
  const seenRequests: Array<{ path: string; auth: string | undefined; accept: string | undefined }> = [];
  let redirectTargetHits = 0;
  let mode: "ok" | "partial" | "redirect" | "oversized" | "all-500" = "ok";

  const server = http.createServer((req, res) => {
    const reqPath = req.url ?? "/";
    if (reqPath === "/redirect-target") {
      redirectTargetHits += 1;
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("SHOULD NOT BE HIT");
      return;
    }
    seenRequests.push({
      path: reqPath,
      auth: req.headers.authorization,
      accept: req.headers.accept,
    });

    if (mode === "redirect") {
      res.writeHead(302, { Location: `http://127.0.0.1:${port}/redirect-target` });
      res.end();
      return;
    }
    if (mode === "oversized") {
      res.writeHead(200, { "Content-Type": "text/markdown" });
      res.end("x".repeat(300 * 1024));
      return;
    }
    if (mode === "all-500") {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("upstream error");
      return;
    }
    if (mode === "partial" && reqPath !== "/serverless/pricing.md") {
      res.writeHead(503, { "Content-Type": "text/plain" });
      res.end("temporarily unavailable");
      return;
    }

    res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8" });
    if (reqPath === "/nexus/open-models.md") res.end(SAMPLE_OPEN_MODELS);
    else if (reqPath === "/serverless/serverless-modes.md") res.end(SAMPLE_SERVERLESS_MODES);
    else if (reqPath === "/serverless/pricing.md") res.end(SAMPLE_PRICING);
    else if (reqPath === "/serverless/us-only-serverless.md") res.end(SAMPLE_US_ONLY);
    else {
      res.writeHead(404);
      res.end("not found");
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const docsBaseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Global docs fetch sends NO Authorization header and fetches all 3 global docs
    seenRequests.length = 0;
    const globalRes = await fetchFireworksDocsCatalog({ region: "global", docsBaseUrl });
    assert.equal(globalRes.ok, true);
    assert.equal(globalRes.error, null);
    assert.equal(Object.getPrototypeOf(globalRes.modelContexts), null);
    assert.deepEqual(
      seenRequests.map((r) => r.path).sort(),
      ["/nexus/open-models.md", "/serverless/pricing.md", "/serverless/serverless-modes.md"],
    );
    for (const r of seenRequests) {
      assert.equal(r.auth, undefined);
      assert.equal(r.accept, "text/markdown, text/plain");
    }
    assert.ok(globalRes.models.includes("accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast"));
    assert.ok(globalRes.models.includes("accounts/fireworks/models/glm-5p4"));

    // 2. US docs fetch fetches us-only-serverless.md + pricing.md
    seenRequests.length = 0;
    const usRes = await fetchFireworksDocsCatalog({ region: "us", docsBaseUrl });
    assert.equal(usRes.ok, true);
    assert.deepEqual(
      seenRequests.map((r) => r.path).sort(),
      ["/serverless/pricing.md", "/serverless/us-only-serverless.md"],
    );
    assert.ok(usRes.models.includes("accounts/fireworks/routers/kimi-k3p1-pro-us"));
    assert.ok(usRes.models.includes("accounts/fireworks/models/muse-spark-open"));
    assert.equal(usRes.models.includes("accounts/fireworks/models/glm-5p4"), false);

    // 3. Partial doc failure still succeeds if >= 1 doc yields models
    mode = "partial";
    const partialRes = await fetchFireworksDocsCatalog({ region: "global", docsBaseUrl });
    assert.equal(partialRes.ok, true);
    assert.ok(partialRes.models.includes("accounts/fireworks/models/glm-5p4"));

    // 4. Redirects are strictly rejected and target is never contacted
    mode = "redirect";
    redirectTargetHits = 0;
    const redirRes = await fetchFireworksDocsCatalog({ region: "global", docsBaseUrl });
    assert.equal(redirRes.ok, false);
    assert.deepEqual(redirRes.models, []);
    assert.equal(redirectTargetHits, 0);
    assert.equal(Object.getPrototypeOf(redirRes.modelContexts), null);

    // 5. Oversized bodies (> 256 KiB) are bounded and fail cleanly
    mode = "oversized";
    const bigRes = await fetchFireworksDocsCatalog({ region: "global", docsBaseUrl });
    assert.equal(bigRes.ok, false);
    assert.match(bigRes.error ?? "", /exceeded/i);

    // 6. All failing returns ok: false with error
    mode = "all-500";
    const errRes = await fetchFireworksDocsCatalog({ region: "global", docsBaseUrl });
    assert.equal(errRes.ok, false);
    assert.match(errRes.error ?? "", /HTTP 500/);

    // 7. Invalid docsBaseUrl rejected without throwing
    for (const badUrl of [
      "",
      "file:///etc/passwd",
      "ftp://docs.fireworks.ai",
      "https://user:pass@docs.fireworks.ai",
      "https://docs.fireworks.ai\r\nX-Injected: 1",
    ]) {
      const bad = await fetchFireworksDocsCatalog({ region: "global", docsBaseUrl: badUrl });
      assert.equal(bad.ok, false, badUrl);
      assert.equal(Object.getPrototypeOf(bad.modelContexts), null);
    }

    // 8. Pre-aborted signal fails immediately
    mode = "ok";
    const ac = new AbortController();
    ac.abort();
    const aborted = await fetchFireworksDocsCatalog({ region: "global", docsBaseUrl, signal: ac.signal });
    assert.equal(aborted.ok, false);
    assert.match(aborted.error ?? "", /aborted/i);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("parseFireworksDocsCatalog avoids quadratic ReDoS on pathological bracket and link inputs", () => {
  const brackets = "[".repeat(50_000);
  const openParens = "[a](".repeat(25_000);
  const partialLinks = "[a](https://app.fireworks.ai/models/fireworks/x?a".repeat(2_000);

  const cases: Array<{ label: string; docs: Parameters<typeof parseFireworksDocsCatalog>[0] }> = [
    {
      label: "pricing-50k-brackets",
      docs: { pricing: `| Model | Mode |\n| --- | --- |\n| ${brackets} | fast |\n` },
    },
    {
      label: "openModels-50k-brackets",
      docs: { openModels: `| Model | Model ID | Aliases |\n| --- | --- | --- |\n| X | ${brackets} | — |\n` },
    },
    {
      label: "serverlessModes-50k-brackets",
      docs: { serverlessModes: `| Model | Mode |\n| --- | --- |\n| ${brackets} | fast |\n` },
    },
    {
      label: "pricing-25k-open-parens",
      docs: { pricing: `| Model | Mode |\n| --- | --- |\n| ${openParens} | fast |\n` },
    },
    {
      label: "pricing-partial-app-links",
      docs: { pricing: `| Model | Mode |\n| --- | --- |\n| ${partialLinks} | fast |\n` },
    },
  ];

  // Warm up V8 JIT once on tiny input
  parseFireworksDocsCatalog({ pricing: "| Model | Mode |\n| --- | --- |\n| [ | fast |\n" }, "global");

  for (const { label, docs } of cases) {
    const t0 = performance.now();
    const res = parseFireworksDocsCatalog(docs, "global");
    const elapsedMs = performance.now() - t0;
    if (label !== "pricing-partial-app-links") {
      assert.deepEqual(res.models, [], label);
    }
    assert.ok(elapsedMs < 100, `${label} took ${elapsedMs.toFixed(2)}ms (expected linear time)`);
  }
});

test("parseFireworksDocsCatalog preserves mixed-case canonical model IDs without truncation or prototype pollution", () => {
  const openModels = `# Open Models

- \`accounts/fireworks/models/DeepSeek-V3\`
- \`accounts/fireworks/models/toString\`
- \`accounts/fireworks/models/valueOf\`

| Model | Model ID | Context |
| --- | --- | --- |
| DeepSeek V3 | \`accounts/fireworks/models/DeepSeek-V3\` | 128K |
| Llama 3.3 70B | \`Llama-3.3-70B-Instruct\` | 128K |
| Proto Test | \`accounts/fireworks/models/toString\` | 64K |
`;
  const serverlessModes = `# Serverless Modes
- \`accounts/fireworks/routers/DeepSeek-V3-ultrafast\`
`;
  const usOnly = `# US-Only Serverless
| Model | US-Only Router ID |
| --- | --- |
| DeepSeek V3 | \`accounts/fireworks/routers/DeepSeek-V3-us\` |
`;

  const globalRes = parseFireworksDocsCatalog({ openModels, serverlessModes }, "global");
  assert.equal(Object.getPrototypeOf(globalRes.modelContexts), null);
  assert.ok(globalRes.models.includes("accounts/fireworks/models/DeepSeek-V3"));
  assert.ok(globalRes.models.includes("accounts/fireworks/models/Llama-3.3-70B-Instruct"));
  assert.ok(globalRes.models.includes("accounts/fireworks/models/toString"));
  assert.ok(globalRes.models.includes("accounts/fireworks/models/valueOf"));
  assert.ok(globalRes.models.includes("accounts/fireworks/routers/DeepSeek-V3-ultrafast"));
  // Ensure no silent truncation at uppercase characters ("toString" -> "to", "valueOf" -> "value")
  assert.equal(globalRes.models.includes("accounts/fireworks/models/to"), false);
  assert.equal(globalRes.models.includes("accounts/fireworks/models/value"), false);
  assert.equal(globalRes.modelContexts["accounts/fireworks/models/DeepSeek-V3"], 128 * 1024);
  assert.equal(globalRes.modelContexts["accounts/fireworks/routers/DeepSeek-V3-ultrafast"], 128 * 1024);
  assert.equal(globalRes.modelContexts["accounts/fireworks/models/toString"], 64 * 1024);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);

  const usRes = parseFireworksDocsCatalog({ usOnly }, "us");
  assert.equal(Object.getPrototypeOf(usRes.modelContexts), null);
  assert.deepEqual(usRes.models, ["auto", "accounts/fireworks/routers/DeepSeek-V3-us"]);
});

test("parseFireworksDocsCatalog preserves interior underscores in plain and Markdown-wrapped model IDs and aliases", () => {
  const openModels = `# Open Models

| Model | Model ID | Aliases | Context |
| --- | --- | --- | --- |
| Custom Model 7B | accounts/fireworks/models/Custom_Model-7b | custom_alias-1, **bold_alias-2** | 128K |
| Backtick Model | \`accounts/fireworks/models/Backtick_Model-8b\` | \`tick_alias-3\` | 256K |
| Bold Model | **accounts/fireworks/models/Bold_Model-9b** | — | 64K |
| Dunder Bold Model | __accounts/fireworks/models/Dunder_Model-10b__ | — | 32K |
| Italic Model | _accounts/fireworks/models/Italic_Model_v2-11b_ | _italic_alias-4_ | 192K |
| Link Model | [**accounts/fireworks/models/Link_Model-12b**](https://app.fireworks.ai/models/fireworks/link-model-12b) | — | 512K |
`;

  const parsed = parseFireworksDocsCatalog({ openModels }, "global");
  assert.equal(Object.getPrototypeOf(parsed.modelContexts), null);

  // Exact single entry for the plain underscore model ID, with context attached and NO invented stripped ID
  assert.ok(parsed.models.includes("accounts/fireworks/models/Custom_Model-7b"));
  assert.equal(parsed.models.includes("accounts/fireworks/models/CustomModel-7b"), false);
  assert.equal(parsed.modelContexts["accounts/fireworks/models/Custom_Model-7b"], 128 * 1024);
  assert.equal(parsed.modelContexts["accounts/fireworks/models/CustomModel-7b"], undefined);

  // Wrapped forms unwrap outer Markdown only while preserving interior underscores and attaching context
  for (const [id, ctx] of [
    ["accounts/fireworks/models/Backtick_Model-8b", 256 * 1024],
    ["accounts/fireworks/models/Bold_Model-9b", 64 * 1024],
    ["accounts/fireworks/models/Dunder_Model-10b", 32 * 1024],
    ["accounts/fireworks/models/Italic_Model_v2-11b", 192 * 1024],
    ["accounts/fireworks/models/Link_Model-12b", 512 * 1024],
    ["custom_alias-1", 128 * 1024],
    ["bold_alias-2", 128 * 1024],
    ["tick_alias-3", 256 * 1024],
    ["italic_alias-4", 192 * 1024],
  ] as const) {
    assert.ok(parsed.models.includes(id), `missing expected id: ${id}`);
    assert.equal(parsed.modelContexts[id], ctx, `wrong context for: ${id}`);
  }

  for (const invented of [
    "accounts/fireworks/models/BoldModel-9b",
    "accounts/fireworks/models/DunderModel-10b",
    "accounts/fireworks/models/ItalicModelv2-11b",
    "accounts/fireworks/models/LinkModel-12b",
    "customalias-1",
    "boldalias-2",
    "italicalias-4",
  ]) {
    assert.equal(parsed.models.includes(invented), false, `invented stripped id leaked: ${invented}`);
  }
});

test("parseFireworksDocsCatalog ignores # comments inside fenced code blocks across all docs (Helium #1)", () => {
  const openModels = `# Open Models

\`\`\`python
# Embeddings — comment inside backtick fence must not exclude subsequent sections
# Fine-tuning example
| Fake | Table | Inside | Fence |
\`\`\`

| Model | Model ID | Context |
| --- | --- | --- |
| After Backtick Fence | \`after-backtick-1\` | 128K |

~~~bash
# On-demand GPU pricing comment inside tilde fence
echo "ok" | cat
~~~

| Model | Model ID | Context |
| --- | --- | --- |
| After Tilde Fence | \`after-tilde-2\` | 256K |

\`\`\`\`markdown
\`\`\`
# Whisper audio transcription inside 4-backtick fence
\`\`\`
\`\`\`\`

- \`accounts/fireworks/models/after-four-fence-3\`

Inline \`\`\`accounts/fireworks/models/inline-span-4\`\`\` must not open a fence.

- \`accounts/fireworks/models/after-inline-span-5\`

## Embeddings
- \`accounts/fireworks/models/real-excluded-after-heading-6\`
`;

  const serverlessModes = `# Serverless Modes

## Ultra-fast

\`\`\`python
# Embeddings comment in modes doc
\`\`\`

| Model | Notes |
| --- | --- |
| [Mode Model](https://app.fireworks.ai/models/fireworks/mode-fence-1) | fast |
`;

  const pricing = `# Pricing

## Chat

~~~bash
# Fine-tuning comment in pricing doc
~~~

| Model | Context | Input |
| --- | --- | --- |
| [Pricing Fence Model](https://app.fireworks.ai/models/fireworks/pricing-fence-1) | 64K | $0.20 |
`;

  const usOnly = `# US-Only Serverless

\`\`\`bash
# Embeddings comment in us-only doc
\`\`\`

| Model | US-Only Router ID | Context |
| --- | --- | --- |
| US Fence Model | \`accounts/fireworks/routers/us-fence-1-us\` | 128K |
`;

  const globalRes = parseFireworksDocsCatalog({ openModels, serverlessModes, pricing }, "global");
  for (const expected of [
    "accounts/fireworks/models/after-backtick-1",
    "accounts/fireworks/models/after-tilde-2",
    "accounts/fireworks/models/after-four-fence-3",
    "accounts/fireworks/models/inline-span-4",
    "accounts/fireworks/models/after-inline-span-5",
    "accounts/fireworks/routers/mode-fence-1-ultrafast",
    "accounts/fireworks/models/pricing-fence-1",
  ]) {
    assert.ok(globalRes.models.includes(expected), `missing model after code fence: ${expected}`);
  }
  assert.equal(globalRes.modelContexts["accounts/fireworks/models/after-backtick-1"], 128 * 1024);
  assert.equal(globalRes.modelContexts["accounts/fireworks/models/after-tilde-2"], 256 * 1024);
  assert.equal(globalRes.modelContexts["accounts/fireworks/models/pricing-fence-1"], 64 * 1024);
  // Real heading outside fences still excludes subsequent models
  assert.equal(globalRes.models.includes("accounts/fireworks/models/real-excluded-after-heading-6"), false);

  const usRes = parseFireworksDocsCatalog({ usOnly }, "us");
  assert.ok(usRes.models.includes("accounts/fireworks/routers/us-fence-1-us"));
  assert.equal(usRes.modelContexts["accounts/fireworks/routers/us-fence-1-us"], 128 * 1024);
});

test("parseFireworksDocsCatalog splits mixed alias cells and attaches pricing context to canonical IDs (Sol #14 + Sol #15)", () => {
  const openModels = `# Open Models

| Model | Model ID | Aliases | Context |
| --- | --- | --- | --- |
| Alpha Code | \`alpha-main-1\` | \`alpha_code-1\`, plain_alpha-1 | 128K |
| Beta Mix | \`beta-main-2\` | plain_beta-1; \`beta_code-2\`, **bold_beta-3** | 64K |
`;

  const pricing = `# Pricing

| Model | Context | Input | Output |
| --- | --- | --- | --- |
| \`accounts/fireworks/models/vendor_alpha-1\` | 65536 | $0.20 | $0.60 |
| accounts/fireworks/models/vendor_beta-2 | 128K | $0.30 | $0.90 |
| \`accounts/fireworks/models/super-fast-1\` | 32768 | $0.10 | $0.30 |
`;

  const parsed = parseFireworksDocsCatalog({ openModels, pricing }, "global");
  assert.equal(Object.getPrototypeOf(parsed.modelContexts), null);

  // Sol #14: mixed backticked and plain aliases are ALL emitted with context attached
  for (const [alias, ctx] of [
    ["alpha_code-1", 128 * 1024],
    ["plain_alpha-1", 128 * 1024],
    ["plain_beta-1", 64 * 1024],
    ["beta_code-2", 64 * 1024],
    ["bold_beta-3", 64 * 1024],
  ] as const) {
    assert.ok(parsed.models.includes(alias), `missing alias: ${alias}`);
    assert.equal(parsed.modelContexts[alias], ctx, `wrong context for alias: ${alias}`);
  }

  // Sol #15: canonical IDs in pricing rows retain parsed context metadata without inventing spurious routers
  assert.ok(parsed.models.includes("accounts/fireworks/models/vendor_alpha-1"));
  assert.equal(parsed.modelContexts["accounts/fireworks/models/vendor_alpha-1"], 65536);
  assert.ok(parsed.models.includes("accounts/fireworks/models/vendor_beta-2"));
  assert.equal(parsed.modelContexts["accounts/fireworks/models/vendor_beta-2"], 128 * 1024);
  assert.ok(parsed.models.includes("accounts/fireworks/models/super-fast-1"));
  assert.equal(parsed.modelContexts["accounts/fireworks/models/super-fast-1"], 32768);
  assert.equal(parsed.models.includes("accounts/fireworks/routers/super-fast-1-fast"), false);
});

test("parseFireworksDocsCatalog pricing parsing ignores Notes IDs, supports idCol, and avoids multi-ID clobbering (M13 / Sol #10)", () => {
  // 1. Sol #10 repro: Notes mentioning beta-2 must NOT generate beta-2-fast or assign alpha-1's 8192 context to beta-2
  const pricingWithNotes = `# Pricing

| Model | Mode | Context | Notes |
| --- | --- | --- | --- |
| [Alpha 1](https://app.fireworks.ai/models/fireworks/alpha-1) | Fast | 8192 | Compare with accounts/fireworks/models/beta-2 |
| [Beta 2](https://app.fireworks.ai/models/fireworks/beta-2) | Standard | 65536 | — |
`;
  const notesRes = parseFireworksDocsCatalog({ pricing: pricingWithNotes }, "global");
  assert.ok(notesRes.models.includes("accounts/fireworks/routers/alpha-1-fast"));
  assert.equal(notesRes.modelContexts["accounts/fireworks/routers/alpha-1-fast"], 8192);
  assert.ok(notesRes.models.includes("accounts/fireworks/models/beta-2"));
  assert.equal(notesRes.modelContexts["accounts/fireworks/models/beta-2"], 65536);
  assert.equal(notesRes.models.includes("accounts/fireworks/routers/beta-2-fast"), false);

  // 2. Explicit idCol (Model ID / Router ID / ID) designates the single primary ID and ignores Notes & comparison IDs
  const pricingWithIdCol = `# Pricing

| Model | Model ID | Mode | Context | Notes |
| --- | --- | --- | --- | --- |
| Gamma One | \`accounts/fireworks/models/gamma-1\` | Fast | 16384 | Compare with accounts/fireworks/models/delta-2 |
| Gamma One Flex | — | Flex | 16384 | Unlinked sub-row uses displayToBaseSlug |
| Delta Two (replaces accounts/fireworks/models/delta-0) | \`accounts/fireworks/models/delta-2\` | Standard | 131072 | Primary from Model ID |
`;
  const idColRes = parseFireworksDocsCatalog({ pricing: pricingWithIdCol }, "global");
  assert.ok(idColRes.models.includes("accounts/fireworks/models/gamma-1"));
  assert.ok(idColRes.models.includes("accounts/fireworks/routers/gamma-1-fast"));
  assert.ok(idColRes.models.includes("accounts/fireworks/routers/gamma-1-flex"));
  assert.equal(idColRes.modelContexts["accounts/fireworks/models/gamma-1"], 16384);
  assert.equal(idColRes.modelContexts["accounts/fireworks/routers/gamma-1-fast"], 16384);
  assert.equal(idColRes.modelContexts["accounts/fireworks/routers/gamma-1-flex"], 16384);
  assert.equal(idColRes.modelContexts["accounts/fireworks/models/delta-2"], 131072);
  assert.equal(idColRes.models.includes("accounts/fireworks/routers/delta-2-fast"), false);
  assert.equal(idColRes.modelContexts["accounts/fireworks/models/delta-0"], undefined);

  // 3. Multiple canonical IDs in modelCell without idCol must NOT overwrite displayToBaseSlug or synthesize routers
  const pricingMultiId = `# Pricing

| Model | Mode | Context |
| --- | --- | --- |
| [Omega](https://app.fireworks.ai/models/fireworks/omega-2) | Standard | 65536 |
| Omega (\`accounts/fireworks/models/omega-2\`, replaces \`accounts/fireworks/models/omega-1\`) | Fast | 32768 |
| Omega Flex | Flex | 65536 |
`;
  const multiRes = parseFireworksDocsCatalog({ pricing: pricingMultiId }, "global");
  assert.ok(multiRes.models.includes("accounts/fireworks/models/omega-2"));
  assert.ok(multiRes.models.includes("accounts/fireworks/routers/omega-2-flex"));
  assert.equal(multiRes.models.includes("accounts/fireworks/routers/omega-1-fast"), false);
  assert.equal(multiRes.models.includes("accounts/fireworks/routers/omega-1-flex"), false);
  assert.equal(multiRes.modelContexts["accounts/fireworks/models/omega-1"], undefined);
});

test("parseFireworksDocsCatalog honors CommonMark 0-3 space fences and splits multi-alias backtick spans (L3 / Sol #13)", () => {
  // L3(a) / Sol #13: 4-space indented ``` (and tab-indented ```) must NOT open a fence and hide subsequent tables
  const openModels = `# Open Models

    \`\`\`

| Model | Model ID | Aliases | Context |
| --- | --- | --- | --- |
| Indented Safe 1 | \`indented-safe-1\` | \`alias-a1, alias-b2\` | 128K |
| Indented Safe 2 | \`indented-safe-2\` | \`alias-c3; alias-d4\`, plain-alias-5 | 64K |

\t\`\`\`

| Model | Model ID | Context |
| --- | --- | --- |
| Tab Safe 3 | \`tab-safe-3\` | 32K |

   \`\`\`python
    \`\`\`
# Embeddings comment inside 3-space fence with 4-space literal backticks inside must stay fenced
   \`\`\`

| Model | Model ID | Context |
| --- | --- | --- |
| After Valid 3-Space Fence | \`after-3space-4\` | 256K |
`;

  const parsed = parseFireworksDocsCatalog({ openModels }, "global");
  // L3(a): all tables after 4-space and tab-indented ``` survive, and 3-space fence properly protects # Embeddings
  for (const [id, ctx] of [
    ["accounts/fireworks/models/indented-safe-1", 128 * 1024],
    ["accounts/fireworks/models/indented-safe-2", 64 * 1024],
    ["accounts/fireworks/models/tab-safe-3", 32 * 1024],
    ["accounts/fireworks/models/after-3space-4", 256 * 1024],
    // L3(b): multi-alias backtick spans preserve every alias
    ["alias-a1", 128 * 1024],
    ["alias-b2", 128 * 1024],
    ["alias-c3", 64 * 1024],
    ["alias-d4", 64 * 1024],
    ["plain-alias-5", 64 * 1024],
  ] as const) {
    assert.ok(parsed.models.includes(id), `missing expected id: ${id}`);
    assert.equal(parsed.modelContexts[id], ctx, `wrong context for: ${id}`);
  }
});

test("P5.9 M12: pricing row linking multiple distinct models maps each distinct label while suppressing conflicting same-label slugs", () => {
  const pricing = `# Pricing

| Model | Mode | Context |
| --- | --- | --- |
| [Alpha](https://app.fireworks.ai/models/fireworks/alpha-v1), [Beta](https://app.fireworks.ai/models/fireworks/beta-v1) | Standard | 128K |
| Alpha Flex | Flex | 128K |
| Beta Flex | Flex | 128K |
| [Shared](https://app.fireworks.ai/models/fireworks/shared-a), [Shared](https://app.fireworks.ai/models/fireworks/shared-b) | Standard | 64K |
| Shared Flex | Flex | 64K |
`;
  const parsed = parseFireworksDocsCatalog({ pricing }, "global");
  assert.ok(parsed.models.includes("accounts/fireworks/routers/alpha-v1-flex"));
  assert.ok(parsed.models.includes("accounts/fireworks/routers/beta-v1-flex"));
  assert.equal(parsed.models.includes("accounts/fireworks/routers/shared-a-flex"), false);
  assert.equal(parsed.models.includes("accounts/fireworks/routers/shared-b-flex"), false);
});
