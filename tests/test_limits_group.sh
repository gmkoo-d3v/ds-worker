#!/usr/bin/env bash
# a child in another process group, and the session left behind.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stub_opencode
export HOME="$TMP/home"; mkdir -p "$HOME"

# OpenCode starts its server and shells in process groups of their own.
STUB_RUN='trap "sleep 0.5; touch \"$TMP/closed\"; exit" TERM; perl -e "setpgrp(0,0); open S, q(>), q($TMP/pstarted); close S; sleep 4; open F, q(>), q($TMP/late)" & for _ in $(seq 1 40); do [ -e "$TMP/pstarted" ] && break; sleep 0.05; done; sleep 20 & wait'
ds explorer --quiet --max-runtime 3 x
check "a run may close down properly first" [ -e "$TMP/closed" ]
if ps -axo pid= >/dev/null 2>&1; then
  sleep 5; check "a child in another process group is stopped too" eval '[ -e "$TMP/pstarted" ] && [ ! -e "$TMP/late" ]'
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
