import "./isolated-env.mts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import type * as Ui from "../../src/ui/ui.mts";
import { readConfigSnapshot, resolveRoleConfig, trustedConfigPath } from "../../src/config/config.mts";
import { platformSandboxDefault } from "../../src/config/config-policy.mts";
import { runDoctorSubprocess } from "../../src/ui/ui-state.mts";
import { renderHtml } from "../../src/ui/ui-html.mts";

const UI_URL = new URL("../../src/ui/ui.mjs", import.meta.url).href;

function rawHttp(opts: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: "127.0.0.1",
      port: opts.port,
      method: opts.method ?? "GET",
      path: opts.path,
      headers: { Host: `127.0.0.1:${opts.port}`, ...(opts.headers ?? {}) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

test("ui server enforces 127.0.0.1, session cookie, CSRF, Host/Origin, body cap, secret redaction, and full workflow", async () => {
  const root = mkdtempSync(join(tmpdir(), "ds-unit-ui-"));
  const home = join(root, "home");
  const xdg = join(root, "xdg");
  const skill = join(root, "skill");
  const cfgDir = join(root, "cfg");
  const cfg = join(cfgDir, "config");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(xdg, { recursive: true, mode: 0o700 });
  mkdirSync(skill, { recursive: true, mode: 0o700 });
  mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(skill, "SKILL.md"), "# skill\n");

  const ui = (await import(UI_URL)) as typeof Ui;
  let lastProbeIncludeDocs: boolean | undefined;
  const running = await ui.startUiServer({
    port: 0,
    configPath: cfg,
    home,
    xdgConfigHome: xdg,
    skillDir: skill,
    env: { FIREWORKS_API_KEY: "fw-env-secret-must-never-leak" },
    probeModels: async (opts) => {
      lastProbeIncludeDocs = opts.includeDocsFallback;
      if (opts.endpoint.includes("fail-stored.test")) {
        return {
          ok: false,
          status: 500,
          models: [],
          modelContexts: {} as Record<string, number>,
          source: "src-super-direct-secret-999",
          warning: "warn-super-direct-secret-999",
          error: "upstream echoed super-direct-secret-999",
        };
      }
      if (opts.endpoint.includes("fail.test")) {
        return {
          ok: false,
          status: 401,
          models: [],
          modelContexts: {} as Record<string, number>,
          source: `src-${opts.apiKey}`,
          warning: `warn-${opts.apiKey}`,
          error: `bad key ${opts.apiKey}`,
        };
      }
      if (opts.endpoint.includes("reflect.test") || opts.endpoint.includes("api.fireworks.ai")) {
        return {
          ok: true,
          status: 200,
          models: [`model-${opts.apiKey}`],
          modelContexts: { [`ctx-${opts.apiKey}`]: 32768 } as Record<string, number>,
          source: `fireworks-docs-${opts.apiKey}`,
          warning: `API warning echoing ${opts.apiKey}`,
          error: null,
        };
      }
      if (opts.endpoint.includes("docs-warn.test")) {
        return {
          ok: true,
          status: 401,
          models: ["auto", "accounts/fireworks/models/deepseek-v4p1-flash-1214"],
          modelContexts: { "accounts/fireworks/models/deepseek-v4p1-flash-1214": 1048576 } as Record<string, number>,
          source: "fireworks-docs",
          warning: "Live Fireworks API unavailable (HTTP 401); loaded official Fireworks docs lineup",
          error: null,
        };
      }
      if (opts.endpoint.includes("origin-check.test")) {
        return {
          ok: true,
          status: 200,
          models: [opts.apiKey === "" ? "NO_KEY" : "HAS_KEY"],
          modelContexts: {} as Record<string, number>,
          error: null,
        };
      }
      return {
        ok: true,
        status: 200,
        models: ["local-qwen", "accounts/fireworks/models/kimi-k3p1-pro"],
        modelContexts: { "local-qwen": 65536 } as Record<string, number>,
        error: null,
      };
    },
  });

  try {
    const addr = running.server.address();
    assert.ok(addr && typeof addr !== "string");
    assert.equal(addr.address, "127.0.0.1");

    // Security gates before login
    assert.equal((await rawHttp({ port: running.port, path: "/" })).status, 403);
    assert.equal((await rawHttp({ port: running.port, path: "/?token=wrong" })).status, 403);
    assert.equal((await rawHttp({ port: running.port, path: "/api/state" })).status, 403);
    assert.equal((await rawHttp({ port: running.port, path: "/", headers: { Host: `evil.test:${running.port}` } })).status, 403);

    // Tokenized entry sets HttpOnly; SameSite=Strict cookie, redirects to /, is single-use,
    // and issues a distinct session cookie value !== entryToken.
    const entryToken = new URL(running.entryUrl).searchParams.get("token");
    assert.ok(entryToken && entryToken.length >= 32);
    assert.equal(entryToken, running.sessionToken);
    const login = await rawHttp({ port: running.port, path: `/?token=${entryToken}` });
    assert.equal(login.status, 302);
    const setCookie = String(login.headers["set-cookie"] ?? "");
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    const cookie = setCookie.split(";")[0]!;
    const sessionCookieVal = cookie.slice("ds_ui_session=".length);
    assert.ok(sessionCookieVal.length >= 32);
    assert.notEqual(sessionCookieVal, entryToken, "ds_ui_session cookie must differ from one-time entryToken");
    // Reusing the one-time entry token must fail.
    assert.equal((await rawHttp({ port: running.port, path: `/?token=${entryToken}` })).status, 403);

    // Root HTML embeds csrfToken, sets security headers, groups Core vs Optional tools,
    // enforces prototype-safe PROBED_CTX guard, and never hardcodes a private LAN IP.
    const html = await rawHttp({ port: running.port, path: "/", headers: { Cookie: cookie } });
    assert.equal(html.status, 200);
    assert.match(String(html.headers["content-security-policy"] ?? ""), /default-src 'none'/);
    assert.equal(html.headers["x-content-type-options"], "nosniff");
    assert.equal(html.headers["cache-control"], "no-store");
    assert.equal(html.headers["referrer-policy"], "no-referrer");
    assert.equal(/\b192\.168\./.test(html.body), false);
    assert.match(html.body, /Core \(Big-3 default\)/);
    assert.match(html.body, /Optional/);
    assert.match(html.body, /Object\.create\(null\)/);
    assert.match(html.body, /Object\.hasOwn\(PROBED_CTX,\s*m\)/);
    assert.match(html.body, /Number\.isSafeInteger\(PROBED_CTX\[m\]\)/);
    const probedAccessLines = html.body.split("\n").filter((line) => line.includes("PROBED_CTX["));
    assert.ok(probedAccessLines.length > 0);
    for (const line of probedAccessLines) {
      assert.match(line, /Object\.hasOwn\(PROBED_CTX/, "PROBED_CTX[...] lookup must be guarded by Object.hasOwn");
      assert.match(line, /Number\.isSafeInteger/, "PROBED_CTX[...] lookup must validate Number.isSafeInteger");
    }
    const match = /const CSRF = "([a-f0-9]+)";/.exec(html.body);
    assert.ok(match);
    const csrf = match[1]!;

    // Missing CSRF header rejected even with valid cookie
    assert.equal((await rawHttp({ port: running.port, path: "/api/state", headers: { Cookie: cookie } })).status, 403);

    // Cross-origin POST rejected
    const badOrigin = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: { Cookie: cookie, "X-DS-Token": csrf, Origin: "https://evil.test", "Content-Type": "application/json" },
      body: JSON.stringify({ role: "default", model: "x" }),
    });
    assert.equal(badOrigin.status, 403);

    // Oversized body rejected with 413
    const tooBig = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ role: "default", model: "a".repeat(70 * 1024) }),
    });
    assert.equal(tooBig.status, 413);

    // Redirected config rejects sandbox=off and verifyNetwork=loopback
    const badSb = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ role: "default", sandbox: "off" }),
    });
    assert.equal(badSb.status, 403);
    const badNet = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ role: "default", verifyNetwork: "loopback" }),
    });
    assert.equal(badNet.status, 403);

    // Save direct API key and confirm /api/state NEVER leaks raw key or env var value
    const saved = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "default",
        preset: "fireworks",
        endpoint: "https://api.fireworks.ai/inference/v1",
        authMode: "direct",
        directApiKey: "super-direct-secret-999",
        model: "auto",
        effort: "high",
        contextWindow: "131072",
      }),
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.includes("super-direct-secret-999"), false);
    assert.equal(saved.body.includes("fw-env-secret-must-never-leak"), false);
    if (process.platform !== "win32") {
      assert.equal(statSync(cfg).mode & 0o777, 0o600);
    }
    assert.match(readFileSync(cfg, "utf8"), /DS_API_KEY=super-direct-secret-999/);

    const st = await rawHttp({ port: running.port, path: "/api/state", headers: { Cookie: cookie, "X-DS-Token": csrf } });
    assert.equal(st.status, 200);
    assert.equal(st.body.includes("super-direct-secret-999"), false);
    assert.equal(st.body.includes("fw-env-secret-must-never-leak"), false);
    const stJson = JSON.parse(st.body);
    assert.equal(stJson.profiles.default.hasDirectKey, true);
    assert.equal(stJson.detectedEnvVars.FIREWORKS_API_KEY, true);
    const toolTiers = Object.fromEntries((stJson.tools as Array<{ id: string; tier: string }>).map((t) => [t.id, t.tier]));
    assert.deepEqual(toolTiers, {
      claude: "core",
      codex: "core",
      agy: "core",
      gemini: "core",
      opencode: "extra",
      omp: "extra",
      hermes: "extra",
    });
    const fwPreset = (stJson.presets as Array<{ id: string; quickModels: string[] }>).find((p) => p.id === "fireworks");
    assert.ok(fwPreset?.quickModels.includes("accounts/fireworks/models/deepseek-v4p1-flash-1214"));
    assert.ok(fwPreset?.quickModels.includes("accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast"));
    assert.ok(fwPreset?.quickModels.includes("accounts/fireworks/models/glm-5p4"));
    assert.ok(fwPreset?.quickModels.includes("accounts/fireworks/models/kimi-k3p1-pro"));

    // Probe passes includeDocsFallback: true, returns modelContexts, source, and warning.
    lastProbeIncludeDocs = undefined;
    const probeOk = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/probe",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: "http://127.0.0.1:8000/v1" }),
    });
    assert.equal(probeOk.status, 200);
    assert.equal(lastProbeIncludeDocs, true);
    assert.equal(JSON.parse(probeOk.body).modelContexts["local-qwen"], 65536);

    const probeDocsWarn = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/probe",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: "https://docs-warn.test/v1" }),
    });
    assert.equal(probeDocsWarn.status, 200);
    const docsWarnJson = JSON.parse(probeDocsWarn.body);
    assert.equal(docsWarnJson.source, "fireworks-docs");
    assert.equal(docsWarnJson.warning, "Live Fireworks API unavailable (HTTP 401); loaded official Fireworks docs lineup");
    assert.equal(docsWarnJson.modelContexts["accounts/fireworks/models/deepseek-v4p1-flash-1214"], 1048576);

    const probeErr = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/probe",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: "https://fail.test/v1", directApiKey: "probe-secret-777" }),
    });
    assert.equal(probeErr.status, 200);
    assert.equal(probeErr.body.includes("probe-secret-777"), false);
    const probeErrJson = JSON.parse(probeErr.body);
    assert.match(probeErrJson.error, /\[REDACTED\]/);
    assert.match(probeErrJson.warning, /\[REDACTED\]/);
    assert.match(probeErrJson.source, /\[REDACTED\]/);

    // Invalid apiKeyEnv name is rejected with 400; __proto__/toString never crash or inherit.
    const badEnvProbe = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/probe",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: "http://127.0.0.1:8000/v1", apiKeyEnv: "123-bad" }),
    });
    assert.equal(badEnvProbe.status, 400);
    const protoEnvProbe = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/probe",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: "https://origin-check.test/v1", apiKeyEnv: "__proto__" }),
    });
    assert.equal(protoEnvProbe.status, 200);
    assert.deepEqual(JSON.parse(protoEnvProbe.body).models, ["NO_KEY"]);

    // Successful probe redacts reflected secrets in models[], modelContexts keys, warning, and source:
    // 1. Direct key supplied in request
    const probeReflect = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/probe",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: "https://reflect.test/v1", directApiKey: "reflect-secret-888" }),
    });
    assert.equal(probeReflect.status, 200);
    assert.equal(probeReflect.body.includes("reflect-secret-888"), false);
    const reflectJson = JSON.parse(probeReflect.body);
    assert.match(reflectJson.models[0], /\[REDACTED\]/);
    assert.ok(Object.keys(reflectJson.modelContexts).some((k) => k.includes("[REDACTED]")));
    assert.match(reflectJson.warning, /\[REDACTED\]/);
    assert.match(reflectJson.source, /\[REDACTED\]/);

    // 2. Stored config DS_API_KEY ("super-direct-secret-999") reflected in models, modelContexts, warning, and error
    const probeReflectStored = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/probe",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: "https://api.fireworks.ai/inference/v1", useStoredKey: true }),
    });
    assert.equal(probeReflectStored.status, 200);
    assert.equal(probeReflectStored.body.includes("super-direct-secret-999"), false);
    const reflectStoredJson = JSON.parse(probeReflectStored.body);
    assert.match(reflectStoredJson.models[0], /\[REDACTED\]/);
    assert.ok(Object.keys(reflectStoredJson.modelContexts).some((k) => k.includes("[REDACTED]")));
    assert.match(reflectStoredJson.warning, /\[REDACTED\]/);
    assert.match(reflectStoredJson.source, /\[REDACTED\]/);

    const probeReflectStoredErr = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/probe",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: "https://fail-stored.test/v1" }),
    });
    assert.equal(probeReflectStoredErr.status, 200);
    assert.equal(probeReflectStoredErr.body.includes("super-direct-secret-999"), false);
    const reflectStoredErrJson = JSON.parse(probeReflectStoredErr.body);
    assert.match(reflectStoredErrJson.error, /\[REDACTED\]/);
    assert.match(reflectStoredErrJson.warning, /\[REDACTED\]/);
    assert.match(reflectStoredErrJson.source, /\[REDACTED\]/);

    // 3. Env-var secret (apiKeyEnv: "FIREWORKS_API_KEY") reflected in models, modelContexts, warning, and error
    const probeReflectEnv = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/probe",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: "https://reflect.test/v1", apiKeyEnv: "FIREWORKS_API_KEY" }),
    });
    assert.equal(probeReflectEnv.status, 200);
    assert.equal(probeReflectEnv.body.includes("fw-env-secret-must-never-leak"), false);
    const reflectEnvJson = JSON.parse(probeReflectEnv.body);
    assert.match(reflectEnvJson.models[0], /\[REDACTED\]/);
    assert.ok(Object.keys(reflectEnvJson.modelContexts).some((k) => k.includes("[REDACTED]")));
    assert.match(reflectEnvJson.warning, /\[REDACTED\]/);
    assert.match(reflectEnvJson.source, /\[REDACTED\]/);

    const probeReflectEnvErr = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/probe",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: "https://fail.test/v1", apiKeyEnv: "FIREWORKS_API_KEY" }),
    });
    assert.equal(probeReflectEnvErr.status, 200);
    assert.equal(probeReflectEnvErr.body.includes("fw-env-secret-must-never-leak"), false);
    const reflectEnvErrJson = JSON.parse(probeReflectEnvErr.body);
    assert.match(reflectEnvErrJson.error, /\[REDACTED\]/);
    assert.match(reflectEnvErrJson.warning, /\[REDACTED\]/);

    // useStoredKey=true must NOT send stored key to a different origin.
    const probeCrossOrigin = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/probe",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: "https://origin-check.test/v1", useStoredKey: true }),
    });
    assert.deepEqual(JSON.parse(probeCrossOrigin.body).models, ["NO_KEY"]);

    // authMode="none" clears role-only auth even when base profile has no auth.
    await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ role: "default", authMode: "none" }),
    });
    await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "worker", endpoint: "https://api.openai.com/v1", authMode: "direct", directApiKey: "worker-only-secret",
      }),
    });
    assert.match(readFileSync(cfg, "utf8"), /DS_WORKER_API_KEY=worker-only-secret/);
    const clearedWorker = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ role: "worker", authMode: "none" }),
    });
    assert.equal(clearedWorker.status, 200);
    assert.equal(clearedWorker.body.includes("worker-only-secret"), false);
    assert.match(readFileSync(cfg, "utf8"), /^DS_WORKER_API_KEY=""$/m);

    // /api/save endpoint || fallback: role without its own endpoint inherits base DS_ENDPOINT
    // and rejects non-loopback http:// + API key with HTTP 400 via HttpClientError.
    const savedHttpBase = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "default",
        endpoint: "http://10.20.30.40:8000/v1",
        authMode: "none",
      }),
    });
    assert.equal(savedHttpBase.status, 200);
    const inheritedHttpWithEnvKey = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "critic",
        authMode: "env",
        apiKeyEnv: "CRITIC_REMOTE_KEY",
      }),
    });
    assert.equal(inheritedHttpWithEnvKey.status, 400);
    assert.match(JSON.parse(inheritedHttpWithEnvKey.body).error, /non-loopback http/);

    const inheritedHttpWithDirectKey = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "reviewer",
        endpoint: "",
        authMode: "direct",
        directApiKey: "reviewer-secret-blocked",
      }),
    });
    assert.equal(inheritedHttpWithDirectKey.status, 400);
    assert.match(JSON.parse(inheritedHttpWithDirectKey.body).error, /non-loopback http/);
    assert.equal(readFileSync(cfg, "utf8").includes("reviewer-secret-blocked"), false);

    // Connect & disconnect agy, omp, hermes, opencode
    const conn = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/connect",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ tools: ["agy", "omp", "hermes", "opencode"], unlink: false }),
    });
    assert.equal(conn.status, 200);
    assert.equal(readlinkSync(join(home, ".gemini", "config", "skills", "worker")), skill);
    assert.equal(readlinkSync(join(home, ".omp", "agent", "skills", "worker")), skill);
    assert.equal(readlinkSync(join(home, ".hermes", "skills", "worker")), skill);
    assert.equal(readlinkSync(join(xdg, "opencode", "skills", "worker")), skill);

    // Doctor --config runs and never leaks stored secret
    const doc = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/doctor",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "config" }),
    });
    assert.equal(doc.status, 200);
    assert.equal(doc.body.includes("super-direct-secret-999"), false);
  } finally {
    await running.close();
    rmSync(root, { recursive: true, force: true });
  }
});

function rawSocketRequest(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = createConnection({ host: "127.0.0.1", port }, () => {
      sock.write(rawRequest);
    });
    let data = "";
    sock.on("data", (chunk: Buffer) => { data += chunk.toString("utf8"); });
    sock.on("end", () => resolve(data));
    sock.on("error", reject);
  });
}

test("ui #4/#22/#26: masks secret-like apiKeyEnv, rejects malformed/absolute URLs & EACCES cleanly, clears wire, validates sandbox/verifyNetwork, caps probe/doctor concurrency, and shuts down keep-alive", async () => {
  const root = mkdtempSync(join(tmpdir(), "ds-unit-ui-p55-"));
  const home = join(root, "home");
  const xdg = join(root, "xdg");
  const skill = join(root, "skill");
  const cfgDir = join(root, "cfg");
  const cfg = join(cfgDir, "config");
  const slowDoctor = join(root, "slow-doctor.mjs");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(xdg, { recursive: true, mode: 0o700 });
  mkdirSync(skill, { recursive: true, mode: 0o700 });
  mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(skill, "SKILL.md"), "# skill\n");
  writeFileSync(slowDoctor, 'setTimeout(() => console.log("slow-doctor-ok"), 350);\n', { mode: 0o700 });

  // Pre-seed config with a secret-like API_KEY_ENV, valid COMMAND_CODE_API_KEY, and DS_WIRE=responses.
  writeFileSync(cfg, [
    "DS_ENDPOINT=https://api.fireworks.ai/inference/v1",
    "DS_API_KEY_ENV=fw_3Zabcd1234567890",
    "DS_CRITIC_API_KEY_ENV=COMMAND_CODE_API_KEY",
    "DS_WORKER_API_KEY_ENV=FIREWORKS_API_KEY",
    "DS_WIRE=responses",
    "DS_CRITIC_WIRE=responses",
    "",
  ].join("\n"), { mode: 0o600 });

  const pendingProbeResolvers: Array<() => void> = [];
  const ui = (await import(UI_URL)) as typeof Ui;
  const running = await ui.startUiServer({
    port: 0,
    configPath: cfg,
    home,
    xdgConfigHome: xdg,
    skillDir: skill,
    doctorScript: slowDoctor,
    env: { FIREWORKS_API_KEY: "fw-secret", COMMAND_CODE_API_KEY: "cc-secret" },
    probeModels: async (opts) => {
      if (opts.endpoint.includes("slow-probe.test")) {
        await new Promise<void>((resolve) => { pendingProbeResolvers.push(resolve); });
      }
      return { ok: true, status: 200, models: ["m1"], modelContexts: {}, error: null };
    },
  });

  try {
    // #22: Malformed URL and absolute-form URLs rejected with HTTP 400 BEFORE auth (never 500 or 200).
    const malformedRaw = await rawSocketRequest(
      running.port,
      `GET //[invalid HTTP/1.1\r\nHost: 127.0.0.1:${running.port}\r\nConnection: close\r\n\r\n`,
    );
    assert.match(malformedRaw, /^HTTP\/1\.1 400 /);

    const absHttpRaw = await rawSocketRequest(
      running.port,
      `GET http://evil.com/api/state HTTP/1.1\r\nHost: 127.0.0.1:${running.port}\r\nConnection: close\r\n\r\n`,
    );
    assert.match(absHttpRaw, /^HTTP\/1\.1 400 /);

    const protoRelRaw = await rawSocketRequest(
      running.port,
      `GET //evil.com/api/state HTTP/1.1\r\nHost: 127.0.0.1:${running.port}\r\nConnection: close\r\n\r\n`,
    );
    assert.match(protoRelRaw, /^HTTP\/1\.1 400 /);

    const backslashRaw = await rawSocketRequest(
      running.port,
      `GET /\\evil.com/api/state HTTP/1.1\r\nHost: 127.0.0.1:${running.port}\r\nConnection: close\r\n\r\n`,
    );
    assert.match(backslashRaw, /^HTTP\/1\.1 400 /);

    // Log in cleanly
    const entryToken = new URL(running.entryUrl).searchParams.get("token")!;
    const login = await rawHttp({ port: running.port, path: `/?token=${entryToken}` });
    assert.equal(login.status, 302);
    const cookie = String(login.headers["set-cookie"] ?? "").split(";")[0]!;
    const html = await rawHttp({ port: running.port, path: "/", headers: { Cookie: cookie } });
    const csrf = /const CSRF = "([a-f0-9]+)";/.exec(html.body)![1]!;
    const authHeaders = { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" };

    // #22: Authenticated absolute-form URL also rejected with 400.
    const authedAbs = await rawSocketRequest(
      running.port,
      `GET http://evil.com/api/state HTTP/1.1\r\nHost: 127.0.0.1:${running.port}\r\nCookie: ${cookie}\r\nX-DS-Token: ${csrf}\r\nConnection: close\r\n\r\n`,
    );
    assert.match(authedAbs, /^HTTP\/1\.1 400 /);

    // #4: /api/state masks secret-like apiKeyEnv while keeping COMMAND_CODE_API_KEY & FIREWORKS_API_KEY unmasked.
    const st = await rawHttp({ port: running.port, path: "/api/state", headers: { Cookie: cookie, "X-DS-Token": csrf } });
    assert.equal(st.status, 200);
    assert.equal(st.body.includes("fw_3Zabcd1234567890"), false);
    const stJson = JSON.parse(st.body);
    assert.equal(stJson.profiles.default.apiKeyEnv, "[redacted-invalid-or-secret-like]");
    assert.equal(stJson.profiles.critic.apiKeyEnv, "COMMAND_CODE_API_KEY");
    assert.equal(stJson.profiles.worker.apiKeyEnv, "FIREWORKS_API_KEY");

    // #4: /api/save and /api/probe reject secret-like apiKeyEnv with HTTP 400 without echoing.
    const saveSecretEnv = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({ role: "default", authMode: "env", apiKeyEnv: "sk_live_1234567890abcdef" }),
    });
    assert.equal(saveSecretEnv.status, 400);
    assert.equal(saveSecretEnv.body.includes("sk_live_1234567890abcdef"), false);

    const probeSecretEnv = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/probe",
      headers: authHeaders,
      body: JSON.stringify({ endpoint: "https://api.fireworks.ai/inference/v1", apiKeyEnv: "fw_3Zabcd1234567890" }),
    });
    assert.equal(probeSecretEnv.status, 400);
    assert.equal(probeSecretEnv.body.includes("fw_3Zabcd1234567890"), false);

    // #26: Clear DS_WIRE and DS_CRITIC_WIRE by sending wire: "".
    const clearDefaultWire = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({ role: "default", authMode: "env", apiKeyEnv: "FIREWORKS_API_KEY", wire: "" }),
    });
    assert.equal(clearDefaultWire.status, 200, clearDefaultWire.body);
    assert.equal(JSON.parse(clearDefaultWire.body).state.profiles.default.wire, "");
    assert.doesNotMatch(readFileSync(cfg, "utf8"), /^DS_WIRE=/m);

    const clearCriticWire = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({ role: "critic", wire: "" }),
    });
    assert.equal(clearCriticWire.status, 200, clearCriticWire.body);
    assert.equal(JSON.parse(clearCriticWire.body).state.profiles.critic.wire, "");
    assert.doesNotMatch(readFileSync(cfg, "utf8"), /^DS_CRITIC_WIRE=/m);

    // #26: Invalid sandbox and verifyNetwork values return HTTP 400 (never silently 200).
    const badSandbox = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({ role: "default", sandbox: "disabled" }),
    });
    assert.equal(badSandbox.status, 400);

    const badVerifyNet = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({ role: "default", verifyNetwork: "internet" }),
    });
    assert.equal(badVerifyNet.status, 400);

    // #22: Read-only config dir returns clean HTTP 403 without leaking .config.tmp-*.
    if (process.platform !== "win32") {
      chmodSync(cfgDir, 0o500);
      try {
        const roSave = await rawHttp({
          port: running.port,
          method: "POST",
          path: "/api/save",
          headers: authHeaders,
          body: JSON.stringify({ role: "default", model: "blocked-by-ro" }),
        });
        assert.equal(roSave.status, 403, roSave.body);
        assert.match(JSON.parse(roSave.body).error, /permission denied/i);
        assert.equal(roSave.body.includes(".config.tmp-"), false);
      } finally {
        chmodSync(cfgDir, 0o700);
      }
    }

    // #26: Concurrent /api/probe cap (max 2 -> 3rd gets HTTP 429; slots freed after completion).
    const p1 = rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/probe",
      headers: authHeaders,
      body: JSON.stringify({ endpoint: "https://slow-probe.test/v1" }),
    });
    const p2 = rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/probe",
      headers: authHeaders,
      body: JSON.stringify({ endpoint: "https://slow-probe.test/v1" }),
    });
    while (pendingProbeResolvers.length < 2) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const p3 = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/probe",
      headers: authHeaders,
      body: JSON.stringify({ endpoint: "https://fast.test/v1" }),
    });
    assert.equal(p3.status, 429);
    assert.match(JSON.parse(p3.body).error, /Too many concurrent \/api\/probe/);
    while (pendingProbeResolvers.length > 0) pendingProbeResolvers.shift()!();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const p4 = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/probe",
      headers: authHeaders,
      body: JSON.stringify({ endpoint: "https://fast.test/v1" }),
    });
    assert.equal(p4.status, 200);

    // #26: Concurrent /api/doctor cap (max 2 -> 3rd gets HTTP 429; slots freed after completion).
    const docResults = await Promise.all([
      rawHttp({ port: running.port, method: "POST", path: "/api/doctor", headers: authHeaders, body: JSON.stringify({ mode: "config" }) }),
      rawHttp({ port: running.port, method: "POST", path: "/api/doctor", headers: authHeaders, body: JSON.stringify({ mode: "config" }) }),
      rawHttp({ port: running.port, method: "POST", path: "/api/doctor", headers: authHeaders, body: JSON.stringify({ mode: "config" }) }),
    ]);
    const docStatuses = docResults.map((r) => r.status).sort((a, b) => a - b);
    assert.deepEqual(docStatuses, [200, 200, 429]);
    const docAfter = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/doctor",
      headers: authHeaders,
      body: JSON.stringify({ mode: "config" }),
    });
    assert.equal(docAfter.status, 200);

    // #26: /api/shutdown calls closeAllConnections so an open keep-alive socket cannot hang close.
    const keepAliveAgent = new HttpAgent({ keepAlive: true, maxSockets: 2 });
    try {
      await new Promise<void>((resolve, reject) => {
        const req = httpRequest({
          hostname: "127.0.0.1",
          port: running.port,
          method: "GET",
          path: "/api/state",
          agent: keepAliveAgent,
          headers: { Host: `127.0.0.1:${running.port}`, Cookie: cookie, "X-DS-Token": csrf },
        }, (res) => {
          res.resume();
          res.on("end", () => resolve());
        });
        req.on("error", reject);
        req.end();
      });

      const closedPromise = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("server did not close promptly with keep-alive socket open")), 2000);
        running.server.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });

      const shut = await rawHttp({
        port: running.port,
        method: "POST",
        path: "/api/shutdown",
        headers: authHeaders,
        body: "{}",
      });
      assert.equal(shut.status, 200);
      assert.deepEqual(JSON.parse(shut.body), { ok: true });
      await closedPromise;
    } finally {
      keepAliveAgent.destroy();
    }
  } finally {
    await running.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// Minimal DOM harness to execute the rendered UI <script> directly against a live UI server.
type MockEl = {
  id: string;
  value: string;
  placeholder: string;
  textContent: string;
  disabled: boolean;
  dataset: Record<string, string>;
  style: Record<string, string>;
  classes: Set<string>;
  classList: {
    add: (...c: string[]) => void;
    remove: (...c: string[]) => void;
    toggle: (c: string, force?: boolean) => boolean;
    contains: (c: string) => boolean;
  };
  children: MockEl[];
  listeners: Map<string, Array<() => unknown>>;
  innerHTML: string;
  className: string;
  parentNode?: MockEl;
  appendChild: (c: MockEl) => MockEl;
  remove: () => void;
  addEventListener: (ev: string, fn: () => unknown) => void;
  click: () => Promise<void>;
  querySelector: (sel: string) => MockEl | null;
};

function makeMockEl(id = ""): MockEl {
  const classes = new Set<string>();
  const children: MockEl[] = [];
  const listeners = new Map<string, Array<() => unknown>>();
  const el: MockEl = {
    id,
    value: "",
    placeholder: "",
    textContent: "",
    disabled: false,
    dataset: {},
    style: {},
    classes,
    classList: {
      add: (...cs: string[]) => { for (const c of cs) classes.add(c); },
      remove: (...cs: string[]) => { for (const c of cs) classes.delete(c); },
      toggle: (c: string, force?: boolean) => {
        const next = force === undefined ? !classes.has(c) : Boolean(force);
        if (next) classes.add(c);
        else classes.delete(c);
        return next;
      },
      contains: (c: string) => classes.has(c),
    },
    children,
    listeners,
    get innerHTML() { return ""; },
    set innerHTML(_v: string) { children.length = 0; },
    className: "",
    appendChild(c: MockEl) { c.parentNode = el; children.push(c); return c; },
    remove() {
      const p = el.parentNode;
      if (!p) return;
      const idx = p.children.indexOf(el);
      if (idx >= 0) p.children.splice(idx, 1);
    },
    addEventListener(ev: string, fn: () => unknown) {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
    },
    async click() {
      for (const fn of listeners.get("click") ?? []) {
        await fn();
      }
    },
    querySelector(sel: string) {
      const m = /option\[value="([^"]*)"\]/.exec(sel);
      if (m) return children.find((c) => c.value === m[1]) ?? null;
      return null;
    },
  };
  return el;
}

async function mountUiScript(htmlBody: string, port: number, cookie: string,
  beforeState?: (setLang: (lang: string) => void, sandbox: MockEl) => void) {
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(htmlBody);
  assert.ok(scriptMatch, "expected inline <script> in UI HTML");
  const elements = new Map<string, MockEl>();
  const getEl = (id: string): MockEl => {
    let el = elements.get(id);
    if (!el) {
      el = makeMockEl(id);
      elements.set(id, el);
    }
    return el;
  };
  const wireSel = getEl("wire");
  for (const val of ["", "chat", "anthropic", "responses"]) {
    const opt = makeMockEl();
    opt.value = val;
    wireSel.appendChild(opt);
  }
  getEl("rt-sandbox").appendChild(makeMockEl());
  const authSel = getEl("auth-mode");
  for (const val of ["inherit", "env", "direct", "keep", "none"]) {
    const opt = makeMockEl();
    opt.value = val;
    authSel.appendChild(opt);
  }
  const pendingFetches: Array<Promise<unknown>> = [];
  const doc = {
    getElementById: (id: string) => getEl(id),
    createElement: () => makeMockEl(),
    querySelectorAll: (sel: string) => {
      if (sel === "#role-pills .pill") return getEl("role-pills").children;
      return [];
    },
    body: { innerHTML: "" },
  };
  const sandboxWindow: Record<string, unknown> = {};
  const ctx = {
    URL,
    Object,
    Array,
    Set,
    Number,
    Error,
    Promise,
    setTimeout,
    clearTimeout,
    document: doc,
    window: sandboxWindow,
    fetch: (path: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
      const p = rawHttp({
        port,
        method: init?.method ?? "GET",
        path,
        headers: { Cookie: cookie, ...(init?.headers ?? {}) },
        body: init?.body,
      }).then((r) => ({
        ok: r.status >= 200 && r.status < 300,
        status: r.status,
        json: async () => JSON.parse(r.body),
      }));
      pendingFetches.push(p);
      return p;
    },
  };
  runInNewContext(scriptMatch[1]!, ctx);
  beforeState?.((lang) => runInNewContext(`setLang(${JSON.stringify(lang)})`, ctx), getEl("rt-sandbox"));
  await Promise.all(pendingFetches);
  await new Promise((r) => setTimeout(r, 15));
  return {
    getEl,
    flush: async () => {
      await Promise.all(pendingFetches);
      await new Promise((r) => setTimeout(r, 15));
    },
  };
}

test("ui Sol #3 & Sol #4 & Sol #5 & Sol #13: preserves local auth and custom local paths, handles populated mixed-case apiKeyEnv, and validates merged role wire modes", async () => {
  const root = mkdtempSync(join(tmpdir(), "ds-unit-ui-sol-"));
  const home = join(root, "home");
  const xdg = join(root, "xdg");
  const skill = join(root, "skill");
  const cfgDir = join(root, "cfg");
  const cfg = join(cfgDir, "config");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(xdg, { recursive: true, mode: 0o700 });
  mkdirSync(skill, { recursive: true, mode: 0o700 });
  mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(skill, "SKILL.md"), "# skill\n");

  writeFileSync(cfg, [
    "DS_ENDPOINT=http://127.0.0.1:8000/v1",
    "DS_API_KEY=local-stored-secret-42",
    "DS_MODEL=old-local-model",
    "",
  ].join("\n"), { mode: 0o600 });

  let lastProbedKey = "";
  const ui = (await import(UI_URL)) as typeof Ui;
  const running = await ui.startUiServer({
    port: 0,
    configPath: cfg,
    home,
    xdgConfigHome: xdg,
    skillDir: skill,
    env: { team_internalApiKey: "team-mixed-case-secret-55" },
    probeModels: async (opts) => {
      lastProbedKey = opts.apiKey ?? "";
      return { ok: true, status: 200, models: [`seen-${opts.apiKey || "none"}`], modelContexts: {}, error: null };
    },
  });

  try {
    const entryToken = new URL(running.entryUrl).searchParams.get("token")!;
    const login = await rawHttp({ port: running.port, path: `/?token=${entryToken}` });
    const cookie = String(login.headers["set-cookie"] ?? "").split(";")[0]!;
    const html = await rawHttp({ port: running.port, path: "/", headers: { Cookie: cookie } });
    const csrf = /const CSRF = "([a-f0-9]+)";/.exec(html.body)![1]!;
    const authHeaders = { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" };

    // Sol #3: Client UI initializes local endpoint with stored direct key to authMode="keep" with visible auth-box,
    // and editing ONLY model preserves DS_API_KEY; explicitly picking authMode="none" clears credentials.
    assert.equal(html.body.includes('currentPreset()?.kind === "local" ? "none"'), false);
    const dom1 = await mountUiScript(html.body, running.port, cookie);
    assert.equal(dom1.getEl("auth-mode").value, "keep");
    assert.equal(dom1.getEl("auth-box").classList.contains("hidden"), false);

    // Edit only model and click Save Settings.
    dom1.getEl("model-id").value = "new-local-model";
    await dom1.getEl("btn-save-role").click();
    await dom1.flush();
    assert.match(readFileSync(cfg, "utf8"), /^DS_MODEL=new-local-model$/m);
    assert.match(readFileSync(cfg, "utf8"), /^DS_API_KEY=local-stored-secret-42$/m);

    // Probe with stored key still works after save.
    lastProbedKey = "";
    const probeAfter = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/probe",
      headers: authHeaders,
      body: JSON.stringify({ endpoint: "http://127.0.0.1:8000/v1", useStoredKey: true }),
    });
    assert.equal(probeAfter.status, 200);
    assert.equal(lastProbedKey, "local-stored-secret-42");

    // Explicitly selecting authMode="none" clears local credentials.
    dom1.getEl("auth-mode").value = "none";
    await dom1.getEl("btn-save-role").click();
    await dom1.flush();
    assert.match(readFileSync(cfg, "utf8"), /^DS_API_KEY=""$/m);
    assert.match(readFileSync(cfg, "utf8"), /^DS_API_KEY_ENV=""$/m);

    // Sol #4: Custom local URL with implicit port 80 and custom path /proxy/team/v1.
    writeFileSync(cfg, [
      "DS_ENDPOINT=http://127.0.0.1/proxy/team/v1",
      "DS_MODEL=before-model",
      "",
    ].join("\n"), { mode: 0o600 });

    const dom2 = await mountUiScript(html.body, running.port, cookie);
    assert.equal(dom2.getEl("local-host").value, "127.0.0.1");
    assert.equal(dom2.getEl("local-port").value, "");

    // Editing only model keeps http://127.0.0.1/proxy/team/v1 intact (no :8000, no :80, keeps /proxy/team/v1).
    dom2.getEl("model-id").value = "after-model";
    await dom2.getEl("btn-save-role").click();
    await dom2.flush();
    assert.match(readFileSync(cfg, "utf8"), /^DS_ENDPOINT=http:\/\/127\.0\.0\.1\/proxy\/team\/v1$/m);
    assert.match(readFileSync(cfg, "utf8"), /^DS_MODEL=after-model$/m);

    // Editing host to localhost carries forward /proxy/team/v1 and implicit port 80.
    dom2.getEl("local-host").value = "localhost";
    await dom2.getEl("btn-save-role").click();
    await dom2.flush();
    assert.match(readFileSync(cfg, "utf8"), /^DS_ENDPOINT=http:\/\/localhost\/proxy\/team\/v1$/m);

    // Editing port to 9090 carries forward /proxy/team/v1.
    dom2.getEl("local-port").value = "9090";
    await dom2.getEl("btn-save-role").click();
    await dom2.flush();
    assert.match(readFileSync(cfg, "utf8"), /^DS_ENDPOINT=http:\/\/localhost:9090\/proxy\/team\/v1$/m);

    // Sol #4 (HTTPS implicit port 443 + query string): unrelated edit preserves exact URL; port edit preserves scheme/path/query.
    writeFileSync(cfg, [
      "DS_ENDPOINT=https://127.0.0.1/proxy/team/v1?env=dev",
      "DS_MODEL=https-before",
      "",
    ].join("\n"), { mode: 0o600 });
    const dom3 = await mountUiScript(html.body, running.port, cookie);
    dom3.getEl("model-id").value = "https-after";
    await dom3.getEl("btn-save-role").click();
    await dom3.flush();
    assert.match(readFileSync(cfg, "utf8"), /^DS_ENDPOINT=https:\/\/127\.0\.0\.1\/proxy\/team\/v1\?env=dev$/m);

    dom3.getEl("local-port").value = "8443";
    await dom3.getEl("btn-save-role").click();
    await dom3.flush();
    assert.match(readFileSync(cfg, "utf8"), /^DS_ENDPOINT=https:\/\/127\.0\.0\.1:8443\/proxy\/team\/v1\?env=dev$/m);

    // Sol #5: Populated mixed-case env var name works in /api/save, /api/state, and /api/probe without leaking its secret.
    const saveMixed = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({
        role: "default",
        endpoint: "https://api.example.com/v1",
        authMode: "env",
        apiKeyEnv: "team_internalApiKey",
      }),
    });
    assert.equal(saveMixed.status, 200, saveMixed.body);
    assert.equal(JSON.parse(saveMixed.body).state.profiles.default.apiKeyEnv, "team_internalApiKey");

    const probeMixed = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/probe",
      headers: authHeaders,
      body: JSON.stringify({ endpoint: "https://api.example.com/v1", apiKeyEnv: "team_internalApiKey" }),
    });
    assert.equal(probeMixed.status, 200, probeMixed.body);
    assert.equal(probeMixed.body.includes("team-mixed-case-secret-55"), false);
    assert.match(JSON.parse(probeMixed.body).models[0], /\[REDACTED\]/);

    // Unset mixed-case secret-like name is still rejected with 400.
    const probeUnsetMixed = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/probe",
      headers: authHeaders,
      body: JSON.stringify({ endpoint: "https://api.example.com/v1", apiKeyEnv: "team_unsetMixedKey" }),
    });
    assert.equal(probeUnsetMixed.status, 400);

    // Sol #13: Default DS_WIRE=responses rejected unless explorer, reviewer, worker override chat; UI disables responses option until overridden.
    const badDefaultWire = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({ role: "default", wire: "responses" }),
    });
    assert.equal(badDefaultWire.status, 400);
    const badWireErr = JSON.parse(badDefaultWire.body).error as string;
    assert.match(badWireErr, /explorer/);
    assert.match(badWireErr, /reviewer/);
    assert.match(badWireErr, /worker/);

    const domWire1 = await mountUiScript(html.body, running.port, cookie);
    assert.equal(domWire1.getEl("wire").querySelector('option[value="responses"]')?.disabled, true);

    for (const toolRole of ["explorer", "reviewer", "worker"]) {
      const r = await rawHttp({
        port: running.port,
        method: "POST",
        path: "/api/save",
        headers: authHeaders,
        body: JSON.stringify({ role: toolRole, wire: "chat" }),
      });
      assert.equal(r.status, 200, r.body);
    }

    const domWire2 = await mountUiScript(html.body, running.port, cookie);
    assert.equal(domWire2.getEl("wire").querySelector('option[value="responses"]')?.disabled, false);

    const okDefaultWire = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({ role: "default", wire: "responses" }),
    });
    assert.equal(okDefaultWire.status, 200, okDefaultWire.body);
    assert.equal(JSON.parse(okDefaultWire.body).state.profiles.default.wire, "responses");

    const toolsDom = await mountUiScript(html.body, running.port, cookie);
    await toolsDom.getEl("role-pills").children.find((p) => p.dataset.role === "worker")!.click();
    for (const id of ["anthropic", "google", "inherit"]) {
      await toolsDom.getEl("preset-grid").children.find((p) => p.dataset.preset === id)!.click();
      assert.equal(toolsDom.getEl("wire").value, id === "anthropic" ? "anthropic" : "chat");
    }

    // Clearing worker's chat override while DS_WIRE=responses is active must be rejected naming worker.
    const badClearWorker = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({ role: "worker", wire: "" }),
    });
    assert.equal(badClearWorker.status, 400);
    assert.match(JSON.parse(badClearWorker.body).error, /worker/);
  } finally {
    await running.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("ui P5.7: explicit inherit state (Astra #13 / Sol #3), LAN rebind clearStaleAuth (Carbon #5), auth/blank validation (Helium #8/#9, Sol #12), configError banner (Neon #7), probe sequence guard (Sol #8), isLocalEndpointUrl (Helium #4), and /api/connect FS errors (Carbon #7)", async () => {
  const root = mkdtempSync(join(tmpdir(), "ds-unit-ui-p57-"));
  const home = join(root, "home");
  const xdg = join(root, "xdg");
  const skill = join(root, "skill");
  const cfgDir = join(root, "cfg");
  const cfg = join(cfgDir, "config");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(xdg, { recursive: true, mode: 0o700 });
  mkdirSync(skill, { recursive: true, mode: 0o700 });
  mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(skill, "SKILL.md"), "# skill\n");

  writeFileSync(cfg, [
    "DS_ENDPOINT=https://api.fireworks.ai/inference/v1",
    "DS_API_KEY_ENV=FIREWORKS_API_KEY",
    "DS_MODEL=auto",
    "DS_CONTEXT_WINDOW=131072",
    "DS_WORKER_MODEL=old-model",
    "",
  ].join("\n"), { mode: 0o600 });

  const slowProbeResolvers: Array<() => void> = [];
  const ui = (await import(UI_URL)) as typeof Ui;
  const running = await ui.startUiServer({
    port: 0,
    configPath: cfg,
    home,
    xdgConfigHome: xdg,
    skillDir: skill,
    env: { FIREWORKS_API_KEY: "fw-live-test-key" },
    probeModels: async (opts) => {
      if (opts.endpoint.includes("api.fireworks.ai")) {
        await new Promise<void>((resolve) => { slowProbeResolvers.push(resolve); });
        return {
          ok: true,
          status: 200,
          models: ["old-profile-model"],
          modelContexts: { "old-profile-model": 99999 } as Record<string, number>,
          error: null,
        };
      }
      return { ok: true, status: 200, models: ["other-model"], modelContexts: {} as Record<string, number>, error: null };
    },
  });

  try {
    const entryToken = new URL(running.entryUrl).searchParams.get("token")!;
    const login = await rawHttp({ port: running.port, path: `/?token=${entryToken}` });
    const cookie = String(login.headers["set-cookie"] ?? "").split(";")[0]!;
    const html = await rawHttp({ port: running.port, path: "/", headers: { Cookie: cookie } });
    const csrf = /const CSRF = "([a-f0-9]+)";/.exec(html.body)![1]!;
    const authHeaders = { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" };

    // 1. Astra #13 & Sol #3: non-default roles inherit Default endpoint & auth explicitly; editing model or effort leaves inherited endpoint & auth untouched.
    const beforeWorker = resolveRoleConfig("worker", readConfigSnapshot(cfg), {}, { FIREWORKS_API_KEY: "fw-live-test-key" });
    assert.equal(beforeWorker.endpoint, "https://api.fireworks.ai/inference/v1");
    assert.equal(beforeWorker.apiKey, "fw-live-test-key");

    const dom1 = await mountUiScript(html.body, running.port, cookie);
    const workerPill = dom1.getEl("role-pills").children.find((p) => p.dataset.role === "worker")!;
    await workerPill.click();
    assert.equal(dom1.getEl("auth-mode").value, "inherit");
    assert.equal(dom1.getEl("local-ep-box").classList.contains("hidden"), true);
    assert.equal(dom1.getEl("url-ep-box").classList.contains("hidden"), true);
    assert.equal(dom1.getEl("model-id").value, "old-model");

    dom1.getEl("model-id").value = "new-model";
    await dom1.getEl("btn-save-role").click();
    await dom1.flush();

    const cfgAfterWorker = readFileSync(cfg, "utf8");
    assert.match(cfgAfterWorker, /^DS_WORKER_MODEL=new-model$/m);
    assert.doesNotMatch(cfgAfterWorker, /^DS_WORKER_ENDPOINT=/m);
    assert.doesNotMatch(cfgAfterWorker, /^DS_WORKER_API_KEY/m);
    const afterWorker = resolveRoleConfig("worker", readConfigSnapshot(cfg), {}, { FIREWORKS_API_KEY: "fw-live-test-key" });
    assert.equal(afterWorker.endpoint, "https://api.fireworks.ai/inference/v1");
    assert.equal(afterWorker.apiKey, "fw-live-test-key");
    assert.equal(afterWorker.model, "new-model");

    // Sol #3: editing ONLY critic effort preserves inherited hosted endpoint and auth.
    const criticPill = dom1.getEl("role-pills").children.find((p) => p.dataset.role === "critic")!;
    await criticPill.click();
    assert.equal(dom1.getEl("auth-mode").value, "inherit");
    dom1.getEl("effort").value = "high";
    await dom1.getEl("btn-save-role").click();
    await dom1.flush();

    const cfgAfterCritic = readFileSync(cfg, "utf8");
    assert.match(cfgAfterCritic, /^DS_CRITIC_EFFORT=high$/m);
    assert.doesNotMatch(cfgAfterCritic, /^DS_CRITIC_ENDPOINT=/m);
    assert.doesNotMatch(cfgAfterCritic, /^DS_CRITIC_API_KEY/m);
    const afterCritic = resolveRoleConfig("critic", readConfigSnapshot(cfg), {}, { FIREWORKS_API_KEY: "fw-live-test-key" });
    assert.equal(afterCritic.endpoint, "https://api.fireworks.ai/inference/v1");
    assert.equal(afterCritic.apiKey, "fw-live-test-key");
    assert.equal(afterCritic.effort, "high");

    // 2. Sol #8: delayed /models probe started on Default must NOT populate Critic's picker after switching roles.
    const defaultPill = dom1.getEl("role-pills").children.find((p) => p.dataset.role === "default")!;
    await defaultPill.click();
    slowProbeResolvers.length = 0;
    const probeClick = dom1.getEl("btn-probe").click();
    while (slowProbeResolvers.length === 0) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await criticPill.click();
    slowProbeResolvers.shift()!();
    await probeClick;
    await dom1.flush();
    assert.equal(dom1.getEl("models-wrap").classList.contains("hidden"), true);
    assert.equal(dom1.getEl("models-list").children.length, 0);

    // 3. Sol #12: explicit "" clears role overrides (model, contextWindow, wire, maxOutputTokens, tokenBudget, streamOptionsUsage, endpoint) & runtime keys, while empty Default model/endpoint returns 400.
    const setCritic = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({
        role: "critic",
        endpoint: "https://api.openai.com/v1",
        authMode: "env",
        apiKeyEnv: "FIREWORKS_API_KEY",
        model: "critic-m",
        contextWindow: "65536",
        maxOutputTokens: "4096",
        tokenBudget: "100000",
        streamOptionsUsage: "on",
        wire: "responses",
      }),
    });
    assert.equal(setCritic.status, 200, setCritic.body);

    const clearCritic = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({
        role: "critic",
        endpoint: "",
        authMode: "inherit",
        model: "",
        contextWindow: "",
        maxOutputTokens: "",
        tokenBudget: "",
        streamOptionsUsage: "",
        wire: "",
      }),
    });
    assert.equal(clearCritic.status, 200, clearCritic.body);
    const cfgCleared = readFileSync(cfg, "utf8");
    for (const key of [
      "DS_CRITIC_ENDPOINT",
      "DS_CRITIC_API_KEY_ENV",
      "DS_CRITIC_MODEL",
      "DS_CRITIC_CONTEXT_WINDOW",
      "DS_CRITIC_MAX_OUTPUT_TOKENS",
      "DS_CRITIC_TOKEN_BUDGET",
      "DS_CRITIC_STREAM_OPTIONS_USAGE",
      "DS_CRITIC_WIRE",
    ]) {
      assert.doesNotMatch(cfgCleared, new RegExp(`^${key}=`, "m"), `${key} should be deleted`);
    }

    // Optional runtime keys can be cleared via explicit "".
    assert.equal((await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({ role: "default", idleTimeout: "900", maxRuntime: "1800", stateDir: join(root, "st") }),
    })).status, 200);
    assert.equal((await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({ role: "default", idleTimeout: "", maxRuntime: "", stateDir: "" }),
    })).status, 200);
    const cfgRtCleared = readFileSync(cfg, "utf8");
    assert.doesNotMatch(cfgRtCleared, /^DS_(IDLE_TIMEOUT|MAX_RUNTIME|STATE_DIR)=/m);

    // Empty Default model or endpoint rejected with 400.
    assert.equal((await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({ role: "default", model: "" }),
    })).status, 400);
    assert.equal((await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({ role: "default", endpoint: "" }),
    })).status, 400);
    assert.equal((await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({ role: "default", authMode: "inherit" }),
    })).status, 400);

    // 4. Helium #8/#9: empty directApiKey with authMode="direct" and empty apiKeyEnv with authMode="env" return 400.
    assert.equal((await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({ role: "default", authMode: "direct", directApiKey: "" }),
    })).status, 400);
    assert.equal((await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({ role: "default", authMode: "env", apiKeyEnv: "" }),
    })).status, 400);

    // 5. Carbon #5: rebinding credentialed hosted Default to LAN http:// computes clearStaleAuth BEFORE validateV3Endpoint and succeeds!
    const rebindLan = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({
        role: "default",
        endpoint: "http://10.0.0.5:8000/v1",
        authMode: "keep",
      }),
    });
    assert.equal(rebindLan.status, 200, rebindLan.body);
    const rebindJson = JSON.parse(rebindLan.body);
    assert.ok((rebindJson.cleared as string[]).some((c) => c.includes("DS_API_KEY_ENV")));
    assert.equal(readConfigSnapshot(cfg).entries.get("DS_ENDPOINT"), "http://10.0.0.5:8000/v1");
    assert.equal(readConfigSnapshot(cfg).entries.has("DS_API_KEY_ENV"), false);

    // 6. Helium #4: isLocalEndpointUrl anchors authority boundary and restricts 172.* to RFC1918 (172.16-31.*).
    for (const badLocal of [
      "http://localhost.evil.com/v1",
      "http://127.evil.com/v1",
      "http://172.15.0.1:8000/v1",
      "http://172.32.0.1:8000/v1",
      "http://172.217.1.1/v1",
    ]) {
      writeFileSync(cfg, `DS_ENDPOINT=${badLocal}\nDS_MODEL=m1\n`, { mode: 0o600 });
      const domCheck = await mountUiScript(html.body, running.port, cookie);
      assert.equal(domCheck.getEl("local-ep-box").classList.contains("hidden"), true, `${badLocal} must NOT match local preset`);
      assert.equal(domCheck.getEl("url-ep-box").classList.contains("hidden"), false, `${badLocal} must use custom URL box`);
    }
    for (const goodLocal of [
      "http://172.16.0.5:8000/v1",
      "http://172.31.255.1:8000/v1",
      "http://mybox.local:8000/v1",
    ]) {
      writeFileSync(cfg, `DS_ENDPOINT=${goodLocal}\nDS_MODEL=m1\n`, { mode: 0o600 });
      const domCheck = await mountUiScript(html.body, running.port, cookie);
      assert.equal(domCheck.getEl("local-ep-box").classList.contains("hidden"), false, `${goodLocal} must match local preset`);
      assert.equal(domCheck.getEl("url-ep-box").classList.contains("hidden"), true);
    }

    // 7. Neon #7: non-null STATE.configError renders clear warning banner.
    writeFileSync(cfg, 'DS_MODEL="unclosed-quote\n', { mode: 0o600 });
    const domErr = await mountUiScript(html.body, running.port, cookie);
    assert.equal(domErr.getEl("cfg-error-banner").classList.contains("hidden"), false);
    assert.match(domErr.getEl("cfg-error-banner").textContent, /Config error:/);

    // 8. Carbon #7: /api/connect returns clean HTTP 400 (never HTTP 500) on read-only target dir.
    if (process.platform !== "win32") {
      const roHermes = join(home, ".hermes", "skills");
      mkdirSync(roHermes, { recursive: true, mode: 0o700 });
      chmodSync(roHermes, 0o500);
      try {
        const connFail = await rawHttp({
          port: running.port,
          method: "POST",
          path: "/api/connect",
          headers: authHeaders,
          body: JSON.stringify({ tools: ["hermes"], unlink: false }),
        });
        assert.equal(connFail.status, 400, connFail.body);
        const connFailJson = JSON.parse(connFail.body);
        assert.equal(connFailJson.ok, false);
        assert.match(String(connFailJson.error ?? ""), /permission denied/i);
      } finally {
        chmodSync(roHermes, 0o700);
      }
    }
  } finally {
    await running.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("ui P5.8: H1 endpoint-delete stale auth clear, M18 parse-broken repair auth/transport enforcement, L2 Default explicit no-auth, and L5 opts.env resolution", async () => {
  const root = mkdtempSync(join(tmpdir(), "ds-unit-ui-p58-"));
  const home = join(root, "home");
  const xdg = join(root, "xdg");
  const skill = join(root, "skill");
  const cfgDir = join(root, "cfg");
  const cfg = join(cfgDir, "config");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(xdg, { recursive: true, mode: 0o700 });
  mkdirSync(skill, { recursive: true, mode: 0o700 });
  mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(skill, "SKILL.md"), "# skill\n");

  // H1 initial config: distinct HTTPS endpoints for Default and Worker, each with its own credential.
  writeFileSync(cfg, [
    "DS_ENDPOINT=https://default.example/v1",
    "DS_API_KEY_ENV=DEFAULT_KEY",
    "DS_MODEL=base-m",
    "DS_CONTEXT_WINDOW=131072",
    "DS_WORKER_ENDPOINT=https://worker.example/v1",
    "DS_WORKER_API_KEY=worker-secret-must-clear",
    "",
  ].join("\n"), { mode: 0o600 });

  const ui = (await import(UI_URL)) as typeof Ui;
  const running = await ui.startUiServer({
    port: 0,
    configPath: cfg,
    home,
    xdgConfigHome: xdg,
    skillDir: skill,
    env: { HOME: home, XDG_CONFIG_HOME: xdg, DEFAULT_KEY: "default-secret", FIREWORKS_API_KEY: "fw-secret" },
  });

  try {
    const entryToken = new URL(running.entryUrl).searchParams.get("token")!;
    const login = await rawHttp({ port: running.port, path: `/?token=${entryToken}` });
    const cookie = String(login.headers["set-cookie"] ?? "").split(";")[0]!;
    const html = await rawHttp({ port: running.port, path: "/", headers: { Cookie: cookie } });
    const csrf = /const CSRF = "([a-f0-9]+)";/.exec(html.body)![1]!;
    const authHeaders = { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" };

    // 1. H1: Deleting DS_WORKER_ENDPOINT with authMode:"keep" clears DS_WORKER_API_KEY so it never leaks to Default endpoint.
    const clearEp = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({ role: "worker", endpoint: "", authMode: "keep" }),
    });
    assert.equal(clearEp.status, 200, clearEp.body);
    const clearEpJson = JSON.parse(clearEp.body);
    assert.ok((clearEpJson.cleared as string[]).some((c) => c.includes("DS_WORKER_API_KEY")));
    const afterH1 = readFileSync(cfg, "utf8");
    assert.doesNotMatch(afterH1, /^DS_WORKER_ENDPOINT=/m);
    assert.doesNotMatch(afterH1, /^DS_WORKER_API_KEY=/m);
    const resolvedH1 = resolveRoleConfig("worker", readConfigSnapshot(cfg), {}, { DEFAULT_KEY: "default-secret" });
    assert.equal(resolvedH1.endpoint, "https://default.example/v1");
    assert.equal(resolvedH1.apiKey, "default-secret");
    assert.equal(resolvedH1.apiKeyEnv, "DEFAULT_KEY");

    // H1 same-origin deletion preserves credential when role endpoint normalized to Default endpoint.
    writeFileSync(cfg, [
      "DS_ENDPOINT=https://default.example/v1",
      "DS_MODEL=base-m",
      "DS_CONTEXT_WINDOW=131072",
      "DS_WORKER_ENDPOINT=https://DEFAULT.EXAMPLE:443/v1/",
      "DS_WORKER_API_KEY=same-origin-worker-key",
      "",
    ].join("\n"), { mode: 0o600 });
    const sameOriginDel = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({ role: "worker", endpoint: "", authMode: "keep" }),
    });
    assert.equal(sameOriginDel.status, 200, sameOriginDel.body);
    assert.equal(readConfigSnapshot(cfg).entries.get("DS_WORKER_API_KEY"), "same-origin-worker-key");

    // 2. M18: Repairing a parse-broken config unconditionally deletes paired key on env/direct switch
    // and enforces merged paired-key + non-loopback HTTP transport validation.
    writeFileSync(cfg, [
      'DS_MODEL="unclosed-quote',
      "DS_ENDPOINT=https://api.fireworks.ai/inference/v1",
      "DS_API_KEY=old-direct-secret",
      "",
    ].join("\n"), { mode: 0o600 });
    const repairToEnv = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({ role: "default", model: "fixed-m", authMode: "env", apiKeyEnv: "FIREWORKS_API_KEY" }),
    });
    assert.equal(repairToEnv.status, 200, repairToEnv.body);
    const repairedEnvText = readFileSync(cfg, "utf8");
    assert.match(repairedEnvText, /^DS_MODEL=fixed-m$/m);
    assert.match(repairedEnvText, /^DS_API_KEY_ENV=FIREWORKS_API_KEY$/m);
    assert.doesNotMatch(repairedEnvText, /^DS_API_KEY=/m);

    writeFileSync(cfg, [
      'DS_MODEL="unclosed-quote',
      "DS_ENDPOINT=https://api.fireworks.ai/inference/v1",
      "DS_API_KEY_ENV=FIREWORKS_API_KEY",
      "",
    ].join("\n"), { mode: 0o600 });
    const repairToDirect = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({ role: "default", model: "fixed-m2", authMode: "direct", directApiKey: "new-direct-secret" }),
    });
    assert.equal(repairToDirect.status, 200, repairToDirect.body);
    const repairedDirectText = readFileSync(cfg, "utf8");
    assert.match(repairedDirectText, /^DS_API_KEY=new-direct-secret$/m);
    assert.doesNotMatch(repairedDirectText, /^DS_API_KEY_ENV=/m);

    // Parse-broken config with paired API_KEY + API_KEY_ENV cannot be saved with authMode:"keep".
    const brokenPaired = [
      'DS_MODEL="unclosed-quote',
      "DS_ENDPOINT=https://api.fireworks.ai/inference/v1",
      "DS_API_KEY=secret-a",
      "DS_API_KEY_ENV=FIREWORKS_API_KEY",
      "",
    ].join("\n");
    writeFileSync(cfg, brokenPaired, { mode: 0o600 });
    const badRepairPaired = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({ role: "default", model: "fixed-m3", authMode: "keep" }),
    });
    assert.equal(badRepairPaired.status, 400, badRepairPaired.body);
    assert.match(JSON.parse(badRepairPaired.body).error, /cannot both be set/);
    assert.equal(readFileSync(cfg, "utf8"), brokenPaired);

    // Parse-broken config with non-loopback HTTP + credential cannot be repaired with authMode:"keep" or authMode:"env".
    const brokenHttp = [
      'DS_MODEL="unclosed-quote',
      "DS_ENDPOINT=http://10.0.0.5:8000/v1",
      "DS_API_KEY=secret-over-http",
      "",
    ].join("\n");
    writeFileSync(cfg, brokenHttp, { mode: 0o600 });
    const badRepairHttpKeep = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({ role: "default", model: "fixed-m4", authMode: "keep" }),
    });
    assert.equal(badRepairHttpKeep.status, 400, badRepairHttpKeep.body);
    assert.match(JSON.parse(badRepairHttpKeep.body).error, /non-loopback http/);
    assert.equal(readFileSync(cfg, "utf8"), brokenHttp);

    const badRepairHttpEnv = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/save",
      headers: authHeaders,
      body: JSON.stringify({ role: "default", model: "fixed-m4", authMode: "env", apiKeyEnv: "FIREWORKS_API_KEY" }),
    });
    assert.equal(badRepairHttpEnv.status, 400, badRepairHttpEnv.body);
    assert.match(JSON.parse(badRepairHttpEnv.body).error, /non-loopback http/);
    assert.equal(readFileSync(cfg, "utf8"), brokenHttp);

    // 3. L2: Default explicit no-auth (DS_API_KEY= + DS_API_KEY_ENV= on custom HTTPS endpoint) renders auth-mode="none" and round-trips cleanly.
    writeFileSync(cfg, [
      "DS_ENDPOINT=https://inference.example/v1",
      "DS_MODEL=demo",
      "DS_CONTEXT_WINDOW=131072",
      "DS_API_KEY=",
      "DS_API_KEY_ENV=",
      "",
    ].join("\n"), { mode: 0o600 });
    const stNoAuth = await rawHttp({ port: running.port, path: "/api/state", headers: authHeaders });
    assert.equal(stNoAuth.status, 200);
    assert.equal(JSON.parse(stNoAuth.body).profiles.default.hasExplicitNoAuth, true);

    const domNoAuth = await mountUiScript(html.body, running.port, cookie);
    assert.equal(domNoAuth.getEl("auth-mode").value, "none");
    assert.equal(domNoAuth.getEl("auth-env").value, "");
    domNoAuth.getEl("model-id").value = "demo-updated";
    await domNoAuth.getEl("btn-save-role").click();
    await domNoAuth.flush();
    const afterL2 = readConfigSnapshot(cfg);
    assert.equal(afterL2.entries.get("DS_MODEL"), "demo-updated");
    assert.equal(afterL2.entries.get("DS_API_KEY"), "");
    assert.equal(afterL2.entries.get("DS_API_KEY_ENV"), "");
    assert.equal(domNoAuth.getEl("auth-mode").value, "none");
  } finally {
    await running.close();
  }

  // 4. L5: startUiServer & runUi resolve HOME, XDG_CONFIG_HOME, DS_CONFIG from opts.env and pass home to overlapsPi.
  const envHome = join(root, "env-home");
  const envXdg = join(root, "env-xdg");
  mkdirSync(envHome, { recursive: true, mode: 0o700 });
  mkdirSync(envXdg, { recursive: true, mode: 0o700 });

  const srvXdg = await ui.startUiServer({
    port: 0,
    skillDir: skill,
    env: { HOME: envHome, XDG_CONFIG_HOME: envXdg },
  });
  try {
    const token = new URL(srvXdg.entryUrl).searchParams.get("token")!;
    const login = await rawHttp({ port: srvXdg.port, path: `/?token=${token}` });
    const cookie = String(login.headers["set-cookie"] ?? "").split(";")[0]!;
    const html = await rawHttp({ port: srvXdg.port, path: "/", headers: { Cookie: cookie } });
    const csrf = /const CSRF = "([a-f0-9]+)";/.exec(html.body)![1]!;
    const st = await rawHttp({ port: srvXdg.port, path: "/api/state", headers: { Cookie: cookie, "X-DS-Token": csrf } });
    assert.equal(st.status, 200);
    const stJson = JSON.parse(st.body);
    assert.equal(stJson.configPath, join(envXdg, "ds-worker", "config"));
    assert.ok((stJson.tools as Array<{ path: string }>).some((t) => t.path.startsWith(envHome)));
    assert.ok((stJson.tools as Array<{ path: string }>).some((t) => t.path.startsWith(envXdg)));
  } finally {
    await srvXdg.close();
  }

  const envDsCfg = join(root, "custom-env-ds-config");
  const srvDsCfg = await ui.startUiServer({
    port: 0,
    skillDir: skill,
    env: { HOME: envHome, DS_CONFIG: envDsCfg },
  });
  try {
    const token = new URL(srvDsCfg.entryUrl).searchParams.get("token")!;
    const login = await rawHttp({ port: srvDsCfg.port, path: `/?token=${token}` });
    const cookie = String(login.headers["set-cookie"] ?? "").split(";")[0]!;
    const html = await rawHttp({ port: srvDsCfg.port, path: "/", headers: { Cookie: cookie } });
    const csrf = /const CSRF = "([a-f0-9]+)";/.exec(html.body)![1]!;
    const st = await rawHttp({ port: srvDsCfg.port, path: "/api/state", headers: { Cookie: cookie, "X-DS-Token": csrf } });
    assert.equal(JSON.parse(st.body).configPath, envDsCfg);
  } finally {
    await srvDsCfg.close();
  }

  // overlapsPi checks env.HOME (even when opts.home is not separately passed).
  await assert.rejects(
    () => ui.startUiServer({
      port: 0,
      skillDir: skill,
      env: { HOME: envHome, DS_CONFIG: join(envHome, ".pi", "config") },
    }),
    /overlaps ~\/\.pi/,
  );

  // runUi uses opts.env DS_CONFIG (not module-load defaultConfigPath) and enforces overlapsPi with env.HOME.
  let uiErr = "";
  const rcUiPi = await ui.runUi(["--no-open", "--port", "0"], {
    skillDir: skill,
    env: { HOME: envHome, DS_CONFIG: join(envHome, ".pi", "config") },
    stdout: { write: () => {} } as unknown as NodeJS.WritableStream,
    stderr: { write: (s: string) => { uiErr += s; } } as unknown as NodeJS.WritableStream,
  });
  assert.equal(rcUiPi, 2);
  assert.match(uiErr, /overlaps ~\/\.pi/);

  rmSync(root, { recursive: true, force: true });
});

test("FINAL-r15 B5 (R15-L1): ui --config --no-open rejects option-like value with exit 2", async () => {
  const ui = await import(UI_URL) as typeof Ui;
  let errOut = "";
  const rc = await ui.runUi(["--config", "--no-open"], {
    stdout: { write: () => {} } as unknown as NodeJS.WritableStream,
    stderr: { write: (s: string) => { errOut += s; } } as unknown as NodeJS.WritableStream,
  });
  assert.equal(rc, 2);
  assert.match(errOut, /missing value for --config/);
});

test("ui html selector offers none..max and off effort options", () => {
  const html = renderHtml("test-csrf");
  for (const lvl of ["none", "minimal", "low", "medium", "high", "xhigh", "max", "off"]) {
    assert.match(html, new RegExp(`<option value="${lvl}">${lvl}</option>`));
  }
});

test("ui html offers empty platform-default options for rt-sandbox and rt-net", () => {
  const html = renderHtml("test-csrf");
  assert.equal(platformSandboxDefault("linux"), "off");
  assert.equal(platformSandboxDefault("win32"), "off");
  assert.equal(platformSandboxDefault("darwin"), "on");
  assert.match(html, /<select id="rt-sandbox">[\s\S]*?<option value="">Default<\/option>[\s\S]*?<\/select>/);
  assert.match(html, /<select id="rt-net">[\s\S]*?<option value="">Default \(none — blocked\)<\/option>[\s\S]*?<\/select>/);
});

test("ui html includes rt-dotenv selector with default, 1, and 0 options", () => {
  const html = renderHtml("test-csrf");
  assert.match(html, /<select id="rt-dotenv">[\s\S]*?<option value="">Default \(block remote, allow loopback\)<\/option>[\s\S]*?<option value="1">[\s\S]*?<option value="0">[\s\S]*?<\/select>/);
});

test("ui runtime save with unset sandbox and verifyNetwork does not write defaults", async () => {
  const trustedHome = process.env.HOME!;
  const cfgDir = join(trustedHome, ".config", "ds-worker");
  const trustedCfg = trustedConfigPath();
  assert.equal(trustedCfg, join(cfgDir, "config"));
  mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  chmodSync(trustedHome, 0o700);
  chmodSync(join(trustedHome, ".config"), 0o700);
  chmodSync(cfgDir, 0o700);
  writeFileSync(trustedCfg, "DS_IDLE_TIMEOUT=1200\n", { mode: 0o600 });
  chmodSync(trustedCfg, 0o600);
  const skill = join(trustedHome, "ui-skill-ext4");
  mkdirSync(skill, { recursive: true, mode: 0o700 });
  writeFileSync(join(skill, "SKILL.md"), "# skill\n");
  const ui = (await import(UI_URL)) as typeof Ui;
  const running = await ui.startUiServer({
    port: 0,
    configPath: trustedCfg,
    home: trustedHome,
    xdgConfigHome: join(trustedHome, ".config"),
    skillDir: skill,
    env: {},
    probeModels: async () => ({ ok: true, status: 200, models: [], modelContexts: {}, error: null }),
  });
  try {
    const entryToken = new URL(running.entryUrl).searchParams.get("token")!;
    const login = await rawHttp({ port: running.port, path: `/?token=${entryToken}` });
    const cookie = String(login.headers["set-cookie"] ?? "").split(";")[0]!;
    const html = await rawHttp({ port: running.port, path: "/", headers: { Cookie: cookie } });
    const dom = await mountUiScript(html.body, running.port, cookie, (setLang, sandbox) => {
      setLang("ko");
      assert.equal(sandbox.children[0]?.textContent, "기본값");
      setLang("en");
      assert.equal(sandbox.children[0]?.textContent, "Default");
    });
    assert.equal(dom.getEl("rt-sandbox").value, "");
    assert.equal(dom.getEl("rt-sandbox").children[0]?.textContent, "Default (" + platformSandboxDefault() + ")");
    assert.equal(dom.getEl("rt-net").value, "");
    dom.getEl("rt-idle").value = "777";
    await dom.getEl("btn-save-rt").click();
    await dom.flush();
    const saved = readFileSync(trustedCfg, "utf8");
    assert.match(saved, /^DS_IDLE_TIMEOUT=777$/m);
    assert.doesNotMatch(saved, /^DS_WORKER_SANDBOX=/m);
    assert.doesNotMatch(saved, /^DS_VERIFY_NETWORK=/m);
  } finally {
    await running.close();
    rmSync(skill, { recursive: true, force: true });
    rmSync(trustedCfg, { force: true });
  }
});

test("ui runtime save deletes DS_WORKER_SANDBOX and DS_VERIFY_NETWORK when cleared to empty", async () => {
  const trustedHome = process.env.HOME!;
  const cfgDir = join(trustedHome, ".config", "ds-worker");
  const trustedCfg = trustedConfigPath();
  mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  chmodSync(trustedHome, 0o700);
  chmodSync(join(trustedHome, ".config"), 0o700);
  chmodSync(cfgDir, 0o700);
  writeFileSync(trustedCfg, "DS_WORKER_SANDBOX=on\nDS_VERIFY_NETWORK=none\n", { mode: 0o600 });
  chmodSync(trustedCfg, 0o600);
  const skill = join(trustedHome, "ui-skill-ext4-clear");
  mkdirSync(skill, { recursive: true, mode: 0o700 });
  writeFileSync(join(skill, "SKILL.md"), "# skill\n");
  const ui = (await import(UI_URL)) as typeof Ui;
  const running = await ui.startUiServer({
    port: 0,
    configPath: trustedCfg,
    home: trustedHome,
    xdgConfigHome: join(trustedHome, ".config"),
    skillDir: skill,
    env: {},
    probeModels: async () => ({ ok: true, status: 200, models: [], modelContexts: {}, error: null }),
  });
  try {
    const entryToken = new URL(running.entryUrl).searchParams.get("token")!;
    const login = await rawHttp({ port: running.port, path: `/?token=${entryToken}` });
    const cookie = String(login.headers["set-cookie"] ?? "").split(";")[0]!;
    const html = await rawHttp({ port: running.port, path: "/", headers: { Cookie: cookie } });
    const dom = await mountUiScript(html.body, running.port, cookie);
    assert.equal(dom.getEl("rt-sandbox").value, "on");
    assert.equal(dom.getEl("rt-net").value, "none");
    dom.getEl("rt-sandbox").value = "";
    dom.getEl("rt-net").value = "";
    await dom.getEl("btn-save-rt").click();
    await dom.flush();
    const saved = readFileSync(trustedCfg, "utf8");
    assert.doesNotMatch(saved, /^DS_WORKER_SANDBOX=/m);
    assert.doesNotMatch(saved, /^DS_VERIFY_NETWORK=/m);
  } finally {
    await running.close();
    rmSync(skill, { recursive: true, force: true });
    rmSync(trustedCfg, { force: true });
  }
});

test("ui API and DOM persist, clear, validate, and render DS_ALLOW_DOTENV", async () => {
  const root = mkdtempSync(join(tmpdir(), "ds-unit-ui-dotenv-"));
  const home = join(root, "home");
  const xdg = join(root, "xdg");
  const skill = join(root, "skill");
  const cfgDir = join(root, "cfg");
  const cfg = join(cfgDir, "config");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(xdg, { recursive: true, mode: 0o700 });
  mkdirSync(skill, { recursive: true, mode: 0o700 });
  mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(skill, "SKILL.md"), "# skill\n");
  writeFileSync(cfg, "DS_ENDPOINT=http://127.0.0.1:8000/v1\nDS_MODEL=m1\n", { mode: 0o600 });
  const ui = (await import(UI_URL)) as typeof Ui;
  const running = await ui.startUiServer({
    port: 0,
    configPath: cfg,
    home,
    xdgConfigHome: xdg,
    skillDir: skill,
    env: {},
    probeModels: async () => ({ ok: true, status: 200, models: [], modelContexts: {}, error: null }),
  });
  try {
    const entryToken = new URL(running.entryUrl).searchParams.get("token")!;
    const login = await rawHttp({ port: running.port, path: `/?token=${entryToken}` });
    const cookie = String(login.headers["set-cookie"] ?? "").split(";")[0]!;
    const html = await rawHttp({ port: running.port, path: "/", headers: { Cookie: cookie } });
    const csrf = /const CSRF = "([a-f0-9]+)";/.exec(html.body)![1]!;
    const authHeaders = { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" };
    const st0 = await rawHttp({ port: running.port, path: "/api/state", headers: authHeaders });
    assert.equal(st0.status, 200);
    assert.equal(JSON.parse(st0.body).runtime.allowDotenv, "");
    const save1 = await rawHttp({ port: running.port, method: "POST", path: "/api/save", headers: authHeaders, body: JSON.stringify({ role: "default", allowDotenv: "1" }) });
    assert.equal(save1.status, 200, save1.body);
    assert.equal(JSON.parse(save1.body).state.runtime.allowDotenv, "1");
    assert.match(readFileSync(cfg, "utf8"), /^DS_ALLOW_DOTENV=1$/m);
    const save0 = await rawHttp({ port: running.port, method: "POST", path: "/api/save", headers: authHeaders, body: JSON.stringify({ role: "default", allowDotenv: "0" }) });
    assert.equal(save0.status, 200, save0.body);
    assert.equal(JSON.parse(save0.body).state.runtime.allowDotenv, "0");
    assert.match(readFileSync(cfg, "utf8"), /^DS_ALLOW_DOTENV=0$/m);
    const bad = await rawHttp({ port: running.port, method: "POST", path: "/api/save", headers: authHeaders, body: JSON.stringify({ role: "default", allowDotenv: "maybe" }) });
    assert.equal(bad.status, 400);
    assert.match(readFileSync(cfg, "utf8"), /^DS_ALLOW_DOTENV=0$/m);
    const cleared = await rawHttp({ port: running.port, method: "POST", path: "/api/save", headers: authHeaders, body: JSON.stringify({ role: "default", allowDotenv: "" }) });
    assert.equal(cleared.status, 200, cleared.body);
    assert.equal(JSON.parse(cleared.body).state.runtime.allowDotenv, "");
    assert.doesNotMatch(readFileSync(cfg, "utf8"), /^DS_ALLOW_DOTENV=/m);
    writeFileSync(cfg, "DS_ENDPOINT=http://127.0.0.1:8000/v1\nDS_MODEL=m1\nDS_ALLOW_DOTENV=true\n", { mode: 0o600 });
    const dom = await mountUiScript(html.body, running.port, cookie);
    assert.equal(dom.getEl("rt-dotenv").value, "1");
    dom.getEl("rt-dotenv").value = "0";
    await dom.getEl("btn-save-rt").click();
    await dom.flush();
    assert.match(readFileSync(cfg, "utf8"), /^DS_ALLOW_DOTENV=0$/m);
  } finally {
    await running.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("ui runtime preserves invalid DS_ALLOW_DOTENV when saving unrelated settings on trusted and redirected configs", async () => {
  const ui = (await import(UI_URL)) as typeof Ui;
  const runScenario = async (opts: { trusted: boolean; root: string }) => {
    let cfg: string;
    let home: string;
    let xdg: string;
    const skill = join(opts.root, opts.trusted ? "skill-trusted-m2" : "skill-redirected-m2");
    mkdirSync(skill, { recursive: true, mode: 0o700 });
    writeFileSync(join(skill, "SKILL.md"), "# skill\n");
    if (opts.trusted) {
      home = process.env.HOME!;
      const cfgDir = join(home, ".config", "ds-worker");
      cfg = trustedConfigPath();
      mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
      chmodSync(home, 0o700);
      chmodSync(join(home, ".config"), 0o700);
      chmodSync(cfgDir, 0o700);
      xdg = join(home, ".config");
    } else {
      home = join(opts.root, "home");
      xdg = join(opts.root, "xdg");
      const cfgDir = join(opts.root, "cfg");
      mkdirSync(home, { recursive: true, mode: 0o700 });
      mkdirSync(xdg, { recursive: true, mode: 0o700 });
      mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
      cfg = join(cfgDir, "config");
    }
    writeFileSync(cfg, "DS_ENDPOINT=http://127.0.0.1:8000/v1\nDS_MODEL=m1\nDS_IDLE_TIMEOUT=1200\nDS_ALLOW_DOTENV=maybe\n", { mode: 0o600 });
    chmodSync(cfg, 0o600);
    const running = await ui.startUiServer({
      port: 0,
      configPath: cfg,
      home,
      xdgConfigHome: xdg,
      skillDir: skill,
      env: {},
      probeModels: async () => ({ ok: true, status: 200, models: [], modelContexts: {}, error: null }),
    });
    try {
      const entryToken = new URL(running.entryUrl).searchParams.get("token")!;
      const login = await rawHttp({ port: running.port, path: `/?token=${entryToken}` });
      const cookie = String(login.headers["set-cookie"] ?? "").split(";")[0]!;
      const html = await rawHttp({ port: running.port, path: "/", headers: { Cookie: cookie } });
      const dom = await mountUiScript(html.body, running.port, cookie);
      assert.equal(dom.getEl("rt-dotenv").value, "__invalid__");
      const invalidOpt = dom.getEl("rt-dotenv").querySelector('option[value="__invalid__"]');
      assert.ok(invalidOpt);
      assert.equal(invalidOpt.textContent, "(invalid: maybe — unchanged)");
      assert.match(dom.getEl("rt-dotenv-warn").textContent, /preserved/);
      dom.getEl("rt-idle").value = "731";
      await dom.getEl("btn-save-rt").click();
      await dom.flush();
      const saved1 = readFileSync(cfg, "utf8");
      assert.match(saved1, /^DS_IDLE_TIMEOUT=731$/m);
      assert.match(saved1, /^DS_ALLOW_DOTENV=maybe$/m);
      assert.equal(dom.getEl("rt-dotenv").value, "__invalid__");
      dom.getEl("rt-dotenv").value = "";
      await dom.getEl("btn-save-rt").click();
      await dom.flush();
      const saved2 = readFileSync(cfg, "utf8");
      assert.doesNotMatch(saved2, /^DS_ALLOW_DOTENV=/m);
      assert.match(saved2, /^DS_IDLE_TIMEOUT=731$/m);
      assert.equal(dom.getEl("rt-dotenv").value, "");
      assert.equal(dom.getEl("rt-dotenv").querySelector('option[value="__invalid__"]'), null);
      assert.equal(dom.getEl("rt-dotenv-warn").textContent, "");
    } finally {
      await running.close();
      if (opts.trusted) rmSync(cfg, { force: true });
      rmSync(skill, { recursive: true, force: true });
    }
  };
  const root = mkdtempSync(join(tmpdir(), "ds-unit-ui-m2-"));
  try {
    await runScenario({ trusted: true, root });
    await runScenario({ trusted: false, root });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("win32 native: ui uses rundll32.exe for openBrowser and starts with USERPROFILE fallback", { skip: process.platform !== "win32" }, async () => {
  const srcText = readFileSync(new URL("../../src/ui/ui.mjs", import.meta.url), "utf8");
  assert.match(srcText, /rundll32\.exe/);
  assert.match(srcText, /url\.dll,FileProtocolHandler/);
  const root = mkdtempSync(join(tmpdir(), "ds-unit-ui-win32-"));
  const home = join(root, "home");
  const cfg = join(root, "cfg", "config");
  mkdirSync(home, { recursive: true });
  const ui = await import(UI_URL) as typeof Ui;
  const running = await ui.startUiServer({
    port: 0,
    configPath: cfg,
    env: { USERPROFILE: home },
    noOpen: true,
  });
  try {
    assert.ok(running.port > 0);
    assert.ok(running.baseUrl.startsWith("http://127.0.0.1:"));
  } finally {
    await running.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("ui html includes EN/Korean toggle and anthropic wire option; state exposes anthropic/google/custom-anthropic presets", async () => {
  const html = renderHtml("test-csrf");
  assert.match(html, /data-lang="en">EN<\/button>/);
  assert.match(html, /data-lang="ko">한국어<\/button>/);
  assert.match(html, /<option value="anthropic">anthropic \(Anthropic Messages\)<\/option>/);

  const root = mkdtempSync(join(tmpdir(), "ds-unit-ui-presets-"));
  const home = join(root, "home");
  const cfg = join(root, "cfg", "config");
  mkdirSync(home, { recursive: true });
  let seenWire: string | undefined;
  const ui = await import(UI_URL) as typeof Ui;
  const running = await ui.startUiServer({
    port: 0,
    configPath: cfg,
    home,
    noOpen: true,
    probeModels: async (opts) => {
      seenWire = opts.wire;
      if (!opts.apiKey) {
        return {
          ok: false,
          status: 404,
          models: [],
          modelContexts: {} as Record<string, number>,
          error: '{"error":{"code":404,"message":"Requested entity was not found.","status":"NOT_FOUND"}}',
        };
      }
      return { ok: true, status: 200, models: ["claude-sonnet-5-6"], modelContexts: { "claude-sonnet-5-6": 1000000 }, error: null };
    },
  });
  try {
    const entryRes = await rawHttp({ port: running.port, path: new URL(running.entryUrl).pathname + new URL(running.entryUrl).search });
    const cookie = String(entryRes.headers["set-cookie"]?.[0] ?? "").split(";")[0] ?? "";
    const pageRes = await rawHttp({ port: running.port, path: "/", headers: { Cookie: cookie } });
    const csrf = /const CSRF = "([a-f0-9]+)"/.exec(pageRes.body)?.[1] ?? "";

    const stateRes = await rawHttp({ port: running.port, path: "/api/state", headers: { Cookie: cookie, "X-DS-Token": csrf } });
    assert.equal(stateRes.status, 200);
    const state = JSON.parse(stateRes.body) as {
      presets: Array<{
        id: string;
        defaultWire: string;
        endpoint: string;
        envVars: string[];
        quickModels: string[];
        quickModelContexts: Record<string, number>;
      }>;
    };
    const ant = state.presets.find((p) => p.id === "anthropic");
    const goog = state.presets.find((p) => p.id === "google");
    const oai = state.presets.find((p) => p.id === "openai");
    const ds = state.presets.find((p) => p.id === "deepseek");
    const customAnt = state.presets.find((p) => p.id === "custom-anthropic");
    assert.equal(ant?.defaultWire, "anthropic");
    assert.equal(ant?.endpoint, "https://api.anthropic.com/v1");
    assert.deepEqual(ant?.envVars, ["ANTHROPIC_API_KEY"]);
    assert.ok(ant?.quickModels.includes("claude-opus-5-6"));
    assert.equal(ant?.quickModelContexts["claude-opus-5-6"], 1000000);
    assert.equal(goog?.defaultWire, "chat");
    assert.equal(goog?.endpoint, "https://generativelanguage.googleapis.com/v1beta/openai");
    assert.deepEqual(goog?.envVars, ["GEMINI_API_KEY", "GOOGLE_API_KEY"]);
    assert.ok(goog?.quickModels.includes("gemini-4-carbon"));
    assert.equal(goog?.quickModelContexts["gemini-4-carbon"], 1048576);
    assert.ok(oai?.quickModels.includes("gpt-6.3-astra"));
    assert.ok(ds?.quickModels.includes("deepseek-v4-pro"));
    assert.equal(customAnt?.defaultWire, "anthropic");

    const probeRes = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/probe",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: "https://custom-claude.example/v1", wire: "anthropic", directApiKey: "sk-ant-test" }),
    });
    assert.equal(probeRes.status, 200);
    assert.equal(seenWire, "anthropic");
    assert.equal((JSON.parse(probeRes.body) as { hasApiKey?: boolean }).hasApiKey, true);

    const probeNoKey = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/probe",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: "https://generativelanguage.googleapis.com/v1beta/openai", wire: "chat" }),
    });
    assert.equal(probeNoKey.status, 200);
    const probeNoKeyJson = JSON.parse(probeNoKey.body) as { ok: boolean; status: number; hasApiKey?: boolean };
    assert.equal(probeNoKeyJson.ok, false);
    assert.equal(probeNoKeyJson.status, 404);
    assert.equal(probeNoKeyJson.hasApiKey, false);

    // Mounted DOM UX checks: quickModels, dynamic #auth-env placeholder, custom URL cleanup, friendly missing-key toast.
    const dom = await mountUiScript(pageRes.body, running.port, cookie);
    const clickPreset = async (id: string) => {
      const btn = dom.getEl("preset-grid").children.find((b) => b.dataset.preset === id);
      assert.ok(btn, `expected preset button for ${id}`);
      await btn.click();
      await dom.flush();
    };

    await clickPreset("google");
    assert.equal(dom.getEl("models-wrap").classList.contains("hidden"), false);
    assert.ok(dom.getEl("models-list").children.length > 0);
    assert.match(dom.getEl("models-hint").textContent, /Suggested models/);
    assert.equal(dom.getEl("auth-env").placeholder, "GEMINI_API_KEY");
    assert.equal(dom.getEl("ep-url").value, "https://generativelanguage.googleapis.com/v1beta/openai");

    // Probe without API key should show friendly guidance instead of raw 404 JSON.
    await dom.getEl("btn-probe").click();
    await dom.flush();
    assert.match(dom.getEl("toast").textContent, /without an API key \(HTTP 404\)/);
    assert.doesNotMatch(dom.getEl("toast").textContent, /Requested entity was not found/);

    await clickPreset("custom");
    assert.equal(dom.getEl("ep-url").value, "");
    assert.equal(dom.getEl("auth-env").placeholder, "API_KEY");

    await clickPreset("anthropic");
    assert.equal(dom.getEl("auth-env").placeholder, "ANTHROPIC_API_KEY");
  } finally {
    await running.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("ui runtime pre-fills defaults, marks default vs saved badges, saves only overrides, and resets to defaults", async () => {
  const root = mkdtempSync(join(tmpdir(), "ds-unit-ui-rt-defaults-"));
  const home = join(root, "home");
  const xdg = join(root, "xdg");
  const skill = join(root, "skill");
  const cfgDir = join(root, "cfg");
  const cfg = join(cfgDir, "config");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(xdg, { recursive: true, mode: 0o700 });
  mkdirSync(skill, { recursive: true, mode: 0o700 });
  mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(skill, "SKILL.md"), "# skill\n");
  writeFileSync(cfg, "DS_ENDPOINT=http://127.0.0.1:8000/v1\nDS_MODEL=m1\n", { mode: 0o600 });
  const ui = (await import(UI_URL)) as typeof Ui;
  const running = await ui.startUiServer({
    port: 0,
    configPath: cfg,
    home,
    xdgConfigHome: xdg,
    skillDir: skill,
    env: {},
    probeModels: async () => ({ ok: true, status: 200, models: [], modelContexts: {}, error: null }),
  });
  try {
    const entryToken = new URL(running.entryUrl).searchParams.get("token")!;
    const login = await rawHttp({ port: running.port, path: `/?token=${entryToken}` });
    const cookie = String(login.headers["set-cookie"] ?? "").split(";")[0]!;
    const html = await rawHttp({ port: running.port, path: "/", headers: { Cookie: cookie } });
    const csrf = /const CSRF = "([a-f0-9]+)";/.exec(html.body)![1]!;
    const stateRes = await rawHttp({ port: running.port, path: "/api/state", headers: { Cookie: cookie, "X-DS-Token": csrf } });
    assert.equal(stateRes.status, 200);
    const state = JSON.parse(stateRes.body) as {
      runtimeDefaults: { idleTimeout: string; maxRuntime: string; stateDir: string };
    };
    assert.equal(state.runtimeDefaults.idleTimeout, "1200");
    assert.equal(state.runtimeDefaults.maxRuntime, "3600");
    assert.ok(state.runtimeDefaults.stateDir.length > 0);

    const dom = await mountUiScript(html.body, running.port, cookie);
    assert.equal(dom.getEl("rt-idle").value, "1200");
    assert.equal(dom.getEl("rt-max").value, "3600");
    assert.equal(dom.getEl("rt-state").value, state.runtimeDefaults.stateDir);
    assert.equal(dom.getEl("rt-badge-idle").textContent, "default");
    assert.equal(dom.getEl("rt-badge-max").textContent, "default");
    assert.equal(dom.getEl("rt-badge-state").textContent, "default");

    // Editing only idle timeout saves only DS_IDLE_TIMEOUT, leaving untouched defaults unpersisted.
    dom.getEl("rt-idle").value = "900";
    await dom.getEl("btn-save-rt").click();
    await dom.flush();
    const afterSave = readFileSync(cfg, "utf8");
    assert.match(afterSave, /^DS_IDLE_TIMEOUT=900$/m);
    assert.doesNotMatch(afterSave, /^DS_MAX_RUNTIME=/m);
    assert.doesNotMatch(afterSave, /^DS_STATE_DIR=/m);
    assert.equal(dom.getEl("rt-badge-idle").textContent, "saved");
    assert.equal(dom.getEl("rt-badge-max").textContent, "default");

    // Reset button clears overrides and restores pre-filled defaults.
    await dom.getEl("btn-reset-rt").click();
    await dom.flush();
    const afterReset = readFileSync(cfg, "utf8");
    assert.doesNotMatch(afterReset, /^DS_IDLE_TIMEOUT=/m);
    assert.equal(dom.getEl("rt-idle").value, "1200");
    assert.equal(dom.getEl("rt-badge-idle").textContent, "default");

    // Editing a previously saved override back to the default value deletes it from config.
    dom.getEl("rt-idle").value = "888";
    await dom.getEl("btn-save-rt").click();
    await dom.flush();
    assert.match(readFileSync(cfg, "utf8"), /^DS_IDLE_TIMEOUT=888$/m);
    dom.getEl("rt-idle").value = "1200";
    await dom.getEl("btn-save-rt").click();
    await dom.flush();
    assert.doesNotMatch(readFileSync(cfg, "utf8"), /^DS_IDLE_TIMEOUT=/m);
    assert.equal(dom.getEl("rt-badge-idle").textContent, "default");
  } finally {
    await running.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("ui isolates wire inheritance, preserves doctor output across language switches, protects local 404 errors, clears direct key on preset switch, and checks probe wire origin", async () => {
  const root = mkdtempSync(join(tmpdir(), "ds-unit-ui-audit-"));
  const home = join(root, "home");
  const xdg = join(root, "xdg");
  const skill = join(root, "skill");
  const cfgDir = join(root, "cfg");
  const cfg = join(cfgDir, "config");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(xdg, { recursive: true, mode: 0o700 });
  mkdirSync(skill, { recursive: true, mode: 0o700 });
  mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(skill, "SKILL.md"), "# skill\n");
  writeFileSync(
    cfg,
    [
      "DS_ENDPOINT=https://api.anthropic.com/v1",
      "DS_MODEL=claude-opus-5-6",
      "DS_WIRE=anthropic",
      "DS_API_KEY_ENV=ANTHROPIC_API_KEY",
      "DS_REVIEWER_ENDPOINT=https://custom-relay.example/v1",
      "DS_REVIEWER_MODEL=relay-claude",
      "DS_WORKER_ENDPOINT=http://127.0.0.1:8000/v1",
    ].join("\n") + "\n",
    { mode: 0o600 },
  );
  let lastProbeWire: string | undefined;
  const ui = (await import(UI_URL)) as typeof Ui;
  const running = await ui.startUiServer({
    port: 0,
    configPath: cfg,
    home,
    xdgConfigHome: xdg,
    skillDir: skill,
    env: {},
    probeModels: async (opts) => {
      lastProbeWire = opts.wire;
      if (opts.endpoint.includes("googleapis")) {
        return { ok: true, status: 200, models: ["abc$&xyz"], modelContexts: { "abc$&xyz": 32768 }, error: null };
      }
      if (opts.endpoint.includes("127.0.0.1")) {
        return { ok: false, status: 404, models: [], modelContexts: {} as Record<string, number>, error: "local 404 not found" };
      }
      return { ok: true, status: 200, models: ["relay-claude"], modelContexts: {} as Record<string, number>, error: null };
    },
  });
  try {
    const entryToken = new URL(running.entryUrl).searchParams.get("token")!;
    const login = await rawHttp({ port: running.port, path: `/?token=${entryToken}` });
    const cookie = String(login.headers["set-cookie"] ?? "").split(";")[0]!;
    const html = await rawHttp({ port: running.port, path: "/", headers: { Cookie: cookie } });
    const csrf = /const CSRF = "([a-f0-9]+)";/.exec(html.body)![1]!;

    // /api/probe must NOT inherit storedWire=anthropic when probing a different origin without explicit wire.
    const diffOriginProbe = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/probe",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: "https://other-host.example/v1", role: "default" }),
    });
    assert.equal(diffOriginProbe.status, 200);
    assert.equal(lastProbeWire, "chat");

    // Verify piNote preserves <code>~/.pi</code> markup.
    assert.match(html.body, /<span data-i18n="connect\.piNotePre">Official <\/span><code>~\/\.pi<\/code><span data-i18n="connect\.piNotePost"> is never touched\.<\/span>/);

    const dom = await mountUiScript(html.body, running.port, cookie);
    // Reviewer has custom URL and no wire override; inherits DS_WIRE=anthropic -> custom-anthropic and probes with anthropic.
    const reviewerPill = dom.getEl("role-pills").children.find((p) => p.dataset.role === "reviewer")!;
    await reviewerPill.click();
    await dom.flush();
    await dom.getEl("btn-probe").click();
    await dom.flush();
    assert.equal(lastProbeWire, "anthropic");

    await dom.getEl("role-pills").children.find((p) => p.dataset.role === "worker")!.click();
    await dom.getEl("btn-probe").click();
    assert.equal(lastProbeWire, "anthropic");
    const preset = (id: string) => dom.getEl("preset-grid").children.find((b) => b.dataset.preset === id)!.click();
    await preset("custom-anthropic");
    assert.equal(dom.getEl("ep-url").value, "");
    await preset("google");
    await dom.getEl("btn-probe").click();
    await dom.getEl("models-list").children[0]!.click();
    assert.equal(dom.getEl("model-id").value, "abc$&xyz");
    assert.equal(dom.getEl("ctx-window").value, "32768");
    assert.ok(dom.getEl("toast").textContent.includes("abc$&xyz"));
    await preset("anthropic");
    assert.equal(dom.getEl("model-id").value, "");
    assert.equal(dom.getEl("ctx-window").value, "");
    await preset("google");
    await dom.getEl("models-list").children[0]!.click();
    await preset("inherit");
    assert.equal(dom.getEl("model-id").value, "");
    assert.equal(dom.getEl("ctx-window").value, "");
    await reviewerPill.click();

    // Switching reviewer to OpenAI when Default is anthropic sets #wire to "chat".
    const openAiBtn = dom.getEl("preset-grid").children.find((b) => b.dataset.preset === "openai")!;
    await openAiBtn.click();
    assert.equal(dom.getEl("wire").value, "chat");

    // Typing a direct key and switching presets clears #auth-direct.
    dom.getEl("auth-direct").value = "sk-temp-secret";
    const antBtn = dom.getEl("preset-grid").children.find((b) => b.dataset.preset === "anthropic")!;
    await antBtn.click();
    assert.equal(dom.getEl("auth-direct").value, "");
    assert.equal(dom.getEl("wire").value, "anthropic");

    // Clicking inherit clears #wire back to "".
    const inheritBtn = dom.getEl("preset-grid").children.find((b) => b.dataset.preset === "inherit")!;
    await inheritBtn.click();
    assert.equal(dom.getEl("wire").value, "");

    // Local preset HTTP 404 shows raw error instead of missing-key guidance.
    const localBtn = dom.getEl("preset-grid").children.find((b) => b.dataset.preset === "local")!;
    await localBtn.click();
    await dom.getEl("btn-probe").click();
    await dom.flush();
    assert.match(dom.getEl("toast").textContent, /local 404 not found/);
    assert.doesNotMatch(dom.getEl("toast").textContent, /without an API key/);

    // Custom preset defaults auth-mode to "none" so saving without auth does not 400.
    const customBtn = dom.getEl("preset-grid").children.find((b) => b.dataset.preset === "custom")!;
    await customBtn.click();
    assert.equal(dom.getEl("auth-mode").value, "none");

    // Switching from Fireworks (model-id "auto") to Anthropic clears stale "auto".
    const fwBtn = dom.getEl("preset-grid").children.find((b) => b.dataset.preset === "fireworks")!;
    dom.getEl("model-id").value = "";
    await fwBtn.click();
    assert.equal(dom.getEl("model-id").value, "auto");
    await antBtn.click();
    assert.equal(dom.getEl("model-id").value, "");
  } finally {
    await running.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("ui doctor subprocess redacts secrets straddling the 128 KiB truncation boundary", async () => {
  const root = mkdtempSync(join(tmpdir(), "ds-unit-ui-doc-redact-"));
  const home = join(root, "home");
  const xdg = join(root, "xdg");
  const skill = join(root, "skill");
  const cfgDir = join(root, "cfg");
  const cfg = join(cfgDir, "config");
  const fakeDoctor = join(root, "fake-doctor.mjs");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(xdg, { recursive: true, mode: 0o700 });
  mkdirSync(skill, { recursive: true, mode: 0o700 });
  mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(skill, "SKILL.md"), "# skill\n");
  writeFileSync(
    cfg,
    "DS_ENDPOINT=https://api.openai.com/v1\nDS_MODEL=gpt-6.2-sol\nDS_API_KEY_ENV=MY_SECRET_KEY\n",
    { mode: 0o600 },
  );
  writeFileSync(
    fakeDoctor,
    `process.stdout.write("A".repeat(128 * 1024 - 10) + "sk-boundary-secret-999999" + "B".repeat(50));\n`,
    { mode: 0o600 },
  );
  const ui = (await import(UI_URL)) as typeof Ui;
  const running = await ui.startUiServer({
    port: 0,
    configPath: cfg,
    home,
    xdgConfigHome: xdg,
    skillDir: skill,
    env: { MY_SECRET_KEY: "sk-boundary-secret-999999" },
    doctorScript: fakeDoctor,
    probeModels: async () => ({ ok: true, status: 200, models: [], modelContexts: {}, error: null }),
  });
  try {
    const entryToken = new URL(running.entryUrl).searchParams.get("token")!;
    const login = await rawHttp({ port: running.port, path: `/?token=${entryToken}` });
    const cookie = String(login.headers["set-cookie"] ?? "").split(";")[0]!;
    const html = await rawHttp({ port: running.port, path: "/", headers: { Cookie: cookie } });
    const csrf = /const CSRF = "([a-f0-9]+)";/.exec(html.body)![1]!;
    const docRes = await rawHttp({
      port: running.port,
      method: "POST",
      path: "/api/doctor",
      headers: { Cookie: cookie, "X-DS-Token": csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "config" }),
    });
    assert.equal(docRes.status, 200);
    const json = JSON.parse(docRes.body) as { output: string };
    assert.ok(Buffer.byteLength(json.output, "utf8") <= 128 * 1024, `expected <= 128 KiB, got ${json.output.length}`);
    assert.equal(json.output.includes("sk-boundary"), false, "secret prefix leaked at 128 KiB boundary");
    assert.equal(json.output.includes("999999"), false, "secret suffix leaked at 128 KiB boundary");
  } finally {
    await running.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("doctor clips UTF-8 at a complete character after split writes", async () => {
  const root = mkdtempSync(join(tmpdir(), "ds-unicode-"));
  try {
    const script = join(root, "doctor.mjs");
    writeFileSync(script, `
      const data = Buffer.from("한".repeat(70000));
      for (let i = 0; i < data.length; i += 65536) process.stdout.write(data.subarray(i, i + 65536));
    `);
    const result = await runDoctorSubprocess(script, "config", join(root, "config"), {}, (s) => s);
    assert.equal(result.exitCode, 0);
    assert.equal(Buffer.byteLength(result.output, "utf8"), 131070);
    assert.ok(/^한+$/.test(result.output));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
