#!/usr/bin/env bash
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stub_opencode
export HOME="$TMP/home"; mkdir -p "$HOME"
cd "$TMP/work" || exit 1
TOKEN="dsfix$$r$RANDOM$RANDOM"; export TOKEN
LEFT=""; DRIVER=""; GUARD=""
mine() { case "$(ps -o command= -p "$1" 2>/dev/null)" in *"$TOKEN"*|*"$TMP/bin/opencode"*) return 0 ;; esac; return 1; }
reap() {
  local f p
  for f in "$TMP"/state*/runs/*/tmp/check.*; do [ -f "$f" ] && LEFT="$LEFT $(cat "$f")"; done
  for p in $LEFT $DRIVER $GUARD; do mine "$p" && kill -9 "$p" 2>/dev/null; done
}
trap 'reap; chmod -R u+w "$TMP"; rm -rf "$TMP"' EXIT

HANG='n=$(($(ls "$TMPDIR" | grep -c "^check\.") + 1)); stamp() { perl -MTime::HiRes=clock_gettime,CLOCK_MONOTONIC -e "printf q(%.3f), clock_gettime(CLOCK_MONOTONIC)" >"$TMPDIR/$1.$n"; }; stamp start; trap "stamp term" TERM; perl -e "setpgrp(0,0); sleep 308" "$TOKEN" & own=$!; perl -e "sleep 308" "$TOKEN" & echo "$$ $! $own" >"$TMPDIR/.check" && mv "$TMPDIR/.check" "$TMPDIR/check.$n"; while :; do wait; done'
num() { [[ "$1" =~ ^[0-9]+(\.[0-9]+)?$ ]]; }
now() { perl -MTime::HiRes=clock_gettime,CLOCK_MONOTONIC -e 'printf "%.3f\n", clock_gettime(CLOCK_MONOTONIC)'; }
between() { if num "$1" && num "$2"; then awk -v a="$1" -v b="$2" 'BEGIN { printf "%.2f\n", b - a }'; else echo "no-clock"; return 1; fi; }
since() { between "$1" "$(now)"; }
stamp() { cat "$1" 2>/dev/null; }
alive() { local p s; for p in "$@"; do s="$(ps -o stat= -p "$p" 2>/dev/null | tr -d ' ')"; [ -n "$s" ] && [ "${s#Z}" = "$s" ] && return 0; done; return 1; }
all_alive() { local p; [ "$#" -gt 0 ] || return 1; for p in "$@"; do alive "$p" || return 1; done; }
gone() { [ "$#" -gt 0 ] || return 1; for _ in $(seq 1 10); do alive "$@" || return 0; sleep 0.1; done; return 1; }
first() { local f; for _ in $(seq 1 "$1"); do for f in $2; do [ -e "$f" ] && { echo "$f"; return 0; }; done; sleep 0.1; done; return 1; }
within() { num "$1" && awk -v e="$1" -v lo="$2" -v hi="$3" 'BEGIN { exit !(e >= lo && e < hi) }'; }
ready() {
  for _ in $(seq 1 30); do
    read -r -a PIDS <"$1"
    if [ "${#PIDS[@]}" -eq 3 ] && all_alive "${PIDS[@]}" && [ "$(ps -o pgid= -p "${PIDS[2]}" | tr -d ' ')" = "${PIDS[2]}" ]; then LEFT="$LEFT ${PIDS[*]}"; return 0; fi
    sleep 0.1
  done
  read -r -a PIDS <"$1"; LEFT="$LEFT ${PIDS[*]}"; return 1
}

mode=off
if [ "$(uname)" = Darwin ]; then
  if sandbox-exec -p '(version 1)(allow default)' /usr/bin/true 2>/dev/null; then mode=on
  else echo "SKIP sandbox-exec cannot run here (inside another sandbox?): the check is tested without the sandbox"; fi
fi
export DS_WORKER_SANDBOX="$mode"

STUB_CHECK="$HANG" "$SKILL/bin/ds-worker" worker --quiet "x $TOKEN" 2>"$TMP/stderr" & pid=$!; DRIVER="$pid"
if ! one="$(first 150 "$DS_STATE_DIR/runs/*/tmp/check.1")" || ! ready "$one"; then
  kill -9 "$pid" 2>/dev/null; check "sandbox $mode: the agent check started, with three live processes, one in a group of its own" false; cat "$TMP/stderr"; finish
fi
first_pids=("${PIDS[@]}")
dir="${one%/check.1}"
two="$(first 450 "$dir/check.2")"
limit="$(between "$(stamp "$dir/start.1")" "$(stamp "$dir/term.1")")"
grace="$(between "$(stamp "$dir/term.1")" "$(stamp "$dir/start.2")")"
check "sandbox $mode: the first attempt gets SIGTERM at its 30 s limit (${limit}s after it started)" eval '[ -n "$two" ] && within "$limit" 29 32'
check "sandbox $mode: the next attempt starts only after the 3 s grace (${grace}s after SIGTERM)" within "$grace" 2.9 8
check "sandbox $mode: nothing the timed-out attempt started is left: the check, its child, its child in a group of its own" gone "${first_pids[@]}"
if [ -n "$two" ] && ready "$two"; then
  second_pids=("${PIDS[@]}")
  t0="$(now)"; kill -TERM "$pid"
  perl -e 'sleep 15; kill 9, $ARGV[0]' "$pid" "$TOKEN" & GUARD=$!
  wait "$pid"; rc=$?; elapsed="$(since "$t0")"
  kill "$GUARD" 2>/dev/null; wait "$GUARD" 2>/dev/null
  check "sandbox $mode: SIGTERM in the second attempt: exit 130 within 5 s (took ${elapsed}s), cancelled before the run started" \
    eval '[ "$rc" -eq 130 ] && within "$elapsed" 0 5 && grep -qx "ds-worker: cancelled before the run started" "$TMP/stderr"'
  check "sandbox $mode: and nothing of the second attempt is left, and no run folder" eval 'gone "${second_pids[@]}" && [ -z "$(ls -A "$DS_STATE_DIR/runs")" ]'
else
  kill -9 "$pid" 2>/dev/null
  check "sandbox $mode: the second attempt started, with three live processes" false
fi
finish
