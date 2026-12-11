#!/usr/bin/env bash
# Inputs and failures that the Bash version handled and the TypeScript port at
# first did not (found by an independent review, 2026-12-05). Each check passes on
# the Bash version too.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stub_opencode
export HOME="$TMP/home" GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
mkdir -p "$HOME"
cat >"$TMP/bin/curl" <<'STUB'
#!/usr/bin/env bash
cat >/dev/null
while [ $# -gt 0 ]; do [ "$1" != -o ] || printf '%s' "${STUB_BODY:-}" >"$2"; shift; done
printf '%s' "${STUB_HTTP:-200}"
STUB
chmod +x "$TMP/bin/curl"
no_trace() { ! grep -qE '^ +at |^Error: |node:internal' "$1"; }   # a message, not a Node stack trace

# ---- the watchdog ----
export STUB_TEXT="$EXPLORER_REPORT" STUB_RUN='for f in "$DS_STATE_DIR"/runs/*.ndjson; do mv "$f" "$f.x"; sleep 0.6; mv "$f.x" "$f"; done; sleep 3; touch "$TMP/late"'
ds explorer --json --quiet --max-runtime 2 x; sleep 4
check "a log that is moved during the run: the time limit still ends it" [ "$RC" -eq 124 -a ! -e "$TMP/late" ]
export STUB_RUN=""
echo kept >"$TMP/victim"; ln -s "$TMP/victim" "$TMP/planted.log"
node --input-type=module -e "import { runWithWatchdog } from '$SKILL/lib/process-watchdog.mjs';
  await runWithWatchdog(['true'], { cwd: '$TMP', stdout: '$TMP/planted.log', stderr: '$TMP/fresh.err' }, { idle: 0, max: 5, progress: 0 }, new AbortController().signal)" 2>/dev/null; rc=$?
check "a log name that exists already, a link too, is not opened" [ "$rc" -ne 0 -a "$(cat "$TMP/victim")" = kept ]
node --input-type=module -e "import { runWithWatchdog } from '$SKILL/lib/process-watchdog.mjs';
  await runWithWatchdog(['true'], { cwd: '$TMP', stdout: '$TMP/fresh.out', stderr: '$TMP/planted.log' }, { idle: 0, max: 5, progress: 0 }, new AbortController().signal)" 2>/dev/null; rc=$?
check "nor for stderr" [ "$rc" -ne 0 -a "$(cat "$TMP/victim")" = kept ]
rm -f "$TMP/planted.log" "$TMP/fresh.out" "$TMP/fresh.err"

# ---- the folder the caller is in ----
mkdir -p "$TMP/A" "$TMP/B"; echo from-A >"$TMP/A/note"; echo from-B >"$TMP/B/note"
(cd "$TMP/B" && PWD="$TMP/A" "$SKILL/bin/ds-worker" explorer --quiet --file note x >/dev/null 2>&1)
check "a relative --file is read where the caller is, whatever a stale PWD says" [ "$(cat "$(sed -n '/^--file$/{n;p;q;}' "$TMP/argv")")" = from-B ]
rm -f "$TMP/argv"; (cd "$TMP" && "$SKILL/bin/ds-worker" worker --quiet --dir missing/.. x >/dev/null 2>"$TMP/err"); rc=$?
check "--dir through a folder that does not exist is refused" [ "$rc" -eq 2 -a ! -e "$TMP/argv" ]
mkdir -p "$TMP/B/state"; ln -s "$TMP/B" "$TMP/link"
(cd "$TMP/link" && DS_STATE_DIR=state "$SKILL/bin/ds-worker" explorer --json --quiet x >"$TMP/out" 2>/dev/null)
check "a relative DS_STATE_DIR keeps the linked name the caller used" grep -q "^$TMP/link/state/runs/" <(jq -r .raw_log "$TMP/out")

# ---- what a writing run changed ----
mkdir -p "$TMP/repo/sub" && cd "$TMP/repo" && git init -q . && echo 1 >sub/a && git add -A && git commit -qm x
export STUB_TEXT="$WORKER_REPORT" STUB_RUN='rm -r sub; echo f >sub'
ds worker --json --quiet x
check "a tracked folder replaced by a file is listed, not a crash" [ "$RC" -eq 0 -a "$(field '.changed_files | tojson')" = '["sub","sub/a"]' ]
rm -rf sub; git checkout -q -- sub
export STUB_RUN='touch "$(printf "\356\200\200")" "$(printf "\360\237\232\200")"'
ds worker --json --quiet x
check "changed_files are in byte order" [ "$(field '.changed_files | map(explode[0]) | tojson')" = '[57344,128640]' ]
git clean -fdq; export STUB_RUN=""
worker_runs() { find "$DS_STATE_DIR/runs" -mindepth 1 -maxdepth 1 -name '*-worker' | wc -l | tr -d ' '; }
before="$(worker_runs)"
STUB_AGENTS='[]' DS_WORKER_SANDBOX=off ds worker --quiet x
check "a run that cannot start leaves no run folder and no stack trace" \
  eval '[ "$RC" -eq 2 ] && [ "$(worker_runs)" = "$before" ] && no_trace "$TMP/stderr"'
if [ "$(uname)" = Darwin ]; then
  STUB_CONFIG='[{"type": "document", "path": "/p", "info": {"providers": {"local": {"settings": {"baseURL": "no URL"}}}}}]' \
    DS_WORKER_SANDBOX=on ds worker --quiet x
  check "a sandbox that cannot be prepared (no port for the model): exit 3, no run folder, no stack trace" \
    eval '[ "$RC" -eq 3 ] && [ "$(worker_runs)" = "$before" ] && no_trace "$TMP/stderr"'
fi
cd "$TMP" || exit 1

# ---- output ----
export STUB_TEXT="" STUB_RUN='printf "\377\n"'; "$SKILL/bin/ds-worker" explorer --raw --quiet x >"$TMP/out" 2>/dev/null
check "--raw passes the bytes on unchanged" [ "$(od -An -tx1 -N2 "$TMP/out" | tr -d ' ')" = ff0a ]
export STUB_RUN="" STUB_TEXT=$'a\n\n'; "$SKILL/bin/ds-worker" explorer --quiet x >"$TMP/out" 2>/dev/null
check "a report that ends in newlines is printed with one" [ "$(od -An -tx1 "$TMP/out" | tr -d ' ')" = 610a ]
NODE_OPTIONS=--max-old-space-size=32 STUB_TEXT="$WORKER_REPORT" ds worker --quiet --dir "$TMP/A" --verify 'yes line | head -n 1000000; echo last; exit 7' x
check "a long failing --verify log: exit 5 and its last line" [ "$RC" -eq 5 -a "$(tail -n 1 "$TMP/stderr")" = last ]

# ---- arguments and settings ----
export STUB_TEXT="$EXPLORER_REPORT"
printf abc | "$SKILL/bin/ds-worker" explorer --quiet - - >/dev/null 2>"$TMP/err"; rc=$?
check "a second - reads nothing, so there is no prompt" [ "$rc" -eq 2 -a "$(cat "$TMP/err")" = "ds-worker: no prompt given" ]
rm -f "$TMP/argv"
printf 'suffix\n' | "$SKILL/bin/ds-worker" explorer --quiet "prefix" - >/dev/null 2>"$TMP/err"; rc=$?
check '"prefix" - passes both prefix and stdin' eval '[ "$rc" -eq 0 ] && grep -q "prefix suffix" "$TMP/argv"'
printf 'ignored\n' | "$SKILL/bin/ds-worker" explorer --quiet - - "trailing" >/dev/null 2>"$TMP/err"; rc=$?
check '- - trailing is refused immediately' [ "$rc" -eq 2 -a "$(cat "$TMP/err")" = "ds-worker: no prompt given" ]
ds explorer --max-runtime 999999999999999999999 x
check "a time limit beyond 64 bits is refused" [ "$RC" -eq 2 ]
printf 'DS_MODEL=local/model\n' >"$TMP/config"; chmod 000 "$TMP/config"
DS_MODEL_CRITIC=local/model DS_MODEL_ENDPOINT=http://stub/v1 DS_MODEL_API_KEY_ENV=KEY KEY=k DS_IDLE_TIMEOUT=60 DS_MAX_RUNTIME=60 ds explorer x
chmod 600 "$TMP/config"
check "an unreadable settings file does not stop a run when the environment sets everything" [ "$RC" -eq 0 ]

# ---- what OpenCode and the model server send ----
STUB_AGENTS="$(jq -c 'map(.permissions = [null] + .permissions)' "$TMP/agents.json")" ds explorer x
check "a null rule before the deny-all rule does not hide the agent" [ "$RC" -eq 0 ]
export STUB_TEXT="" STUB_RUN='echo "{\"sessionID\":123,\"type\":\"tool\",\"part\":{\"tool\":{\"name\":\"read\"}}}"'
ds explorer --json --quiet x
check "a session id and a tool that are not strings are kept, as jq keeps them" [ "$(field '{session, tools} | tojson')" = '{"session":123,"tools":[{"name":"read"}]}' ]
export STUB_TEXT="" STUB_RUN='echo "{\"sessionID\":\"\",\"type\":\"tool\",\"part\":{\"tool\":{\"name\":\"read\"}}}"'
ds explorer --json --quiet x
check "an empty sessionID string is ignored" [ "$RC" -eq 4 -a "$(field '{session, tools} | tojson')" = '{"session":null,"tools":[{"name":"read"}]}' ]
STUB_AGENTS="$(jq -c 'map(.mode = "")' "$TMP/agents.json")" ds explorer x
check "an empty agent mode is refused" [ "$RC" -eq 2 ]
STUB_TEXT="$EXPLORER_REPORT" STUB_AGENTS="$(jq -c 'map(.permissions += [{"action":"external_directory","resource":"*","effect":"deny"},{"action":"external_directory","resource":"/private/var/folders/*/*/T/ds-worker-*/opencode","effect":"allow"},{"action":"external_directory","resource":"/private/var/folders/*/*/T/ds-worker-*/opencode/**","effect":"allow"},{"action":"external_directory","resource":"/run/user/*/ds-worker-*/opencode","effect":"allow"}])' "$TMP/agents.json")" ds explorer x
check "scoped per-run 0700 ds-worker temp external_directory patterns are allowed for read-only" [ "$RC" -eq 0 ]
STUB_TEXT="$EXPLORER_REPORT" STUB_AGENTS="$(jq -c 'map(.permissions += [{"action":"external_directory","resource":"*","effect":"deny"},{"action":"external_directory","resource":"/private/var/folders/*/*/T/opencode","effect":"allow"}])' "$TMP/agents.json")" ds explorer x
check "shared host .../T/opencode external_directory allow is refused" eval '[ "$RC" -eq 2 ] && grep -q "has more permissions" "$TMP/stderr"'
STUB_TEXT="$EXPLORER_REPORT" STUB_AGENTS="$(jq -c 'map(.permissions += [{"action":"external_directory","resource":"*","effect":"deny"},{"action":"external_directory","resource":"/tmp/opencode","effect":"allow"}])' "$TMP/agents.json")" ds explorer x
check "shared /tmp/opencode external_directory allow is refused" eval '[ "$RC" -eq 2 ] && grep -q "has more permissions" "$TMP/stderr"'
STUB_TEXT="$WORKER_REPORT" STUB_AGENTS="$(jq -c 'map(.permissions += [{"action":"external_directory","resource":"*","effect":"deny"},{"action":"external_directory","resource":"/private/var/folders/*/*/T/ds-worker-*/opencode","effect":"allow"}])' "$TMP/agents.json")" DS_WORKER_SANDBOX=off ds worker --dir "$TMP/work" x
check "ds-worker refuses even per-run 0700 external_directory allow" eval '[ "$RC" -eq 2 ] && grep -q "has more permissions" "$TMP/stderr"'
STUB_TEXT="$EXPLORER_REPORT" STUB_AGENTS="$(jq -c 'map(.permissions += [{"action":"external_directory","resource":"/tmp/**","effect":"allow"}])' "$TMP/agents.json")" ds explorer x
check "broad /tmp/** external_directory allow is refused" eval '[ "$RC" -eq 2 ] && grep -q "has more permissions" "$TMP/stderr"'
STUB_TEXT="$EXPLORER_REPORT" STUB_AGENTS="$(jq -c 'map(.permissions += [{"action":"external_directory","resource":"*","effect":"allow"}])' "$TMP/agents.json")" ds explorer x
check "wildcard external_directory allow is refused" eval '[ "$RC" -eq 2 ] && grep -q "has more permissions" "$TMP/stderr"'
if [ "$(uname)" = Darwin ] && node -e 'const fs = require("fs"), os = require("os"); process.exit(/^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/.test(fs.realpathSync.native(os.tmpdir())) ? 0 : 1)'; then
  STUB_TEXT="$EXPLORER_REPORT" STUB_RUN='printf "%s\n" "$TMPDIR" >"$TMP/rtmp"; stat -f "%Lp" "$TMPDIR" >"$TMP/rmode"' ds explorer --dir "$TMP/work" x
  check "reader gets isolated 0700 TMPDIR on macOS and cleans it up" \
    eval '[ "$RC" -eq 0 ] && grep -qE "^/private/var/folders/[^/]+/[^/]+/T/ds-worker-" "$TMP/rtmp" && [ "$(cat "$TMP/rmode")" = 700 ] && [ ! -e "$(cat "$TMP/rtmp")" ]'
  STUB_TEXT="" STUB_RUN='printf "%s\n" "$TMPDIR" >"$TMP/rtmp2"' ds explorer --dir "$TMP/work" x
  check "reader cleans up isolated TMPDIR even when run fails" \
    eval '[ "$RC" -eq 4 ] && [ ! -e "$(cat "$TMP/rtmp2")" ]'
fi
TMPDIR=/tmp STUB_TEXT="$EXPLORER_REPORT" STUB_RUN='printf "%s\n" "$TMPDIR" >"$TMP/rtmp3"' ds explorer --dir "$TMP/work" x
check "reader falls back to inherited TMPDIR when /tmp is used" eval '[ "$RC" -eq 0 ] && [ "$(cat "$TMP/rtmp3")" = /tmp ]'
export STUB_RUN="" DS_MODEL_ENDPOINT=http://stub/v1
STUB_BODY=$'\357\273\277{"choices":[{"message":{"content":"ok"}}]}' ds direct --json x
check "a reply that starts with a byte order mark is read" [ "$RC" -eq 0 -a "$(field .text)" = ok ]
STUB_HTTP=500 STUB_BODY="$(printf 'x%.0s' $(seq 1 499))😀" ds direct --json x
check "an HTTP error is cut at a character, not inside one" [ "$(field '.errors[0] | endswith("😀")')" = true ]
unset DS_MODEL_ENDPOINT; mkdir -p "$XDG_CONFIG_HOME/opencode"
printf '\357\273\277{"provider":{"local":{"options":{"baseURL":"http://stub/v1"}}}}' >"$XDG_CONFIG_HOME/opencode/opencode.jsonc"
STUB_BODY='{"choices":[{"message":{"content":"ok"}}]}' ds direct x
check "an opencode.jsonc that starts with a byte order mark is read" [ "$RC" -eq 0 ]
rm "$XDG_CONFIG_HOME/opencode/opencode.jsonc"; ln -s opencode.jsonc "$XDG_CONFIG_HOME/opencode/opencode.jsonc"
ds direct x
check "an opencode.jsonc that cannot be read is a refusal, not a stack trace" eval '[ "$RC" -eq 2 ] && no_trace "$TMP/stderr"'
rm "$XDG_CONFIG_HOME/opencode/opencode.jsonc"

# ---- ds-doctor and install.sh ----
mkdir -p "$XDG_CONFIG_HOME/opencode/agent"; mkfifo "$TMP/fifo"; ln -s "$TMP/fifo" "$XDG_CONFIG_HOME/opencode/agent/ds-explorer.md"
"$SKILL/bin/ds-doctor" >"$TMP/out" 2>&1 & pid=$!
for _ in $(seq 1 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.2; done
if kill -0 "$pid" 2>/dev/null; then kill "$pid"; check "ds-doctor does not wait on an agent that is a link to a pipe" false
else check "ds-doctor does not wait on an agent that is a link to a pipe" grep -q '^FAIL  agent ds-explorer is the current version' "$TMP/out"; fi
mkfifo "$TMP/config-fifo"; DS_CONFIG="$TMP/config-fifo" "$SKILL/bin/ds-doctor" --config >"$TMP/out" 2>&1 & pid=$!
for _ in $(seq 1 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.2; done
if kill -0 "$pid" 2>/dev/null; then kill "$pid"; check "a settings file that is a pipe is not waited on" false
else check "a settings file that is a pipe is not waited on" grep -q 'DS_MODEL ' "$TMP/out"; fi
mkdir -p "$TMP/locked"; echo DS_MODEL=x/y >"$TMP/locked/config"; chmod 000 "$TMP/locked"
DS_CONFIG="$TMP/locked/config" "$SKILL/bin/ds-doctor" --config >"$TMP/out" 2>"$TMP/err"; rc=$?
check "ds-doctor --config with a settings file in a folder it cannot enter: no stack trace" \
  eval '[ "$rc" -eq 0 ] && ! grep -qE "at file://|Node.js v" "$TMP/err"'
chmod 755 "$TMP/locked"
mkfifo "$TMP/inst-fifo"; HOME="$TMP/fifohome" DS_CONFIG="$TMP/inst-fifo" "$ROOT/install.sh" --model local/m >"$TMP/out" 2>"$TMP/err" & pid=$!
for _ in $(seq 1 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.2; done
if kill -0 "$pid" 2>/dev/null; then kill "$pid"; check "install.sh on a settings file that is a pipe refuses, it does not wait" false
else wait "$pid"; rc=$?; check "install.sh on a settings file that is a pipe refuses, it does not wait" \
  eval '[ "$rc" -ne 0 ] && [ "$(wc -l <"$TMP/err")" -eq 1 ] && grep -q "is not a regular file" "$TMP/err"'; fi
INST="$TMP/inst"; mkdir -p "$INST/home"; cp -R "$ROOT/install.sh" "$ROOT/skills" "$INST/"
ln -s "$INST" "$TMP/current"
HOME="$INST/home" XDG_CONFIG_HOME="$INST/home/.config" DS_CONFIG="$INST/home/.config/ds-worker/config" "$TMP/current/install.sh" >/dev/null 2>&1
check "install.sh through a linked checkout links to the name it was started by" \
  [ "$(readlink "$INST/home/.local/bin/ds-worker")" = "$TMP/current/skills/worker/bin/ds-worker" ]
printf '# caf\351\nDS_MODEL=local/old\n' >"$INST/home/.config/ds-worker/config"
HOME="$INST/home" XDG_CONFIG_HOME="$INST/home/.config" DS_CONFIG="$INST/home/.config/ds-worker/config" "$INST/install.sh" --model local/new >/dev/null 2>&1
check "install.sh keeps the bytes of the rest of the settings file" [ "$(head -n 1 "$INST/home/.config/ds-worker/config" | od -An -tx1 | tr -d ' ')" = 2320636166e90a ]
mkdir -p "$TMP/bad"; touch "$TMP/bad/.local"
HOME="$TMP/bad" "$INST/install.sh" >/dev/null 2>"$TMP/err"; rc=$?
check "install.sh that cannot create a folder: a message, not a stack trace" eval '[ "$rc" -ne 0 ] && no_trace "$TMP/err"'
finish
