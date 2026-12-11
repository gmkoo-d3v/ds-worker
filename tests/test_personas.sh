#!/usr/bin/env bash
# The persona files name no model and deny every tool they do not allow by name:
# OpenCode v2 starts each agent from "allow everything".
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
for f in "$SKILL"/agents/*.md; do
  name="$(basename "$f" .md)"
  head="$(awk '/^---$/ { n++; next } n == 1 && !/^ *#/' "$f")"
  check "$name names no model" [ -z "$(grep '^model:' <<<"$head")" ]
  check "$name denies everything first" [ "$(sed -n '/^permission:/{n;p;}' <<<"$head" | tr -d ' ')" = '"*":deny' ]
  if [ "$name" = ds-worker ]; then
    check "$name denies external_directory completely" grep -qE '^  external_directory: *deny$' <<<"$head"
  else
    check "$name scopes external_directory with *:deny and only per-run ds-worker temp dirs" \
      eval '[ "$(sed -n '\''/^  external_directory:/{n;p;}'\'' <<<"$head" | tr -d " ")" = "\"*\":deny" ] && ! grep -qE "\"/tmp/opencode(/|\")" <<<"$head" && ! grep -qE "\"(/private)?/var/folders/\*/\*/T/opencode(/|\")" <<<"$head" && ! grep -qE "\"/run/user/\*/(tmp/)?opencode(/|\")" <<<"$head" && [ -z "$(awk '\''/^  external_directory:/{e=1;next} /^  [a-z_]/{e=0} e && /\"\*\": *allow/'\'' <<<"$head")" ]'
  fi
  [ "$name" = ds-worker ] || check "$name may neither edit nor run commands" [ -z "$(grep -E '^ +(edit|bash): *allow' <<<"$head")" ]
done
finish
