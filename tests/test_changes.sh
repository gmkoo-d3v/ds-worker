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

work "pwd >'$TMP/cwd'; echo 1 >x"
check "a worker's write leaves the user's folder unchanged" [ "$RC" -eq 0 -a ! -e x ]
changed "what the worker wrote, in its copy" '["x"]'
check "and the patch exists in the run folder" eval '[ -s "$(field .patch)" ] && [ "$(field .patch)" -ef "$(folder)/change.patch" ]'
sha256() { node -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "$1"; }
check "the result names the patch's sha256" [ "$(field .patch_sha256)" = "$(sha256 "$(field .patch)")" ]
check "dir is the user's folder, work_dir the copy the worker ran in" eval '[ "$(field .dir)" = "$TMP/work" ] && [ "$(field .work_dir)" -ef "$(folder)/work" ] && [ "$(cat "$TMP/cwd")" -ef "$(field .work_dir)" ]'
check "the run folder is private, with base, work, tmp and home" \
  eval '[ "$(ls -ld "$(folder)" | cut -c1-10)" = drwx------ ] && [ -d "$(folder)/base" -a -d "$(folder)/work" -a -d "$(folder)/tmp" -a -d "$(folder)/home" ]'
check "and a bare private.git" [ "$(git --git-dir="$(folder)/private.git" rev-parse --is-bare-repository)" = true ]
check "the worker's logs are in its run folder" eval '[ "$(field .raw_log)" -ef "$(folder)/raw.json" ] && [ "$(dirname "$(field .stderr_log)")" -ef "$(folder)" ] && [ "$(basename "$(field .stderr_log)")" = stderr.log ]'
check "result.json holds the result, the copied root and the prefix" [ "$(jq -c '[.target, .prefix, .patch_sha256, .changed_files]' "$(folder)/result.json")" \
  = "$(jq -nc --arg target "$(pwd -P)" --arg sha "$(field .patch_sha256)" '[$target, "", $sha, ["x"]]')" ]

echo edited >>tracked; mkdir -p node_modules; echo m >node_modules/m
work "pwd >'$TMP/cwd'; cat tracked node_modules/m >'$TMP/seen'; git status --porcelain >'$TMP/status'"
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
finish
