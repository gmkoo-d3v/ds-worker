import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { waitAndSweep } from "../../src/hands/hands-process.mts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { classifyObservation, creationTime, verifyReceipt } from "../../src/platform/win32-job.mts";
import { observeWin32Leaders, parseWin32Table, selectWin32Candidates, type WinRow } from "../../src/platform/process-sweep.mts";
import { checkLaunches, registerLaunch } from "../../src/hands/hands-command.mts";
import { trustedRunnerFiles } from "../../src/hands/hands-env.mts";
import { validateWorkerResultV2 } from "../../src/outcome/outcome.mts";

const ft = (ms: number, ticks = 0) => String(116444736000000000n + BigInt(ms) * 10000n + BigInt(ticks));
const row = (pid: number, ppid: number, ms: number): WinRow => ({ pid, ppid, ft: ft(ms) });
const w = row(600, 999999, 10000);
const b = row(610, 600, 10010);
const g = row(620, 610, 10020);
const tree = [w, b, g];
const proof = { floorMs: 10000, self: 999999, live: new Map([[600, ft(10000)]]) };

test("Windows observations never bridge gaps, suppress replacements, and reject older children", () => {
  const history = new Map(tree.map(r => [r.pid, r.ft!]));
  for (const [index, item] of tree.entries()) {
    const earlier = tree.slice(0, index).map(r => r.pid);
    const missing = tree.filter(r => r !== item);
    const host = Array.from({ length: 200 }, (_, i) => row(10000 + i, i ? 10000 : item.pid, 1000 + i));
    const contaminated = new Map([...history, ...host.map(r => [r.pid, r.ft!] as const)]);
    for (const n of [191, 200]) {
      const rows = host.slice(0, n);
      assert.deepEqual(selectWin32Candidates([...tree, ...rows], { ...proof, history: contaminated }).candidates, [600, 610, 620]);
      assert.deepEqual(selectWin32Candidates([...missing, ...rows], { ...proof, history: contaminated }).candidates, earlier);
    }
    const recycled = [...missing, row(item.pid, item.ppid, 15000), row(630, item.pid, 15001)];
    assert.deepEqual(selectWin32Candidates(recycled, { ...proof, history }).candidates, earlier);
    assert.deepEqual(selectWin32Candidates(tree, { ...proof, suppressed: new Set([item.pid]) }).candidates, earlier);
  }
  assert.deepEqual(selectWin32Candidates([w, g], { ...proof, live: new Map([...proof.live, [620, ft(10020)]]) }).candidates, [600, 620]);
  assert.deepEqual(selectWin32Candidates([b, g], proof).candidates, []);
  for (const stamp of [null, "", ft(10005), ft(10010, 9)]) {
    const selection = selectWin32Candidates([w, b, { ...g, ft: stamp }, row(630, 620, 10030)], proof);
    assert.equal(selection.uncertain, true);
    assert.deepEqual(selection.candidates, [600, 610]);
  }
  assert.deepEqual(selectWin32Candidates([w, b, { ...g, ft: ft(10010, 10) }], proof).candidates, [600, 610, 620]);
  assert.deepEqual(selectWin32Candidates([w, b, b, g], proof).candidates, [600]);
  assert.deepEqual(selectWin32Candidates([w, row(999999, 600, 10020), row(0, 600, 10020), row(1, 600, 10020)], proof).candidates, [600]);
  assert.deepEqual(selectWin32Candidates([{ ...w, ppid: 620 }, b, g], proof).candidates, [600, 610, 620]);
  for (const delta of [32, 33]) {
    assert.equal(selectWin32Candidates(tree, { ...proof, floorMs: 10000 + delta }).candidates.length, delta === 32 ? 3 : 0);
  }
});

test("CIM microseconds, FILETIME limits, DST ambiguity, raw offsets and table failures", () => {
  const cim = creationTime("134432014265808480")!;
  assert.equal(cim.ms, 1798727826580);
  assert.equal(cim.us, creationTime("134432014265808482")!.us);
  for (const value of [null, 0, "", "0", -1, 1.3, "1.3", 134432014265808482, "2650467744000000000",
    "20261231233706.580848+540", "20261231233706.580848-540", "20261231233706.******+***",
    "11/01/2026 01:30:00", "2026-11-01T01:30:00", "2026-12-31T23:37:06.5808480+09:00"]) {
    assert.equal(creationTime(value), null);
  }
  for (const text of ["", "[]", "{}", "null", "[{", "false"]) assert.equal(parseWin32Table(text).status, "list-failed");
  for (const invalid of [null, { ...b, ppid: -1 }, { ...b, ppid: 610 }, { ...b, ppid: 2.1 }, b]) {
    assert.equal(parseWin32Table(JSON.stringify([w, b, invalid])).status, "partial");
  }
  const parsed = parseWin32Table(JSON.stringify([w, { ...b, ft: null }, g]));
  assert.equal(selectWin32Candidates(parsed.rows, proof).uncertain, true);
});

test("legacy inspection reports only uncertain request IDs", () => {
  const pid = process.pid + 4;
  const inspect = (hint: string, live = true) => observeWin32Leaders(new Set([pid]), new Map([[pid, hint]]),
    [{ pid: live ? pid : pid + 1, ppid: live ? 1 : pid, started: "10000" }]);
  for (const hint of ["", "exact:10000", "floor:10030", "floor:1:0", "10000", "1000e1", "exact:1:2:3"]) {
    assert.deepEqual(inspect(hint).survivors, [pid]);
  }
  for (const hint of ["1000", "exact:1000", "floor:100:500"]) assert.ok(inspect(hint).ok);
  assert.deepEqual(inspect("floor:10000", false).survivors, [pid]);
  assert.equal(inspect("floor:1:10", false).ok, true);
});

const empty = { rootSignaled: true, accountingOk: true, active: 0, listComplete: true, assignedCount: 0, returnedCount: 0, elapsedMs: 0 };

test("W1 uses a single 5s monotonic budget including observation cost and the final sample", () => {
  const poll = (observe: (ms: number) => Partial<typeof empty>) => {
    let samples = 0;
    for (let ms = 0; ; ms += 25) {
      samples++;
      const reason = classifyObservation({ ...empty, elapsedMs: ms, ...observe(ms) });
      if (ms >= 5000 || reason === "confirmed-empty" || reason === "deadline-unconfirmed") return { samples, reason };
    }
  };
  for (const time of [0, 2350, 5000]) {
    assert.deepEqual(poll(ms => ms < time ? { active: 1 } : {}), { samples: 1 + time / 25, reason: "confirmed-empty" });
  }
  for (const bad of [{ accountingOk: false }, { listComplete: false }, { assignedCount: 2, returnedCount: 1 }]) {
    assert.equal(poll(() => bad).reason, "query-failed");
    assert.equal(poll(ms => ms === 0 ? bad : {}).samples, 2);
    assert.equal(poll(ms => ms < 5000 ? { active: 1 } : bad).reason, "query-failed");
  }
  for (const active of [{ rootSignaled: false }, { active: 1 }, { assignedCount: 2, returnedCount: 2 }]) {
    assert.equal(poll(() => active).reason, "still-active");
  }
  assert.equal(poll(ms => ms < 5000 ? { active: 1 } : { elapsedMs: 5001 }).reason, "deadline-unconfirmed");
});

const token = "ab".repeat(32);
const receipt = { ...empty, v: 1, token, wrapperPid: 600, wrapperCreatedFt: w.ft, phase: "assigned",
  childPid: 610, childCreatedFt: b.ft, stopReason: "exit", payloadExit: 0, spawnError: 0, terminateOk: true,
  memberIds: [], truncated: false, reason: "confirmed-empty", win32Error: 0 };
const read = (overrides: object, exit: number | null = 0, live = false) =>
  verifyReceipt(Buffer.from(JSON.stringify({ ...receipt, ...overrides })), token, 600, exit, live);

test("receipt must bind wrapper, child, exit and positive empty proof even on cancellation", () => {
  assert.equal(read({}).ok, true);
  assert.equal(verifyReceipt(Buffer.from(JSON.stringify(receipt)), token, 600, 0, false, 13000).ok, false);
  assert.equal(read({ payloadExit: 300 }).code, 300);
  assert.equal(read({ stopReason: "cancel", payloadExit: null }).ok, true);
  for (const exit of [null, 125, 126]) assert.equal(read({}, exit).ok, false);
  assert.equal(read({}, 0, true).ok, false);
  for (const bytes of [Buffer.alloc(0), Buffer.alloc(65537), Buffer.from("{")]) assert.equal(verifyReceipt(bytes, token, 600, 0).ok, false);
  for (const patch of [{ v: 2 }, { token: "cd".repeat(32) }, { wrapperPid: 900 }, { childPid: 600 }, { childCreatedFt: ft(9999) },
    { win32Error: 1 }, { elapsedMs: 5001 }, { rootSignaled: false }, { terminateOk: false }, { stopReason: "cancel" },
    { active: 1 }, { accountingOk: false }, { listComplete: false }, { memberIds: [2] }, { returnedCount: 1 }, { truncated: true },
    { phase: "no-child" }, { spawnError: 5 }, { reason: "operation-failed" }]) assert.equal(read(patch).ok, false);
  const refusal = { phase: "no-child", childPid: 0, childCreatedFt: "0", stopReason: "refused", spawnError: 5,
    payloadExit: null, terminateOk: false, accountingOk: false, listComplete: false, rootSignaled: false, reason: "not-started" };
  assert.equal(read(refusal).ok, true);
  assert.equal(read({ ...refusal, childPid: 610 }).ok, false);
  assert.deepEqual(read({ reason: "still-active", assignedCount: 1, returnedCount: 1, memberIds: [620] }, 125).survivors, [620]);
});

test("a younger success cannot clear an unresolved same-PID launch or permit verify capture", () => {
  const ctx = { leaders: new Set<number>(), leaderStarts: new Map<number, string>() };
  const old = registerLaunch(ctx, 600, 10000);
  const newer = registerLaunch(ctx, 600, 12000);
  old(false, read({}, null));
  newer(true, read({}));
  const check = checkLaunches(ctx.leaders);
  assert.deepEqual(check, { ok: false, survivors: [600] });
  assert.equal(ctx.leaderStarts.get(600), "floor:10000");
  const root = resolve("test-state");
  assert.equal(validateWorkerResultV2({
    schema_version: 2, role: "worker", outcome: "FAILED", execution: "failed", verdict: null, exit: 1, status: "failed",
    sweep_ok: check.ok, survivors: check.survivors, verify: { command: "ok", exit: 0, log: join(root, "worker.verify") },
    verify_changes: null, changed_files: [], patch: join(root, "change.patch"), patch_sha256: "b".repeat(64),
    target: root, errors: ["verify cleanup unconfirmed"], base_tree: "a".repeat(40), work_tree: "a".repeat(40),
  }).ok, true);
});

test("no recursive Windows stop, numeric signals guarded by POSIX dispatch, file runner remains a leaf", () => {
  for (const root of ["src", "skills/worker/lib"]) {
    const ext = root === "src" ? ".mts" : ".mjs";
    const guards = new Map([
      ["platform/process-sweep", /function sweep\([\s\S]*?if \(IS_WIN32\)\s*return\s*\{ ok: false/],
      ["platform/process-watchdog", /function end\([\s\S]*?if \(IS_WIN32\)\s*return\s*\{ ok: false/],
      ["hands/hands-process", /conditionalSweep\([\s\S]*?if \(IS_WIN32\)\s*return\s*\{ ok: false/],
      ["detach/detach-runtime", /function signalDetachedProcess\([\s\S]*?if \(IS_WIN32\)\s*throw/],
      ["mcp/mcp-process", /function signalProcessGroup\([\s\S]*?if \(!IS_WIN32 && pid !== undefined && pid > 1\)/],
    ]);
    for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith(ext)) continue;
      const name = file.slice(0, -4).replaceAll("\\", "/");
      const source = readFileSync(join(root, file), "utf8");
      assert.doesNotMatch(source, /taskkill|killProcessTreeWin32/i);
      const first = source.search(/\bprocess\.kill\((?!process\.pid, r\.signal)/);
      if (first >= 0) {
        assert.ok(guards.has(name), name);
        assert.match(source.slice(0, first), guards.get(name)!, name);
        guards.delete(name);
      }
      if (name === "platform/process-sweep") {
        assert.match(source, /IsAmbiguousTime/);
        assert.match(source, /IsInvalidTime/);
      }
    }
    assert.deepEqual([...guards.keys()], []);
  }
  const files = trustedRunnerFiles("hands-runner");
  assert.equal(files.length, 11);
  for (const file of files) assert.doesNotMatch(readFileSync(file, "utf8"), /child_process|node:cluster|node:worker_threads|\bimport\s*\(|\brequire\s*\(/, relative(process.cwd(), file));
});

test("fake job: deadline, duplicate cancellation and natural exit consume only their own proof", async () => {
  for (const mode of ["deadline", "abort", "natural", "race"] as const) {
    for (const ok of [true, false]) {
      const child = Object.assign(new EventEmitter(), { pid: 600 }) as ChildProcess;
      const cancel = new AbortController();
      const completion = Promise.resolve(read({}, ok ? 0 : null));
      let stops = 0;
      const owner = { child, completion, spawnEpochMs: 10000, stop: (...args: unknown[]) => {
        assert.deepEqual(args, []);
        stops++;
        return completion;
      } };
      const pending = waitAndSweep(child, {
        windows: { kind: "job", owner }, cancel: cancel.signal, forceFullSweep: true,
        streams: [], deadlineMs: mode === "deadline" ? 0 : undefined,
      });
      if (mode === "natural" || mode === "race") child.emit("exit", 0);
      if (mode === "abort" || mode === "race") {
        cancel.abort();
        cancel.abort();
      }
      const result = await pending;
      assert.equal(stops, Number(mode === "deadline" || mode === "abort"));
      assert.equal(result.interrupted, mode === "abort");
      assert.equal(result.timedOut, mode === "deadline");
      assert.equal(result.sweepOk, ok);
      assert.deepEqual(result.survivors, ok ? [] : [600]);
    }
  }
});
