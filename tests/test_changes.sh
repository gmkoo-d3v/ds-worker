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

work 'echo 1 >x'
check "a worker's write leaves the user's folder unchanged" [ "$RC" -eq 0 -a ! -e x ]
changed "what the worker wrote, in its copy" '["x"]'
check "and the patch exists in the run folder" eval '[ -s "$(field .patch)" ] && [ "$(field .patch)" -ef "$(folder)/change.patch" ]'
sha256() { node -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "$1"; }
check "the result names the patch's sha256" [ "$(field .patch_sha256)" = "$(sha256 "$(field .patch)")" ]
check "dir is the user's folder, work_dir the copy the worker ran in" eval '[ "$(field .dir)" = "$TMP/work" ] && [ "$(field .work_dir)" -ef "$(folder)/work" ] && [ "$(cat "$TMP/cwd")" = "$(field .work_dir)" ]'
check "the run folder is private, with base, work, tmp and opencode" \
  eval '[ "$(ls -ld "$(folder)" | cut -c1-10)" = drwx------ ] && [ -d "$(folder)/base" -a -d "$(folder)/work" -a -d "$(folder)/tmp" -a -d "$(folder)/opencode" ]'
check "and a bare private.git" [ "$(git --git-dir="$(folder)/private.git" rev-parse --is-bare-repository)" = true ]
check "the worker's logs are in its run folder" eval '[ "$(field .raw_log)" -ef "$(folder)/worker.ndjson" ] && [ "$(field .stderr_log)" -ef "$(folder)/worker.stderr" ]'
check "result.json holds the result, the copied root and the prefix" [ "$(jq -c '[.target, .prefix, .patch_sha256, .changed_files]' "$(folder)/result.json")" \
  = "$(jq -nc --arg target "$(pwd -P)" --arg sha "$(field .patch_sha256)" '[$target, "", $sha, ["x"]]')" ]

echo edited >>tracked; mkdir -p node_modules; echo m >node_modules/m
work 'cat tracked node_modules/m >"$TMP/seen"; git status --porcelain >"$TMP/status"'
check "the worker sees uncommitted edits and ignored files, in its copy" [ "$(cat "$TMP/seen")" = $'1\nedited\nm' -a "$(cat "$TMP/cwd")" -ef "$(folder)/work" ]
check "and its git shows the uncommitted edit against HEAD" eval 'grep -qxF " M tracked" "$TMP/status" && [ "$(cat "$TMP/cwd")" -ef "$(folder)/work" ]' 
git checkout -q -- tracked; rm -r node_modules

work 'rm gone; git mv moved renamed'; changed "deleted and renamed files" '["gone","moved","renamed"]'
work 'echo 1 >"한글 이름"' --dir sub; changed "names with spaces and Korean, from a subfolder" '["sub/한글 이름"]'
check "the worker runs in the subfolder of its copy" eval '[ "$(field .work_dir)" -ef "$(folder)/work/sub" ] && [ "$(jq -r .prefix "$(folder)/result.json")" = sub ]'
work 'n=$(printf "%0200d" 0); seq 1 6000 | sed "s/^/$n/" | xargs touch'
check "a change of 6000 files is listed whole" [ "$(field '.changed_files | length')" = 6000 ]
mkdir "$TMP/plain"; echo 1 >"$TMP/plain/kept"; work 'echo 1 >f' --dir "$TMP/plain"
changed "a folder outside git is copied and compared too" '["f"]'
check "and stays unchanged" [ ! -e "$TMP/plain/f" ]
DS_STATE_DIR="$TMP/work/state" work 'echo 1 >y'
check "a state folder inside the copied folder is not copied, and is listed" \
  eval '[ "$(field "[.excluded[] | select(.path == \"state\")] | tojson")" = "[{\"path\":\"state\",\"reason\":\"ds-worker state\"}]" ] && [ ! -e "$(field .work_dir)/state" ]'
rm -rf "$TMP/work/state"
work '(sleep 1; echo late >late) &'; sleep 2
check "what the worker leaves running is stopped before the capture" [ -d "$(field .work_dir)" -a "$(field '.changed_files | tojson')" = '[]' -a ! -e "$(field .work_dir)/late" ]
DS_WORKER_SANDBOX=off work 'git push -q origin HEAD:refs/heads/pushed 2>/dev/null'
check "a push from the worker's git does not reach the user's repository" \
  eval 'git -C "$(field .work_dir)" remote get-url origin >/dev/null && ! git rev-parse -q --verify refs/heads/pushed >/dev/null'

state() { printf '%s|%s|%s|%s' "$(git rev-parse HEAD)" "$(git symbolic-ref -q HEAD)" "$(git status --porcelain)" "$(ls)"; }
mine="$(state)"
GIT_DIR="$TMP/work/.git" DS_WORKER_SANDBOX=off work 'echo n >newfile; git add newfile; git commit -qm by-worker' --verify 'git commit -q --allow-empty -m by-verify'
GIT_DIR="$TMP/work/.git" GIT_WORK_TREE="$TMP/work" GIT_INDEX_FILE="$TMP/work/.git/index" DS_WORKER_SANDBOX=off \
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
check "a capture that fails after a time limit keeps exit 124" [ "$RC" -eq 124 -a "$(field .patch)" = null ]

work '' --verify 'pwd; echo fine'
check "--verify runs in the worker's copy and reports its real result" \
  eval '[ "$RC" -eq 0 ] && [ "$(field .verify.exit)" = 0 ] && grep -qxF "$(field .work_dir)" "$(field .verify.log)"'
check "and its log is in the run folder" [ "$(field .verify.log)" -ef "$(folder)/worker.verify" ]
work '' --verify 'echo g >gen'
check "a file --verify writes is in changed_files" [ "$(field '.changed_files | any(. == "gen")')" = true -a ! -e gen ]
work '' --verify 'echo broken; exit 3'
check "a failing --verify is exit 5" [ "$RC" -eq 5 -a "$(field '.outcome + (.verify.exit | tostring)')" = VERIFY_FAILED3 ]
ds worker --quiet --verify 'echo broken; exit 3' x; check "and its output is shown" grep -qx broken "$TMP/stderr"
work '' --max-runtime 1 --verify 'sleep 5'; check "a --verify that takes too long is exit 124" [ "$RC" -eq 124 ]
work 'exit 7' --verify 'touch "$TMP/verified"'; check "--verify does not run after a failed run" [ "$RC" -eq 1 -a ! -e "$TMP/verified" ]

refused() { local what="$1"; shift; rm -f "$TMP/argv"; ds "$@"; check "refused: $what" [ "$RC" -eq 2 -a ! -e "$TMP/argv" ]; }
before="$(worker_runs)"
refused "--worktree" worker --worktree x
refused "a worker's --session" worker --session s x
refused "a worker's --continue" worker --continue x
refused "--dir above the home folder" worker --dir "$HOME/.." x
mkdir -p "$TMP/a/real/inner" "$TMP/b"; ln -s "$TMP/a/real/inner" "$TMP/b/linked"; cd "$TMP/b/linked" || exit 1
refused "--dir with .. through a linked folder, when the named and the real folder differ" worker --dir .. x
cd "$TMP/work" || exit 1
git init -q "$HOME"; mkdir "$HOME/notes"
refused "a --dir whose repository is the home folder" worker --dir "$HOME/notes" x
rm -rf "$HOME/.git"
refused "a --dir inside DS_STATE_DIR" worker --dir "$DS_STATE_DIR/runs" x
check "and says why" grep -q 'inside DS_STATE_DIR' "$TMP/stderr"
STUB_AGENTS="[]" refused "a worker whose agent is missing" worker x
check "earlier runs keep their run folders, a refused run leaves none" [ "$before" -gt 0 -a "$(worker_runs)" = "$before" ]

STUB_CHECK='touch "$TMP/checking"; sleep 2' "$SKILL/bin/ds-worker" worker --quiet x 2>/dev/null & pid=$!
for _ in $(seq 1 50); do [ -e "$TMP/checking" ] && break; sleep 0.1; done; kill -TERM "$pid"; wait "$pid"; rc=$?
check "SIGTERM during the agent check is exit 130" [ "$rc" -eq 130 -a -e "$TMP/checking" ]
check "and leaves no run folder" [ "$(worker_runs)" = "$before" ]

rm -f "$TMP/checking"; STUB_CHECK='touch "$TMP/checking"; sleep 2' "$SKILL/bin/ds-worker" worker --quiet x 2>/dev/null & pid=$!
for _ in $(seq 1 50); do [ -e "$TMP/checking" ] && break; sleep 0.1; done; kill -HUP "$pid"; wait "$pid"; rc=$?
check "SIGHUP during the agent check: exit 130 and no run folder" [ "$rc" -eq 130 -a -e "$TMP/checking" -a "$(worker_runs)" = "$before" ]

mkdir -p "$TMP/nodebin"; ln -s "$(command -v node)" "$TMP/nodebin/node"
PATH="$TMP/bin:$TMP/nodebin:/usr/bin:/bin" DS_WORKER_SANDBOX=off STUB_CHECK='mv "$TMP/bin/opencode" "$TMP/bin/opencode.gone"' ds worker --json --quiet x
mv "$TMP/bin/opencode.gone" "$TMP/bin/opencode"
check "an opencode gone after the agent check is exit 1, with the reason in the stderr log" \
  eval '[ "$RC" -eq 1 ] && grep -q "spawn opencode ENOENT" "$(field .stderr_log)"'
finish
