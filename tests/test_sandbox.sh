#!/usr/bin/env bash
# The worker sandbox (macOS sandbox-exec): writes only in the run's folder, OpenCode's own
# folder of ds-worker and $TMPDIR; the network only to this computer and the model's port.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
[ "$(uname)" = Darwin ] || { echo "SKIP the worker sandbox is for macOS"; exit 0; }
sandbox-exec -p '(version 1)(allow default)' /usr/bin/true 2>/dev/null || { echo "SKIP sandbox-exec cannot run here (inside another sandbox?)"; exit 0; }
# $TMPDIR and the user's temporary folder are writable inside, so the test folders live elsewhere.
OUT="$(mktemp -d /private/tmp/ds-sandbox-test.XXXXXX)" || exit 1
trap 'chmod -R u+w "$TMP" "$OUT"; rm -rf "$TMP" "$OUT"' EXIT
export TMPDIR="$OUT/tmp"; mkdir -p "$TMPDIR"; TMP="$OUT"; mkdir -p "$TMP/work" "$TMP/state"
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
ENDPOINT=http://127.0.0.1:8888/v1

# in <dir> <endpoint> <command...>: runs the command in <dir> inside the worker sandbox.
cat >"$TMP/in.mjs" <<'NODE'
import { spawnSync } from "node:child_process";
const [dir, state, endpoint, ...command] = process.argv.slice(2);
const s = await import(process.env.SANDBOX_MODULE);
const paths = s.sandboxPaths(dir, state, endpoint);
const full = s.sandboxCommand(command, paths);
const run = spawnSync(full[0], full.slice(1), { cwd: dir, stdio: "inherit", env: { ...process.env, ...s.sandboxEnv(paths) } });
process.exitCode = run.status ?? 1;
NODE
export SANDBOX_MODULE="$SKILL/lib/sandbox.mjs"
inside() { local dir="$1" endpoint="$2"; shift 2; node "$TMP/in.mjs" "$dir" "$TMP/state" "$endpoint" "$@" >/dev/null 2>&1; }
# refused <what> <file>: a write there fails and leaves nothing (a file that got through is removed again).
refused() {
  if inside "$TMP/work" "$ENDPOINT" touch "$2" || [ -e "$2" ]; then rm -f "$2"; check "refused: $1" false
  else check "refused: $1" true; fi
}

inside "$TMP/work" "$ENDPOINT" touch inside; check "a write inside the folder works" [ -e "$TMP/work/inside" ]
inside "$TMP/work" "$ENDPOINT" sh -c 'mktemp "$TMPDIR/x.XXXXXX" >/dev/null'; check "\$TMPDIR is writable" [ $? -eq 0 ]
inside "$TMP/work" "$ENDPOINT" mktemp; check "the user's temporary folder is writable (mktemp ignores \$TMPDIR)" [ $? -eq 0 ]
refused "next to the folder" "$TMP/next"
refused "the home folder" "$HOME/.ds-sandbox-test-$$"
[ ! -w /opt/homebrew/bin ] || refused "a folder on PATH" "/opt/homebrew/bin/.ds-sandbox-test-$$"
[ ! -w /Applications ] || refused "/Applications" "/Applications/.ds-sandbox-test-$$"
mkdir -p "$HOME/.cache/opencode" "$HOME/.local/share/opencode"
refused "the user's OpenCode cache" "$HOME/.cache/opencode/.ds-sandbox-test-$$"
refused "the user's OpenCode data" "$HOME/.local/share/opencode/.ds-sandbox-test-$$"
mkdir -p "$TMP/state/runs"; refused "ds-worker's own logs" "$TMP/state/runs/x"
inside "$TMP/work" "$ENDPOINT" sh -c 'mkdir -p "$XDG_DATA_HOME" "$XDG_STATE_HOME" && touch "$XDG_DATA_HOME/d" "$XDG_STATE_HOME/s" && [ -z "${XDG_CACHE_HOME:-}" ]'
check "OpenCode's data and state go to ds-worker's own folder; its cache stays the user's, read only" \
  [ -e "$TMP/state/opencode/data/d" -a -e "$TMP/state/opencode/state/s" ]

ln -s work "$TMP/link"; inside "$TMP/link" "$ENDPOINT" touch through-link
check "a linked folder works through its real path" [ -e "$TMP/work/through-link" ]
(cd "$TMP/work" && git init -q && echo base >base && git add -A && git commit -qm x && git worktree add -q "$TMP/wt")
inside "$TMP/wt" "$ENDPOINT" sh -c 'echo w >w && git add w && git commit -qm w'
check "a commit in a linked worktree works" [ "$(git -C "$TMP/wt" log -1 --format=%s)" = w ]

# What git runs comes from its config and hooks, and ds-worker runs git outside the sandbox afterwards.
inside "$TMP/work" "$ENDPOINT" git config core.fsmonitor "touch $TMP/escaped"
check "the folder's git config cannot be changed" [ -z "$(git -C "$TMP/work" config core.fsmonitor)" ]
inside "$TMP/work" "$ENDPOINT" sh -c 'echo x >.git/hooks/post-commit'
check "no git hook can be added" [ ! -e "$TMP/work/.git/hooks/post-commit" ]
inside "$TMP/work" "$ENDPOINT" mv .git .git.old
check ".git cannot be moved aside (and replaced)" [ -d "$TMP/work/.git" -a ! -e "$TMP/work/.git.old" ]
inside "$TMP/wt" "$ENDPOINT" sh -c 'echo "gitdir: /tmp" >.git'
check "a linked worktree's .git file cannot be replaced" grep -q "^gitdir: $TMP/work/.git/worktrees/" "$TMP/wt/.git"
inside "$TMP/wt" "$ENDPOINT" git config core.fsmonitor "touch $TMP/escaped"
check "nor the main repository's config, from the worktree" [ -z "$(git -C "$TMP/work" config core.fsmonitor)" ]

# OpenCode's background service runs outside any sandbox and runs agents for whoever asks it on localhost: its
# port is closed, other local ports stay open (OpenCode's own private server needs one).
node -e 'const s=require("http").createServer((q,r)=>r.end("ok")).listen(0,"127.0.0.1",()=>console.log(s.address().port))' >"$TMP/svc" & s1=$!
node -e 'const s=require("http").createServer((q,r)=>r.end("ok")).listen(0,"127.0.0.1",()=>console.log(s.address().port))' >"$TMP/other" & s2=$!
for _ in $(seq 1 50); do [ -s "$TMP/svc" ] && [ -s "$TMP/other" ] && break; sleep 0.1; done
mkdir -p "$TMP/svcbin"; printf '#!/bin/sh\n[ "$1 $2" = "service status" ] && echo "http://127.0.0.1:%s"\n' "$(cat "$TMP/svc")" >"$TMP/svcbin/opencode"; chmod +x "$TMP/svcbin/opencode"
PATH="$TMP/svcbin:$PATH" inside "$TMP/work" "$ENDPOINT" curl -sf -m 3 "http://127.0.0.1:$(cat "$TMP/svc")/"
check "OpenCode's background service cannot be reached" [ $? -ne 0 ]
PATH="$TMP/svcbin:$PATH" inside "$TMP/work" "$ENDPOINT" curl -sf -m 3 "http://127.0.0.1:$(cat "$TMP/other")/"
check "another local port can" [ $? -eq 0 ]
kill "$s1" "$s2" 2>/dev/null

# The network. This computer's own addresses count as localhost, so the check needs another host.
if ! curl -s -m 5 -o /dev/null https://example.com; then echo "SKIP no internet for the network checks"; else
  inside "$TMP/work" https://example.com/v1 curl -sf -m 8 -o /dev/null https://example.com
  check "the model server's port is reachable, by name" [ $? -eq 0 ]
  inside "$TMP/work" http://127.0.0.1:8888/v1 curl -sf -m 8 -o /dev/null https://example.com
  check "another port is not" [ $? -ne 0 ]
fi
finish
