#!/usr/bin/env bash
# usage: mutate.sh <file> <perl substitution> <test command...>; prints KILLED or SURVIVED, then restores the file
f="$1"; sub="$2"; shift 2
if ! "$@" >/dev/null 2>&1; then echo "BASELINE FAILS: $*"; exit 2; fi
orig="$(mktemp "${f}.orig.XXXXXX")" || exit 2
cp -p "$f" "$orig"
restore() { [ -e "$orig" ] && mv -f "$orig" "$f"; }
trap 'restore' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
perl -0pi -e "$sub" "$f"
if cmp -s "$f" "$orig"; then echo "NOT APPLIED $sub"; restore; exit 2; fi
if "$@" >/dev/null 2>&1; then echo "SURVIVED $sub"; else echo "KILLED   $sub"; fi
restore
