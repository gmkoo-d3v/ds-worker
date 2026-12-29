#!/usr/bin/env bash
# Native v3 prompts: all 5 roles exist, are non-empty, have no YAML frontmatter,
# and do not mention OpenCode.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
for role in explorer reviewer worker critic direct; do
  f="$SKILL/prompts/$role.md"
  check "$role.md exists and is non-empty" [ -s "$f" ]
  check "$role.md has no YAML frontmatter" eval '[ "$(head -n 1 "$f")" != "---" ]'
  check "$role.md does not reference OpenCode" eval '! grep -qi "opencode" "$f"'
done
finish
