#!/usr/bin/env bash
# time limits: idle, max runtime, progress notices.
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
finish
