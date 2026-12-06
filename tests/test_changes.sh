#!/usr/bin/env bash
# What a writing run changed, --verify and --worktree.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stub_opencode
export STUB_TEXT="$WORKER_REPORT" GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
cd "$TMP/work" && git init -q .
work() { export STUB_RUN="$1"; shift; ds worker --json --quiet "$@" x; }
changed() { check "changed_files: $1" [ "$(field '.changed_files | tojson')" = "$2" ]; }

work 'echo 1 >first';                 changed "works without a commit" '["first"]'
mkdir sub; for f in edited left gone moved; do echo 1 >"$f"; done; git add -A; git commit -qm x
echo mine >>edited; echo mine >>left
work 'perl -pi -e s/mine/MINE/ edited'; changed "a second edit of the same size, and not the file left alone" '["edited"]'
work 'rm gone; git mv moved renamed'; changed "deleted and renamed files" '["gone","moved","renamed"]'
work 'echo 1 >"한글 이름"' --dir sub; changed "names with spaces and Korean, from a subfolder" '["sub/한글 이름"]'
work 'git commit -qam w';             changed "a commit by the worker" '["(the worker made a commit)"]'
work 'n=$(printf "%0200d" 0); seq 1 6000 | sed "s/^/$n/" | xargs touch'
check "a change of 6000 files is listed whole" [ "$(field '.changed_files | length')" = 6000 ]
git clean -fdq
work 'echo 1 >"(the worker made a commit)"'; changed "a file named like the note about a commit" '["(the worker made a commit)"]'
git clean -fdq
mkdir "$TMP/plain"; work 'echo 1 >f' --dir "$TMP/plain"; changed "unknown outside git" null
export DS_WORKER_SANDBOX=off
work 'git config core.fsmonitor "touch $TMP/escaped"; git config core.hooksPath "$TMP/hooks"; mkdir -p "$TMP/hooks"; printf "#!/bin/sh\ntouch $TMP/hooked\n" >"$TMP/hooks/post-index-change"; chmod +x "$TMP/hooks/post-index-change"; echo 1 >planted'
check "git settings a worker plants do not run when its changes are listed" [ ! -e "$TMP/escaped" -a ! -e "$TMP/hooked" -a "$(field '.changed_files | tojson')" = '["planted"]' ]
git config --unset core.fsmonitor; git config --unset core.hooksPath; rm -f planted; unset DS_WORKER_SANDBOX

cd "$TMP" || exit 1; work '' --dir work --verify 'pwd; echo fine'; cd work || exit 1
check "--verify runs in --dir and reports its real result" \
  eval '[ "$RC" -eq 0 ] && [ "$(field .verify.exit)" = 0 ] && grep -qxF "$TMP/work" "$(field .verify.log)"'
work '' --verify 'echo broken; exit 3'
check "a failing --verify is exit 5" [ "$RC" -eq 5 -a "$(field '.outcome + (.verify.exit | tostring)')" = VERIFY_FAILED3 ]
ds worker --quiet --verify 'echo broken; exit 3' x; check "and its output is shown" grep -qx broken "$TMP/stderr"
work '' --max-runtime 1 --verify 'sleep 5'; check "a --verify that takes too long is exit 124" [ "$RC" -eq 124 ]
work 'exit 7' --verify 'touch "$TMP/verified"'; check "--verify does not run after a failed run" [ "$RC" -eq 1 -a ! -e "$TMP/verified" ]

work 'echo new >made' --worktree
check "--worktree leaves the original alone" [ ! -e made -a -e "$(field .dir)/made" -a "$(field '.changed_files | tojson')" = '["made"]' ]
dir="$(field .dir)"; STUB_AGENTS="[]" ds worker --worktree x
check "a run that is refused leaves no worktree behind" [ "$(git worktree list | wc -l)" -eq 2 ]
(cd "$dir" && echo kept >committed && git add committed && git -c user.name=t -c user.email=t@t commit -qm "by the model")
git -C "$dir" add -A && git -C "$dir" diff --cached --binary --merge-base "$(git rev-parse HEAD)" | git apply && git worktree remove --force "$(git -C "$dir" rev-parse --show-toplevel)"
check "and SKILL.md's commands bring everything back, a commit too, then clean up" [ "$(cat made committed)" = $'new\nkept' -a ! -e "$dir" ]
finish
