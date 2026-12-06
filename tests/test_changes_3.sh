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
refused() { local what="$1"; shift; rm -f "$TMP/argv"; ds "$@"; check "refused: $what" [ "$RC" -eq 2 -a ! -e "$TMP/argv" ]; }
work ''   # an earlier run, which the refusals below must leave in place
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

finish
