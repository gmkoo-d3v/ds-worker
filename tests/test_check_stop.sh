#!/usr/bin/env bash
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stub_opencode
export HOME="$TMP/home"; mkdir -p "$HOME"
cd "$TMP/work" || exit 1
LEFT=""
mine() { case "$(ps -o command= -p "$1" 2>/dev/null)" in *"sleep 307"*|*"$TMP/bin/opencode"*) return 0 ;; esac; return 1; }
reap() {
  local f p
  for f in "$TMP"/state*/runs/*/tmp/check.* "$TMP"/state*/runs/*/tmp/bg "$TMP"/[xdw]tmp/check.*; do [ -f "$f" ] && LEFT="$LEFT $(cat "$f")"; done
  for p in $LEFT; do mine "$p" && kill -9 "$p" 2>/dev/null; done
}
trap 'reap; chmod -R u+w "$TMP"; rm -rf "$TMP"' EXIT

HANG='n=$(($(ls "$TMPDIR" | grep -c "^check\.") + 1)); perl -e "setpgrp(0,0); sleep 307" & own=$!; sleep 307 & echo "$$ $! $own" >"$TMPDIR/.check" && mv "$TMPDIR/.check" "$TMPDIR/check.$n"; trap "" TERM; wait'
now() { perl -MTime::HiRes=clock_gettime,CLOCK_MONOTONIC -e 'printf "%.2f\n", clock_gettime(CLOCK_MONOTONIC)'; }
since() { awk -v a="$(now)" -v b="$1" 'BEGIN { printf "%.2f\n", a - b }'; }
alive() { local p; for p in "$@"; do kill -0 "$p" 2>/dev/null && return 0; done; return 1; }
all_alive() { local p; [ "$#" -gt 0 ] || return 1; for p in "$@"; do kill -0 "$p" 2>/dev/null || return 1; done; }
gone() { [ "$#" -gt 0 ] || return 1; for _ in $(seq 1 10); do alive "$@" || return 0; sleep 0.1; done; return 1; }
first() { local f; for _ in $(seq 1 "$1"); do for f in $2; do [ -e "$f" ] && { echo "$f"; return 0; }; done; sleep 0.1; done; return 1; }
no_temp() { ! compgen -G "$1/oc-*" >/dev/null; }
under() { [[ "$1" =~ ^[0-9]*\.?[0-9]+$ ]] && awk -v e="$1" -v b="$2" 'BEGIN { exit !(e < b) }'; }
ready() {
  for _ in $(seq 1 30); do
    read -r -a PIDS <"$1"
    if [ "${#PIDS[@]}" -eq 3 ] && all_alive "${PIDS[@]}" && [ "$(ps -o pgid= -p "${PIDS[2]}" | tr -d ' ')" = "${PIDS[2]}" ]; then LEFT="$LEFT ${PIDS[*]}"; return 0; fi
    sleep 0.1
  done
  read -r -a PIDS <"$1"; LEFT="$LEFT ${PIDS[*]}"; return 1
}

stop() {
  local sig="$1" pid="$2" guard t0
  t0="$(now)"; kill -"$sig" "$pid"; [ -z "${3:-}" ] || : >"$3"
  perl -e 'sleep 15; kill 9, $ARGV[0]' "$pid" & guard=$!
  wait "$pid"; RC=$?
  ELAPSED="$(since "$t0")"
  kill "$guard" 2>/dev/null; wait "$guard" 2>/dev/null
}

hang() {
  local what="$1" sig="$2" pid f
  export DS_STATE_DIR="$TMP/state-$DS_WORKER_SANDBOX-$3"
  STUB_CHECK="$HANG" "$SKILL/bin/ds-worker" worker --quiet x 2>"$TMP/stderr" & pid=$!
  if ! f="$(first 150 "$DS_STATE_DIR/runs/*/tmp/check.1")" || ! ready "$f"; then
    kill -9 "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
    check "$what: the check started, with three live processes, one in a group of its own" false; cat "$TMP/stderr"; return
  fi
  stop "$sig" "$pid"
  check "$what: ds-worker exits within 5 s (took ${ELAPSED}s)" under "$ELAPSED" 5
  check "$what: exit 130, cancelled before the run started" \
    eval '[ "$RC" -eq 130 ] && grep -qx "ds-worker: cancelled before the run started" "$TMP/stderr"'
  check "$what: no run folder is left" [ -z "$(ls -A "$DS_STATE_DIR/runs")" ]
  check "$what: the check, its child and its child in a group of its own are gone" gone "${PIDS[@]}"
}

modes=(off)
if [ "$(uname)" = Darwin ]; then
  if sandbox-exec -p '(version 1)(allow default)' /usr/bin/true 2>/dev/null; then modes+=(on)
  else echo "SKIP sandbox-exec cannot run here (inside another sandbox?): the sandboxed check is not tested"; fi
fi

for mode in "${modes[@]}"; do
  export DS_WORKER_SANDBOX="$mode"
  hang "sandbox $mode, SIGTERM during the agent check" TERM term
  hang "sandbox $mode, SIGINT during the agent check" INT int

  for try in 1 2 3; do
    export DS_STATE_DIR="$TMP/state-$mode-race$try"; rm -f "$TMP/go"
    STUB_CHECK='sleep 307 & echo "$$ $!" >"$TMPDIR/.check" && mv "$TMPDIR/.check" "$TMPDIR/check.1"; until [ -e "$TMP/go" ]; do sleep 0.01; done' \
      "$SKILL/bin/ds-worker" worker --quiet x 2>"$TMP/stderr" & pid=$!
    if f="$(first 150 "$DS_STATE_DIR/runs/*/tmp/check.1")"; then
      read -r -a pids <"$f"; LEFT="$LEFT ${pids[*]}"
      stop TERM "$pid" "$TMP/go"
      check "sandbox $mode, SIGTERM as the check ends by itself (try $try): exit 130, and its child in its group is gone" \
        eval '[ "$RC" -eq 130 ] && [ "${#pids[@]}" -eq 2 ] && gone "${pids[1]}"'
    else kill -9 "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; check "sandbox $mode, race try $try: the check started" false; fi
  done

  export DS_STATE_DIR="$TMP/state-$mode-fifo"; rm -f "$TMP/swapped"
  SWAP='for d in "${TMPDIR%/tmp}"/oc-* "$TMPDIR"/oc-*; do [ -d "$d" ] || continue; if rm -f "$d/stdout" 2>/dev/null && mkfifo "$d/stdout" 2>/dev/null; then : >"$TMP/swapped" 2>/dev/null || : >"$TMPDIR/swapped"; else : >"$TMPDIR/refused"; fi; done'
  STUB_TEXT="$WORKER_REPORT" STUB_CHECK="$SWAP" "$SKILL/bin/ds-worker" worker --quiet x 2>"$TMP/stderr" & pid=$!
  t0="$(now)"; perl -e 'sleep 15; kill 9, $ARGV[0]' "$pid" & guard=$!
  wait "$pid"; RC=$?; ELAPSED="$(since "$t0")"; kill "$guard" 2>/dev/null; wait "$guard" 2>/dev/null
  if [ "$mode" = on ]; then
    check "sandbox on: the check cannot replace the files ds-worker reads its answer from, and the run goes on (${ELAPSED}s)" \
      eval '[ "$RC" -eq 0 ] && under "$ELAPSED" 10 && [ -n "$(ls "$DS_STATE_DIR"/runs/*/tmp/refused 2>/dev/null)" ] && [ -z "$(ls "$DS_STATE_DIR"/runs/*/tmp/swapped 2>/dev/null)" ]'
  else
    check "sandbox off: a check that swaps its answer for a FIFO does not hang ds-worker (${ELAPSED}s)" \
      eval '[ -e "$TMP/swapped" ] && [ "$RC" -eq 2 ] && under "$ELAPSED" 10 && grep -q "is not listed" "$TMP/stderr"'
  fi

  export DS_STATE_DIR="$TMP/state-$mode-done"
  STUB_TEXT="$WORKER_REPORT" STUB_CHECK='sleep 307 & echo $! >"$TMPDIR/bg"' ds worker --json --quiet x
  bg="$(cat "$DS_STATE_DIR"/runs/*/tmp/bg 2>/dev/null)"; LEFT="$LEFT $bg"
  check "sandbox $mode: a check that ended by itself leaves no child behind" eval '[ "$RC" -eq 0 ] && [ -n "$bg" ] && gone "$bg"'
done

cat >"$TMP/slow.cjs" <<'JS'
const fs = require("node:fs");
let skip = Number(process.env.SLOW_SKIP || 0);
const slow = (name, p, args) => typeof p === "string" && /\/oc-[^/]+\/stdout$/.test(p) && (name === "readFileSync" || typeof args[0] === "number");
for (const name of ["openSync", "readFileSync"]) {
  const orig = fs[name];
  fs[name] = function (p, ...args) {
    if (slow(name, p, args) && skip-- <= 0) {
      fs.writeFileSync(process.env.SLOW_MARK, "");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
    }
    return orig.call(this, p, ...args);
  };
}
require("node:module").syncBuiltinESMExports();
JS
export DS_WORKER_SANDBOX=off DS_STATE_DIR="$TMP/state-slow"; rm -f "$TMP/opencode.calls" "$TMP/slow"
SLOW_MARK="$TMP/slow" NODE_OPTIONS="--require=$TMP/slow.cjs" STUB_AGENTS='[]' "$SKILL/bin/ds-worker" worker --quiet x 2>"$TMP/stderr" & pid=$!
if first 150 "$TMP/slow" >/dev/null; then
  stop TERM "$pid"
  check "SIGTERM while ds-worker reads the check's answer: exit 130 within 5 s (took ${ELAPSED}s), and no further attempt" \
    eval '[ "$RC" -eq 130 ] && under "$ELAPSED" 5 && [ "$(grep -c "^debug agents" "$TMP/opencode.calls")" -eq 1 ]'
else kill -9 "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; check "the slowed read was reached" false; fi
mkdir -p "$TMP/vtmp"; rm -f "$TMP/slow"
SLOW_MARK="$TMP/slow" SLOW_SKIP=1 NODE_OPTIONS="--require=$TMP/slow.cjs" STUB_AGENTS='[]' TMPDIR="$TMP/vtmp" "$SKILL/bin/ds-doctor" >/dev/null 2>&1 & pid=$!
if first 150 "$TMP/slow" >/dev/null; then
  stop TERM "$pid"
  check "ds-doctor, SIGTERM while it reads the check's answer: exit 130, not 143, within 5 s (took ${ELAPSED}s), no temporary folder left" \
    eval '[ "$RC" -eq 130 ] && under "$ELAPSED" 5 && no_temp "$TMP/vtmp"'
else kill -9 "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; check "ds-doctor: the slowed read was reached" false; fi

export DS_WORKER_SANDBOX=off DS_STATE_DIR="$TMP/state-explorer"; mkdir -p "$TMP/xtmp"
STUB_CHECK="$HANG" TMPDIR="$TMP/xtmp" "$SKILL/bin/ds-worker" explorer --quiet x 2>"$TMP/stderr" & pid=$!
if f="$(first 150 "$TMP/xtmp/check.1")" && ready "$f"; then
  stop TERM "$pid"
  check "explorer, SIGTERM during the agent check: exit 130 within 5 s (took ${ELAPSED}s)" \
    eval '[ "$RC" -eq 130 ] && under "$ELAPSED" 5 && grep -qx "ds-worker: cancelled before the run started" "$TMP/stderr"'
  check "explorer: nothing the check started is left" gone "${PIDS[@]}"
  check "explorer: the check's temporary folder is removed" no_temp "$TMP/xtmp"
else kill -9 "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; check "explorer: the agent check started" false; fi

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
if f="$(first 150 "$TMP/dtmp/check.1")" && ready "$f"; then
  stop INT "$pid"
  check "ds-doctor, SIGINT during the agent check: exit 130 within 5 s (took ${ELAPSED}s)" eval '[ "$RC" -eq 130 ] && under "$ELAPSED" 5'
  check "ds-doctor: nothing the check started is left" gone "${PIDS[@]}"
  check "ds-doctor: the check's temporary folder is removed" no_temp "$TMP/dtmp"
else kill -9 "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; check "ds-doctor: the agent check started" false; fi
finish
