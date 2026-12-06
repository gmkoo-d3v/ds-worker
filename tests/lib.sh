# Shared by the tests: a throwaway TMP, a counter, and a stub `opencode`.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SKILL="$ROOT/skills/worker"
# Each step must succeed: `cd ""` stays where it is, and TMP is deleted at the end.
TMP="$(mktemp -d "${TMPDIR:-/tmp}/ds-test.XXXXXX")" || exit 1
cd "$TMP" || exit 1
TMP="$(pwd)"
trap 'chmod -R u+w "$TMP"; rm -rf "$TMP"' EXIT
FAILED=0
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null   # no signing, no hooks of the user

check() {   # $1 = what should hold, rest = a command that proves it
  local what="$1"; shift
  if "$@"; then printf 'PASS %s\n' "$what"; else printf 'FAIL %s\n' "$what"; FAILED=1; fi
}
finish() { exit "$FAILED"; }

# Runs ds-worker; leaves $OUT, $ERR_OUT and $RC.
ds() { RC=0; OUT="$("$SKILL/bin/ds-worker" "$@" 2>"$TMP/stderr")" || RC=$?; ERR_OUT="$(cat "$TMP/stderr")"; }
field() { jq -r "$1" <<<"$OUT"; }   # a value from a --json result

# A file that makes Node report an old version; for NODE_OPTIONS=--require.
old_node() {
  echo 'Object.defineProperty(process, "versions", { value: { node: "12.22.9" } });
    Object.defineProperty(process, "version", { value: "v12.22.9" });' >"$TMP/old.cjs"; echo "$TMP/old.cjs"
}

# Final reports that satisfy each role's contract.
EXPLORER_REPORT=$'### SUMMARY\n### FINDINGS\n### SEARCH COVERAGE\n### GAPS'
REVIEWER_REPORT=$'### VERDICT\n### LITERAL EVIDENCE\n### ROOT CAUSE CANDIDATES\n### INSUFFICIENT'
WORKER_REPORT=$'### STATUS\n### CHANGES\n### VERIFICATION\n### NOT DONE\n### RISKS'

# A stub `opencode` first on PATH, and settings that touch nothing real.
# `opencode run` leaves its arguments in $TMP/argv and its directory in $TMP/cwd,
# runs the shell code in $STUB_RUN, then answers with $STUB_TEXT. `debug agents` runs $STUB_CHECK first.
# `debug config` leaves its directory in $TMP/config.cwd and prints $STUB_CONFIG, or fails when that is unset.
stub_opencode() {
  mkdir -p "$TMP/bin" "$TMP/work"
  cat >"$TMP/bin/opencode" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$TMP/opencode.calls"   # every call, for the tests that expect none
case "${1:-} ${2:-}" in
  "debug agents")
    eval "${STUB_CHECK:-}"
    # A server that is still loading lists only the built-in agents, once.
    if [ -n "${STUB_LOADING:-}" ] && [ ! -e "$STUB_LOADING" ]; then touch "$STUB_LOADING"; echo '[{"name": "build"}]'; exit 0; fi
    if [ -n "${STUB_COLD:-}" ] && [ ! -e "$STUB_COLD" ]; then touch "$STUB_COLD"; echo "[]"; exit 0; fi
    if [ -n "${STUB_AGENTS+x}" ]; then printf '%s' "$STUB_AGENTS"; else cat "$TMP/agents.json"; fi
    exit "${STUB_AGENTS_EXIT:-0}" ;;
  "debug config")
    pwd >"$TMP/config.cwd"
    [ -n "${STUB_CONFIG+x}" ] || exit 1
    printf '%s' "$STUB_CONFIG" ;;
  "models "*) printf '%s\n' local/model other/model ;;
  "service status") printf '%s\n' "${STUB_SERVICE:-}"; exit "${STUB_SERVICE_EXIT:-0}" ;;
  "api session.interrupt") printf '{"interrupted":true}\n' ;;
  "api session.active") printf '%s\n' "${STUB_ACTIVE:-[]}" ;;
  "run "*)
    printf '%s\n' "$@" >"$TMP/argv"; pwd >"$TMP/cwd"
    eval "${STUB_RUN:-}"; rc=$?
    [ -z "${STUB_TEXT:-}" ] || jq -nc --arg text "$STUB_TEXT" '{type: "text", sessionID: "ses_1", part: {text: $text}}'
    exit "$rc" ;;
esac
STUB
  chmod +x "$TMP/bin/opencode"
  jq -n 'def agent($name; $allow): {name: $name, mode: "all", permissions:
      ([["*", "allow"], ["*", "deny"]] + [$allow[] | [., "allow"]] | map({action: .[0], resource: "*", effect: .[1]}))};
    [agent("ds-explorer"; ["read", "grep"]), agent("ds-reviewer"; ["read"]), agent("doc-critic"; ["read"]),
     agent("ds-worker"; ["read", "edit", "shell"])]' >"$TMP/agents.json"
  export TMP PATH="$TMP/bin:$PATH" DS_CONFIG="$TMP/config" DS_STATE_DIR="$TMP/state" XDG_CONFIG_HOME="$TMP/xdg" DS_MODEL=local/model
  unset DS_MODEL_CRITIC DS_MODEL_ENDPOINT DS_MODEL_API_KEY_ENV DS_IDLE_TIMEOUT DS_MAX_RUNTIME STUB_AGENTS STUB_CONFIG
  export STUB_RUN="" STUB_TEXT=""
  # The stub writes its records to $TMP, which a sandboxed worker cannot write: the sandbox's own tests turn it on.
  export DS_WORKER_SANDBOX=off
}

# A file for NODE_OPTIONS=--require that watches ds-worker start /usr/bin/sandbox-exec: each launch is one JSON
# line in $TMP/sandbox-args, and $FAKE_LAUNCHER, when set, runs in its place.
launcher_hook() {
  cat >"$TMP/launcher.cjs" <<'HOOK'
const cp = require("child_process");
const fs = require("fs");
const watch = (original) => function (file, args, ...rest) {
  if (file === "/usr/bin/sandbox-exec") {
    fs.appendFileSync(`${process.env.TMP}/sandbox-args`, `${JSON.stringify([file, ...args])}\n`);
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
