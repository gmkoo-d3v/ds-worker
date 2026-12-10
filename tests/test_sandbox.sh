#!/usr/bin/env bash
# The worker sandbox (macOS sandbox-exec) on a real run folder: writes only in the run's copy, its tmp/ and its
# OpenCode folder; the network only to this computer and the model's port.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
[ "$(uname)" = Darwin ] || { echo "SKIP the worker sandbox is for macOS"; exit 0; }
sandbox-exec -p '(version 1)(allow default)' /usr/bin/true 2>/dev/null || { echo "SKIP sandbox-exec cannot run here (inside another sandbox?)"; exit 0; }
# The state folder and the user's folder both lie in the user's temporary folder (the usual $TMPDIR): the run
# folder and the user's folder stay closed there too. OUT is outside every writable place.
UT="$(getconf DARWIN_USER_TEMP_DIR)"; UT="${UT%/}"
FIX="$(mktemp -d "$UT/ds-sandbox-test.XXXXXX")" || exit 1
OUT="$(mktemp -d /private/tmp/ds-sandbox-test.XXXXXX)" || exit 1
trap 'chmod -R u+w "$TMP" "$FIX" "$OUT"; rm -rf "$TMP" "$FIX" "$OUT"' EXIT
FIX="$(cd "$FIX" && pwd -P)"
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t SKILL
ENDPOINT=http://127.0.0.1:8888/v1
mkdir -p "$FIX/proj" && (cd "$FIX/proj" && git init -q && echo a >a && git add -A && git commit -qm x) || exit 1

# A stub opencode: `service status` prints $SVC_URL, and fails when SVC_EXIT says so.
mkdir -p "$TMP/bin"
printf '#!/bin/sh\n[ "$1 $2" = "service status" ] || exit 1\nprintf "%%s\\n" "${SVC_URL:-}"; exit "${SVC_EXIT:-0}"\n' >"$TMP/bin/opencode"
chmod +x "$TMP/bin/opencode"; export PATH="$TMP/bin:$PATH"

RUN="$(node --input-type=module -e 'const c = await import(process.argv[1]); process.stdout.write(c.prepareRun(process.argv[2], process.argv[3]).run)' \
  "$SKILL/lib/isolated-copy.mjs" "$FIX/state" "$FIX/proj")" || exit 1
echo '{}' >"$RUN/result.json"; echo log >"$RUN/worker.stderr"; mkdir -p "$FIX/state/runs/other"

# in.mjs <run> <target> <endpoint> [command...]: runs the command in the run's copy inside the worker sandbox;
# without a command it prints the sandbox paths, and with "argv" the launch it would make.
cat >"$TMP/in.mjs" <<'NODE'
import { spawnSync } from "node:child_process";
const [run, target, endpoint, ...command] = process.argv.slice(2);
const s = await import(`${process.env.SKILL}/lib/sandbox.mjs`);
const paths = s.sandboxPaths(run, endpoint);
if (command.length === 0) process.stdout.write(JSON.stringify(paths));
else if (command[0] === "argv") process.stdout.write(JSON.stringify(s.sandboxCommand(["/usr/bin/true"], paths, "PROFILE TEXT")));
else {
  const full = s.sandboxCommand(command, paths, s.loadProfile());
  const done = spawnSync(full[0], full.slice(1), { cwd: paths.work, stdio: "inherit", env: { ...process.env, ...s.sandboxEnv(paths) } });
  process.exitCode = done.status ?? 1;
}
NODE
jqe() { jq -e "$@" >/dev/null; }
inside() { node "$TMP/in.mjs" "$RUN" "$FIX/proj" "$ENDPOINT" "$@" >/dev/null 2>&1; }
# refused <what> <file>: a new file there cannot be made (one that got through is removed again).
refused() {
  if inside touch "$2" || [ -e "$2" ]; then rm -f "$2"; check "refused: $1" false
  else check "refused: $1" true; fi
}
# unchanged <what> <file>: a file there cannot be appended to.
unchanged() {
  local before; before="$(cksum <"$2")" || { check "refused: $1 (it exists)" false; return; }
  inside sh -c 'echo x >>"$1"' _ "$2"
  check "refused: $1" [ "$(cksum <"$2")" = "$before" ]
}

node "$TMP/in.mjs" "$RUN" "$FIX/proj" "$ENDPOINT" argv >"$TMP/argv.json"
check "the launcher is /usr/bin/sandbox-exec, with the profile's text (-p), never a file (-f)" jqe \
  '.[0] == "/usr/bin/sandbox-exec" and (indices("-p") | length) == 1 and .[indices("-p")[0] + 1] == "PROFILE TEXT" and (indices("-f") | length) == 0' "$TMP/argv.json"

inside touch inside; check "a write in the run's copy works" [ -e "$RUN/work/inside" ]
inside sh -c '[ "$TMPDIR" = "$1" ] && mktemp "$TMPDIR/x.XXXXXX"' _ "$RUN/tmp"; check "\$TMPDIR is the run's tmp/, and writable" [ $? -eq 0 ]
inside sh -c '[ "$(command -v mktemp)" = "$1/bin/mktemp" ] && f="$(mktemp)" && d="$(mktemp -d)" && q="$(mktemp -q)" &&
  for p in "$f" "$d" "$q"; do case "$p" in "$TMPDIR"/tmp.*) ;; *) exit 1 ;; esac; done && [ -f "$f" ] && [ -d "$d" ]' _ "$RUN"
check "a bare mktemp (and -d, -q) goes through the run's shim to the run's tmp/" [ $? -eq 0 ]
inside sh -c 'f="$(mktemp -t x)" && d="$(mktemp -d -t x)" && [ -f "$f" ] && [ -d "$d" ] &&
  for p in "$f" "$d"; do case "$p" in "$TMPDIR"/x.*) ;; *) exit 1 ;; esac; done'
check "mktemp -t (and -d -t) lands in the run's tmp/ too" [ $? -eq 0 ]
inside sh -c 'echo w >w && git add w && git commit -qm w'
check "a commit in the copy works" [ "$(git -C "$RUN/work" log -1 --format=%s)" = w ]
inside sh -c 'mkdir -p "$XDG_DATA_HOME" "$XDG_STATE_HOME" && touch "$XDG_DATA_HOME/d" "$XDG_STATE_HOME/s" && [ -z "${XDG_CACHE_HOME:-}" ]'
check "OpenCode's data and state go to the run's own folder; its cache stays the user's, read only" \
  [ -e "$RUN/opencode/data/d" -a -e "$RUN/opencode/state/s" ]

refused "the pristine copy" "$RUN/base/new"
unchanged "a file of the pristine copy" "$RUN/base/a"
refused "the private repository" "$RUN/private.git/new"
unchanged "the private repository's config" "$RUN/private.git/config"
unchanged "the result" "$RUN/result.json"
unchanged "the run's logs" "$RUN/worker.stderr"
refused "a new file in the run folder (a result planted early)" "$RUN/planted"
refused "another run's folder" "$FIX/state/runs/other/x"
refused "the user's folder" "$FIX/proj/new"
unchanged "a file in the user's folder" "$FIX/proj/a"
unchanged "the user's git config" "$FIX/proj/.git/config"
refused "next to the folders, outside the temporary folder" "$OUT/next"
refused "/private/var/tmp" "/private/var/tmp/.ds-sandbox-test-$$"
# Programs started later outside the sandbox load files from the user's temporary folder: Bun (OpenCode) reuses
# an extracted .bun-<uid>-<hash>.dylib it finds there.
refused "the user's temporary folder" "$UT/.ds-sandbox-test-$$"
refused "a Bun library planted there" "$UT/.bun-$(id -u)-ds-sandbox-test.dylib"
refused "a folder inside it" "$FIX/user-tmp"
inside sh -c 'echo x >"$(getconf DARWIN_USER_TEMP_DIR)/.ds-sandbox-getconf-$1"' _ $$
if [ -e "$UT/.ds-sandbox-getconf-$$" ]; then rm -f "$UT/.ds-sandbox-getconf-$$"; check "refused: the user's temporary folder, named by getconf inside" false
else check "refused: the user's temporary folder, named by getconf inside" true; fi
inside sh -c '/usr/bin/mktemp >"$TMPDIR/bypass"'; rc=$?
made="$(cat "$RUN/tmp/bypass" 2>/dev/null)"; [ -z "$made" ] || rm -f "$made"
check "/usr/bin/mktemp, past the shim, does not reach the user's temporary folder (refused, or in the run's tmp/)" \
  eval '[ "$rc" -ne 0 ] || case "$made" in "$RUN/tmp/"*) true ;; *) false ;; esac'
inside sh -c 'getconf DARWIN_USER_TEMP_DIR >"$TMPDIR/getconf"'
named="$(cat "$RUN/tmp/getconf" 2>/dev/null)"
check "inside, getconf does not name the user's temporary folder: it names \$TMPDIR, the run's tmp/" [ "${named%/}" = "$RUN/tmp" ]
unchanged "the mktemp shim" "$(node "$TMP/in.mjs" "$RUN" "$FIX/proj" "$ENDPOINT" | jq -r .shims)/mktemp"

# LaunchServices starts what it opens outside the sandbox: an app the worker builds, a .command file. A file made
# inside carries no quarantine, so Gatekeeper does not stop it.
LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
APP="$RUN/work/DsSandboxProbe$$.app"
inside sh -c 'mkdir -p "$1/Contents/MacOS" && printf "%s\n" "<?xml version=\"1.0\" encoding=\"UTF-8\"?>" \
  "<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">" \
  "<plist version=\"1.0\"><dict><key>CFBundleExecutable</key><string>x</string>" \
  "<key>CFBundleIdentifier</key><string>ds.sandbox.probe.$3</string><key>CFBundlePackageType</key><string>APPL</string>" \
  "<key>LSUIElement</key><true/></dict></plist>" >"$1/Contents/Info.plist" &&
  printf "#!/bin/sh\ntouch \"%s\"\n" "$2" >"$1/Contents/MacOS/x" && chmod +x "$1/Contents/MacOS/x" &&
  /usr/bin/open -g -j "$1"' _ "$APP" "$OUT/app-ran" $$
rc=$?
for _ in $(seq 1 30); do [ -e "$OUT/app-ran" ] && break; sleep 0.1; done
check "refused: opening an app the worker built (it would run outside the sandbox)" [ "$rc" -ne 0 -a ! -e "$OUT/app-ran" ]
"$LSREGISTER" -u "$APP" >/dev/null 2>&1; rm -rf "$APP"

# Preferences go through cfprefsd, outside the sandbox, into ~/Library/Preferences, which other apps read later.
DOMAIN="ds.sandbox.test.$$"
inside defaults write "$DOMAIN" k v
check "refused: a preference written through cfprefsd" eval \
  '! defaults read "$DOMAIN" k >/dev/null 2>&1 && [ ! -e "$HOME/Library/Preferences/$DOMAIN.plist" ]'
defaults delete "$DOMAIN" >/dev/null 2>&1; rm -f "$HOME/Library/Preferences/$DOMAIN.plist"
refused "the home folder" "$HOME/.ds-sandbox-test-$$"
[ ! -w /opt/homebrew/bin ] || refused "a folder on PATH" "/opt/homebrew/bin/.ds-sandbox-test-$$"
[ ! -w /Applications ] || refused "/Applications" "/Applications/.ds-sandbox-test-$$"
mkdir -p "$HOME/.cache/opencode" "$HOME/.local/share/opencode"
refused "the user's OpenCode cache" "$HOME/.cache/opencode/.ds-sandbox-test-$$"
refused "the user's OpenCode data" "$HOME/.local/share/opencode/.ds-sandbox-test-$$"

# OpenCode's background service runs outside any sandbox and runs agents for whoever asks it on localhost: its
# port is closed, other local ports stay open (OpenCode's own private server needs one).
node -e 'const s=require("http").createServer((q,r)=>r.end("ok")).listen(0,"127.0.0.1",()=>console.log(s.address().port))' >"$TMP/svc" & s1=$!
node -e 'const s=require("http").createServer((q,r)=>r.end("ok")).listen(0,"127.0.0.1",()=>console.log(s.address().port))' >"$TMP/other" & s2=$!
for _ in $(seq 1 50); do [ -s "$TMP/svc" ] && [ -s "$TMP/other" ] && break; sleep 0.1; done
node -e 'require("http").createServer((q,r)=>r.end("ok")).listen(49374,"127.0.0.1")' 2>/dev/null & s3=$!
for _ in $(seq 1 50); do curl -s -m 1 -o /dev/null "http://127.0.0.1:49374/" && break; sleep 0.1; done
SVC_URL="http://127.0.0.1:$(cat "$TMP/svc")" inside curl -sf -m 3 "http://127.0.0.1:$(cat "$TMP/svc")/"
check "OpenCode's background service cannot be reached" [ $? -ne 0 ]
curl -s -m 3 -o /dev/null "http://127.0.0.1:49374/"; check "(something answers on 49374)" [ $? -eq 0 ]
SVC_URL="http://127.0.0.1:$(cat "$TMP/svc")" inside curl -s -m 3 -o /dev/null "http://127.0.0.1:49374/"
check "nor its managed port 49374, when the service names another" [ $? -ne 0 ]
SVC_URL="http://127.0.0.1:$(cat "$TMP/svc")" inside curl -sf -m 3 "http://127.0.0.1:$(cat "$TMP/other")/"
check "another local port can" [ $? -eq 0 ]
kill "$s1" "$s2" "$s3" 2>/dev/null; wait "$s1" "$s2" "$s3" 2>/dev/null
SVC_EXIT=1 SVC_URL="http://127.0.0.1:1234" node "$TMP/in.mjs" "$RUN" "$FIX/proj" "$ENDPOINT" >"$TMP/paths.json"
check "a failing service status closes OpenCode's managed port, 49374" jqe '.servicePort == 49374' "$TMP/paths.json"
SVC_URL="no service" node "$TMP/in.mjs" "$RUN" "$FIX/proj" "$ENDPOINT" >"$TMP/paths.json"
check "and so does one that names no URL" jqe '.servicePort == 49374' "$TMP/paths.json"

# The network. This computer's own addresses count as localhost, so the check needs another host.
if ! curl -s -m 5 -o /dev/null https://example.com; then echo "SKIP no internet for the network checks"; else
  node "$TMP/in.mjs" "$RUN" "$FIX/proj" https://example.com/v1 curl -skf -m 8 -o /dev/null https://example.com >/dev/null 2>&1
  check "the model server's port is reachable, by name" [ $? -eq 0 ]
  node "$TMP/in.mjs" "$RUN" "$FIX/proj" https://127.0.0.1:443/v1 curl -skf -m 8 -o /dev/null https://example.com >/dev/null 2>&1
  check "a loopback model endpoint on port 443 does not open external hosts on port 443" [ $? -ne 0 ]
  inside curl -skf -m 8 -o /dev/null https://example.com
  check "another port is not" [ $? -ne 0 ]
  if ! /usr/bin/curl -q -sf -m 8 -o /dev/null https://example.com; then echo "SKIP Apple's curl does not verify example.com here outside the sandbox"; else
    node "$TMP/in.mjs" "$RUN" "$FIX/proj" https://example.com/v1 /usr/bin/curl -q -sf -m 8 -o /dev/null https://example.com >/dev/null 2>&1; rc=$?
    if [ "$rc" -eq 0 ]; then echo "SKIP Apple's curl now verifies example.com inside (observed failing on 2026-12-07; its certificate chain changed)"
    else check "certificate errors: inside, Apple's curl cannot verify example.com (exit 60), which it verifies outside (macOS's trust services are refused)" [ "$rc" -eq 60 ]; fi
  fi
  node "$TMP/in.mjs" "$RUN" "$FIX/proj" https://example.com/v1 env -u NODE_TLS_REJECT_UNAUTHORIZED -u NODE_EXTRA_CA_CERTS -u NODE_OPTIONS \
    node -e 'fetch("https://example.com").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))' >/dev/null 2>&1
  check "node, with no TLS settings of its own, verifies example.com inside by itself" [ $? -eq 0 ]
fi
finish
