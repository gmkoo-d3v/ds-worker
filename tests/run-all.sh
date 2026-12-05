#!/usr/bin/env bash
# Runs every tests/test_*.sh; one line per file, the output of those that fail,
# and exit 1 if any did. Nothing here calls a model: the contract test checks the
# installed opencode, and its live part needs DS_CONTRACT_LIVE=1 (see there).
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
unset DS_CONTRACT_LIVE
failed=0
for t in test_*.sh; do
  if out="$(bash "$t" 2>&1)"; then printf '%s %s\n' "$(grep -q ^SKIP <<<"$out" && echo SKIP || echo PASS)" "$t"
  else printf 'FAIL %s\n%s\n' "$t" "$(grep -v '^PASS' <<<"$out" | sed 's/^/    /')"; failed=1
  fi
done
exit "$failed"
