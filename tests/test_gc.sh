#!/usr/bin/env bash
# ds-worker gc CLI behavior: dry-run default, TTL validation, protected states, and --include-unapplied.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stub_v3
export HOME="$TMP/home" STUB_TEXT="$WORKER_REPORT"
mkdir -p "$HOME" "$TMP/work"
cd "$TMP/work" && git init -q . && echo 1 >a && git add a && git -c user.name=t -c user.email=t@t commit -qm x

ds gc --older-than 0d --json
check "gc rejects --older-than 0d with exit 2 and JSON v2 refusal" \
  eval '[ "$RC" -eq 2 ] && [ "$(jq -r .schema_version <<<"$OUT")" = 2 ] && [ "$(jq -r .outcome <<<"$OUT")" = REFUSED ] && [ "$(jq -r .sweep_ok <<<"$OUT")" = true ] && [ "$(jq -r ".survivors | length" <<<"$OUT")" = 0 ]'

ds worker --json --quiet x
RUN="$(field .run)"
R="$DS_STATE_DIR/runs/$RUN"
check "worker writes lifecycle.json with state=finalized" [ "$(jq -r .state "$R/lifecycle.json")" = finalized ]

# Backdate lifecycle.json
node -e '
const fs = require("fs"), p = process.argv[1];
const d = JSON.parse(fs.readFileSync(p, "utf8"));
d.updated_at = new Date(Date.now() - 86400000 * 10).toISOString();
fs.writeFileSync(p, JSON.stringify(d, null, 2));
' "$R/lifecycle.json"

ds gc --older-than 1d --json
check "gc defaults to dry-run and keeps unapplied CLEAN_RESULT" \
  eval '[ "$RC" -eq 0 ] && [ "$(jq -r .dry_run <<<"$OUT")" = true ] && [ "$(jq -r ".deleted | length" <<<"$OUT")" = 0 ] && [ -d "$R" ]'

ds gc --older-than 1d --include-unapplied --yes --json
check "gc --include-unapplied --yes removes expired unapplied run" \
  eval '[ "$RC" -eq 0 ] && [ "$(jq -r ".deleted | length" <<<"$OUT")" = 1 ] && [ ! -d "$R" ]'

# Active worker run: GC preserves it, and apply reports active worker
STUB_RUN="touch '$TMP/w-started'; sleep 3"
mock_set
"$SKILL/bin/ds-worker" worker --quiet x >/dev/null 2>&1 & wpid=$!
for _ in $(seq 1 100); do [ -e "$TMP/w-started" ] && break; sleep 0.05; done
ARUN="$(basename "$(find "$DS_STATE_DIR/runs" -mindepth 1 -maxdepth 1 -name '*-worker' | head -n 1)")"
ds gc --older-than 1s --include-unapplied --yes --json
check "gc preserves active worker run" eval '[ "$RC" -eq 0 ] && [ -d "$DS_STATE_DIR/runs/$ARUN" ] && [ "$(jq -r ".deleted | length" <<<"$OUT")" = 0 ]'
ds apply "$ARUN"
check "apply reports active worker run distinctly" eval '[ "$RC" -eq 2 ] && grep -q "worker run is active" <<<"$ERR_OUT"'
# SIGKILL the active worker and confirm gc --include-unapplied --yes STILL preserves it (lifecycle active)
kill -9 "$wpid" 2>/dev/null || true; wait "$wpid" 2>/dev/null || true
ds gc --older-than 1s --include-unapplied --yes --json
check "gc preserves SIGKILLed active worker run even with --include-unapplied" eval '[ "$RC" -eq 0 ] && [ -d "$DS_STATE_DIR/runs/$ARUN" ]'

# Readers publish their logs at completion. Pin the stamp to seed an expired
# log while the real reader still holds the lock through a symlinked state path.
ln -s "$DS_STATE_DIR" "$TMP/state-link"
export DS_STATE_DIR="$TMP/state-link"
cat >"$TMP/reader-stamp.cjs" <<'NODE'
global.Date = class extends Date {
  constructor(...args) { super(...(args.length ? args : [2020, 0, 1, 0, 0, 0])); }
};
const crypto = require("node:crypto");
const origRandomBytes = crypto.randomBytes;
crypto.randomBytes = (n, ...rest) => (n === 2 && rest.length === 0 ? Buffer.from([0xab, 0xcd]) : origRandomBytes(n, ...rest));
require("node:module").syncBuiltinESMExports();
NODE
STUB_RUN="" STUB_TEXT="$EXPLORER_REPORT" MOCK_TOUCH_FILE="$TMP/r-started" MOCK_DELAY_MS=2200
mock_set
NODE_OPTIONS="$NODE_OPTIONS --require=$TMP/reader-stamp.cjs" "$SKILL/bin/ds-worker" explorer --quiet --json x >"$TMP/reader.json" 2>"$TMP/reader.err" & rpid=$!
for _ in $(seq 1 100); do [ -e "$TMP/r-started" ] && break; sleep 0.05; done
stem="20200101-000000-$rpid-abcd-explorer"
touch -t 202001010000 "$DS_STATE_DIR/runs/$stem.verify"
STUB_RUN="" MOCK_TOUCH_FILE="" MOCK_DELAY_MS=0
for mode in --dry-run --yes; do
  ds gc --older-than 1s "$mode" --json
  check "gc $mode sees the active canonical reader lock through a symlink" \
    jq -e --arg name "$stem.verify" 'any(.kept[]; .name == $name and (.reason | contains("reader run is active")))' <<<"$OUT"
done
wait "$rpid" || FAILED=1
check "reader raw_log keeps the logical state path" \
  test "$(jq -r .raw_log "$TMP/reader.json")" = "$DS_STATE_DIR/runs/$stem.json"
ds gc --older-than 1s --yes --json
check "gc removes the expired reader log after unlock" test ! -e "$DS_STATE_DIR/runs/$stem.verify"

finish
