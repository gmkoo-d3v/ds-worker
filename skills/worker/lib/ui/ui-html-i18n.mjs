export const UI_HTML_SCRIPT_I18N = `const I18N = {
  en: {
    "page.title": "ds-worker v3 — Local Control Center",
    "header.badge": "Local UI (127.0.0.1)",
    "header.loading": "Loading...",
    "header.trusted": "(trusted home)",
    "header.redirected": "(redirected)",
    "btn.shutdown": "Shutdown UI",
    "tab.setup": "Setup & Roles",
    "tab.connect": "Connect Tools",
    "tab.doctor": "Doctor",
    "tab.runtime": "Sandbox & Runtime",
    "role.default": "Default (All)",
    "preset.inheritTitle": "(inherit from Default)",
    "preset.inheritSub": "Use Default profile endpoint",
    "preset.localSub": "vLLM / llama.cpp / Ollama / LM Studio",
    "preset.customOpenAiTitle": "Custom OpenAI-compatible URL",
    "preset.customOpenAiSub": "Custom URL",
    "preset.customAnthropicTitle": "Custom Anthropic-compatible URL",
    "preset.customAnthropicSub": "Custom Messages API URL",
    "label.localHost": "Host / IP (or full URL)",
    "label.localPort": "Port",
    "label.epUrl": "Endpoint Base URL",
    "label.auth": "Authentication",
    "label.authMode": "Auth Mode",
    "label.authEnv": "Env Variable Name",
    "label.authDirect": "API Key (never shown again)",
    "ph.authDirect": "Enter API key...",
    "label.modelId": "Model ID",
    "btn.probe": "Fetch /models",
    "ph.modelFilter": "Filter models...",
    "models.hintQuick": "Suggested models — click to fill, or enter an API key and click 'Fetch /models' for live models",
    "models.hintLive": "Live /models list ({count}) — click a model to select",
    "label.effort": "Effort",
    "label.ctxWindow": "Context Window",
    "label.wire": "Wire Protocol",
    "btn.saveRole": "Save Settings",
    "ep.prefix": "Endpoint: ",
    "ep.inherit": "(inherit from Default)",
    "ep.inheritVal": "(inherit from Default: {ep})",
    "auth.detected": "Detected in env: {name}",
    "cfg.errorPrefix": "Config error: ",
    "connect.heading": "Connect ds-worker skill to coding agents",
    "connect.all": "Connect All",
    "connect.coreTitle": "Core (Big-3 default)",
    "connect.coreNote": "— Linked by default via ./install.sh",
    "connect.optTitle": "Optional",
    "connect.optNote": "— Opt-in tools connected on demand",
    "connect.badgeCore": "Core",
    "connect.badgeOpt": "Optional",
    "connect.btnConnect": "Connect",
    "connect.btnDisconnect": "Disconnect",
    "connect.statusLinked": "linked",
    "connect.statusNotLinked": "not linked",
    "connect.piNotePre": "Official ",
    "connect.piNotePost": " is never touched.",
    "doc.config": "Check Config (--config)",
    "doc.offline": "Check Sandbox & Routing (--offline)",
    "doc.models": "Check Endpoints (/models)",
    "doc.savedNote": "Checks run against the saved config file on disk. Save changes in Setup or Runtime first to inspect them here.",
    "doc.idle": "Run a check above.",
    "doc.running": "Running...",
    "doc.noOutput": "(no output)",
    "doc.errorPrefix": "Error: ",
    "rt.intro": "Defaults are pre-filled below. Edit any field and save, or reset to clear saved overrides.",
    "rt.idle": "Idle Timeout — DS_IDLE_TIMEOUT (sec)",
    "rt.max": "Max Runtime — DS_MAX_RUNTIME (sec)",
    "rt.state": "State Directory — DS_STATE_DIR",
    "rt.sandbox": "Worker Sandbox — DS_WORKER_SANDBOX",
    "rt.net": "Verify Network — DS_VERIFY_NETWORK",
    "rt.dotenv": "Auto-load .env — DS_ALLOW_DOTENV",
    "rt.desc.idle": "Seconds without output before a worker run is stopped (0 disables).",
    "rt.desc.max": "Hard wall-clock limit per run in seconds.",
    "rt.desc.state": "Directory for worker logs, patches, and lock files.",
    "rt.desc.sandbox": "OS-level sandbox for worker commands (Seatbelt / bwrap).",
    "rt.desc.net": "Network access policy inside the verification sandbox.",
    "rt.desc.dotenv": "Whether .env files may be read during worker runs.",
    "rt.badgeDefault": "default",
    "rt.badgeCustom": "saved",
    "rt.dotenvInvalid": "Invalid DS_ALLOW_DOTENV value is preserved unless you explicitly change it.",
    "rt.dotenvInvalidOpt": "(invalid: {val} — unchanged)",
    "rt.trustHome": "trusted home",
    "rt.trustLocked": "redirected (locked)",
    "rt.trustHomeTip": "Trusted default home config (~/.config/ds-worker/config) — security overrides allowed",
    "rt.trustLockedTip": "Redirected config path — security relaxations are locked for safety",
    "btn.resetRt": "Reset to Defaults",
    "btn.saveRt": "Save Runtime Settings",
    "wire.respNeedChat": "responses (requires chat/anthropic override on explorer, reviewer, worker)",
    "wire.respOnly": "responses (critic / direct only)",
    "toast.selected": "Selected {model}",
    "toast.fetched": "Fetched {count} model(s)",
    "toast.saved": "Saved settings",
    "toast.savedRt": "Saved runtime settings",
    "toast.resetRt": "Reset runtime settings to defaults",
    "toast.connectedAll": "Connected all tools",
    "toast.updated": "Updated",
    "toast.probeFailed": "probe failed",
    "toast.epRequired": "Enter an Endpoint Base URL first",
    "toast.probeNeedsKey": "Failed to fetch /models without an API key (HTTP {status}). Enter a Direct API key or export {env} and try again.",
    "stopped.msg": "ds-worker UI stopped. You may close this tab.",
    "opt.auth.inherit": "(inherit from Default)",
    "opt.auth.env": "Environment variable name (recommended)",
    "opt.auth.direct": "Direct API key (saved 0600, hidden)",
    "opt.auth.keep": "Keep existing saved key",
    "opt.auth.none": "No API key",
    "opt.effort.inherit": "(inherit)",
    "opt.wire.inherit": "(inherit / chat)",
    "opt.wire.chat": "chat (OpenAI Chat Completions)",
    "opt.wire.anthropic": "anthropic (Anthropic Messages)",
    "opt.sb.pending": "Default",
    "opt.sb.default": "Default ({value})",
    "opt.sb.on": "on",
    "opt.sb.off": "off (trusted home only)",
    "opt.net.default": "Default (none — blocked)",
    "opt.net.none": "none",
    "opt.net.loopback": "loopback (trusted home only)",
    "opt.dotenv.default": "Default (block remote, allow loopback)",
    "opt.dotenv.allow": "1 (allow everywhere)",
    "opt.dotenv.block": "0 (block everywhere)",
    "ph.portDefault": "{port} (default)",
  },
  ko: {
    "page.title": "ds-worker v3 — 로컬 제어판",
    "header.badge": "로컬 UI (127.0.0.1)",
    "header.loading": "불러오는 중...",
    "header.trusted": "(신뢰 홈 설정)",
    "header.redirected": "(리다이렉트 설정)",
    "btn.shutdown": "UI 종료",
    "tab.setup": "설정 및 역할",
    "tab.connect": "툴 연결",
    "tab.doctor": "진단 (Doctor)",
    "tab.runtime": "샌드박스 및 런타임",
    "role.default": "기본 (전체)",
    "preset.inheritTitle": "(기본 프로필 상속)",
    "preset.inheritSub": "기본 프로필 엔드포인트 사용",
    "preset.localSub": "vLLM / llama.cpp / Ollama / LM Studio",
    "preset.customOpenAiTitle": "커스텀 OpenAI 호환 URL",
    "preset.customOpenAiSub": "직접 입력 (Chat Completions)",
    "preset.customAnthropicTitle": "커스텀 Anthropic 호환 URL",
    "preset.customAnthropicSub": "직접 입력 (Messages API)",
    "label.localHost": "호스트 / IP (또는 전체 URL)",
    "label.localPort": "포트",
    "label.epUrl": "엔드포인트 기본 URL",
    "label.auth": "인증",
    "label.authMode": "인증 방식",
    "label.authEnv": "환경변수 이름",
    "label.authDirect": "API 키 (저장 후 숨김)",
    "ph.authDirect": "API 키 입력...",
    "label.modelId": "모델 ID",
    "btn.probe": "/models 조회",
    "ph.modelFilter": "모델 검색...",
    "models.hintQuick": "추천 모델 목록 — 클릭해 선택하거나, API 키 입력 후 '/models 조회'를 눌러 실시간 목록을 불러오세요",
    "models.hintLive": "실시간 /models 목록 ({count}개) — 클릭해 선택하세요",
    "label.effort": "추론 강도 (Effort)",
    "label.ctxWindow": "컨텍스트 윈도우",
    "label.wire": "통신 프로토콜 (Wire)",
    "btn.saveRole": "설정 저장",
    "ep.prefix": "엔드포인트: ",
    "ep.inherit": "(기본 프로필 상속)",
    "ep.inheritVal": "(기본 프로필 상속: {ep})",
    "auth.detected": "환경변수 감지됨: {name}",
    "cfg.errorPrefix": "설정 오류: ",
    "connect.heading": "코딩 에이전트에 ds-worker 스킬 연결",
    "connect.all": "전체 연결",
    "connect.coreTitle": "핵심 (Big-3 기본)",
    "connect.coreNote": "— ./install.sh 실행 시 기본 연결",
    "connect.optTitle": "선택 사항",
    "connect.optNote": "— 필요할 때만 개별 연결",
    "connect.badgeCore": "핵심",
    "connect.badgeOpt": "선택",
    "connect.btnConnect": "연결",
    "connect.btnDisconnect": "해제",
    "connect.statusLinked": "연결됨",
    "connect.statusNotLinked": "미연결",
    "connect.piNotePre": "공식 ",
    "connect.piNotePost": " 디렉터리는 절대 건드리지 않습니다.",
    "doc.config": "설정 확인 (--config)",
    "doc.offline": "샌드박스 및 라우팅 (--offline)",
    "doc.models": "엔드포인트 확인 (/models)",
    "doc.savedNote": "디스크에 저장된 설정 파일 기준으로 검사합니다. 다른 탭에서 수정한 내용은 저장 후 반영됩니다.",
    "doc.idle": "위 버튼으로 진단을 실행하세요.",
    "doc.running": "실행 중...",
    "doc.noOutput": "(출력 없음)",
    "doc.errorPrefix": "오류: ",
    "rt.intro": "기본값이 미리 채워져 있습니다. 원하는 항목만 수정 후 저장하거나 '기본값으로 복원'으로 초기화할 수 있습니다.",
    "rt.idle": "유휴 타임아웃 — DS_IDLE_TIMEOUT (초)",
    "rt.max": "최대 실행 시간 — DS_MAX_RUNTIME (초)",
    "rt.state": "상태 저장 경로 — DS_STATE_DIR",
    "rt.sandbox": "작업자 샌드박스 — DS_WORKER_SANDBOX",
    "rt.net": "검증 네트워크 — DS_VERIFY_NETWORK",
    "rt.dotenv": ".env 자동 로드 — DS_ALLOW_DOTENV",
    "rt.desc.idle": "출력이 없을 때 작업을 중단하는 대기 시간입니다 (0은 비활성).",
    "rt.desc.max": "작업 1회당 최대 실행 시간(초) 제한입니다.",
    "rt.desc.state": "작업 로그, 패치, 락 파일이 저장되는 디렉터리입니다.",
    "rt.desc.sandbox": "작업자 명령 실행 시 적용할 OS 샌드박스입니다 (Seatbelt / bwrap).",
    "rt.desc.net": "검증 샌드박스 내부의 네트워크 접근 정책입니다.",
    "rt.desc.dotenv": "작업 실행 중 .env 파일 읽기를 허용할지 설정합니다.",
    "rt.badgeDefault": "기본값",
    "rt.badgeCustom": "저장됨",
    "rt.dotenvInvalid": "직접 바꾸기 전까지 잘못된 DS_ALLOW_DOTENV 값은 유지됩니다.",
    "rt.dotenvInvalidOpt": "(잘못된 값: {val} — 유지됨)",
    "rt.trustHome": "신뢰 홈 설정",
    "rt.trustLocked": "리다이렉트 (잠김)",
    "rt.trustHomeTip": "기본 홈 설정(~/.config/ds-worker/config)이므로 보안 옵션 변경이 허용됩니다",
    "rt.trustLockedTip": "리다이렉트된 설정 경로에서는 보안을 위해 완화 옵션이 잠겨 있습니다",
    "btn.resetRt": "기본값으로 복원",
    "btn.saveRt": "런타임 설정 저장",
    "wire.respNeedChat": "responses (explorer, reviewer, worker에 chat/anthropic 지정 필요)",
    "wire.respOnly": "responses (critic / direct 전용)",
    "toast.selected": "모델 선택됨: {model}",
    "toast.fetched": "모델 {count}개 조회됨",
    "toast.saved": "설정을 저장했습니다",
    "toast.savedRt": "런타임 설정을 저장했습니다",
    "toast.resetRt": "런타임 설정을 기본값으로 복원했습니다",
    "toast.connectedAll": "모든 툴을 연결했습니다",
    "toast.updated": "업데이트되었습니다",
    "toast.probeFailed": "조회 실패",
    "toast.epRequired": "먼저 엔드포인트 기본 URL을 입력하세요",
    "toast.probeNeedsKey": "API 키가 설정되지 않아 /models 조회에 실패했습니다 (HTTP {status}). 'API 키 직접 저장'에 키를 입력하거나 환경변수({env})를 설정한 뒤 다시 시도하세요.",
    "stopped.msg": "ds-worker UI가 종료되었습니다. 이 탭을 닫아도 됩니다.",
    "opt.auth.inherit": "(기본 프로필 상속)",
    "opt.auth.env": "환경변수 이름 사용 (권장)",
    "opt.auth.direct": "API 키 직접 저장 (0600, 숨김)",
    "opt.auth.keep": "기존 저장된 키 유지",
    "opt.auth.none": "API 키 없음",
    "opt.effort.inherit": "(상속)",
    "opt.wire.inherit": "(상속 / chat)",
    "opt.wire.chat": "chat (OpenAI Chat Completions)",
    "opt.wire.anthropic": "anthropic (Anthropic Messages)",
    "opt.sb.pending": "기본값",
    "opt.sb.default": "기본값 ({value})",
    "opt.sb.on": "on (사용)",
    "opt.sb.off": "off (신뢰 홈 전용)",
    "opt.net.default": "기본값 (none — 차단)",
    "opt.net.none": "none (차단)",
    "opt.net.loopback": "loopback (신뢰 홈 전용)",
    "opt.dotenv.default": "기본값 (원격 차단, 루프백 허용)",
    "opt.dotenv.allow": "1 (모든 엔드포인트 허용)",
    "opt.dotenv.block": "0 (모든 엔드포인트 차단)",
    "ph.portDefault": "{port} (기본)",
  },
};

function detectInitialLang() {
  try {
    if (typeof localStorage !== "undefined") {
      const saved = localStorage.getItem("ds_ui_lang");
      if (saved === "ko" || saved === "en") return saved;
    }
  } catch {}
  try {
    if (typeof navigator !== "undefined" && typeof navigator.language === "string") {
      if (navigator.language.toLowerCase().startsWith("ko")) return "ko";
    }
  } catch {}
  return "en";
}

let LANG = detectInitialLang();

function t(key, vars) {
  const dict = I18N[LANG] || I18N.en;
  let s = Object.hasOwn(dict, key) ? dict[key] : (Object.hasOwn(I18N.en, key) ? I18N.en[key] : key);
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      s = s.replaceAll("{" + k + "}", () => String(v));
    }
  }
  return s;
}

const SELECT_OPTION_I18N = {
  "auth-mode": {
    inherit: "opt.auth.inherit",
    env: "opt.auth.env",
    direct: "opt.auth.direct",
    keep: "opt.auth.keep",
    none: "opt.auth.none",
  },
  effort: {
    "": "opt.effort.inherit",
  },
  wire: {
    "": "opt.wire.inherit",
    chat: "opt.wire.chat",
    anthropic: "opt.wire.anthropic",
  },
  "rt-sandbox": {
    "": "opt.sb.default",
    on: "opt.sb.on",
    off: "opt.sb.off",
  },
  "rt-net": {
    "": "opt.net.default",
    none: "opt.net.none",
    loopback: "opt.net.loopback",
  },
  "rt-dotenv": {
    "": "opt.dotenv.default",
    "1": "opt.dotenv.allow",
    "0": "opt.dotenv.block",
  },
};

function applyI18n() {
  try {
    if (typeof document.documentElement === "object" && document.documentElement) {
      document.documentElement.lang = LANG;
    }
    document.title = t("page.title");
  } catch {}
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    el.textContent = t(el.dataset.i18n);
  });
  document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  });
  for (const [selId, map] of Object.entries(SELECT_OPTION_I18N)) {
    const sel = document.getElementById(selId);
    if (!sel || typeof sel.querySelector !== "function") continue;
    for (const [val, key] of Object.entries(map)) {
      const opt = sel.querySelector('option[value="' + val + '"]');
      if (!opt) continue;
      if (key === "opt.sb.default") {
        const value = runtimeDefaults().sandbox;
        opt.textContent = value == null ? t("opt.sb.pending") : t(key, { value });
      } else {
        opt.textContent = t(key);
      }
    }
  }
  document.querySelectorAll(".lang-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.lang === LANG);
  });
}

function setLang(next) {
  if (next !== "en" && next !== "ko") return;
  LANG = next;
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem("ds_ui_lang", LANG);
  } catch {}
  applyI18n();
  if (typeof refreshDynamicI18n === "function") refreshDynamicI18n();
}
`;
