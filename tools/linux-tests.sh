#!/usr/bin/env bash
# For docs/linux-test: TESTS=tools/linux-tests.sh, after node_modules/.bin/tsc -p tests/unit on the Mac. Runs the suite, then the unit tests built on the Mac (tests/unit/.build)
# with fast-check and pure-rand copied from the checkout, because the native tsc of the Mac does not run there.
mkdir -p node_modules && cp -R /src/node_modules/fast-check /src/node_modules/pure-rand node_modules/
bash tests/run-all.sh; suite=$?
echo "== unit tests from the Mac build, Node $(node --version) =="
files="$(find tests/unit/.build/tests/unit -name '*.test.mjs' 2>/dev/null | sort)"
[ -n "$files" ] || { echo "FAIL no unit tests in tests/unit/.build: run node_modules/.bin/tsc -p tests/unit on the Mac first"; exit 1; }
# shellcheck disable=SC2086
node --test --test-reporter=spec $files 2>&1 | grep -E '^ℹ (tests|pass|fail)|^✖|Counterexample|cases with' ; unit=${PIPESTATUS[0]}
echo "suite=$suite unit=$unit"
[ "$suite" = 0 ] && [ "$unit" = 0 ]
