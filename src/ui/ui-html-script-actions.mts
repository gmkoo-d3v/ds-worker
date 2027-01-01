export const UI_HTML_SCRIPT_ACTIONS = `function renderPresets() {
  const grid = $("preset-grid");
  grid.innerHTML = "";
  if (ACTIVE_ROLE !== "default") {
    const ib = document.createElement("button");
    ib.dataset.preset = "inherit";
    ib.className = "preset" + (ACTIVE_PRESET === "inherit" ? " active" : "");
    const title = document.createElement("div");
    title.textContent = t("preset.inheritTitle");
    const sub = document.createElement("small");
    sub.textContent = STATE?.profiles?.default?.endpoint || t("preset.inheritSub");
    ib.appendChild(title); ib.appendChild(sub);
    ib.addEventListener("click", () => {
      PROBE_SEQ += 1;
      clearProviderDefaults();
      ACTIVE_PRESET = "inherit";
      renderPresets();
      $("local-ep-box").classList.add("hidden");
      $("url-ep-box").classList.add("hidden");
      LOCAL_EP_BASE = parseLocalBase("");
      $("ep-url").value = "";
      $("auth-mode").value = "inherit";
      $("auth-env").value = "";
      $("auth-direct").value = "";
      $("wire").value = compatibleWire(inheritedWire()) === inheritedWire() ? "" : "chat";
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
    title.textContent = p.id === "custom"
      ? t("preset.customOpenAiTitle")
      : (p.id === "custom-anthropic" ? t("preset.customAnthropicTitle") : p.label.split(" (")[0]);
    const sub = document.createElement("small");
    sub.textContent = p.kind === "local"
      ? t("preset.localSub")
      : (p.id === "custom-anthropic" ? t("preset.customAnthropicSub") : (p.id === "custom" ? t("preset.customOpenAiSub") : p.endpoint));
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
      if (!isLocal) {
        if (p.endpoint) {
          $("ep-url").value = p.endpoint;
        } else if (p.kind === "custom" && prevPreset !== p.id) {
          const curUrl = $("ep-url").value.trim();
          const isPrevHostedUrl = (STATE.presets || []).some((x) => x.kind === "hosted" && x.endpoint === curUrl);
          if (isPrevHostedUrl) $("ep-url").value = "";
        }
        $("ep-url").placeholder = p.id === "custom-anthropic"
          ? "https://api.anthropic.com/v1"
          : (p.id === "custom" ? "https://api.openai.com/v1" : (p.endpoint || "https://api.fireworks.ai/inference/v1"));
      }
      if (isLocal) {
        $("ep-url").value = "";
        if (prevPreset !== p.id) {
          const prof = STATE.profiles[ACTIVE_ROLE] || {};
          LOCAL_EP_BASE = parseLocalBase(prof.endpoint || "");
          $("local-host").value = LOCAL_EP_BASE.host;
          $("local-port").value = LOCAL_EP_BASE.port;
          $("local-port").placeholder = LOCAL_EP_BASE.implicitPort ? t("ph.portDefault", { port: LOCAL_EP_BASE.defaultPort }) : "8000";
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
          if (p.envVars && p.envVars.length > 0) {
            $("auth-mode").value = "env";
            $("auth-env").value = det || p.envVars[0] || "";
          } else {
            $("auth-mode").value = "none";
            $("auth-env").value = "";
          }
        }
        if (p.defaultEffort && !$("effort").value) $("effort").value = p.defaultEffort;
      }
      if (prevPreset !== p.id) {
        $("auth-direct").value = "";
        clearProviderDefaults();
        const wire = compatibleWire(p.defaultWire || "chat");
        $("wire").value = wire === "chat" && inheritedWire() === "chat" ? "" : wire;
        if (ACTIVE_ROLE === "default" && !$("ctx-window").value) {
          $("ctx-window").value = autoContext = String(p.defaultContextWindow || 131072);
        }
        $("ctx-window").placeholder = String(p.defaultContextWindow || 131072);
      }
      if (p.defaultModel && !$("model-id").value) $("model-id").value = autoModel = p.defaultModel;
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
      $("model-id").value = autoModel = m;
      if (ctx) $("ctx-window").value = autoContext = String(ctx);
      else if ($("ctx-window").value === autoContext) $("ctx-window").value = autoContext = "";
      toast(t("toast.selected", { model: m }));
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
      title: t("connect.coreTitle"),
      note: t("connect.coreNote"),
      badgeText: t("connect.badgeCore"),
      badgeClass: "badge core",
      items: allTools.filter((t) => t.tier !== "extra"),
    },
    {
      title: t("connect.optTitle"),
      note: t("connect.optNote"),
      badgeText: t("connect.badgeOpt"),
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
    note.textContent = group.note;
    header.appendChild(heading); header.appendChild(note);
    el.appendChild(header);
    for (const tool of group.items) {
      const card = document.createElement("div"); card.className = "tool-card";
      const left = document.createElement("div");
      const title = document.createElement("div");
      title.className = "row";
      const strong = document.createElement("strong"); strong.textContent = tool.label;
      const tierBadge = document.createElement("span");
      tierBadge.className = group.badgeClass;
      tierBadge.textContent = group.badgeText;
      const badge = document.createElement("span");
      badge.className = "badge " + (tool.status === "linked" ? "ok" : (tool.status === "not linked" ? "" : "warn"));
      badge.textContent = tool.status === "linked" ? t("connect.statusLinked") : (tool.status === "not linked" ? t("connect.statusNotLinked") : tool.status);
      title.appendChild(strong); title.appendChild(tierBadge); title.appendChild(badge);
      const p = document.createElement("div"); p.className = "tool-path"; p.textContent = tool.path;
      left.appendChild(title); left.appendChild(p);
      const right = document.createElement("div");
      const btn = document.createElement("button");
      btn.className = tool.status === "linked" ? "btn danger" : "btn";
      btn.textContent = tool.status === "linked" ? t("connect.btnDisconnect") : t("connect.btnConnect");
      btn.addEventListener("click", async () => {
        try {
          const res = await api("/api/connect", { method: "POST", body: { tools: [tool.id], unlink: tool.status === "linked" } });
          STATE.tools = res.tools;
          renderTools();
          toast(res.messages.join(" | ") || t("toast.updated"));
        } catch (e) { toast(e.message, true); }
      });
      right.appendChild(btn);
      card.appendChild(left); card.appendChild(right);
      el.appendChild(card);
    }
  }
}

function runtimeDefaults() {
  const d = STATE?.runtimeDefaults || {};
  return {
    idleTimeout: d.idleTimeout || "1200",
    maxRuntime: d.maxRuntime || "3600",
    stateDir: d.stateDir || "~/.local/state/ds-worker",
    sandbox: d.sandbox,
    verifyNetwork: d.verifyNetwork || "none",
  };
}

function updateRuntimeBadges() {
  const r = STATE?.runtime || {};
  const setBadge = (id, isCustom) => {
    const el = $(id);
    if (!el) return;
    el.textContent = isCustom ? t("rt.badgeCustom") : t("rt.badgeDefault");
    el.className = isCustom ? "badge ok" : "badge";
  };
  setBadge("rt-badge-idle", Boolean(r.idleTimeout));
  setBadge("rt-badge-max", Boolean(r.maxRuntime));
  setBadge("rt-badge-state", Boolean(r.stateDir));
}

function updateRuntimeTrustBadges() {
  const dis = !STATE.isTrustedHome;
  const label = dis ? t("rt.trustLocked") : t("rt.trustHome");
  const tip = dis ? t("rt.trustLockedTip") : t("rt.trustHomeTip");
  const sbBadge = $("trust-badge-sb");
  const netBadge = $("trust-badge-net");
  sbBadge.textContent = label;
  netBadge.textContent = label;
  sbBadge.title = tip;
  netBadge.title = tip;
}

function renderRuntime() {
  const r = STATE.runtime || {};
  const d = runtimeDefaults();
  $("rt-idle").value = r.idleTimeout || d.idleTimeout;
  $("rt-idle").placeholder = d.idleTimeout;
  $("rt-max").value = r.maxRuntime || d.maxRuntime;
  $("rt-max").placeholder = d.maxRuntime;
  $("rt-state").value = r.stateDir || d.stateDir;
  $("rt-state").placeholder = d.stateDir;
  updateRuntimeBadges();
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
    invalidOpt.textContent = t("rt.dotenvInvalidOpt", { val: rawDotenv });
    dotenvSel.appendChild(invalidOpt);
    dotenvSel.value = "__invalid__";
    if (dotenvWarn) dotenvWarn.textContent = t("rt.dotenvInvalid");
  }
  const dis = !STATE.isTrustedHome;
  $("rt-sandbox").disabled = dis;
  $("rt-net").disabled = dis;
  updateRuntimeTrustBadges();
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

function currentProbeWire() {
  return $("wire").value || inheritedWire();
}

function renderRolePills() {
  const pills = $("role-pills");
  pills.innerHTML = "";
  for (const r of ["default", "explorer", "reviewer", "worker", "critic", "direct"]) {
    const b = document.createElement("button");
    b.className = "pill" + (r === ACTIVE_ROLE ? " active" : "");
    b.dataset.role = r;
    b.textContent = r === "default" ? t("role.default") : r;
    b.addEventListener("click", () => { ACTIVE_ROLE = r; renderRoleForm(); });
    pills.appendChild(b);
  }
}

function refreshDynamicI18n() {
  if (!STATE) return;
  $("cfg-meta").textContent = STATE.configPath + " " + (STATE.isTrustedHome ? t("header.trusted") : t("header.redirected"));
  renderConfigError();
  renderRolePills();
  renderPresets();
  updateEndpointPreview();
  updateAuthUI();
  updateWireOptions();
  renderModelsHint();
  renderTools();
  if (currentPreset()?.kind === "local") {
    $("local-port").placeholder = LOCAL_EP_BASE.implicitPort ? t("ph.portDefault", { port: LOCAL_EP_BASE.defaultPort }) : "8000";
  }
  if (!DOC_HAS_OUTPUT) $("doc-out").textContent = t("doc.idle");
  updateRuntimeBadges();
  updateRuntimeTrustBadges();
  const rawDotenv = STATE.runtime?.allowDotenv == null ? "" : String(STATE.runtime.allowDotenv);
  const invalidOpt = $("rt-dotenv").querySelector('option[value="__invalid__"]');
  if (invalidOpt) {
    invalidOpt.textContent = t("rt.dotenvInvalidOpt", { val: rawDotenv });
    const dotenvWarn = $("rt-dotenv-warn");
    if (dotenvWarn) dotenvWarn.textContent = t("rt.dotenvInvalid");
  }
}

async function loadState() {
  STATE = await api("/api/state");
  applyI18n();
  $("cfg-meta").textContent = STATE.configPath + " " + (STATE.isTrustedHome ? t("header.trusted") : t("header.redirected"));
  renderConfigError();
  renderRolePills();
  renderRoleForm();
  renderTools();
  renderRuntime();
  if (!DOC_HAS_OUTPUT) $("doc-out").textContent = t("doc.idle");
}

$("local-host").addEventListener("input", () => { PROBE_SEQ += 1; updateEndpointPreview(); });
$("local-port").addEventListener("input", () => { PROBE_SEQ += 1; updateEndpointPreview(); });
$("ep-url").addEventListener("input", () => { PROBE_SEQ += 1; updateEndpointPreview(); });
$("auth-mode").addEventListener("change", () => { PROBE_SEQ += 1; updateAuthUI(); });
$("auth-env").addEventListener("input", () => { PROBE_SEQ += 1; });
$("auth-direct").addEventListener("input", () => { PROBE_SEQ += 1; });
$("wire").addEventListener("change", () => { PROBE_SEQ += 1; });
$("model-filter").addEventListener("input", renderModels);

$("btn-probe").addEventListener("click", async () => {
  const seq = ++PROBE_SEQ;
  const reqRole = ACTIVE_ROLE;
  const reqPreset = ACTIVE_PRESET;
  const reqEndpoint = currentProbeEndpoint();
  if (!reqEndpoint) {
    toast(t("toast.epRequired"), true);
    return;
  }
  const reqAuth = currentAuthSnapshot();
  const reqWire = currentProbeWire();
  const isStale = () => {
    if (seq !== PROBE_SEQ) return true;
    if (ACTIVE_ROLE !== reqRole || ACTIVE_PRESET !== reqPreset) return true;
    if (currentProbeEndpoint() !== reqEndpoint) return true;
    if (currentProbeWire() !== reqWire) return true;
    const curAuth = currentAuthSnapshot();
    return curAuth.mode !== reqAuth.mode || curAuth.env !== reqAuth.env || curAuth.direct !== reqAuth.direct;
  };
  try {
    const res = await api("/api/probe", {
      method: "POST",
      body: {
        endpoint: reqEndpoint,
        role: reqRole,
        wire: reqWire,
        apiKeyEnv: reqAuth.env,
        directApiKey: reqAuth.direct,
        useStoredKey: reqAuth.mode === "keep",
        inheritAuth: reqAuth.mode === "inherit",
      },
    });
    if (isStale()) return;
    if (!res.ok) {
      const isLocalPreset = currentPreset()?.kind === "local";
      const missingKeyStatus = res.status === 401 || res.status === 403 || (!isLocalPreset && res.status === 404);
      if (res.hasApiKey === false && missingKeyStatus) {
        const envHint = reqAuth.env || currentPreset()?.envVars?.[0] || "API_KEY";
        throw new Error(t("toast.probeNeedsKey", { status: res.status, env: envHint }));
      }
      throw new Error(res.error || t("toast.probeFailed"));
    }
    const p = currentPreset();
    const quick = p?.quickModels || [];
    const live = Array.isArray(res.models) ? res.models : [];
    const lead = quick[0] === "auto" && live.length > 0 ? ["auto"] : [];
    PROBED_MODELS = [...new Set([...lead, ...live, ...quick])];
    setProbedContexts(res.modelContexts, p?.quickModelContexts);
    MODELS_HINT_STATE = { kind: "live", count: live.length };
    renderModelsHint();
    $("models-wrap").classList.remove("hidden");
    renderModels();
    const suffix = res.warning ? " — " + res.warning : (res.source ? " (" + res.source + ")" : "");
    toast(t("toast.fetched", { count: live.length }) + suffix);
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
    toast(t("toast.saved") + (res.cleared?.length ? " (" + res.cleared.join("; ") + ")" : ""));
  } catch (e) { toast(e.message, true); }
});

$("btn-connect-all").addEventListener("click", async () => {
  try {
    const res = await api("/api/connect", { method: "POST", body: { tools: "all", unlink: false } });
    STATE.tools = res.tools;
    renderTools();
    toast(t("toast.connectedAll"));
  } catch (e) { toast(e.message, true); }
});

document.querySelectorAll("[data-doc]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    DOC_HAS_OUTPUT = true;
    $("doc-out").textContent = t("doc.running");
    try {
      const res = await api("/api/doctor", { method: "POST", body: { mode: btn.dataset.doc } });
      $("doc-out").textContent = res.output || t("doc.noOutput");
    } catch (e) { $("doc-out").textContent = t("doc.errorPrefix") + e.message; }
  });
});

$("btn-save-rt").addEventListener("click", async () => {
  try {
    const d = runtimeDefaults();
    const resolveRuntimeText = (rawVal, defVal) => {
      const trimmed = rawVal.trim();
      if (trimmed === "" || trimmed === defVal) return "";
      return trimmed;
    };
    const body = {
      role: "default",
      idleTimeout: resolveRuntimeText($("rt-idle").value, d.idleTimeout),
      maxRuntime: resolveRuntimeText($("rt-max").value, d.maxRuntime),
      stateDir: resolveRuntimeText($("rt-state").value, d.stateDir),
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
    toast(t("toast.savedRt"));
  } catch (e) { toast(e.message, true); }
});

$("btn-reset-rt").addEventListener("click", async () => {
  try {
    const body = {
      role: "default",
      idleTimeout: "",
      maxRuntime: "",
      stateDir: "",
      allowDotenv: "",
    };
    if (STATE.isTrustedHome) {
      body.sandbox = "";
      body.verifyNetwork = "";
    }
    const res = await api("/api/save", { method: "POST", body });
    STATE = res.state;
    renderConfigError();
    renderRuntime();
    toast(t("toast.resetRt"));
  } catch (e) { toast(e.message, true); }
});

$("btn-shutdown").addEventListener("click", async () => {
  try { await api("/api/shutdown", { method: "POST" }); } catch {}
  if (typeof document.body.replaceChildren === "function") {
    const msg = document.createElement("div");
    msg.style.padding = "40px";
    msg.style.fontFamily = "sans-serif";
    msg.style.color = "#e6ecf5";
    msg.textContent = t("stopped.msg");
    document.body.replaceChildren(msg);
  } else {
    document.body.innerHTML = "<div style='padding:40px;font-family:sans-serif;color:#e6ecf5'>" + t("stopped.msg") + "</div>";
  }
});

loadState().catch((e) => toast(e.message, true));`;
