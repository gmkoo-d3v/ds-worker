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
    check "$name scopes external_directory with *:deny and no /tmp/opencode" \
      eval '[ "$(sed -n '\''/^  external_directory:/{n;p;}'\'' <<<"$head" | tr -d " ")" = "\"*\":deny" ] && ! grep -qE "\"/tmp/opencode(/|\")" <<<"$head" && [ -z "$(awk '\''/^  external_directory:/{e=1;next} /^  [a-z_]/{e=0} e && /\"\*\": *allow/'\'' <<<"$head")" ]'
    if [ "$name" != doc-critic ]; then
      for t in list glob; do
        check "$name denies external temp enumeration in $t" \
          eval 'awk -v k="  $t:" '\''$0==k{in_s=1;next} /^  [a-z_]/{in_s=0} in_s'\'' <<<"$head" | grep -q "\"/private/var/folders/\*\*\": deny"'
      done
    fi
  fi
  [ "$name" = ds-worker ] || check "$name may neither edit nor run commands" [ -z "$(grep -E '^ +(edit|bash): *allow' <<<"$head")" ]
done
finish
