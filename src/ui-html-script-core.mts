export const UI_HTML_SCRIPT_CORE = `let STATE = null;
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
  \/\/ Match preset by endpoint (or explicit inherit for non-default roles without an endpoint override)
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
`;
