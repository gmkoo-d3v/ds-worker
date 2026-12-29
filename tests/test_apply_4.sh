#!/usr/bin/env bash
# ds-worker apply: the only way a worker's change reaches the user's folder.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stub_v3
export HOME="$TMP/home" STUB_TEXT="$WORKER_REPORT" GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
mkdir -p "$HOME" "$TMP/outside"
cd "$TMP/work" && git init -q . && echo 1 >a && echo c >c && mkdir ro d && echo k >ro/keep && echo k >d/k
ln -s "$TMP/outside/target" lk; git add -A; git commit -qm x
work() { export STUB_RUN="$1"; shift; ds worker --json --quiet "$@" x; RUN="$(field .run)"; R="$DS_STATE_DIR/runs/$RUN"; }
sha256() { node -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "$1"; }
# One line per entry under $1 (its top .git left out): path, type, mode, content or link target; INO=1 adds the inode.
cat >"$TMP/state.js" <<'JS'
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const out = [];
const walk = (dir, rel) => {
  for (const name of fs.readdirSync(dir).sort()) {
    if (rel === "" && name === ".git" && !process.env.WITH_GIT) continue;
    const abs = path.join(dir, name), st = fs.lstatSync(abs), r = rel === "" ? name : `${rel}/${name}`;
    const ino = process.env.INO ? ` ${st.ino}` : "";
    if (st.isSymbolicLink()) out.push(`${r} l${ino} ${fs.readlinkSync(abs)}`);
    else if (st.isDirectory()) { out.push(`${r} d ${st.mode}${ino}`); walk(abs, r); }
    else out.push(`${r} f ${st.mode}${ino} ${crypto.createHash("sha1").update(fs.readFileSync(abs)).digest("hex")}`);
  }
};
walk(process.argv[2], "");
console.log(out.join("\n"));
JS
state() { node "$TMP/state.js" "$1"; }
untouched() { INO=1 state "$TMP/work"; }
lists() { grep -qxF "  $1" <<<"$ERR_OUT"; }
mode() { node -e 'process.stdout.write((require("fs").lstatSync(process.argv[1]).mode & 0o7777).toString(8))' "$1"; }
# Cleanup after a complete apply: what cannot be removed is named, and the apply still succeeds.
cat >"$TMP/stuck.cjs" <<'JS'
// Head never imports the worker tree in a sandboxed apply. Inject the same
// unlink fault into the mock launcher's helper, whose environment is clean.
const cp = require("node:child_process"), spawnSync = cp.spawnSync;
cp.spawnSync = function (file, args, ...rest) {
  if (file === "/usr/bin/sandbox-exec" && args.at(-1) === "remove-run") {
    args = [...args.slice(0, -2), "--require", __filename, ...args.slice(-2)];
  }
  return spawnSync.call(this, file, args, ...rest);
};
const fs = require("node:fs"), orig = fs.unlinkSync;
fs.unlinkSync = function (p, ...args) {
  if (typeof p === "string" && p.endsWith("-worker/work/d/k")) throw Object.assign(new Error("fixture: operation not permitted"), { code: "EPERM" });
  return orig.call(this, p, ...args);
};
require("node:module").syncBuiltinESMExports();
JS
work 'echo cleaned >>a'
NODE_OPTIONS="$NODE_OPTIONS --require=$TMP/stuck.cjs" ds apply "$RUN"
check "a file in work/ that cannot be removed: exit 0, the full listing, and a warning naming it" \
  eval '[ "$RC" -eq 0 ] && [ "$(tail -1 a)" = cleaned ] && grep -qxF "  a" <<<"$OUT" && grep -q "^warning: " <<<"$OUT" && grep -qxF "  $(cd "$R" && pwd -P)/work/d/k" <<<"$OUT"'
check "and what could be removed is gone" eval '[ ! -e "$R/base" ] && [ ! -e "$R/work/a" ] && [ -e "$R/work/d/k" ]'
git checkout -q -- a
if command -v chflags >/dev/null && chflags uchg d/k 2>/dev/null; then
  chflags nouchg d/k
  work 'echo locked-in-work >>a; chflags uchg d/k'
  ds apply "$RUN"
  check "chflags uchg on a file in work/: exit 0, applied, and the locked file named" \
    eval '[ "$RC" -eq 0 ] && [ "$(tail -1 a)" = locked-in-work ] && grep -qxF "  $(cd "$R" && pwd -P)/work/d/k" <<<"$OUT"'
  chflags nouchg "$R/work/d/k"
  git checkout -q -- a
else
  echo "NOTE no chflags uchg here: the locked-file cleanup is tested with a failing unlink only"
fi

# A user's git attributes file is not read by ds-worker's git: changing it after the run changes nothing.
work 'echo attrs >>a'
mkdir -p "$XDG_CONFIG_HOME/git"; printf '* -diff\n' >"$XDG_CONFIG_HOME/git/attributes"
ds apply "$RUN"; rm -f "$XDG_CONFIG_HOME/git/attributes"
check "a git attributes file of the user's that changed after the run does not stop apply" eval '[ "$RC" -eq 0 ] && [ "$(tail -1 a)" = attrs ]'
git checkout -q -- a

work 'printf "#!/bin/sh\n" >tool; chmod 755 tool'
old="$(umask)"; umask 0177; ds apply "$RUN"; umask "$old"
check "a new executable keeps its exec bit under a umask that drops it" eval '[ "$RC" -eq 0 ] && [ -x tool ] && [ "$(mode tool)" = 700 ]'
rm -f tool

# Only a CLEAN_RESULT run with execution=completed and verdict=DONE is applied.
not_applied() {   # $1 = the outcome result.json must hold
  local before want="$1"; before="$(untouched)"
  check "(the run ended $want)" [ "$(jq -r .outcome "$R/result.json")" = "$want" ]
  ds apply "$RUN" --allow-flagged
  check "a $want run is refused: exit 2, nothing written" \
    eval '[ "$RC" -eq 2 ] && [ "$(untouched)" = "$before" ] && [ -d "$R/base" ]'
}
work 'echo v >>a' --verify 'exit 3'; not_applied VERIFY_FAILED
work 'echo m >>a; sleep 5' --max-runtime 1; not_applied MAX_RUNTIME
MOCK_DELAY_MS=3000 work '' --idle-timeout 1; unset MOCK_DELAY_MS; not_applied IDLE_TIMEOUT
STUB_TEXT="### STATUS" work 'echo f >>a'; not_applied FINAL_ARTIFACT_MISSING
for outcome in INTERRUPTED FAILED SANDBOX_NOT_APPLIED UNRESTRICTED_AGENT; do
  work 'echo o >>a'; jq --arg o "$outcome" '.outcome = $o | .execution = "failed"' "$R/result.json" >"$R/forged" && mv "$R/forged" "$R/result.json"
  not_applied "$outcome"
done
# VERIFY_DIRTY is refused by default; --allow-verify-dirty applies patch A only.
work 'echo a-only >>a' --verify 'echo b-dirty >dirty.txt'
check "(verify-dirty run ended VERIFY_DIRTY)" [ "$(field .outcome)" = VERIFY_DIRTY ]
before="$(untouched)"
ds apply "$RUN"
check "VERIFY_DIRTY is refused by default" eval '[ "$RC" -eq 2 ] && grep -qF "VERIFY_DIRTY" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
ds apply "$RUN" --allow-verify-dirty
check "--allow-verify-dirty applies patch A only (not B)" eval '[ "$RC" -eq 0 ] && [ "$(tail -1 a)" = a-only ] && [ ! -e dirty.txt ] && grep -qF "verify.patch was NOT applied" <<<"$OUT"'
git checkout -q -- a
# PARTIAL verdict is refused even with --allow-flagged and --allow-verify-dirty.
STUB_TEXT=$'### STATUS\nPARTIAL\n### CHANGES\n### VERIFICATION\n### NOT DONE\n### RISKS' work 'echo partial >>a'
before="$(untouched)"
ds apply "$RUN" --allow-flagged --allow-verify-dirty
check "PARTIAL verdict is refused even with bypass flags" eval '[ "$RC" -eq 2 ] && [ "$(untouched)" = "$before" ]'
# Failed/incomplete/timed-out outcomes must emit verdict: null.
STUB_TEXT="$WORKER_REPORT" work 'echo f2 >>a'
jq 'del(.verify, .verify_changes)' "$R/result.json" >"$R/stripped" && mv "$R/stripped" "$R/result.json"
before="$(untouched)"
ds apply "$RUN"
check "missing verify/verify_changes keys in v2 result.json are refused" eval '[ "$RC" -eq 2 ] && grep -qF "missing required v2 field" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
STUB_TEXT="$WORKER_REPORT" work 'sleep 3' --max-runtime 1
check "MAX_RUNTIME emits verdict: null" [ "$(field .outcome)" = MAX_RUNTIME -a "$(field .verdict)" = null ]
# result.json with lifecycle.json still 'active' (live owner) must be refused by apply.
STUB_TEXT="$WORKER_REPORT" work 'echo lc-active >>a'
node -e '
const fs = require("fs"), p = process.argv[1];
const d = JSON.parse(fs.readFileSync(p, "utf8"));
d.state = "active";
d.pid = Number(process.argv[2]);
fs.writeFileSync(p, JSON.stringify(d, null, 2));
' "$R/lifecycle.json" "$$"
before="$(untouched)"
ds apply "$RUN"
check "apply refuses run whose lifecycle.json is still active" eval '[ "$RC" -eq 2 ] && grep -qF "expected '\''finalized'\''" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
# Contradictory v2 verify/sweep fields must be refused by apply (B17).
STUB_TEXT="$WORKER_REPORT" work 'echo b17a >>a' --verify true
jq '.verify.timed_out = true' "$R/result.json" >"$R/forged" && mv "$R/forged" "$R/result.json"
ds apply "$RUN"
check "apply refuses verify.exit=0 with timed_out=true" eval '[ "$RC" -eq 2 ] && grep -qF "inconsistent" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
STUB_TEXT="$WORKER_REPORT" work 'echo b17b >>a' --verify true
jq '.verify_changes.paths = ["a"]' "$R/result.json" >"$R/forged" && mv "$R/forged" "$R/result.json"
ds apply "$RUN"
check "apply refuses dirty=false with non-empty paths" eval '[ "$RC" -eq 2 ] && grep -qF "inconsistent" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
STUB_TEXT="$WORKER_REPORT" work 'echo b17c >>a'
jq '.survivors = [999999]' "$R/result.json" >"$R/forged" && mv "$R/forged" "$R/result.json"
ds apply "$RUN"
check "apply refuses sweep_ok=true with non-empty survivors" eval '[ "$RC" -eq 2 ] && grep -qF "inconsistent" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
STUB_TEXT="$WORKER_REPORT" work 'echo b17d >>a'
jq '.errors = ["worker error"]' "$R/result.json" >"$R/forged" && mv "$R/forged" "$R/result.json"
ds apply "$RUN"
check "apply refuses CLEAN_RESULT with non-empty errors" eval '[ "$RC" -eq 2 ] && grep -qF "empty errors" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
STUB_TEXT="$WORKER_REPORT" work 'echo b17e >>a' --verify true
jq '.verify_changes.error = "B scan failed"' "$R/result.json" >"$R/forged" && mv "$R/forged" "$R/result.json"
ds apply "$RUN"
check "apply refuses verify_changes state=ok with error key" eval '[ "$RC" -eq 2 ] && grep -qF "must not include error" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
STUB_TEXT="$WORKER_REPORT" work 'echo b17f >>a' --verify true
jq '.verify.command = ""' "$R/result.json" >"$R/forged" && mv "$R/forged" "$R/result.json"
ds apply "$RUN"
check "apply refuses empty verify.command" eval '[ "$RC" -eq 2 ] && grep -qF "malformed verify" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
STUB_TEXT="$WORKER_REPORT" work 'echo b17g >>a' --verify 'echo d >d.txt'
jq '.verify_changes.ignored = .verify_changes.paths' "$R/result.json" >"$R/forged" && mv "$R/forged" "$R/result.json"
ds apply "$RUN" --allow-verify-dirty
check "apply refuses VERIFY_DIRTY when paths overlap ignored" eval '[ "$RC" -eq 2 ] && grep -qF "disjoint" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
STUB_TEXT="$WORKER_REPORT" work 'echo b17h >>a' --verify 'echo d >d.txt'
jq '.verify_changes.paths = [""]' "$R/result.json" >"$R/forged" && mv "$R/forged" "$R/result.json"
ds apply "$RUN" --allow-verify-dirty
check "apply refuses VERIFY_DIRTY with empty path entry" eval '[ "$RC" -eq 2 ] && grep -qF "unique array of non-empty" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
STUB_TEXT="$WORKER_REPORT" work 'echo b17i >>a' --verify 'echo d >d.txt'
jq '.verify_changes.paths = ["d.txt", "d.txt"]' "$R/result.json" >"$R/forged" && mv "$R/forged" "$R/result.json"
ds apply "$RUN" --allow-verify-dirty
check "apply refuses VERIFY_DIRTY with duplicate paths" eval '[ "$RC" -eq 2 ] && grep -qF "unique array of non-empty" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
STUB_TEXT="$WORKER_REPORT" work 'echo b17j >>a' --verify 'echo d >d.txt'
jq '.verify_changes.diff_path = .patch' "$R/result.json" >"$R/forged" && mv "$R/forged" "$R/result.json"
ds apply "$RUN" --allow-verify-dirty
check "apply refuses VERIFY_DIRTY when diff_path points to change.patch" eval '[ "$RC" -eq 2 ] && grep -qF "verify.patch" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
STUB_TEXT="$WORKER_REPORT" work 'echo b17k >>a' --verify 'echo d >d.txt'
jq '.verify_changes.diff_path = "/tmp/evil-verify.patch"' "$R/result.json" >"$R/forged" && mv "$R/forged" "$R/result.json"
ds apply "$RUN" --allow-verify-dirty
check "apply refuses VERIFY_DIRTY when diff_path points outside run/verify.patch" eval '[ "$RC" -eq 2 ] && grep -qF "verify.patch" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
STUB_TEXT="$WORKER_REPORT" work 'echo b17l >>a' --verify 'echo d >d.txt'
jq --arg p "$R/missing/../change.patch" '.patch = $p' "$R/result.json" >"$R/forged" && mv "$R/forged" "$R/result.json"
ds apply "$RUN" --allow-verify-dirty
check "apply refuses VERIFY_DIRTY when patch has .. segment" eval '[ "$RC" -eq 2 ] && [ "$(untouched)" = "$before" ]'
STUB_TEXT="$WORKER_REPORT" work 'echo b17m >>a' --verify 'echo d >d.txt'
jq --arg p "$R/missing/../verify.patch" '.verify_changes.diff_path = $p' "$R/result.json" >"$R/forged" && mv "$R/forged" "$R/result.json"
ds apply "$RUN" --allow-verify-dirty
check "apply refuses VERIFY_DIRTY when diff_path has .. segment" eval '[ "$RC" -eq 2 ] && [ "$(untouched)" = "$before" ]'
STUB_TEXT="$WORKER_REPORT" work 'echo b17n >>a' --verify 'echo d >d.txt'
rm -f "$R/verify.patch"
ds apply "$RUN" --allow-verify-dirty
check "apply refuses VERIFY_DIRTY when verify.patch is missing" eval '[ "$RC" -eq 2 ] && grep -qF "missing or not a regular file" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
STUB_TEXT="$WORKER_REPORT" work 'echo b17o >>a' --verify 'echo d >d.txt'
rm -f "$R/verify.patch" && ln -s "$R/change.patch" "$R/verify.patch"
ds apply "$RUN" --allow-verify-dirty
check "apply refuses VERIFY_DIRTY when verify.patch is a symlink to change.patch" eval '[ "$RC" -eq 2 ] && grep -qF "missing or not a regular file" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
STUB_TEXT="$WORKER_REPORT" work 'echo b17p >>a' --verify 'echo d >d.txt'
rm -f "$R/verify.patch" && mkdir "$R/verify.patch"
ds apply "$RUN" --allow-verify-dirty
check "apply refuses VERIFY_DIRTY when verify.patch is a directory" eval '[ "$RC" -eq 2 ] && grep -qF "missing or not a regular file" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
STUB_TEXT="$WORKER_REPORT" work 'echo b17q >>a' --verify 'echo d >d.txt'
ln -sf "$R/verify.patch" "$R/raw.patch"
jq --arg p "$R/raw.patch" '.verify_changes.diff_path = $p' "$R/result.json" >"$R/forged" && mv "$R/forged" "$R/result.json"
ds apply "$RUN" --allow-verify-dirty
check "apply refuses VERIFY_DIRTY when diff_path points to raw.patch" eval '[ "$RC" -eq 2 ] && [ "$(untouched)" = "$before" ]'

touch .ci-probe; [ -e .CI-PROBE ] && insensitive=1 || insensitive=""; rm .ci-probe
if [ -n "$insensitive" ]; then
  echo r >Readme.md; echo Z >Z
  work 'mv Readme.md README.md'; before="$(untouched)"
  check "a case-only rename is reported as both names" [ "$(field '.changed_files | tojson')" = '["README.md","Readme.md"]' ]
  ds apply "$RUN"
  check "and apply refuses it, naming both" \
    eval '[ "$RC" -eq 2 ] && grep -qF "apply these by hand: README.md, Readme.md;" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
  echo s >ss.txt; git add ss.txt; git commit -qm ss
  work 'mv ss.txt ẞ.txt'; before="$(untouched)"
  ds apply "$RUN"
  check "a rename of ss.txt to ẞ.txt (one name on APFS) is refused as names that differ only in case or Unicode form" \
    eval '[ "$RC" -eq 2 ] && grep -qF "apply these by hand: ss.txt, ẞ.txt;" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
  work 'rm Z; echo new >z'; before="$(untouched)"
  check "rm Z; echo new >z is reported as both names" [ "$(field '.changed_files | tojson')" = '["Z","z"]' ]
  ds apply "$RUN"
  check "and refused, naming both" eval '[ "$RC" -eq 2 ] && grep -qF "apply these by hand: Z, z;" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
  nfd="$(printf 'e\314\201')"; nfc="$(printf '\303\251')"; echo x >"$nfd"
  work "mv '$nfd' '$nfc'"; before="$(untouched)"
  check "a rename from NFD to NFC is reported as both names" [ "$(field '.changed_files | tojson')" = "$(jq -nc --arg a "$nfd" --arg b "$nfc" '[$a, $b]')" ]
  ds apply "$RUN"
  check "and refused" eval '[ "$RC" -eq 2 ] && grep -qF "apply these by hand: $nfd, $nfc;" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
  work 'echo 11 >>a'; mv a A; before="$(untouched)"
  ds apply "$RUN"
  check "a file the user renamed by case since the run counts as changed" \
    eval '[ "$RC" -eq 2 ] && grep -qF "changed since the run: a;" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
  mv A a
else
  echo "NOTE case-sensitive file system: the case-only and Unicode-form rename tests do not apply here"
fi

finish
