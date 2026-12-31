import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import fc from "fast-check";
import { finalSweep, parseTable, targets, selectWin32Candidates, type WinRow } from "../../../src/platform/process-sweep.mts";
import type { Row, Snapshot } from "../../../src/platform/process-sweep.mts";

const RUNS_2000 = { numRuns: 2000 };
const RUNS_1500 = { numRuns: 1500 };

const TS_A = "Thu Dec 10 10:00:00 2026";
const TS_B = "Thu Dec 10 10:05:00 2026";

test("final sweep refuses dropped rows but tolerates an unknown session on another UID", { skip: process.platform === "win32" }, (t) => {
  let stdout = `42 1 42 -1 S ${TS_A}\n  \n`;
  const leaders = new Set([100, 200]);
  const spawn = t.mock.method(cp, "spawnSync", () => ({ status: 0, stdout }));
  syncBuiltinESMExports();
  try {
    assert.equal(parseTable(stdout)?.degraded, true);
    assert.equal(parseTable(stdout)?.malformed, false);
    assert.deepEqual(finalSweep(leaders), { ok: true, survivors: [] });
    stdout += "?\n";
    assert.equal(parseTable(stdout)?.malformed, true);
    assert.deepEqual(finalSweep(leaders), { ok: false, survivors: [100, 200] });
  } finally {
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
});

test("property: targets never includes self, pid<=1, or zombies, and returns empty for invalid/own leaders", () => {
  const rowArb = fc.record({
    pid: fc.integer({ min: 1, max: 40 }),
    ppid: fc.integer({ min: 0, max: 40 }),
    pgid: fc.integer({ min: 1, max: 40 }),
    sid: fc.integer({ min: 1, max: 40 }),
    state: fc.constantFrom("S", "R", "Z", "Z+", "T"),
    started: fc.constantFrom(TS_A, TS_B, ""),
  });

  fc.assert(
    fc.property(
      fc.array(rowArb, { minLength: 1, maxLength: 25 }),
      fc.integer({ min: -2, max: 40 }),
      fc.boolean(),
      fc.integer({ min: 1, max: 40 }),
      fc.integer({ min: 1, max: 40 }),
      (rawRows, leader, leaderReused, selfPgid, selfSid) => {
        const byPid = new Map<number, Row>();
        for (const r of rawRows) {
          if (r.pid !== process.pid) byPid.set(r.pid, r);
        }
        byPid.set(process.pid, { pid: process.pid, ppid: 1, pgid: selfPgid, sid: selfSid, state: "S", started: TS_A });
        const rows = [...byPid.values()];
        const snap: Snapshot = new Map();
        for (const r of rows) {
          if (r.pid % 3 === 0) snap.set(r.pid, TS_A);
        }

        const out = targets(rows, leader, snap, leaderReused);
        if (leader <= 1 || leader === process.pid || leader === selfPgid || leader === selfSid) {
          assert.deepEqual(out, []);
        }
        for (const pid of out) {
          assert.ok(pid > 1);
          assert.notEqual(pid, process.pid);
          const row = byPid.get(pid);
          assert.ok(row !== undefined);
          assert.equal(row!.state.startsWith("Z"), false);
        }
      },
    ),
    RUNS_2000,
  );
});

test("property: PID reuse spares unrelated processes sharing reused leader pgid/sid while catching snapshot survivors", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 100, max: 200 }),
      fc.integer({ min: 201, max: 300 }),
      fc.integer({ min: 301, max: 400 }),
      fc.integer({ min: 401, max: 500 }),
      fc.boolean(),
      (leader, unrelated, survivor, grandchild, explicitReused) => {
        const selfPgid = 99999;
        const selfSid = 99998;
        const rows: Row[] = [
          { pid: process.pid, ppid: 1, pgid: selfPgid, sid: selfSid, state: "S", started: TS_A },
          { pid: leader, ppid: 1, pgid: leader, sid: leader, state: "S", started: TS_B },
          { pid: unrelated, ppid: 1, pgid: leader, sid: leader, state: "S", started: TS_B },
          { pid: survivor, ppid: 1, pgid: 7000, sid: 7000, state: "S", started: TS_A },
          { pid: grandchild, ppid: survivor, pgid: 7000, sid: 7000, state: "S", started: TS_B },
        ];
        const snap: Snapshot = new Map([
          [leader, TS_A],
          [survivor, TS_A],
        ]);
        const out = targets(rows, leader, snap, explicitReused);
        assert.equal(out.includes(leader), false);
        assert.equal(out.includes(unrelated), false);
        assert.equal(out.includes(survivor), true);
        assert.equal(out.includes(grandchild), true);
      },
    ),
    RUNS_1500,
  );
});

test("Kimi F4: targets catches setsid descendants across exited leader or exited snapshot ancestors without breaking PID reuse", () => {
  const selfPgid = 99999;
  const selfSid = 99998;
  const selfRow: Row = { pid: process.pid, ppid: 1, pgid: selfPgid, sid: selfSid, state: "S", started: TS_A };

  // 1. Leader already exited (not in rows, !leaderReused), setsid child still has ppid=leader, plus grandchild in child's new session
  {
    const leader = 200;
    const rows: Row[] = [
      selfRow,
      { pid: 210, ppid: leader, pgid: 210, sid: 210, state: "S", started: TS_A },
      { pid: 211, ppid: 210, pgid: 210, sid: 210, state: "S", started: TS_A },
      { pid: 212, ppid: 1, pgid: 210, sid: 210, state: "S", started: TS_A },
      { pid: 300, ppid: 1, pgid: 300, sid: 300, state: "S", started: TS_A },
    ];
    const out = targets(rows, leader, new Map(), false).sort((a, b) => a - b);
    assert.deepEqual(out, [210, 211, 212]);
  }

  // 2. Intermediate setsid parent was in snapshot and exited; orphan grandchild in its session/group or pointing to its ppid is caught
  {
    const leader = 200;
    const mid = 220;
    const snap: Snapshot = new Map([
      [leader, TS_A],
      [mid, TS_A],
    ]);
    const rows: Row[] = [
      selfRow,
      { pid: 221, ppid: mid, pgid: 221, sid: 221, state: "S", started: TS_B },
      { pid: 222, ppid: 1, pgid: mid, sid: mid, state: "S", started: TS_B },
      { pid: 223, ppid: 222, pgid: 223, sid: 223, state: "S", started: TS_B },
      { pid: 400, ppid: 1, pgid: 400, sid: 400, state: "S", started: TS_A },
    ];
    const out = targets(rows, leader, snap, false).sort((a, b) => a - b);
    assert.deepEqual(out, [221, 222, 223]);
  }

  // 3. Reused snapshot PID (present in rows with different start time) and its children are NOT targeted
  {
    const leader = 200;
    const reusedMid = 220;
    const snap: Snapshot = new Map([
      [leader, TS_A],
      [reusedMid, TS_A],
    ]);
    const rows: Row[] = [
      selfRow,
      { pid: leader, ppid: 1, pgid: leader, sid: leader, state: "S", started: TS_B },
      { pid: 201, ppid: leader, pgid: leader, sid: leader, state: "S", started: TS_B },
      { pid: reusedMid, ppid: 1, pgid: reusedMid, sid: reusedMid, state: "S", started: TS_B },
      { pid: 221, ppid: reusedMid, pgid: reusedMid, sid: reusedMid, state: "S", started: TS_B },
    ];
    const out = targets(rows, leader, snap, true);
    assert.deepEqual(out, []);
  }
});

test("Win32: 2000 shuffled trees admit none of 400000 stale host rows", () => {
  let seed = 0x51a1e;
  const random = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n);
  const row = (pid: number, ppid: number, ms: number): WinRow => ({
    pid, ppid, ft: String(116444736000000000n + BigInt(ms) * 10000n),
  });
  let admitted = 0;
  for (let run = 0; run < 2000; run++) {
    const owned = [row(600, 999999, 10000)];
    const count = 3 + random(18);
    for (let i = 1; i < count; i++) owned.push(row(600 + i, 600 + random(i), 10000 + i));
    const rows = [...owned, row(10000, 600 + random(count), 1000), row(888, 1, 13000)];
    for (let i = 1; i < 200; i++) rows.push(row(10000 + i, 10000 + random(i), 1000 + i));
    const evidence = { floorMs: 10000, self: 999999, live: new Map([[600, owned[0]!.ft!]]) };
    const expected = owned.map(r => r.pid);
    assert.deepEqual(selectWin32Candidates(rows, evidence).candidates, expected);
    for (let i = rows.length - 1; i > 0; i--) {
      const j = random(i + 1);
      [rows[i], rows[j]] = [rows[j]!, rows[i]!];
    }
    const { candidates } = selectWin32Candidates(rows, evidence);
    admitted += candidates.filter(pid => pid >= 10000).length;
    assert.deepEqual(candidates, expected);
  }
  assert.equal(admitted, 0);
});
