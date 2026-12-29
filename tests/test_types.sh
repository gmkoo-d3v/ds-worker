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

# A misspelled field of a model reply or outcome contract must be a type error.
for typo in "http-client.mts:parsed.loopback:parsed.loopbak" "outcome.mts:verifyChangesState:verifyChnagesState"; do
  IFS=: read -r file right wrong <<<"$typo"
  rm -rf "$out/typo"; mkdir -p "$out/typo" && cp -R src tsconfig.json "$out/typo/" && ln -s "$PWD/node_modules" "$out/typo/node_modules"
  grep -qF -- "$right" "$out/typo/src/$file" || { echo "FAIL $right is not in src/$file any more: update this test"; exit 1; }
  perl -pi -e "s/\\Q$right\\E/$wrong/g" "$out/typo/src/$file"
  if node_modules/.bin/tsc -p "$out/typo" --noEmit >/dev/null 2>&1; then echo "FAIL $wrong in src/$file passes the type check"; exit 1; fi
done
echo "PASS a misspelled field of a reply or outcome contract is a type error"
