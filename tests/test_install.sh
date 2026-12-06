#!/usr/bin/env bash
# install.sh in a throwaway HOME: links, copies, upgrades, and never losing a file.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
export HOME="$TMP/home" XDG_CONFIG_HOME="$TMP/home/.config"
unset DS_CONFIG DS_MODEL
OC="$XDG_CONFIG_HOME/opencode"; CONF="$XDG_CONFIG_HOME/ds-worker/config"
mkdir -p "$HOME"
install() { "$ROOT/install.sh" "$@" >"$TMP/out" 2>&1; }

install --model local/one --critic-model other/two; check "a fresh install succeeds" [ $? -eq 0 ]
check "commands are links"            [ "$(readlink "$HOME/.local/bin/ds-worker")" = "$SKILL/bin/ds-worker" ]
check "Claude Code and Codex get the skill" [ -f "$HOME/.claude/skills/worker/SKILL.md" -a -f "$HOME/.codex/skills/worker/SKILL.md" ]
check "OpenCode agents are real files" [ -f "$OC/agent/ds-worker.md" -a ! -L "$OC/agent/ds-worker.md" ]
check "OpenCode gets the skill where it looks (skills/)" cmp -s "$SKILL/SKILL.md" "$OC/skills/worker/SKILL.md"
check "and each reference" eval '! for r in "$SKILL"/references/*.md; do cmp -s "$r" "$OC/skills/worker/references/$(basename "$r")" || echo bad; done | grep -q bad'
check "and nothing in the old singular skill/ folder" [ ! -e "$OC/skill" ]
check "the models are configured"     [ "$(grep -E '^DS_MODEL(_CRITIC)?=' "$CONF" | tr '\n' ' ')" = "DS_MODEL=local/one DS_MODEL_CRITIC=other/two " ]

echo "DS_IDLE_TIMEOUT=77" >>"$CONF"
install --model local/new; check "a second install changes only what it was asked to" \
  [ "$(grep -cE '^DS_MODEL=local/new$|^DS_MODEL_CRITIC=other/two$|^DS_IDLE_TIMEOUT=77$' "$CONF")" = 3 ]
check "an unchanged agent is not backed up" [ -z "$(find "$HOME" -name '*.bak.*')" ]

printf '# caf\351\nDS_MODEL=local/old\nDS_IDLE_TIMEOUT=77\n' >"$CONF"
install --model 'local/모델'
check "a model name that is not ASCII is written as UTF-8" \
  eval '"$SKILL/bin/ds-doctor" --config | grep -q "DS_MODEL  *local/모델"'
check "and the other lines of the file keep their bytes" \
  cmp -s "$CONF" <(printf '# caf\351\nDS_IDLE_TIMEOUT=77\nDS_MODEL=local/모델\n')

chmod 600 "$CONF"; install --model local/new; check "a private config file stays private" [ "$(ls -l "$CONF" | cut -c1-10)" = -rw------- ]
printf 'DS_IDLE_TIMEOUT=19\nDS_MODEL=old/model\n' >"$CONF"; before="$(cat "$CONF")"
cat >"$TMP/io-fault.cjs" <<'JS'
const fs = require("node:fs"), read = fs.readFileSync;
let reads = 0;
fs.readFileSync = function (p, ...rest) {
  if (p === process.env.FAULT_CONF && ++reads === 2) throw Object.assign(new Error("fixture read failure"), { code: "EIO" });
  return read.call(this, p, ...rest);
};
require("node:module").syncBuiltinESMExports();
JS
FAULT_CONF="$CONF" NODE_OPTIONS="--require=$TMP/io-fault.cjs" install --model new/model; rc=$?
check "a settings file that fails to read while install rewrites it: install fails and writes nothing" \
  eval '[ "$rc" -ne 0 ] && [ "$(cat "$CONF")" = "$before" ] && grep -q "fixture read failure" "$TMP/out"'
rm "$HOME/.local/bin/ds-worker"; echo mine >"$HOME/.local/bin/ds-worker"
install; check "a real file in place of a command is backed up" grep -q mine "$HOME"/.local/bin/ds-worker.bak.*

echo "my own edit" >>"$OC/agent/ds-worker.md"
install; check "an edited agent is updated" cmp -s "$SKILL/agents/ds-worker.md" "$OC/agent/ds-worker.md"
check "and the edit is kept in a backup" grep -q "my own edit" "$OC"/agent/ds-worker.md.bak.*

echo "precious" >"$OC/agent/ds-explorer.md"; chmod a-w "$OC/agent"
install; rc=$?; chmod u+w "$OC/agent"
check "no backup possible: it stops and the file survives" [ "$rc" -ne 0 -a "$(cat "$OC/agent/ds-explorer.md")" = precious ]

rm "$OC/agent/ds-explorer.md"; echo "elsewhere" >"$TMP/linked"; ln -s "$TMP/linked" "$OC/agent/ds-explorer.md"
install; check "a linked agent becomes a real file, its target untouched" \
  [ ! -L "$OC/agent/ds-explorer.md" -a "$(cat "$TMP/linked")" = elsewhere ]

rm "$HOME/.codex/skills/worker"; mkdir "$HOME/.codex/skills/worker"; echo mine >"$HOME/.codex/skills/worker/SKILL.md"
install; check "a real skill directory is kept" [ "$(cat "$HOME/.codex/skills/worker/SKILL.md")" = mine ]

ln -s "$SKILL/bin/ds-serve" "$HOME/.local/bin/ds-serve"; ln -s /bin/echo "$HOME/.local/bin/sync-agents"
mkdir -p "$OC/command"; echo "edited" >"$OC/command/doc-review.md"
install; check "our retired command is removed" [ ! -L "$HOME/.local/bin/ds-serve" ]
check "a foreign one with the same name is kept" [ -L "$HOME/.local/bin/sync-agents" ]
check "an edited retired file is kept"  [ -f "$OC/command/doc-review.md" ]

mv "$OC/agent/ds-explorer.md" "$TMP/x"; mkdir "$OC/agent/ds-explorer.md"
install; check "a folder in place of an agent stops it" [ $? -eq 2 ]; rmdir "$OC/agent/ds-explorer.md"

# An update: files this repository once contained go without a backup.
REPO="$TMP/repo"; mkdir -p "$REPO/skills" "$TMP/new"; cp -R "$SKILL" "$REPO/skills/"; cp "$ROOT/install.sh" "$REPO/"; cd "$REPO" || exit 1
commit() { git add -A; git -c user.name=t -c user.email=t@t commit -qm "$1"; }
git init -q; mkdir skills/worker/command; echo old >skills/worker/command/doc-review.md; commit one; export HOME="$TMP/new" XDG_CONFIG_HOME="$TMP/new/.config"
./install.sh >/dev/null 2>&1; mkdir -p "$XDG_CONFIG_HOME/opencode/command"; echo old >"$XDG_CONFIG_HOME/opencode/command/doc-review.md"
rm -r skills/worker/command; echo newer >>skills/worker/agents/ds-worker.md; commit two
./install.sh >/dev/null 2>&1
check "an update replaces our old agent without a backup" eval 'grep -q newer "$XDG_CONFIG_HOME/opencode/agent/ds-worker.md" && [ -z "$(find "$HOME" -name "*.bak.*")" ]'
check "and removes our retired file" [ ! -e "$XDG_CONFIG_HOME/opencode/command/doc-review.md" ]

OC="$XDG_CONFIG_HOME/opencode"; mkdir -p "$OC/skill/worker/references"; cp "$SKILL/SKILL.md" "$OC/skill/worker/SKILL.md"; cp "$SKILL/references/verification.md" "$OC/skill/worker/references/"
cp "$SKILL/references/opencode-cli.md" "$OC/skill/worker/references/"; echo mine >>"$OC/skill/worker/references/opencode-cli.md"
./install.sh >"$TMP/out" 2>&1
check "an old singular copy of ours is removed" [ ! -e "$OC/skill/worker/SKILL.md" -a ! -e "$OC/skill/worker/references/verification.md" ]
check "an edited one is kept, with a KEPT line" eval '[ -e "$OC/skill/worker/references/opencode-cli.md" ] && grep -q "^KEPT .*skill/worker/references/opencode-cli.md" "$TMP/out"'

install --model nonsense; check "a bad model name is refused" [ $? -eq 2 ]
NODE_OPTIONS="--require $(old_node)" install
check "an old Node: exit 2 and a plain message" [ $? -eq 2 -a "$(cat "$TMP/out")" = "install.sh: Node.js 18 or newer is needed" ]
finish
