#!/usr/bin/env bash
# cancellation and time limits stop everything the run started.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stub_opencode
export HOME="$TMP/home"; mkdir -p "$HOME"

STUB_RUN='(touch "$TMP/started"; sleep 4; echo late >"$TMP/late") & wait'; STUB_TEXT=""
"$SKILL/bin/ds-worker" explorer --quiet x & pid=$!
for _ in $(seq 1 50); do [ -e "$TMP/started" ] && break; sleep 0.2; done; kill -TERM "$pid"; wait "$pid"; rc=$?
check "a cancelled run exits 130" [ "$rc" -eq 130 -a -e "$TMP/started" ]
sleep 5; check "and nothing it started survives" [ ! -e "$TMP/late" ]
ds explorer --quiet --max-runtime 1 x
check "a run that hits the max limit exits 124" [ "$RC" -eq 124 ]
sleep 5; check "and nothing it started survives either" [ ! -e "$TMP/late" ]
finish
