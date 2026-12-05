#!/usr/bin/env bash
# install.sh — install or update ds-worker for Claude Code, Codex and OpenCode.
#
#   ./install.sh [--model <provider/model>] [--critic-model <provider/model>]
#
# The commands and the Claude Code and Codex skills are links into this
# checkout. OpenCode ignores linked agents, so it gets copies: run this again
# after editing them. A file this repository never contained is backed up first.
# Afterwards `ds-doctor` checks the result.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL="$ROOT/skills/worker"
. "$SKILL/lib/config.sh"
OPENCODE="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"

die() { printf 'install.sh: %s\n' "$1" >&2; exit 2; }
say() { printf '%s\n' "$1"; }

MODEL=""; CRITIC=""
while [ $# -gt 0 ]; do
  case "$1" in
    --model|--critic-model)
      [[ "${2:-}" =~ ^[A-Za-z0-9._-]+/[^[:space:]]+$ ]] || die "$1 needs provider/model, as \`opencode models\` prints it"
      if [ "$1" = --model ]; then MODEL="$2"; else CRITIC="$2"; fi
      shift 2 ;;
    -h|--help) sed -n '2,/^set /p' "${BASH_SOURCE[0]}" | sed -e '$d' -e 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option $1" ;;
  esac
done
for tool in jq curl git perl; do command -v "$tool" >/dev/null || die "$tool not found on PATH"; done
command -v opencode >/dev/null || say "note: opencode is not on PATH; only \`ds-worker direct\` works without it"

# Is this a version of ours, from any commit? Then nothing is lost with it.
shipped() { [ -n "$(git -C "$ROOT" log --all -n 1 --format=%h --find-object="$(git hash-object --no-filters "$1")" -- skills/worker 2>/dev/null)" ]; }

backup() {   # $1 = path; stops the install rather than lose a file
  local copy
  copy="$(mktemp "$1.bak.XXXXXX")" && cp -p "$1" "$copy" || die "could not back up $1; nothing was replaced"
  say "backed up $1 -> $copy"
}

link() {   # $1 = source, $2 = destination
  mkdir -p "$(dirname "$2")"
  if [ -d "$2" ] && [ ! -L "$2" ]; then
    say "KEPT $2: it is a real directory; remove it to use this checkout"; return 0
  fi
  if [ -f "$2" ] && [ ! -L "$2" ]; then shipped "$2" || backup "$2"; fi
  ln -sfn "$1" "$2"
}

copy() {   # $1 = source, $2 = destination
  mkdir -p "$(dirname "$2")"
  [ ! -d "$2" ] || die "$2 is a directory"
  if [ -f "$2" ] && [ ! -L "$2" ]; then
    cmp -s "$1" "$2" && return 0
    shipped "$2" || backup "$2"
  fi
  put "$2" <"$1"
  say "installed $2"
}

put() {   # stdin -> $1, complete or not at all, readable only by you; a link is replaced, not followed
  local new; new="$(mktemp "$1.new.XXXXXX")"
  cat >"$new"; mv -f "$new" "$1"
}

for src in "$SKILL"/bin/*; do link "$src" "$HOME/.local/bin/$(basename "$src")"; done
for tool in .claude .codex; do link "$SKILL" "$HOME/$tool/skills/worker"; done
for src in "$SKILL"/agents/*.md; do copy "$src" "$OPENCODE/agent/$(basename "$src")"; done
for src in "$SKILL"/SKILL.md "$SKILL"/references/*.md; do copy "$src" "$OPENCODE/skill/worker/${src#"$SKILL"/}"; done

# What earlier versions installed and this one no longer has.
for name in ds-serve ds-worker-rr sync-agents; do
  old="$HOME/.local/bin/$name"
  [ "$(readlink "$old" || true)" != "$SKILL/bin/$name" ] || { rm -f "$old"; say "removed $old"; }
done
for old in "$OPENCODE"/command/doc-review.md "$OPENCODE"/skill/worker/references/{delegation-playbook,portability}.md; do
  [ -f "$old" ] || continue
  if shipped "$old"; then rm -f "$old"; say "removed $old"; else say "KEPT $old: retired, but edited since it was installed"; fi
done

[ -e "$DS_CONFIG" ] || { mkdir -p "$(dirname "$DS_CONFIG")"; cp "$SKILL/config.example" "$DS_CONFIG"; say "created $DS_CONFIG"; }
for pair in "DS_MODEL=$MODEL" "DS_MODEL_CRITIC=$CRITIC"; do
  [ -n "${pair#*=}" ] || continue
  # Drop the key's old lines, then append: the rest of the file stays as it is.
  rest="$(sed "/^[[:space:]]*${pair%%=*}[[:space:]]*=/d" "$DS_CONFIG")"
  printf '%s\n%s\n' "$rest" "$pair" | put "$(perl -MCwd=realpath -e 'print realpath(shift)' "$DS_CONFIG")"
done
[ -n "$(ds_file_value DS_MODEL)" ] || say "next: ./install.sh --model <provider/model>   (\`opencode models\` lists them)"
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) say "next: add $HOME/.local/bin to your PATH" ;; esac
say "done; check it with: ds-doctor"
