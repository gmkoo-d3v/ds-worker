#!/usr/bin/env bash
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
if [ "$(uname -s)" = "Darwin" ]; then ps -axo pid=; else ps -e -o pid=; fi >/dev/null 2>&1 || { echo "SKIP ps cannot run here (inside another sandbox?): what the watchdog finds is not tested"; exit 0; }
TOKEN="dsfix$$r$RANDOM$RANDOM"
export TMP TOKEN LIB="$SKILL/lib"
mine() { case "$(ps -o command= -p "$1" 2>/dev/null)" in *"$TOKEN"*|*"$TMP/"*) return 0 ;; esac; return 1; }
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
sleep 60;
PL
fixture snapshot <<'PL'
$SIG{TERM} = "IGNORE";
if (fork == 0) { if (fork == 0) { require POSIX; POSIX::setsid(); rec("snap"); hold(); } pause(2); exit 0; }
sleep 60;
PL
fixture ignore <<'PL'
$SIG{TERM} = "IGNORE";
if (fork == 0) { setpgrp(0, 0); $SIG{TERM} = "DEFAULT"; rec("$ENV{NAME}-own"); hold(); }
rec("$ENV{NAME}-leader");
sleep 60;
PL
fixture plain <<'PL'
pause($ENV{PAUSE} || 1);
PL
fixture lost <<'PL'
sleep 60;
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
  const read = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  const state = (read.stdout ?? "").trim();
  if (read.status === 1 && state === "") return false;
  if (read.status !== 0 || state === "") throw new Error(`cannot tell whether ${pid} runs`);
  return !state.startsWith("Z");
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
  wait "$pid"; echo "$?" >"$TMP/$1.rc"
  kill "$guard" 2>/dev/null; wait "$guard" 2>/dev/null
}
expect() {
  local name="$1" what="$2" last rc
  last="$(tail -n 1 "$TMP/$name.out" 2>/dev/null)"; rc="$(cat "$TMP/$name.rc" 2>/dev/null)"
  if [ "$last" = ok ] && [ "$rc" = 0 ]; then check "$what" true; else check "$what" false; echo "    exit $rc: $last"; sed "s/^/    /" "$TMP/$name.err" | head -5; fi
}

case_js table <<'JS'
import { LIB, report } from "./h.mjs";
const { targets } = await import(`${LIB}/process-sweep.mjs`);
const row = (pid, ppid, pgid, sid, started, state = "S") => ({ pid, ppid, pgid, sid, state, started });
const L = 100;
const me = (ppid, pgid, sid) => row(process.pid, ppid, pgid, sid, "me");
const others = [
  row(1, 0, 1, 1, "boot"), row(101, 1, 101, L, "t1"), row(102, 101, 102, 102, "t2"), row(103, 1, 103, 103, "t3"),
  row(104, 1, 104, 104, "reused"), row(105, 104, 105, 104, "t5"), row(106, 1, 106, L, "t6", "Z"), row(107, 1, L, 107, "t7"),
  row(108, 1, 108, 7, "t8"), row(110, 1, 110, 1, "t10"), row(111, 1, 111, 0, "t11"), row(112, 1, 112, -1, "t12"), row(113, 1, 113, 113, ""),
];
const rows = [me(101, 7, 7), ...others];
const snapshot = new Map([[103, "t3"], [104, "first"], [113, ""]]);
const got = (r, leader, snap) => JSON.stringify(targets(r, leader, snap).sort((a, b) => a - b));
const expect = (what, value, want) => (value === want ? "" : `${what}: ${value}, not ${want}`);
report([
  expect("session, group, descendants, a snapshot pid that is the same process", got(rows, L, snapshot), "[101,102,103,107]"),
  expect("the leader's pid in use by a later process", got([...rows, row(L, 1, L, L, "later")], L, new Map([...snapshot, [L, "early"]])), "[103]"),
  expect("the leader's pid with an unknown start time", got([...rows, row(L, 1, L, L, "")], L, new Map([...snapshot, [L, "early"]])), "[103]"),
  expect("the leader's start time unknown both before and now", got([...rows, row(L, 1, L, L, "")], L, new Map([...snapshot, [L, ""]])), "[103]"),
  expect("a leader equal to the caller's session", got([me(1, 7, L), ...others], L, snapshot), "[]"),
  expect("a leader equal to the caller's group", got([me(1, L, 7), ...others], L, snapshot), "[]"),
  expect("no row for the caller: no matching by session", got(others, L, snapshot), "[103,107]"),
  expect("the caller's session unknown: no matching by session", got([me(1, 7, -1), ...others], L, snapshot), "[103,107]"),
  ...[0, 1, -3, 2.5, Number.NaN, process.pid].map((leader) => expect(`a leader of ${leader}`, got(rows, leader, snapshot), "[]")),
]);
JS
expect table "the sweep's targets: the leader's session and group and what descends from them, a snapshot pid only while its start time matches; never a reused or unknown pid, a zombie, the caller, or a leader that is 0, 1, not an integer, or the caller's own pid, group or session; no session matching when the caller's session is unknown"

case_js parse <<'JS'
import { LIB, report } from "./h.mjs";
const { parseTable } = await import(`${LIB}/process-sweep.mjs`);
const T1 = "Mon Dec  8 01:21:33 2026";
const partial = parseTable([`10 1 10 10 S ${T1}`, "garbage", `11 1 11 -1 S ${T1}`, "12 1 12 12 S yesterday", ""].join("\n"));
const clean = parseTable([`10 1 10 10 Ss ${T1}`, `11 10 11 10 S ${T1}`].join("\n"));
const only = (extra) => parseTable([`10 1 10 10 S ${T1}`, extra].join("\n"))?.degraded === true;
const shape = (t) => JSON.stringify(t?.rows.map((r) => [r.pid, r.sid, r.started]));
report([
  partial?.degraded === true ? "" : "a listing with a malformed line, an unknown session and a bad start time is not marked partial",
  shape(partial) === JSON.stringify([[10, 10, T1], [11, -1, T1], [12, 12, ""]]) ? "" : `rows: ${shape(partial)}`,
  clean?.degraded === false ? "" : "a clean listing is marked partial",
  only("garbage") ? "" : "a malformed line alone does not mark it partial",
  only(`11 1 11 -1 S ${T1}`) ? "" : "an unknown session alone does not mark it partial",
  only("12 1 12 12 S yesterday") ? "" : "a start time that cannot be read alone does not mark it partial",
]);
JS
expect parse "a listing with a malformed line, a failed session lookup or a start time that cannot be read is marked partial, and those fields are unknown"

cat >"$TMP/fake.mjs" <<'JS'
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const real = cp.spawnSync;
export const T1 = "Mon Dec  8 01:21:33 2026";
export const line = (pid, ppid, pgid, sid, started = T1) => `${pid} ${ppid} ${pgid} ${sid} S ${started}`;
export const sent = [];
export const errors = [];
export function fake(listings) {
  let calls = 0;
  cp.spawnSync = function (file, args, ...rest) {
    const listing = (file === "perl" && args?.[0] === "-e") || (file === "ps" && (args?.[0] === "-axo" || args?.[0] === "-e"));
    if (!listing) return real.call(this, file, args, ...rest);
    const next = listings[Math.min(calls, listings.length - 1)];
    calls += 1;
    const limit = rest[0]?.timeout ?? Infinity;
    if (next.wait) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(next.wait, limit));
    if ((next.wait ?? 0) > limit) return { status: null, error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) };
    return { status: 0, stdout: `${next.lines.join("\n")}\n` };
  };
  syncBuiltinESMExports();
  process.kill = (pid, signal) => { sent.push(`${pid}:${signal}`); return true; };
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => { errors.push(String(chunk)); return write(chunk, ...rest); };
}
JS

case_js slow <<'JS'
import { LIB, report } from "./h.mjs";
import { errors, fake, line, sent } from "./fake.mjs";
const me = process.pid;
fake([{ wait: 2100, lines: [line(me, 1, 7, 7), line(4243, 4242, 4243, 4242)] }, { lines: [line(me, 1, 7, 7)] }]);
const { sweep } = await import(`${LIB}/process-sweep.mjs`);
await sweep(4242, new Map(), false);
report([sent.includes("4243:SIGKILL") ? "" : `no SIGKILL for the child after a first listing slower than the 2 s budget: ${sent.join(",") || "nothing sent"}`,
  errors.some((text) => text.includes("could not confirm that these stopped")) ? "" : "it did not say that it could not confirm the kill"]);
JS
expect slow "a first listing slower than the 2 s budget still gets one kill pass over what it found (no real signal: recorded)"

case_js budget <<'JS'
import { LIB, report } from "./h.mjs";
import { errors, fake, line } from "./fake.mjs";
const me = process.pid;
const found = [line(me, 1, 7, 7), line(4343, 4342, 4343, 4342)];
fake([{ lines: found }, { wait: 4000, lines: found }]);
const { sweep } = await import(`${LIB}/process-sweep.mjs`);
const t0 = performance.now();
await sweep(4342, new Map(), false);
const s = (performance.now() - t0) / 1000;
report([s < 3 ? "" : `took ${s.toFixed(1)}s`, errors.some((text) => text.includes("could not confirm")) ? "" : "it did not say what it could not confirm"]);
JS
expect budget "a later listing is bounded by what is left of the 2 s budget, and what could not be confirmed stopped is named"

case_js partial <<'JS'
import { LIB, report } from "./h.mjs";
import { errors, fake, line } from "./fake.mjs";
const me = process.pid;
fake([{ lines: [line(me, 1, 7, 7), "garbage", line(5001, 1, 5001, -1), line(5002, 1, 5002, 5002, "")] }]);
const { sweep } = await import(`${LIB}/process-sweep.mjs`);
await sweep(4242, new Map(), false);
await sweep(4242, new Map(), false);
const n = errors.filter((text) => text.includes("could not be identified")).length;
report([n === 1 ? "" : `${n} warnings about processes that could not be identified, not 1`]);
JS
expect partial "a partial listing is said once, not taken silently as complete"

case_js guard <<'JS'
import { spawnSync } from "node:child_process";
import { LIB, report } from "./h.mjs";
const group = Number(spawnSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).stdout);
const { sweep } = await import(`${LIB}/process-sweep.mjs`);
await sweep(2147483, new Map(), false);
const sent = [];
process.kill = (pid, signal) => { sent.push(`${pid}:${signal}`); return true; };
const path = process.env.PATH;
process.env.PATH = "/nonexistent";
for (const leader of [0, 1, -3, 2.5, process.pid, group]) await sweep(leader, new Map(), true);
process.env.PATH = path;
report([group > 1 ? "" : "the caller's group was not read", sent.length === 0 ? "" : `signals sent where processes cannot be listed: ${sent.join(",")}`]);
JS
expect guard "where processes cannot be listed, no signal goes to a leader of 0, 1, -3 or 2.5, to the caller, or to the caller's own group (recorded, not sent)"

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

case_js selfexit <<'JS'
console.log("ok");
process.exit(3);
JS
case_js reuse_natural <<'JS'
import { LIB, report } from "./h.mjs";
import { fake, line, sent } from "./fake.mjs";
const me = process.pid;
fake([{ lines: [line(me, 1, 7, 7), line(4442, 1, 4442, 4442, "Mon Dec 10 00:00:02 2026"), line(4443, 4442, 4442, 4442, "Mon Dec 10 00:00:02 2026")] }]);
const { sweep } = await import(`${LIB}/process-sweep.mjs`);
await sweep(4442, new Map(), false);
report([sent.length === 0 ? "" : `reused leader pid on natural exit was killed: ${sent.join(",")}`]);
JS
expect reuse_natural "a natural exit whose leader pid is reused does not kill the new process or its children"

case_js reuse_samesecond <<'JS'
import { LIB, report } from "./h.mjs";
import { fake, line, sent } from "./fake.mjs";
const me = process.pid;
const t0 = "Mon Dec 10 00:00:02 2026";
fake([
  { lines: [line(me, 1, 7, 7), line(4542, 1, 4542, 4542, t0), line(4544, 4542, 4544, 4544, t0), line(4543, 1, 9999, 9999, t0)] },
  { lines: [line(me, 1, 7, 7), line(4542, 1, 4542, 4542, t0), line(4544, 4542, 4544, 4544, t0)] },
]);
const { sweep } = await import(`${LIB}/process-sweep.mjs`);
await sweep(4542, new Map([[4542, t0], [4543, t0]]), () => false);
report([sent.includes("4543:SIGKILL") && !sent.includes("4542:SIGKILL") && !sent.includes("4544:SIGKILL") ? "" : `unexpected kills: ${sent.join(",")}`]);
JS
expect reuse_samesecond "a forced snapshot whose leader pid is reused within the same second keeps known children targeted without killing the recycled leader"

case_js reuse_midsweep <<'JS'
import { LIB, report } from "./h.mjs";
import { fake, line, sent } from "./fake.mjs";
const me = process.pid;
const t0 = "Mon Dec 10 00:00:02 2026";
let alive = true;
fake([
  { lines: [line(me, 1, 7, 7), line(4642, me, 4642, 4642, t0), line(4643, 4642, 4642, 4642, t0)] },
  { lines: [line(me, 1, 7, 7), line(4642, 1, 4642, 4642, t0), line(4644, 4642, 4642, 4642, t0)] },
  { lines: [line(me, 1, 7, 7), line(4642, 1, 4642, 4642, t0), line(4644, 4642, 4642, 4642, t0)] },
]);
const { sweep } = await import(`${LIB}/process-sweep.mjs`);
const origKill = process.kill;
process.kill = (pid, sig) => { alive = false; return origKill(pid, sig); };
await sweep(4642, new Map(), () => alive);
report([sent.includes("4643:SIGKILL") && !sent.includes("4644:SIGKILL") && sent.filter((s) => s.startsWith("4642:")).length === 1 ? "" : `bad kills: ${sent.join(",")}`]);
JS
expect reuse_midsweep "a leader that dies between sweep rounds and has its pid reused is not killed in later rounds"

case_js group_term <<'JS'
import { existsSync } from "node:fs";
import { LIB, T, report } from "./h.mjs";
const { runWithWatchdog } = await import(`${LIB}/process-watchdog.mjs`);
const out = `${T}/gterm.out`, err = `${T}/gterm.err`, flag = `${T}/gterm.flag`;
const ac = new AbortController();
setTimeout(() => ac.abort(), 400);
const r = await runWithWatchdog(["bash", "-c", `trap "" TERM; node -e 'const fs=require("fs"); process.on("SIGTERM", ()=>{ fs.writeFileSync("${flag}","1"); process.exit(0); }); setInterval(()=>{}, 1000);'`],
  { cwd: T, stdout: out, stderr: err }, { idle: 0, max: 10, progress: 0 }, ac.signal);
report([r.code === 130 && existsSync(flag) ? "" : `code=${r.code} flag=${existsSync(flag)}`]);
JS
expect group_term "SIGTERM reaches foreground children in the step's process group before SIGKILL"

case_js stdin_err <<'JS'
import { readFileSync } from "node:fs";
import { LIB, T, report } from "./h.mjs";
const { runWithWatchdog } = await import(`${LIB}/process-watchdog.mjs`);
const out = `${T}/serr.out`, err = `${T}/serr.err`;
const r = await runWithWatchdog(["/bin/sh", "-c", "sleep 0.4"], { cwd: T, stdout: out, stderr: err, input: "hello" }, { idle: 0, max: 5, progress: 0 }, new AbortController().signal);
report([r.code === 0 ? "" : `expected 0 on normal stdin, got ${r.code}`]);
JS
expect stdin_err "stdin write works cleanly when child ignores stdin"

out="$(expect selfexit "self-test")"
check "the harness fails a driver that prints ok but exits 3" grep -q '^FAIL' <<<"$out"
case_js selflive <<'JS'
import { writeFileSync } from "node:fs";
import { T, gone, report } from "./h.mjs";
writeFileSync(`${T}/pid.selflive`, String(process.pid));
process.env.PATH = "/nonexistent";
report([await gone("selflive")]);
JS
out="$(expect selflive "self-test")"
check "the harness fails when it cannot read whether a process runs, and says so" eval 'grep -q "^FAIL" <<<"$out" && grep -q "cannot tell whether" <<<"$out"'
finish
