import "./isolated-env.mts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConfigError,
  EFFORT_LEVELS,
  VALID_EFFORT_VALUES,
  buildRedactor,
  collectSecretValues,
  detectLegacyV2Config,
  evaluateVerifyNetworkPolicy,
  findDummyOrShortApiKeyReason,
  isSecretLikeEnvName,
  isSensitiveEndpointQueryKey,
  maskApiKeyEnvName,
  normalizeEffort,
  normalizeEndpointForBinding,
  parseAllowDotenv,
  parseConfigValue,
  readConfigSnapshot,
  redactJsonValue,
  resolveAllowDotenv,
  resolveRoleConfig,
  serializeConfigValue,
  shouldBlockProjectSecrets,
  verifyNetworkPolicy,
} from "../../src/config/config.mts";
import { validateWorkerResultV2 } from "../../src/outcome/outcome.mts";

test("secret collisions preserve v2 enums, hashes and apply paths while masking free text", () => {
  const root = process.platform === "win32" ? "C:\\worker" : "/worker";
  const record = {
    schema_version: 2, role: "worker", outcome: "VERIFY_DIRTY", execution: "completed", verdict: "DONE",
    exit: 0, status: "completed", sweep_ok: true, survivors: [], errors: [],
    verify: { command: "echo worker", log: join(root, "worker.verify"), exit: 0 },
    verify_changes: {
      state: "ok", dirty: true, diff_path: join(root, "verify.patch"),
      paths: ["worker.ts"], ignored: ["worker.log"],
    },
    target: join(root, "repo"), patch: join(root, "change.patch"), changed_files: ["worker.ts"],
    flagged: ["worker.env"], ignored: ["worker.tmp"],
    patch_sha256: "a".repeat(64), base_tree: "b".repeat(40), work_tree: "c".repeat(40),
    text: "worker", model: "worker", raw_log: join(root, "raw.json"),
  };
  const redact = buildRedactor(["worker", "DONE", "completed", "VERIFY_DIRTY", "ok", "aaaa", "bbbb", "cccc"]);
  const forResultJson = redactJsonValue(record, redact, { preserveApplyPaths: true }) as typeof record;
  assert.equal(forResultJson.role, "worker");
  assert.equal(validateWorkerResultV2(forResultJson).ok, true);
  assert.deepEqual(forResultJson, {
    ...record,
    verify: { ...record.verify, command: "echo [REDACTED]" },
    flagged: ["[REDACTED].env"],
    ignored: ["[REDACTED].tmp"],
    text: "[REDACTED]",
    model: "[REDACTED]",
  });
  const forStdout = redactJsonValue(record, redact) as typeof record;
  assert.deepEqual(forStdout.changed_files, ["[REDACTED].ts"]);
  assert.deepEqual(forStdout.flagged, ["[REDACTED].env"]);
  assert.deepEqual(forStdout.ignored, ["[REDACTED].tmp"]);
  assert.deepEqual(forStdout.verify_changes, {
    state: "ok", dirty: true, diff_path: join(root, "verify.patch"),
    paths: ["[REDACTED].ts"], ignored: ["[REDACTED].log"],
  });
  assert.deepEqual(
    redactJsonValue(
      {
        state: "ok",
        errors: ["worker"],
        verify: { command: "worker", log: "/worker/worker.verify" },
        details: { log: "worker", target: "worker", patch: "worker", run: "worker", paths: ["worker"] },
      },
      redact,
    ),
    {
      state: "ok",
      errors: ["[REDACTED]"],
      verify: { command: "[REDACTED]", log: "/worker/worker.verify" },
      details: {
        log: "[REDACTED]", target: "[REDACTED]", patch: "[REDACTED]", run: "[REDACTED]", paths: ["[REDACTED]"],
      },
    },
  );
  // Literal dotted keys, empty-string wrappers, and array-wrapped copies must never match exact schema slots.
  const adversarialKeys = {
    "verify.log": "worker",
    "verify_changes.state": "worker",
    "verify_changes.diff_path": "worker",
    "verify_changes.paths": ["worker"],
    "verify_changes.ignored": ["worker"],
    "": { patch: "worker", verify: { log: "worker" } },
    arr: [{ patch: "worker", verify: { log: "worker" }, "": { patch: "worker" } }],
  };
  const expectedRedacted = {
    "verify.log": "[REDACTED]",
    "verify_changes.state": "[REDACTED]",
    "verify_changes.diff_path": "[REDACTED]",
    "verify_changes.paths": ["[REDACTED]"],
    "verify_changes.ignored": ["[REDACTED]"],
    "": { patch: "[REDACTED]", verify: { log: "[REDACTED]" } },
    arr: [{ patch: "[REDACTED]", verify: { log: "[REDACTED]" }, "": { patch: "[REDACTED]" } }],
  };
  assert.deepEqual(redactJsonValue(adversarialKeys, redact), expectedRedacted);
  assert.deepEqual(redactJsonValue(adversarialKeys, redact, { preserveApplyPaths: true }), expectedRedacted);
});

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

function makeTempCfg(content: string, mode = 0o600): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "ds-cfgv3-"));
  chmodSync(dir, 0o700);
  const file = join(dir, "config");
  writeFileSync(file, content, { mode });
  chmodSync(file, mode);
  if (mode === 0o600) restrictWin32OwnerOnly(file);
  return { dir, file };
}

test("parseConfigValue and serializeConfigValue handle backslash escapes and reject CR/LF/NUL", () => {
  for (const val of ["plain", "http://127.0.0.1:8888/v1", "with spaces", 'say "hi"', "a\\b\\c", "foo # bar", "", "'single'"]) {
    const encoded = serializeConfigValue(val);
    const decoded = parseConfigValue(encoded);
    assert.equal(decoded.error, undefined, val);
    assert.equal(decoded.value, val, val);
  }
  assert.equal(parseConfigValue("'lit\\eral' # comment").value, "lit\\eral");
  assert.ok(parseConfigValue("bad\nval").error !== undefined);
  assert.ok(parseConfigValue("bad\rval").error !== undefined);
  assert.ok(parseConfigValue("bad\0val").error !== undefined);
  assert.ok(parseConfigValue('"unclosed').error !== undefined);
  assert.ok(parseConfigValue('"ok"junk').error !== undefined);
  assert.throws(() => serializeConfigValue("a\nb"), ConfigError);
  assert.throws(() => serializeConfigValue("a\0b"), ConfigError);
});

test("readConfigSnapshot enforces single-fd 0600, rejects symlinks/group-writable dir/oversized, warns on duplicates", { skip: process.platform === "win32" }, () => {
  const ok = makeTempCfg('DS_API_KEY="tok-abc"\nDS_MODEL=local\nDS_MODEL=override\n', 0o600);
  try {
    const snap = readConfigSnapshot(ok.file);
    assert.equal(snap.error, null);
    assert.equal(snap.hasDirectApiKey, true);
    assert.equal(snap.entries.get("DS_MODEL"), "override");
    assert.ok(snap.warnings.some((w) => w.includes("duplicate key 'DS_MODEL'")));
  } finally {
    rmSync(ok.dir, { recursive: true, force: true });
  }

  const badMode = makeTempCfg("DS_API_KEY=tok-bad\n", 0o644);
  try {
    const snap = readConfigSnapshot(badMode.file);
    assert.ok(snap.error !== null && snap.error.includes("0600"));
  } finally {
    rmSync(badMode.dir, { recursive: true, force: true });
  }

  const badDir = makeTempCfg("DS_API_KEY=tok-dir\n", 0o600);
  chmodSync(badDir.dir, 0o770);
  try {
    const snap = readConfigSnapshot(badDir.file);
    assert.ok(snap.error !== null && snap.error.includes("0600"));
  } finally {
    chmodSync(badDir.dir, 0o700);
    rmSync(badDir.dir, { recursive: true, force: true });
  }

  const symDir = mkdtempSync(join(tmpdir(), "ds-cfgv3-sym-"));
  const realCfg = join(symDir, "real");
  const symCfg = join(symDir, "link");
  writeFileSync(realCfg, "DS_MODEL=m\n", { mode: 0o600 });
  symlinkSync(realCfg, symCfg);
  try {
    const snap = readConfigSnapshot(symCfg);
    assert.ok(snap.error !== null && snap.error.includes("symlink"));
  } finally {
    rmSync(symDir, { recursive: true, force: true });
  }

  const big = makeTempCfg(`DS_MODEL=m\n${"#".repeat(1024 * 1024)}\n`, 0o600);
  try {
    const snap = readConfigSnapshot(big.file);
    assert.ok(snap.error !== null && snap.error.includes("1 MiB"));
  } finally {
    rmSync(big.dir, { recursive: true, force: true });
  }
});

test("detectLegacyV2Config uses key names only and never flags slash model names", () => {
  const v3 = makeTempCfg("DS_MODEL=accounts/fireworks/models/glm-5p4\nDS_ENDPOINT=https://api.fireworks.ai/inference/v1\n");
  try {
    const snap = readConfigSnapshot(v3.file);
    assert.equal(detectLegacyV2Config(snap, {}).isLegacy, false);
  } finally {
    rmSync(v3.dir, { recursive: true, force: true });
  }

  const v3Qwen = makeTempCfg("DS_MODEL=Qwen/Qwen3-32B\nDS_ENDPOINT=http://127.0.0.1:8000/v1\n");
  try {
    assert.equal(detectLegacyV2Config(readConfigSnapshot(v3Qwen.file), {}).isLegacy, false);
  } finally {
    rmSync(v3Qwen.dir, { recursive: true, force: true });
  }

  const v2 = makeTempCfg("DS_MODEL=local\nDS_MODEL_ENDPOINT=http://127.0.0.1:8888/v1\nDS_MODEL_CRITIC=openai/gpt-6.1-sol\n");
  try {
    const res = detectLegacyV2Config(readConfigSnapshot(v2.file), {});
    assert.equal(res.isLegacy, true);
    assert.deepEqual([...res.legacyKeys].sort(), ["DS_MODEL_CRITIC", "DS_MODEL_ENDPOINT"]);
    assert.match(res.guidance, /DS_MODEL_ENDPOINT -> DS_ENDPOINT/);
  } finally {
    rmSync(v2.dir, { recursive: true, force: true });
  }
});

test("resolveRoleConfig enforces field inheritance, multi-layer destination-credential binding, budgets, and wire limits", () => {
  const cfg = makeTempCfg([
    "DS_MODEL=local",
    "DS_ENDPOINT=https://base.example/v1",
    "DS_API_KEY_ENV=BASE_KEY",
    "DS_EFFORT=max",
    "DS_CONTEXT_WINDOW=131072",
    "DS_CRITIC_MODEL=gpt-6.1-sol",
    "DS_CRITIC_ENDPOINT=https://api.openai.com/v1",
    "DS_CRITIC_WIRE=responses",
    "DS_WORKER_EFFORT=high",
    "DS_REVIEWER_ENDPOINT=https://base.example/v1/",
  ].join("\n"));
  try {
    const snap = readConfigSnapshot(cfg.file);
    const env = { BASE_KEY: "base-secret-value", ALT_KEY: "alt-secret-value" };

    // Same normalized endpoint preserves base auth
    const rev = resolveRoleConfig("reviewer", snap, {}, env);
    assert.equal(rev.apiKey, "base-secret-value");
    assert.equal(rev.apiKeyEnv, "BASE_KEY");
    assert.equal(rev.effort, "max");

    // Partial override inherits model/endpoint/auth
    const wrk = resolveRoleConfig("worker", snap, {}, env);
    assert.equal(wrk.model, "local");
    assert.equal(wrk.effort, "high");
    assert.equal(wrk.apiKey, "base-secret-value");

    // Changing endpoint in role file drops base auth
    const crit = resolveRoleConfig("critic", snap, {}, env);
    assert.equal(crit.model, "gpt-6.1-sol");
    assert.equal(crit.wire, "responses");
    assert.equal(crit.apiKey, "");
    assert.equal(crit.apiKeyEnv, "");

    // Changing endpoint at CLI drops ALL lower-layer auth (both env & file)
    const cliDrop = resolveRoleConfig("worker", snap, { endpoint: "https://other.example/v1" }, { ...env, DS_WORKER_API_KEY: "role-env-secret" });
    assert.equal(cliDrop.apiKey, "");
    assert.equal(cliDrop.apiKeyEnv, "");

    // Explicit empty auth clears lower-layer auth
    const cleared = resolveRoleConfig("worker", snap, {}, { ...env, DS_WORKER_API_KEY: "" });
    assert.equal(cleared.apiKey, "");
    assert.equal(cleared.apiKeyEnv, "");

    // Same-layer API_KEY + API_KEY_ENV rejected
    assert.throws(() => resolveRoleConfig("worker", snap, {}, { ...env, DS_WORKER_API_KEY: "a", DS_WORKER_API_KEY_ENV: "ALT_KEY" }), ConfigError);

    // Conflicting --effort and --variant rejected
    assert.throws(() => resolveRoleConfig("worker", snap, { effort: "high", variant: "low" }, env), ConfigError);

    // wire=responses rejected for multi-turn roles
    assert.throws(() => resolveRoleConfig("worker", snap, { wire: "responses" }, env), ConfigError);

    // Invalid budget rejected
    assert.throws(() => resolveRoleConfig("worker", snap, {}, { ...env, DS_WORKER_TOKEN_BUDGET: "0" }), ConfigError);
    assert.throws(() => resolveRoleConfig("worker", snap, {}, { ...env, DS_WORKER_CONTEXT_WINDOW: "abc" }), ConfigError);

    assert.equal(normalizeEndpointForBinding("https://API.EXAMPLE.COM:443/v1///"), "https://api.example.com:443/v1");
  } finally {
    rmSync(cfg.dir, { recursive: true, force: true });
  }

  // critic & direct require explicit contextWindow
  const noCtx = makeTempCfg("DS_MODEL=m\nDS_ENDPOINT=http://127.0.0.1:8888/v1\n");
  try {
    const snap = readConfigSnapshot(noCtx.file);
    assert.equal(resolveRoleConfig("critic", snap, {}, {}).contextWindow, null);
    assert.equal(resolveRoleConfig("direct", snap, {}, {}).contextWindow, null);
    assert.equal(resolveRoleConfig("worker", snap, {}, {}).contextWindow, 131_072);
  } finally {
    rmSync(noCtx.dir, { recursive: true, force: true });
  }
});

test("isSensitiveEndpointQueryKey flags credential-bearing names and allows benign lookalikes", () => {
  const rejected = [
    "api_key", "api-key", "apikey", "key", "token", "access_token", "access-token",
    "x-api-key", "authorization", "auth", "password", "credential", "secret", "sig",
    "client_secret", "app_key", "apiToken", "x_api_key", "auth_token", "passwd", "pwd",
    "signature", "api_token", "access_key", "private_key", "secret_key", "session_token",
    "refresh_token", "id_token", "subscription_key",
  ];
  for (const key of rejected) {
    assert.equal(isSensitiveEndpointQueryKey(key), true, key);
  }

  const allowed = [
    "api-version", "max_tokens", "sort_key", "cache_key", "partition_key", "bypass",
    "passthrough", "author", "assign", "design", "signature_version", "signature_alg", "auth_type",
  ];
  for (const key of allowed) {
    assert.equal(isSensitiveEndpointQueryKey(key), false, key);
  }

  assert.throws(() => normalizeEndpointForBinding("https://api.example.com/v1?api_key=sekret"), ConfigError);
  assert.throws(() => normalizeEndpointForBinding("https://api.example.com/v1?api-key=sekret"), ConfigError);
  assert.equal(normalizeEndpointForBinding("https://api.example.com/v1?api_key=sekret", { strict: false }), "https://api.example.com:443/v1");
  assert.equal(normalizeEndpointForBinding("https://api.example.com/v1?api-version=2024-01-01"), "https://api.example.com:443/v1");
  assert.throws(() => normalizeEndpointForBinding("https://api.example.com/v1?api_key=sekret", { strict: true }), ConfigError);
  assert.throws(() => normalizeEndpointForBinding("https://api.example.com/v1?token=sekret", { strict: true }), ConfigError);
  assert.throws(() => normalizeEndpointForBinding("https://user:pass@api.example.com/v1", { strict: true }), ConfigError);
});

test("collectSecretValues and buildRedactor mask all 5 encoding variants for file and env keys", () => {
  const secret = 'k/e"y secret+1';
  const envSecret = "env/tok=value&x";
  const cfg = makeTempCfg(`DS_API_KEY=${serializeConfigValue(secret)}\nDS_CRITIC_API_KEY_ENV=MY_CRITIC_KEY\n`);
  try {
    const snap = readConfigSnapshot(cfg.file);
    const secrets = collectSecretValues(snap, { MY_CRITIC_KEY: envSecret });
    const redact = buildRedactor(secrets);
    const jsonEsc = JSON.stringify(secret).slice(1, -1);
    const slashEsc = jsonEsc.replace(/\//g, "\\/");
    const doubleEsc = JSON.stringify(jsonEsc).slice(1, -1);
    for (const variant of [secret, encodeURIComponent(secret), jsonEsc, slashEsc, doubleEsc, envSecret, encodeURIComponent(envSecret)]) {
      const out = redact(`err=${variant}:end`);
      assert.equal(out, "err=[REDACTED]:end", variant);
    }
  } finally {
    rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test("r02 regressions: verifyNetworkPolicy, symlink-parent direct key check, prototype guard, deferred API_KEY_ENV", { skip: process.platform === "win32" }, () => {
  // 1. checkDirectKeySecurity rejects all symlink / ./ / .. / writable-parent bypasses
  const root = mkdtempSync(join(tmpdir(), "ds-cfgv3-r02-"));
  const goodDir = join(root, "good");
  const goodSub = join(goodDir, "sub");
  const badParent = join(root, "bad");
  const badNested = join(badParent, "nested");
  mkdirSync(goodDir, { mode: 0o700 });
  chmodSync(goodDir, 0o700);
  mkdirSync(goodSub, { mode: 0o700 });
  chmodSync(goodSub, 0o700);
  mkdirSync(badParent, { mode: 0o777 });
  chmodSync(badParent, 0o777);
  mkdirSync(badNested, { mode: 0o700 });
  chmodSync(badNested, 0o700);
  for (const dir of [goodDir, goodSub, badParent, badNested]) {
    const f = join(dir, "config");
    writeFileSync(f, "DS_API_KEY=tok-r02\n", { mode: 0o600 });
    chmodSync(f, 0o600);
  }
  symlinkSync(goodDir, join(badParent, "lnk"));
  symlinkSync(goodSub, join(badParent, "lnk_sub"));
  symlinkSync(badNested, join(goodDir, "lnk_bad"));
  symlinkSync(goodSub, join(goodDir, "lnk_sub"));
  try {
    const rejectedPaths = [
      `${badParent}/lnk/config`,
      `${badParent}/lnk/./config`,
      `${badParent}/lnk/././config`,
      `${badParent}/lnk/sub/../config`,
      `${badParent}/lnk_sub/../config`,
      `${badParent}/lnk/../good/config`,
      `${badParent}/lnk/./../good/config`,
      `${goodDir}/lnk_bad/../config`,
      `${goodDir}/lnk_sub/./config`,
      `${goodDir}/lnk_sub/../config`,
      `${badNested}/config`,
    ];
    for (const p of rejectedPaths) {
      const snap = readConfigSnapshot(p);
      assert.equal(snap.exists, true, p);
      assert.ok(snap.error !== null && snap.error.includes("0600"), `expected rejection for ${p}, got ${snap.error}`);
    }
    const acceptedPaths = [
      `${goodDir}/config`,
      `${goodDir}//config`,
      `${goodDir}/sub/../config`,
    ];
    for (const p of acceptedPaths) {
      const snap = readConfigSnapshot(p);
      assert.equal(snap.exists, true, p);
      assert.equal(snap.error, null, `expected acceptance for ${p}, got ${snap.error}`);
    }
  } finally {
    chmodSync(badParent, 0o700);
    rmSync(root, { recursive: true, force: true });
  }

  // 1b. evaluateVerifyNetworkPolicy trusted-home positive & negative paths in temp fake home
  const fakeHome = mkdtempSync(join(tmpdir(), "ds-cfgv3-home-"));
  const cfgDir = join(fakeHome, ".config", "ds-worker");
  const trustedCfg = join(cfgDir, "config");
  mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  chmodSync(fakeHome, 0o700);
  chmodSync(join(fakeHome, ".config"), 0o700);
  chmodSync(cfgDir, 0o700);
  const uid = process.getuid?.();
  try {
    writeFileSync(trustedCfg, "DS_VERIFY_NETWORK=loopback\n", { mode: 0o600 });
    chmodSync(trustedCfg, 0o600);
    const ok = evaluateVerifyNetworkPolicy({ activePath: trustedCfg, trustedPath: trustedCfg, trustedHome: fakeHome, uid });
    assert.equal(ok.value, "loopback");
    assert.equal(ok.source, "config file");
    assert.equal(ok.error, null);

    // Group-writable config file rejected
    chmodSync(trustedCfg, 0o664);
    const badMode = evaluateVerifyNetworkPolicy({ activePath: trustedCfg, trustedPath: trustedCfg, trustedHome: fakeHome, uid });
    assert.equal(badMode.value, "none");
    assert.ok(badMode.error !== null);
    chmodSync(trustedCfg, 0o600);

    // World-writable parent dir rejected
    chmodSync(cfgDir, 0o777);
    const badDir = evaluateVerifyNetworkPolicy({ activePath: trustedCfg, trustedPath: trustedCfg, trustedHome: fakeHome, uid });
    assert.equal(badDir.value, "none");
    assert.ok(badDir.error !== null);
    chmodSync(cfgDir, 0o700);

    // Parse error in trusted home config fails closed
    writeFileSync(trustedCfg, 'DS_VERIFY_NETWORK=loopback\nDS_VERIFY_NETWORK="unclosed\n', { mode: 0o600 });
    chmodSync(trustedCfg, 0o600);
    const parseErr = evaluateVerifyNetworkPolicy({ activePath: trustedCfg, trustedPath: trustedCfg, trustedHome: fakeHome, uid });
    assert.equal(parseErr.value, "none");
    assert.ok(parseErr.error !== null);

    // Symlink trusted home config rejected
    const realTarget = join(fakeHome, "real-cfg");
    writeFileSync(realTarget, "DS_VERIFY_NETWORK=loopback\n", { mode: 0o600 });
    rmSync(trustedCfg, { force: true });
    symlinkSync(realTarget, trustedCfg);
    const symTrusted = evaluateVerifyNetworkPolicy({ activePath: trustedCfg, trustedPath: trustedCfg, trustedHome: fakeHome, uid });
    assert.equal(symTrusted.value, "none");
    assert.ok(symTrusted.error !== null);
  } finally {
    chmodSync(cfgDir, 0o700);
    rmSync(fakeHome, { recursive: true, force: true });
  }

  // 2. readConfigSnapshot clears entries on parse error
  const badParse = makeTempCfg('DS_VERIFY_NETWORK=loopback\nDS_MODEL="unclosed\n', 0o600);
  try {
    const snap = readConfigSnapshot(badParse.file);
    assert.ok(snap.error !== null);
    assert.equal(snap.entries.size, 0);
    assert.equal(snap.presentKeys.size, 0);
    assert.equal(snap.hasDirectApiKey, false);
    const pol = verifyNetworkPolicy(undefined, snap);
    assert.equal(pol.value, "none");
    assert.ok(pol.error !== null);
  } finally {
    rmSync(badParse.dir, { recursive: true, force: true });
  }

  // 3. verifyNetworkPolicy: env ignored + warning, redirected loopback refused, symlink fail-closed, stateDir overlap
  const redir = makeTempCfg("DS_VERIFY_NETWORK=loopback\n", 0o600);
  const origEnv = process.env.DS_VERIFY_NETWORK;
  try {
    process.env.DS_VERIFY_NETWORK = "loopback";
    const snap = readConfigSnapshot(redir.file);
    const pol = verifyNetworkPolicy(undefined, snap);
    assert.equal(pol.value, "none");
    assert.ok(pol.error !== null && pol.error.includes("redirected"));
    assert.ok(pol.warnings.some((w) => w.includes("environment is ignored")));

    const overlap = verifyNetworkPolicy(redir.dir, snap);
    assert.equal(overlap.value, "none");
    assert.ok(overlap.error !== null && overlap.error.includes("overlap"));

    const symDir = mkdtempSync(join(tmpdir(), "ds-cfgv3-vn-sym-"));
    const symFile = join(symDir, "config");
    symlinkSync(redir.file, symFile);
    try {
      const symPol = verifyNetworkPolicy(undefined, readConfigSnapshot(symFile));
      assert.equal(symPol.value, "none");
      assert.ok(symPol.error !== null && symPol.error.includes("symlink"));
    } finally {
      rmSync(symDir, { recursive: true, force: true });
    }
  } finally {
    if (origEnv === undefined) delete process.env.DS_VERIFY_NETWORK;
    else process.env.DS_VERIFY_NETWORK = origEnv;
    rmSync(redir.dir, { recursive: true, force: true });
  }

  // 4. Prototype property guard + deferred API_KEY_ENV resolution
  const defCfg = makeTempCfg([
    "DS_MODEL=local",
    "DS_ENDPOINT=https://base.example/v1",
    "DS_API_KEY_ENV=UNSET_BASE_KEY",
    "DS_CRITIC_ENDPOINT=https://api.openai.com/v1",
    "DS_CRITIC_API_KEY_ENV=CRITIC_ONLY_KEY",
  ].join("\n"));
  try {
    const snap = readConfigSnapshot(defCfg.file);
    // Critic overrides both endpoint and key_env -> succeeds even though UNSET_BASE_KEY is unset
    const crit = resolveRoleConfig("critic", snap, {}, { CRITIC_ONLY_KEY: "critic-ok" });
    assert.equal(crit.apiKey, "critic-ok");
    assert.equal(crit.apiKeyEnv, "CRITIC_ONLY_KEY");
    // Worker inherits UNSET_BASE_KEY -> fails closed at end
    assert.throws(() => resolveRoleConfig("worker", snap, {}, {}), ConfigError);
    // Prototype walk rejected
    assert.throws(() => resolveRoleConfig("worker", snap, { apiKeyEnv: "constructor" }, {}), ConfigError);
    assert.throws(() => resolveRoleConfig("worker", snap, { apiKeyEnv: "toString" }, {}), ConfigError);
    // collectSecretValues must not walk Object.prototype
    const emptySnap = { path: "", exists: false, entries: new Map<string, string>(), presentKeys: new Set<string>(), warnings: [], stat: null, hasDirectApiKey: false, error: null };
    const secs = collectSecretValues(emptySnap, {
      DS_API_KEY_ENV: "constructor",
      DS_WORKER_API_KEY_ENV: "toString",
      DS_CRITIC_API_KEY_ENV: "__proto__",
    });
    assert.deepEqual(secs, []);
  } finally {
    rmSync(defCfg.dir, { recursive: true, force: true });
  }
});

test("evaluateVerifyNetworkPolicy blocks non-existent case-variant stateDir and handles case-variant activePath on APFS", () => {
  if (process.platform !== "darwin" && process.platform !== "win32") return;
  const fakeHome = mkdtempSync(join(tmpdir(), "ds-cfgv3-apfs-"));
  const cfgDir = join(fakeHome, ".config", "ds-worker");
  const trustedCfg = join(cfgDir, "config");
  mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  chmodSync(fakeHome, 0o700);
  chmodSync(join(fakeHome, ".config"), 0o700);
  chmodSync(cfgDir, 0o700);
  writeFileSync(trustedCfg, "DS_VERIFY_NETWORK=loopback\n", { mode: 0o600 });
  chmodSync(trustedCfg, 0o600);
  try {
    const overlap = evaluateVerifyNetworkPolicy({
      activePath: trustedCfg,
      trustedPath: trustedCfg,
      trustedHome: fakeHome,
      stateDir: join(fakeHome, ".CONFIG", "ds-worker", "state"),
      uid: process.getuid?.(),
    });
    assert.equal(overlap.value, "none");
    assert.ok(overlap.error !== null && overlap.error.includes("overlap"));

    const upperActive = evaluateVerifyNetworkPolicy({
      activePath: join(fakeHome, ".CONFIG", "ds-worker", "config"),
      trustedPath: trustedCfg,
      trustedHome: fakeHome,
      uid: process.getuid?.(),
    });
    assert.equal(upperActive.error, null);
    assert.equal(upperActive.value, "loopback");
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("resolveRoleConfig and collectSecretValues accept populated mixed-case API_KEY_ENV across roles while rejecting unset or prefixed secrets", () => {
  const cfg = makeTempCfg([
    "DS_MODEL=local",
    "DS_ENDPOINT=https://base.example/v1",
    "DS_API_KEY_ENV=team_internalApiKey",
    "DS_CONTEXT_WINDOW=131072",
  ].join("\n"));
  try {
    const snap = readConfigSnapshot(cfg.file);
    const env = { team_internalApiKey: "real-secret" };

    for (const role of ["explorer", "reviewer", "worker", "critic", "direct"] as const) {
      const resolved = resolveRoleConfig(role, snap, {}, env);
      assert.equal(resolved.apiKey, "real-secret");
      assert.equal(resolved.apiKeyEnv, "team_internalApiKey");
    }

    assert.equal(isSecretLikeEnvName("team_internalApiKey", env), false);
    assert.equal(maskApiKeyEnvName("team_internalApiKey", env), "team_internalApiKey");
    assert.equal(isSecretLikeEnvName("team_internalApiKey", {}), true);
    assert.equal(maskApiKeyEnvName("team_internalApiKey", {}), "[redacted-invalid-or-secret-like]");

    const secrets = collectSecretValues(snap, env);
    assert.deepEqual(secrets, ["real-secret"]);

    assert.throws(
      () => resolveRoleConfig("worker", snap, {}, {}),
      (err: unknown) => err instanceof ConfigError
        && !err.message.includes("team_internalApiKey")
        && err.message.includes("[redacted-invalid-or-secret-like]"),
    );

    // Prototype properties on Object.prototype are never treated as populated env vars
    assert.equal(isSecretLikeEnvName("fw_populatedSecret123", { fw_populatedSecret123: "val" }), true);
    assert.throws(
      () => resolveRoleConfig("worker", snap, { apiKeyEnv: "sk_populatedSecret123" }, { sk_populatedSecret123: "val" }),
      ConfigError,
    );
  } finally {
    rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test("Sol #7 / Carbon #8: malformed superseded baseFile or roleFile endpoint never blocks valid env or CLI overrides and drops credentials", () => {
  const roleBadCfg = makeTempCfg([
    "DS_MODEL=local",
    "DS_ENDPOINT=https://base.example/v1",
    "DS_API_KEY=base-secret",
    "DS_WORKER_ENDPOINT=retired_endpoint",
    "DS_WORKER_API_KEY=role-file-secret",
  ].join("\n"));
  try {
    const snap = readConfigSnapshot(roleBadCfg.file);

    // Without any later override, malformed roleFile endpoint still fails closed
    assert.throws(() => resolveRoleConfig("worker", snap, {}, {}), ConfigError);

    // Valid role env endpoint overrides malformed roleFile endpoint and drops all lower credentials
    const viaRoleEnv = resolveRoleConfig("worker", snap, {}, { DS_WORKER_ENDPOINT: "https://env-worker.example/v1" });
    assert.equal(viaRoleEnv.endpoint, "https://env-worker.example/v1");
    assert.equal(viaRoleEnv.apiKey, "");
    assert.equal(viaRoleEnv.apiKeyEnv, "");

    // Valid CLI endpoint overrides malformed roleFile endpoint and drops all lower credentials
    const viaCli = resolveRoleConfig("worker", snap, { endpoint: "https://cli-worker.example/v1" }, {});
    assert.equal(viaCli.endpoint, "https://cli-worker.example/v1");
    assert.equal(viaCli.apiKey, "");
    assert.equal(viaCli.apiKeyEnv, "");

    // Even if later override matches base.example/v1, intervening malformed roleFile breaks credential binding
    const backToBase = resolveRoleConfig("worker", snap, { endpoint: "https://base.example/v1" }, {});
    assert.equal(backToBase.endpoint, "https://base.example/v1");
    assert.equal(backToBase.apiKey, "");

    // Malformed roleEnv endpoint still throws if not overridden by CLI, and succeeds if overridden by CLI
    assert.throws(
      () => resolveRoleConfig("worker", snap, {}, { DS_WORKER_ENDPOINT: "still_bad" }),
      ConfigError,
    );
    const cliOverBadEnv = resolveRoleConfig(
      "worker",
      snap,
      { endpoint: "https://final-cli.example/v1" },
      { DS_WORKER_ENDPOINT: "still_bad", DS_WORKER_API_KEY: "env-secret" },
    );
    assert.equal(cliOverBadEnv.endpoint, "https://final-cli.example/v1");
    assert.equal(cliOverBadEnv.apiKey, "");
  } finally {
    rmSync(roleBadCfg.dir, { recursive: true, force: true });
  }

  // Malformed baseFile endpoint superseded by valid roleFile, roleEnv, or CLI endpoint
  const baseBadCfg = makeTempCfg([
    "DS_MODEL=local",
    "DS_ENDPOINT=retired_base",
    "DS_API_KEY=base-secret",
    "DS_CRITIC_ENDPOINT=https://critic.example/v1",
  ].join("\n"));
  try {
    const snap = readConfigSnapshot(baseBadCfg.file);

    const critic = resolveRoleConfig("critic", snap, {}, {});
    assert.equal(critic.endpoint, "https://critic.example/v1");
    assert.equal(critic.apiKey, "");

    const workerViaRoleEnv = resolveRoleConfig("worker", snap, {}, { DS_WORKER_ENDPOINT: "https://worker-env.example/v1" });
    assert.equal(workerViaRoleEnv.endpoint, "https://worker-env.example/v1");
    assert.equal(workerViaRoleEnv.apiKey, "");

    const workerViaCli = resolveRoleConfig("worker", snap, { endpoint: "https://worker-cli.example/v1" }, {});
    assert.equal(workerViaCli.endpoint, "https://worker-cli.example/v1");
    assert.equal(workerViaCli.apiKey, "");

    assert.throws(() => resolveRoleConfig("worker", snap, {}, {}), ConfigError);
  } finally {
    rmSync(baseBadCfg.dir, { recursive: true, force: true });
  }
});

test("P5.8 L12: superseded lower-layer endpoint with CR/LF/NUL does not block valid override and cannot establish credential binding", () => {
  const cfg = makeTempCfg([
    "DS_MODEL=local",
    "DS_ENDPOINT=https://base.example/v1",
    "DS_API_KEY=base-file-secret",
    "DS_WORKER_API_KEY=worker-file-secret",
    "DS_CRITIC_ENDPOINT=https://critic.example/v1",
  ].join("\n"));
  try {
    const snap = readConfigSnapshot(cfg.file);

    // 1. Valid CLI override supersedes DS_ENDPOINT with trailing \r (and \n / \0) and drops all lower credentials.
    for (const badEp of [
      "https://qa.invalid/v1\r",
      "https://qa.invalid/v1\n",
      "https://qa.invalid/v1\0",
      "https://base.example/v1\r",
    ]) {
      const viaCli = resolveRoleConfig(
        "worker",
        snap,
        { endpoint: "https://good.example/v1" },
        { DS_ENDPOINT: badEp, DS_API_KEY: "env-secret" },
      );
      assert.equal(viaCli.endpoint, "https://good.example/v1");
      assert.equal(viaCli.apiKey, "");
      assert.equal(viaCli.apiKeyEnv, "");

      // Returning to base.example/v1 via CLI still drops base_file and role_file credentials
      // because the intervening malformed base_env endpoint breaks credential binding.
      const backToBase = resolveRoleConfig(
        "worker",
        snap,
        { endpoint: "https://base.example/v1" },
        { DS_ENDPOINT: badEp },
      );
      assert.equal(backToBase.endpoint, "https://base.example/v1");
      assert.equal(backToBase.apiKey, "");
      assert.equal(backToBase.apiKeyEnv, "");

      // Valid role_file endpoint (critic) supersedes malformed base_env endpoint.
      const critic = resolveRoleConfig("critic", snap, {}, { DS_ENDPOINT: badEp, DS_API_KEY: "env-secret" });
      assert.equal(critic.endpoint, "https://critic.example/v1");
      assert.equal(critic.apiKey, "");

      // Valid role_env endpoint supersedes malformed base_env endpoint.
      const viaRoleEnv = resolveRoleConfig(
        "worker",
        snap,
        {},
        { DS_ENDPOINT: badEp, DS_WORKER_ENDPOINT: "https://role-env.example/v1" },
      );
      assert.equal(viaRoleEnv.endpoint, "https://role-env.example/v1");
      assert.equal(viaRoleEnv.apiKey, "");

      // Without a higher-layer override (or with empty CLI endpoint), effective malformed endpoint still fails closed.
      assert.throws(() => resolveRoleConfig("worker", snap, {}, { DS_ENDPOINT: badEp }), ConfigError);
      assert.throws(() => resolveRoleConfig("worker", snap, { endpoint: "" }, { DS_ENDPOINT: badEp }), ConfigError);
    }

    // 2. Malformed role_env endpoint superseded by CLI succeeds, but fails closed when effective.
    const cliOverRoleEnv = resolveRoleConfig(
      "worker",
      snap,
      { endpoint: "https://final.example/v1" },
      { DS_WORKER_ENDPOINT: "https://qa.invalid/v1\r", DS_WORKER_API_KEY: "role-env-secret" },
    );
    assert.equal(cliOverRoleEnv.endpoint, "https://final.example/v1");
    assert.equal(cliOverRoleEnv.apiKey, "");

    assert.throws(
      () => resolveRoleConfig("worker", snap, {}, { DS_WORKER_ENDPOINT: "https://qa.invalid/v1\r" }),
      ConfigError,
    );
    assert.throws(
      () => resolveRoleConfig("worker", snap, { endpoint: "https://qa.invalid/v1\r" }, {}),
      ConfigError,
    );
  } finally {
    rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test("P5.9 L9 + L5: rejected lower-layer endpoint (userinfo/query secret) cannot establish credential binding and verify_changes failed prefix survives single-char secret redaction", () => {
  const cfg = makeTempCfg([
    "DS_MODEL=demo",
    "DS_ENDPOINT=https://user@api.example.test/v1",
    "DS_API_KEY=lower-secret",
  ].join("\n"));
  try {
    const snap = readConfigSnapshot(cfg.file);
    const activeUserinfo = resolveRoleConfig("direct", snap, {}, {});
    assert.equal(activeUserinfo.normalizedEndpoint, "", "userinfo endpoint must not establish binding normalization");
    const overridden = resolveRoleConfig("direct", snap, { endpoint: "https://api.example.test/v1" }, {});
    assert.equal(overridden.endpoint, "https://api.example.test/v1");
    assert.equal(overridden.apiKey, "", "rejected userinfo lower endpoint must NOT retain lower-layer key");

    const queryOverridden = resolveRoleConfig(
      "direct",
      snap,
      { endpoint: "https://api.example.test/v1" },
      { DS_ENDPOINT: "https://api.example.test/v1?api_key=leak", DS_API_KEY: "env-secret" },
    );
    assert.equal(queryOverridden.apiKey, "", "rejected query-secret lower endpoint must NOT retain key");
  } finally {
    rmSync(cfg.dir, { recursive: true, force: true });
  }

  // L5: DS_API_KEY=a must not corrupt schema-required "verify_changes failed: " prefix in errors
  const redact = buildRedactor(["a"]);
  const raw = {
    schema_version: 2,
    role: "worker",
    outcome: "FAILED",
    execution: "failed",
    verdict: null,
    exit: 1,
    status: "failed",
    sweep_ok: true,
    survivors: [],
    target: "/tmp/repo",
    patch: "/tmp/run/change.patch",
    patch_sha256: "0".repeat(64),
    base_tree: "a".repeat(40),
    work_tree: "b".repeat(40),
    changed_files: [],
    verify: { command: "test", exit: 0, log: "/tmp/run/worker.verify" },
    verify_changes: { state: "failed", dirty: null, error: "bad path" },
    errors: ["verify_changes failed: bad path"],
  };
  const redacted = redactJsonValue(raw, redact, { preserveApplyPaths: true }) as Record<string, unknown>;
  assert.equal((redacted.verify_changes as { error: string }).error, "b[REDACTED]d p[REDACTED]th");
  assert.deepEqual(redacted.errors, ["verify_changes failed: b[REDACTED]d p[REDACTED]th"]);
});

test("buildRedactor redacts high-confidence credential patterns", () => {
  const redactors = [buildRedactor([]), buildRedactor(["my-explicit-secret"])];
  const credentialCases: Array<{ input: string; secret: string }> = [
    { input: "sk-1234567890abcdefghijKLMN", secret: "sk-1234567890abcdefghijKLMN" },
    { input: "sk-proj-abcdefghijklmnop1234", secret: "sk-proj-abcdefghijklmnop1234" },
    { input: "sk-ant-api03-abcdefghijklmnop", secret: "sk-ant-api03-abcdefghijklmnop" },
    { input: "fw_abcdefghijklmnop1234", secret: "fw_abcdefghijklmnop1234" },
    { input: "ghp_abcdefghijklmnopqrstuvwxyz0123", secret: "ghp_abcdefghijklmnopqrstuvwxyz0123" },
    { input: "gho_abcdefghijklmnopqrstuvwxyz0123", secret: "gho_abcdefghijklmnopqrstuvwxyz0123" },
    { input: "github_pat_abcdefghijklmnopqrstuvwxyz0123456789", secret: "github_pat_abcdefghijklmnopqrstuvwxyz0123456789" },
    { input: "AKIAIOSFODNN7EXAMPLE", secret: "AKIAIOSFODNN7EXAMPLE" },
  ];
  const pemBlock = [
    "-----BEGIN RSA PRIVATE KEY-----",
    "MIIEpAIBAAKCAQEAvJ8b",
    "-----END RSA PRIVATE KEY-----",
  ].join("\n");
  const benignStrings = [
    "sk-short",
    "fw_tiny",
    "disk-1234567890abcdef1234",
    "Bearer hi",
    "/usr/local/bin/node",
    "normal prose about nothing sensitive",
  ];
  for (const redactor of redactors) {
    assert.equal(redactor("Bearer abcdefghijklmnop1234"), "Bearer [REDACTED]");
    assert.equal(redactor("Bearer [REDACTED]"), "Bearer [REDACTED]");
    for (const prose of [
      "Bearer authentication failed",
      "Bearer credentials invalid",
      "Bearer authorization header missing",
    ]) {
      assert.equal(redactor(prose), prose);
    }
    assert.equal(redactor("Bearer abcdefghijklmnop1234"), "Bearer [REDACTED]");
    for (const { input, secret } of credentialCases) {
      const output = redactor(input);
      assert.ok(output.includes("[REDACTED]"), `expected redaction marker for ${input}`);
      assert.ok(!output.includes(secret), `expected ${secret} to be removed from ${input}`);
    }
    const pemOutput = redactor(pemBlock);
    assert.ok(pemOutput.includes("[REDACTED]"), "expected PEM block to be redacted");
    assert.ok(!pemOutput.includes("MIIEpAIBAAKCAQEAvJ8b"), "expected PEM body to be redacted");
    for (const benign of benignStrings) {
      assert.equal(redactor(benign), benign);
    }
    assert.equal(redactor("AKIAIOSFODNN7EXAMPLEa"), "AKIAIOSFODNN7EXAMPLEa");
    const crossBlockInput = [
      "-----BEGIN PRIVATE KEY-----",
      "keep line one",
      "keep line two",
      "-----BEGIN RSA PRIVATE KEY-----",
      "SECRET_BODY",
      "-----END RSA PRIVATE KEY-----",
      "tail",
    ].join("\n");
    const crossBlockOutput = redactor(crossBlockInput);
    assert.ok(crossBlockOutput.includes("keep line one"), "expected intervening line to be preserved");
    assert.ok(crossBlockOutput.includes("keep line two"), "expected intervening line to be preserved");
    assert.ok(crossBlockOutput.includes("tail"), "expected trailing line to be preserved");
    assert.ok(!crossBlockOutput.includes("SECRET_BODY"), "expected PEM body to be redacted");
    assert.ok(crossBlockOutput.includes("[REDACTED]"), "expected redaction marker for PEM block");
  }
  const redosStart = performance.now();
  const redosOutput = buildRedactor([])("-----BEGIN PRIVATE KEY-----\n".repeat(20000));
  const redosElapsed = performance.now() - redosStart;
  assert.equal(redosOutput, "-----BEGIN PRIVATE KEY-----\n".repeat(20000));
  assert.ok(redosElapsed < 200, `expected ReDoS guard input to finish under 200 ms, took ${redosElapsed} ms`);
  const explicit = buildRedactor(["my-explicit-secret"])("value my-explicit-secret end");
  assert.ok(explicit.includes("[REDACTED]"), "expected explicit secret to be masked");
  assert.ok(!explicit.includes("my-explicit-secret"), "expected explicit secret to be removed");
});

test("resolveRoleConfig accepts full none..max effort ladder and legacy aliases while rejecting invalid values", () => {
  assert.deepEqual([...EFFORT_LEVELS], ["none", "low", "medium", "high", "max"]);
  for (const lvl of ["none", "low", "medium", "high", "max", "off", "minimal", "xhigh"]) {
    assert.equal(VALID_EFFORT_VALUES.has(lvl), true, lvl);
    assert.equal(normalizeEffort("DS_EFFORT", lvl.toUpperCase()), lvl);
  }
  assert.throws(() => normalizeEffort("DS_EFFORT", "bogus"), ConfigError);

  const cfg = makeTempCfg("DS_MODEL=m\nDS_ENDPOINT=http://127.0.0.1:8888/v1\nDS_CONTEXT_WINDOW=65536\n");
  try {
    const snap = readConfigSnapshot(cfg.file);
    for (const lvl of ["none", "low", "medium", "high", "max", "off", "minimal", "xhigh"]) {
      const viaCli = resolveRoleConfig("worker", snap, { effort: lvl }, {});
      assert.equal(viaCli.effort, lvl);
      const viaEnv = resolveRoleConfig("direct", snap, {}, { DS_EFFORT: lvl.toUpperCase() });
      assert.equal(viaEnv.effort, lvl);
      const viaRoleEnv = resolveRoleConfig("critic", snap, {}, { DS_CRITIC_EFFORT: lvl.toUpperCase() });
      assert.equal(viaRoleEnv.effort, lvl);
    }
    assert.throws(() => resolveRoleConfig("worker", snap, { effort: "ultra" }, {}), ConfigError);
    assert.throws(() => resolveRoleConfig("worker", snap, {}, { DS_EFFORT: "extreme" }), ConfigError);
    assert.throws(() => resolveRoleConfig("worker", snap, {}, { DS_WORKER_EFFORT: "bogus" }), ConfigError);
    assert.equal(normalizeEffort("DS_EFFORT", ""), "");
    assert.equal(normalizeEffort("DS_EFFORT", " NONE "), "none");
    assert.throws(() => normalizeEffort("DS_EFFORT", "   "), ConfigError);
    assert.throws(() => normalizeEffort("DS_EFFORT", "high\r"), ConfigError);
    assert.equal(resolveRoleConfig("direct", snap, { effort: " NONE " }, { DS_EFFORT: "max" }).effort, "none");
    assert.throws(() => resolveRoleConfig("direct", snap, { effort: "   " }, { DS_EFFORT: "max" }), ConfigError);
    assert.throws(() => resolveRoleConfig("direct", snap, { variant: "   " }, { DS_EFFORT: "max" }), ConfigError);
    assert.throws(() => resolveRoleConfig("direct", snap, {}, { DS_EFFORT: "max", DS_DIRECT_EFFORT: "   " }), ConfigError);
    assert.throws(() => resolveRoleConfig("direct", snap, {}, { DS_EFFORT: "max", DS_DIRECT_EFFORT: "high\r" }), ConfigError);
  } finally {
    rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test("findDummyOrShortApiKeyReason flags short and placeholder keys without echoing secret value", () => {
  assert.equal(findDummyOrShortApiKeyReason(""), null);
  assert.equal(findDummyOrShortApiKeyReason("sk-real-looking-key-1234567890"), null);
  assert.equal(findDummyOrShortApiKeyReason("abcd1234"), null);

  for (const shortKey of ["q", "z9q", "x7k2m9p"]) {
    const reason = findDummyOrShortApiKeyReason(shortKey);
    assert.ok(reason !== null, shortKey);
    assert.match(reason, /shorter than 8 characters/);
    assert.ok(!reason.includes(shortKey), `reason must not echo short key ${shortKey}`);
  }

  for (const dummyKey of [
    "local", "LOCAL", "test", "none", "null", "dummy", "vllm", "ollama",
    "lmstudio", "lm-studio", "token", "apikey", "api-key", "secret",
    "changeme", "PLACEHOLDER", "not-needed", "no-key", "anything",
  ]) {
    const reason = findDummyOrShortApiKeyReason(dummyKey);
    assert.ok(reason !== null, dummyKey);
    assert.match(reason, /placeholder/);
    assert.ok(!reason.toLowerCase().includes(dummyKey.toLowerCase()) || dummyKey.toLowerCase() === "placeholder", dummyKey);
  }
});

test("parseAllowDotenv, resolveAllowDotenv, and shouldBlockProjectSecrets enforce tri-state policy", () => {
  assert.equal(parseAllowDotenv(""), "default");
  for (const v of ["1", "true", "TRUE", "yes", "on", " 1 "]) {
    assert.equal(parseAllowDotenv(v), "allow", v);
  }
  for (const v of ["0", "false", "FALSE", "no", "off", " 0 "]) {
    assert.equal(parseAllowDotenv(v), "block", v);
  }
  for (const bad of ["maybe", "2", "   ", "1\r"]) {
    assert.throws(() => parseAllowDotenv(bad), ConfigError, bad);
  }

  assert.equal(shouldBlockProjectSecrets("default", false), true);
  assert.equal(shouldBlockProjectSecrets("default", true), false);
  assert.equal(shouldBlockProjectSecrets("allow", false), false);
  assert.equal(shouldBlockProjectSecrets("allow", true), false);
  assert.equal(shouldBlockProjectSecrets("block", false), true);
  assert.equal(shouldBlockProjectSecrets("block", true), true);

  const cfg = makeTempCfg("DS_ALLOW_DOTENV=0\n");
  try {
    const snap = readConfigSnapshot(cfg.file);
    assert.equal(resolveAllowDotenv(snap, false, {}), "block");
    assert.equal(resolveAllowDotenv(snap, true, {}), "allow");
    assert.equal(resolveAllowDotenv(snap, false, { DS_ALLOW_DOTENV: "1" }), "allow");
    assert.throws(() => resolveAllowDotenv(snap, false, { DS_ALLOW_DOTENV: "bogus" }), ConfigError);
  } finally {
    rmSync(cfg.dir, { recursive: true, force: true });
  }
});
