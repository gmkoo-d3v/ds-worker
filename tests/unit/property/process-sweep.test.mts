import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { targets } from "../../../src/process-sweep.mts";
import type { Row, Snapshot } from "../../../src/process-sweep.mts";

const RUNS_2000 = { numRuns: 2000 };
const RUNS_1500 = { numRuns: 1500 };

const TS_A = "Thu Dec 10 10:00:00 2026";
const TS_B = "Thu Dec 10 10:05:00 2026";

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
