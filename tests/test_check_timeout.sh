#!/usr/bin/env bash
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stub_opencode
export HOME="$TMP/home"; mkdir -p "$HOME"
cd "$TMP/work" || exit 1
LEFT=""
reap() {
  local f
  for f in "$TMP"/state*/runs/*/tmp/check.*; do [ -f "$f" ] && LEFT="$LEFT $(cat "$f")"; done
  for f in $LEFT; do kill -9 "$f" 2>/dev/null; done
}
trap 'reap; chmod -R u+w "$TMP"; rm -rf "$TMP"' EXIT

HANG='n=$(($(ls "$TMPDIR" | grep -c "^check\.") + 1)); perl -e "setpgrp(0,0); sleep 300" & own=$!; sleep 300 & echo "$$ $! $own" >"$TMPDIR/check.$n"; trap "" TERM; wait'
now() { perl -MTime::HiRes=time -e 'printf "%.2f\n", time'; }
alive() { local p; for p in "$@"; do kill -0 "$p" 2>/dev/null && return 0; done; return 1; }
gone() { for _ in $(seq 1 10); do alive "$@" || return 0; sleep 0.1; done; return 1; }
first() { local f; for _ in $(seq 1 "$1"); do for f in $2; do [ -e "$f" ] && { echo "$f"; return 0; }; done; sleep 0.1; done; return 1; }

mode=off
if [ "$(uname)" = Darwin ]; then
  if sandbox-exec -p '(version 1)(allow default)' /usr/bin/true 2>/dev/null; then mode=on
  else echo "SKIP sandbox-exec cannot run here (inside another sandbox?): the check is tested without the sandbox"; fi
fi
export DS_WORKER_SANDBOX="$mode"

STUB_CHECK="$HANG" "$SKILL/bin/ds-worker" worker --quiet x 2>"$TMP/stderr" & pid=$!
if ! one="$(first 150 "$DS_STATE_DIR/runs/*/tmp/check.1")"; then
  kill -9 "$pid" 2>/dev/null; check "sandbox $mode: the agent check started" false; cat "$TMP/stderr"; finish
fi
read -r -a first_pids <"$one"; LEFT="$LEFT ${first_pids[*]}"
t0="$(now)"
two="$(first 450 "${one%.1}.2")"
check "sandbox $mode: an attempt that hangs is given up after its 30 s and the check tries again (after $(echo "$(now) - $t0" | bc)s)" [ -n "$two" ]
check "sandbox $mode: nothing the timed-out attempt started is left: the check, its child, its child in a group of its own" gone "${first_pids[@]}"
second_pids=()
[ -z "$two" ] || { read -r -a second_pids <"$two"; LEFT="$LEFT ${second_pids[*]}"; }
t0="$(now)"; kill -TERM "$pid"
perl -e 'sleep 15; kill 9, $ARGV[0]' "$pid" & guard=$!
wait "$pid"; rc=$?; elapsed="$(echo "$(now) - $t0" | bc)"
kill "$guard" 2>/dev/null; wait "$guard" 2>/dev/null
check "sandbox $mode: SIGTERM in the second attempt: exit 130 within 5 s (took ${elapsed}s)" \
  eval '[ "$rc" -eq 130 ] && awk -v e="$elapsed" "BEGIN { exit !(e < 5) }"'
check "sandbox $mode: and nothing of the second attempt is left" eval '[ "${#second_pids[@]}" -eq 3 ] && gone "${second_pids[@]}"'
finish
