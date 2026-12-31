import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { exitWithFailOnVerdict, heading, outcomeOf, parseCriticVerdict, parseWorkerVerdict, reportComplete, reportCompleteV2, totalReserveMs } from "../../../src/outcome/outcome.mts";
import type { Reason, RunState } from "../../../src/outcome/outcome.mts";

const D12: Array<[string, number, (r: RunState) => boolean]> = [
  ["UNRESTRICTED_AGENT", 3, (r) => r.givenUp === "unrestricted"],
  ["SANDBOX_NOT_APPLIED", 3, (r) => r.givenUp === "sandbox"],
  ["INTERRUPTED", 130, (r) => r.givenUp === "interrupted"],
  ["IDLE_TIMEOUT", 124, (r) => r.givenUp === "idle"],
  ["MAX_RUNTIME", 124, (r) => r.givenUp === "max-runtime"],
  ["MODEL_PROTOCOL_ERROR", 1, (r) => r.failureKind === "protocol"],
  ["TOKEN_BUDGET_EXCEEDED", 1, (r) => r.failureKind === "budget"],
  ["FAILED", 1, (r) => r.code !== 0 || r.captureFailed || r.sweepFailed === true || r.verifyChangesState === "failed"],
  ["VERIFY_FAILED", 5, (r) => r.verifyRc !== null && r.verifyRc !== 0],
  ["FINAL_ARTIFACT_MISSING", 4, (r) => !r.reportComplete || r.errors !== 0],
  ["VERIFY_DIRTY", 0, (r) => r.verifyDirty === true],
  ["CLEAN_RESULT", 0, () => true],
];

function* everyState(): Generator<RunState> {
  const reasons: Reason[] = ["", "idle", "max-runtime", "interrupted", "unrestricted", "sandbox"];
  for (const givenUp of reasons) for (const code of [0, 1]) for (const captureFailed of [false, true])
    for (const sweepFailed of [false, true]) for (const verifyRc of [null, 0, 1])
      for (const verifyChangesState of [null, "ok", "failed"] as const) for (const verifyDirty of [false, true])
        for (const reportComplete of [false, true]) for (const errors of [0, 1])
          for (const failureKind of ["", "protocol", "budget"] as const)
            yield { givenUp, code, captureFailed, sweepFailed, verifyRc, verifyChangesState, verifyDirty, reportComplete, errors, failureKind };
}

test("D12: the outcome is the first condition that holds, in the documented order (every state)", () => {
  let states = 0;
  for (const state of everyState()) {
    states += 1;
    const [outcome, exit] = D12.find(([, , holds]) => holds(state)) ?? ["", -1];
    assert.deepEqual(outcomeOf(state), { outcome, exit }, JSON.stringify(state));
  }
  assert.equal(states, 10368);
});

test("D12: exit 0 only when nothing went wrong", () => {
  for (const state of everyState()) {
    const clean = state.givenUp === "" && state.failureKind === "" && state.code === 0 && !state.captureFailed && !state.sweepFailed && state.verifyChangesState !== "failed" && (state.verifyRc ?? 0) === 0 && state.reportComplete && state.errors === 0;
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

test("parseWorkerVerdict and parseCriticVerdict parse single clean verdict and ignore fences/quotes/think", () => {
  const workerOk = "```md\n### STATUS\nBLOCKED\n```\n<think>\n### STATUS\nPARTIAL\n</think>\n### STATUS\nDONE\n### CHANGES\n";
  assert.deepEqual(parseWorkerVerdict(workerOk), { verdict: "DONE", statusCount: 1 });
  assert.deepEqual(parseWorkerVerdict("### STATUS\n**DONE**\n### CHANGES\n"), { verdict: "DONE", statusCount: 1 });
  assert.deepEqual(parseWorkerVerdict("### STATUS\n`PARTIAL`\n### CHANGES\n"), { verdict: "PARTIAL", statusCount: 1 });
  assert.deepEqual(parseWorkerVerdict("### STATUS\nDONE\n### STATUS\nPARTIAL\n"), { verdict: null, statusCount: 2 });
  assert.deepEqual(parseWorkerVerdict("### STATUS\nDONE | PARTIAL | BLOCKED\n### CHANGES\n"), { verdict: null, statusCount: 1 });
  assert.deepEqual(parseWorkerVerdict("### STATUS\nDONE: blocked on tests\n### CHANGES\n"), { verdict: null, statusCount: 1 });
  assert.deepEqual(parseWorkerVerdict("### STATUS\nDONE\nPARTIAL\n### CHANGES\n"), { verdict: null, statusCount: 1 });
  assert.deepEqual(parseWorkerVerdict("### STATUS\nDONE\n__BLOCKED__\n### CHANGES\n"), { verdict: null, statusCount: 1 });
  assert.deepEqual(parseWorkerVerdict("### STATUS\nDONE\n**PARTIAL**\n### CHANGES\n"), { verdict: null, statusCount: 1 });
  assert.deepEqual(parseWorkerVerdict("### STATUS\nDONE\nactually NOT DONE\n### CHANGES\n"), { verdict: null, statusCount: 1 });
  for (const bad of ["BLOCKED.", "Actually __BLOCKED__.", "**PARTIAL**.", "`PARTIAL`.", "~~PARTIAL~~", "not-DONE", "NOT **DONE**.", "status=BLOCKED", "BLOCKED?", "_BLOCKED_!", "\"BLOCKED\"", "Actually NOT\n**DONE**.", "#### Correction\n**BLOCKED**.", "**B**LOCKED", "NOT yet DONE", "isn't DONE", "STATUS: NOT even close to DONE.", "Actually NOT by any means **DONE**.", "No longer DONE.", "Don't consider this DONE.", "Can't mark this DONE.", "I wouldn't call this DONE.", "Couldn't get this DONE.", "Shouldn't be DONE.", "Haven't got it DONE.", "Hasn't been DONE.", "Hardly DONE.", "Correction: BLOCKED's the correct status.", "Correction: PARTIAL’s the accurate status.", "Correction: We mustn't mark this DONE.", "It ain't DONE.", "Nothing is DONE.", "It is unDONE."]) {
    assert.deepEqual(parseWorkerVerdict(`### STATUS\nDONE\n${bad}\n### CHANGES\n`), { verdict: null, statusCount: 1 }, bad);
  }
  assert.deepEqual(parseWorkerVerdict("### STATUS\nDONE\nThe task can be marked DONE.\n### CHANGES\n"), { verdict: "DONE", statusCount: 1 });
  const t0 = performance.now();
  assert.deepEqual(parseWorkerVerdict(`### STATUS\nDONE\n${"no ".repeat(8000)}\n### CHANGES\n`), { verdict: "DONE", statusCount: 1 });
  assert.ok(performance.now() - t0 < 100, "parseWorkerVerdict must run in linear time on negation-heavy text");
  assert.deepEqual(parseWorkerVerdict("### STATUS\nDONE\nAll 42 tests passed.\n### CHANGES\n"), { verdict: "DONE", statusCount: 1 });
  assert.deepEqual(parseWorkerVerdict("    ### STATUS\n    DONE\n### CHANGES\n"), { verdict: null, statusCount: 0 });
  assert.deepEqual(parseWorkerVerdict("### STATUS\nUNCLEAR\n### CHANGES\n"), { verdict: null, statusCount: 1 });
  assert.equal(parseCriticVerdict("VERDICT: PASS\nDetails\n"), "PASS");
  assert.equal(parseCriticVerdict("VERDICT: FIX_NEEDED\n"), "FIX_NEEDED");
  assert.equal(parseCriticVerdict("  VERDICT: PASS\n"), null);
  assert.equal(parseCriticVerdict("Intro\nVERDICT: PASS\n"), null);
  assert.equal(reportCompleteV2("critic", [], "VERDICT: PASS\n"), true);
  assert.equal(reportCompleteV2("critic", [], "Intro\nVERDICT: PASS\n"), false);
  assert.equal(exitWithFailOnVerdict("worker", 0, "CLEAN_RESULT", "DONE", true), 0);
  assert.equal(exitWithFailOnVerdict("worker", 0, "CLEAN_RESULT", "PARTIAL", true), 6);
  assert.equal(exitWithFailOnVerdict("worker", 0, "VERIFY_DIRTY", "BLOCKED", true), 6);
  assert.equal(exitWithFailOnVerdict("critic", 0, "CLEAN_RESULT", "FIX_NEEDED", true), 6);
  assert.equal(exitWithFailOnVerdict("explorer", 0, "CLEAN_RESULT", null, true), 0);
  assert.equal(totalReserveMs(5, true), 0);
  assert.equal(totalReserveMs(100, true), 35_000);
});
