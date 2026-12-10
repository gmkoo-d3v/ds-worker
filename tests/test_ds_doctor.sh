#!/usr/bin/env bash
# ds-doctor: --config shows the effective settings; the checks name what install.sh must fix.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stub_opencode
export DS_WORKER_SANDBOX=off   # its own checks are at the end; elsewhere it must not decide the result

# A stub curl: 200 while up, a connection failure while $TMP/curl-down exists.
cat >"$TMP/bin/curl" <<'STUB'
#!/usr/bin/env bash
cat >/dev/null
[ -f "$TMP/curl-down" ] && exit 7
printf '200'
STUB
chmod +x "$TMP/bin/curl"

DOC="$SKILL/bin/ds-doctor"
run() { RC=0; "$DOC" "$@" >"$TMP/out" 2>"$TMP/err" || RC=$?; }
healthy() { mkdir -p "$XDG_CONFIG_HOME/opencode/agent"; cp "$SKILL"/agents/*.md "$XDG_CONFIG_HOME/opencode/agent/"; mkdir -p "$XDG_CONFIG_HOME/opencode/skills/worker/references"; cp "$SKILL/SKILL.md" "$XDG_CONFIG_HOME/opencode/skills/worker/"; cp "$SKILL"/references/*.md "$XDG_CONFIG_HOME/opencode/skills/worker/references/"; }

# A file value, a key left at its default, and a key that is no longer a setting.
printf 'DS_MAX_RUNTIME=99\nDS_REMOVED_KEY=whatever\n' >"$DS_CONFIG"

run --config
check "--config exits 0" [ "$RC" -eq 0 ]
check "an environment value and its source are shown" grep -q 'DS_MODEL .*local/model .*environment' "$TMP/out"
check "a file value and its source are shown"        grep -q 'DS_MAX_RUNTIME .*99 .*config file' "$TMP/out"
check "a default value and its source are shown"     grep -q 'DS_IDLE_TIMEOUT .*1200 .*default' "$TMP/out"
check "a key that is no longer a setting is named"   grep -q 'unused: DS_REMOVED_KEY (no longer a setting; delete the line)' "$TMP/out"

healthy
run
check "a healthy setup exits 0" [ "$RC" -eq 0 ]
DS_MODEL_ENDPOINT=http://stub/v1 run; check "a model server that answers is fine" [ "$RC" -eq 0 ]
STUB_AGENTS="$(jq 'map(.permissions += [{action: "shell", resource: "*", effect: "allow"}])' "$TMP/agents.json")" run
check "a loosened agent fails and is named" grep -q '^FAIL  agent ds-explorer: has more permissions' "$TMP/out"
run --nope; check "an unknown option is refused" [ "$RC" -eq 2 ]
NODE_OPTIONS="--require $(old_node)" run
check "an old Node: exit 2 and a plain message" \
  [ "$RC" -eq 2 -a "$(cat "$TMP/err")" = "ds-doctor: Node.js 18 or newer is needed (this is v12.22.9)" ]
run
check "and reports the worker agent ok" grep -q '^ok    agent ds-worker' "$TMP/out"

healthy; printf 'stale\n' >>"$XDG_CONFIG_HOME/opencode/agent/ds-explorer.md"
run
check "a stale agent copy fails" [ "$RC" -eq 1 ]
check "and names it, pointing at install.sh" grep -q '^FAIL  agent ds-explorer is the current version' "$TMP/out"

healthy; run
check "the OpenCode skill copy is reported current" grep -q '^ok    OpenCode skill worker is the current version' "$TMP/out"
printf 'stale\n' >>"$XDG_CONFIG_HOME/opencode/skills/worker/SKILL.md"; run
check "a stale OpenCode skill copy fails" [ "$RC" -eq 1 ]
check "and names install.sh" grep -q '^FAIL  OpenCode skill worker is the current version.*install.sh' "$TMP/out"
healthy; REF="$(find "$XDG_CONFIG_HOME/opencode/skills/worker/references" -name '*.md' | head -n 1)"
printf 'stale\n' >>"$REF"; run
check "a stale OpenCode reference doc fails" [ "$RC" -eq 1 ]
check "and reports OpenCode skill worker out of date" grep -q '^FAIL  OpenCode skill worker is the current version' "$TMP/out"

healthy
export DS_MODEL=missing/model
run
check "a model missing from opencode models fails" [ "$RC" -eq 1 ]
check "and names the missing model" grep -q '^FAIL  opencode models lists missing/model' "$TMP/out"
export DS_MODEL=local/model

healthy
export DS_MODEL_ENDPOINT="http://127.0.0.1:1/v1?token=sekret"
touch "$TMP/curl-down"
run
check "an unreachable endpoint fails" [ "$RC" -eq 1 ]
check "and describes the endpoint without printing the raw URL" \
  eval 'grep -q "^FAIL  the model server answers (http (loopback, port 1))" "$TMP/out" && ! grep -qF "sekret" "$TMP/out" && ! grep -qF "127.0.0.1:1" "$TMP/out"'
run --config
check "--config redacts DS_MODEL_ENDPOINT" \
  eval 'grep -q "DS_MODEL_ENDPOINT .*(set) .*config file\|DS_MODEL_ENDPOINT .*(set) .*environment" "$TMP/out" && ! grep -qF "sekret" "$TMP/out" && ! grep -qF "127.0.0.1:1" "$TMP/out"'
DS_MODEL_ENDPOINT="localhost:8000/v1" run
check "a scheme-less DS_MODEL_ENDPOINT fails URL check without printing it" \
  eval '[ "$RC" -eq 1 ] && grep -q "^FAIL  the model server endpoint is a valid http:// or https:// URL" "$TMP/out" && ! grep -qF "localhost:8000" "$TMP/out"'
rm -f "$TMP/curl-down"; unset DS_MODEL_ENDPOINT
healthy; DS_MODEL_ENDPOINT=http://127.0.0.1:1/v1 DS_MODEL_API_KEY_ENV=MISSING_KEY run
check "a missing DS_MODEL_API_KEY_ENV var is reported distinctly" \
  eval '[ "$RC" -eq 1 ] && grep -q "^FAIL  DS_MODEL_API_KEY_ENV names .MISSING_KEY." "$TMP/out"'
healthy; OPENCODE_CONFIG_CONTENT='{"agent":{"ds-explorer":{"permission":[{"action":"shell","resource":"*","effect":"allow"}]}}}' run
check "OPENCODE_CONFIG_CONTENT in env is ignored by ds-doctor" [ "$RC" -eq 0 ]

run; check "with the sandbox off it says so" grep -qx -- '--    worker sandbox: off' "$TMP/out"
if [ "$(uname)" = Darwin ] && sandbox-exec -p '(version 1)(allow default)' /usr/bin/true 2>/dev/null; then
  healthy; DS_WORKER_SANDBOX=on run
  check "the worker sandbox can be applied" eval '[ "$RC" -eq 0 ] && grep -qx "ok    the worker sandbox can be applied" "$TMP/out"'
  # Inside another sandbox, sandbox-exec cannot apply its own (exit 71).
  RC=0; DS_WORKER_SANDBOX=on sandbox-exec -p '(version 1)(allow default)(deny file-write* (subpath "/private/var/empty/ds-none"))' "$DOC" >"$TMP/out" 2>"$TMP/err" || RC=$?
  check "a sandbox that cannot be applied fails, with the reason" eval '[ "$RC" -eq 1 ] && grep -qxF "FAIL  the worker sandbox can be applied: sandbox-exec: sandbox_apply: Operation not permitted (DS_WORKER_SANDBOX=off removes every boundary of the worker; ask the user first)" "$TMP/out"'
elif [ "$(uname)" != Darwin ]; then
  healthy; DS_WORKER_SANDBOX=on run
  check "DS_WORKER_SANDBOX=on reports macOS sandbox-exec requirement off-macOS" \
    eval '[ "$RC" -eq 1 ] && grep -q "DS_WORKER_SANDBOX=on needs macOS (sandbox-exec)" "$TMP/out"'
fi
mkdir -p "$DS_STATE_DIR/runs/x-worker/work"; rm -f "$TMP/opencode.calls"
cd "$DS_STATE_DIR/runs/x-worker/work" || exit 1; RC=9; run; cd "$TMP" || exit 1
check "ds-doctor in a folder inside DS_STATE_DIR skips its OpenCode checks, says so, and fails" \
  eval '[ "$RC" -eq 1 ] && grep -q "^FAIL  OpenCode checks skipped: this folder is inside DS_STATE_DIR" "$TMP/out" && [ ! -e "$TMP/opencode.calls" ]'
finish
