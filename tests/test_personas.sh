#!/usr/bin/env bash
# The persona files name no model and deny every tool they do not allow by name:
# OpenCode v2 starts each agent from "allow everything".
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
for f in "$SKILL"/agents/*.md; do
  name="$(basename "$f" .md)"
  head="$(awk '/^---$/ { n++; next } n == 1 && !/^ *#/' "$f")"
  check "$name names no model" [ -z "$(grep '^model:' <<<"$head")" ]
  check "$name denies everything first" [ "$(sed -n '/^permission:/{n;p;}' <<<"$head" | tr -d ' ')" = '"*":deny' ]
  [ "$name" = ds-worker ] || check "$name may neither edit nor run commands" [ -z "$(grep -E '^ +(edit|bash): *allow' <<<"$head")" ]
done
finish
