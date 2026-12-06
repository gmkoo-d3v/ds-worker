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
echo x >>"$W/a"; touch -r "$W/b" "$W/a"
chmod +x "$W/c"
printf "X" | dd of="$W/h" bs=1 count=1 conv=notrunc 2>/dev/null; touch -r "$W/b" "$W/h"
rm "$W/d"
mkdir "$W/e"; echo 1 >"$W/e/f"
cp -p "$W/g" "$TMP/g.orig"; printf 'v2-g\n' >"$TMP/g.new"; touch -r "$W/g" "$TMP/g.new"; mv "$TMP/g.new" "$W/g"
AFTER="$(run_js "const s = m.scanTree('$W', []); console.log(JSON.stringify([...s.scan]))")"
GOT="$(run_js "console.log(JSON.stringify(m.candidates(new Map($BEFORE), new Map($AFTER))))")"
check "candidates finds a, c, d, e, e/f, g and h (h: same size, same mtime, written in place)" test "$GOT" = '["a","c","d","e","e/f","g","h"]'
check "the mtime of a is restored, so only ctime shows the change" test "$(stat -f %m "$W/a" 2>/dev/null || stat -c %Y "$W/a")" = "$(stat -f %m "$W/b" 2>/dev/null || stat -c %Y "$W/b")"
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
finish
