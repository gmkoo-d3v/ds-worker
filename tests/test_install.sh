#!/usr/bin/env bash
# install.sh in a throwaway HOME: pure v3 links, config updates, backups, and never losing a file.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
export HOME="$TMP/home" XDG_CONFIG_HOME="$TMP/home/.config"
for key in "${!DS_@}"; do unset "$key"; done
export TEST_REAL_HOME="$TMP/real-home"
mkdir -p "$TEST_REAL_HOME"
home_hook="$(trusted_home_hook)"
export NODE_OPTIONS="--require=$home_hook"
CONF="$XDG_CONFIG_HOME/ds-worker/config"
mkdir -p "$HOME"
install() { "$ROOT/install.sh" "$@" >"$TMP/out" 2>&1; }

install --model local/one --endpoint http://127.0.0.1:8888/v1 --critic-model other/two; check "a fresh install succeeds" [ $? -eq 0 ]
check "commands are links" [ "$(readlink "$HOME/.local/bin/ds-worker")" = "$SKILL/bin/ds-worker" ]
check "ds-doctor is linked" [ "$(readlink "$HOME/.local/bin/ds-doctor")" = "$SKILL/bin/ds-doctor" ]
check "Big-3 tools (Claude Code, Codex, Antigravity agy, Gemini CLI) get the skill" \
  eval '[ -f "$HOME/.claude/skills/worker/SKILL.md" ] && [ "$(readlink "$HOME/.claude/skills/worker")" = "$SKILL" ] && [ -f "$HOME/.codex/skills/worker/SKILL.md" ] && [ "$(readlink "$HOME/.codex/skills/worker")" = "$SKILL" ] && [ -f "$HOME/.gemini/config/skills/worker/SKILL.md" ] && [ "$(readlink "$HOME/.gemini/config/skills/worker")" = "$SKILL" ] && [ -f "$HOME/.gemini/skills/worker/SKILL.md" ] && [ "$(readlink "$HOME/.gemini/skills/worker")" = "$SKILL" ]'
check "no OpenCode directory is created" [ ! -e "$XDG_CONFIG_HOME/opencode" ]
check "no optional omp, hermes, or ~/.pi directories are created" \
  eval '[ ! -e "$HOME/.omp" ] && [ ! -e "$HOME/.hermes" ] && [ ! -e "$HOME/.pi" ]'
check "the models are configured" \
  [ "$(grep -E '^DS_(MODEL|CRITIC_MODEL)=' "$CONF" | tr '\n' ' ')" = "DS_MODEL=local/one DS_CRITIC_MODEL=other/two " ]
check "Carbon #2: fresh install enables default DS_CONTEXT_WINDOW=131072" \
  grep -q '^DS_CONTEXT_WINDOW=131072$' "$CONF"

DS_CONFIG=foo/config install --model relative
check "relative DS_CONFIG creates the directory under cwd" grep -q '^DS_MODEL=relative$' "$TMP/foo/config"
printf 'DS_ENDPOINT=https://old.test/v1\nDS_API_KEY=old-key\nDS_CRITIC_API_KEY_ENV=OLD_KEY\n' >"$TMP/foo/config"
DS_CONFIG=foo/config install --endpoint https://new.test/v1
check "install clears stale credentials and emits a note" \
  eval '! grep -Eq "old-key|OLD_KEY" "$TMP/foo/config" && grep -q "cleared DS_API_KEY" "$TMP/out"'

echo "DS_IDLE_TIMEOUT=77" >>"$CONF"
install --model local/new; check "a second install changes only what it was asked to" \
  [ "$(grep -cE '^DS_MODEL=local/new$|^DS_CRITIC_MODEL=other/two$|^DS_IDLE_TIMEOUT=77$' "$CONF")" = 3 ]

printf '# café\nDS_MODEL=local/old\nDS_IDLE_TIMEOUT=77\n' >"$CONF"
install --model 'local/모델'
check "a model name that is not ASCII is written as UTF-8" \
  eval '"$SKILL/bin/ds-doctor" --config | grep -q "local/모델"'
check "and the other lines of the file keep their UTF-8 contents in place" \
  cmp -s "$CONF" <(printf '# café\nDS_MODEL=local/모델\nDS_IDLE_TIMEOUT=77\n')

chmod 600 "$CONF"; install --model local/new; check "a private config file stays private" [ "$(ls -l "$CONF" | cut -c1-10)" = -rw------- ]
printf 'DS_IDLE_TIMEOUT=19\nDS_MODEL=old/model\n' >"$CONF"; before="$(cat "$CONF")"
cat >"$TMP/io-fault.cjs" <<'JS'
const fs = require("node:fs");
const origOpen = fs.openSync;
const origRead = fs.readSync;
const fds = new Set();
let reads = 0;
fs.openSync = function (p, ...rest) {
  const fd = origOpen.call(this, p, ...rest);
  if (p === process.env.FAULT_CONF) fds.add(fd);
  return fd;
};
fs.readSync = function (fd, ...rest) {
  if (fds.has(fd) && ++reads === 2) throw Object.assign(new Error("fixture read failure"), { code: "EIO" });
  return origRead.call(this, fd, ...rest);
};
require("node:module").syncBuiltinESMExports();
JS
FAULT_CONF="$CONF" NODE_OPTIONS="--require=$home_hook --require=$TMP/io-fault.cjs" install --model new/model; rc=$?
check "a settings file that fails to read while install rewrites it: install fails and writes nothing" \
  eval '[ "$rc" -ne 0 ] && [ "$(cat "$CONF")" = "$before" ] && grep -q "fixture read failure" "$TMP/out"'
rm "$HOME/.local/bin/ds-worker"; echo mine >"$HOME/.local/bin/ds-worker"
install; check "a real file in place of a command is backed up" grep -q mine "$HOME"/.local/bin/ds-worker.bak.*

rm "$HOME/.codex/skills/worker"; mkdir "$HOME/.codex/skills/worker"; echo mine >"$HOME/.codex/skills/worker/SKILL.md"
install; check "a real skill directory is kept" [ "$(cat "$HOME/.codex/skills/worker/SKILL.md")" = mine ]

ln -s "$SKILL/bin/ds-serve" "$HOME/.local/bin/ds-serve"
install; check "install leaves a pre-rename link alone" [ -L "$HOME/.local/bin/ds-serve" ]

mkdir -p "$XDG_CONFIG_HOME/opencode/agent"; echo old >"$XDG_CONFIG_HOME/opencode/agent/ds-worker.md"
install
check "install warns non-destructively about legacy OpenCode files" \
  eval 'grep -qi "legacy" "$TMP/out" && [ "$(cat "$XDG_CONFIG_HOME/opencode/agent/ds-worker.md")" = old ]'

install --endpoint not-a-url; check "a bad endpoint is refused" [ $? -eq 2 ]
mkdir -p "$TMP/m12-empty-home"
HOME="$TMP/m12-empty-home" XDG_CONFIG_HOME="$TMP/m12-empty-home/.config" "$ROOT/install.sh" --endpoint not-a-url >"$TMP/out" 2>&1; rc=$?
check "P5.8 M12: invalid install args exit 2 with zero partial symlinks or config templates" \
  eval '[ "$rc" -eq 2 ] && [ -z "$(find "$TMP/m12-empty-home" -mindepth 1)" ]'
install --api-key secret-value; check "--api-key flag is refused" [ $? -eq 2 ]
NODE_OPTIONS="--require $(old_node)" install
check "an old Node: exit 2 and a plain message" [ $? -eq 2 -a "$(cat "$TMP/out")" = "install.sh: Node.js 22 or newer is needed" ]
HOME="" "$ROOT/install.sh" >"$TMP/out" 2>&1; rc=$?
check "an empty HOME is refused" eval '[ "$rc" -eq 2 ] && grep -q "HOME is not set" "$TMP/out"'
mkdir -p "$TMP/dangling-home/.config/ds-worker"
ln -s "$TMP/nonexistent-config-target" "$TMP/dangling-home/.config/ds-worker/config"
HOME="$TMP/dangling-home" XDG_CONFIG_HOME="$TMP/dangling-home/.config" DS_CONFIG="$TMP/dangling-home/.config/ds-worker/config" "$ROOT/install.sh" >"$TMP/out" 2>&1; rc=$?
check "a dangling symlink at DS_CONFIG is refused without creating its target" \
  eval '[ "$rc" -eq 2 ] && grep -q "not a regular file" "$TMP/out" && [ ! -e "$TMP/nonexistent-config-target" ]'

mkdir -p "$TMP/live-sym-home/.config/ds-worker"
printf 'DS_MODEL=untouched-target\n' >"$TMP/live-config-target"
ln -s "$TMP/live-config-target" "$TMP/live-sym-home/.config/ds-worker/config"
HOME="$TMP/live-sym-home" XDG_CONFIG_HOME="$TMP/live-sym-home/.config" DS_CONFIG="$TMP/live-sym-home/.config/ds-worker/config" "$ROOT/install.sh" >"$TMP/out" 2>&1; rc=$?
check "a live symlink at DS_CONFIG is refused without modifying its target" \
  eval '[ "$rc" -eq 2 ] && grep -q "symlink" "$TMP/out" && [ "$(cat "$TMP/live-config-target")" = "DS_MODEL=untouched-target" ]'

mkdir -p "$TMP/parallel-home"
pids=()
par_fail=0
for idx in 1 2 3 4 5 6; do
  HOME="$TMP/parallel-home" XDG_CONFIG_HOME="$TMP/parallel-home/.config" "$ROOT/install.sh" >"$TMP/par-$idx.out" 2>&1 &
  pids+=("$!")
done
for pid in "${pids[@]}"; do
  if ! wait "$pid"; then par_fail=1; fi
done
check "concurrent parallel installs succeed without EEXIST or stray temp symlinks" \
  eval '[ "$par_fail" -eq 0 ] && [ "$(readlink "$TMP/parallel-home/.local/bin/ds-worker")" = "$SKILL/bin/ds-worker" ] && [ "$(readlink "$TMP/parallel-home/.codex/skills/worker")" = "$SKILL" ] && [ -z "$(find "$TMP/parallel-home" -name ".link.tmp-*")" ]'
mkdir -p "$TMP/pi-trap-home/.pi/skills" "$TMP/pi-trap-home/.gemini/config"
ln -s "$TMP/pi-trap-home/.pi/skills" "$TMP/pi-trap-home/.gemini/config/skills"
HOME="$TMP/pi-trap-home" XDG_CONFIG_HOME="$TMP/pi-trap-home/.config" "$ROOT/install.sh" >"$TMP/out" 2>&1; rc=$?
check "a Big-3 skill path overlapping ~/.pi is refused without touching ~/.pi" \
  eval '[ "$rc" -eq 2 ] && grep -q "overlaps ~/.pi" "$TMP/out" && [ ! -e "$TMP/pi-trap-home/.pi/skills/worker" ]'
mkdir -p "$TMP/cdpath-trap/$(basename "$ROOT")"
CDPATH="$TMP/cdpath-trap" "$ROOT/install.sh" --help >"$TMP/out" 2>"$TMP/err"
check "install.sh succeeds cleanly even when CDPATH is set" [ $? -eq 0 ]
rm "$HOME/.local/bin/ds-worker"; cp "$SKILL/bin/ds-worker" "$HOME/.local/bin/ds-worker"
ls -1 "$HOME"/.local/bin/ds-worker.bak.* 2>/dev/null | sort >"$TMP/bak-before" || true
install; rc=$?
ls -1 "$HOME"/.local/bin/ds-worker.bak.* 2>/dev/null | sort >"$TMP/bak-after" || true
new_bak="$(comm -13 "$TMP/bak-before" "$TMP/bak-after" | head -n 1)"
check "R15-H5: even a regular file matching shipped git bytes is backed up" \
  eval '[ "$rc" -eq 0 ] && [ -n "$new_bak" ] && cmp -s "$new_bak" "$SKILL/bin/ds-worker"'
finish
