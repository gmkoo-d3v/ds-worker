#!/usr/bin/env bash
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stub_opencode
export HOME="$TMP/home"; mkdir -p "$HOME"
cd "$TMP/work" || exit 1
LEFT=""
reap() {
  local f
  for f in "$TMP"/state*/runs/*/tmp/check.* "$TMP"/state*/runs/*/tmp/bg "$TMP"/[xd]tmp/check.*; do [ -f "$f" ] && LEFT="$LEFT $(cat "$f")"; done
  for f in $LEFT; do kill -9 "$f" 2>/dev/null; done
}
trap 'reap; chmod -R u+w "$TMP"; rm -rf "$TMP"' EXIT

HANG='n=$(($(ls "$TMPDIR" | grep -c "^check\.") + 1)); perl -e "setpgrp(0,0); sleep 300" & own=$!; sleep 300 & echo "$$ $! $own" >"$TMPDIR/check.$n"; trap "" TERM; wait'
now() { perl -MTime::HiRes=time -e 'printf "%.2f\n", time'; }
alive() { local p; for p in "$@"; do kill -0 "$p" 2>/dev/null && return 0; done; return 1; }
gone() { for _ in $(seq 1 10); do alive "$@" || return 0; sleep 0.1; done; return 1; }
first() { local f; for _ in $(seq 1 "$1"); do for f in $2; do [ -e "$f" ] && { echo "$f"; return 0; }; done; sleep 0.1; done; return 1; }
no_temp() { ! compgen -G "$1/oc-*" >/dev/null; }
under() { awk -v e="$1" -v b="$2" 'BEGIN { exit !(e < b) }'; }

stop() {
  local sig="$1" pid="$2" guard t0
  t0="$(now)"; kill -"$sig" "$pid"
  perl -e 'sleep 15; kill 9, $ARGV[0]' "$pid" & guard=$!
  wait "$pid"; RC=$?
  ELAPSED="$(echo "$(now) - $t0" | bc)"
  kill "$guard" 2>/dev/null; wait "$guard" 2>/dev/null
}

hang() {
  local what="$1" sig="$2" check="$3" pid f pids
  export DS_STATE_DIR="$TMP/state-$DS_WORKER_SANDBOX-$4"
  STUB_CHECK="$check" "$SKILL/bin/ds-worker" worker --quiet x 2>"$TMP/stderr" & pid=$!
  if ! f="$(first 150 "$DS_STATE_DIR/runs/*/tmp/check.1")"; then
    kill -9 "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
    check "$what: the agent check started" false; cat "$TMP/stderr"; return
  fi
  read -r -a pids <"$f"; LEFT="$LEFT ${pids[*]}"
  stop "$sig" "$pid"
  check "$what: ds-worker exits within 5 s (took ${ELAPSED}s)" under "$ELAPSED" 5
  check "$what: exit 130, cancelled before the run started" \
    eval '[ "$RC" -eq 130 ] && grep -qx "ds-worker: cancelled before the run started" "$TMP/stderr"'
  check "$what: no run folder is left" [ -z "$(ls -A "$DS_STATE_DIR/runs")" ]
  check "$what: the check, its child and its child in a group of its own are gone" gone "${pids[@]}"
}

modes=(off)
if [ "$(uname)" = Darwin ]; then
  if sandbox-exec -p '(version 1)(allow default)' /usr/bin/true 2>/dev/null; then modes+=(on)
  else echo "SKIP sandbox-exec cannot run here (inside another sandbox?): the sandboxed check is not tested"; fi
fi

for mode in "${modes[@]}"; do
  export DS_WORKER_SANDBOX="$mode"
  hang "sandbox $mode, SIGTERM during the agent check" TERM "$HANG" term
  hang "sandbox $mode, SIGINT during the agent check" INT "$HANG" int
  hang "sandbox $mode, SIGTERM while the check has removed its own output" TERM "rm -rf \"\$TMPDIR\"/oc-*; $HANG" gone

  export DS_STATE_DIR="$TMP/state-$mode-done"
  STUB_TEXT="$WORKER_REPORT" STUB_CHECK='sleep 300 & echo $! >"$TMPDIR/bg"' ds worker --json --quiet x
  bg="$(cat "$DS_STATE_DIR"/runs/*/tmp/bg 2>/dev/null)"; LEFT="$LEFT $bg"
  check "sandbox $mode: a check that ended by itself leaves no child behind" eval '[ "$RC" -eq 0 ] && [ -n "$bg" ] && gone "$bg"'
done

export DS_WORKER_SANDBOX=off DS_STATE_DIR="$TMP/state-explorer"; mkdir -p "$TMP/xtmp"
STUB_CHECK="$HANG" TMPDIR="$TMP/xtmp" "$SKILL/bin/ds-worker" explorer --quiet x 2>"$TMP/stderr" & pid=$!
if f="$(first 150 "$TMP/xtmp/check.1")"; then
  read -r -a pids <"$f"; LEFT="$LEFT ${pids[*]}"
  stop TERM "$pid"
  check "explorer, SIGTERM during the agent check: exit 130 within 5 s (took ${ELAPSED}s)" \
    eval '[ "$RC" -eq 130 ] && under "$ELAPSED" 5 && grep -qx "ds-worker: cancelled before the run started" "$TMP/stderr"'
  check "explorer: nothing the check started is left" gone "${pids[@]}"
  check "explorer: the check's temporary folder is removed" no_temp "$TMP/xtmp"
else kill -9 "$pid" 2>/dev/null; check "explorer: the agent check started" false; fi

mkdir -p "$TMP/ytmp"
cat >"$TMP/throw.cjs" <<'JS'
const fs = require("node:fs"), orig = fs.openSync;
fs.openSync = function (p, ...args) {
  if (typeof p === "string" && /\/oc-[^/]+\/stdout$/.test(p)) throw Object.assign(new Error("fixture open error"), { code: "EIO" });
  return orig.call(this, p, ...args);
};
require("node:module").syncBuiltinESMExports();
JS
NODE_OPTIONS="--require=$TMP/throw.cjs" TMPDIR="$TMP/ytmp" ds explorer --quiet x
check "a check that cannot start is refused as not listed, and leaves no temporary folder" \
  eval '[ "$RC" -eq 2 ] && grep -q "is not listed" "$TMP/stderr" && no_temp "$TMP/ytmp"'

mkdir -p "$TMP/dtmp"
STUB_CHECK="$HANG" TMPDIR="$TMP/dtmp" "$SKILL/bin/ds-doctor" >/dev/null 2>&1 & pid=$!
if f="$(first 150 "$TMP/dtmp/check.1")"; then
  read -r -a pids <"$f"; LEFT="$LEFT ${pids[*]}"
  stop INT "$pid"
  check "ds-doctor, SIGINT during the agent check: exit 130 within 5 s (took ${ELAPSED}s)" eval '[ "$RC" -eq 130 ] && under "$ELAPSED" 5'
  check "ds-doctor: nothing the check started is left" gone "${pids[@]}"
  check "ds-doctor: the check's temporary folder is removed" no_temp "$TMP/dtmp"
else kill -9 "$pid" 2>/dev/null; check "ds-doctor: the agent check started" false; fi
finish
