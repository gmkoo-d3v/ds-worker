#!/usr/bin/env bash
f="$1"; sub="$2"; shift 2
cp "$f" "$f.orig"; perl -0pi -e "$sub" "$f"
if cmp -s "$f" "$f.orig"; then echo "NOT APPLIED $sub"; mv "$f.orig" "$f"; exit 2; fi
npm run build >/dev/null 2>&1 || { echo "BUILD FAILED $sub"; mv "$f.orig" "$f"; npm run build >/dev/null; exit 2; }
if "$@" >/dev/null 2>&1; then echo "SURVIVED $sub"; else echo "KILLED   $sub"; fi
mv "$f.orig" "$f"; npm run build >/dev/null
