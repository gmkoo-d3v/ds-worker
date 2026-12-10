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
: >"$scratch/old.raw"
for f in "${old[@]}"; do
  rc=0; bash "$scratch/tests/$f" >>"$scratch/old.raw" 2>&1 || rc=$?
  if [ "$rc" -ne 0 ]; then echo "the old test $f exited $rc:"; cat "$scratch/old.raw"; exit 2; fi
done
grep -E '^(PASS|FAIL)' "$scratch/old.raw" | sort >"$scratch/old.txt" || true
: >"$scratch/new.raw"
for f in "${new[@]}"; do
  rc=0; bash "tests/$f" >>"$scratch/new.raw" 2>&1 || rc=$?
  if [ "$rc" -ne 0 ]; then echo "the new test $f exited $rc:"; cat "$scratch/new.raw"; exit 1; fi
done
grep -E '^(PASS|FAIL)' "$scratch/new.raw" | sort >"$scratch/new.txt" || true
if grep -q '^FAIL' "$scratch/old.txt"; then echo "the old files fail on their own:"; grep '^FAIL' "$scratch/old.txt"; exit 2; fi
if [ ! -s "$scratch/old.txt" ]; then echo "the old files printed no PASS line"; exit 2; fi
if grep -q '^FAIL' "$scratch/new.txt"; then echo "FAIL lines in the new files:"; grep '^FAIL' "$scratch/new.txt"; exit 1; fi
if ! diff "$scratch/old.txt" "$scratch/new.txt"; then echo "the PASS lines differ (< old, > new)"; exit 1; fi
echo "same $(wc -l <"$scratch/new.txt" | tr -d ' ') PASS lines"
