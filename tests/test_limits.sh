#!/usr/bin/env bash
# time limits and cancellation: idle, max runtime, and the session left behind.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stub_opencode
export HOME="$TMP/home"; mkdir -p "$HOME"

STUB_RUN='sleep 20'; start=$SECONDS; ds explorer --json --quiet --idle-timeout 1 x
check "an idle run gives up with IDLE_TIMEOUT, in time" [ "$RC" -eq 124 -a "$(field .outcome)$(field .session_stop)" = IDLE_TIMEOUTnull -a $((SECONDS - start)) -lt 10 ]

STUB_RUN='while :; do echo "{}"; sleep 0.2; done'
ds explorer --json --quiet --idle-timeout 0 --max-runtime 2 x
check "a stream that never goes quiet gives up with MAX_RUNTIME" [ "$RC" -eq 124 -a "$(field .outcome)" = MAX_RUNTIME ]

rm -f "$TMP/argv"; STUB_RUN="" ds explorer --max-runtime 0 x
check "--max-runtime 0 is refused, before anything runs" eval '[ "$RC" -eq 2 ] && [ ! -e "$TMP/argv" ] && grep -q "greater than zero" "$TMP/stderr"'

STUB_RUN='for i in 1 2 3 4; do echo "{}"; sleep 1; done'; STUB_TEXT="$EXPLORER_REPORT"
ds explorer --json --quiet --idle-timeout 2 x
check "output keeps a run alive" [ "$RC" -eq 0 -a "$(field .outcome)" = CLEAN_RESULT ]

STUB_RUN='sleep 3' STUB_TEXT="$EXPLORER_REPORT"; ds explorer --progress-interval 1 x
check "--progress-interval says that it is still running" grep -q 'still running' "$TMP/stderr"
ds explorer --progress-interval 0 x; check "and 0 turns that off" eval '! grep -q "still running" "$TMP/stderr"'

STUB_RUN='(touch "$TMP/started"; sleep 4; echo late >"$TMP/late") & wait'; STUB_TEXT=""
"$SKILL/bin/ds-worker" explorer --quiet x & pid=$!
for _ in $(seq 1 50); do [ -e "$TMP/started" ] && break; sleep 0.2; done; kill -TERM "$pid"; wait "$pid"; rc=$?
check "a cancelled run exits 130" [ "$rc" -eq 130 -a -e "$TMP/started" ]
sleep 5; check "and nothing it started survives" [ ! -e "$TMP/late" ]
ds explorer --quiet --max-runtime 1 x
check "a run that hits the max limit exits 124" [ "$RC" -eq 124 ]
sleep 5; check "and nothing it started survives either" [ ! -e "$TMP/late" ]

# OpenCode starts its server and shells in process groups of their own.
STUB_RUN='trap "sleep 0.5; touch \"$TMP/closed\"; exit" TERM; perl -e "setpgrp(0,0); sleep 4; open F, q(>), q($TMP/late)" & sleep 20 & wait'
ds explorer --quiet --max-runtime 1 x
check "a run may close down properly first" [ -e "$TMP/closed" ]
if ps -axo pid= >/dev/null 2>&1; then
  sleep 5; check "a child in another process group is stopped too" [ ! -e "$TMP/late" ]
else check "where ps is forbidden, it says so" grep -q 'cannot list processes' "$TMP/stderr"; fi

# Every run uses --standalone: its session lives in its private server, which dies with the run. The session id
# comes from the event stream, which the model writes, so it is never sent to the shared background service.
export STUB_SERVICE=http://x STUB_ACTIVE='["ses_fixture"]'
STUB_RUN='echo "{\"sessionID\":\"ses_fixture\"}"; sleep 20'
mkdir -p "$TMP/proj"
for role in explorer worker; do
  rm -f "$TMP/opencode.calls"
  STUB_TEXT="$WORKER_REPORT" ds "$role" --dir "$TMP/proj" --json --quiet --max-runtime 1 x
  check "$role: a run given up sends nothing to the shared service, and session_stop is null" \
    eval '[ "$RC" -eq 124 ] && [ "$(field .session_stop)" = null ] && ! grep -qE "^(service status|api )" "$TMP/opencode.calls"'
done
unset STUB_SERVICE STUB_ACTIVE
STUB_RUN=""; STUB_TEXT="$EXPLORER_REPORT"
ds explorer --json --quiet x
check "a run that ended by itself has no session_stop" [ "$RC" -eq 0 -a "$(field .session_stop)" = null ]
finish
