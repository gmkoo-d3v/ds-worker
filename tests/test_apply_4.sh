#!/usr/bin/env bash
# ds-worker apply: the only way a worker's change reaches the user's folder.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stub_opencode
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
const fs = require("node:fs"), orig = fs.unlinkSync;
fs.unlinkSync = function (p, ...args) {
  if (typeof p === "string" && p.endsWith("-worker/work/d/k")) throw Object.assign(new Error("fixture: operation not permitted"), { code: "EPERM" });
  return orig.call(this, p, ...args);
};
require("node:module").syncBuiltinESMExports();
JS
work 'echo cleaned >>a'
NODE_OPTIONS="--require=$TMP/stuck.cjs" ds apply "$RUN"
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

# Only a CLEAN_RESULT run is applied: its outcome is read from result.json, and there is no flag to override it.
not_applied() {   # $1 = the outcome result.json must hold
  local before want="$1"; before="$(untouched)"
  check "(the run ended $want)" [ "$(jq -r .outcome "$R/result.json")" = "$want" ]
  ds apply "$RUN" --allow-flagged
  check "a $want run is refused: exit 2, its outcome named, nothing written" \
    eval '[ "$RC" -eq 2 ] && grep -qF "the run ended $want; it is not applied" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ] && [ -d "$R/base" ]'
}
work 'echo v >>a' --verify 'exit 3'; not_applied VERIFY_FAILED
work 'echo m >>a; sleep 5' --max-runtime 1; not_applied MAX_RUNTIME
work 'echo i >>a; sleep 5' --idle-timeout 1; not_applied IDLE_TIMEOUT
STUB_TEXT="### STATUS" work 'echo f >>a'; not_applied FINAL_ARTIFACT_MISSING
for outcome in INTERRUPTED FAILED SANDBOX_NOT_APPLIED UNRESTRICTED_AGENT; do
  work 'echo o >>a'; jq --arg o "$outcome" '.outcome = $o' "$R/result.json" >"$R/forged" && mv "$R/forged" "$R/result.json"
  not_applied "$outcome"
done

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
