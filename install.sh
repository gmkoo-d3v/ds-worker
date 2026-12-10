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
unset CDPATH
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ "$(node -p 'parseInt(process.versions.node) >= 18' 2>/dev/null)" = true ] \
  || { printf 'install.sh: Node.js 18 or newer is needed\n' >&2; exit 2; }
DS_INSTALL_ROOT="$ROOT" exec node "$ROOT/skills/worker/lib/install.mjs" "$@"
