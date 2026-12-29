# Shared by the tests: a throwaway TMP, a counter, and a local mock OpenAI-compatible v3 server.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SKILL="$ROOT/skills/worker"
# Each step must succeed: `cd ""` stays where it is, and TMP is deleted at the end.
TMP="$(mktemp -d "${TMPDIR:-/tmp}/ds-test.XXXXXX")" || exit 1
cd "$TMP" || exit 1
TMP="$(pwd)"
MOCK_PID=""
cleanup_tmp() {
  if [ -n "$MOCK_PID" ]; then
    kill "$MOCK_PID" 2>/dev/null || true
    wait "$MOCK_PID" 2>/dev/null || true
  fi
  chmod -R u+w "$TMP" 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup_tmp EXIT
FAILED=0
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null   # no signing, no hooks of the user

check() {   # $1 = what should hold, rest = a command that proves it
  local what="$1"; shift
  if "$@"; then printf 'PASS %s\n' "$what"; else printf 'FAIL %s\n' "$what"; FAILED=1; fi
}
finish() { exit "$FAILED"; }

mock_set() {
  if [ -n "${MOCK_CONTROL:-}" ]; then
    node -e '
      const fs = require("fs");
      const [file, run, text, failModels, failChat, delayMs, touchFile, calledFile, effortError, models] = process.argv.slice(1);
      const parsedModels = models ? models.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({
        run,
        text,
        failModels: failModels === "1",
        failChat: failChat === "1",
        delayMs: delayMs ? Number(delayMs) : 0,
        touchFile: touchFile || "",
        calledFile: calledFile || "",
        effortError: effortError === "1",
        ...(parsedModels ? { models: parsedModels } : {}),
      }));
      fs.renameSync(tmp, file);
    ' "$MOCK_CONTROL" "${STUB_RUN:-}" "${STUB_TEXT:-}" "${MOCK_FAIL_MODELS:-0}" "${MOCK_FAIL_CHAT:-0}" "${MOCK_DELAY_MS:-0}" "${MOCK_TOUCH_FILE:-}" "${MOCK_CALLED_FILE:-$TMP/mock-called}" "${MOCK_EFFORT_ERROR:-0}" "${MOCK_MODELS:-}"
  fi
}

# Runs ds-worker; syncs STUB_RUN/STUB_TEXT to the mock server first; leaves $OUT, $ERR_OUT and $RC.
ds() {
  mock_set
  RC=0
  OUT="$("$SKILL/bin/ds-worker" "$@" 2>"$TMP/stderr")" || RC=$?
  ERR_OUT="$(cat "$TMP/stderr")"
}
field() { jq -r "$1" <<<"$OUT"; }   # a value from a --json result

# A file that makes Node report an old version; for NODE_OPTIONS=--require.
old_node() {
  echo 'Object.defineProperty(process, "versions", { value: { node: "12.22.9" } });
    Object.defineProperty(process, "version", { value: "v12.22.9" });' >"$TMP/old.cjs"; echo "$TMP/old.cjs"
}

# Final reports that satisfy each role's contract.
EXPLORER_REPORT=$'### SUMMARY\n### FINDINGS\n### SEARCH COVERAGE\n### GAPS'
REVIEWER_REPORT=$'### VERDICT\n### LITERAL EVIDENCE\n### ROOT CAUSE CANDIDATES\n### INSUFFICIENT'
WORKER_REPORT=$'### STATUS\nDONE\n### CHANGES\n### VERIFICATION\n### NOT DONE\n### RISKS'

# Starts a local node:http mock server for v3 and configures isolated state/config dirs.
stub_v3() {
  if [ -n "$MOCK_PID" ]; then
    kill "$MOCK_PID" 2>/dev/null || true
    wait "$MOCK_PID" 2>/dev/null || true
    MOCK_PID=""
  fi
  mkdir -p "$TMP/work" "$TMP/home" "$TMP/real-home" "$TMP/state" "$TMP/xdg"
  chmod 700 "$TMP/real-home"
  export MOCK_URL_FILE="$TMP/mock-url"
  export MOCK_CONTROL="$TMP/mock-control.json"
  rm -f "$MOCK_URL_FILE"
  printf '{"run":"","text":""}\n' >"$MOCK_CONTROL"
  node "$ROOT/tests/stub/mock-v3-server.mjs" "$MOCK_URL_FILE" "$MOCK_CONTROL" >/dev/null 2>&1 &
  MOCK_PID=$!
  for _ in $(seq 1 100); do
    [ -s "$MOCK_URL_FILE" ] && break
    sleep 0.02
  done
  if [ ! -s "$MOCK_URL_FILE" ]; then
    echo "stub_v3: mock server did not start" >&2
    exit 1
  fi
  export TMP HOME="$TMP/home" DS_CONFIG="$TMP/config" DS_STATE_DIR="$TMP/state" XDG_CONFIG_HOME="$TMP/xdg"
  export DS_MODEL="local/model"
  DS_ENDPOINT="$(tr -d '\r\n' <"$MOCK_URL_FILE")"
  export DS_ENDPOINT
  export DS_CONTEXT_WINDOW=32768
  export DS_MAX_OUTPUT_TOKENS=4096
  export DS_TOKEN_BUDGET=200000
  unset DS_API_KEY DS_API_KEY_ENV DS_IDLE_TIMEOUT DS_MAX_RUNTIME DS_WORKER_SANDBOX DS_VERIFY_NETWORK
  unset DS_CRITIC_MODEL DS_CRITIC_ENDPOINT DS_CRITIC_API_KEY DS_CRITIC_API_KEY_ENV
  unset DS_EXPLORER_MODEL DS_EXPLORER_ENDPOINT DS_EXPLORER_API_KEY DS_EXPLORER_API_KEY_ENV
  unset DS_REVIEWER_MODEL DS_REVIEWER_ENDPOINT DS_REVIEWER_API_KEY DS_REVIEWER_API_KEY_ENV
  unset DS_WORKER_MODEL DS_WORKER_ENDPOINT DS_WORKER_API_KEY DS_WORKER_API_KEY_ENV
  unset DS_DIRECT_MODEL DS_DIRECT_ENDPOINT DS_DIRECT_API_KEY DS_DIRECT_API_KEY_ENV
  export STUB_RUN="" STUB_TEXT=""
  export TEST_REAL_HOME="$TMP/real-home"
  if [ "$(uname)" = Darwin ]; then
    cat >"$TMP/pass-launcher" <<'LAUNCHER'
#!/bin/bash
while [ "$1" = -D ] || [ "$1" = -p ]; do shift 2; done
unset NODE_OPTIONS
exec "$@"
LAUNCHER
    chmod +x "$TMP/pass-launcher"
    local hook
    hook="$(launcher_hook)"
    export FAKE_LAUNCHER="$TMP/pass-launcher"
    export NODE_OPTIONS="--require=$hook"
  else
    local thook
    thook="$(trusted_home_hook)"
    export NODE_OPTIONS="--require=$thook"
  fi
}

# A file for NODE_OPTIONS=--require that stubs os.userInfo().homedir from TEST_REAL_HOME.
trusted_home_hook() {
  cat >"$TMP/trusted-home.cjs" <<'THOOK'
const os = require("os");
const orig = os.userInfo;
os.userInfo = function (...args) {
  const info = orig.apply(this, args);
  return process.env.TEST_REAL_HOME ? { ...info, homedir: process.env.TEST_REAL_HOME } : info;
};
require("module").syncBuiltinESMExports();
THOOK
  echo "$TMP/trusted-home.cjs"
}

trusted_sandbox_off() {
  local rh="$1"
  mkdir -p "$rh/.config/ds-worker" && chmod 700 "$rh" "$rh/.config" "$rh/.config/ds-worker"
  printf 'DS_WORKER_SANDBOX=off\n' >"$rh/.config/ds-worker/config"
  chmod 600 "$rh/.config/ds-worker/config"
}

# A file for NODE_OPTIONS=--require that watches ds-worker start /usr/bin/sandbox-exec: each launch is one JSON
# line in $TMP/sandbox-args, and $FAKE_LAUNCHER, when set, runs in its place.
launcher_hook() {
  cat >"$TMP/launcher.cjs" <<'HOOK'
const cp = require("child_process");
const fs = require("fs");
const os = require("os");
const origUserInfo = os.userInfo;
os.userInfo = function (...args) {
  const info = origUserInfo.apply(this, args);
  return process.env.TEST_REAL_HOME ? { ...info, homedir: process.env.TEST_REAL_HOME } : info;
};
const watch = (original) => function (file, args, ...rest) {
  if (file === "/usr/bin/sandbox-exec") {
    fs.appendFileSync(`${process.env.TMP}/sandbox-args`, `${JSON.stringify([file, ...args])}\n`);
    fs.appendFileSync(`${process.env.TMP}/sandbox-opts`, `${JSON.stringify({ detached: Boolean(rest[0] && rest[0].detached) })}\n`);
    if (process.env.FAKE_LAUNCHER) file = process.env.FAKE_LAUNCHER;
  }
  return original.call(this, file, args, ...rest);
};
cp.spawn = watch(cp.spawn);
cp.spawnSync = watch(cp.spawnSync);
require("module").syncBuiltinESMExports();
HOOK
  echo "$TMP/launcher.cjs"
}
