#!/usr/bin/env bash
# usage: mutate-build.sh <file> <perl substitution> <test command...>: like mutate.sh, and rebuilds skills/worker/lib around the mutant
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
f="$1"; sub="$2"; shift 2
if ! "$@" >/dev/null 2>&1; then echo "BASELINE FAILS: $*"; exit 2; fi
orig="$(mktemp "${f}.orig.XXXXXX")" || exit 2
cp -p "$f" "$orig"
restore() {
  if [ -e "$orig" ]; then
    mv -f "$orig" "$f"
    npm --prefix "$ROOT" run build >/dev/null 2>&1
  fi
}
trap 'restore' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
perl -0pi -e "$sub" "$f"
if cmp -s "$f" "$orig"; then echo "NOT APPLIED $sub"; restore; exit 2; fi
npm --prefix "$ROOT" run build >/dev/null 2>&1 || { echo "BUILD FAILED $sub"; restore; exit 2; }
if "$@" >/dev/null 2>&1; then echo "SURVIVED $sub"; else echo "KILLED   $sub"; fi
restore
