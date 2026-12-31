#!/usr/bin/env bash
# Edge cases for pure v3 ds-worker, watchdog, ds-doctor, and install.sh.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stub_v3
cd "$TMP/work" || exit 1
export HOME="$TMP/home" GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
mkdir -p "$HOME"
no_trace() { ! grep -qE '^ +at |^Error: |node:internal' "$1"; }

# ---- the watchdog ----
echo kept >"$TMP/victim"; ln -s "$TMP/victim" "$TMP/planted.log"
node --input-type=module -e "import { runWithWatchdog } from '$SKILL/lib/platform/process-watchdog.mjs';
  await runWithWatchdog(['true'], { cwd: '$TMP', stdout: '$TMP/planted.log', stderr: '$TMP/fresh.err' }, { idle: 0, max: 5, progress: 0 }, new AbortController().signal)" 2>/dev/null; rc=$?
check "a log name that exists already, a link too, is not opened" [ "$rc" -ne 0 -a "$(cat "$TMP/victim")" = kept ]
node --input-type=module -e "import { runWithWatchdog } from '$SKILL/lib/platform/process-watchdog.mjs';
  await runWithWatchdog(['true'], { cwd: '$TMP', stdout: '$TMP/fresh.out', stderr: '$TMP/planted.log' }, { idle: 0, max: 5, progress: 0 }, new AbortController().signal)" 2>/dev/null; rc=$?
check "nor for stderr" [ "$rc" -ne 0 -a "$(cat "$TMP/victim")" = kept ]
rm -f "$TMP/planted.log" "$TMP/fresh.out" "$TMP/fresh.err"

# ---- the folder the caller is in ----
mkdir -p "$TMP/A" "$TMP/B"; echo from-A >"$TMP/A/note"; echo from-B >"$TMP/B/note"
rm -f "$TMP/mock-called"
export STUB_TEXT="$EXPLORER_REPORT"
mock_set
(cd "$TMP/B" && PWD="$TMP/A" "$SKILL/bin/ds-worker" explorer --quiet --file note x >/dev/null 2>&1)
check "a relative --file is read where the caller is, whatever a stale PWD says" grep -q "from-B" "$TMP/mock-called"
rm -f "$TMP/mock-called"
(cd "$TMP" && "$SKILL/bin/ds-worker" worker --quiet --dir missing/.. x >/dev/null 2>"$TMP/err"); rc=$?
check "--dir through a folder that does not exist is refused" [ "$rc" -eq 2 -a ! -e "$TMP/mock-called" ]
mkdir -p "$TMP/B/state"; ln -s "$TMP/B" "$TMP/link"
(cd "$TMP/link" && DS_STATE_DIR=state "$SKILL/bin/ds-worker" explorer --dir "$TMP/A" --json --quiet x >"$TMP/out" 2>/dev/null)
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
DS_MODEL="" ds worker --quiet x
check "a run that cannot start leaves no run folder and no stack trace" \
  eval '[ "$RC" -eq 2 ] && [ "$(worker_runs)" = "$before" ] && no_trace "$TMP/stderr"'
cd "$TMP/work" || exit 1

# ---- output and removed flags ----
export STUB_RUN="" STUB_TEXT=$'a\n\n'
mock_set
"$SKILL/bin/ds-worker" explorer --quiet x >"$TMP/out" 2>/dev/null
check "a report that ends in newlines is printed with one" [ "$(od -An -tx1 "$TMP/out" | tr -d ' ')" = 610a ]
ds explorer --raw --quiet x
check "--raw is refused with exit 2" [ "$RC" -eq 2 ]
ds explorer --session s x
check "--session is refused with exit 2" [ "$RC" -eq 2 ]
ds explorer --continue x
check "--continue is refused with exit 2" [ "$RC" -eq 2 ]
NODE_OPTIONS="--max-old-space-size=32 ${NODE_OPTIONS:-}" STUB_TEXT="$WORKER_REPORT" ds worker --json --quiet --dir "$TMP/A" --verify 'yes line | head -n 600000; echo last; exit 7' x
check "a long (>2MiB) failing --verify log under 32MB heap: exit 5 and bounded log without OOM" \
  eval '[ "$RC" -eq 5 ] && [ "$(wc -c <"$(field .verify.log)")" -le 2200000 ]'
STUB_TEXT="$WORKER_REPORT" ds worker --quiet --dir "$TMP/A" --verify 'yes line | head -n 500; echo last; exit 7' x
check "a failing --verify log shows its last line" [ "$RC" -eq 5 -a "$(tail -n 1 "$TMP/stderr")" = last ]

# ---- arguments and settings ----
export STUB_TEXT="$EXPLORER_REPORT"
mock_set
printf abc | "$SKILL/bin/ds-worker" explorer --quiet - - >/dev/null 2>"$TMP/err"; rc=$?
check "a second - reads nothing, so there is no prompt" [ "$rc" -eq 2 -a "$(cat "$TMP/err")" = "ds-worker: no prompt given" ]
rm -f "$TMP/mock-called"
printf 'suffix\n' | "$SKILL/bin/ds-worker" explorer --quiet "prefix" - >/dev/null 2>"$TMP/err"; rc=$?
check '"prefix" - passes both prefix and stdin' eval '[ "$rc" -eq 0 ] && grep -q "prefix suffix" "$TMP/mock-called"'
printf 'ignored\n' | "$SKILL/bin/ds-worker" explorer --quiet - - "trailing" >/dev/null 2>"$TMP/err"; rc=$?
check '- - trailing is refused immediately' [ "$rc" -eq 2 -a "$(cat "$TMP/err")" = "ds-worker: no prompt given" ]
ds explorer --max-runtime 999999999999999999999 x
check "a time limit beyond 64 bits is refused" [ "$RC" -eq 2 ]
printf 'hello\n' | "$SKILL/bin/ds-worker" explorer --max-runtime 2592000 --quiet - >/dev/null 2>"$TMP/err"; rc=$?
check "a 30-day --max-runtime with stdin does not overflow 32-bit setTimeout" [ "$rc" -eq 0 ]
ds unknown-role --json x
check "bad role with --json emits JSON v2 refusal with sweep_ok and survivors" \
  eval '[ "$RC" -eq 2 ] && [ "$(field .schema_version)" = 2 ] && [ "$(field .outcome)" = REFUSED ] && [ "$(field .sweep_ok)" = true ] && [ "$(field ".survivors | length")" = 0 ]'
DS_MAX_RUNTIME=0 ds explorer --quiet - </dev/null
check "DS_MAX_RUNTIME=0 with stdin fails fast with exit 2" [ "$RC" -eq 2 ]
node -e '
const { spawn } = require("node:child_process");
const t0 = Date.now();
const p = spawn(process.argv[1], ["explorer", "--quiet", "-"], { env: { ...process.env, DS_MAX_RUNTIME: "0" }, stdio: ["pipe", "ignore", "ignore"] });
const timer = setTimeout(() => { p.kill("SIGKILL"); process.exit(1); }, 2500);
p.on("exit", (code) => { clearTimeout(timer); process.exit(code === 2 && Date.now() - t0 < 2500 ? 0 : 1); });
' "$SKILL/bin/ds-worker"
check "DS_MAX_RUNTIME=0 with open stdin fails fast without waiting" [ "$?" -eq 0 ]
printf 'DS_MODEL=local/model\n' >"$TMP/unreadable-cfg"; chmod 000 "$TMP/unreadable-cfg"
DS_CONFIG="$TMP/unreadable-cfg" ds explorer x
chmod 600 "$TMP/unreadable-cfg"
check "an unreadable settings file fails closed with exit 2 and no stack trace" \
  eval '[ "$RC" -eq 2 ] && no_trace "$TMP/stderr"'

# ---- ds-doctor and install.sh ----
mkfifo "$TMP/config-fifo"; DS_CONFIG="$TMP/config-fifo" "$SKILL/bin/ds-doctor" --config >"$TMP/out" 2>&1 & pid=$!
for _ in $(seq 1 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.2; done
if kill -0 "$pid" 2>/dev/null; then kill "$pid"; check "a settings file that is a pipe is not waited on" false
else check "a settings file that is a pipe is not waited on" grep -q '^FAIL  ' "$TMP/out"; fi

mkdir -p "$TMP/locked"; echo DS_MODEL=x/y >"$TMP/locked/config"; chmod 000 "$TMP/locked"
DS_CONFIG="$TMP/locked/config" "$SKILL/bin/ds-doctor" --config >"$TMP/out" 2>"$TMP/err"; rc=$?
check "ds-doctor --config with a settings file in a folder it cannot enter: no stack trace" \
  eval '! grep -qE "at file://|Node.js v" "$TMP/err"'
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
printf '# café\nDS_MODEL=local/old\n' >"$INST/home/.config/ds-worker/config"
HOME="$INST/home" XDG_CONFIG_HOME="$INST/home/.config" DS_CONFIG="$INST/home/.config/ds-worker/config" "$INST/install.sh" --model local/new >/dev/null 2>&1
check "install.sh keeps UTF-8 comments when updating a key" \
  cmp -s "$INST/home/.config/ds-worker/config" <(printf '# café\nDS_MODEL=local/new\n')
mkdir -p "$TMP/bad"; touch "$TMP/bad/.local"
HOME="$TMP/bad" "$INST/install.sh" >/dev/null 2>"$TMP/err"; rc=$?
check "install.sh that cannot create a folder: a message, not a stack trace" eval '[ "$rc" -ne 0 ] && no_trace "$TMP/err"'
finish
