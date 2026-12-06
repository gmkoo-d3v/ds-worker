#!/usr/bin/env bash
# The isolated copy and the metadata scan: what is copied, what is left out, and what counts as changed.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
LIB="${ISOLATION_LIB:-$SKILL/lib/isolated-copy.mjs}"
run_js() { node --input-type=module -e "import * as m from '$LIB'; $1"; }

SRC="$TMP/src"; DST="$TMP/dst"; STATE="$SRC/.ds-state"
mkdir -p "$SRC/sub/.git" "$SRC/.git" "$SRC/deep/dir" "$STATE"
printf 'hello\n' >"$SRC/a"; printf 'bee\n' >"$SRC/b"; printf '#!/bin/sh\n' >"$SRC/run.sh"; chmod 755 "$SRC/run.sh"
printf 'c\n' >"$SRC/c"; printf 'd\n' >"$SRC/d"; printf 'gg\n' >"$SRC/g"; printf 'deep\n' >"$SRC/deep/dir/f"
printf 'x\n' >"$SRC/sub/inner"; printf 'x\n' >"$SRC/.git/HEAD"; printf 's\n' >"$STATE/s"
ln -s /etc/hosts "$SRC/hosts-link"; ln -s a "$SRC/rel-link"; ln -s nowhere "$SRC/dangling"
mkfifo "$SRC/pipe"
mkdir "$SRC/filerepo"; printf 'gitdir: x\n' >"$SRC/filerepo/.git"

OUT="$(run_js "console.log(JSON.stringify(m.copyTree('$SRC', '$DST', ['$STATE'])))")"
check "a copy keeps file bytes" cmp -s "$SRC/a" "$DST/a"
check "a copy keeps the exec bit" test -x "$DST/run.sh" -a ! -x "$DST/a"
check "a copy keeps nested files" cmp -s "$SRC/deep/dir/f" "$DST/deep/dir/f"
check "a link to /etc/hosts stays a link" test "$(readlink "$DST/hosts-link")" = /etc/hosts
check "a relative link keeps its target" test "$(readlink "$DST/rel-link")" = a
check "a dangling link stays a link" test "$(readlink "$DST/dangling")" = nowhere
check "the top .git is not copied" test ! -e "$DST/.git"
check "a nested repository is not copied" test ! -e "$DST/sub"
check "a directory with a .git file is not copied" test ! -e "$DST/filerepo"
check "a FIFO is not copied" test ! -e "$DST/pipe"
check "the state dir is not copied" test ! -e "$DST/.ds-state"
want='[{"path":".git","reason":"repository metadata"},{"path":".ds-state","reason":"ds-worker state"},{"path":"filerepo","reason":"a repository of its own"},{"path":"pipe","reason":"not a regular file"},{"path":"sub","reason":"a repository of its own"}]'
check "the exclusions are listed with their reasons" test "$(jq -c 'sort_by(.path)' <<<"$OUT")" = "$(jq -c 'sort_by(.path)' <<<"$want")"

mkdir "$TMP/ro"; printf 'r\n' >"$TMP/ro/f"; chmod 555 "$TMP/ro"
run_js "m.copyTree('$TMP/ro', '$TMP/ro-copy', [])"
check "a read-only directory is copied with its files" test -f "$TMP/ro-copy/f" -a ! -w "$TMP/ro-copy"
chmod 755 "$TMP/ro" "$TMP/ro-copy"

W="$TMP/w"; mkdir -p "$W/e0"
for f in a b c d g h; do printf 'v1-%s\n' "$f" >"$W/$f"; done
touch -t 202001010000 "$W/a" "$W/b" "$W/g" "$W/h"
ln -s a "$W/lnk"
BEFORE="$(run_js "const s = m.scanTree('$W', []); console.log(JSON.stringify([...s.scan]))")"
sleep 1
echo 1 >"$W/e0/x"
echo x >>"$W/a"; touch -r "$W/b" "$W/a"
chmod +x "$W/c"
printf "X" | dd of="$W/h" bs=1 count=1 conv=notrunc 2>/dev/null; touch -r "$W/b" "$W/h"
rm "$W/d"
mkdir "$W/e"; echo 1 >"$W/e/f"
cp -p "$W/g" "$TMP/g.orig"; printf 'v2-g\n' >"$TMP/g.new"; touch -r "$W/g" "$TMP/g.new"; mv "$TMP/g.new" "$W/g"
AFTER="$(run_js "const s = m.scanTree('$W', []); console.log(JSON.stringify([...s.scan]))")"
GOT="$(run_js "console.log(JSON.stringify(m.candidates(new Map($BEFORE), new Map($AFTER))))")"
check "candidates finds a, c, d, e, e/f, e0/x, g and h, and not the directory e0 whose content changed (h: same size, same mtime, written in place)" test "$GOT" = '["a","c","d","e","e/f","e0/x","g","h"]'
mtime() { if [ "$(uname)" = Darwin ]; then stat -f %m "$1"; else stat -c %Y "$1"; fi; }
check "the mtime of a is restored, so only ctime shows the change" test "$(mtime "$W/a")" = "$(mtime "$W/b")"
check "an unchanged file and an unchanged link are not candidates" bash -c "! jq -e 'index(\"b\") or index(\"lnk\") or index(\"e0\")' <<<'$GOT' >/dev/null"

SC="$(run_js "const s = m.scanTree('$W', []); console.log(JSON.stringify({f: s.scan.get('a'), l: s.scan.get('lnk'), d: s.scan.get('e0')}))")"
check "scan entries have the form '<type> <ino> <ctimeNs> <size> <mode>'" bash -c "jq -e '(.f|test(\"^f [0-9]+ [0-9]+ [0-9]+ [0-9]+\$\")) and (.l|test(\"^l \")) and (.d|test(\"^d \"))' <<<'$SC' >/dev/null"

ORDER="$(run_js "const a = new Map(), b = new Map([['é','f 1 1 1 1'],['z','f 1 1 1 1'],['B','f 1 1 1 1'],['a','f 1 1 1 1']]); console.log(JSON.stringify(m.candidates(a, b)))")"
check "candidates sorts by byte order" test "$ORDER" = '["B","a","z","é"]'

BIG="$TMP/big"; mkdir -p "$BIG"
node -e "const fs=require('fs');for(let d=0;d<200;d++){fs.mkdirSync('$BIG/d'+d);for(let i=0;i<100;i++)fs.writeFileSync('$BIG/d'+d+'/f'+i,'x'+i)}"
START=$SECONDS
run_js "m.copyTree('$BIG', '$TMP/big-copy', []); const a = m.scanTree('$TMP/big-copy', []); const b = m.scanTree('$TMP/big-copy', []); if (a.scan.size < 20000 || m.candidates(a.scan, b.scan).length) process.exit(1)"
RC=$?; ELAPSED=$((SECONDS - START))
check "20000 files: copy and two scans finish in under 30 s (took ${ELAPSED}s)" test "$RC" = 0 -a "$ELAPSED" -lt 30

touch -t 202001010000 "$TMP/ref"
scn() {
  local name="$1" setup="$2" mutate="$3" want="$4" dir before after got
  dir="$(mktemp -d "$TMP/scn.XXXXXX")"
  (cd "$dir" && eval "$setup")
  before="$(run_js "console.log(JSON.stringify([...m.scanTree('$dir', []).scan]))")"
  sleep 0.05
  (cd "$dir" && eval "$mutate")
  after="$(run_js "console.log(JSON.stringify([...m.scanTree('$dir', []).scan]))")"
  got="$(run_js "console.log(JSON.stringify(m.candidates(new Map($before), new Map($after))))")"
  check "$name: $want" test "$got" = "$want"
}
scn "a file replaced by a symlink" 'echo hi >f' 'rm f; ln -s /etc/hosts f' '["f"]'
scn "a symlink replaced by a file" 'ln -s x l' 'rm l; echo hi >l' '["l"]'
scn "a directory replaced by a file" 'mkdir d; echo 1 >d/x' 'rm -r d; echo hi >d' '["d","d/x"]'
scn "an edit through a hard link shows under both names" 'echo aaaa >f; ln f h; touch -r "$TMP/ref" f' 'printf X | dd of=h bs=1 count=1 conv=notrunc 2>/dev/null; touch -r "$TMP/ref" f' '["f","h"]'
scn "a swap by rename moves the inodes" 'echo a >x; echo b >y; touch -r "$TMP/ref" x y' 'mv x t; mv y x; mv t y; touch -r "$TMP/ref" x y' '["x","y"]'
scn "a rename" 'echo a >old' 'mv old new' '["new","old"]'
scn "a new .git in a subdirectory removes that subtree" 'mkdir s; echo 1 >s/f' 'mkdir s/.git' '["s","s/f"]'

ALIAS="$TMP/alias"; ln -s "$SRC" "$ALIAS"
skip_case() {
  local name="$1" root="$2" skipp="$3" out
  rm -rf "$TMP/sk"
  out="$(run_js "console.log(JSON.stringify(m.copyTree('$root', '$TMP/sk', ['$skipp'])))")"
  check "$name: not copied" test ! -e "$TMP/sk/.ds-state"
  check "$name: listed as ds-worker state" bash -c "jq -e 'any(.[]; .path == \".ds-state\" and .reason == \"ds-worker state\")' <<<'$out' >/dev/null"
  local sc; sc="$(run_js "console.log(JSON.stringify([...m.scanTree('$root', ['$skipp']).scan.keys()]))")"
  check "$name: not scanned" bash -c "! jq -e 'any(.[]; startswith(\".ds-state\"))' <<<'$sc' >/dev/null"
}
skip_case "a skip path with a trailing slash" "$SRC" "$STATE/"
skip_case "a skip path with .." "$SRC" "$SRC/deep/../.ds-state"
skip_case "a skip path through a symlink to the root" "$SRC" "$ALIAS/.ds-state"
skip_case "a root through a symlink, a skip path of the real one" "$ALIAS" "$STATE"

# Only ENOENT and ENOTDIR mean "no .git here": any other error stops the copy (fail closed).
mkdir -p "$TMP/eio/mod/.git"; echo fixture >"$TMP/eio/mod/.git/description"
cat >"$TMP/eio.cjs" <<'JS'
const fs = require("node:fs"), orig = fs.lstatSync;
fs.lstatSync = function (p, ...args) {
  if (p === process.env.FAULT_PATH && args.length === 0) throw Object.assign(new Error("fixture I/O error"), { code: "EIO" });
  return orig.call(this, p, ...args);
};
require("node:module").syncBuiltinESMExports();
JS
RC=0; FAULT_PATH="$(cd "$TMP/eio" && pwd -P)/mod/.git" NODE_OPTIONS="--require=$TMP/eio.cjs" \
  run_js "m.copyTree('$TMP/eio', '$TMP/eio-copy', [])" 2>"$TMP/eio.err" || RC=$?
check "an I/O error on a nested .git stops the copy, and its metadata is not copied" \
  eval '[ "$RC" -ne 0 ] && grep -q "fixture I/O error" "$TMP/eio.err" && [ ! -e "$TMP/eio-copy/mod/.git" ]'

node -e 'require("fs").symlinkSync(Buffer.from([97, 255, 98]), process.argv[1])' "$TMP/rawlink-src" 2>/dev/null
if [ -L "$TMP/rawlink-src" ]; then
  mkdir "$TMP/rawlink"; mv "$TMP/rawlink-src" "$TMP/rawlink/l"
  run_js "m.copyTree('$TMP/rawlink', '$TMP/rawlink-copy', [])"
  hexlink() { node -e 'process.stdout.write(require("fs").readlinkSync(process.argv[1], { encoding: "buffer" }).toString("hex"))' "$1"; }
  check "a link target that is not UTF-8 is copied byte for byte" [ "$(hexlink "$TMP/rawlink-copy/l")" = 61ff62 ]
else
  echo "NOTE this file system refuses a link target that is not UTF-8"
fi

touch "$TMP/.ci-probe"; [ -e "$TMP/.CI-PROBE" ] && insensitive=1 || insensitive=""; rm -f "$TMP/.ci-probe"
if [ -n "$insensitive" ]; then
  mkdir -p "$TMP/cs/State"; echo private >"$TMP/cs/State/note"
  OUTC="$(run_js "console.log(JSON.stringify(m.copyTree('$TMP/cs', '$TMP/cs-copy', ['$TMP/cs/state'])))")"
  check "a skip path that differs only in case is still skipped (case-insensitive file system)" \
    eval '[ ! -e "$TMP/cs-copy/State" ] && jq -e "any(.[]; .path == \"State\" and .reason == \"ds-worker state\")" <<<"$OUTC" >/dev/null'
  mkdir -p "$TMP/cs/State/runs"
  RC=0; run_js "m.copyTree('$TMP/cs', '$TMP/cs/state/runs/copy', ['$TMP/cs/state'])" 2>/dev/null || RC=$?
  check "and a copy written inside that state folder does not copy itself" [ "$RC" -eq 0 -a ! -e "$TMP/cs/State/runs/copy/State" ]
else
  echo "NOTE case-sensitive file system: the case alias of a skip path does not apply here"
fi

if [ "$(uname)" = Linux ]; then
  BAD="$TMP/bad"; mkdir "$BAD"; printf 'x\n' >"$BAD/ok"; printf 'x\n' >"$BAD/$(printf 'n\377b')"
  OUTB="$(run_js "console.log(JSON.stringify(m.copyTree('$BAD', '$TMP/bad-copy', [])))")"
  check "a name that is not UTF-8 is left out, the others are copied" test "$(ls "$TMP/bad-copy")" = ok
  check "a name that is not UTF-8 is listed with its reason" bash -c "jq -e 'length == 1 and .[0].reason == \"name is not valid UTF-8\"' <<<'$OUTB' >/dev/null"
  SCB="$(run_js "const r = m.scanTree('$BAD', []); console.log(JSON.stringify([[...r.scan.keys()], r.excluded.length]))")"
  check "a name that is not UTF-8 is not scanned" test "$SCB" = '[["ok"],1]'
else
  echo "NOTE SKIP names that are not UTF-8: this file system refuses them; they are tested on Linux"
fi

# Capture: what the worker changed in work/, read without ever trusting work/.git.
CAP="${CAPTURE_LIB:-$SKILL/lib/capture.mjs}"
cap_js() { node --input-type=module -e "import * as c from '$CAP'; $1"; }
# prep_run NAME: copies $TMP/NAME.src to the run's base/, base/ to work/, and keeps the scan of work/.
prep_run() {
  R="$TMP/run-$1"; W="$R/work"; mkdir -p "$R"
  node --input-type=module -e "import * as m from '$LIB'; import { writeFileSync } from 'node:fs';
    const ex = m.copyTree('$TMP/$1.src', '$R/base', []); m.copyTree('$R/base', '$W', []);
    writeFileSync('$R.before', JSON.stringify([[...m.scanTree('$W', []).scan], ex]))"
}
# do_capture [VAR=value...]: runs capture on $R with those variables exported; leaves $RES and $CRC.
do_capture() {
  CRC=0; RES="$(env "$@" node --input-type=module -e "import * as c from '$CAP'; import { readFileSync } from 'node:fs';
    const [scan, ex] = JSON.parse(readFileSync('$R.before', 'utf8'));
    console.log(JSON.stringify(c.capture('$R', new Map(scan), ex)))")" || CRC=$?
}
listed() { jq -e --arg p "$2" "any(.$1[]; . == \$p)" <<<"$RES" >/dev/null; }
excluded_as() { jq -e --arg p "$1" --arg r "$2" 'any(.excluded[]; .path == $p and .reason == $r)' <<<"$RES" >/dev/null; }
res_is() { jq -e "$1" <<<"$RES" >/dev/null; }

mkdir "$TMP/cd.src"; printf 'a\n' >"$TMP/cd.src/a"
prep_run cd
MARK="$TMP/marker-cd"
git init -q "$TMP/evil"; git -C "$TMP/evil" config filter.x.clean "touch '$MARK'; cat"
mkdir "$W/.git"; echo 'ref: refs/heads/main' >"$W/.git/HEAD"; echo "$TMP/evil/.git" >"$W/.git/commondir"
printf '* filter=x\n' >"$W/.gitattributes"; printf 'b\n' >>"$W/a"
git -C "$W" hash-object a >/dev/null 2>&1
check "commondir attack: plain git in work/ runs the planted filter (the attack is live)" test -e "$MARK"
rm -f "$MARK"
do_capture
check "commondir attack: capture succeeds" test "$CRC" = 0
check "commondir attack: capture runs no filter" test ! -e "$MARK"
check "commondir attack: changed lists .gitattributes" listed changed .gitattributes
check "commondir attack: flagged lists .gitattributes" listed flagged .gitattributes

mkdir "$TMP/gl.src"; printf 'a\n' >"$TMP/gl.src/a"
prep_run gl
MARK="$TMP/marker-gl"
git init -q "$W"; git init -q "$W/nested"; git -C "$W/nested" config filter.x.clean "touch '$MARK'; cat"
printf '* filter=x\n' >"$W/nested/.gitattributes"; printf 'n\n' >"$W/nested/f"
git -C "$W/nested" add -A; git -C "$W/nested" -c user.name=t -c user.email=t@t commit -qm n
git -C "$W" update-index --add --cacheinfo "160000,$(git -C "$W/nested" rev-parse HEAD),nested"
touch -t 203001010000 "$W/nested/f"; rm -f "$MARK"   # same size, new mtime: git must re-read f through the filter
git -C "$W" diff >/dev/null 2>&1
check "gitlink attack: plain git diff in work/ runs the nested repo's filter (the attack is live)" test -e "$MARK"
rm -f "$MARK"
do_capture
check "gitlink attack: capture succeeds" test "$CRC" = 0
check "gitlink attack: capture runs no filter" test ! -e "$MARK"
check "gitlink attack: the nested repo is listed as a repository of its own" excluded_as nested "a repository of its own"

mkdir "$TMP/hd.src"; printf 'a\n' >"$TMP/hd.src/a"; printf 'build/\n' >"$TMP/hd.src/.gitignore"
prep_run hd
git init -q "$W"; git -C "$W" add -A; git -C "$W" -c user.name=t -c user.email=t@t commit -qm base
printf 'edited\n' >>"$W/a"; git -C "$W" update-index --skip-worktree a
printf 'h\n' >"$W/hidden"; printf 'hidden\n' >>"$W/.git/info/exclude"
mkdir "$W/build"; printf 'o\n' >"$W/build/out"
check "hiding attack: git status in work/ shows none of the three changes (the attack is live)" test -z "$(git -C "$W" status --porcelain)"
do_capture
check "hiding attack: changed is a (skip-worktree), build/out (ignored) and hidden (info/exclude)" res_is '.changed == ["a","build/out","hidden"]'

S="$TMP/rt.src"; mkdir "$S"
printf 'keep\n' >"$S/keep"; printf 'keep2\n' >"$S/keep2"; printf 'gone\n' >"$S/gone"; printf '#!/bin/sh\n' >"$S/run.sh"
node -e 'process.stdout.write(Buffer.from([...Array(256).keys()]))' >"$S/bin"
printf 'a\r\nb\r\n' >"$S/crlf.txt"; printf 'caf\351\n' >"$S/latin"; ln -s keep "$S/oldlink"
prep_run rt
chmod +x "$W/run.sh"; rm "$W/gone"
node -e 'process.stdout.write(Buffer.from([...Array(512).keys()].map(i => (i * 7) % 256)))' >"$W/bin"
printf 'x\r\ny\r\n' >"$W/crlf.txt"; printf 'caf\351 au lait\n' >"$W/latin"
ln -s keep "$W/newlink"; rm "$W/oldlink"; ln -s /etc/hosts "$W/oldlink"; rm "$W/keep2"; ln -s keep "$W/keep2"
mkdir -p "$W/d/e"; printf 'f\n' >"$W/d/e/f"; printf 'nl\n' >"$W/new
line"
mkdir -p "$TMP/xdg-hostile/git" "$TMP/xdg-empty"; printf '* text eol=crlf\n' >"$TMP/xdg-hostile/git/attributes"
do_capture XDG_CONFIG_HOME="$TMP/xdg-hostile"
check "round trip: capture succeeds under a caller's attributes file with '* text eol=crlf'" test "$CRC" = 0
check "round trip: changed lists the changed files and links, not the directories" res_is '.changed == ["bin","crlf.txt","d/e/f","gone","keep2","latin","new\nline","newlink","oldlink","run.sh"]'
check "round trip: the patch is run/change.patch" test "$(jq -r .patch <<<"$RES")" = "$R/change.patch" -a -s "$R/change.patch"
check "round trip: sha256 is the patch's sha256" test "$(jq -r .sha256 <<<"$RES")" = "$(shasum -a 256 <"$R/change.patch" | cut -d' ' -f1)"
check "round trip: baseTree and workTree are object ids" res_is '(.baseTree | test("^[0-9a-f]{40,64}$")) and (.workTree | test("^[0-9a-f]{40,64}$"))'
run_js "m.copyTree('$R/base', '$TMP/rt-apply', [])"
(cd "$TMP/rt-apply" && XDG_CONFIG_HOME="$TMP/xdg-empty" GIT_CEILING_DIRECTORIES="$TMP" git apply --binary "$R/change.patch")
check "round trip: git apply --binary of change.patch to a fresh copy of base succeeds" test $? = 0
tree_sig() {
  node --input-type=module -e "import { readdirSync, lstatSync, readlinkSync, readFileSync } from 'node:fs'; import { createHash } from 'node:crypto';
    const out = []; const walk = (rel) => { for (const n of readdirSync('$1/' + rel).sort()) { const r = rel + n; if (r === '.git') continue;
      const p = '$1/' + r; const s = lstatSync(p);
      if (s.isDirectory()) walk(r + '/'); else if (s.isSymbolicLink()) out.push([r, 'l', readlinkSync(p)]);
      else out.push([r, 'f', s.mode & 0o100, createHash('sha256').update(readFileSync(p)).digest('hex')]); } };
    walk(''); console.log(JSON.stringify(out))"
}
check "round trip: the result equals work/ byte for byte, exec bit for exec bit, link for link" test "$(tree_sig "$TMP/rt-apply")" = "$(tree_sig "$W")"

mkdir "$TMP/env.src"; printf 'f\n' >"$TMP/env.src/f"
prep_run env
printf '* filter=x\n' >"$W/.gitattributes"; printf 'g\n' >>"$W/f"
MARK="$TMP/marker-env"; printf '* filter=x diff=x\n' >"$TMP/attrs"
printf '#!/bin/sh\ntouch "%s"\n' "$MARK" >"$TMP/ext.sh"; chmod +x "$TMP/ext.sh"
do_capture; PLAIN="$RES"
HOSTILE=(GIT_CONFIG_COUNT=5 GIT_CONFIG_KEY_0=filter.x.clean "GIT_CONFIG_VALUE_0=touch '$MARK'; cat"
  GIT_CONFIG_KEY_1=core.attributesFile "GIT_CONFIG_VALUE_1=$TMP/attrs" GIT_CONFIG_KEY_2=diff.noprefix GIT_CONFIG_VALUE_2=true
  GIT_CONFIG_KEY_3=diff.external "GIT_CONFIG_VALUE_3=$TMP/ext.sh" GIT_CONFIG_KEY_4=diff.x.textconv "GIT_CONFIG_VALUE_4=$TMP/ext.sh"
  "GIT_EXTERNAL_DIFF=$TMP/ext.sh")
(cd "$W" && env "${HOSTILE[@]}" git hash-object f >/dev/null 2>&1)
check "inherited GIT_CONFIG_COUNT: plain git runs the filter it names (the attack is live)" test -e "$MARK"
rm -f "$MARK"
do_capture "${HOSTILE[@]}"
check "inherited GIT_CONFIG_COUNT: capture succeeds" test "$CRC" = 0
check "inherited GIT_CONFIG_COUNT: capture runs no filter, external diff or textconv" test ! -e "$MARK"
check "inherited GIT_CONFIG_COUNT: the patch is the same as without it" test "$(jq -r .sha256 <<<"$RES")" = "$(jq -r .sha256 <<<"$PLAIN")"
check "inherited GIT_CONFIG_COUNT: changed is the same as without it" res_is '.changed == [".gitattributes","f"]'

ENVJ="$(env GIT_DIR=/x GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=a.b GIT_CONFIG_VALUE_0=c GIT_CONFIG_PARAMETERS="'a.b'='c'" GIT_EXTERNAL_DIFF=/x DS_KEEP=1 \
  node --input-type=module -e "import * as c from '$CAP'; const e = c.cleanGitEnv();
    console.log(JSON.stringify([Object.keys(e).filter(k => k.startsWith('GIT_')).sort().map(k => k + '=' + e[k]), e.DS_KEEP]))")"
check "cleanGitEnv keeps only its own four GIT_ variables and the rest of the environment" test "$ENVJ" = '[["GIT_ATTR_NOSYSTEM=1","GIT_CONFIG_COUNT=0","GIT_CONFIG_GLOBAL=/dev/null","GIT_CONFIG_NOSYSTEM=1"],"1"]'
mkdir "$TMP/g.git"
GJ="$(cd "$TMP/hd.src" && env GIT_DIR="$TMP/run-hd/work/.git" node --input-type=module -e "import * as c from '$CAP';
  const g = (a) => c.git('$TMP/g.git', a).stdout.trim(); g(['init', '-q', '--bare']);
  console.log(JSON.stringify([g(['rev-parse', '--absolute-git-dir']), g(['config', 'core.hooksPath']), g(['config', 'core.fsmonitor'])]))")"
check "git uses the given git dir over an inherited GIT_DIR, with hooks and fsmonitor off" test "$GJ" = "[\"$(cd "$TMP/g.git" && pwd -P)\",\"/dev/null\",\"false\"]"

mkdir -p "$TMP/ng.src/s" "$TMP/ng.src/dir"; printf 'f\n' >"$TMP/ng.src/s/f"; printf 'x\n' >"$TMP/ng.src/dir/x"
prep_run ng
mkdir "$W/s/.git"; printf 'g\n' >>"$W/s/f"
mkdir "$TMP/outside"; printf 'secret\n' >"$TMP/outside/x"; rm -r "$W/dir"; ln -s "$TMP/outside" "$W/dir"
mkdir "$W/.GIT"; printf 'c\n' >"$W/.GIT/config"
do_capture
check "a directory that gains a .git entry: capture succeeds" test "$CRC" = 0
check "a directory that gains a .git entry is excluded and listed" excluded_as s "a repository of its own"
check "a directory replaced by a link to outside: changed is the link and the file under it, nothing of s/" res_is '.changed == ["dir","dir/x"]'
check "a directory replaced by a link to outside: nothing is read through the link" bash -c "test -s '$R/change.patch' && ! grep -q secret '$R/change.patch'"
check "a .GIT directory is left out as repository metadata" excluded_as .GIT/config "repository metadata"

FL="$(cap_js "console.log(JSON.stringify(['.gitattributes', 'sub/.gitmodules', 'a/b/.gitignore', '.GitAttributes', '.git‌attributes',
  '.github/workflows/ci.yml', '.github/actions/x/action.yml', '.opencode/agent/a.md', 'x/.opencode/y', 'opencode.json', 'sub/opencode.jsonc',
  '.envrc', 'sub/.envrc', '.vscode/settings.json', '.idea/workspace.xml', 'package.json', 'pkg/package.json', 'Package.JSON',
  'package.j\u017fon', '.v\u017fcode/tasks.json', 'opencode.j\u017fon', 'opencode.j\u017fonc', '.hu\u017f\u212ay/pre-commit',
  '.claude/settings.json', 'sub/.claude/settings.local.json', '.CLAUDE/hooks/x.sh', '.mcp.json', 'sub/.mcp.json', '.husky/pre-commit', '.hus\u212ay/pre-push',
  '.pre-commit-config.yaml', 'sub/.Pre-Commit-Config.yaml', '.npmrc', 'pkg/.npmrc', '.NPMRC',
  'CLAUDE.md', 'sub/claude.md', 'CLAUDE.local.md', 'AGENTS.md', 'pkg/Agents.MD', '.cursor/rules/a.mdc', 'x/.Cursor/mcp.json',
  '.yarnrc.yml', 'pkg/.yarnrc.yml', '.pnpmfile.cjs', 'mise.toml', 'sub/.mise.toml', '.devcontainer/devcontainer.json', 'x/.devcontainer/Dockerfile'].filter(p => !c.isFlagged(p))))")"
check "isFlagged: every D7 path (with .claude, .mcp.json, .husky, .pre-commit-config.yaml, .npmrc, CLAUDE.md, CLAUDE.local.md, AGENTS.md, .cursor, .yarnrc.yml, .pnpmfile.cjs, mise.toml, .mise.toml, .devcontainer), at any depth and in any case, long s and Kelvin sign included, is flagged (missed: $FL)" test "$FL" = '[]'
NF="$(cap_js "console.log(JSON.stringify(['src/a.ts', 'README.md', 'docs/github.md', 'package-lock.json', 'opencode.md', 'gitx', 'a/.vscodex/b', 'x.envrc', 'my.git', 'claude/x', 'mcp.json', '.husky.md', 'npmrc', 'pre-commit-config.yaml', 'claude.mdx', 'agents/x.md', 'cursor/x', 'yarnrc.yml', 'mise.json', 'devcontainer/x'].filter(p => c.isFlagged(p))))")"
check "isFlagged: ordinary paths are not flagged (wrongly flagged: $NF)" test "$NF" = '[]'
finish
