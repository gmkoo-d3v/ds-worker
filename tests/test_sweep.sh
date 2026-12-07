#!/usr/bin/env bash
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
ps -axo pid= >/dev/null 2>&1 || { echo "SKIP ps cannot run here (inside another sandbox?): what the watchdog finds is not tested"; exit 0; }
TOKEN="dsfix$$r$RANDOM$RANDOM"
export TMP TOKEN LIB="$SKILL/lib"
mine() { case "$(ps -o command= -p "$1" 2>/dev/null)" in *"$TOKEN"*) return 0 ;; esac; return 1; }
reap() { local f p; for f in "$TMP"/pid.* "$TMP"/churn.pids; do [ -f "$f" ] || continue; for p in $(cat "$f"); do mine "$p" && kill -9 "$p" 2>/dev/null; done; done; }
trap 'reap; chmod -R u+w "$TMP"; rm -rf "$TMP"' EXIT

cat >"$TMP/common.pl" <<'PL'
sub rec { my $n = shift; open my $f, ">", "$ENV{TMP}/.pid.$n"; print $f $$; close $f; rename "$ENV{TMP}/.pid.$n", "$ENV{TMP}/pid.$n"; }
sub hold { exec "/usr/bin/perl", "-e", "sleep 60", $ENV{TOKEN}; }
sub pause { select(undef, undef, undef, shift); }
1;
PL
fixture() { { echo 'require "$ENV{TMP}/common.pl";'; cat; } >"$TMP/$1.pl"; }
fixture natural <<'PL'
if (fork == 0) { setpgrp(0, 0); rec("natural"); hold(); }
pause(0.5);
PL
fixture member <<'PL'
if (fork == 0) { setpgrp(0, 0); if (fork == 0) { require POSIX; POSIX::setsid(); rec("apart"); hold(); } rec("member"); hold(); }
pause(0.5);
PL
fixture daemon <<'PL'
if (fork == 0) { require POSIX; POSIX::setsid(); rec("daemon"); hold(); }
pause(0.5);
PL
fixture grace <<'PL'
$SIG{TERM} = sub { if (fork == 0) { setpgrp(0, 0); rec($ENV{NAME}); hold(); } pause(0.3); exit 0; };
rec("$ENV{NAME}-leader");
sleep 60 while 1;
PL
fixture snapshot <<'PL'
$SIG{TERM} = "IGNORE";
if (fork == 0) { if (fork == 0) { require POSIX; POSIX::setsid(); rec("snap"); hold(); } pause(2); exit 0; }
sleep 60 while 1;
PL
fixture ignore <<'PL'
$SIG{TERM} = "IGNORE";
if (fork == 0) { setpgrp(0, 0); $SIG{TERM} = "DEFAULT"; rec("$ENV{NAME}-own"); hold(); }
rec("$ENV{NAME}-leader");
sleep 60 while 1;
PL
fixture plain <<'PL'
pause($ENV{PAUSE} || 1);
PL
fixture lost <<'PL'
sleep 60 while 1;
PL
fixture churn <<'PL'
if (fork == 0) {
  setpgrp(0, 0);
  for my $i (1 .. 300) { my $p = fork; if ($p == 0) { hold(); } open my $f, ">>", "$ENV{TMP}/churn.pids"; print $f "$p\n"; close $f; pause(0.01); }
  exit 0;
}
pause(0.5);
PL
fixture fallback <<'PL'
if (fork == 0) { rec("fallback"); hold(); }
pause(0.5);
PL

cat >"$TMP/h.mjs" <<'JS'
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
export const T = process.env.TMP;
export const LIB = process.env.LIB;
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const live = (pid) => {
  const state = (spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout ?? "").trim();
  return state !== "" && !state.startsWith("Z");
};
export const exists = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
export const has = (name) => existsSync(join(T, `pid.${name}`));
export const recorded = (name) => (has(name) ? Number(readFileSync(join(T, `pid.${name}`), "utf8")) : 0);
export async function gone(name) {
  const pid = recorded(name);
  if (pid === 0) return `${name} never started`;
  for (let i = 0; i < 30; i += 1) { if (!live(pid)) return ""; await sleep(50); }
  return `${name} (${pid}) is still running`;
}
export async function run(fixture, limits = {}, cancel = new AbortController().signal) {
  const { runWithWatchdog } = await import(join(LIB, "process-watchdog.mjs"));
  const dir = mkdtempSync(join(T, "wd-"));
  const result = await runWithWatchdog(["/usr/bin/perl", join(T, `${fixture}.pl`)],
    { cwd: dir, stdout: join(dir, "out"), stderr: join(dir, "err") }, { idle: 0, max: 30, progress: 0, ...limits }, cancel);
  return result;
}
export const report = (problems) => console.log(problems.filter(Boolean).join("; ") || "ok");
JS

case_js() {
  cat >"$TMP/$1.mjs"
  node "$TMP/$1.mjs" >"$TMP/$1.out" 2>"$TMP/$1.err" & local pid=$!
  perl -e 'sleep 20; kill 9, $ARGV[0]' "$pid" "$TOKEN" & local guard=$!
  wait "$pid"
  kill "$guard" 2>/dev/null; wait "$guard" 2>/dev/null
}
expect() {
  local name="$1" what="$2" last
  last="$(tail -n 1 "$TMP/$name.out" 2>/dev/null)"
  if [ "$last" = ok ]; then check "$what" true; else check "$what" false; [ -z "$last" ] || echo "    $last"; sed "s/^/    /" "$TMP/$name.err" | head -5; fi
}

case_js table <<'JS'
import { LIB, report } from "./h.mjs";
const { targets } = await import(`${LIB}/process-sweep.mjs`);
const row = (pid, ppid, pgid, sid, started, state = "S") => ({ pid, ppid, pgid, sid, state, started });
const L = 100, own = 7;
const rows = [
  row(1, 0, 1, 1, "boot"), row(101, 1, 101, L, "t1"), row(102, 101, 102, 102, "t2"), row(103, 1, 103, 103, "t3"),
  row(104, 1, 104, 104, "reused"), row(105, 104, 105, 104, "t5"), row(106, 1, 106, L, "t6", "Z"), row(107, 1, L, 107, "t7"),
  row(108, 1, 108, own, "t8"), row(process.pid, 1, own, L, "me"), row(110, 1, 110, 1, "t10"), row(111, 1, 111, 0, "t11"),
];
const snapshot = new Map([[103, "t3"], [104, "first"]]);
const got = (r, leader, session, snap) => JSON.stringify(targets(r, leader, session, snap).sort((a, b) => a - b));
const expect = (what, value, want) => (value === want ? "" : `${what}: ${value}, not ${want}`);
report([
  expect("session, group, descendants, a snapshot pid that is the same process", got(rows, L, own, snapshot), "[101,102,103,107]"),
  expect("the leader's pid in use by a later process", got([...rows, row(L, 1, L, L, "later")], L, own, new Map([...snapshot, [L, "early"]])), "[103]"),
  expect("a leader value equal to the caller's own session", got(rows, own, own, new Map()), "[]"),
  expect("a leader value of 0", got(rows, 0, own, new Map()), "[]"),
  expect("a leader value of 1", got(rows, 1, own, new Map()), "[]"),
]);
JS
expect table "the sweep's targets: the leader's session and group and what descends from them; a pid from the snapshot only while it is the same process (start time); never a reused pid, its children, a zombie, the caller, or a session of 0, 1 or the caller's own"

case_js natural <<'JS'
import { gone, report, run } from "./h.mjs";
const r = await run("natural");
report([r.code === 0 ? "" : `code ${r.code}`, await gone("natural")]);
JS
expect natural "an attempt that ends by itself: its child in a process group of its own, whose parent has ended, is gone"

case_js member <<'JS'
import { gone, report, run } from "./h.mjs";
await run("member");
report([await gone("member"), await gone("apart")]);
JS
expect member "an attempt that ends by itself: a child in a group of its own and that child's child in a session of its own are gone"

case_js churn <<'JS'
import { readFileSync } from "node:fs";
import { T, live, report, run, sleep } from "./h.mjs";
await run("churn");
await sleep(300);
const pids = readFileSync(`${T}/churn.pids`, "utf8").split("\n").filter(Boolean).map(Number);
const left = pids.filter(live);
report([pids.length > 0 ? "" : "no child started", left.length === 0 ? "" : `${left.length} of ${pids.length} still running`]);
JS
expect churn "a child that keeps starting children after the step ended: the sweep lists again until none is left"

case_js timeout <<'JS'
import { gone, report, run } from "./h.mjs";
process.env.NAME = "tgrace";
const r = await run("grace", { max: 1 });
report([r.code === 124 && r.givenUp === "max-runtime" ? "" : JSON.stringify(r), await gone("tgrace")]);
JS
expect timeout "a timeout: a child made in a group of its own during the grace, by a leader that then exits, is gone"

case_js signal <<'JS'
import { gone, has, report, run, sleep } from "./h.mjs";
process.env.NAME = "sgrace";
const cancel = new AbortController();
process.on("SIGTERM", () => cancel.abort());
const pending = run("grace", {}, cancel.signal);
for (let i = 0; i < 100 && !has("sgrace-leader"); i += 1) await sleep(50);
process.kill(process.pid, "SIGTERM");
const r = await pending;
report([r.code === 130 && r.givenUp === "interrupted" ? "" : JSON.stringify(r), await gone("sgrace")]);
JS
expect signal "a signal: a child made in a group of its own during the grace, by a leader that then exits, is gone"

case_js snapshot <<'JS'
import { gone, report, run } from "./h.mjs";
await run("snapshot", { max: 1 });
report([await gone("snap")]);
JS
expect snapshot "a timeout: a child in a session of its own whose parent ends during the grace is still found through the snapshot, and is gone"

case_js daemon <<'JS'
import { live, recorded, report, run, sleep } from "./h.mjs";
await run("daemon");
await sleep(500);
const pid = recorded("daemon");
report([pid > 0 && live(pid) ? "" : "the daemon did not start or was stopped"]);
JS
expect daemon "the stated limit: a child that starts a session of its own and whose parent has ended is not found (the test stops it)"

case_js throw <<'JS'
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { exists, gone, has, recorded, report, run } from "./h.mjs";
process.env.NAME = "throw";
const fstat = fs.fstatSync;
let thrown = false;
fs.fstatSync = function (...args) {
  if (!thrown && has("throw-own") && has("throw-leader")) { thrown = true; throw new Error("fixture fstat error"); }
  return fstat.apply(this, args);
};
syncBuiltinESMExports();
let error = "";
try { await run("ignore"); } catch (e) { error = e.message; }
const leader = recorded("throw-leader");
report([error === "fixture fstat error" ? "" : `rejection: ${error || "none"}`,
  leader > 0 && !exists(leader) ? "" : `the leader ${leader} was not reaped when the call ended`, await gone("throw-own")]);
JS
expect throw "an error after the start: the leader, which ignores TERM, is stopped and reaped before the error is passed on, and its child is gone"

case_js throwlist <<'JS'
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { exists, has, recorded, report, run } from "./h.mjs";
process.env.NAME = "tfall";
const fstat = fs.fstatSync;
let thrown = false;
fs.fstatSync = function (...args) {
  if (!thrown && has("tfall-own") && has("tfall-leader")) { thrown = true; process.env.PATH = "/nonexistent"; throw new Error("fixture fstat error"); }
  return fstat.apply(this, args);
};
syncBuiltinESMExports();
const path = process.env.PATH;
let error = "";
try { await run("ignore"); } catch (e) { error = e.message; }
process.env.PATH = path;
const leader = recorded("tfall-leader");
report([error === "fixture fstat error" ? "" : `rejection: ${error || "none"}`, leader > 0 && !exists(leader) ? "" : `the leader ${leader} was not reaped when the call ended`]);
JS
expect throwlist "an error after the start where processes cannot be listed: the leader is still reaped before the error is passed on"

case_js late <<'JS'
import { gone, report, run } from "./h.mjs";
process.env.NAME = "late";
const cancel = new AbortController();
setTimeout(() => cancel.abort(), 1800);
const r = await run("ignore", { max: 1 }, cancel.signal);
report([r.code === 130 && r.givenUp === "interrupted" ? "" : JSON.stringify(r), await gone("late-own")]);
JS
expect late "a signal during a timeout's grace: the end is reported as interrupted (130), not as the timeout"

case_js lost <<'JS'
import { ChildProcess } from "node:child_process";
import { report, run } from "./h.mjs";
const emit = ChildProcess.prototype.emit;
ChildProcess.prototype.emit = function (event, ...args) { return event === "exit" ? false : emit.call(this, event, ...args); };
const t0 = performance.now();
const r = await run("lost", { max: 1 });
const s = (performance.now() - t0) / 1000;
report([r.code === 124 ? "" : `code ${r.code}`, s < 9 ? "" : `took ${s.toFixed(1)}s`]);
JS
expect lost "an end the system never reports: the watchdog gives up waiting after its deadline, within 9 s"
check "and it says so" grep -q "did not report its end" "$TMP/lost.err"

case_js clock <<'JS'
import { report, run } from "./h.mjs";
const real = Date.now;
let offset = 0;
Date.now = () => real() + offset;
setTimeout(() => { offset = 3600e3; }, 400);
process.env.PAUSE = "1.5";
const r = await run("plain", { max: 30 });
report([r.code === 0 && r.givenUp === "" ? "" : JSON.stringify(r)]);
JS
expect clock "the wall clock jumps an hour ahead: the 30 s limit is measured on a monotonic clock and does not end the attempt"

case_js count <<'JS'
import { gone, report, run } from "./h.mjs";
process.env.NAME = "count";
const kill = process.kill;
let groups = 0;
process.kill = function (pid, signal) { if (pid < 0) groups += 1; return kill.call(process, pid, signal); };
const r = await run("ignore", { max: 1 });
report([r.code === 124 ? "" : `code ${r.code}`, groups <= 1 ? "" : `${groups} kills of a whole process group`, await gone("count-own")]);
JS
expect count "a timeout sends at most one kill to a whole process group, and the child is gone"

case_js fallback <<'JS'
import { gone, report, run } from "./h.mjs";
const kill = process.kill;
let groups = 0;
process.kill = function (pid, signal) { if (pid < 0) groups += 1; return kill.call(process, pid, signal); };
const path = process.env.PATH;
process.env.PATH = "/nonexistent";
const r = await run("fallback");
process.env.PATH = path;
report([r.code === 0 ? "" : `code ${r.code}`, groups === 1 ? "" : `${groups} kills of a whole process group, not 1`, await gone("fallback")]);
JS
expect fallback "where processes cannot be listed: one kill of the whole group, and its child is gone"
check "and it says that processes cannot be listed" grep -q "cannot list processes" "$TMP/fallback.err"

mkdir -p "$TMP/bin"
printf '#!/bin/sh\nsleep 0.6\necho "[]"\n' >"$TMP/bin/opencode"; chmod +x "$TMP/bin/opencode"
PATH="$TMP/bin:$PATH" case_js listeners <<'JS'
import { LIB, T, report, run } from "./h.mjs";
const count = () => ["SIGINT", "SIGTERM", "SIGHUP"].map((s) => process.listenerCount(s)).join();
const before = count();
let during = "";
setTimeout(() => { during = count(); }, 400);
process.env.PAUSE = "1";
await run("plain");
const { checkAgent } = await import(`${LIB}/opencode-cli.mjs`);
let checking = "";
setTimeout(() => { checking = count(); }, 300);
await checkAgent("x", T, "read-only", new AbortController().signal);
report([during === before ? "" : `the watchdog changed the signal listeners: ${before} -> ${during}`,
  checking === before ? "" : `the agent check changed them: ${before} -> ${checking || "not measured"}`]);
JS
expect listeners "neither the watchdog nor the agent check adds or removes a signal listener: the caller owns them"
finish
