export const UI_HTML_STYLE = `<style>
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
  .lang-switch { display: inline-flex; border: 1px solid var(--border); border-radius: 7px; overflow: hidden; background: var(--panel-2); }
  .lang-btn { background: none; border: none; color: var(--muted); padding: 7px 10px; font-size: 12px; font-weight: 600; cursor: pointer; }
  .lang-btn.active { background: rgba(79,140,255,.22); color: var(--text); }
  .hidden { display: none !important; }
  .mt { margin-top: 14px; }
  .muted { color: var(--muted); font-size: 12px; }
</style>`;

export const UI_HTML_BODY = `<body>
<div class="wrap">
  <header>
    <div>
      <h1>ds-worker v3 <span class="badge" data-i18n="header.badge">Local UI (127.0.0.1)</span></h1>
      <div class="muted" id="cfg-meta" data-i18n="header.loading">Loading...</div>
    </div>
    <div class="row">
      <div class="lang-switch" role="group" aria-label="Language">
        <button type="button" class="lang-btn active" data-lang="en">EN</button>
        <button type="button" class="lang-btn" data-lang="ko">한국어</button>
      </div>
      <button class="btn danger" id="btn-shutdown" data-i18n="btn.shutdown">Shutdown UI</button>
    </div>
  </header>

  <div class="banner-err hidden" id="cfg-error-banner" role="alert"></div>

  <nav class="tabs">
    <button class="tab active" data-tab="setup" data-i18n="tab.setup">Setup &amp; Roles</button>
    <button class="tab" data-tab="connect" data-i18n="tab.connect">Connect Tools</button>
    <button class="tab" data-tab="doctor" data-i18n="tab.doctor">Doctor</button>
    <button class="tab" data-tab="runtime" data-i18n="tab.runtime">Sandbox &amp; Runtime</button>
  </nav>

  <section id="tab-setup">
    <div class="panel">
      <div class="pills" id="role-pills"></div>
      <div class="presets" id="preset-grid"></div>

      <div id="local-ep-box" class="grid hidden">
        <div>
          <label data-i18n="label.localHost">Host / IP (or full URL)</label>
          <input id="local-host" placeholder="127.0.0.1">
        </div>
        <div>
          <label data-i18n="label.localPort">Port</label>
          <input id="local-port" placeholder="8000">
        </div>
      </div>
      <div id="url-ep-box">
        <label data-i18n="label.epUrl">Endpoint Base URL</label>
        <input id="ep-url" placeholder="https://api.fireworks.ai/inference/v1">
      </div>
      <div class="muted mt" id="ep-preview"></div>

      <div id="auth-box" class="panel mt" style="background:var(--bg); margin-bottom:0;">
        <div class="row" style="justify-content:space-between;">
          <strong style="font-size:13px;" data-i18n="label.auth">Authentication</strong>
          <span id="env-badge" class="badge hidden"></span>
        </div>
        <div class="grid mt">
          <div>
            <label data-i18n="label.authMode">Auth Mode</label>
            <select id="auth-mode">
              <option value="inherit">(inherit from Default)</option>
              <option value="env">Environment variable name (recommended)</option>
              <option value="direct">Direct API key (saved 0600, hidden)</option>
              <option value="keep">Keep existing saved key</option>
              <option value="none">No API key</option>
            </select>
          </div>
          <div id="auth-env-wrap">
            <label data-i18n="label.authEnv">Env Variable Name</label>
            <input id="auth-env" placeholder="API_KEY">
          </div>
          <div id="auth-direct-wrap" class="hidden">
            <label data-i18n="label.authDirect">API Key (never shown again)</label>
            <input id="auth-direct" type="password" autocomplete="off" placeholder="Enter API key..." data-i18n-placeholder="ph.authDirect">
          </div>
        </div>
      </div>

      <div class="mt">
        <div class="row">
          <div style="flex:1; min-width:220px;">
            <label data-i18n="label.modelId">Model ID</label>
            <input id="model-id" placeholder="auto">
          </div>
          <div style="padding-top:18px;">
            <button class="btn sec" id="btn-probe" data-i18n="btn.probe">Fetch /models</button>
          </div>
        </div>
        <div class="mt hidden" id="models-wrap">
          <div class="muted" id="models-hint" style="margin-bottom:4px;"></div>
          <input id="model-filter" placeholder="Filter models..." data-i18n-placeholder="ph.modelFilter">
          <div class="models" id="models-list"></div>
        </div>
      </div>

      <div class="grid mt">
        <div>
          <label data-i18n="label.effort">Effort</label>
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
          <label data-i18n="label.ctxWindow">Context Window</label>
          <input id="ctx-window" placeholder="131072">
        </div>
        <div id="wire-wrap">
          <label data-i18n="label.wire">Wire Protocol</label>
          <select id="wire">
            <option value="">(inherit / chat)</option>
            <option value="chat">chat</option>
            <option value="anthropic">anthropic (Anthropic Messages)</option>
            <option value="responses">responses (critic / direct only)</option>
          </select>
        </div>
      </div>

      <div class="row mt" style="justify-content:flex-end;">
        <button class="btn" id="btn-save-role" data-i18n="btn.saveRole">Save Settings</button>
      </div>
    </div>
  </section>

  <section id="tab-connect" class="hidden">
    <div class="panel">
      <div class="row" style="justify-content:space-between; margin-bottom:12px;">
        <strong data-i18n="connect.heading">Connect ds-worker skill to coding agents</strong>
        <button class="btn sec" id="btn-connect-all" data-i18n="connect.all">Connect All</button>
      </div>
      <div id="tools-list"></div>
      <p class="muted"><span data-i18n="connect.piNotePre">Official </span><code>~/.pi</code><span data-i18n="connect.piNotePost"> is never touched.</span></p>
    </div>
  </section>

  <section id="tab-doctor" class="hidden">
    <div class="panel">
      <div class="row">
        <button class="btn sec" data-doc="config" data-i18n="doc.config">Check Config (--config)</button>
        <button class="btn sec" data-doc="offline" data-i18n="doc.offline">Check Sandbox &amp; Routing (--offline)</button>
        <button class="btn" data-doc="models" data-i18n="doc.models">Check Endpoints (/models)</button>
      </div>
      <div class="muted mt" data-i18n="doc.savedNote">Checks run against the saved config file on disk. Save changes in Setup or Runtime first to inspect them here.</div>
      <pre class="out" id="doc-out">Run a check above.</pre>
    </div>
  </section>

  <section id="tab-runtime" class="hidden">
    <div class="panel">
      <div class="muted" style="margin-bottom:12px;" data-i18n="rt.intro">Defaults are pre-filled below. Edit any field and save, or reset to clear saved overrides.</div>
      <div class="grid">
        <div>
          <label><span data-i18n="rt.idle">Idle Timeout — DS_IDLE_TIMEOUT (sec)</span> <span id="rt-badge-idle" class="badge"></span></label>
          <input id="rt-idle" placeholder="1200">
          <div class="muted" style="margin-top:4px;" data-i18n="rt.desc.idle">Seconds without output before a worker run is stopped (0 disables).</div>
        </div>
        <div>
          <label><span data-i18n="rt.max">Max Runtime — DS_MAX_RUNTIME (sec)</span> <span id="rt-badge-max" class="badge"></span></label>
          <input id="rt-max" placeholder="3600">
          <div class="muted" style="margin-top:4px;" data-i18n="rt.desc.max">Hard wall-clock limit per run in seconds.</div>
        </div>
        <div>
          <label><span data-i18n="rt.state">State Directory — DS_STATE_DIR</span> <span id="rt-badge-state" class="badge"></span></label>
          <input id="rt-state" placeholder="~/.local/state/ds-worker">
          <div class="muted" style="margin-top:4px;" data-i18n="rt.desc.state">Directory for worker logs, patches, and lock files.</div>
        </div>
        <div>
          <label><span data-i18n="rt.sandbox">Worker Sandbox — DS_WORKER_SANDBOX</span> <span id="trust-badge-sb" class="badge"></span></label>
          <select id="rt-sandbox">
            <option value="">Default</option>
            <option value="on">on</option>
            <option value="off">off (trusted home only)</option>
          </select>
          <div class="muted" style="margin-top:4px;" data-i18n="rt.desc.sandbox">OS-level sandbox for worker commands (Seatbelt / bwrap).</div>
        </div>
        <div>
          <label><span data-i18n="rt.net">Verify Network — DS_VERIFY_NETWORK</span> <span id="trust-badge-net" class="badge"></span></label>
          <select id="rt-net">
            <option value="">Default (none — blocked)</option>
            <option value="none">none</option>
            <option value="loopback">loopback (trusted home only)</option>
          </select>
          <div class="muted" style="margin-top:4px;" data-i18n="rt.desc.net">Network access policy inside the verification sandbox.</div>
        </div>
        <div>
          <label data-i18n="rt.dotenv">Auto-load .env — DS_ALLOW_DOTENV</label>
          <select id="rt-dotenv">
            <option value="">Default (block remote, allow loopback)</option>
            <option value="1">1 (allow everywhere)</option>
            <option value="0">0 (block everywhere)</option>
          </select>
          <div class="muted" style="margin-top:4px;" data-i18n="rt.desc.dotenv">Whether .env files may be read during worker runs.</div>
          <div id="rt-dotenv-warn" class="muted" style="margin-top:4px;"></div>
        </div>
      </div>
      <div class="row mt" style="justify-content:flex-end;">
        <button class="btn sec" id="btn-reset-rt" data-i18n="btn.resetRt">Reset to Defaults</button>
        <button class="btn" id="btn-save-rt" data-i18n="btn.saveRt">Save Runtime Settings</button>
      </div>
    </div>
  </section>
</div>
<div class="toast" id="toast"></div>`;
