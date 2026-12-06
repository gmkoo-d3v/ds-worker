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
check "a is written, ro/new is not, no temporary file is left" eval '[ "$(tail -1 a)" = 6 ] && [ ! -e ro/new ] && [ -z "$(find . -name ".ds-worker-*")" ]'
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
ds apply "$RUN"; check "a run whose capture failed is refused" eval '[ "$RC" -eq 2 ] && [ ! -e u ]'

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
check "a path with .. is refused, even with --allow-flagged" eval '[ "$RC" -eq 2 ] && [ ! -e "$TMP/escaped" ] && [ "$(untouched)" = "$before" ]'
work ''; forge "$(nest .Git hooks post-checkout)"; before="$(untouched)"
ds apply "$RUN" --allow-flagged
check "a path in .git, in any case, is refused even with --allow-flagged" \
  eval '[ "$RC" -eq 2 ] && [ ! -e .git/hooks/post-checkout ] && [ ! -e .Git/hooks/post-checkout ] && [ "$(untouched)" = "$before" ]'
work 'echo 7 >>a'; jq --arg t "$(nest a)" '.work_tree = $t' "$R/result.json" >"$R/forged" && mv "$R/forged" "$R/result.json"
ds apply "$RUN"
check "trees that do not match the reviewed patch are refused" eval '[ "$RC" -eq 2 ] && [ "$(tail -1 a)" != escaped ]'

work 'rm -r d; echo f >d'; before="$(untouched)"
ds apply "$RUN"
check "a folder the run turns into a file is refused as a swap" eval '[ "$RC" -eq 2 ] && grep -qF "swap places, apply these by hand: d;" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'

finish
