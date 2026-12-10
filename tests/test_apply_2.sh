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

work ''; one="$(printf 'one\n' | git --git-dir="$R/private.git" hash-object -w --stdin)"
tree_dir="$(printf '040000 tree %s\tDir\n040000 tree %s\tdir\n' \
  "$(printf '100644 blob %s\ta\n' "$one" | git --git-dir="$R/private.git" mktree)" \
  "$(printf '100644 blob %s\tb\n' "$one" | git --git-dir="$R/private.git" mktree)" \
  | git --git-dir="$R/private.git" mktree)"
forge "$tree_dir"; before="$(untouched)"
ds apply "$RUN"
check "two new files under folders differing only in case (Dir/a and dir/b) are refused" \
  eval '[ "$RC" -eq 2 ] && grep -qF "apply these by hand:" <<<"$ERR_OUT" && grep -qF "Dir" <<<"$ERR_OUT" && grep -qF "dir" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'

work 'mkdir -p Dir && echo a >Dir/a && echo b >Dir/b'
ds apply "$RUN"
check "two new files under the same folder spelling (Dir/a and Dir/b) apply cleanly" \
  eval '[ "$RC" -eq 0 ] && [ -f Dir/a ] && [ -f Dir/b ]'
rm -rf Dir && git checkout -q -- . 2>/dev/null || true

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

work 'mkdir -p links && ln -s ../a links/safe && ln -s a inside'
ds apply "$RUN"
check "relative symlinks staying inside the folder apply without --allow-flagged" eval '[ "$RC" -eq 0 ] && [ -L links/safe ] && [ -L inside ]'

work 'mkdir -p hooks && ln -s x/../.Git/hooks/post-checkout hooks/h'
before="$(untouched)"
ds apply "$RUN" --allow-flagged
check "a symlink targeting .git (even via .. or mixed case) is refused even with --allow-flagged" \
  eval '[ "$RC" -eq 2 ] && grep -qF "links targeting .git are never applied: hooks/h;" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'

work 'ln -s /etc/passwd abslink'
before="$(untouched)"
ds apply "$RUN"
check "an absolute symlink target is flagged and refused without --allow-flagged" \
  eval '[ "$RC" -eq 2 ] && grep -qF "flagged paths, applied only with --allow-flagged: abslink;" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'

work 'ln -s ../.github/workflows/ci.yml ghlink'
before="$(untouched)"
ds apply "$RUN"
check "a symlink targeting .github is flagged and refused without --allow-flagged" \
  eval '[ "$RC" -eq 2 ] && grep -qF "flagged paths, applied only with --allow-flagged: ghlink;" <<<"$ERR_OUT" && [ "$(untouched)" = "$before" ]'

finish
