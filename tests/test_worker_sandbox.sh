#!/usr/bin/env bash
# A worker run inside the sandbox (macOS), the setting DS_WORKER_SANDBOX, and what other systems do.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stub_opencode
export HOME="$TMP/home" STUB_TEXT="$WORKER_REPORT"
# The worker's port comes from the provider OpenCode uses; DS_MODEL_ENDPOINT is for direct only.
mkdir -p "$XDG_CONFIG_HOME/opencode"; echo '{"provider":{"local":{"options":{"baseURL":"http://127.0.0.1:8888/v1"}}}}' >"$XDG_CONFIG_HOME/opencode/opencode.jsonc"
export DS_MODEL_ENDPOINT=https://direct.invalid/v1
mkdir -p "$HOME"
# A fake sandbox-exec that cannot apply a sandbox, as inside another sandbox (exit 71).
mkdir -p "$TMP/nosandbox" "$TMP/late"; printf '#!/bin/sh\necho "sandbox_apply: Operation not permitted" >&2\nexit 71\n' >"$TMP/nosandbox/sandbox-exec"
chmod +x "$TMP/nosandbox/sandbox-exec"

if [ "$(uname)" != Darwin ]; then
  ds worker --json --quiet x
  check "elsewhere the worker runs without a sandbox, and says so" [ "$RC" -eq 0 -a "$(field .sandbox)" = none ]
  DS_WORKER_SANDBOX=on ds worker x; check "DS_WORKER_SANDBOX=on is refused here" [ "$RC" -eq 2 ]
  finish
fi
sandbox-exec -p '(version 1)(allow default)' /usr/bin/true 2>/dev/null || { echo "SKIP sandbox-exec cannot run here (inside another sandbox?)"; exit 0; }

# The work folder and the places that must stay untouched are outside every folder the sandbox allows.
export BOX; BOX="$(mktemp -d /private/tmp/ds-worker-sandbox-test.XXXXXX)" || exit 1
trap 'chmod -R u+w "$TMP" "$BOX"; rm -rf "$TMP" "$BOX"' EXIT
mkdir -p "$BOX/work" && cd "$BOX/work" && git init -q . && echo 1 >a && git add a && git -c user.name=t -c user.email=t@t commit -qm x

export STUB_RUN='echo x >"$BOX/outside"; echo y >inside'
ds worker --json --quiet x
check "the worker cannot write next to its folder" [ ! -e "$BOX/outside" -a -e "$BOX/work/inside" ]
check "and the result says it ran in the sandbox" [ "$RC" -eq 0 -a "$(field .sandbox)" = seatbelt ]
check "the field comes last" [ "$(field 'keys_unsorted | last')" = sandbox ]
ds worker x; check "the summary says so too" grep -q 'sandbox=seatbelt' "$TMP/stderr"

# A git setting the worker plants must not run when ds-worker lists the changes, outside the sandbox.
export STUB_RUN='git config core.fsmonitor "touch $BOX/escaped"'
ds worker --quiet x; check "a planted git setting does not run (sandbox on)" [ ! -e "$BOX/escaped" ]
DS_WORKER_SANDBOX=off ds worker --quiet x
check "nor with the sandbox off: ds-worker's own git ignores it" [ ! -e "$BOX/escaped" ]
git config --unset core.fsmonitor; export STUB_RUN=""

# A sandbox-exec that passes the check, then fails to apply for the run or for --verify.
cat >"$TMP/late/sandbox-exec" <<'FAKE'
#!/bin/sh
printf '%s\n' "$*" >>"$TMP/sandbox-args"
while [ "$1" = -D ] || [ "$1" = -f ]; do shift 2; done
case "$1:${FAIL_ON:-}" in /usr/bin/true:*) exec "$@" ;; "$FAIL_ON":*) echo "sandbox_apply: Operation not permitted" >&2; exit 71 ;; esac
exec "$@"
FAKE
chmod +x "$TMP/late/sandbox-exec"
PATH="$TMP/late:$PATH" FAIL_ON=opencode ds worker --json --quiet x
check "a sandbox that fails to apply to the run is exit 3" [ "$RC" -eq 3 -a "$(field .outcome)" = SANDBOX_NOT_APPLIED ]
PATH="$TMP/late:$PATH" FAIL_ON=bash ds worker --json --quiet --verify true x
check "for --verify too, and its log keeps the reason" \
  eval '[ "$RC" -eq 3 ] && grep -q sandbox_apply "$(field .verify.log)"'
rm -f "$TMP/sandbox-args"; PATH="$TMP/late:$PATH" ds worker --quiet x
check "the worker's port is the provider's, not DS_MODEL_ENDPOINT's" grep -q 'PORT=8888' "$TMP/sandbox-args"
export STUB_RUN=""
ds worker --json --quiet --verify 'touch "$BOX/outside2"' x
check "--verify runs in the sandbox too" [ "$RC" -eq 5 -a ! -e "$BOX/outside2" ]
export STUB_RUN='curl -s -m 5 -o /dev/null https://example.com; echo "rc=$?" >"$TMP/net"'
ds worker --quiet x
check "the worker reaches only the model server's port" grep -qv '^rc=0$' "$TMP/net"
export STUB_RUN=""

rm -f "$TMP/argv"; PATH="$TMP/nosandbox:$PATH" ds worker --json --quiet x
check "a sandbox that cannot be applied is exit 3, and nothing runs" [ "$RC" -eq 3 -a ! -e "$TMP/argv" ]
check "with the reason and the way out" grep -qxF \
  "ds-worker: the worker sandbox could not be applied (sandbox_apply: Operation not permitted); set DS_WORKER_SANDBOX=off to run without it" "$TMP/stderr"
PATH="$TMP/nosandbox:$PATH" DS_WORKER_SANDBOX=off ds worker --json --quiet x
check "DS_WORKER_SANDBOX=off runs without it" [ "$RC" -eq 0 -a "$(field .sandbox)" = none ]
DS_WORKER_SANDBOX=maybe ds worker x; check "another value of DS_WORKER_SANDBOX is refused" [ "$RC" -eq 2 ]
STUB_TEXT="$EXPLORER_REPORT" PATH="$TMP/nosandbox:$PATH" ds explorer --json --quiet x
check "the read-only roles are not wrapped" [ "$RC" -eq 0 -a "$(field .sandbox)" = none ]
finish
