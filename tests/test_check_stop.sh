#!/usr/bin/env bash
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stub_opencode
export HOME="$TMP/home"; mkdir -p "$HOME"
cd "$TMP/work" || exit 1
TOKEN="dsfix$$r$RANDOM$RANDOM"; export TOKEN
LEFT=""; DRIVERS=""
mine() {
  case "$(ps -o command= -p "$1" 2>/dev/null)" in *"$TOKEN"*|*"$TMP/bin/opencode"*) return 0 ;; esac
  [ "$(ps -o ppid= -p "$1" 2>/dev/null | tr -d ' ')" = "$$" ]
}
reap() {
  local f p
  for f in "$TMP"/state*/runs/*/tmp/check.* "$TMP"/state*/runs/*/tmp/bg "$TMP"/[xdw]tmp/check.*; do [ -f "$f" ] && LEFT="$LEFT $(cat "$f")"; done
  for p in $LEFT $DRIVERS; do mine "$p" && kill -9 "$p" 2>/dev/null; done
}
trap 'reap; chmod -R u+w "$TMP"; rm -rf "$TMP"' EXIT

HANG='n=$(($(ls "$TMPDIR" | grep -c "^check\.") + 1)); trap "" TERM; perl -e "setpgrp(0,0); sleep 307" "$TOKEN" & own=$!; perl -e "sleep 307" "$TOKEN" & echo "$$ $! $own" >"$TMPDIR/.check" && mv "$TMPDIR/.check" "$TMPDIR/check.$n"; wait'
num() { [[ "$1" =~ ^[0-9]+(\.[0-9]+)?$ ]]; }
now() { perl -MTime::HiRes=clock_gettime,CLOCK_MONOTONIC -e 'printf "%.3f\n", clock_gettime(CLOCK_MONOTONIC)'; }
since() { local b; b="$(now)"; if num "$1" && num "$b"; then awk -v a="$1" -v b="$b" 'BEGIN { printf "%.2f\n", b - a }'; else echo "no-clock"; return 1; fi; }
alive() { local p s; for p in "$@"; do s="$(ps -o stat= -p "$p" 2>/dev/null | tr -d ' ')"; [ -n "$s" ] && [ "${s#Z}" = "$s" ] && return 0; done; return 1; }
all_alive() { local p; [ "$#" -gt 0 ] || return 1; for p in "$@"; do alive "$p" || return 1; done; }
retire() { local p keep=""; for p in $LEFT; do alive "$p" && keep="$keep $p"; done; LEFT="$keep"; }
gone() {
  local p; [ "$#" -gt 0 ] || return 1
  for p in "$@"; do [[ "$p" =~ ^[0-9]+$ ]] || return 1; done
  for _ in $(seq 1 10); do alive "$@" || { retire; return 0; }; sleep 0.1; done; return 1
}
first() { local f; for _ in $(seq 1 "$1"); do for f in $2; do [ -e "$f" ] && { echo "$f"; return 0; }; done; sleep 0.1; done; return 1; }
no_temp() { ! compgen -G "$1/oc-*" >/dev/null; }
under() { num "$1" && awk -v e="$1" -v b="$2" 'BEGIN { exit !(e < b) }'; }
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
  perl -e 'sleep 15; kill 9, $ARGV[0]' "$pid" "$TOKEN" & guard=$!; DRIVERS="$DRIVERS $guard"
  wait "$pid"; RC=$?
  ELAPSED="$(since "$t0")"
  kill "$guard" 2>/dev/null; wait "$guard" 2>/dev/null
}

hang() {
  local what="$1" sig="$2" pid f
  export DS_STATE_DIR="$TMP/state-$DS_WORKER_SANDBOX-$3"
  STUB_CHECK="$HANG" "$SKILL/bin/ds-worker" worker --quiet x 2>"$TMP/stderr" & pid=$!; DRIVERS="$DRIVERS $pid"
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

export ORPHAN_PL='my $p = fork; if ($p == 0) { sleep 307; exit 0 } setpgrp($p, $p); open my $f, ">", "$ENV{TMPDIR}/orphan"; print $f $p; close $f;'

modes=(off)
if [ "$(uname)" = Darwin ]; then
  if sandbox-exec -p '(version 1)(allow default)' /usr/bin/true 2>/dev/null; then modes+=(on)
  else echo "SKIP sandbox-exec cannot run here (inside another sandbox?): the sandboxed check is not tested"; fi
fi

for mode in "${modes[@]}"; do
  export DS_WORKER_SANDBOX="$mode"
  hang "sandbox $mode, SIGTERM during the agent check" TERM term
  hang "sandbox $mode, SIGINT during the agent check" INT int
  hang "sandbox $mode, SIGHUP during the agent check" HUP hup

  for try in 1 2 3; do
    export DS_STATE_DIR="$TMP/state-$mode-race$try"; rm -f "$TMP/go"
    STUB_CHECK='perl -e "sleep 307" "$TOKEN" & echo "$$ $!" >"$TMPDIR/.check" && mv "$TMPDIR/.check" "$TMPDIR/check.1"; until [ -e "$TMP/go" ]; do sleep 0.01; done' \
      "$SKILL/bin/ds-worker" worker --quiet x 2>"$TMP/stderr" & pid=$!; DRIVERS="$DRIVERS $pid"
    if f="$(first 150 "$DS_STATE_DIR/runs/*/tmp/check.1")"; then
      read -r -a pids <"$f"; LEFT="$LEFT ${pids[*]}"
      live=no
      if [ "${#pids[@]}" -eq 2 ] && all_alive "${pids[@]}" && [ "$(ps -o pgid= -p "${pids[1]}" | tr -d ' ')" = "${pids[0]}" ]; then live=yes; fi
      stop TERM "$pid" "$TMP/go"
      check "sandbox $mode, SIGTERM as the check ends by itself (try $try): the check and its child were alive in one group when the signal was sent; exit 130, and the child is gone" \
        eval '[ "$live" = yes ] && [ "$RC" -eq 130 ] && gone "${pids[1]}"'
    else kill -9 "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; check "sandbox $mode, race try $try: the check started" false; fi
  done

  export DS_STATE_DIR="$TMP/state-$mode-fifo"; rm -f "$TMP/swapped"
  SWAP='for d in "${TMPDIR%/tmp}"/oc-* "$TMPDIR"/oc-*; do [ -d "$d" ] || continue; if rm -f "$d/stdout" 2>/dev/null && mkfifo "$d/stdout" 2>/dev/null; then : >"$TMP/swapped" 2>/dev/null || : >"$TMPDIR/swapped"; else : >"$TMPDIR/refused"; fi; done'
  STUB_TEXT="$WORKER_REPORT" STUB_CHECK="$SWAP" "$SKILL/bin/ds-worker" worker --quiet x >/dev/null 2>"$TMP/stderr" & pid=$!; DRIVERS="$DRIVERS $pid"
  t0="$(now)"; perl -e 'sleep 15; kill 9, $ARGV[0]' "$pid" "$TOKEN" & guard=$!; DRIVERS="$DRIVERS $guard"
  wait "$pid"; RC=$?; ELAPSED="$(since "$t0")"; kill "$guard" 2>/dev/null; wait "$guard" 2>/dev/null
  if [ "$mode" = on ]; then
    check "sandbox on: the check cannot replace the files ds-worker reads its answer from, and the run goes on (${ELAPSED}s)" \
      eval '[ "$RC" -eq 0 ] && under "$ELAPSED" 10 && [ -n "$(ls "$DS_STATE_DIR"/runs/*/tmp/refused 2>/dev/null)" ] && [ -z "$(ls "$DS_STATE_DIR"/runs/*/tmp/swapped 2>/dev/null)" ]'
  else
    check "sandbox off: a check that swaps its answer for a FIFO does not hang ds-worker (${ELAPSED}s)" \
      eval '[ -e "$TMP/swapped" ] && [ "$RC" -eq 2 ] && under "$ELAPSED" 10 && grep -q "is not listed" "$TMP/stderr"'
  fi

  export DS_STATE_DIR="$TMP/state-$mode-done"
  STUB_TEXT="$WORKER_REPORT" STUB_CHECK='perl -e "sleep 307" "$TOKEN" & echo $! >"$TMPDIR/bg"' ds worker --json --quiet x
  bg="$(cat "$DS_STATE_DIR"/runs/*/tmp/bg 2>/dev/null)"; LEFT="$LEFT $bg"
  check "sandbox $mode: a check that ended by itself leaves no child behind" eval '[ "$RC" -eq 0 ] && [ -n "$bg" ] && gone "$bg"'

  export DS_STATE_DIR="$TMP/state-$mode-orphan"
  STUB_TEXT="$WORKER_REPORT" STUB_CHECK='perl -e "$ORPHAN_PL" "$TOKEN"' ds worker --json --quiet x
  orphan="$(cat "$DS_STATE_DIR"/runs/*/tmp/orphan 2>/dev/null)"; LEFT="$LEFT $orphan"
  check "sandbox $mode: a check that ended by itself leaves no child in a process group of its own whose parent has ended" \
    eval '[ "$RC" -eq 0 ] && [ -n "$orphan" ] && gone "$orphan"'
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
SLOW_MARK="$TMP/slow" NODE_OPTIONS="--require=$TMP/slow.cjs" STUB_AGENTS='[]' "$SKILL/bin/ds-worker" worker --quiet x 2>"$TMP/stderr" & pid=$!; DRIVERS="$DRIVERS $pid"
if first 150 "$TMP/slow" >/dev/null; then
  stop TERM "$pid"
  check "SIGTERM while ds-worker reads the check's answer: exit 130 within 5 s (took ${ELAPSED}s), cancelled before the run started, no run folder, and no further attempt" \
    eval '[ "$RC" -eq 130 ] && under "$ELAPSED" 5 && grep -qx "ds-worker: cancelled before the run started" "$TMP/stderr" && [ -z "$(ls -A "$DS_STATE_DIR/runs")" ] && [ "$(grep -c "^debug agents" "$TMP/opencode.calls")" -eq 1 ]'
else kill -9 "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; check "the slowed read was reached" false; fi
mkdir -p "$TMP/vtmp"; rm -f "$TMP/slow"
SLOW_MARK="$TMP/slow" SLOW_SKIP=1 NODE_OPTIONS="--require=$TMP/slow.cjs" STUB_AGENTS='[]' TMPDIR="$TMP/vtmp" "$SKILL/bin/ds-doctor" >/dev/null 2>&1 & pid=$!; DRIVERS="$DRIVERS $pid"
if first 150 "$TMP/slow" >/dev/null; then
  stop TERM "$pid"
  check "ds-doctor, SIGTERM while it reads the check's answer: exit 130, not 143, within 5 s (took ${ELAPSED}s), no temporary folder left" \
    eval '[ "$RC" -eq 130 ] && under "$ELAPSED" 5 && no_temp "$TMP/vtmp"'
else kill -9 "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; check "ds-doctor: the slowed read was reached" false; fi

export DS_WORKER_SANDBOX=off DS_STATE_DIR="$TMP/state-explorer"; mkdir -p "$TMP/xtmp"
STUB_CHECK="$HANG" TMPDIR="$TMP/xtmp" "$SKILL/bin/ds-worker" explorer --quiet x 2>"$TMP/stderr" & pid=$!; DRIVERS="$DRIVERS $pid"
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
STUB_CHECK="$HANG" TMPDIR="$TMP/dtmp" "$SKILL/bin/ds-doctor" >/dev/null 2>&1 & pid=$!; DRIVERS="$DRIVERS $pid"
if f="$(first 150 "$TMP/dtmp/check.1")" && ready "$f"; then
  stop INT "$pid"
  check "ds-doctor, SIGINT during the agent check: exit 130 within 5 s (took ${ELAPSED}s)" eval '[ "$RC" -eq 130 ] && under "$ELAPSED" 5'
  check "ds-doctor: nothing the check started is left" gone "${PIDS[@]}"
  check "ds-doctor: the check's temporary folder is removed" no_temp "$TMP/dtmp"
else kill -9 "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; check "ds-doctor: the agent check started" false; fi
mkdir -p "$TMP/rtmp"
export DS_WORKER_SANDBOX=off DS_STATE_DIR="$TMP/state-reviewer"
STUB_CHECK="$HANG" TMPDIR="$TMP/rtmp" "$SKILL/bin/ds-worker" reviewer --quiet x 2>"$TMP/stderr" & pid=$!; DRIVERS="$DRIVERS $pid"
if f="$(first 150 "$TMP/rtmp/check.1")" && ready "$f"; then
  stop TERM "$pid"
  check "reviewer, SIGTERM during the agent check: exit 130 within 5 s (took ${ELAPSED}s), cancelled before the run started" \
    eval '[ "$RC" -eq 130 ] && under "$ELAPSED" 5 && grep -qx "ds-worker: cancelled before the run started" "$TMP/stderr"'
  check "reviewer: nothing the check started is left, and its temporary folder is removed" eval 'gone "${PIDS[@]}" && no_temp "$TMP/rtmp"'
else kill -9 "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; check "reviewer: the agent check started" false; fi

cat >"$TMP/verdict.cjs" <<'JS'
const lastIndexOf = Array.prototype.lastIndexOf;
let sent = false;
Array.prototype.lastIndexOf = function (value, ...rest) {
  if (!sent && value === true && this.length > 0 && this.every((item) => typeof item === "boolean")) {
    sent = true;
    process.kill(process.pid, process.env.HOOK_SIGNAL);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
  }
  return lastIndexOf.call(this, value, ...rest);
};
JS
cat >"$TMP/between.cjs" <<'JS'
const fs = require("node:fs"), lstat = fs.lstatSync;
let sent = false;
fs.lstatSync = function (p, ...rest) {
  if (!sent && typeof p === "string" && p.endsWith(`/opencode/agent/${process.env.HOOK_AT || "ds-explorer"}.md`)) {
    sent = true;
    process.kill(process.pid, process.env.HOOK_SIGNAL);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
  }
  return lstat.call(this, p, ...rest);
};
require("node:module").syncBuiltinESMExports();
JS
export DS_WORKER_SANDBOX=off DS_STATE_DIR="$TMP/state-doctor"
for hook in verdict between; do
  when="while it judges an agent's permissions"; [ "$hook" = verdict ] || when="between two agent checks"
  for sig in TERM HUP; do
    rm -f "$TMP/opencode.calls"
    RC=0; HOOK_SIGNAL="SIG$sig" NODE_OPTIONS="--require=$TMP/$hook.cjs" "$SKILL/bin/ds-doctor" >/dev/null 2>&1 || RC=$?
    check "ds-doctor, SIG$sig $when: exit 130 (got $RC), and no further check starts" \
      eval '[ "$RC" -eq 130 ] && [ "$(grep -c "^debug agents" "$TMP/opencode.calls")" -eq 1 ]'
  done
done
rm -f "$TMP/opencode.calls"
RC=0; HOOK_AT=ds-worker HOOK_SIGNAL=SIGTERM NODE_OPTIONS="--require=$TMP/between.cjs" "$SKILL/bin/ds-doctor" >/dev/null 2>&1 || RC=$?
check "ds-doctor, SIGTERM after its last agent check, during its last synchronous steps: exit 130 (got $RC)" \
  eval '[ "$RC" -eq 130 ] && [ "$(grep -c "^debug agents" "$TMP/opencode.calls")" -eq 4 ]'
if [ "$(uname)" = Darwin ]; then
  export DS_STATE_DIR="$TMP/state-stuck"
  STUB_CHECK=': >"$TMPDIR/stuck"; chflags uchg "$TMPDIR/stuck"; '"$HANG" "$SKILL/bin/ds-worker" worker --quiet x 2>"$TMP/stderr" & pid=$!; DRIVERS="$DRIVERS $pid"
  if f="$(first 150 "$DS_STATE_DIR/runs/*/tmp/check.1")" && ready "$f"; then
    stop TERM "$pid"
    check "a run folder that cannot be removed is named: exit 130, and the file left is printed" \
      eval '[ "$RC" -eq 130 ] && grep -q "ds-worker: could not remove .*/tmp/stuck" "$TMP/stderr" && grep -qx "ds-worker: cancelled before the run started" "$TMP/stderr"'
  else kill -9 "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; check "the check with a file it cannot remove started" false; fi
  chflags -R nouchg "$DS_STATE_DIR" 2>/dev/null
fi
for sig in TERM HUP; do
  export DS_STATE_DIR="$TMP/state-wverdict-$sig"; rm -f "$TMP/opencode.calls"
  HOOK_SIGNAL="SIG$sig" NODE_OPTIONS="--require=$TMP/verdict.cjs" ds worker --quiet x
  check "ds-worker, SIG$sig while it judges the agent's permissions: exit 130, cancelled before the run started, no run and no run folder" \
    eval '[ "$RC" -eq 130 ] && grep -qx "ds-worker: cancelled before the run started" "$TMP/stderr" && ! grep -q "^run " "$TMP/opencode.calls" && [ -z "$(ls -A "$DS_STATE_DIR/runs")" ]'
done

export DS_WORKER_SANDBOX=off DS_STATE_DIR="$TMP/state-big"; rm -f "$TMP/opencode.calls"
perl -e 'local $/; open my $f, "<", $ARGV[0]; my $j = <$f>; print $j, " " x (16 * 1024 * 1024 - length $j), "garbage"' "$TMP/agents.json" >"$TMP/big.json"
STUB_CHECK='cat "$TMP/big.json"; exit 0' ds worker --quiet x
check "an answer larger than 16 MiB is refused, not read in part, and the check is not repeated" \
  eval '[ "$RC" -eq 2 ] && grep -q "answered with more than 16 MiB" "$TMP/stderr" && [ "$(grep -c "^debug agents" "$TMP/opencode.calls")" -eq 1 ] && ! grep -q "^run " "$TMP/opencode.calls"'
rm -f "$TMP/big.json"

mkdir -p "$TMP/ztmp"; export DS_STATE_DIR="$TMP/state-locked"
STUB_CHECK='for d in "$TMPDIR"/oc-*; do rm -f "$d/stdout"; mkdir -p "$d/stdout/in"; chmod 000 "$d/stdout"; done' TMPDIR="$TMP/ztmp" ds explorer --quiet x
check "a check that puts a folder it locked in place of its answer is refused as not listed, and its temporary folder is still removed" \
  eval '[ "$RC" -eq 2 ] && grep -q "is not listed" "$TMP/stderr" && no_temp "$TMP/ztmp"'
chmod -R u+rwx "$TMP/ztmp" 2>/dev/null

export DS_WORKER_SANDBOX=off DS_STATE_DIR="$TMP/state-stdin"; rm -f "$TMP/prompt"; mkfifo "$TMP/prompt"
( exec 3>"$TMP/prompt"; printf 'a partial prompt' >&3; perl -e 'sleep 30' "$TOKEN" ) & feeder=$!; DRIVERS="$DRIVERS $feeder"
"$SKILL/bin/ds-worker" worker - <"$TMP/prompt" 2>"$TMP/stderr" & pid=$!; DRIVERS="$DRIVERS $pid"
sleep 2
stop TERM "$pid"
check "SIGTERM while ds-worker waits for the rest of its prompt on stdin: exit 130 within 2 s (took ${ELAPSED}s), cancelled before the run started, nothing copied" \
  eval '[ "$RC" -eq 130 ] && under "$ELAPSED" 2 && grep -qx "ds-worker: cancelled before the run started" "$TMP/stderr" && ! grep -q "copied" "$TMP/stderr"'
kill "$feeder" 2>/dev/null; wait "$feeder" 2>/dev/null

cat >"$TMP/listeners.cjs" <<'JS'
const fs = require("node:fs");
let live = 0;
const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;
EventTarget.prototype.addEventListener = function (type, ...rest) { if (type === "abort") live += 1; return add.call(this, type, ...rest); };
EventTarget.prototype.removeEventListener = function (type, ...rest) { if (type === "abort") live -= 1; return remove.call(this, type, ...rest); };
process.on("SIGTERM", () => { fs.writeFileSync(process.env.HOOK_OUT, String(live)); });
JS
export DS_WORKER_SANDBOX=off DS_STATE_DIR="$TMP/state-eof"; rm -f "$TMP/abort-listeners"
printf 'a prompt' | HOOK_OUT="$TMP/abort-listeners" NODE_OPTIONS="--require=$TMP/listeners.cjs" STUB_CHECK="$HANG" "$SKILL/bin/ds-worker" worker --quiet - 2>"$TMP/stderr" & pid=$!; DRIVERS="$DRIVERS $pid"
if f="$(first 150 "$DS_STATE_DIR/runs/*/tmp/check.1")" && ready "$f"; then
  stop TERM "$pid"
  check "a prompt read from stdin to its end leaves no listener on the cancellation behind: a later signal reads nothing again ($(cat "$TMP/abort-listeners" 2>/dev/null) left)" \
    eval '[ "$RC" -eq 130 ] && [ "$(cat "$TMP/abort-listeners" 2>/dev/null)" = 0 ]'
else kill -9 "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; check "the check after a prompt from stdin started" false; fi

cat >"$TMP/output.cjs" <<'JS'
const name = process.env.HOOK_STREAM === "error" ? "error" : "log";
const original = console[name];
let sent = false;
console[name] = function (...args) {
  const result = original.apply(this, args);
  if (!sent) { sent = true; process.kill(process.pid, "SIGTERM"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); }
  return result;
};
JS
RC=0; NODE_OPTIONS="--require=$TMP/output.cjs" "$SKILL/bin/ds-doctor" --config >/dev/null 2>&1 || RC=$?
check "ds-doctor --config, SIGTERM while it prints: exit 130 (got $RC)" [ "$RC" -eq 130 ]
RC=0; HOOK_STREAM=error NODE_OPTIONS="--require=$TMP/output.cjs" "$SKILL/bin/ds-doctor" --bogus >/dev/null 2>&1 || RC=$?
check "ds-doctor with a wrong argument, SIGTERM while it prints its usage: exit 130 (got $RC)" [ "$RC" -eq 130 ]

HOOK="$(launcher_hook)"
printf '#!/bin/bash\nexec perl -e "sleep 60" "%s"\n' "$TOKEN" >"$TMP/stuck-launcher"; chmod +x "$TMP/stuck-launcher"
export DS_STATE_DIR="$TMP/state-probe"
doctor_on() {
  local t0 guard pid
  t0="$(now)"
  DS_WORKER_SANDBOX=on FAKE_LAUNCHER="$TMP/stuck-launcher" NODE_OPTIONS="--require=$HOOK $*" "$SKILL/bin/ds-doctor" >"$TMP/doctor.out" 2>&1 & pid=$!; DRIVERS="$DRIVERS $pid"
  perl -e 'sleep 30; kill 9, $ARGV[0]' "$pid" "$TOKEN" & guard=$!; DRIVERS="$DRIVERS $guard"
  wait "$pid"; RC=$?; ELAPSED="$(since "$t0")"
  kill "$guard" 2>/dev/null; wait "$guard" 2>/dev/null
}
doctor_on
check "ds-doctor: a sandbox probe that hangs is given up after 10 s and reported (exit $RC, ${ELAPSED}s)" \
  eval '[ "$RC" -eq 1 ] && under "$ELAPSED" 20 && grep -q "did not finish in 10 s" "$TMP/doctor.out"'
HOOK_AT=ds-worker HOOK_SIGNAL=SIGTERM doctor_on "--require=$TMP/between.cjs"
check "ds-doctor, SIGTERM after its last agent check: no further blocking step starts; exit 130 within 5 s (took ${ELAPSED}s)" \
  eval '[ "$RC" -eq 130 ] && under "$ELAPSED" 5'

piped() {
  local late="$1" reader filler guard t0
  export DS_WORKER_SANDBOX=off DS_STATE_DIR="$TMP/state-pipe-$late"
  rm -f "$TMP/pipe" "$TMP/piped" "$TMP/release"; mkfifo "$TMP/pipe"
  ( exec 3<"$TMP/pipe"; until [ -e "$TMP/release" ]; do sleep 0.05; done; cat <&3 >"$TMP/piped" ) & reader=$!; DRIVERS="$DRIVERS $reader"
  perl -e 'print STDERR "x" x 200000' 2>"$TMP/pipe" & filler=$!; DRIVERS="$DRIVERS $filler"
  STUB_CHECK="$HANG" "$SKILL/bin/ds-worker" worker --quiet x 2>"$TMP/pipe" & pid=$!; DRIVERS="$DRIVERS $pid"
  if ! f="$(first 150 "$DS_STATE_DIR/runs/*/tmp/check.1")" || ! ready "$f"; then
    kill -9 "$pid" 2>/dev/null; : >"$TMP/release"; wait "$pid" "$filler" "$reader" 2>/dev/null; return 1
  fi
  kill -TERM "$pid"
  perl -e 'sleep 20; kill 9, $ARGV[0]' "$pid" & guard=$!; DRIVERS="$DRIVERS $guard"
  for _ in $(seq 1 100); do [ -z "$(ls -A "$DS_STATE_DIR/runs")" ] && break; sleep 0.1; done
  t0="$(now)"
  if [ "$late" = soon ]; then sleep 0.3; : >"$TMP/release"; fi
  wait "$pid"; RC=$?; ELAPSED="$(since "$t0")"
  : >"$TMP/release"; kill "$guard" 2>/dev/null; wait "$guard" "$filler" "$reader" 2>/dev/null
}
if piped soon; then
  check "the cancellation line reaches a stderr pipe that was full when ds-worker wrote it (exit $RC)" \
    eval '[ "$RC" -eq 130 ] && grep -q "ds-worker: cancelled before the run started" "$TMP/piped"'
else check "the check started, with a full stderr pipe" false; fi
if piped never; then
  check "a stderr pipe that nobody reads does not hold ds-worker: exit 130 within 3.5 s of the cancellation (took ${ELAPSED}s)" \
    eval '[ "$RC" -eq 130 ] && under "$ELAPSED" 3.5'
else check "the check started, with a stderr pipe nobody reads" false; fi
finish
