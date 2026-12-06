#!/usr/bin/env bash
# usage: tools/compare-checks.sh OLD_FILE... -- NEW_FILE...
# Runs the old test files from git HEAD and the new files from the working tree; passes when both
# print exactly the same multiset of PASS lines and no FAIL line.
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
old=(); new=(); side=old
for a in "$@"; do [ "$a" = -- ] && { side=new; continue; }; if [ $side = old ]; then old+=("$a"); else new+=("$a"); fi; done
scratch="$(mktemp -d "${TMPDIR:-/tmp}/ds-compare.XXXXXX")"; trap 'rm -rf "$scratch"' EXIT
mkdir -p "$scratch/tests"; git show HEAD:tests/lib.sh >"$scratch/tests/lib.sh"
for f in "${old[@]}"; do git show "HEAD:tests/$f" >"$scratch/tests/$f" || { echo "cannot read tests/$f at HEAD"; exit 2; }; done
sed -i.bak "s#^ROOT=.*#ROOT=\"$PWD\"#" "$scratch/tests/lib.sh"
for f in "${old[@]}"; do bash "$scratch/tests/$f"; done 2>&1 | grep -E '^(PASS|FAIL)' | sort >"$scratch/old.txt"
for f in "${new[@]}"; do bash "tests/$f"; done 2>&1 | grep -E '^(PASS|FAIL)' | sort >"$scratch/new.txt"
if grep -q '^FAIL' "$scratch/old.txt"; then echo "the old files fail on their own:"; grep '^FAIL' "$scratch/old.txt"; exit 2; fi
if [ ! -s "$scratch/old.txt" ]; then echo "the old files printed no PASS line"; exit 2; fi
if grep -q '^FAIL' "$scratch/new.txt"; then echo "FAIL lines in the new files:"; grep '^FAIL' "$scratch/new.txt"; exit 1; fi
if ! diff "$scratch/old.txt" "$scratch/new.txt"; then echo "the PASS lines differ (< old, > new)"; exit 1; fi
echo "same $(wc -l <"$scratch/new.txt" | tr -d ' ') PASS lines"
