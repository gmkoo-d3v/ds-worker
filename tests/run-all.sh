#!/usr/bin/env bash
# Runs every tests/test_*.sh. One line per file in name order, the output of those that fail,
# and exit 1 if any did. Nothing here calls a real model or requires opencode/curl on PATH.
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
out="$(mktemp -d "${TMPDIR:-/tmp}/ds-run-all.XXXXXX")" || exit 1
trap 'rm -rf "$out"' EXIT
run() { bash "$1" >"$out/$1.out" 2>&1; echo "$?" >"$out/$1.rc"; }
# Each file can launch several Node and Git processes. Bound contention so
# deadline and throughput probes still measure the operation under test.
limit=${DS_TEST_JOBS:-4}
[[ "$limit" =~ ^[1-9][0-9]*$ ]] || { echo "DS_TEST_JOBS must be a positive integer" >&2; exit 2; }
for t in test_*.sh; do
  # macOS Bash 3.2 lacks wait -n.
  while [ "$(jobs -pr | wc -l)" -ge "$limit" ]; do sleep 0.25; done
  run "$t" &
done
wait
failed=0
for t in test_*.sh; do
  o="$(cat "$out/$t.out")"
  if [ "$(cat "$out/$t.rc")" = 0 ]; then
    if grep -q '^SKIP' <<<"$o"; then
      printf 'SKIP %s\n' "$t"
      if [ "${DS_STRICT_TESTS:-0}" = 1 ]; then failed=1; fi
    else
      printf 'PASS %s\n' "$t"
      grep -q '^NOTE SKIP' <<<"$o" && grep '^NOTE SKIP' <<<"$o" | sed 's/^/    /'
    fi
  else printf 'FAIL %s\n%s\n' "$t" "$(grep -v '^PASS' <<<"$o" | sed 's/^/    /')"; failed=1
  fi
done
exit "$failed"
