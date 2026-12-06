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

# Only ENOENT and ENOTDIR mean "absent". A read error at capture fails the capture; it never turns an edit into a deletion.
cat >"$TMP/eio.cjs" <<'JS'
const fs = require("node:fs"), orig = fs.lstatSync;
fs.lstatSync = function (p, ...args) {
  if (typeof p === "string" && p.endsWith("-worker/work/tracked") && args.length === 0) throw Object.assign(new Error("fixture I/O error"), { code: "EIO" });
  return orig.call(this, p, ...args);
};
require("node:module").syncBuiltinESMExports();
JS
NODE_OPTIONS="--require=$TMP/eio.cjs" work 'echo revised >tracked'
check "an I/O error while capture reads a file: FAILED, exit 1, no patch, the error in errors" \
  eval '[ "$RC" -eq 1 ] && [ "$(field .outcome)" = FAILED ] && [ "$(field .patch)" = null ] && [ "$(field ".errors | any(contains(\"fixture I/O error\"))")" = true ]'
check "and result.json is written, with no patch to apply" eval '[ "$(jq -c "[.outcome, .patch_sha256]" "$(folder)/result.json")" = "[\"FAILED\",null]" ]'

mkdir -p "$TMP/badcfg/sub"; git init -q "$TMP/badcfg"; printf '\n[unfinished\n' >>"$TMP/badcfg/.git/config"
before="$(worker_runs)"; rm -f "$TMP/argv"
ds worker --dir "$TMP/badcfg/sub" x
check "a git that fails for another reason than 'not a git repository' refuses the run with git's message" \
  eval '[ "$RC" -eq 2 ] && grep -q "bad config" "$TMP/stderr" && [ ! -e "$TMP/argv" ] && [ "$(worker_runs)" = "$before" ]'
mkdir -p "$TMP/norepo/sub"; work 'echo 1 >f' --dir "$TMP/norepo/sub"
check "outside any repository the folder itself is copied" [ "$RC" -eq 0 -a "$(jq -r .target "$(folder)/result.json")" = "$(cd "$TMP/norepo/sub" && pwd -P)" ]

refused "a worker --dir inside a repository's .git" worker --dir "$TMP/work/.git/hooks" x
refused "an explorer --dir that is a repository's .git" explorer --dir "$TMP/work/.git" x
check "and says why" grep -q "inside a repository's .git folder" "$TMP/stderr"

export XDG_DATA_HOME="$TMP/user-data" XDG_STATE_HOME="$TMP/user-state"
STUB_CHECK='printf "%s\n" "$XDG_DATA_HOME" "$XDG_STATE_HOME" "$TMPDIR" >"$TMP/check-env"' \
  work 'printf "%s\n" "$XDG_DATA_HOME" "$XDG_STATE_HOME" "$TMPDIR" >"$TMP/run-env"' --verify 'printf "%s\n" "$XDG_DATA_HOME" "$XDG_STATE_HOME" "$TMPDIR" >"$TMP/verify-env"'
unset XDG_DATA_HOME XDG_STATE_HOME
real="$(cd "$(folder)" && pwd -P)"
for step in check run verify; do
  check "sandbox off: the $step gets the run's own OpenCode data and state and TMPDIR" \
    [ "$(cat "$TMP/$step-env")" = "$(printf '%s\n' "$real/opencode/data" "$real/opencode/state" "$real/tmp")" ]
done
check "(and the sandbox was off)" [ "$(field .sandbox)" = none ]

touch "$TMP/.ci-probe"; [ -e "$TMP/.CI-PROBE" ] && insensitive=1 || insensitive=""; rm -f "$TMP/.ci-probe"
if [ -n "$insensitive" ]; then
  mkdir -p "$TMP/work/State"
  DS_STATE_DIR="$TMP/work/state" work 'echo 1 >y'
  check "a state folder named in another case is still left out of the copy" \
    eval '[ "$RC" -eq 0 ] && [ "$(field "[.excluded[] | select(.reason == \"ds-worker state\") | .path] | tojson")" = "[\"State\"]" ] && [ ! -e "$(field .work_dir)/State" ]'
  mkdir -p "$TMP/work/State/runs"
  DS_STATE_DIR="$TMP/work/State" refused "a --dir inside DS_STATE_DIR, named in another case" explorer --dir "$TMP/work/state/runs" x
  rm -rf "$TMP/work/State"
else
  echo "NOTE case-sensitive file system: the case alias of DS_STATE_DIR does not apply here"
fi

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
finish
