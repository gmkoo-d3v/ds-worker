#!/usr/bin/env bash
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
PROFILE_FILE="$SKILL/sandbox/worker.sb"
DOC="$SKILL/references/worker-copy.md"

check "the profile denies by default, before any allowance" eval \
  '[ "$(sed -n 2p "$PROFILE_FILE")" = "(deny default (with message \"ds-worker\"))" ] && [ "$(grep -c "^(deny default" "$PROFILE_FILE")" = 1 ]'
missing=""
while IFS= read -r rule; do
  [ "$rule" = "(version 1)" ] && continue
  grep -qF -- "- \`$rule\` — " "$DOC" || missing="$missing
  $rule"
done <"$PROFILE_FILE"
check "each rule of the profile has its reason in worker-copy.md${missing:+ (missing:$missing)}" [ -z "$missing" ]
stale=""
while IFS= read -r rule; do
  grep -qxF -- "$rule" "$PROFILE_FILE" || stale="$stale
  $rule"
done < <(sed -nE 's/^- `(\((allow|deny) .*\))` — .*/\1/p' "$DOC")
check "worker-copy.md gives no reason for a rule the profile does not have${stale:+ (stale:$stale)}" [ -z "$stale" ]

[ "$(uname)" = Darwin ] || { echo "SKIP the worker sandbox is for macOS"; finish; }
sandbox-exec -p '(version 1)(allow default)' /usr/bin/true 2>/dev/null || { echo "SKIP sandbox-exec cannot run here (inside another sandbox?)"; finish; }
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t SKILL
mkdir -p "$TMP/proj" && (cd "$TMP/proj" && git init -q && echo a >a && git add -A && git commit -qm x) || exit 1
mkdir -p "$TMP/bin"
printf '#!/bin/sh\n[ "$1 $2" = "service status" ] || exit 1\necho\n' >"$TMP/bin/opencode"
chmod +x "$TMP/bin/opencode"; export PATH="$TMP/bin:$PATH"
RUN="$(node --input-type=module -e 'const c = await import(process.argv[1]); process.stdout.write(c.prepareRun(process.argv[2], process.argv[3]).run)' \
  "$SKILL/lib/isolated-copy.mjs" "$TMP/state" "$TMP/proj")" || exit 1
cat >"$TMP/in.mjs" <<'NODE'
import { spawnSync } from "node:child_process";
const [run, ...command] = process.argv.slice(2);
const s = await import(`${process.env.SKILL}/lib/sandbox.mjs`);
const paths = s.sandboxPaths(run, "http://127.0.0.1:8888/v1");
const full = s.sandboxCommand(command, paths, s.loadProfile());
const done = spawnSync(full[0], full.slice(1), { cwd: paths.work, stdio: "inherit", env: { ...process.env, ...s.sandboxEnv(paths) } });
process.exitCode = done.status ?? 1;
NODE
inside() { node "$TMP/in.mjs" "$RUN" "$@"; }
inside /usr/bin/true || { check "a command runs inside the worker sandbox" false; finish; }
TAG="dssandbox$$"
OUT="$TMP/out"; mkdir -p "$OUT"

if ! python3 -c 'import ctypes, fcntl, termios; termios.TIOCSTI' 2>/dev/null; then
  echo "SKIP python3 with ctypes and termios is needed for the Mach service and terminal checks"
else
  cat >"$TMP/lookup.py" <<'PY'
import ctypes, sys
libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
bootstrap = ctypes.c_uint.in_dll(libc, "bootstrap_port")
for name in sys.argv[1:]:
    port = ctypes.c_uint(0)
    print(name, "reached" if libc.bootstrap_look_up(bootstrap, name.encode(), ctypes.byref(port)) == 0 else "refused")
PY
  services=(
    "com.apple.pasteboard.1|the clipboard"
    "com.apple.lsd.modifydb|the LaunchServices database (lsregister)"
    "com.apple.coreservices.launchservicesd|LaunchServices (open)"
    "com.apple.siri.VoiceShortcuts.xpc|Shortcuts"
    "com.apple.cfprefsd.agent|the user's preferences"
    "com.apple.cfprefsd.daemon|the system's preferences"
    "com.apple.SecurityServer|the keychain"
    "com.apple.system.notification_center|darwin notifications"
    "com.apple.distributed_notifications@1v3|notifications between apps"
    "com.apple.tccd|privacy permissions (TCC)"
    "com.apple.windowserver.active|the window server"
    "com.apple.FSEvents|file system events"
    "com.apple.bsd.dirhelper|the user's temporary and cache folders"
    "com.apple.TrustEvaluationAgent|certificate trust for Apple's LibreSSL"
  )
  names=(com.apple.system.opendirectoryd.libinfo); for s in "${services[@]}"; do names+=("${s%%|*}"); done
  python3 "$TMP/lookup.py" "${names[@]}" >"$OUT/lookup.outside"
  inside python3 "$TMP/lookup.py" "${names[@]}" >"$OUT/lookup.inside" 2>/dev/null
  state() { awk -v n="$2" '$1 == n { print $2 }' "$OUT/lookup.$1"; }
  check "the one Mach service the profile allows answers inside: user and group names (opendirectoryd.libinfo)" \
    [ "$(state inside com.apple.system.opendirectoryd.libinfo)" = reached ]
  for s in "${services[@]}"; do
    name="${s%%|*}"
    if [ "$(state outside "$name")" != reached ]; then echo "SKIP $name does not answer here outside the sandbox"; continue; fi
    check "refused inside, reached outside: $name, ${s#*|}" [ "$(state inside "$name")" = refused ]
  done

  cat >"$TMP/tiocsti.py" <<'PY'
import fcntl, os, termios
fd = os.open("/dev/tty", os.O_RDWR)
for c in b"ds-injected\n":
    fcntl.ioctl(fd, termios.TIOCSTI, bytes([c]))
PY
  cat >"$TMP/tty.sh" <<'SH'
"$@" >/dev/null 2>&1
line=""; read -r -t 2 line; printf '%s\n' "$line" >"$OUT/tty.read"
SH
  export OUT
  sleep 4 | script -q /dev/null bash "$TMP/tty.sh" python3 "$TMP/tiocsti.py" >/dev/null 2>&1
  if [ "$(cat "$OUT/tty.read" 2>/dev/null)" != ds-injected ]; then echo "SKIP TIOCSTI does not inject here outside the sandbox"; else
    rm -f "$OUT/tty.read"
    sleep 4 | script -q /dev/null bash "$TMP/tty.sh" node "$TMP/in.mjs" "$RUN" python3 "$TMP/tiocsti.py" >/dev/null 2>&1
    check "refused: typing into the terminal ds-worker runs in (TIOCSTI on /dev/tty), which the shell would run outside" \
      eval '[ -e "$OUT/tty.read" ] && [ "$(cat "$OUT/tty.read")" = "" ]'
  fi
fi

if ! shortcuts list >/dev/null 2>&1; then echo "SKIP shortcuts does not answer here outside the sandbox"; else
  inside shortcuts list >/dev/null 2>&1
  check "refused: the Shortcuts service (shortcuts list), which runs a user's shortcut outside the sandbox" [ $? -ne 0 ]
fi

LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
APP="$RUN/work/$TAG.app"; mkdir -p "$APP/Contents/MacOS"
cat >"$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>x</string><key>CFBundleIdentifier</key><string>ds.sandbox.$TAG</string>
<key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/>
<key>CFBundleURLTypes</key><array><dict><key>CFBundleURLSchemes</key><array><string>$TAG</string></array></dict></array></dict></plist>
PLIST
printf '#!/bin/sh\ntouch "%s"\n' "$OUT/app-ran" >"$APP/Contents/MacOS/x"; chmod +x "$APP/Contents/MacOS/x"
registered() { "$LSREGISTER" -dump 2>/dev/null | grep -F "ds.sandbox.$TAG" >/dev/null; }
inside "$LSREGISTER" -f "$APP" >/dev/null 2>&1; rc=$?
if registered; then inside_registered=1; else inside_registered=0; fi
"$LSREGISTER" -f "$APP" >/dev/null 2>&1
if ! registered; then echo "SKIP lsregister -f does not register here outside the sandbox"; else
  check "refused: registering an app the worker built in LaunchServices (lsregister -f), with its URL scheme" [ "$rc" -ne 0 -a "$inside_registered" = 0 ]
fi
"$LSREGISTER" -u "$APP" >/dev/null 2>&1
[ ! -e "$OUT/app-ran" ] || check "the probe app never ran" false

saved="$(pbpaste -pboard ruler 2>/dev/null)"
if ! { printf '%s' "$TAG-outside" | pbcopy -pboard ruler 2>/dev/null && [ "$(pbpaste -pboard ruler 2>/dev/null)" = "$TAG-outside" ]; }; then
  echo "SKIP the pasteboard does not answer here outside the sandbox"
else
  inside sh -c 'printf %s "$1" | pbcopy -pboard ruler' _ "$TAG-inside" >/dev/null 2>&1
  check "refused: writing the clipboard (pbcopy), which the user may paste into a terminal" [ "$(pbpaste -pboard ruler)" = "$TAG-outside" ]
  printf '%s' "$TAG-outside" | pbcopy -pboard ruler
  got="$(inside pbpaste -pboard ruler 2>/dev/null)"
  check "refused: reading the clipboard (pbpaste)" [ "$got" != "$TAG-outside" ]
fi
printf '%s' "$saved" | pbcopy -pboard ruler 2>/dev/null

notifyutil -1 "ds.sandbox.$TAG" >"$OUT/notify" 2>&1 & waiter=$!
sleep 0.5
inside notifyutil -p "ds.sandbox.$TAG" >/dev/null 2>&1
sleep 0.5; inside_delivered=0; grep -qF "ds.sandbox.$TAG" "$OUT/notify" && inside_delivered=1
notifyutil -p "ds.sandbox.$TAG"; for _ in $(seq 1 20); do grep -qF "ds.sandbox.$TAG" "$OUT/notify" && break; sleep 0.1; done
if ! grep -qF "ds.sandbox.$TAG" "$OUT/notify"; then echo "SKIP darwin notifications are not delivered here outside the sandbox"; else
  check "refused: posting a darwin notification (notifyutil -p) to a program outside" [ "$inside_delivered" = 0 ]
fi
kill "$waiter" 2>/dev/null; wait "$waiter" 2>/dev/null

sleep 30 & victim=$!
inside kill -TERM "$victim" >/dev/null 2>&1; rc=$?
sleep 0.3
check "refused: a signal to a process outside the sandbox (the supervising agent, ds-worker)" eval '[ "$rc" -ne 0 ] && kill -0 "$victim"'
kill "$victim" 2>/dev/null; wait "$victim" 2>/dev/null

finish
