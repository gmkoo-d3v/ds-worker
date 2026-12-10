#!/usr/bin/env bash
# A writing run works in a copy in its own run folder: what it sees, what it changed, --verify, and what is refused.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stub_opencode
export HOME="$TMP/home" STUB_TEXT="$WORKER_REPORT" GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
mkdir -p "$HOME"
cd "$TMP/work" && git init -q . && mkdir sub && for f in tracked gone moved; do echo 1 >"$f"; done
printf 'node_modules/\n' >.gitignore; git add -A; git commit -qm x
work() { export STUB_RUN="$1"; shift; ds worker --json --quiet "$@" x; }
changed() { check "changed_files: $1" [ "$(field '.changed_files | tojson')" = "$2" ]; }
folder() { printf '%s/runs/%s' "$DS_STATE_DIR" "$(field .run)"; }
worker_runs() { find "$DS_STATE_DIR/runs" -mindepth 1 -maxdepth 1 -name '*-worker' 2>/dev/null | wc -l | tr -d ' '; }
# Changed files that the user's own ignore rules match are not in the patch and are not applied: they are listed
# in ignored. The rules are the .gitignore files of base/ and the repository's info/exclude as the run started.
printf '__pycache__/\n' >>.git/info/exclude
work 'mkdir -p node_modules/m; echo x >node_modules/m/index.js; echo 1 >kept' --verify 'mkdir -p __pycache__ && echo c >__pycache__/x.pyc'
check "ignored files are left out of changed_files and the patch" \
  eval '[ "$(field ".changed_files | tojson")" = "[\"kept\"]" ] && ! grep -qE "node_modules|__pycache__" "$(field .patch)"'
check "and listed in ignored, from .gitignore and from info/exclude, written by the worker and by --verify" \
  [ "$(field '.ignored | tojson')" = '["__pycache__/x.pyc","node_modules/m/index.js"]' -a "$(jq -c .ignored "$(folder)/result.json")" = '["__pycache__/x.pyc","node_modules/m/index.js"]' ]
ds apply "$(field .run)"
check "apply writes the change but not the ignored files" eval '[ "$RC" -eq 0 ] && [ -e kept ] && [ ! -e node_modules ] && [ ! -e __pycache__ ]'
check "and its message lists the ignored files it did not write" \
  eval 'grep -q "^not applied, because the user.s ignore rules match them" <<<"$OUT" && grep -qxF "  node_modules/m/index.js" <<<"$OUT" && grep -qxF "  __pycache__/x.pyc" <<<"$OUT"'
rm -f kept
STUB_RUN='mkdir -p node_modules/m; echo x >node_modules/m/index.js' ds worker --json x
check "the summary names the ignored files" grep -qF "ignored (not in the patch, not applied)=node_modules/m/index.js" "$TMP/stderr"
echo 'print(1)' >a.py; git add a.py; git commit -qm py
work 'printf "*.py\n" >>.gitignore; echo "print(2)" >a.py'
check "a worker that adds *.py to .gitignore in its copy does not get its .py change skipped" \
  [ "$(field '[.changed_files, .ignored, .flagged] | tojson')" = '[[".gitignore","a.py"],[],[".gitignore"]]' ]
# Each changed path goes to git check-ignore as ./<path>, so a name is never read as a pathspec, and a path past a
# link or a file in base/ is not sent at all: it is captured like any other change.
mkdir realdir; echo r >realdir/r; ln -s realdir lnk; echo f >pf
work 'rm lnk; mkdir lnk; echo h >lnk/h; rm pf; mkdir pf; echo x >pf/x'
check "a folder made where base/ has a link or a file: captured, not FAILED" \
  [ "$RC" -eq 0 -a "$(field '[.changed_files, .ignored] | tojson')" = '[["lnk","lnk/h","pf","pf/x"],[]]' ]
rm -rf realdir lnk pf
work 'for n in ":!y.js" ":(icase)A.js" ":(attr:x)A.js"; do echo 1 >"$n"; done'
check "names that look like pathspec magic are taken literally: captured, not FAILED" \
  [ "$RC" -eq 0 -a "$(field '[.changed_files, .ignored] | tojson')" = '[[":!y.js",":(attr:x)A.js",":(icase)A.js"],[]]' ]
printf '/build/\n' >>.git/info/exclude
work 'mkdir -p :build build; echo 1 >:build/x.js; echo 1 >build/x.js'
check "a :build folder is not mistaken for build/ under /build/, which is ignored" \
  [ "$RC" -eq 0 -a "$(field '[.changed_files, .ignored] | tojson')" = '[[":build/x.js"],["build/x.js"]]' ]
mkdir -p "$TMP/plainig"; printf 'skip/\n' >"$TMP/plainig/.gitignore"
work 'mkdir skip; echo 1 >skip/f' --dir "$TMP/plainig"
check "outside a repository there are no ignore rules: everything is in the patch" [ "$(field '[.changed_files, .ignored] | tojson')" = '[["skip/f"],[]]' ]

# A signal during synchronous work (the agent check, the capture) is not lost: the run ends INTERRUPTED, exit 130.
before="$(worker_runs)"; rm -f "$TMP/check-started"
STUB_AGENTS='[]' STUB_CHECK='touch "$TMP/check-started"; sleep .25' "$SKILL/bin/ds-worker" worker --quiet x 2>/dev/null & pid=$!
for _ in $(seq 1 100); do [ -e "$TMP/check-started" ] && break; sleep 0.03; done; kill -TERM "$pid"; wait "$pid"; rc=$?
check "SIGTERM during an agent check that fails: exit 130, not 2, and no run folder" [ "$rc" -eq 130 -a -e "$TMP/check-started" -a "$(worker_runs)" = "$before" ]
mkdir -p "$TMP/slowgit"; REALGIT="$(command -v git)"; export REALGIT
printf '#!/bin/sh\nfor a in "$@"; do [ "$a" = diff ] && { : >"$TMP/capturing"; sleep 0.7; break; }; done\nexec "$REALGIT" "$@"\n' >"$TMP/slowgit/git"; chmod +x "$TMP/slowgit/git"
rm -f "$TMP/capturing"; STUB_RUN='echo 1 >cap'
PATH="$TMP/slowgit:$PATH" "$SKILL/bin/ds-worker" worker --quiet --json x >"$TMP/cap.json" 2>/dev/null & pid=$!
for _ in $(seq 1 200); do [ -e "$TMP/capturing" ] && break; sleep 0.03; done; kill -TERM "$pid"; wait "$pid"; rc=$?
check "SIGTERM during the capture: exit 130 and INTERRUPTED, in the output and in result.json" eval \
  '[ "$rc" -eq 130 ] && [ -e "$TMP/capturing" ] && [ "$(jq -r .outcome "$TMP/cap.json")" = INTERRUPTED ] && [ "$(jq -r .outcome "$DS_STATE_DIR/runs/$(jq -r .run "$TMP/cap.json")/result.json")" = INTERRUPTED ]'
STUB_RUN=""

mkdir -p "$TMP/nodebin"; ln -s "$(command -v node)" "$TMP/nodebin/node"
PATH="$TMP/bin:$TMP/nodebin:/usr/bin:/bin" DS_WORKER_SANDBOX=off STUB_CHECK='mv "$TMP/bin/opencode" "$TMP/bin/opencode.gone"' ds worker --json --quiet x
mv "$TMP/bin/opencode.gone" "$TMP/bin/opencode"
check "an opencode gone after the agent check is exit 1, with the reason in the stderr log" \
  eval '[ "$RC" -eq 1 ] && grep -q "spawn opencode ENOENT" "$(field .stderr_log)"'

mkdir -p "$TMP/upstream" && (
  cd "$TMP/upstream" && git init -q . && echo 1 >f && git add f && git commit -qm one && echo 2 >f && git commit -qm two
)
git clone --quiet --depth 1 "file://$TMP/upstream" "$TMP/shallow"
work 'echo sh >new.txt' --dir "$TMP/shallow"
check "shallow clone worker succeeds and records new.txt" [ "$RC" -eq 0 -a "$(field '.changed_files | tojson')" = '["new.txt"]' ]
ds apply "$(field .run)"
check "shallow clone change applies cleanly" [ "$RC" -eq 0 -a "$(cat "$TMP/shallow/new.txt")" = sh ]

mkdir -p "$TMP/detached" && (
  cd "$TMP/detached" && git init -q . && echo 1 >f && git add f && git commit -qm one && echo 2 >f && git commit -qm two && git checkout -q --detach HEAD~1
)
want_sha="$(git -C "$TMP/detached" rev-parse HEAD)"
work 'git rev-parse HEAD >head.seen; echo det >det.txt' --dir "$TMP/detached"
check "detached HEAD worker preserves exact detached HEAD in copy" \
  eval '[ "$RC" -eq 0 ] && [ "$(tr -d "\n" <"$(field .work_dir)/head.seen")" = "$want_sha" ]'
ds apply "$(field .run)"
check "detached HEAD change applies cleanly" [ "$RC" -eq 0 -a "$(cat "$TMP/detached/det.txt")" = det ]
finish
