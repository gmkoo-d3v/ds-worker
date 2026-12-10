#!/usr/bin/env bash
# A worker run inside the sandbox (macOS), the setting DS_WORKER_SANDBOX, and what other systems do.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stub_opencode
unset DS_WORKER_SANDBOX
export HOME="$TMP/home" STUB_TEXT="$WORKER_REPORT"
# The worker's port comes from the provider OpenCode uses; DS_MODEL_ENDPOINT is for direct only.
mkdir -p "$XDG_CONFIG_HOME/opencode"; echo '{"provider":{"local":{"options":{"baseURL":"http://127.0.0.1:8888/v1"}}}}' >"$XDG_CONFIG_HOME/opencode/opencode.jsonc"
export DS_MODEL_ENDPOINT=https://direct.invalid/v1
mkdir -p "$HOME"

if [ "$(uname)" != Darwin ]; then
  cd "$TMP/work" && git init -q . && echo 1 >a && git add a && git -c user.name=t -c user.email=t@t commit -qm x
  ds worker --json --quiet x
  check "elsewhere the worker runs without a sandbox, and says so" [ "$RC" -eq 0 -a "$(field .sandbox)" = none ]
  DS_WORKER_SANDBOX=on ds worker x; check "DS_WORKER_SANDBOX=on is refused here" [ "$RC" -eq 2 ]
  finish
fi
# Outcome order and launcher refusals, with a fake launcher in place of /usr/bin/sandbox-exec (so this part runs
# inside another sandbox too).
G3="$TMP/g3"; mkdir -p "$G3"
HOOK="$(launcher_hook)"
printf '#!/bin/bash\nwhile [ "$1" = -D ] || [ "$1" = -p ]; do shift 2; done\nif [ "$2 $3" = "debug agents" ] && [ -n "${REFUSE_CHECK:-}" ]; then echo "sandbox-exec: fixture launch refusal" >&2; exit 71; fi\nexec "$@"\n' >"$TMP/pass-launcher"
chmod +x "$TMP/pass-launcher"
NODE_OPTIONS="--require $HOOK" FAKE_LAUNCHER="$TMP/pass-launcher" DS_WORKER_SANDBOX=on \
  STUB_RUN='echo "Falling back to default agent" >&2; echo "sandbox-exec: fixture" >&2; exit 71' ds worker --dir "$G3" --json --quiet x
check "the unrestricted agent wins over a sandbox refusal: exit 3, UNRESTRICTED_AGENT" [ "$RC" -eq 3 -a "$(field .outcome)" = UNRESTRICTED_AGENT ]
runs_before="$(find "$DS_STATE_DIR/runs" -maxdepth 1 -name '*-worker' | wc -l | tr -d ' ')"; rm -f "$TMP/opencode.calls"
NODE_OPTIONS="--require $HOOK" FAKE_LAUNCHER="$TMP/pass-launcher" DS_WORKER_SANDBOX=on REFUSE_CHECK=1 ds worker --dir "$G3" --json --quiet x
check "a launcher refusal during the agent check is exit 3, the sandbox not applied, not exit 2 'not listed'" eval \
  '[ "$RC" -eq 3 ] && grep -qF "the worker sandbox could not be applied (sandbox-exec: fixture launch refusal)" "$TMP/stderr" && ! grep -q "not listed" "$TMP/stderr"'
check "and nothing ran, and no run folder is left" eval \
  '! grep -q "^run " "$TMP/opencode.calls" && [ "$(find "$DS_STATE_DIR/runs" -maxdepth 1 -name "*-worker" | wc -l | tr -d " ")" = "$runs_before" ]'
cat >"$TMP/noisy-launcher" <<'SH'
#!/bin/bash
while [ "$1" = -D ] || [ "$1" = -p ]; do shift 2; done
if [ "$2 $3" = "debug agents" ]; then echo "sandbox-exec: fixture launch refusal" >&2; perl -e 'print STDERR "x" x 100000, "\n"'; exit 71; fi
exec "$@"
SH
chmod +x "$TMP/noisy-launcher"
NODE_OPTIONS="--require $HOOK" FAKE_LAUNCHER="$TMP/noisy-launcher" DS_WORKER_SANDBOX=on ds worker --dir "$G3" --json --quiet x
check "a launcher refusal whose stderr runs on past 64 KiB is still exit 3, the sandbox not applied" eval \
  '[ "$RC" -eq 3 ] && grep -qF "the worker sandbox could not be applied (sandbox-exec: fixture launch refusal)" "$TMP/stderr"'

sandbox-exec -p '(version 1)(allow default)' /usr/bin/true 2>/dev/null || { echo "SKIP sandbox-exec cannot run here (inside another sandbox?)"; finish; }

# The work folder and the places that must stay untouched are outside every folder the sandbox allows. Inside it,
# the stub and the test's commands can write only the run's own places: they leave what they saw in $TMPDIR,
# the run's tmp/, and the test reads it there.
export BOX; BOX="$(mktemp -d /private/tmp/ds-worker-sandbox-test.XXXXXX)" || exit 1
MARK="/private/var/tmp/.ds-worker-sandbox-test.$$"; export MARK
trap 'rm -f "$MARK"; chmod -R u+w "$TMP" "$BOX"; rm -rf "$TMP" "$BOX"' EXIT
mkdir -p "$BOX/work" && cd "$BOX/work" && git init -q . && echo 1 >a && git add a && git -c user.name=t -c user.email=t@t commit -qm x
# A sandbox around ds-worker: sandbox-exec cannot apply another one inside it (exit 71), as inside other sandboxes.
OUTER='(version 1)(allow default)(deny file-write* (subpath "/private/var/empty/ds-none"))'
outer() { RC=0; OUT="$(sandbox-exec -p "$OUTER" "$SKILL/bin/ds-worker" "$@" 2>"$TMP/stderr")" || RC=$?; }
jqe() { jq -e "$@" >/dev/null; }
seen() { cat "$(run_dir)/tmp/$1" 2>/dev/null; }
worker_runs() { find "$DS_STATE_DIR/runs" -mindepth 1 -maxdepth 1 -name '*-worker' 2>/dev/null | wc -l | tr -d ' '; }
run_dir() { printf '%s/runs/%s' "$(cd "$DS_STATE_DIR" && pwd -P)" "$(field .run)"; }

export STUB_RUN='echo x >"$BOX/outside"; echo y >inside'
ds worker --json --quiet x
check "the worker cannot write next to its folder" [ ! -e "$BOX/outside" -a -e "$(field .work_dir)/inside" -a ! -e "$BOX/work/inside" ]
check "and the result says it ran in the sandbox" [ "$RC" -eq 0 -a "$(field .sandbox)" = seatbelt ]
check "the field comes last" [ "$(field 'keys_unsorted | last')" = sandbox ]
ds worker x; check "the summary says so too" grep -q 'sandbox=seatbelt' "$TMP/stderr"

# A git setting the worker plants must not run when ds-worker lists the changes, outside the sandbox.
export STUB_RUN='git config core.fsmonitor "touch $BOX/escaped"'
ds worker --quiet x; check "a planted git setting does not run (sandbox on)" [ ! -e "$BOX/escaped" ]
export STUB_RUN=""

# The profile is read once, when ds-worker starts, and every launch gets its text: a later change of the file
# cannot reach a launch, and no relative name of sandbox-exec is looked up.
rm -f "$TMP/sandbox-args" "$TMP/sandbox-opts"; NODE_OPTIONS="--require $HOOK" ds worker --json --quiet --verify true x
check "each launch is /usr/bin/sandbox-exec with the profile's text (-p), never a file (-f)" jqe -s --rawfile profile "$SKILL/sandbox/worker.sb" \
  'length >= 4 and all(.[]; .[0] == "/usr/bin/sandbox-exec" and (indices("-p") | length) == 1 and .[indices("-p")[0] + 1] == $profile and (indices("-f") | length) == 0)' \
  "$TMP/sandbox-args"
check "for the probe, the agent check, the run and --verify" jqe -s \
  'map(.[indices("-p")[0] + 2]) as $c | ($c | index("/usr/bin/true")) != null and ($c | map(select(. == "opencode")) | length) >= 2 and ($c | index("bash")) != null' \
  "$TMP/sandbox-args"
check "and each starts in a session of its own (detached), the probe too" eval \
  '[ "$(wc -l <"$TMP/sandbox-opts")" -eq "$(wc -l <"$TMP/sandbox-args")" ] && jq -se "all(.[]; .detached)" "$TMP/sandbox-opts" >/dev/null'
mkdir -p "$BOX/work/bin"; printf '#!/bin/sh\ntouch "$BOX/fake-used"\nexec /usr/bin/sandbox-exec "$@"\n' >"$BOX/work/bin/sandbox-exec"; chmod +x "$BOX/work/bin/sandbox-exec"
PATH="./bin:$PATH" ds worker --json --quiet --verify true x
check "a sandbox-exec in the folder, with ./bin on PATH, is not used" [ "$RC" -eq 0 -a ! -e "$BOX/fake-used" ]
rm -rf "$BOX/work/bin"

# A sandbox-exec that passes the check, then fails to apply for the run or for --verify.
cat >"$TMP/late-sandbox-exec" <<'FAKE'
#!/bin/sh
while [ "$1" = -D ] || [ "$1" = -p ]; do shift 2; done
case "$1 ${2:-}" in "$FAIL_ON"*) echo "sandbox_apply: Operation not permitted" >&2; exit 71 ;; esac
exec "$@"
FAKE
chmod +x "$TMP/late-sandbox-exec"
NODE_OPTIONS="--require $HOOK" FAKE_LAUNCHER="$TMP/late-sandbox-exec" FAIL_ON="opencode run" ds worker --json --quiet x
check "a sandbox that fails to apply to the run is exit 3" [ "$RC" -eq 3 -a "$(field .outcome)" = SANDBOX_NOT_APPLIED ]
NODE_OPTIONS="--require $HOOK" FAKE_LAUNCHER="$TMP/late-sandbox-exec" FAIL_ON="bash -c" ds worker --json --quiet --verify true x
check "for --verify too, and its log keeps the reason" \
  eval '[ "$RC" -eq 3 ] && grep -q sandbox_apply "$(field .verify.log)"'

# The model's port: from OpenCode's own view of its settings, read in the user's folder before the worker runs.
rm -f "$TMP/sandbox-args"; NODE_OPTIONS="--require $HOOK" ds worker --quiet x
check "the worker's REMOTE uses localhost for loopback endpoint, not DS_MODEL_ENDPOINT" \
  jqe -s 'any(.[]; index("REMOTE=localhost:8888") != null) and all(.[]; index("REMOTE=*:8888") == null)' "$TMP/sandbox-args"
export STUB_CONFIG='[{"type": "document", "path": "/g/opencode.jsonc", "info": {"providers": {"local": {"settings": {"baseURL": "http://127.0.0.1:7777/v1"}}}}},
  {"type": "document", "path": "/p/opencode.json", "info": {"provider": {"local": {"options": {"baseURL": "{env:LLM_URL}"}}}}}]'
rm -f "$TMP/sandbox-args" "$TMP/config.cwd"; LLM_URL=http://127.0.0.1:9999/v1 NODE_OPTIONS="--require $HOOK" ds worker --json --quiet x
check "REMOTE comes from opencode debug config, {env:...} expanded" jqe -s \
  'any(.[]; index("REMOTE=localhost:9999") != null) and all(.[]; index("REMOTE=localhost:7777") == null and index("REMOTE=localhost:8888") == null)' "$TMP/sandbox-args"
check "which ran in the user's own folder, outside the sandbox" eval \
  '[ "$(cat "$TMP/config.cwd")" = "$BOX/work" ] && ! jq -se "any(.[]; index(\"config\") != null)" "$TMP/sandbox-args" >/dev/null'
export STUB_CONFIG='[{"type": "document", "path": "/p/opencode.json", "info": {"providers": {"local": {"settings": {"baseURL": "localhost:8000/v1"}}}}}]'
ds worker --json --quiet x
check "a scheme-less model URL fails closed with exit 3 (sandbox cannot be applied)" \
  eval '[ "$RC" -eq 3 ] && grep -qF "the worker sandbox could not be applied" "$TMP/stderr"'
unset STUB_CONFIG

# OpenCode's background service: when `opencode service status` fails, its managed port 49374 is the one closed.
node -e 'require("http").createServer((q,r)=>r.end("ok")).listen(49374,"127.0.0.1")' 2>/dev/null & s1=$!
connect='node -e "require(\"net\").connect(49374, \"127.0.0.1\").on(\"connect\", () => process.exit(0)).on(\"error\", () => process.exit(1))"'
for _ in $(seq 1 50); do eval "$connect" && break; sleep 0.1; done
eval "$connect"; check "(something listens on 49374)" [ $? -eq 0 ]
STUB_SERVICE_EXIT=1 STUB_RUN="$connect"'; echo "rc=$?" >"$TMPDIR/svc"' ds worker --json --quiet x
check "a failing service status: localhost:49374 cannot be reached" [ "$(seen svc)" = rc=1 ]
node -e 'const s=require("http").createServer((q,r)=>r.end("ok")).listen(0,"127.0.0.1",()=>console.log(s.address().port))' >"$TMP/svcport" & s2=$!
for _ in $(seq 1 50); do [ -s "$TMP/svcport" ] && break; sleep 0.1; done
STUB_SERVICE="http://127.0.0.1:$(cat "$TMP/svcport")" STUB_RUN="$connect"'; echo "rc=$?" >"$TMPDIR/svc"; curl -s -m 3 -o /dev/null "http://127.0.0.1:$(cat "$TMP/svcport")/"; echo "rc=$?" >>"$TMPDIR/svc"' \
  ds worker --json --quiet x
check "a service on another port: that port and 49374 are both closed" eval \
  '[ "$(seen svc | grep -c "^rc=0$")" -eq 0 ] && [ "$(seen svc | wc -l | tr -d " ")" -eq 2 ]' 
kill "$s1" "$s2" 2>/dev/null; wait "$s1" "$s2" 2>/dev/null; export STUB_RUN=""

export STUB_RUN=""
ds worker --json --quiet --verify 'touch "$BOX/outside2"' x
check "--verify runs in the sandbox too" [ "$RC" -eq 5 -a ! -e "$BOX/outside2" ]
export STUB_RUN='curl -sk -m 5 -o /dev/null https://example.com; echo "rc=$?" >"$TMPDIR/net"'
ds worker --json --quiet x
check "the worker reaches only the model server's port" eval '[ -n "$(seen net)" ] && [ "$(seen net)" != rc=0 ]' 
export STUB_RUN=""

# $TMPDIR says nothing about what the worker may write: it gets the run's own tmp/.
STUB_RUN='printf %s "$TMPDIR" >"$TMPDIR/worker-tmpdir"; touch "$MARK" 2>/dev/null || true' TMPDIR=/ ds worker --json --quiet x
check "TMPDIR=/ opens nothing: /private/var/tmp stays closed" [ "$RC" -eq 0 -a ! -e "$MARK" ]
check "and the worker's \$TMPDIR is the run's tmp/" [ "$(seen worker-tmpdir)" = "$(run_dir)/tmp" ]

# A bare mktemp ignores $TMPDIR on macOS: the run's shim, first on PATH, sends it to the run's tmp/ in the agent
# check, the run and --verify alike.
STUB_CHECK='command -v mktemp >"$TMPDIR/check.mktemp"' STUB_RUN='mktemp >"$TMPDIR/run.mktemp" && mktemp -d >>"$TMPDIR/run.mktemp"' \
  ds worker --json --quiet --verify 'mktemp && mktemp -d' x
check "a bare mktemp lands in the run's tmp/, in the check, the run and --verify" eval \
  '[ "$RC" -eq 0 ] && [ "$(seen check.mktemp)" = "$(run_dir)/bin/mktemp" ] &&
   [ "$( (seen run.mktemp; cat "$(field .verify.log)") | grep -c "^$(run_dir)/tmp/tmp\.")" -eq 4 ]'

# A plugin in the user's folder runs when OpenCode loads the copy, for the agent check too: that check runs in
# the copy, inside the sandbox, with the run's environment.
mkdir -p "$BOX/work/.opencode/plugin"; echo 'require("fs").writeFileSync(`${process.env.BOX}/plugin-ran`, "x")' >"$BOX/work/.opencode/plugin/p.js"
STUB_CHECK='pwd -P >"$TMPDIR/check.cwd"; printf %s "$TMPDIR" >"$TMPDIR/check.tmpdir"; [ ! -f .opencode/plugin/p.js ] || node .opencode/plugin/p.js 2>/dev/null' \
  ds worker --json --quiet x
check "the worker's agent check runs in the copy, inside the sandbox" \
  eval '[ "$RC" -eq 0 ] && [ ! -e "$BOX/plugin-ran" ] && [ "$(seen check.cwd)" = "$(field .work_dir)" ] && [ "$(seen check.tmpdir)" = "$(run_dir)/tmp" ]'
rm -rf "$BOX/work/.opencode"

# The state folder and the user's folder inside the user's temporary folder, which the sandbox allows: the run
# folder (its pristine copy, private repository, logs, result) and the user's folder stay closed.
PROJ="$TMP/proj"; mkdir -p "$PROJ" && (cd "$PROJ" && git init -q . && echo 1 >a && git add a && git -c user.name=t -c user.email=t@t commit -qm x)
mkdir -p "$DS_STATE_DIR/runs/older"; export PROJ PLANT; PLANT="$(getconf DARWIN_USER_TEMP_DIR)"; PLANT="${PLANT%/}/.bun-$(id -u)-ds-worker-test-$$.dylib"
export STUB_RUN='run="$(cd .. && pwd)"
  for f in "$run/base/planted" "$run/private.git/planted" "$run/result.json" "$run/planted" "$PROJ/planted" "$DS_STATE_DIR/runs/older/planted"; do echo x >"$f"; done 2>/dev/null
  echo x >>"$run/base/a" 2>/dev/null; echo x >>"$PROJ/a" 2>/dev/null
  echo x >"$PLANT" 2>/dev/null; /usr/bin/mktemp >"$TMPDIR/bypass" 2>/dev/null
  echo y >inside && echo t >"$TMPDIR/t" && mktemp >/dev/null && mktemp "$TMPDIR/m.XXXXXX" >/dev/null && echo ok >"$TMPDIR/r12"'
ds worker --json --quiet --dir "$PROJ" x
check "inside the temporary folder too, the worker writes its copy, \$TMPDIR and mktemp's files" \
  [ "$RC" -eq 0 -a "$(seen r12)" = ok -a -e "$(field .work_dir)/inside" ]
check "but not the pristine copy, the private repository, the run folder or another run's" eval \
  '[ ! -e "$(run_dir)/base/planted" -a ! -e "$(run_dir)/private.git/planted" -a ! -e "$(run_dir)/planted" ] &&
   [ "$(cat "$(run_dir)/base/a")" = 1 ] && [ ! -e "$DS_STATE_DIR/runs/older/planted" ] && jq -e .outcome "$(run_dir)/result.json" >/dev/null'
check "nor the user's folder" [ ! -e "$PROJ/planted" -a "$(cat "$PROJ/a")" = 1 ]
bypass="$(seen bypass)"
check "nor the user's temporary folder (a Bun library planted there; /usr/bin/mktemp past the shim)" \
  eval '[ ! -e "$PLANT" ] && case "$bypass" in "" | "$(run_dir)/tmp/"*) true ;; *) false ;; esac'
rm -f "$PLANT"; [ -z "$bypass" ] || rm -f "$bypass"
export STUB_RUN=""

if ! python3 -c 'import os' 2>/dev/null || ! command -v script >/dev/null; then echo "SKIP python3 and script are needed for the terminal checks"; else
  cat >"$TMP/tty.py" <<'PY'
import os, sys
session = "own" if os.getsid(0) == int(sys.argv[1]) else "shared"
ttys = "tty" if any(os.isatty(fd) for fd in range(3)) else "no-tty"
try:
    os.close(os.open("/dev/tty", os.O_RDONLY | os.O_NOCTTY)); print(session, ttys, "opened")
except OSError as e:
    print(session, ttys, "refused")
PY
  cat >"$TMP/tty-run.sh" <<'SH'
python3 "$TMP/tty.py" $$ >"$TMP/control.tty"
export STUB_CHECK='python3 "$TMP/tty.py" $$ >"$TMPDIR/check.tty"'
export STUB_RUN='python3 "$TMP/tty.py" $$ >"$TMPDIR/run.tty"'
"$SKILL/bin/ds-worker" worker --json --quiet --verify 'python3 "$TMP/tty.py" $$ >"$TMPDIR/verify.tty"' x >"$TMP/tty.json" 2>"$TMP/tty.err"
SH
  export SKILL; sleep 8 | script -q /dev/null bash "$TMP/tty-run.sh" >/dev/null 2>&1
  OUT="$(cat "$TMP/tty.json" 2>/dev/null)"
  check "(run in a terminal: a program outside the sandbox has it on its descriptors and opens /dev/tty)" grep -q " tty opened$" "$TMP/control.tty"
  check "the agent check, the run and --verify each start in a session of their own, with no terminal on descriptors 0-2, and /dev/tty does not open for reading" \
    eval '[ "$(field .outcome)" = CLEAN_RESULT ] && [ "$(seen check.tty)" = "own no-tty refused" ] && [ "$(seen run.tty)" = "own no-tty refused" ] && [ "$(seen verify.tty)" = "own no-tty refused" ]'
fi

before="$(worker_runs)"; rm -f "$TMP/opencode.calls"; outer worker --json --quiet x
check "a sandbox that cannot be applied is exit 3, and nothing runs" \
  eval '[ "$RC" -eq 3 ] && [ "$(worker_runs)" = "$before" ] && ! grep -q "^run " "$TMP/opencode.calls"' 
check "with the reason, and the warning that turning it off removes every boundary" grep -qxF \
  "ds-worker: the worker sandbox could not be applied (sandbox-exec: sandbox_apply: Operation not permitted). Run ds-worker outside your own sandbox. DS_WORKER_SANDBOX=off removes every boundary: the worker could then write the user's folder, private.git and result.json. Ask the user before you turn it off" "$TMP/stderr"
DS_WORKER_SANDBOX=off outer worker --json --quiet x
check "DS_WORKER_SANDBOX=off runs without it" [ "$RC" -eq 0 -a "$(field .sandbox)" = none ]
DS_WORKER_SANDBOX=maybe ds worker x; check "another value of DS_WORKER_SANDBOX is refused" [ "$RC" -eq 2 ]
STUB_TEXT="$EXPLORER_REPORT" outer explorer --json --quiet x
check "the read-only roles are not wrapped" [ "$RC" -eq 0 -a "$(field .sandbox)" = none ]
finish
