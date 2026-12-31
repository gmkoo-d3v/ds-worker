export const UI_HTML_SCRIPT_ACTIONS = `function renderPresets() {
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

loadState().catch((e) => toast(e.message, true));`;
