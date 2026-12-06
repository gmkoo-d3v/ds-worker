import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { heading, outcomeOf, reportComplete } from "../../../src/outcome.mts";
import type { Reason, RunState } from "../../../src/outcome.mts";

const D12: Array<[string, number, (r: RunState) => boolean]> = [
  ["UNRESTRICTED_AGENT", 3, (r) => r.givenUp === "unrestricted"],
  ["SANDBOX_NOT_APPLIED", 3, (r) => r.givenUp === "sandbox"],
  ["IDLE_TIMEOUT", 124, (r) => r.givenUp === "idle"],
  ["MAX_RUNTIME", 124, (r) => r.givenUp === "max-runtime"],
  ["INTERRUPTED", 130, (r) => r.givenUp === "interrupted"],
  ["FAILED", 1, (r) => r.code !== 0 || r.captureFailed],
  ["VERIFY_FAILED", 5, (r) => r.verifyRc !== null && r.verifyRc !== 0],
  ["FINAL_ARTIFACT_MISSING", 4, (r) => !r.reportComplete || r.errors !== 0],
  ["CLEAN_RESULT", 0, () => true],
];

function* everyState(): Generator<RunState> {
  const reasons: Reason[] = ["", "idle", "max-runtime", "interrupted", "unrestricted", "sandbox"];
  for (const givenUp of reasons) for (const code of [0, 1, 7]) for (const captureFailed of [false, true])
    for (const verifyRc of [null, 0, 1]) for (const reportComplete of [false, true]) for (const errors of [0, 1])
      yield { givenUp, code, captureFailed, verifyRc, reportComplete, errors };
}

test("D12: the outcome is the first condition that holds, in the documented order (every state)", () => {
  let states = 0;
  for (const state of everyState()) {
    states += 1;
    const [outcome, exit] = D12.find(([, , holds]) => holds(state)) ?? ["", -1];
    assert.deepEqual(outcomeOf(state), { outcome, exit }, JSON.stringify(state));
  }
  assert.equal(states, 432);
});

test("D12: exit 0 only when nothing went wrong", () => {
  for (const state of everyState()) {
    const clean = state.givenUp === "" && state.code === 0 && !state.captureFailed && (state.verifyRc ?? 0) === 0 && state.reportComplete && state.errors === 0;
    assert.equal(outcomeOf(state).exit === 0, clean, JSON.stringify(state));
  }
});

const H = ["### STATUS", "### CHANGES"];
const piece = fc.constantFrom("### STATUS", "### CHANGES", "### STATUSX", "x ### STATUS", " ", "\t", "\r", "\n", "\n\n", "text", "#", "### ", "STATUS");
const text = fc.array(piece, { maxLength: 14 }).map((parts) => parts.join(""));

test("a heading counts exactly when one whole line, blanks around it aside, is that heading", () => {
  const oracle = (t: string): boolean =>
    H.every((h) => t.split("\n").some((line) => line.replace(/^[ \t]*/, "").replace(/[ \t\r]*$/, "") === h));
  fc.assert(fc.property(text, (t) => reportComplete(H.map(heading), t) === oracle(t)), { numRuns: 50000 });
});

test("heading() escapes every regular-expression character", () => {
  const name = fc.string({ minLength: 1, maxLength: 10 }).filter((s) => !/[\n\r \t]/.test(s));
  fc.assert(fc.property(name, (h) => reportComplete([heading(h)], `\n${h}\n`) && !reportComplete([heading(h)], `\n${h}z\n`)), { numRuns: 20000 });
  for (const h of ["### A.B", "### a.b.c", "### (x)", "### a+b", "### [1]", "### $x^", "### a|b", "### a\\b", "### a{2}", "### a?*"]) {
    assert.equal(reportComplete([heading(h)], `\n${h}\n`), true, h);
    const meta = [...h].findIndex((c) => ".()+[]$^|\\{}?*".includes(c));
    const swapped = `${h.slice(0, meta)}x${h.slice(meta + 1)}`;
    assert.equal(reportComplete([heading(h)], `\n${swapped}\n`), false, `${h} must not match ${swapped}`);
  }
});
