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

echo s >staged; git add staged
work 'echo edited >a; printf "#!/bin/sh\n" >b; chmod +x b; ln -s ../outside l; rm c; mkdir -p n/m; echo deep >n/m/f'
expected="$(state "$R/work")"; gitdir="$(WITH_GIT=1 INO=1 state "$TMP/work/.git")"
ds apply "$RUN"
check "apply of a finished run exits 0" [ "$RC" -eq 0 ]
check "the user's folder then equals the worker's copy" [ "$(state "$TMP/work")" = "$expected" ]
check "an added executable stays executable, a link stays a link" eval '[ -x b ] && [ -L l ] && [ "$(readlink l)" = ../outside ] && [ ! -e c ]'
check "the user's .git and its dirty index are left alone" [ "$(WITH_GIT=1 INO=1 state "$TMP/work/.git")" = "$gitdir" ]
check "base/ and work/ are removed, the patch, result and logs stay" \
  eval '[ ! -e "$R/base" ] && [ ! -e "$R/work" ] && [ -s "$R/change.patch" ] && [ -s "$R/result.json" ] && [ -e "$R/worker.ndjson" ]'
check "it lists what it wrote" eval 'grep -qxF "  b" <<<"$OUT" && grep -qxF "  c" <<<"$OUT"'
check "no temporary file is left" [ -z "$(find . -name '.ds-worker-*')" ]
ds apply "$RUN"; check "a run applied once is refused the second time" eval '[ "$RC" -eq 2 ] && grep -qF "applied already" <<<"$ERR_OUT"'

work 'echo edited2 >a; echo new >b2'
echo mine >>a; before="$(untouched)"
ds apply "$RUN"
check "a file the user edited since the run: exit 2, changed since the run: a" eval '[ "$RC" -eq 2 ] && grep -qF "changed since the run: a" <<<"$ERR_OUT"'
check "and nothing is written" [ "$(untouched)" = "$before" ]
check "and the run is kept" [ -d "$R/base" -a -d "$R/work" ]
git checkout -q -- a
work 'echo new >b3'; echo mine >b3; before="$(untouched)"
ds apply "$RUN"
check "a file the user created where the run adds one: refused" eval '[ "$RC" -eq 2 ] && grep -qF "changed since the run: b3" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
rm b3

work 'echo "* text" >.gitattributes; echo 3 >>a'; before="$(untouched)"
ds apply "$RUN"
check "a flagged path is refused and listed" eval '[ "$RC" -eq 2 ] && grep -qF .gitattributes <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
ds apply "$R" --allow-flagged
check "and applied with --allow-flagged, by the run folder's path" eval '[ "$RC" -eq 0 ] && [ "$(cat .gitattributes)" = "* text" ]'

work 'echo 4 >>a'; echo >>"$R/change.patch"; before="$(untouched)"
ds apply "$RUN"
check "a patch edited after the run: exit 2, nothing written" eval '[ "$RC" -eq 2 ] && grep -qF sha256 <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'

work 'echo 5 >>a'; cp -R "$R" "$TMP/copied"; ln -s "$TMP/copied" "$DS_STATE_DIR/runs/linked"; before="$(untouched)"
ds apply "$TMP/copied"; first=$RC
ds apply linked; second=$RC
ds apply ..; third=$RC
check "a folder not under runs/, a link out of it, ..: exit 2" \
  eval '[ "$first" -eq 2 ] && [ "$second" -eq 2 ] && [ "$third" -eq 2 ] && [ "$(untouched)" = "$before" ]'
ds apply; first=$RC; ds apply "$RUN" --force; second=$RC; mkdir "$DS_STATE_DIR/runs/empty-worker"; ds apply empty-worker
check "no run, an unknown option, a folder with no result: exit 2" eval '[ "$first" -eq 2 ] && [ "$second" -eq 2 ] && [ "$RC" -eq 2 ]'
ds apply "$RUN"; check "the run itself still applies" [ "$RC" -eq 0 ]

work 'echo 6 >>a; echo new >ro/new'
chmod 555 ro; ds apply "$RUN"; chmod 755 ro
check "a failure part-way: exit 1" [ "$RC" -eq 1 ]
check "the message lists the paths written so far" eval 'lists a && ! lists ro/new'
check "a is written, ro/new is not" eval '[ "$(tail -1 a)" = 6 ] && [ ! -e ro/new ]'
check "and the run folder is kept" [ -d "$R/base" -a -d "$R/work" ]
git checkout -q -- a

work 'echo s >s2' --dir ro
ds apply "$RUN"; check "a run from a subfolder applies to the same paths" [ "$RC" -eq 0 -a "$(cat ro/s2)" = s ]

work 'echo f >d/f'
mv d d.real; ln -s "$TMP/outside" d; before="$(untouched)"
ds apply "$RUN"
check "a folder the user turned into a link is not followed: exit 2, nothing written" \
  eval '[ "$RC" -eq 2 ] && [ ! -e "$TMP/outside/f" ] && [ "$(untouched)" = "$before" ]'
rm d; mv d.real d

work 'rm lk; echo x >lk'
ds apply "$RUN"
check "a link the run turns into a file is replaced, not written through" \
  eval '[ "$RC" -eq 0 ] && [ ! -L lk ] && [ "$(cat lk)" = x ] && [ ! -e "$TMP/outside/target" ]'

work 'echo fromrun >a'; ln a "$TMP/hardlinked"
ds apply "$RUN"
check "a file is replaced, not rewritten in place: its other hard link keeps the old bytes" \
  eval '[ "$RC" -eq 0 ] && [ "$(cat a)" = fromrun ] && [ "$(cat "$TMP/hardlinked")" = 1 ]'

work 'echo fromgit >a'; chmod u+w "$R/work"; echo tampered >"$R/work/a"
ds apply "$RUN"
check "the bytes come from private.git, not from work/" eval '[ "$RC" -eq 0 ] && [ "$(cat a)" = fromgit ]'

work 'echo unreadable >u; chmod 000 u'; chmod -R u+rwX "$R/work"
ds apply "$RUN"; check "a run whose capture failed is refused as such" eval '[ "$RC" -eq 2 ] && grep -qF "capture failed or was not recorded" <<<"$ERR_OUT" && [ ! -e u ]'

# A run whose trees, patch and result are rewritten to name a path the capture cannot produce.
forge() {   # $1 = the tree to apply in place of the worker's
  local g="$R/private.git" base paths
  base="$(jq -r .base_tree "$R/result.json")"
  git --git-dir="$g" diff --binary --full-index --no-renames --no-ext-diff --no-textconv --no-color "$base" "$1" >"$R/change.patch"
  paths="$(git --git-dir="$g" diff-tree -r -z --no-renames --name-only "$base" "$1" | tr '\0' '\n' | jq -Rn '[inputs | select(. != "")]')"
  jq --arg t "$1" --arg s "$(sha256 "$R/change.patch")" --argjson p "$paths" \
    '.work_tree = $t | .patch_sha256 = $s | .changed_files = $p' "$R/result.json" >"$R/forged" && mv "$R/forged" "$R/result.json"
}
nest() {   # a tree that holds the blob "$1" at the path of the remaining arguments
  local g="$R/private.git" oid kind=blob mode=100644 name
  oid="$(printf 'escaped\n' | git --git-dir="$g" hash-object -w --stdin)"
  for ((i = $#; i >= 1; i--)); do
    name="${!i}"; oid="$(printf '%s %s %s\t%s\n' "$mode" "$kind" "$oid" "$name" | git --git-dir="$g" mktree)"; kind=tree; mode=040000
  done
  printf '%s' "$oid"
}
work ''; forge "$(nest .. escaped)"; before="$(untouched)"
ds apply "$RUN" --allow-flagged
check "a path with .. is refused, even with --allow-flagged" eval '[ "$RC" -eq 2 ] && grep -qF "unsafe paths are never applied: ../escaped;" <<<"$ERR_OUT" && [ ! -e "$TMP/escaped" ] && [ "$(untouched)" = "$before" ]'
work ''; forge "$(nest .Git hooks post-checkout)"; before="$(untouched)"
ds apply "$RUN" --allow-flagged
check "a path in .git, in any case, is refused even with --allow-flagged" \
  eval '[ "$RC" -eq 2 ] && grep -qF "paths in .git are never applied: .Git/hooks/post-checkout;" <<<"$ERR_OUT" && [ ! -e .git/hooks/post-checkout ] && [ ! -e .Git/hooks/post-checkout ] && [ "$(untouched)" = "$before" ]'
work 'echo 7 >>a'; jq --arg t "$(nest a)" '.work_tree = $t' "$R/result.json" >"$R/forged" && mv "$R/forged" "$R/result.json"
ds apply "$RUN"
check "trees that do not match the reviewed patch are refused" eval '[ "$RC" -eq 2 ] && [ "$(tail -1 a)" != escaped ]'

work 'rm -r d; echo f >d'; before="$(untouched)"
ds apply "$RUN"
check "a folder the run turns into a file is refused as a swap" eval '[ "$RC" -eq 2 ] && grep -qF "swap places, apply these by hand: d;" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'

# Rewrites a loose object of private.git in place: its first line "1" becomes "9", so its id no longer matches its bytes.
tamper() {
  node -e 'const fs = require("fs"), zlib = require("zlib"), file = process.argv[1];
    const raw = zlib.inflateSync(fs.readFileSync(file)), nul = raw.indexOf(0);
    const body = raw.subarray(nul + 1).toString().replace(/^1\n/, "9\n");
    fs.chmodSync(file, 0o644); fs.writeFileSync(file, zlib.deflateSync(Buffer.concat([raw.subarray(0, nul + 1), Buffer.from(body)])));' \
    "$R/private.git/objects/${1:0:2}/${1:2}"
}
seq 1 20 >twenty
work 'sed -i.bak "s/^20$/twenty/" twenty && rm twenty.bak'
tamper "$(git --git-dir="$R/private.git" rev-parse "$(jq -r .base_tree "$R/result.json"):twenty")"
tamper "$(git --git-dir="$R/private.git" rev-parse "$(jq -r .work_tree "$R/result.json"):twenty")"
check "(the tampered objects still give the reviewed patch)" eval 'git --git-dir="$R/private.git" diff --binary --full-index --no-renames --no-ext-diff --no-textconv --no-color \
  "$(jq -r .base_tree "$R/result.json")" "$(jq -r .work_tree "$R/result.json")" | cmp -s - "$R/change.patch"'
before="$(untouched)"
ds apply "$RUN"
check "a blob whose bytes do not hash to its id is refused, though the patch matches" \
  eval '[ "$RC" -eq 2 ] && grep -qF "does not hash to its id" <<<"$ERR_OUT" && [ "$(head -1 twenty)" = 1 ] && [ "$(untouched)" = "$before" ]'

work ''; one="$(printf 'one\n' | git --git-dir="$R/private.git" hash-object -w --stdin)"
forge "$(printf '100644 blob %s\tA\n100644 blob %s\ta\n' "$one" "$one" | git --git-dir="$R/private.git" mktree)"; before="$(untouched)"
ds apply "$RUN"
check "a run with two names that differ only in case is refused, on any file system" \
  eval '[ "$RC" -eq 2 ] && grep -qF "apply these by hand: A, a;" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'

echo D >Docs
work 'rm Docs; mkdir docs; echo x >docs/x'; before="$(untouched)"
ds apply "$RUN"
check "a file and a folder that swap places under names differing only in case: apply these by hand" \
  eval '[ "$RC" -eq 2 ] && grep -qF "swap places, apply these by hand: docs/x;" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'

work 'echo 10 >>a'; jq '.changed_files += ["zzz"]' "$R/result.json" >"$R/forged" && mv "$R/forged" "$R/result.json"; before="$(untouched)"
ds apply "$RUN"
check "changed_files that do not match the patch are refused" eval '[ "$RC" -eq 2 ] && grep -qF "changed_files do not match its patch" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'

work 'echo 8 >>a'; cd "$TMP" || exit 1; mv work work.real; ln -s "$TMP/work.real" work
ds apply "$RUN"; first=$RC; firstmsg="$ERR_OUT"; rm work
ds apply "$RUN"; mv work.real work; cd "$TMP/work" || exit 1
check "a copied folder that is now a link, or gone, is refused" \
  eval '[ "$first" -eq 2 ] && [ "$RC" -eq 2 ] && grep -qF "no longer a folder at that path" <<<"$firstmsg" && grep -qF "no longer a folder at that path" <<<"$ERR_OUT" && [ "$(tail -1 a)" != 8 ]'

work ''; forge "$(printf '160000 commit %s\tsub\n' "$(printf '1%.0s' {1..40})" | git --git-dir="$R/private.git" mktree)"; before="$(untouched)"
ds apply "$RUN"
check "an entry that is not a file or a link (a submodule) is refused" eval '[ "$RC" -eq 2 ] && grep -qF "not a file or a link: sub;" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
work ''; nul="$(printf 'a\0b' | git --git-dir="$R/private.git" hash-object -w --stdin)"; empty="$(git --git-dir="$R/private.git" hash-object -w --stdin </dev/null)"
forge "$(printf '120000 blob %s\tbadlink\n120000 blob %s\temptylink\n' "$nul" "$empty" | git --git-dir="$R/private.git" mktree)"; before="$(untouched)"
ds apply "$RUN"
check "links with a NUL byte or an empty target are refused" \
  eval '[ "$RC" -eq 2 ] && grep -qF "links with an empty target or a NUL byte: badlink, emptylink;" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'

mode() { node -e 'process.stdout.write((require("fs").lstatSync(process.argv[1]).mode & 0o7777).toString(8))' "$1"; }
echo p >p; chmod 0640 p; echo s >su; chmod 4755 su
work 'echo q >>p; echo t >>su'
ds apply "$RUN"
check "an edited file keeps its permission bits, but never setuid" eval '[ "$RC" -eq 0 ] && [ "$(mode p)" = 640 ] && [ "$(mode su)" = 755 ] && [ "$(tail -1 su)" = t ]'
work 'chmod +x p'
ds apply "$RUN"
check "and a run's chmod +x gives it the exec bits its read bits allow" eval '[ "$RC" -eq 0 ] && [ "$(mode p)" = 750 ]'

if command -v chflags >/dev/null && chflags uchg p 2>/dev/null; then
  chflags nouchg p
  work 'echo 9 >>a'
  chflags uchg a; ds apply "$RUN"; chflags nouchg a
  check "a rename that fails after the temporary file exists: exit 1, and the temporary file is removed" \
    eval '[ "$RC" -eq 1 ] && grep -qF "written so far" <<<"$ERR_OUT" && [ -z "$(find . -name ".ds-worker-*")" ] && [ "$(tail -1 a)" != 9 ]'
else
  echo "NOTE no chflags uchg here: the removal of a temporary file after a failed rename is not tested"
fi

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
cat >"$TMP/swap.cjs" <<'JS'
const fs = require("fs"), rename = fs.renameSync;
let done = false;
fs.renameSync = function (from, to) {
  const r = rename.apply(this, arguments);
  if (!done && String(to).startsWith(process.env.SWAP_TARGET + "/")) { done = true; fs.writeFileSync(process.env.SWAP_LOCK + "/pid", "4242 another\n"); }
  return r;
};
require("module").syncBuiltinESMExports();
JS
work 'echo swapped >>a'
SWAP_TARGET="$(cd "$TMP/work" && pwd -P)" SWAP_LOCK="$(lockdir "$TMP/work")" NODE_OPTIONS="--require $TMP/swap.cjs" ds apply "$RUN"
check "apply releases only its own lock: a lock that another holder took over meanwhile stays" \
  eval '[ "$RC" -eq 0 ] && [ "$(cat "$(lockdir "$TMP/work")/pid")" = "4242 another" ]'
rm -rf "$(lockdir "$TMP/work")"
git checkout -q -- a
work 'echo breaker >>a'; before="$(untouched)"
hold "$(lockdir "$TMP/work")" "$dead"; hold "$(lockdir "$TMP/work").break" "$dead"
ds apply "$RUN"
check "a stale lock while another apply clears it (its breaker is held): exit 2, nothing written, the breaker named" \
  eval '[ "$RC" -eq 2 ] && grep -qF "(its lock is $(lockdir "$TMP/work").break)" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'
rm -rf "$(lockdir "$TMP/work")" "$(lockdir "$TMP/work").break"
for n in $(seq 1 256); do printf 'base\n' >"note-$n"; done
work 'for f in note-*; do echo one >"$f"; done'; one="$RUN"
work 'for f in note-*; do echo two >"$f"; done'; two="$RUN"
"$SKILL/bin/ds-worker" apply "$one" >/dev/null 2>&1 & p1=$!
"$SKILL/bin/ds-worker" apply "$two" >/dev/null 2>&1 & p2=$!
wait "$p1"; r1=$?; wait "$p2"; r2=$?
check "two applies at once on the same folder: one applies, the other refuses, and the files are all from one run" \
  eval '[ "$((r1 + r2))" -eq 2 ] && [ "$((r1 * r2))" -eq 0 ] && [ "$(sort -u note-* | wc -l | tr -d " ")" = 1 ]'
rm -f note-*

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
