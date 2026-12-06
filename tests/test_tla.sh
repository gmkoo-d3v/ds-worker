#!/usr/bin/env bash
# TLC model checks of apply's lock (models/). Needs java and tools/tla2tools.jar, or TLA2TOOLS=<jar>.
# DS_TLA_FULL=1 adds the four-process run of the current protocol (minutes).
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
JAR="${TLA2TOOLS:-tools/tla2tools.jar}"
case "$JAR" in /*) ;; *) JAR="$PWD/$JAR" ;; esac
[ -f "$JAR" ] && java -version >/dev/null 2>&1 || { echo "SKIP no TLA+ tools: put tla2tools.jar in tools/ (github.com/tlaplus/tlaplus releases) and install java"; exit 0; }
FAILED=0
tlc() {   # $1 = module, $2 = config
  local scratch; scratch="$(mktemp -d "${TMPDIR:-/tmp}/ds-tla.XXXXXX")"
  cp "models/$1.tla" "models/$2.cfg" "$scratch/"
  (cd "$scratch" && java -cp "$JAR" pcal.trans "$1.tla" >/dev/null 2>&1 && java -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -deadlock -workers auto -config "$2.cfg" "$1" 2>&1)
  rm -rf "$scratch"
}
holds() {   # $1 = module, $2 = config, $3 = what
  local out; out="$(tlc "$1" "$2")"
  if grep -q "No error has been found" <<<"$out"; then echo "PASS $2: $3 ($(grep -oE '[0-9,]+ distinct states found' <<<"$out" | tail -1))"
  else echo "FAIL $2: expected no error"; tail -20 <<<"$out"; FAILED=1; fi
}
breaks() {   # $1 = module, $2 = config, $3 = invariant, $4 = what
  local out; out="$(tlc "$1" "$2")"
  if grep -q "Error: Invariant $3 is violated" <<<"$out"; then echo "PASS $2: $4"
  else echo "FAIL $2: expected $3 to be violated"; tail -20 <<<"$out"; FAILED=1; fi
}
holds ApplyLock ApplyLock "the breaker and token protocol keeps Mutex and ReleaseOwnLock with a crash and a reused pid, 3 processes"
breaks ApplyLock ApplyLockPid ReleaseOwnLock "comparing holders by pid alone lets a reused pid lose its lock"
breaks ApplyLockOld ApplyLockOld Mutex "the lock before the breaker lets two applies hold it"
[ -n "${DS_TLA_FULL:-}" ] && holds ApplyLock ApplyLock4 "the same with 4 processes"
exit "$FAILED"
