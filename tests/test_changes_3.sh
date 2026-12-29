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
refused() { local what="$1"; shift; rm -f "$TMP/mock-called"; ds "$@"; check "refused: $what" [ "$RC" -eq 2 -a ! -e "$TMP/mock-called" ]; }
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
DS_MODEL="" refused "a worker with no model configured" worker x
check "earlier runs keep their run folders, a refused run leaves none" [ "$before" -gt 0 -a "$(worker_runs)" = "$before" ]

STUB_RUN="touch '$TMP/running'; sleep 3"
mock_set
"$SKILL/bin/ds-worker" worker --json --quiet x >"$TMP/sigterm.json" 2>/dev/null & pid=$!
for _ in $(seq 1 100); do [ -e "$TMP/running" ] && break; sleep 0.05; done; kill -TERM "$pid"; wait "$pid"; rc=$?
check "SIGTERM during an active worker run is exit 130 INTERRUPTED" \
  eval '[ "$rc" -eq 130 ] && [ -e "$TMP/running" ] && [ "$(jq -r .outcome "$TMP/sigterm.json")" = INTERRUPTED ]'

rm -f "$TMP/running"
STUB_RUN="touch '$TMP/running'; sleep 3"
mock_set
"$SKILL/bin/ds-worker" worker --json --quiet x >"$TMP/sighup.json" 2>/dev/null & pid=$!
for _ in $(seq 1 100); do [ -e "$TMP/running" ] && break; sleep 0.05; done; kill -HUP "$pid"; wait "$pid"; rc=$?
check "SIGHUP during an active worker run is exit 130 INTERRUPTED" \
  eval '[ "$rc" -eq 130 ] && [ -e "$TMP/running" ] && [ "$(jq -r .outcome "$TMP/sighup.json")" = INTERRUPTED ]'
STUB_RUN=""
mock_set

# An unreadable file at capture fails closed: FAILED, exit 1, no patch, result.json written.
work 'echo revised >tracked; chmod 000 tracked'
check "an unreadable file while capture reads it: FAILED, exit 1, no patch, capture error in errors" \
  eval '[ "$RC" -eq 1 ] && [ "$(field .outcome)" = FAILED ] && [ "$(field .patch)" = null ] && [ "$(field ".errors | any(startswith(\"capture failed:\"))")" = true ]'
check "and result.json is written, with no patch to apply" eval '[ "$(jq -c "[.outcome, .patch_sha256]" "$(folder)/result.json")" = "[\"FAILED\",null]" ]'
chmod 600 "$(field .work_dir)/tracked"

mkdir -p "$TMP/badcfg/sub"; git init -q "$TMP/badcfg"; printf '\n[unfinished\n' >>"$TMP/badcfg/.git/config"
before="$(worker_runs)"; rm -f "$TMP/mock-called"
ds worker --dir "$TMP/badcfg/sub" x
check "a git that fails for another reason than 'not a git repository' refuses the run with git's message" \
  eval '[ "$RC" -eq 2 ] && grep -q "bad config" "$TMP/stderr" && [ ! -e "$TMP/mock-called" ] && [ "$(worker_runs)" = "$before" ]'
mkdir -p "$TMP/norepo/sub"; work 'echo 1 >f' --dir "$TMP/norepo/sub"
check "outside any repository the folder itself is copied" [ "$RC" -eq 0 -a "$(jq -r .target "$(folder)/result.json")" = "$(cd "$TMP/norepo/sub" && pwd -P)" ]

refused "a worker --dir inside a repository's .git" worker --dir "$TMP/work/.git/hooks" x
refused "an explorer --dir that is a repository's .git" explorer --dir "$TMP/work/.git" x
check "and says why" grep -q "inside a repository's .git folder" "$TMP/stderr"

export XDG_DATA_HOME="$TMP/user-data" XDG_STATE_HOME="$TMP/user-state"
THOOK="$(trusted_home_hook)"
trusted_sandbox_off "$TMP/c3-rh"
STUB_RUN="printf '%s\n' \"\$HOME\" \"\$XDG_CONFIG_HOME\" \"\$TMPDIR\" >'$TMP/run-env'"
mock_set
TEST_REAL_HOME="$TMP/c3-rh" NODE_OPTIONS="--require=$THOOK" FAKE_LAUNCHER="" \
  ds worker --json --quiet --verify "printf '%s\n' \"\$HOME\" \"\$XDG_CONFIG_HOME\" \"\$TMPDIR\" >'$TMP/verify-env'" x
unset XDG_DATA_HOME XDG_STATE_HOME
STUB_RUN=""
mock_set
real="$(cd "$(folder)" && pwd -P)"
for step in run verify; do
  check "sandbox off: the $step gets the run's own HOME, XDG_CONFIG_HOME and TMPDIR" \
    [ "$(cat "$TMP/$step-env")" = "$(printf '%s\n' "$real/home" "$real/home/.config" "$real/tmp")" ]
done
check "(and the sandbox was off)" [ "$(field .sandbox)" = none ]

touch "$TMP/.ci-probe"; [ -e "$TMP/.CI-PROBE" ] && insensitive=1 || insensitive=""; rm -f "$TMP/.ci-probe"
if [ -n "$insensitive" ]; then
  mkdir -p "$TMP/work/State"
  DS_STATE_DIR="$TMP/work/state" work 'echo 1 >y'
  check "a state folder named in another case is refused (exit 2 overlap)" \
    eval '[ "$RC" -eq 2 ] && grep -q "overlaps" "$TMP/stderr"'
  mkdir -p "$TMP/work/State/runs"
  DS_STATE_DIR="$TMP/work/State" refused "a --dir inside DS_STATE_DIR, named in another case" explorer --dir "$TMP/work/state/runs" x
  rm -rf "$TMP/work/State"
else
  echo "NOTE case-sensitive file system: the case alias of DS_STATE_DIR does not apply here"
fi

refused "explorer --dir \$HOME" explorer --dir "$HOME" x
mkdir -p "$HOME/.pi/agent"
echo "secret" >"$HOME/.pi/agent/secret.txt"
refused "explorer --dir ~/.pi" explorer --dir "$HOME/.pi/agent" x
refused "explorer --file ~/.pi/agent/secret.txt" explorer --file "$HOME/.pi/agent/secret.txt" x
DS_CONFIG="$HOME/.pi/config" refused "DS_CONFIG inside ~/.pi" explorer x
DS_STATE_DIR="$HOME/.pi/state" refused "DS_STATE_DIR inside ~/.pi" explorer x
mkdir -p "$TMP/cfg-overlap"
DS_CONFIG="$TMP/cfg-overlap/config" refused "explorer --dir overlapping DS_CONFIG" explorer --dir "$TMP/cfg-overlap" x
echo "k=v" >"$TMP/cfg-overlap/config"
DS_CONFIG="$TMP/cfg-overlap/config" refused "explorer --file overlapping DS_CONFIG" explorer --file "$TMP/cfg-overlap/config" x
mkfifo "$HOME/.pi/fifo-config"
DS_CONFIG="$HOME/.pi/fifo-config" refused "DS_CONFIG FIFO inside ~/.pi is refused without reading" explorer x
echo "secret" >"$HOME/.pi/secret.txt"
ln -s "$HOME/.pi/agent" "$TMP/work/pi-lnk"
refused "explorer --file via symlink+.. into ~/.pi" explorer --file "$TMP/work/pi-lnk/../secret.txt" x
check "and says overlaps ~/.pi" grep -q "overlaps ~/.pi" "$TMP/stderr"
rm -f "$TMP/work/pi-lnk" "$HOME/.pi/fifo-config" "$HOME/.pi/secret.txt"
printf 'DS_WORKER_SANDBOX=off\n' >"$TMP/redir-off"
DS_CONFIG="$TMP/redir-off" refused "redirected DS_WORKER_SANDBOX=off refused for explorer" explorer x
DS_CONFIG="$TMP/redir-off" refused "redirected DS_WORKER_SANDBOX=off refused for direct" direct x
DS_CONFIG="$TMP/redir-off" refused "redirected DS_WORKER_SANDBOX=off refused for apply" apply nonexistent-run
rm -f "$TMP/redir-off"

finish
