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
# Locks: one apply at a time per target folder and per run, under DS_STATE_DIR/locks/<sha256 of the realpath>.
lockdir() { printf '%s/locks/%s' "$DS_STATE_DIR" "$(node -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").realpathSync.native(process.argv[1])).digest("hex"))' "$1")"; }
hold() { mkdir -p "$1"; printf '%s\n' "$2" >"$1/pid"; }
sleep 60 & live=$!
work 'echo locked >>a'; before="$(untouched)"
hold "$(lockdir "$TMP/work")" "$live"
ds apply "$RUN"
check "an apply while another holds the target's lock: exit 2, nothing written, the lock kept" \
  eval '[ "$RC" -eq 2 ] && grep -qF "another apply is running for $(cd "$TMP/work" && pwd -P)" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ] && [ -e "$(lockdir "$TMP/work")/pid" ]'
rm -rf "$(lockdir "$TMP/work")"
hold "$(lockdir "$R")" "$live"
ds apply "$RUN"
check "and while another holds the run's lock" eval '[ "$RC" -eq 2 ] && grep -qF "another apply is running for $(cd "$R" && pwd -P)" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
rm -rf "$(lockdir "$R")"
kill "$live" 2>/dev/null; wait "$live" 2>/dev/null
bash -c 'exit 0' & dead=$!; wait "$dead"
hold "$(lockdir "$TMP/work")" "$dead"; hold "$(lockdir "$R")" "$dead"
ds apply "$RUN"
check "a lock whose holder is gone is taken over, and released after" \
  eval '[ "$RC" -eq 0 ] && [ "$(tail -1 a)" = locked ] && [ ! -e "$(lockdir "$TMP/work")" ] && [ ! -e "$(lockdir "$R")" ]'
git checkout -q -- a
work 'echo token >>a'
printf '%s 0123456789abcdef\n' "$dead" >"$TMP/stale-token"; mkdir -p "$(lockdir "$TMP/work")"; cp "$TMP/stale-token" "$(lockdir "$TMP/work")/pid"
ds apply "$RUN"
check "a stale lock in the pid-and-token form is taken over too" eval '[ "$RC" -eq 0 ] && [ "$(tail -1 a)" = token ] && [ ! -e "$(lockdir "$TMP/work")" ]'
git checkout -q -- a
work 'echo masked >>a'
(umask 0400; exec "$SKILL/bin/ds-worker" apply "$RUN") >/dev/null 2>"$TMP/masked.err"; rc=$?
check "under umask 0400 apply still exits 0 and releases both locks" \
  eval '[ "$rc" -eq 0 ] && [ "$(tail -1 a)" = masked ] && [ ! -e "$(lockdir "$TMP/work")" ] && [ ! -e "$(lockdir "$R")" ]'
git checkout -q -- a; chmod -R u+rw "$DS_STATE_DIR/locks" 2>/dev/null; rm -rf "$(lockdir "$TMP/work")" "$(lockdir "$R")"
cat >"$TMP/swap.cjs" <<'JS'
const fs = require("fs"), rename = fs.renameSync;
let done = false;
fs.renameSync = function (from, to) {
  const r = rename.apply(this, arguments);
  if (!done && String(to).startsWith(process.env.SWAP_TARGET + "/")) { done = true; fs.writeFileSync(process.env.SWAP_LOCK + "/pid", `${process.pid} another\n`); }
  return r;
};
require("module").syncBuiltinESMExports();
JS
work 'echo swapped >>a'
SWAP_TARGET="$(cd "$TMP/work" && pwd -P)" SWAP_LOCK="$(lockdir "$TMP/work")" NODE_OPTIONS="--require $TMP/swap.cjs" ds apply "$RUN"
check "apply releases only its own lock: a lock with its pid but another token stays" \
  eval '[ "$RC" -eq 0 ] && grep -qE "^[0-9]+ another$" "$(lockdir "$TMP/work")/pid"'
rm -rf "$(lockdir "$TMP/work")"
git checkout -q -- a
work 'echo breaker >>a'; before="$(untouched)"
hold "$(lockdir "$TMP/work")" "$dead"; hold "$(lockdir "$TMP/work").break" "$dead"
ds apply "$RUN"
check "a stale lock while another apply clears it (its breaker is held): exit 2, nothing written, the breaker named" \
  eval '[ "$RC" -eq 2 ] && grep -qF "(its lock is $(lockdir "$TMP/work").break)" <<<"$ERR_OUT" && grep -qF "remove the .break lock by hand" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
rm -rf "$(lockdir "$TMP/work")" "$(lockdir "$TMP/work").break"

cat >"$TMP/race-breaker.cjs" <<'JS'
const fs = require("fs"), rename = fs.renameSync;
let hit = false;
fs.renameSync = function (from, to) {
  const r = rename.apply(this, arguments);
  if (!hit && String(to) === `${process.env.RACE_LOCK}.break`) {
    hit = true;
    fs.writeFileSync(`${process.env.RACE_LOCK}/pid`, `${process.env.RACE_LIVE} newtoken\n`);
  }
  return r;
};
require("module").syncBuiltinESMExports();
JS
sleep 60 & live2=$!
work 'echo race >>a'; before="$(untouched)"
hold "$(lockdir "$TMP/work")" "$dead oldtoken"
RACE_LOCK="$(lockdir "$TMP/work")" RACE_LIVE="$live2" NODE_OPTIONS="--require $TMP/race-breaker.cjs" ds apply "$RUN"
check "a lock taken over while claiming the breaker is not stolen: exit 2, nothing written, new holder kept" \
  eval '[ "$RC" -eq 2 ] && [ "$(untouched)" = "$before" ] && grep -qxF "$live2 newtoken" "$(lockdir "$TMP/work")/pid" && [ ! -e "$(lockdir "$TMP/work").break" ]'
kill "$live2" 2>/dev/null; wait "$live2" 2>/dev/null
rm -rf "$(lockdir "$TMP/work")" "$(lockdir "$TMP/work").break"

cat >"$TMP/fail-rmdir.cjs" <<'JS'
const fs = require("fs"), rmdir = fs.rmdirSync;
let hit = false;
fs.rmdirSync = function (p) {
  if (!hit && String(p).startsWith(process.env.LOCK_DIR)) { hit = true; const e = new Error("EACCES"); e.code = "EACCES"; throw e; }
  return rmdir.apply(this, arguments);
};
require("module").syncBuiltinESMExports();
JS
work 'echo leak >>a'
LOCK_DIR="$(lockdir "$TMP/work")" NODE_OPTIONS="--require $TMP/fail-rmdir.cjs" ds apply "$RUN"
check "a lock that cannot be removed still exits 0 and warns on stdout" \
  eval '[ "$RC" -eq 0 ] && grep -qF "warning: a lock could not be released:" <<<"$OUT" && [ "$(tail -1 a)" = leak ]'
rm -rf "$(lockdir "$TMP/work")"
git checkout -q -- a

cat >"$TMP/fifo-swap.cjs" <<'JS'
const fs = require("fs"), { execFileSync } = require("child_process"), lstat = fs.lstatSync;
let swapped = false;
fs.lstatSync = function (p) {
  const st = lstat.apply(this, arguments);
  if (!swapped && String(p) === process.env.FIFO_TARGET) {
    swapped = true;
    fs.unlinkSync(p);
    execFileSync("mkfifo", [p]);
  }
  return st;
};
require("module").syncBuiltinESMExports();
JS
work 'echo fifo >>a'; before="$(untouched)"
FIFO_TARGET="$(cd "$TMP/work" && pwd -P)/a" NODE_OPTIONS="--require $TMP/fifo-swap.cjs" ds apply "$RUN"
check "a file swapped to a FIFO between lstat and open does not hang and is refused with exit 2" \
  eval '[ "$RC" -eq 2 ] && grep -qF "is no longer a regular file" <<<"$ERR_OUT"'
rm -f "$TMP/work/a" && git checkout -q -- a
for n in $(seq 1 256); do printf 'base\n' >"note-$n"; done
work 'for f in note-*; do echo one >"$f"; done'; one="$RUN"
work 'for f in note-*; do echo two >"$f"; done'; two="$RUN"
cat >"$TMP/hold-barrier.cjs" <<'JS'
const fs = require("node:fs"), rename = fs.renameSync;
fs.renameSync = function (from, to, ...rest) {
  const r = rename.call(this, from, to, ...rest);
  if (String(to) === process.env.HOLD_LOCK) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
  return r;
};
require("node:module").syncBuiltinESMExports();
JS
WORK_LOCK="$(lockdir "$TMP/work")"
HOLD_LOCK="$WORK_LOCK" NODE_OPTIONS="--require=$TMP/hold-barrier.cjs" "$SKILL/bin/ds-worker" apply "$one" >/dev/null 2>"$TMP/p1.err" & p1=$!
for _ in $(seq 1 100); do [ -d "$WORK_LOCK" ] && break; sleep 0.02; done
check "barrier sees active target lock directory" [ -d "$WORK_LOCK" ]
"$SKILL/bin/ds-worker" apply "$two" >/dev/null 2>"$TMP/p2.err"; r2=$?
wait "$p1"; r1=$?
check "two applies with deterministic lock barrier: holder succeeds, contender refuses with exit 2" \
  eval '[ "$r1" -eq 0 ] && [ "$r2" -eq 2 ] && grep -qF "another apply is running" "$TMP/p2.err" && [ "$(sort -u note-* | tr -d " ")" = one ]'
rm -f note-*

work 'echo corrupt >>a'; before="$(untouched)"
mkdir -p "$WORK_LOCK"; printf 'not-a-pid tok\n' >"$WORK_LOCK/pid"
ds apply "$RUN"
check "a lock with a corrupt pid is refused with exit 2 and writes nothing" \
  eval '[ "$RC" -eq 2 ] && grep -qF "another apply is running" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
rm -rf "$WORK_LOCK"

work 'echo inrepo >>d/k'; git init -q d; before="$(untouched)"
ds apply "$RUN"
check "a folder that became a repository of its own since the run: exit 2, nothing written" \
  eval '[ "$RC" -eq 2 ] && grep -qF "now inside a repository of its own: d/k;" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
rm -rf d/.git

# A NUL byte, or anything git shows as binary, hides content from a reviewer who reads the patch: it is flagged.
node -e 'process.stdout.write(Buffer.from([1, 0, 2, 3]))' >blob.dat; git add blob.dat; git commit -qm blob
work 'printf "console.log(1)\0\n" >hidden.js; printf "x\0" >>c; { head -c 9000 /dev/zero | tr "\0" a; printf "\0"; } >late.txt; echo "#!/bin/sh" >blob.dat'
check "capture flags a new file with a NUL byte, an edit that adds one, a NUL past git's first 8000 bytes, and text over a binary file" \
  [ "$(field '.flagged | sort | tojson')" = '["blob.dat","c","hidden.js","late.txt"]' ]
check "(the patch shows the first two as GIT binary patch)" eval 'grep -q "GIT binary patch" "$(field .patch)"'
jq '.flagged = []' "$R/result.json" >"$R/forged" && mv "$R/forged" "$R/result.json"; before="$(untouched)"
ds apply "$RUN"
check "apply finds them again from the trees: exit 2 without --allow-flagged, nothing written" \
  eval '[ "$RC" -eq 2 ] && grep -qF "flagged paths, applied only with --allow-flagged: blob.dat, c, hidden.js, late.txt;" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
ds apply "$RUN" --allow-flagged
check "and applies them with --allow-flagged" eval '[ "$RC" -eq 0 ] && cmp -s hidden.js <(printf "console.log(1)\0\n")'
git checkout -q -- c blob.dat; rm -f hidden.js late.txt

finish
