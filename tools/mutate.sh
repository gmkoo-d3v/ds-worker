#!/usr/bin/env bash
# usage: mutate.sh <file> <perl substitution> <test command...>; prints KILLED or SURVIVED, then restores the file
f="$1"; sub="$2"; shift 2
if ! "$@" >/dev/null 2>&1; then echo "BASELINE FAILS: $*"; exit 2; fi
cp "$f" "$f.orig"
trap '[ -e "$f.orig" ] && mv "$f.orig" "$f"' EXIT
perl -0pi -e "$sub" "$f"
if cmp -s "$f" "$f.orig"; then echo "NOT APPLIED $sub"; mv "$f.orig" "$f"; exit 2; fi
if "$@" >/dev/null 2>&1; then echo "SURVIVED $sub"; else echo "KILLED   $sub"; fi
mv "$f.orig" "$f"
