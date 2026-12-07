#!/usr/bin/env bash
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stub_opencode
export HOME="$TMP/home"; mkdir -p "$HOME"
cd "$TMP/work" || exit 1
LEFT=""
mine() { case "$(ps -o command= -p "$1" 2>/dev/null)" in *"sleep 308"*|*"$TMP/bin/opencode"*) return 0 ;; esac; return 1; }
reap() {
  local f p
  for f in "$TMP"/state*/runs/*/tmp/check.*; do [ -f "$f" ] && LEFT="$LEFT $(cat "$f")"; done
  for p in $LEFT; do mine "$p" && kill -9 "$p" 2>/dev/null; done
}
trap 'reap; chmod -R u+w "$TMP"; rm -rf "$TMP"' EXIT

HANG='n=$(($(ls "$TMPDIR" | grep -c "^check\.") + 1)); perl -e "setpgrp(0,0); sleep 308" & own=$!; sleep 308 & echo "$$ $! $own" >"$TMPDIR/.check" && mv "$TMPDIR/.check" "$TMPDIR/check.$n"; trap "" TERM; wait'
now() { perl -MTime::HiRes=clock_gettime,CLOCK_MONOTONIC -e 'printf "%.2f\n", clock_gettime(CLOCK_MONOTONIC)'; }
since() { awk -v a="$(now)" -v b="$1" 'BEGIN { printf "%.2f\n", a - b }'; }
alive() { local p; for p in "$@"; do kill -0 "$p" 2>/dev/null && return 0; done; return 1; }
all_alive() { local p; [ "$#" -gt 0 ] || return 1; for p in "$@"; do kill -0 "$p" 2>/dev/null || return 1; done; }
gone() { [ "$#" -gt 0 ] || return 1; for _ in $(seq 1 10); do alive "$@" || return 0; sleep 0.1; done; return 1; }
first() { local f; for _ in $(seq 1 "$1"); do for f in $2; do [ -e "$f" ] && { echo "$f"; return 0; }; done; sleep 0.1; done; return 1; }
within() { [[ "$1" =~ ^[0-9]*\.?[0-9]+$ ]] && awk -v e="$1" -v lo="$2" -v hi="$3" 'BEGIN { exit !(e >= lo && e < hi) }'; }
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

STUB_CHECK="$HANG" "$SKILL/bin/ds-worker" worker --quiet x 2>"$TMP/stderr" & pid=$!
if ! one="$(first 150 "$DS_STATE_DIR/runs/*/tmp/check.1")" || ! ready "$one"; then
  kill -9 "$pid" 2>/dev/null; check "sandbox $mode: the agent check started, with three live processes, one in a group of its own" false; cat "$TMP/stderr"; finish
fi
first_pids=("${PIDS[@]}")
t0="$(now)"
two="$(first 450 "${one%.1}.2")"
interval="$(since "$t0")"
check "sandbox $mode: an attempt that hangs is given up after its 30 s and 3 s of grace, then the check tries again (after ${interval}s)" \
  eval '[ -n "$two" ] && within "$interval" 29.5 35'
check "sandbox $mode: nothing the timed-out attempt started is left: the check, its child, its child in a group of its own" gone "${first_pids[@]}"
if [ -n "$two" ] && ready "$two"; then
  second_pids=("${PIDS[@]}")
  t0="$(now)"; kill -TERM "$pid"
  perl -e 'sleep 15; kill 9, $ARGV[0]' "$pid" & guard=$!
  wait "$pid"; rc=$?; elapsed="$(since "$t0")"
  kill "$guard" 2>/dev/null; wait "$guard" 2>/dev/null
  check "sandbox $mode: SIGTERM in the second attempt: exit 130 within 5 s (took ${elapsed}s)" eval '[ "$rc" -eq 130 ] && within "$elapsed" 0 5'
  check "sandbox $mode: and nothing of the second attempt is left" gone "${second_pids[@]}"
else
  kill -9 "$pid" 2>/dev/null
  check "sandbox $mode: the second attempt started, with three live processes" false
fi
finish
