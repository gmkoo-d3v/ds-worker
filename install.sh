#!/usr/bin/env bash
# install.sh — install or update standalone ds-worker v3 for Claude Code and Codex.
#
#   ./install.sh [--model <model>] [--endpoint <url>] [--critic-model <model>]
#                [--critic-endpoint <url>] [--effort <level>]
#
# The commands and the Claude Code and Codex skills are symlinks into this
# checkout. Any foreign regular file at those paths is backed up first.
# Requires Node.js >=22 and git (no OpenCode, no curl).
# Afterwards run 'ds-worker setup' (optional) and 'ds-doctor' to verify.
set -euo pipefail
unset CDPATH
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ "$(node -p 'parseInt(process.versions.node) >= 22' 2>/dev/null)" = true ] \
  || { printf 'install.sh: Node.js 22 or newer is needed\n' >&2; exit 2; }
DS_INSTALL_ROOT="$ROOT" exec node "$ROOT/skills/worker/lib/install.mjs" "$@"
