#!/usr/bin/env bash
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
JAR="${TLA2TOOLS:-tools/tla2tools.jar}"
[ -f "$JAR" ] && java -version >/dev/null 2>&1 || { echo "SKIP no TLA+ tools: put tla2tools.jar in tools/ (github.com/tlaplus/tlaplus releases) and install java"; exit 0; }
FAILED=0
tlc() {
  local model="$1" scratch; scratch="$(mktemp -d "${TMPDIR:-/tmp}/ds-tla.XXXXXX")"
  cp "models/$model.tla" "models/$model.cfg" "$scratch/"
  (cd "$scratch" && java -cp "$OLDPWD/$JAR" pcal.trans "$model.tla" >/dev/null 2>&1 && java -XX:+UseParallelGC -cp "$OLDPWD/$JAR" tlc2.TLC -deadlock -workers auto "$model" 2>&1)
  rm -rf "$scratch"
}
out="$(tlc ApplyLock)"
if grep -q "No error has been found" <<<"$out"; then echo "PASS ApplyLock: Mutex and ReleaseOwnLock hold in every state ($(grep -o '[0-9]* distinct states found' <<<"$out"))"
else echo "FAIL ApplyLock:"; tail -20 <<<"$out"; FAILED=1; fi
out="$(tlc ApplyLockOld)"
if grep -q "Error: Invariant Mutex is violated" <<<"$out"; then echo "PASS ApplyLockOld: the lock before the breaker lets two applies hold it (the counterexample stays found)"
else echo "FAIL ApplyLockOld: the old counterexample was not found"; tail -20 <<<"$out"; FAILED=1; fi
exit "$FAILED"
