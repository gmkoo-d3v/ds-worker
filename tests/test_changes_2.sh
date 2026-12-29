#!/usr/bin/env bash
# A writing run works in a copy in its own run folder: what it sees, what it changed, --verify, and what is refused.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stub_v3
export HOME="$TMP/home" STUB_TEXT="$WORKER_REPORT" GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
mkdir -p "$HOME"
cd "$TMP/work" && git init -q . && mkdir sub && for f in tracked gone moved; do echo 1 >"$f"; done
printf 'node_modules/\n' >.gitignore; git add -A; git commit -qm x
work() { export STUB_RUN="$1"; shift; ds worker --json --quiet "$@" x; }
changed() { check "changed_files: $1" [ "$(field '.changed_files | tojson')" = "$2" ]; }
folder() { printf '%s/runs/%s' "$DS_STATE_DIR" "$(field .run)"; }
worker_runs() { find "$DS_STATE_DIR/runs" -mindepth 1 -maxdepth 1 -name '*-worker' 2>/dev/null | wc -l | tr -d ' '; }
DS_STATE_DIR="$TMP/work/state" work 'echo 1 >y'
check "a state folder inside the copied folder is refused (exit 2 overlap)" \
  eval '[ "$RC" -eq 2 ] && grep -q "overlaps" "$TMP/stderr"'
rm -rf "$TMP/work/state"
work '(sleep 1; echo late >late) &'; sleep 2
check "what the worker leaves running is stopped before the capture" [ -d "$(field .work_dir)" -a "$(field '.changed_files | tojson')" = '[]' -a ! -e "$(field .work_dir)/late" ]
work 'git push -q origin HEAD:refs/heads/pushed 2>/dev/null'
check "a push from the worker's git does not reach the user's repository" \
  eval 'git -C "$(field .work_dir)" remote get-url origin >/dev/null && ! git rev-parse -q --verify refs/heads/pushed >/dev/null'

state() { printf '%s|%s|%s|%s' "$(git rev-parse HEAD)" "$(git symbolic-ref -q HEAD)" "$(git status --porcelain)" "$(ls)"; }
mine="$(state)"
GIT_DIR="$TMP/work/.git" work 'echo n >newfile; git add newfile; git commit -qm by-worker' --verify 'git -c user.name=t -c user.email=t@t commit -q --allow-empty -m by-verify'
GIT_DIR="$TMP/work/.git" GIT_WORK_TREE="$TMP/work" GIT_INDEX_FILE="$TMP/work/.git/index" \
  work 'git commit -q --allow-empty -m by-worker; git checkout -q -b other'
check "GIT_DIR and GIT_WORK_TREE of the caller do not lead the worker's git to the user's repository" \
  eval '[ "$(state)" = "$mine" ] && [ "$(git log --format=%s | grep -c by-)" = 0 ]'

work 'echo s >secret; chmod 000 secret'; wd="$(field .work_dir)"; r="$(folder)"
check "a file the worker leaves unreadable: exit 1, the result on stdout with the capture error" \
  eval '[ "$RC" -eq 1 ] && [ "$(field .outcome)" = FAILED ] && [ "$(field "[.changed_files, .patch, .patch_sha256] | tojson")" = "[null,null,null]" ] && [ "$(field ".errors | any(startswith(\"capture failed: \"))")" = true ]'
check "and result.json is written" eval '[ "$(jq -r .outcome "$r/result.json")" = FAILED ]'
chmod 600 "$wd/secret"
work 'mkdir locked; echo f >locked/f; chmod 000 locked'; wd="$(field .work_dir)"; r="$(folder)"
check "a folder the worker leaves unreadable: the same" \
  eval '[ "$RC" -eq 1 ] && [ "$(field .changed_files)" = null ] && [ "$(field ".errors | any(startswith(\"capture failed: \"))")" = true ] && [ "$(jq -r .outcome "$r/result.json")" = FAILED ]'
chmod 700 "$wd/locked"
work '' --max-runtime 1 --verify 'chmod 000 .; sleep 5'; chmod 700 "$(field .work_dir)"
check "a --verify/B scan that fails after a time limit keeps exit 124" [ "$RC" -eq 124 -a "$(field .verify_changes.diff_path)" = null ]

work '' --verify 'pwd; echo fine'
check "--verify runs in the worker's copy and reports its real result" \
  eval '[ "$RC" -eq 0 ] && [ "$(field .verify.exit)" = 0 ] && grep -qxF "$(field .work_dir)" "$(field .verify.log)"'
check "and its log is in the run folder" [ "$(field .verify.log)" -ef "$(folder)/worker.verify" ]
work '' --verify 'echo g >gen'
check "a file --verify writes is reported in verify_changes (VERIFY_DIRTY), not patch A" \
  eval '[ "$RC" -eq 0 ] && [ "$(field .outcome)" = VERIFY_DIRTY ] && [ "$(field ".verify_changes.paths | any(. == \"gen\")")" = true ] && [ "$(field ".changed_files | any(. == \"gen\")")" = false ] && [ ! -e gen ]'
work '' --verify 'echo broken; exit 3'
check "a failing --verify is exit 5" [ "$RC" -eq 5 -a "$(field '.outcome + (.verify.exit | tostring)')" = VERIFY_FAILED3 ]
ds worker --quiet --verify 'echo broken; exit 3' x; check "and its output is shown" grep -qx broken "$TMP/stderr"
work '' --max-runtime 1 --verify 'sleep 5'; check "a --verify that takes too long is exit 124" [ "$RC" -eq 124 ]
MOCK_FAIL_CHAT=1 work '' --verify "touch '$TMP/verified'"; check "--verify does not run after a failed run" [ "$RC" -eq 1 -a ! -e "$TMP/verified" ]
unset MOCK_FAIL_CHAT
OPENAI_API_KEY="canary-changes2-secret" work '' --verify 'printf "%s" "${OPENAI_API_KEY-UNSET}"'
check "--verify exactEnv strips parent API key canary" [ "$RC" -eq 0 -a "$(cat "$(field .verify.log)")" = UNSET ]

finish
