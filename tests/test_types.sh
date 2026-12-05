#!/usr/bin/env bash
# Type-checks src/ and compares the JavaScript in skills/worker/lib with a fresh build.
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
node_modules/.bin/tsc --version >/dev/null 2>&1 || { echo "SKIP run npm install for the type check"; exit 0; }
out="$(mktemp -d "${TMPDIR:-/tmp}/ds-build.XXXXXX")" || exit 1
trap 'rm -rf "${out:?}"' EXIT
node_modules/.bin/tsc -p . --outDir "$out" || exit 1
for f in "$out"/*.mjs skills/worker/lib/*.mjs; do
  cmp "$out/${f##*/}" "skills/worker/lib/${f##*/}" || { echo "FAIL run npm run build (or delete a file that has no source)"; exit 1; }
done
echo "PASS no type errors, and the built files are current"
