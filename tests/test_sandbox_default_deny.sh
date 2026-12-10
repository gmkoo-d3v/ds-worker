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
const full = s.sandboxCommand(command, paths, process.env.BASE_PROFILE ?? s.loadProfile());
const done = spawnSync(full[0], full.slice(1), { cwd: paths.work, stdio: "inherit", env: { ...process.env, ...s.sandboxEnv(paths) } });
process.exitCode = done.status ?? 1;
NODE
inside() { node "$TMP/in.mjs" "$RUN" "$@"; }
base() { BASE_PROFILE='(version 1)(allow default)' node "$TMP/in.mjs" "$RUN" "$@"; }
inside /usr/bin/true || { check "a command runs inside the worker sandbox" false; finish; }
base /usr/bin/true || { check "a command runs inside an allow-default sandbox" false; finish; }

TAG="dssandbox$$"
OUT="$TMP/out"; mkdir -p "$OUT"; export OUT
LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
APP="$RUN/work/$TAG.app"
PB="ds.sandbox.test.$TAG"
pids=()
cleanup() {
  "$LSREGISTER" -u "$APP" >/dev/null 2>&1
  [ ! -f "$TMP/pb.js" ] || osascript -l JavaScript "$TMP/pb.js" "$PB" release >/dev/null 2>&1
  [ "${#pids[@]}" -eq 0 ] || { kill "${pids[@]}" 2>/dev/null; wait "${pids[@]}" 2>/dev/null; }
  chmod -R u+w "$TMP"; rm -rf "$TMP"
}
trap cleanup EXIT
python3 -c 'import ctypes, fcntl, termios; termios.TIOCSTI' 2>/dev/null && PY=1 || PY=""

if [ -z "$PY" ]; then echo "SKIP python3 with ctypes and termios is needed for the Mach service, terminal and notification checks"; else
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
  base python3 "$TMP/lookup.py" "${names[@]}" >"$OUT/lookup.base" 2>/dev/null; rc_base=$?
  inside python3 "$TMP/lookup.py" "${names[@]}" >"$OUT/lookup.inside" 2>/dev/null; rc_inside=$?
  state() { awk -v n="$2" '$1 == n { print $2 }' "$OUT/lookup.$1"; }
  check "the lookup probe ran to the end in both sandboxes" eval \
    '[ "$rc_base" -eq 0 ] && [ "$rc_inside" -eq 0 ] && [ "$(wc -l <"$OUT/lookup.base")" -eq "${#names[@]}" ] && [ "$(wc -l <"$OUT/lookup.inside")" -eq "${#names[@]}" ] && [ "$(state base com.apple.system.opendirectoryd.libinfo)" = reached ]'
  check "the one Mach service the profile allows answers inside: user and group names (opendirectoryd.libinfo)" \
    [ "$(state inside com.apple.system.opendirectoryd.libinfo)" = reached ]
  for s in "${services[@]}"; do
    name="${s%%|*}"
    if [ "$(state base "$name")" != reached ]; then echo "SKIP $name does not answer in an allow-default sandbox here"; continue; fi
    check "refused, reached under (allow default): $name, ${s#*|}" [ "$(state inside "$name")" = refused ]
  done

  cat >"$TMP/term.py" <<'PY'
import fcntl, os, termios
for flag, name in ((os.O_RDONLY, "read"), (os.O_WRONLY, "write")):
    try:
        os.close(os.open("/dev/tty", flag)); print(name + "-ok")
    except OSError as e:
        print(name + "-refused", e.errno)
try:
    for c in b"ds-injected\n":
        fcntl.ioctl(0, termios.TIOCSTI, bytes([c]))
    print("ioctl-ok")
except OSError as e:
    print("ioctl-refused", e.errno)
PY
  cat >"$TMP/term.sh" <<'SH'
name="$1"; shift
"$@" >"$OUT/$name.probe" 2>/dev/null
line=""; read -r -t 2 line; printf '%s\n' "$line" >"$OUT/$name.read"
SH
  sleep 4 | script -q /dev/null bash "$TMP/term.sh" base env BASE_PROFILE='(version 1)(allow default)' node "$TMP/in.mjs" "$RUN" python3 "$TMP/term.py" >/dev/null 2>&1
  sleep 4 | script -q /dev/null bash "$TMP/term.sh" inside node "$TMP/in.mjs" "$RUN" python3 "$TMP/term.py" >/dev/null 2>&1
  if [ "$(cat "$OUT/base.read" 2>/dev/null)" != ds-injected ] || ! grep -qx read-ok "$OUT/base.probe" || ! grep -qx write-ok "$OUT/base.probe"; then
    echo "SKIP the terminal cannot be opened or typed into in an allow-default sandbox here"
  else
    check "refused: opening the controlling terminal (/dev/tty) for reading, which an allow-default sandbox opens" grep -qx "read-refused 1" "$OUT/inside.probe"
    check "refused: opening it for writing" grep -qx "write-refused 1" "$OUT/inside.probe"
    check "refused: typing into the terminal through an inherited descriptor (TIOCSTI), which the shell would then run" \
      eval 'grep -qx "ioctl-refused 1" "$OUT/inside.probe" && [ -z "$(cat "$OUT/inside.read")" ]'
  fi

  cat >"$TMP/ttyopen.py" <<'PY'
import os, sys
try:
    os.close(os.open(sys.argv[1], os.O_RDONLY | os.O_NONBLOCK | os.O_NOCTTY)); print("opened")
except OSError as e:
    print("refused", e.errno)
PY
  script -q /dev/null sh -c 'tty >"$1"; sleep 8' _ "$OUT/victim.tty" </dev/null >/dev/null 2>&1 & pids+=("$!")
  for _ in $(seq 1 50); do [ -s "$OUT/victim.tty" ] && break; sleep 0.1; done
  victim="$(cat "$OUT/victim.tty" 2>/dev/null)"
  if [ "$(base python3 "$TMP/ttyopen.py" "$victim" 2>/dev/null)" != opened ]; then echo "SKIP another terminal cannot be opened in an allow-default sandbox here"; else
    check "refused: reading another terminal ($victim), where the user types" [ "$(inside python3 "$TMP/ttyopen.py" "$victim" 2>/dev/null)" = "refused 1" ]
  fi

  cat >"$TMP/waiter.py" <<'PY'
import ctypes, sys, time
lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
tokens = {}
for key in sys.argv[2:]:
    token, seen = ctypes.c_int(), ctypes.c_int()
    if lib.notify_register_check(key.encode(), ctypes.byref(token)) != 0 or lib.notify_check(token, ctypes.byref(seen)) != 0:
        sys.exit(2)
    tokens[key] = token
print("ready", flush=True)
end = time.time() + float(sys.argv[1])
while time.time() < end:
    for key, token in tokens.items():
        seen = ctypes.c_int()
        if lib.notify_check(token, ctypes.byref(seen)) != 0:
            sys.exit(2)
        if seen.value:
            print(key, flush=True)
    time.sleep(0.05)
PY
  K="ds.sandbox.$TAG"
  python3 "$TMP/waiter.py" 5 "$K.base" "$K.inside" "$K.control" >"$OUT/notify" 2>&1 & waiter=$!; pids+=("$waiter")
  for _ in $(seq 1 50); do grep -qx ready "$OUT/notify" && break; sleep 0.1; done
  if ! grep -qx ready "$OUT/notify"; then check "the notification observer starts" false; else
    base notifyutil -p "$K.base" >/dev/null 2>&1
    inside notifyutil -p "$K.inside" >/dev/null 2>&1
    notifyutil -p "$K.control"
    wait "$waiter"; rc=$?
    if [ "$rc" -ne 0 ]; then check "the notification observer runs its whole window (exit $rc)" false
    elif ! grep -qx "$K.control" "$OUT/notify" || ! grep -qx "$K.base" "$OUT/notify"; then echo "SKIP darwin notifications from an allow-default sandbox are not delivered here"
    else check "refused: posting a darwin notification (notifyutil -p) to a program outside, over a 5-second window" eval '! grep -qx "$K.inside" "$OUT/notify"'
    fi
  fi

  cat >"$TMP/sem.py" <<'PY'
import _multiprocessing as mp, sys
op, name = sys.argv[1], sys.argv[2]
try:
    if op == "create":
        mp.SemLock(1, 1, 1, name, False)
    elif op == "open":
        mp.SemLock._rebuild(0, 1, 1, name)
    else:
        mp.sem_unlink(name)
    print("ok")
except OSError as e:
    print("refused", e.errno)
PY
  cat >"$TMP/mp.py" <<'PY'
import multiprocessing as m
if __name__ == "__main__":
    lock = m.Lock(); assert lock.acquire(False); lock.release()
    with m.Pool(1) as pool:
        print(pool.apply(abs, (-7,)))
PY
  check "Python's multiprocessing (Lock, Pool) works inside: its semaphores are named /mp-..." [ "$(inside python3 "$TMP/mp.py" 2>/dev/null)" = 7 ]
  S="/ds$$"
  if [ "$(base python3 "$TMP/sem.py" create "${S}b" 2>/dev/null)" != ok ]; then echo "SKIP an allow-default sandbox cannot create a named semaphore here"; else
    python3 "$TMP/sem.py" create "${S}o" >/dev/null
    check "refused: creating a semaphore not named /mp-..." [ "$(inside python3 "$TMP/sem.py" create "${S}i" 2>/dev/null)" = "refused 1" ]
    check "refused: opening one that a program outside made" [ "$(inside python3 "$TMP/sem.py" open "${S}o" 2>/dev/null)" = "refused 1" ]
    check "refused: removing it" eval '[ "$(inside python3 "$TMP/sem.py" unlink "${S}o" 2>/dev/null)" = "refused 1" ] && [ "$(python3 "$TMP/sem.py" open "${S}o")" = ok ]'
    python3 "$TMP/sem.py" unlink "${S}o" >/dev/null; python3 "$TMP/sem.py" unlink "${S}b" >/dev/null
    python3 "$TMP/sem.py" create "/mp-ds$$" >/dev/null
    check "allowed, the documented exception: opening and removing an /mp-... semaphore, also one made outside" eval \
      '[ "$(inside python3 "$TMP/sem.py" open "/mp-ds$$" 2>/dev/null)" = ok ] && [ "$(inside python3 "$TMP/sem.py" unlink "/mp-ds$$" 2>/dev/null)" = ok ]'
    python3 "$TMP/sem.py" unlink "/mp-ds$$" >/dev/null
  fi
fi

if ! base shortcuts list >/dev/null 2>&1; then echo "SKIP shortcuts does not answer in an allow-default sandbox here"; else
  inside shortcuts list >/dev/null 2>&1
  check "refused: the Shortcuts service (shortcuts list); shortcuts run would run a user's shortcut outside" [ $? -ne 0 ]
fi

mkdir -p "$APP/Contents/MacOS"
cat >"$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>x</string><key>CFBundleIdentifier</key><string>ds.sandbox.$TAG</string>
<key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/>
<key>CFBundleURLTypes</key><array><dict><key>CFBundleURLSchemes</key><array><string>$TAG</string></array></dict></array></dict></plist>
PLIST
printf '#!/bin/sh\ntouch "%s"\n' "$OUT/app-ran" >"$APP/Contents/MacOS/x"; chmod +x "$APP/Contents/MacOS/x"
registered() {
  "$LSREGISTER" -dump >"$OUT/lsdump" 2>/dev/null && [ -s "$OUT/lsdump" ] || { echo "lsregister -dump failed" >&2; return 2; }
  grep -Eq "[[:space:]]ds\.sandbox\.$TAG([[:space:](]|\$)" "$OUT/lsdump"
}
base "$LSREGISTER" -f "$APP" >/dev/null 2>&1
if ! registered; then echo "SKIP lsregister -f does not register from an allow-default sandbox here"; else
  "$LSREGISTER" -u "$APP" >/dev/null 2>&1
  if registered; then check "the probe app is unregistered again" false; else
    inside "$LSREGISTER" -f "$APP" >/dev/null 2>&1; rc=$?
    registered; reg=$?
    check "refused: registering an app the worker built in LaunchServices (lsregister -f), with its URL scheme" eval '[ "$rc" -ne 0 ] && [ "$reg" -eq 1 ]'
  fi
fi
"$LSREGISTER" -u "$APP" >/dev/null 2>&1
registered; rc=$?
check "the probe app is not registered after the test (the dump succeeded), and never ran" eval '[ "$rc" -eq 1 ] && [ ! -e "$OUT/app-ran" ]'

cat >"$TMP/pb.js" <<'JS'
ObjC.import('AppKit');
function run(argv) {
  var pb = $.NSPasteboard.pasteboardWithName(argv[0]);
  if (pb.isNil()) return 'no-pasteboard';
  if (argv[1] === 'write') { pb.clearContents; return pb.setStringForType(argv[2], $.NSPasteboardTypeString) ? 'written' : 'refused'; }
  if (argv[1] === 'read') { var s = pb.stringForType($.NSPasteboardTypeString); return 'value:' + (ObjC.unwrap(s) || ''); }
  pb.releaseGlobally; return 'released';
}
JS
pb() { osascript -l JavaScript "$TMP/pb.js" "$PB" "$@" 2>/dev/null; }
base osascript -l JavaScript "$TMP/pb.js" "$PB" write "$TAG-base" >/dev/null 2>&1
if [ "$(pb read)" != "value:$TAG-base" ]; then echo "SKIP a pasteboard cannot be written from an allow-default sandbox here"; else
  got="$(inside osascript -l JavaScript "$TMP/pb.js" "$PB" write "$TAG-inside" 2>/dev/null)"
  check "refused: writing a pasteboard (pbcopy writes the clipboard the same way; the user may paste it into a terminal)" \
    eval '{ [ "$got" = no-pasteboard ] || [ "$got" = refused ]; } && [ "$(pb read)" = "value:$TAG-base" ]'
  pb write "$TAG-outside" >/dev/null
  if [ "$(base osascript -l JavaScript "$TMP/pb.js" "$PB" read 2>/dev/null)" != "value:$TAG-outside" ]; then echo "SKIP a pasteboard cannot be read from an allow-default sandbox here"; else
    check "refused: reading a pasteboard (pbpaste reads the clipboard the same way)" \
      [ "$(inside osascript -l JavaScript "$TMP/pb.js" "$PB" read 2>/dev/null)" = no-pasteboard ]
  fi
fi

sleep 30 & victim=$!; pids+=("$victim")
if ! base kill -0 "$victim" 2>/dev/null; then echo "SKIP an allow-default sandbox cannot signal a process here"; else
  inside kill -TERM "$victim" >/dev/null 2>&1; rc=$?
  sleep 0.3
  check "refused: a signal to a process outside the sandbox (the supervising agent, ds-worker)" eval '[ "$rc" -ne 0 ] && kill -0 "$victim"'
fi

if ! base python3 -c 'import os; os.close(os.open("/dev/ptmx", os.O_RDWR | os.O_NOCTTY))' 2>/dev/null; then
  echo "SKIP /dev/ptmx cannot be opened in an allow-default sandbox here"
else
  got_ptmx="$(inside python3 -c 'import os
try:
    os.close(os.open("/dev/ptmx", os.O_RDWR | os.O_NOCTTY)); print("opened")
except OSError as e:
    print("refused", e.errno)' 2>/dev/null)"
  check "refused: opening /dev/ptmx inside the worker sandbox" [ "$got_ptmx" = "refused 1" ]
fi
check "allowed: binding localhost TCP socket inside the worker sandbox" \
  [ "$(inside python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); s.close(); print("bound")' 2>/dev/null)" = bound ]
finish
