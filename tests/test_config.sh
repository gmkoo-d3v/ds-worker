#!/usr/bin/env bash
# The settings module in a throwaway TMP: file, environment, defaults, quoting, keys, and a link.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
export HOME="$TMP/home"
stub_opencode
unset DS_MODEL DS_MODEL_CRITIC DS_MODEL_ENDPOINT DS_MODEL_API_KEY_ENV DS_IDLE_TIMEOUT DS_MAX_RUNTIME DS_STATE_DIR
value() { node --input-type=module -e 'const c = await import(process.argv[1]), k = process.argv[2];
  process.stdout.write(k === "DS_KEYS" ? c.KEYS.join(" ") : c.loadConfig()[k])' "$SKILL/lib/config.mjs" "$1"; }

printf 'DS_IDLE_TIMEOUT=77\n' >"$TMP/config"
check "a file value is used"                          [ "$(value DS_IDLE_TIMEOUT)" = 77 ]
check "an environment value beats the file"           [ "$(DS_IDLE_TIMEOUT=99 value DS_IDLE_TIMEOUT)" = 99 ]
check "a default applies when neither is set"         [ "$(value DS_MAX_RUNTIME)" = 3600 ]

printf 'DS_MODEL_ENDPOINT=http://one/v1\nDS_MODEL_ENDPOINT = "http://two/v1" # a comment\nDS_MODEL_ENDPOINT=\nDS_MODEL=provider/model#high\nDS_MODEL_CRITIC='"'"'other/model'"'"'\n' >"$TMP/config"
check "the last non-empty line wins, quotes and a comment are removed" [ "$(value DS_MODEL_ENDPOINT)" = http://two/v1 ]
check "provider/model#high keeps its #high"           [ "$(value DS_MODEL)" = 'provider/model#high' ]
check "DS_MODEL is not confused with DS_MODEL_CRITIC" [ "$(value DS_MODEL_CRITIC)" = other/model ]

printf 'DS_STATE_DIR="/x/project #2/state" # note\n' >"$TMP/config"
check "a quoted value keeps its # and spaces, and a note after the quote is dropped" \
  eval 'DS_CONFIG="$TMP/config" "$SKILL/bin/ds-doctor" --config | grep -q "DS_STATE_DIR  */x/project #2/state  *config file"'

printf 'DS_STATE_DIR=~/state\n' >"$TMP/config"
check "~ in DS_STATE_DIR becomes \$HOME"              [ "$(value DS_STATE_DIR)" = "$HOME/state" ]

printf 'DS_MODEL=$(touch %s/pwned)\n' "$TMP" >"$TMP/config"
value DS_MODEL >/dev/null
check "a command in the file never runs"              [ ! -e "$TMP/pwned" ]

check "config.example and DS_KEYS name the same keys" \
  [ "$(grep -oE '^#DS_[A-Z_]+=' "$SKILL/config.example" | tr -d '#=' | sort | tr '\n' ' ')" = "$(value DS_KEYS | tr ' ' '\n' | sort | tr '\n' ' ')" ]

mkdir -p "$XDG_CONFIG_HOME/ds-worker"; echo DS_MODEL=there/m >"$XDG_CONFIG_HOME/ds-worker/config"
check "the file's usual place is found" [ "$(unset DS_CONFIG; value DS_MODEL)" = there/m ]
mkdir -p "$TMP/elsewhere"; ln -s "$SKILL/bin/ds-worker" "$TMP/elsewhere/ds-worker"
check "ds-worker --help works through a symlink and shows --idle-timeout" \
  bash -c '"$TMP/elsewhere/ds-worker" --help 2>&1 | grep -q -- --idle-timeout'
finish
