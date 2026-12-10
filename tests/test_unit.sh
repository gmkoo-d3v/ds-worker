#!/usr/bin/env bash
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
node_modules/.bin/tsc --version >/dev/null 2>&1 || { echo "SKIP run npm install for the unit tests"; exit 0; }
build="tests/unit/.build-$$"
trap 'rm -rf "$build"' EXIT
node_modules/.bin/tsc -p tests/unit --outDir "$build" || exit 1
files=()
while IFS= read -r f; do files+=("$f"); done < <(find "$build/tests/unit" -name "*.test.mjs" | sort)
[ "${#files[@]}" -gt 0 ] || { echo "FAIL no unit tests were built"; exit 1; }
rep=()
node --test --test-reporter=spec -e "" >/dev/null 2>&1 && rep=(--test-reporter=spec)
node --test "${rep[@]}" "${files[@]}"
