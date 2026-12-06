#!/usr/bin/env bash
# The settings file through the commands: ds-doctor --config, and ds-worker through a link. The parsing itself is in tests/unit/config.test.mts.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
export HOME="$TMP/home"
stub_opencode
unset DS_MODEL DS_MODEL_CRITIC DS_MODEL_ENDPOINT DS_MODEL_API_KEY_ENV DS_IDLE_TIMEOUT DS_MAX_RUNTIME DS_STATE_DIR

printf 'DS_STATE_DIR="/x/project #2/state" # note\n' >"$TMP/config"
check "ds-doctor --config shows a quoted value with its # and spaces, from the config file" \
  eval 'DS_CONFIG="$TMP/config" "$SKILL/bin/ds-doctor" --config | grep -q "DS_STATE_DIR  */x/project #2/state  *config file"'

mkdir -p "$TMP/elsewhere"; ln -s "$SKILL/bin/ds-worker" "$TMP/elsewhere/ds-worker"
check "ds-worker --help works through a symlink and shows --idle-timeout" \
  bash -c '"$TMP/elsewhere/ds-worker" --help 2>&1 | grep -q -- --idle-timeout'
finish
