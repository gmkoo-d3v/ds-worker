#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DS_WORKER="$ROOT/skills/worker/bin/ds-worker"
TEST_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/ds-worker-session-stop.XXXXXX")"
FAKE_BIN="$TEST_ROOT/bin"
STATE_DIR="$TEST_ROOT/state"
CALLS="$TEST_ROOT/calls.log"

cleanup() {
  rm -rf "$TEST_ROOT"
}
trap cleanup EXIT

mkdir -p "$FAKE_BIN" "$STATE_DIR"

cat > "$FAKE_BIN/opencode" <<'FAKE'
#!/usr/bin/env bash
set -euo pipefail
v2_agents() { jq -Rn '[inputs | capture("^(?<name>.+) \\((?<mode>[a-z]+)\\)$") + {hidden: false}]'; }

if [ "${1:-}" = "debug" ] && [ "${2:-}" = "agents" ]; then
  { printf 'ds-explorer (all)\n'; } | v2_agents
  exit 0
fi

if [ "${1:-}" = "service" ] && [ "${2:-}" = "status" ]; then
  printf 'service status\n' >>"$DS_TEST_CALLS"
  case "${DS_TEST_SERVICE:?}" in
    up) printf 'http://127.0.0.1:1\n' ;;
    down) printf 'not running\n'; exit 1 ;;
  esac
  exit 0
fi

if [ "${1:-}" = "api" ]; then
  printf 'api %s\n' "${*:2}" >>"$DS_TEST_CALLS"
  case "${2:-}" in
    session.interrupt)
      [ "${DS_TEST_INTERRUPT:?}" = error ] && exit 1
      printf '{"interrupted":%s}\n' "$DS_TEST_INTERRUPT"
      ;;
    session.active)
      if [ "${DS_TEST_ACTIVE:?}" = yes ]; then
        printf '{"data":{"ses_given_up":{"type":"running"}}}\n'
      else
        printf '{"data":{"ses_other":{"type":"running"}}}\n'
      fi
      ;;
  esac
  exit 0
fi

[ "${1:-}" = "run" ] || exit 0

case "${DS_TEST_RUN:?}" in
  hang)
    printf '%s\n' '{"type":"reasoning","sessionID":"ses_given_up","part":{"reasoning":"thinking"}}'
    trap 'exit 0' TERM INT
    while :; do sleep 1; done
    ;;
  hang_no_session)
    printf '%s\n' '{"type":"reasoning","part":{"reasoning":"thinking"}}'
    trap 'exit 0' TERM INT
    while :; do sleep 1; done
    ;;
  finish)
    printf '%s\n' '{"type":"text","sessionID":"ses_done","part":{"text":"### SUMMARY\ndone\n\n### FINDINGS\nnone\n\n### SEARCH COVERAGE\nnone\n\n### GAPS\nnone"}}'
    ;;
esac
FAKE
chmod +x "$FAKE_BIN/opencode"

export PATH="$FAKE_BIN:$PATH"
export DS_MODEL_AUTODETECT=0
export DS_STATE_DIR="$STATE_DIR"
export DS_TEST_CALLS="$CALLS"
export DS_AUTO_RECOVER_READONLY=0
export DS_MODEL_RETRIES=1

fail() {
  printf '%s\n' "$1" >&2
  [ -f "$2" ] && cat "$2" >&2
  exit 1
}

run_case() {
  local name="$1" run="$2" service="$3" interrupt="$4" active="$5" expect_rc="$6" expect_stop="$7" expect_calls="$8"
  local out="$TEST_ROOT/$name.out" err="$TEST_ROOT/$name.err" rc
  : >"$CALLS"
  set +e
  DS_TEST_RUN="$run" DS_TEST_SERVICE="$service" DS_TEST_INTERRUPT="$interrupt" DS_TEST_ACTIVE="$active" \
    "$DS_WORKER" explorer --no-serve --dir "$TEST_ROOT" --idle-timeout 2 --max-runtime 8 --json --quiet "watch" \
    >"$out" 2>"$err"
  rc=$?
  set -e
  [ "$rc" -eq "$expect_rc" ] || fail "$name: expected exit $expect_rc, got $rc" "$err"
  jq -e --arg stop "$expect_stop" '(.session_stop // "null") == $stop' "$out" >/dev/null \
    || fail "$name: expected session_stop $expect_stop" "$out"
  [ "$(cat "$CALLS")" = "$expect_calls" ] || fail "$name: expected the calls [$expect_calls]" "$CALLS"
  printf 'ds-worker session stop, %s: PASS\n' "$name"
}

BOTH=$'service status\napi session.interrupt --param sessionID=ses_given_up\napi session.active'
run_case interrupted hang up true no 124 interrupted "$BOTH"
run_case not_running hang up false no 124 not_running "$BOTH"
run_case still_running hang up true yes 124 still_running "$BOTH"
run_case request_failed hang up error no 124 failed $'service status\napi session.interrupt --param sessionID=ses_given_up'
run_case no_service hang down true no 124 no_service 'service status'
run_case no_session hang_no_session up true no 124 no_session ''
run_case finished finish up true no 0 null ''
