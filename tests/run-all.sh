#!/usr/bin/env bash
# Runs every tests/test_*.sh at once, except the two sandbox files, which share port 49374 and run one
# after the other. One line per file in name order, the output of those that fail, and exit 1 if any did.
# Nothing here calls a model: the contract test checks the installed opencode, and its live part needs
# DS_CONTRACT_LIVE=1 (see there).
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
unset DS_CONTRACT_LIVE
out="$(mktemp -d "${TMPDIR:-/tmp}/ds-run-all.XXXXXX")" || exit 1
trap 'rm -rf "$out"' EXIT
run() { bash "$1" >"$out/$1.out" 2>&1; echo "$?" >"$out/$1.rc"; }
serial=(test_sandbox.sh test_worker_sandbox.sh)
(for t in "${serial[@]}"; do run "$t"; done) &
for t in test_*.sh; do
  case " ${serial[*]} " in *" $t "*) continue ;; esac
  run "$t" &
done
wait
failed=0
for t in test_*.sh; do
  o="$(cat "$out/$t.out")"
  if [ "$(cat "$out/$t.rc")" = 0 ]; then
    if grep -q '^SKIP' <<<"$o"; then
      printf 'SKIP %s\n' "$t"
    else
      printf 'PASS %s\n' "$t"
      grep -q '^NOTE SKIP' <<<"$o" && grep '^NOTE SKIP' <<<"$o" | sed 's/^/    /'
    fi
  else printf 'FAIL %s\n%s\n' "$t" "$(grep -v '^PASS' <<<"$o" | sed 's/^/    /')"; failed=1
  fi
done
exit "$failed"
