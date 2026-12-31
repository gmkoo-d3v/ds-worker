export function renderHtml(csrfToken: string): string {
  const safeCsrf = csrfToken.replace(/[^a-f0-9]/gi, "");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ds-worker v3 — Local Control Center</title>
<style>
  :root {
    --bg: #0c0f14; --panel: #141923; --panel-2: #1b2230; --border: #2a3346;
    --text: #e6ecf5; --muted: #8b9bb4; --accent: #4f8cff; --accent-h: #6ba0ff;
    --ok: #2ecc71; --warn: #f1c40f; --err: #ff6b6b; --radius: 10px;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--bg); color: var(--text); line-height: 1.45; }
  .wrap { max-width: 980px; margin: 0 auto; padding: 24px 20px 64px; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 20px; flex-wrap: wrap; }
  h1 { margin: 0; font-size: 20px; letter-spacing: -0.02em; display: flex; align-items: center; gap: 10px; }
  .badge { font-size: 11px; padding: 3px 8px; border-radius: 999px; background: var(--panel-2); border: 1px solid var(--border); color: var(--muted); }
  .badge.ok { color: var(--ok); border-color: rgba(46,204,113,.4); }
  .badge.warn { color: var(--warn); border-color: rgba(241,196,15,.4); }
  .badge.err { color: var(--err); border-color: rgba(255,107,107,.4); }
  .badge.core { color: var(--accent-h); border-color: rgba(79,140,255,.45); background: rgba(79,140,255,.12); }
  .tool-group-title { font-size: 12px; font-weight: 600; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; margin: 14px 0 8px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .tool-group-title:first-child { margin-top: 0; }
  .tabs { display: flex; gap: 6px; border-bottom: 1px solid var(--border); margin-bottom: 18px; }
  .tab { background: none; border: none; color: var(--muted); padding: 10px 14px; cursor: pointer;
    border-bottom: 2px solid transparent; font-size: 14px; font-weight: 500; }
  .tab.active { color: var(--text); border-bottom-color: var(--accent); }
  .panel { background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius); padding: 18px; margin-bottom: 14px; }
  .pills { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 14px; }
  .pill { background: var(--panel-2); border: 1px solid var(--border); color: var(--muted);
    padding: 6px 12px; border-radius: 999px; cursor: pointer; font-size: 13px; }
  .pill.active { background: rgba(79,140,255,.16); border-color: var(--accent); color: var(--text); }
  .presets { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 8px; margin-bottom: 16px; }
  .preset { background: var(--panel-2); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px;
    cursor: pointer; text-align: left; color: var(--text); transition: border-color .15s; }
  .preset:hover { border-color: var(--accent); }
  .preset.active { border-color: var(--accent); background: rgba(79,140,255,.14); }
  .preset small { display: block; color: var(--muted); font-size: 11px; margin-top: 3px; word-break: break-all; }
  .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  @media (max-width: 680px) { .grid { grid-template-columns: 1fr; } }
  label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 4px; }
  input, select { width: 100%; background: var(--bg); border: 1px solid var(--border); color: var(--text);
    border-radius: 7px; padding: 8px 10px; font-size: 13px; }
  input:focus, select:focus { outline: none; border-color: var(--accent); }
  button.btn { background: var(--accent); color: #fff; border: none; border-radius: 7px; padding: 8px 14px;
    font-size: 13px; font-weight: 500; cursor: pointer; }
  button.btn:hover { background: var(--accent-h); }
  button.btn.sec { background: var(--panel-2); color: var(--text); border: 1px solid var(--border); }
  button.btn.danger { background: rgba(255,107,107,.15); color: var(--err); border: 1px solid rgba(255,107,107,.4); }
  button.btn:disabled { opacity: .45; cursor: not-allowed; }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .models { max-height: 220px; overflow: auto; border: 1px solid var(--border); border-radius: 7px; background: var(--bg); margin-top: 8px; }
  .model-item { display: flex; justify-content: space-between; align-items: center; padding: 7px 10px;
    border-bottom: 1px solid rgba(42,51,70,.5); cursor: pointer; font-size: 13px; }
  .model-item:hover { background: var(--panel-2); }
  .model-item:last-child { border-bottom: none; }
  .tool-card { display: flex; justify-content: space-between; align-items: center; gap: 12px;
    padding: 12px 14px; border: 1px solid var(--border); border-radius: 8px; background: var(--panel-2); margin-bottom: 8px; flex-wrap: wrap; }
  .tool-path { font-size: 11px; color: var(--muted); font-family: ui-monospace, SFMono-Regular, monospace; word-break: break-all; }
  pre.out { background: #07090d; border: 1px solid var(--border); border-radius: 8px; padding: 12px;
    font-size: 12px; overflow: auto; max-height: 400px; white-space: pre-wrap; margin: 12px 0 0; }
  .toast { position: fixed; right: 20px; bottom: 20px; background: var(--panel-2); border: 1px solid var(--border);
    padding: 10px 16px; border-radius: 8px; font-size: 13px; display: none; z-index: 99; max-width: 420px; }
  .banner-err { background: rgba(255,107,107,.14); border: 1px solid rgba(255,107,107,.5); color: var(--err);
    border-radius: var(--radius); padding: 12px 14px; margin-bottom: 14px; font-size: 13px; }
  .hidden { display: none !important; }
  .mt { margin-top: 14px; }
  .muted { color: var(--muted); font-size: 12px; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>ds-worker v3 <span class="badge">Local UI (127.0.0.1)</span></h1>
      <div class="muted" id="cfg-meta">Loading...</div>
    </div>
    <button class="btn danger" id="btn-shutdown">Shutdown UI</button>
  </header>

  <div class="banner-err hidden" id="cfg-error-banner" role="alert"></div>

  <nav class="tabs">
    <button class="tab active" data-tab="setup">Setup &amp; Roles</button>
    <button class="tab" data-tab="connect">Connect Tools</button>
    <button class="tab" data-tab="doctor">Doctor</button>
    <button class="tab" data-tab="runtime">Sandbox &amp; Runtime</button>
  </nav>

  <section id="tab-setup">
    <div class="panel">
      <div class="pills" id="role-pills"></div>
      <div class="presets" id="preset-grid"></div>

      <div id="local-ep-box" class="grid hidden">
        <div>
          <label>Host / IP (or full URL)</label>
          <input id="local-host" placeholder="127.0.0.1">
        </div>
        <div>
          <label>Port</label>
          <input id="local-port" placeholder="8000">
        </div>
      </div>
      <div id="url-ep-box">
        <label>Endpoint Base URL</label>
        <input id="ep-url" placeholder="https://api.fireworks.ai/inference/v1">
      </div>
      <div class="muted mt" id="ep-preview"></div>

      <div id="auth-box" class="panel mt" style="background:var(--bg); margin-bottom:0;">
        <div class="row" style="justify-content:space-between;">
          <strong style="font-size:13px;">Authentication</strong>
          <span id="env-badge" class="badge hidden"></span>
        </div>
        <div class="grid mt">
          <div>
            <label>Auth Mode</label>
            <select id="auth-mode">
              <option value="inherit">(inherit from Default)</option>
              <option value="env">Environment variable name (recommended)</option>
              <option value="direct">Direct API key (saved 0600, hidden)</option>
              <option value="keep">Keep existing saved key</option>
              <option value="none">No API key</option>
            </select>
          </div>
          <div id="auth-env-wrap">
            <label>Env Variable Name</label>
            <input id="auth-env" placeholder="FIREWORKS_API_KEY">
          </div>
          <div id="auth-direct-wrap" class="hidden">
            <label>API Key (never shown again)</label>
            <input id="auth-direct" type="password" autocomplete="off" placeholder="Enter API key...">
          </div>
        </div>
      </div>

      <div class="mt">
        <div class="row">
          <div style="flex:1; min-width:220px;">
            <label>Model ID</label>
            <input id="model-id" placeholder="auto">
          </div>
          <div style="padding-top:18px;">
            <button class="btn sec" id="btn-probe">Fetch /models</button>
          </div>
        </div>
        <div class="mt hidden" id="models-wrap">
          <input id="model-filter" placeholder="Filter models...">
          <div class="models" id="models-list"></div>
        </div>
      </div>

      <div class="grid mt">
        <div>
          <label>Effort</label>
          <select id="effort">
            <option value="">(inherit)</option>
            <option value="none">none</option>
            <option value="minimal">minimal</option>
            <option value="low">low</option>
            <option value="medium">medium</option>
            <option value="high">high</option>
            <option value="xhigh">xhigh</option>
            <option value="max">max</option>
            <option value="off">off</option>
          </select>
        </div>
        <div>
          <label>Context Window</label>
          <input id="ctx-window" placeholder="131072">
        </div>
        <div id="wire-wrap">
          <label>Wire Protocol</label>
          <select id="wire">
            <option value="">(inherit / chat)</option>
            <option value="chat">chat</option>
            <option value="responses">responses (critic / direct only)</option>
          </select>
        </div>
      </div>

      <div class="row mt" style="justify-content:flex-end;">
        <button class="btn" id="btn-save-role">Save Settings</button>
      </div>
    </div>
  </section>

  <section id="tab-connect" class="hidden">
    <div class="panel">
      <div class="row" style="justify-content:space-between; margin-bottom:12px;">
        <strong>Connect ds-worker skill to coding agents</strong>
        <button class="btn sec" id="btn-connect-all">Connect All</button>
      </div>
      <div id="tools-list"></div>
      <p class="muted">Official <code>~/.pi</code> is never touched.</p>
    </div>
  </section>

  <section id="tab-doctor" class="hidden">
    <div class="panel">
      <div class="row">
        <button class="btn sec" data-doc="config">Check Config (--config)</button>
        <button class="btn sec" data-doc="offline">Check Sandbox &amp; Routing (--offline)</button>
        <button class="btn" data-doc="models">Check Endpoints (/models)</button>
      </div>
      <pre class="out" id="doc-out">Run a check above.</pre>
    </div>
  </section>

  <section id="tab-runtime" class="hidden">
    <div class="panel">
      <div class="grid">
        <div>
          <label>DS_IDLE_TIMEOUT (sec)</label>
          <input id="rt-idle" placeholder="1200">
        </div>
        <div>
          <label>DS_MAX_RUNTIME (sec)</label>
          <input id="rt-max" placeholder="3600">
        </div>
        <div>
          <label>DS_STATE_DIR</label>
          <input id="rt-state" placeholder="~/.local/state/ds-worker">
        </div>
        <div>
          <label>DS_WORKER_SANDBOX <span id="trust-badge-sb" class="badge"></span></label>
          <select id="rt-sandbox">
            <option value="">(platform default)</option>
            <option value="on">on</option>
            <option value="off">off (trusted home only)</option>
          </select>
        </div>
        <div>
          <label>DS_VERIFY_NETWORK <span id="trust-badge-net" class="badge"></span></label>
          <select id="rt-net">
            <option value="">(default: none)</option>
            <option value="none">none</option>
            <option value="loopback">loopback (trusted home only)</option>
          </select>
        </div>
        <div>
          <label>DS_ALLOW_DOTENV</label>
          <select id="rt-dotenv">
            <option value="">(default: block remote, allow loopback)</option>
            <option value="1">1 (allow everywhere)</option>
            <option value="0">0 (block everywhere)</option>
          </select>
          <div id="rt-dotenv-warn" class="muted" style="margin-top:4px;"></div>
        </div>
      </div>
      <div class="row mt" style="justify-content:flex-end;">
        <button class="btn" id="btn-save-rt">Save Runtime Settings</button>
      </div>
    </div>
  </section>
</div>
<div class="toast" id="toast"></div>

<script>
const CSRF = "${safeCsrf}";
let STATE = null;
let ACTIVE_ROLE = "default";
let ACTIVE_PRESET = "local";
let PROBE_SEQ = 0;
let PROBED_MODELS = [];
let PROBED_CTX = Object.create(null);
let LOCAL_EP_BASE = {
  raw: "",
  protocol: "http:",
  host: "127.0.0.1",
  port: "8000",
  defaultPort: "80",
  implicitPort: false,
  pathAndQuery: "/v1",
};

function formatLocalHost(h) {
  return h.includes(":") && !h.startsWith("[") ? "[" + h + "]" : h;
}

function isLocalEndpointUrl(ep) {
  if (!ep || typeof ep !== "string") return false;
  try {
    const u = new URL(ep);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (u.username || u.password) return false;
    const h = u.hostname.toLowerCase();
    if (h === "localhost" || h === "::1" || h === "[::1]") return true;
    if (h.endsWith(".local") && h.length > 6) return true;
    if (/^127(?:\\.(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)){3}$/.test(h)) return true;
    if (/^10(?:\\.(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)){3}$/.test(h)) return true;
    if (/^192\\.168(?:\\.(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)){2}$/.test(h)) return true;
    if (/^172\\.(?:1[6-9]|2\\d|3[01])(?:\\.(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)){2}$/.test(h)) return true;
    return false;
  } catch {
    return false;
  }
}

function parseLocalBase(rawEndpoint) {
  const fallback = {
    raw: "",
    protocol: "http:",
    host: "127.0.0.1",
    port: "8000",
    defaultPort: "80",
    implicitPort: false,
    pathAndQuery: "/v1",
  };
  if (!rawEndpoint || !isLocalEndpointUrl(rawEndpoint)) return fallback;
  const isHosted = (STATE?.presets || []).some((p) => p.kind === "hosted" && p.endpoint && p.endpoint === rawEndpoint);
  if (isHosted) return fallback;
  try {
    const u = new URL(rawEndpoint);
    if (u.protocol !== "http:" && u.protocol !== "https:") return fallback;
    if (u.username || u.password) return fallback;
    const defaultPort = u.protocol === "https:" ? "443" : "80";
    const implicitPort = u.port === "";
    return {
      raw: rawEndpoint,
      protocol: u.protocol,
      host: u.hostname || "127.0.0.1",
      port: implicitPort ? "" : u.port,
      defaultPort,
      implicitPort,
      pathAndQuery: (u.pathname || "/v1") + (u.search || ""),
    };
  } catch {
    return fallback;
  }
}

function setProbedContexts(primary, fallback) {
  const next = Object.create(null);
  for (const src of [fallback, primary]) {
    if (!src || typeof src !== "object") continue;
    for (const [k, v] of Object.entries(src)) {
      if (Number.isSafeInteger(v) && v > 0) next[k] = v;
    }
  }
  PROBED_CTX = next;
}

function applyPresetQuickModels(p) {
  const quick = Array.isArray(p?.quickModels) ? p.quickModels : [];
  if (quick.length > 0) {
    PROBED_MODELS = [...quick];
    setProbedContexts(p?.quickModelContexts, null);
    $("models-wrap").classList.remove("hidden");
    renderModels();
  } else {
    PROBED_MODELS = [];
    PROBED_CTX = Object.create(null);
    $("models-wrap").classList.add("hidden");
    renderModels();
  }
}

const $ = (id) => document.getElementById(id);
function toast(msg, isErr) {
  const el = $("toast");
  el.textContent = msg;
  el.style.borderColor = isErr ? "var(--err)" : "var(--ok)";
  el.style.display = "block";
  clearTimeout(window._t);
  window._t = setTimeout(() => { el.style.display = "none"; }, msg.length > 80 ? 5500 : 3500);
}
async function api(path, opts) {
  const res = await fetch(path, {
    method: opts?.method || "GET",
    headers: { "X-DS-Token": CSRF, ...(opts?.body ? { "Content-Type": "application/json" } : {}) },
    body: opts?.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
  return data;
}

document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    ["setup", "connect", "doctor", "runtime"].forEach((t) => {
      $("tab-" + t).classList.toggle("hidden", t !== btn.dataset.tab);
    });
  });
});

function currentPreset() {
  if (ACTIVE_PRESET === "inherit") return null;
  return (STATE?.presets || []).find((p) => p.id === ACTIVE_PRESET) || null;
}

function renderConfigError() {
  const banner = $("cfg-error-banner");
  if (STATE && STATE.configError) {
    banner.textContent = "Config error: " + STATE.configError;
    banner.classList.remove("hidden");
  } else {
    banner.textContent = "";
    banner.classList.add("hidden");
  }
}

function updateEndpointPreview() {
  if (ACTIVE_PRESET === "inherit") {
    const defEp = STATE?.profiles?.default?.endpoint || "";
    $("ep-preview").textContent = defEp
      ? "Endpoint: (inherit from Default: " + defEp + ")"
      : "Endpoint: (inherit from Default)";
    return;
  }
  const ep = computeEndpoint();
  $("ep-preview").textContent = ep ? "Endpoint: " + ep : "";
}

function updateAuthUI() {
  const mode = $("auth-mode").value;
  $("auth-env-wrap").classList.toggle("hidden", mode !== "env");
  $("auth-direct-wrap").classList.toggle("hidden", mode !== "direct");
  const p = currentPreset();
  const badge = $("env-badge");
  const detected = (p?.envVars || []).find((v) => STATE.detectedEnvVars[v]);
  if (detected) {
    badge.textContent = "Detected in env: " + detected;
    badge.className = "badge ok";
  } else {
    badge.className = "badge hidden";
  }
}

function renderRoleForm() {
  PROBE_SEQ += 1;
  const prof = STATE.profiles[ACTIVE_ROLE] || {};
  document.querySelectorAll("#role-pills .pill").forEach((el) => {
    el.classList.toggle("active", el.dataset.role === ACTIVE_ROLE);
  });
  // Match preset by endpoint (or explicit inherit for non-default roles without an endpoint override)
  const matched = (STATE.presets || []).find((p) => p.endpoint && p.endpoint === prof.endpoint);
  if (ACTIVE_ROLE !== "default" && !prof.endpoint) ACTIVE_PRESET = "inherit";
  else if (matched) ACTIVE_PRESET = matched.id;
  else if (prof.endpoint && isLocalEndpointUrl(prof.endpoint)) ACTIVE_PRESET = "local";
  else if (!prof.endpoint) ACTIVE_PRESET = "local";
  else ACTIVE_PRESET = "custom";

  renderPresets();
  const p = currentPreset();
  const isInherit = ACTIVE_PRESET === "inherit";
  const isLocal = p && p.kind === "local";
  $("local-ep-box").classList.toggle("hidden", isInherit || !isLocal);
  $("url-ep-box").classList.toggle("hidden", isInherit || !!isLocal);
  $("auth-box").classList.remove("hidden");
  if (isInherit) {
    LOCAL_EP_BASE = parseLocalBase("");
    $("ep-url").value = "";
  } else if (isLocal) {
    LOCAL_EP_BASE = parseLocalBase(prof.endpoint || "");
    $("local-host").value = LOCAL_EP_BASE.host;
    $("local-port").value = LOCAL_EP_BASE.port;
    $("local-port").placeholder = LOCAL_EP_BASE.implicitPort ? (LOCAL_EP_BASE.defaultPort + " (default)") : "8000";
  } else {
    LOCAL_EP_BASE = parseLocalBase("");
    $("ep-url").value = prof.endpoint || p?.endpoint || "";
  }
  const inheritAuthOpt = $("auth-mode").querySelector('option[value="inherit"]');
  if (inheritAuthOpt) {
    inheritAuthOpt.disabled = ACTIVE_ROLE === "default";
    inheritAuthOpt.hidden = ACTIVE_ROLE === "default";
  }
  if (prof.hasDirectKey) {
    $("auth-mode").value = "keep";
    $("auth-env").value = "";
  } else if (prof.apiKeyEnv) {
    $("auth-mode").value = "env";
    $("auth-env").value = prof.apiKeyEnv;
  } else if (ACTIVE_ROLE !== "default") {
    $("auth-mode").value = prof.hasExplicitNoAuth ? "none" : "inherit";
    $("auth-env").value = "";
  } else if (prof.hasExplicitNoAuth) {
    $("auth-mode").value = "none";
    $("auth-env").value = "";
  } else if (!isLocal) {
    $("auth-mode").value = "env";
    $("auth-env").value = p?.envVars?.[0] || "";
  } else {
    $("auth-mode").value = "none";
    $("auth-env").value = "";
  }
  $("auth-direct").value = "";
  $("model-id").value = prof.model || (ACTIVE_ROLE === "default" ? (p?.defaultModel || "") : "");
  $("effort").value = prof.effort || "";
  $("ctx-window").value = prof.contextWindow || (ACTIVE_ROLE === "default" ? String(p?.defaultContextWindow || 131072) : "");
  $("wire").value = prof.wire || "";
  const toolRolesHaveChat = ["explorer", "reviewer", "worker"].every((r) => STATE?.profiles?.[r]?.wire === "chat");
  const respOpt = $("wire").querySelector('option[value="responses"]');
  if (respOpt) {
    const allowResponses = ACTIVE_ROLE === "critic" || ACTIVE_ROLE === "direct" || (ACTIVE_ROLE === "default" && toolRolesHaveChat);
    respOpt.disabled = !allowResponses;
    respOpt.textContent = ACTIVE_ROLE === "default" && !toolRolesHaveChat
      ? "responses (requires chat override on explorer, reviewer, worker)"
      : "responses (critic / direct only)";
  }
  $("wire-wrap").classList.remove("hidden");
  applyPresetQuickModels(p);
  updateEndpointPreview();
  updateAuthUI();
}

function renderPresets() {
  const grid = $("preset-grid");
  grid.innerHTML = "";
  if (ACTIVE_ROLE !== "default") {
    const ib = document.createElement("button");
    ib.dataset.preset = "inherit";
    ib.className = "preset" + (ACTIVE_PRESET === "inherit" ? " active" : "");
    const title = document.createElement("div");
    title.textContent = "(inherit from Default)";
    const sub = document.createElement("small");
    sub.textContent = STATE?.profiles?.default?.endpoint || "Use Default profile endpoint";
    ib.appendChild(title); ib.appendChild(sub);
    ib.addEventListener("click", () => {
      PROBE_SEQ += 1;
      ACTIVE_PRESET = "inherit";
      renderPresets();
      $("local-ep-box").classList.add("hidden");
      $("url-ep-box").classList.add("hidden");
      LOCAL_EP_BASE = parseLocalBase("");
      $("ep-url").value = "";
      $("auth-mode").value = "inherit";
      $("auth-env").value = "";
      $("auth-direct").value = "";
      applyPresetQuickModels(null);
      updateEndpointPreview();
      updateAuthUI();
    });
    grid.appendChild(ib);
  }
  for (const p of STATE.presets || []) {
    const b = document.createElement("button");
    b.dataset.preset = p.id;
    b.className = "preset" + (p.id === ACTIVE_PRESET ? " active" : "");
    const title = document.createElement("div");
    title.textContent = p.label.split(" (")[0];
    const sub = document.createElement("small");
    sub.textContent = p.kind === "local" ? "vLLM / llama.cpp / Ollama / LM Studio" : (p.endpoint || "Custom URL");
    b.appendChild(title); b.appendChild(sub);
    b.addEventListener("click", () => {
      PROBE_SEQ += 1;
      const prevPreset = ACTIVE_PRESET;
      ACTIVE_PRESET = p.id;
      renderPresets();
      const isLocal = p.kind === "local";
      $("local-ep-box").classList.toggle("hidden", !isLocal);
      $("url-ep-box").classList.toggle("hidden", isLocal);
      $("auth-box").classList.remove("hidden");
      if (!isLocal && p.endpoint) $("ep-url").value = p.endpoint;
      if (isLocal) {
        if (prevPreset !== p.id) {
          const prof = STATE.profiles[ACTIVE_ROLE] || {};
          LOCAL_EP_BASE = parseLocalBase(prof.endpoint || "");
          $("local-host").value = LOCAL_EP_BASE.host;
          $("local-port").value = LOCAL_EP_BASE.port;
          $("local-port").placeholder = LOCAL_EP_BASE.implicitPort ? (LOCAL_EP_BASE.defaultPort + " (default)") : "8000";
          if (!LOCAL_EP_BASE.raw) {
            $("auth-mode").value = "none";
          } else if (prof.hasDirectKey) {
            $("auth-mode").value = "keep";
          } else if (prof.apiKeyEnv) {
            $("auth-mode").value = "env";
            $("auth-env").value = prof.apiKeyEnv;
          } else {
            $("auth-mode").value = "none";
          }
        }
        if (!$("effort").value) $("effort").value = "max";
      } else {
        const det = (p.envVars || []).find((v) => STATE.detectedEnvVars[v]);
        if (prevPreset !== p.id) {
          $("auth-mode").value = "env";
          $("auth-env").value = det || p.envVars?.[0] || "";
        }
        if (p.defaultEffort && !$("effort").value) $("effort").value = p.defaultEffort;
      }
      if (p.defaultModel && !$("model-id").value) $("model-id").value = p.defaultModel;
      applyPresetQuickModels(p);
      updateEndpointPreview();
      updateAuthUI();
    });
    grid.appendChild(b);
  }
}

function renderModels() {
  const kw = $("model-filter").value.trim().toLowerCase();
  const list = $("models-list");
  list.innerHTML = "";
  const items = kw ? PROBED_MODELS.filter((m) => m.toLowerCase().includes(kw)) : PROBED_MODELS;
  for (const m of items.slice(0, 100)) {
    const row = document.createElement("div");
    row.className = "model-item";
    const name = document.createElement("span"); name.textContent = m;
    const ctx = Object.hasOwn(PROBED_CTX, m) && Number.isSafeInteger(PROBED_CTX[m]) && PROBED_CTX[m] > 0 ? PROBED_CTX[m] : 0;
    const ctxEl = document.createElement("span"); ctxEl.className = "muted";
    ctxEl.textContent = ctx ? ctx + " ctx" : "";
    row.appendChild(name); row.appendChild(ctxEl);
    row.addEventListener("click", () => {
      $("model-id").value = m;
      if (ctx) $("ctx-window").value = String(ctx);
      toast("Selected " + m);
    });
    list.appendChild(row);
  }
}

function renderTools() {
  const el = $("tools-list");
  el.innerHTML = "";
  const allTools = STATE.tools || [];
  const groups = [
    {
      title: "Core (Big-3 default)",
      note: "Linked by default via ./install.sh",
      badgeText: "Core",
      badgeClass: "badge core",
      items: allTools.filter((t) => t.tier !== "extra"),
    },
    {
      title: "Optional",
      note: "Opt-in tools connected on demand",
      badgeText: "Optional",
      badgeClass: "badge",
      items: allTools.filter((t) => t.tier === "extra"),
    },
  ];
  for (const group of groups) {
    if (group.items.length === 0) continue;
    const header = document.createElement("div");
    header.className = "tool-group-title";
    const heading = document.createElement("span");
    heading.textContent = group.title;
    const note = document.createElement("span");
    note.className = "muted";
    note.style.textTransform = "none";
    note.style.fontWeight = "400";
    note.textContent = "— " + group.note;
    header.appendChild(heading); header.appendChild(note);
    el.appendChild(header);
    for (const t of group.items) {
      const card = document.createElement("div"); card.className = "tool-card";
      const left = document.createElement("div");
      const title = document.createElement("div");
      title.className = "row";
      const strong = document.createElement("strong"); strong.textContent = t.label;
      const tierBadge = document.createElement("span");
      tierBadge.className = group.badgeClass;
      tierBadge.textContent = group.badgeText;
      const badge = document.createElement("span");
      badge.className = "badge " + (t.status === "linked" ? "ok" : (t.status === "not linked" ? "" : "warn"));
      badge.textContent = t.status;
      title.appendChild(strong); title.appendChild(tierBadge); title.appendChild(badge);
      const p = document.createElement("div"); p.className = "tool-path"; p.textContent = t.path;
      left.appendChild(title); left.appendChild(p);
      const right = document.createElement("div");
      const btn = document.createElement("button");
      btn.className = t.status === "linked" ? "btn danger" : "btn";
      btn.textContent = t.status === "linked" ? "Disconnect" : "Connect";
      btn.addEventListener("click", async () => {
        try {
          const res = await api("/api/connect", { method: "POST", body: { tools: [t.id], unlink: t.status === "linked" } });
          STATE.tools = res.tools;
          renderTools();
          toast(res.messages.join(" | ") || "Updated");
        } catch (e) { toast(e.message, true); }
      });
      right.appendChild(btn);
      card.appendChild(left); card.appendChild(right);
      el.appendChild(card);
    }
  }
}

function renderRuntime() {
  const r = STATE.runtime || {};
  $("rt-idle").value = r.idleTimeout || "";
  $("rt-max").value = r.maxRuntime || "";
  $("rt-state").value = r.stateDir || "";
  $("rt-sandbox").value = r.sandbox || "";
  $("rt-net").value = r.verifyNetwork || "";
  const rawDotenv = r.allowDotenv == null ? "" : String(r.allowDotenv);
  const dotenvRaw = rawDotenv.trim().toLowerCase();
  const dotenvSel = $("rt-dotenv");
  const dotenvWarn = $("rt-dotenv-warn");
  const staleInvalid = dotenvSel.querySelector('option[value="__invalid__"]');
  if (staleInvalid) staleInvalid.remove();
  if (rawDotenv === "") {
    dotenvSel.value = "";
    if (dotenvWarn) dotenvWarn.textContent = "";
  } else if (["1", "true", "yes", "on"].includes(dotenvRaw)) {
    dotenvSel.value = "1";
    if (dotenvWarn) dotenvWarn.textContent = "";
  } else if (["0", "false", "no", "off"].includes(dotenvRaw)) {
    dotenvSel.value = "0";
    if (dotenvWarn) dotenvWarn.textContent = "";
  } else {
    const invalidOpt = document.createElement("option");
    invalidOpt.value = "__invalid__";
    invalidOpt.textContent = "(invalid: " + rawDotenv + " — unchanged)";
    dotenvSel.appendChild(invalidOpt);
    dotenvSel.value = "__invalid__";
    if (dotenvWarn) dotenvWarn.textContent = "Invalid DS_ALLOW_DOTENV value is preserved unless you explicitly change it.";
  }
  const dis = !STATE.isTrustedHome;
  $("rt-sandbox").disabled = dis;
  $("rt-net").disabled = dis;
  const label = dis ? "redirected (locked)" : "trusted home";
  $("trust-badge-sb").textContent = label;
  $("trust-badge-net").textContent = label;
}

function computeEndpoint() {
  if (ACTIVE_PRESET === "inherit") return "";
  const p = currentPreset();
  if (p && p.kind === "local") {
    const base = LOCAL_EP_BASE;
    const rawHost = $("local-host").value.trim();
    if (/^https?:\\/\\//i.test(rawHost)) return rawHost;
    const host = formatLocalHost(rawHost || base.host || "127.0.0.1");
    const port = $("local-port").value.trim();
    const baseHost = formatLocalHost(base.host || "127.0.0.1");
    if (
      base.raw
      && host.toLowerCase() === baseHost.toLowerCase()
      && (port === base.port || (base.implicitPort && port === base.defaultPort))
    ) {
      return base.raw;
    }
    if (port === "") {
      if (base.implicitPort) {
        return base.protocol + "//" + host + base.pathAndQuery;
      }
      const fallbackPort = base.port || "8000";
      return base.protocol + "//" + host + ":" + fallbackPort + base.pathAndQuery;
    }
    if (base.implicitPort && port === base.defaultPort) {
      return base.protocol + "//" + host + base.pathAndQuery;
    }
    return base.protocol + "//" + host + ":" + port + base.pathAndQuery;
  }
  return $("ep-url").value.trim();
}

function currentProbeEndpoint() {
  if (ACTIVE_PRESET === "inherit") {
    return STATE?.profiles?.default?.endpoint || "";
  }
  return computeEndpoint();
}

function currentAuthSnapshot() {
  const mode = $("auth-mode").value;
  return {
    mode,
    env: mode === "env" ? $("auth-env").value.trim() : "",
    direct: mode === "direct" ? $("auth-direct").value : "",
  };
}

async function loadState() {
  STATE = await api("/api/state");
  $("cfg-meta").textContent = STATE.configPath + (STATE.isTrustedHome ? " (trusted home)" : " (redirected)");
  renderConfigError();
  const pills = $("role-pills");
  pills.innerHTML = "";
  for (const r of ["default", "explorer", "reviewer", "worker", "critic", "direct"]) {
    const b = document.createElement("button");
    b.className = "pill" + (r === ACTIVE_ROLE ? " active" : "");
    b.dataset.role = r;
    b.textContent = r === "default" ? "Default (All)" : r;
    b.addEventListener("click", () => { ACTIVE_ROLE = r; renderRoleForm(); });
    pills.appendChild(b);
  }
  renderRoleForm();
  renderTools();
  renderRuntime();
}

$("local-host").addEventListener("input", () => { PROBE_SEQ += 1; updateEndpointPreview(); });
$("local-port").addEventListener("input", () => { PROBE_SEQ += 1; updateEndpointPreview(); });
$("ep-url").addEventListener("input", () => { PROBE_SEQ += 1; updateEndpointPreview(); });
$("auth-mode").addEventListener("change", () => { PROBE_SEQ += 1; updateAuthUI(); });
$("auth-env").addEventListener("input", () => { PROBE_SEQ += 1; });
$("auth-direct").addEventListener("input", () => { PROBE_SEQ += 1; });
$("model-filter").addEventListener("input", renderModels);

$("btn-probe").addEventListener("click", async () => {
  const seq = ++PROBE_SEQ;
  const reqRole = ACTIVE_ROLE;
  const reqPreset = ACTIVE_PRESET;
  const reqEndpoint = currentProbeEndpoint();
  const reqAuth = currentAuthSnapshot();
  const isStale = () => {
    if (seq !== PROBE_SEQ) return true;
    if (ACTIVE_ROLE !== reqRole || ACTIVE_PRESET !== reqPreset) return true;
    if (currentProbeEndpoint() !== reqEndpoint) return true;
    const curAuth = currentAuthSnapshot();
    return curAuth.mode !== reqAuth.mode || curAuth.env !== reqAuth.env || curAuth.direct !== reqAuth.direct;
  };
  try {
    const res = await api("/api/probe", {
      method: "POST",
      body: {
        endpoint: reqEndpoint,
        role: reqRole,
        apiKeyEnv: reqAuth.env,
        directApiKey: reqAuth.direct,
        useStoredKey: reqAuth.mode === "keep",
        inheritAuth: reqAuth.mode === "inherit",
      },
    });
    if (isStale()) return;
    if (!res.ok) throw new Error(res.error || "probe failed");
    const p = currentPreset();
    const quick = p?.quickModels || [];
    const live = Array.isArray(res.models) ? res.models : [];
    const lead = quick[0] === "auto" && live.length > 0 ? ["auto"] : [];
    PROBED_MODELS = [...new Set([...lead, ...live, ...quick])];
    setProbedContexts(res.modelContexts, p?.quickModelContexts);
    $("models-wrap").classList.remove("hidden");
    renderModels();
    const suffix = res.warning ? " — " + res.warning : (res.source ? " (" + res.source + ")" : "");
    toast("Fetched " + live.length + " model(s)" + suffix);
  } catch (e) {
    if (!isStale()) toast(e.message, true);
  }
});

$("btn-save-role").addEventListener("click", async () => {
  try {
    const res = await api("/api/save", {
      method: "POST",
      body: {
        role: ACTIVE_ROLE,
        preset: ACTIVE_PRESET,
        endpoint: computeEndpoint(),
        authMode: $("auth-mode").value,
        apiKeyEnv: $("auth-env").value.trim(),
        directApiKey: $("auth-direct").value,
        model: $("model-id").value.trim(),
        effort: $("effort").value,
        contextWindow: $("ctx-window").value.trim(),
        wire: $("wire").value,
      },
    });
    STATE = res.state;
    renderConfigError();
    renderRoleForm();
    toast("Saved settings" + (res.cleared?.length ? " (" + res.cleared.join("; ") + ")" : ""));
  } catch (e) { toast(e.message, true); }
});

$("btn-connect-all").addEventListener("click", async () => {
  try {
    const res = await api("/api/connect", { method: "POST", body: { tools: "all", unlink: false } });
    STATE.tools = res.tools;
    renderTools();
    toast("Connected all tools");
  } catch (e) { toast(e.message, true); }
});

document.querySelectorAll("[data-doc]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    $("doc-out").textContent = "Running...";
    try {
      const res = await api("/api/doctor", { method: "POST", body: { mode: btn.dataset.doc } });
      $("doc-out").textContent = res.output || "(no output)";
    } catch (e) { $("doc-out").textContent = "Error: " + e.message; }
  });
});

$("btn-save-rt").addEventListener("click", async () => {
  try {
    const body = {
      role: "default",
      idleTimeout: $("rt-idle").value.trim(),
      maxRuntime: $("rt-max").value.trim(),
      stateDir: $("rt-state").value.trim(),
    };
    if (STATE.isTrustedHome) {
      body.sandbox = $("rt-sandbox").value;
      body.verifyNetwork = $("rt-net").value;
    }
    const dotenvVal = $("rt-dotenv").value;
    if (dotenvVal !== "__invalid__") body.allowDotenv = dotenvVal;
    const res = await api("/api/save", { method: "POST", body });
    STATE = res.state;
    renderConfigError();
    renderRuntime();
    toast("Saved runtime settings");
  } catch (e) { toast(e.message, true); }
});

$("btn-shutdown").addEventListener("click", async () => {
  try { await api("/api/shutdown", { method: "POST" }); } catch {}
  document.body.innerHTML = "<div style='padding:40px;font-family:sans-serif;color:#e6ecf5'>ds-worker UI stopped. You may close this tab.</div>";
});

loadState().catch((e) => toast(e.message, true));
</script>
</body>
</html>`;
}
