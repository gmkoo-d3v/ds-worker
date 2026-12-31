import { test } from "node:test";
import assert from "node:assert/strict";
import {
  heading,
  parseCriticVerdict,
  parseWorkerVerdict,
  reportCompleteV2,
  stripNonReportContent,
  validateWorkerResultV2,
} from "../../src/outcome/outcome.mts";

const WORKER_HEADINGS = [
  "### STATUS",
  "### CHANGES",
  "### VERIFICATION",
  "### NOT DONE",
  "### RISKS",
].map(heading);

test("stripNonReportContent keeps literal/unterminated and inline-backticked <think> tags intact (M17 / GLM #2.1)", () => {
  const withInlineThink = [
    "### STATUS",
    "DONE",
    "### CHANGES",
    "- src/chat.tsx — render `<think>` reasoning in a collapsible panel",
    "### VERIFICATION",
    "unit tests",
    "### NOT DONE",
    "none",
    "### RISKS",
    "none",
  ].join("\n");

  assert.equal(stripNonReportContent(withInlineThink), withInlineThink);
  assert.deepEqual(parseWorkerVerdict(withInlineThink), { verdict: "DONE", statusCount: 1 });
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, withInlineThink), true);

  const withLoneThink = [
    "### STATUS",
    "DONE",
    "### CHANGES",
    "DeepSeek-R1 emits a <think> prefix before answering.",
    "### VERIFICATION",
    "passed",
    "### NOT DONE",
    "none",
    "### RISKS",
    "literal <think> in risks stays intact",
  ].join("\n");

  assert.equal(stripNonReportContent(withLoneThink), withLoneThink);
  assert.deepEqual(parseWorkerVerdict(withLoneThink), { verdict: "DONE", statusCount: 1 });
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, withLoneThink), true);

  // Prose <think> with </think> only inside inline code or code fence must stay intact
  const onlyBacktickCloser = "### STATUS\nDONE\n### CHANGES\nHandles <think> and `</think>`.\n### VERIFICATION\nok\n### NOT DONE\nnone\n### RISKS\nnone";
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, onlyBacktickCloser), true);
  assert.ok(stripNonReportContent(onlyBacktickCloser).includes("Handles <think> and `</think>`."));

  const onlyFencedCloser = "### STATUS\nDONE\n### CHANGES\nMentions <think>\n```xml\n</think>\n```\n### VERIFICATION\nok\n### NOT DONE\nnone\n### RISKS\nnone";
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, onlyFencedCloser), true);
  assert.ok(stripNonReportContent(onlyFencedCloser).includes("Mentions <think>"));

  // Balanced <think>...</think> still stripped (including fake ### STATUS inside it)
  const withBalancedThink = "<think>\n### STATUS\nBLOCKED\n</think>\n### STATUS\nDONE\n### CHANGES\nok\n### VERIFICATION\nok\n### NOT DONE\nnone\n### RISKS\nnone";
  assert.deepEqual(parseWorkerVerdict(withBalancedThink), { verdict: "DONE", statusCount: 1 });
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, withBalancedThink), true);

  // Critic verdict with literal <think> in rationale
  const criticWithThink = "VERDICT: PASS\nThe parser handles <think> and `</think>` correctly.";
  assert.equal(parseCriticVerdict(criticWithThink), "PASS");
  assert.equal(stripNonReportContent(criticWithThink), criticWithThink);
});

test("parseWorkerVerdict and reportCompleteV2 reject 4-space indented ### STATUS on line 1 (M16 / Astra #11)", () => {
  const indented = [
    "    ### STATUS",
    "    DONE",
    "",
    "### CHANGES",
    "none",
    "### VERIFICATION",
    "none",
    "### NOT DONE",
    "none",
    "### RISKS",
    "none",
  ].join("\n");

  assert.deepEqual(parseWorkerVerdict(indented), { verdict: null, statusCount: 0 });
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, indented), false);
});

test("unclosed code fences and blockquote lines inside <think> never mask </think> in stripNonReportContent", () => {
  // 1. Unclosed fence inside <think>...</think>
  const unclosedFenceInThink = [
    "<think>",
    "Let me draft:",
    "```ts",
    "const x = 1;",
    "</think>",
    "### STATUS",
    "DONE",
    "### CHANGES",
    "ok",
    "### VERIFICATION",
    "ok",
    "### NOT DONE",
    "none",
    "### RISKS",
    "none",
  ].join("\n");
  assert.deepEqual(parseWorkerVerdict(unclosedFenceInThink), { verdict: "DONE", statusCount: 1 });
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, unclosedFenceInThink), true);
  assert.equal(stripNonReportContent(unclosedFenceInThink).includes("const x = 1;"), false);

  // 2. Unclosed fence inside <think>...</think> followed by a real closed fence in the report
  const unclosedThenRealFence = [
    "<think>",
    "Draft:",
    "```ts",
    "const leaked = 1;",
    "</think>",
    "### STATUS",
    "DONE",
    "### CHANGES",
    "```ts",
    "### STATUS",
    "BLOCKED",
    "```",
    "### VERIFICATION",
    "ok",
    "### NOT DONE",
    "none",
    "### RISKS",
    "none",
  ].join("\n");
  assert.deepEqual(parseWorkerVerdict(unclosedThenRealFence), { verdict: "DONE", statusCount: 1 });
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, unclosedThenRealFence), true);

  // 3. Unclosed bare fence inside <think>...</think> followed by a real bare fence in the report
  const unclosedBareThenRealBare = [
    "<think>",
    "```",
    "const leaked = 1;",
    "</think>",
    "### STATUS",
    "DONE",
    "### CHANGES",
    "```",
    "### STATUS",
    "BLOCKED",
    "```",
    "### VERIFICATION",
    "ok",
    "### NOT DONE",
    "none",
    "### RISKS",
    "none",
  ].join("\n");
  assert.deepEqual(parseWorkerVerdict(unclosedBareThenRealBare), { verdict: "DONE", statusCount: 1 });
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, unclosedBareThenRealBare), true);

  // 4. Blockquote line carrying </think> inside <think>...</think> closes think consistently
  const blockquoteCloserInThink = [
    "<think>",
    "### STATUS",
    "BLOCKED",
    "> quoted </think>",
    "### STATUS",
    "DONE",
    "### CHANGES",
    "ok",
    "### VERIFICATION",
    "ok",
    "### NOT DONE",
    "none",
    "### RISKS",
    "none",
  ].join("\n");
  assert.deepEqual(parseWorkerVerdict(blockquoteCloserInThink), { verdict: "DONE", statusCount: 1 });
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, blockquoteCloserInThink), true);
  assert.equal(stripNonReportContent(blockquoteCloserInThink).includes("BLOCKED"), false);

  // 5. Closed fence wrapping </think> after literal <think> still stays protected even with another fence later
  const closedFenceThenLaterFence = [
    "### STATUS",
    "DONE",
    "### CHANGES",
    "Mentions <think>",
    "```xml",
    "</think>",
    "```",
    "Example:",
    "```ts",
    "const ok = 1;",
    "```",
    "### VERIFICATION",
    "ok",
    "### NOT DONE",
    "none",
    "### RISKS",
    "none",
  ].join("\n");
  assert.deepEqual(parseWorkerVerdict(closedFenceThenLaterFence), { verdict: "DONE", statusCount: 1 });
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, closedFenceThenLaterFence), true);
  assert.ok(stripNonReportContent(closedFenceThenLaterFence).includes("Mentions <think>"));
});

test("P5.9 H1+H2+M9: unclosed leading <think> with nesting strips to EOF, CommonMark 0-3 space fences ignore 4-space closers, and quoted <think> never erases reports", () => {
  const doneBody = "### STATUS\nDONE\n### CHANGES\nnone\n### VERIFICATION\nnone\n### NOT DONE\nnone\n### RISKS\nnone";
  const blockedBody = "### STATUS\nBLOCKED\n### CHANGES\nnone\n### VERIFICATION\nnone\n### NOT DONE\nblocked\n### RISKS\nnone";

  // H1: Leading structural unclosed <think> (including after blank lines and with nested <think>) strips through EOF
  const unclosedLeading = `<think>\nI might return this draft:\n${doneBody}`;
  assert.deepEqual(parseWorkerVerdict(unclosedLeading), { verdict: null, statusCount: 0 });
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, unclosedLeading), false);

  const unclosedLeadingAfterBlanks = `\n  \n  <think>\n${doneBody}`;
  assert.deepEqual(parseWorkerVerdict(unclosedLeadingAfterBlanks), { verdict: null, statusCount: 0 });
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, unclosedLeadingAfterBlanks), false);

  const nestedUnclosed = `<think>\nouter\n<think>\ninner\n</think>\nstill thinking:\n${doneBody}`;
  assert.deepEqual(parseWorkerVerdict(nestedUnclosed), { verdict: null, statusCount: 0 });
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, nestedUnclosed), false);

  const nestedClosed = `<think>\nouter\n<think>\ninner\n</think>\nstill outer\n</think>\n${doneBody}`;
  assert.deepEqual(parseWorkerVerdict(nestedClosed), { verdict: "DONE", statusCount: 1 });
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, nestedClosed), true);

  // H2: 4-space indented fence inside markdown code block must NOT close the fence (CommonMark §4.5)
  const fencedExample = [
    "```markdown",
    "    ```",
    doneBody,
    "```",
    blockedBody,
  ].join("\n");
  assert.deepEqual(parseWorkerVerdict(fencedExample), { verdict: "BLOCKED", statusCount: 1 });
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, fencedExample), true);

  // M9: Blockquoted > Example <think> ... > Example </think> must NOT erase a valid DONE report between them
  // (both in report mode and in stripThinkOutsideFences(dropFencesAndBlockquotes:false) used by runAgentLoop)
  const quotedThinkAroundReport = [
    "> Example <think>",
    doneBody,
    "> Example </think>",
  ].join("\n");
  assert.deepEqual(parseWorkerVerdict(quotedThinkAroundReport), { verdict: "DONE", statusCount: 1 });
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, quotedThinkAroundReport), true);

  // M9 3b: Mid-prose <think> followed by blockquoted > Example </think> must NOT erase report
  const proseThenQuotedCloser = [
    "We handle <think> tags in parser.",
    doneBody,
    "> Example </think>",
  ].join("\n");
  assert.deepEqual(parseWorkerVerdict(proseThenQuotedCloser), { verdict: "DONE", statusCount: 1 });
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, proseThenQuotedCloser), true);

  // M9 3c: Blockquoted > Example <think> inside leading <think> must NOT bump nesting depth
  const quotedOpenerInsideLeading = [
    "<think>",
    "draft",
    "> Example <think>",
    "</think>",
    doneBody,
  ].join("\n");
  assert.deepEqual(parseWorkerVerdict(quotedOpenerInsideLeading), { verdict: "DONE", statusCount: 1 });
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, quotedOpenerInsideLeading), true);

  // H1-PERF: linear O(N) scaling on pathological N opens + N/2 closes
  const bigStress = `prose\n${"<think>\n".repeat(15_000)}${"</think>\n".repeat(7_500)}`;
  const t0 = performance.now();
  const stressOut = stripNonReportContent(bigStress);
  const dt = performance.now() - t0;
  assert.ok(stressOut.startsWith("prose\n"));
  assert.ok(dt < 200, `expected linear-time stripNonReportContent (<200ms for 15k opens), took ${dt.toFixed(1)}ms`);
});

test("FINAL-r14 B2 (Neon H1, Astra H5, Neon M2): mis-paired fence unmask, quoted think depth, and quoted hasEmittedContent", () => {
  // Neon H1: mis-paired bare opener + info-string fence unmasks prior masked fence containing </think>
  const mispairedFence = [
    "<think>",
    "```",
    "note",
    "</think>",
    "```",
    "```",
    "```ts",
    "const x = 1;",
    "```",
    "### STATUS",
    "DONE",
    "### CHANGES",
    "Updated file.",
    "### VERIFICATION",
    "exit 0",
    "### NOT DONE",
    "None.",
    "### RISKS",
    "None.",
  ].join("\n");
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, mispairedFence), true);
  assert.deepEqual(parseWorkerVerdict(mispairedFence), { verdict: "DONE", statusCount: 1 });

  // Astra H5: quoted <think> opener inside blockquote must not leave think depth open over real report
  const quotedThink = [
    "> <think>",
    "### STATUS",
    "DONE",
    "### CHANGES",
    "ok",
    "### VERIFICATION",
    "ok",
    "### NOT DONE",
    "none",
    "### RISKS",
    "none",
  ].join("\n");
  assert.deepEqual(parseWorkerVerdict(quotedThink), { verdict: "DONE", statusCount: 1 });
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, quotedThink), true);

  // Neon M2: quoted text must not trip hasEmittedContent for unclosed outer think
  const quotedOnly = [
    "> quote before think",
    "<think>",
    "hidden reasoning",
    "</think>",
    "### STATUS",
    "DONE",
    "### CHANGES",
    "ok",
    "### VERIFICATION",
    "ok",
    "### NOT DONE",
    "none",
    "### RISKS",
    "none",
  ].join("\n");
  assert.deepEqual(parseWorkerVerdict(quotedOnly), { verdict: "DONE", statusCount: 1 });
});

test("FINAL-r15 B1 (R15-H1, H2, H4): deferred fence unmask never crosses real close, multi-line quoted think stays balanced, and leading quote + unclosed think fails closed", () => {
  // R15-H1: later bare+tagged fence must not unmask prior closed fence across a real </think>
  const realCloseThenBareTagged = [
    "<think>",
    "```xml",
    "</think>",
    "```",
    "VERDICT: PASS",
    "still drafting",
    "</think>",
    "VERDICT: FIX_NEEDED",
    "Details.",
    "```",
    "```ts",
    "const x = 1;",
    "```",
  ].join("\n");
  assert.equal(parseCriticVerdict(realCloseThenBareTagged), "FIX_NEEDED");

  // R15-H2: multi-line blockquoted <think>...</think> inside <think> must not close outer reasoning
  const multilineQuotedThink = [
    "<think>",
    "> Sample <think>",
    "> literal",
    "> </think>",
    "VERDICT: PASS",
    "still drafting",
    "</think>",
    "VERDICT: FIX_NEEDED",
    "Details.",
  ].join("\n");
  assert.equal(parseCriticVerdict(multilineQuotedThink), "FIX_NEEDED");

  // R15-H4: leading blockquote before unclosed <think> fails closed
  const quotedBeforeUnclosed = [
    "> quote before think",
    "<think>",
    "hidden reasoning",
    "### STATUS",
    "DONE",
    "### CHANGES",
    "none",
    "### VERIFICATION",
    "none",
    "### NOT DONE",
    "none",
    "### RISKS",
    "none",
  ].join("\n");
  assert.deepEqual(parseWorkerVerdict(quotedBeforeUnclosed), { verdict: null, statusCount: 0 });
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, quotedBeforeUnclosed), false);
});

test("FINAL-r16 B1 (Astra H5, H6, H7, M1 / Neon M3): lazy continuation, quoted fences, sawSameOpenerAfterClose, leading fence, and balanced trailing think", () => {
  // Astra H5a: lazy continuation inside blockquote inside <think>
  const lazyQuote = [
    "<think>",
    "> Sample <think>",
    "literal",
    "> </think>",
    "VERDICT: PASS",
    "still drafting",
    "</think>",
    "VERDICT: FIX_NEEDED",
    "Details.",
  ].join("\n");
  assert.equal(parseCriticVerdict(lazyQuote), "FIX_NEEDED");

  // Astra H5b: blockquoted fenced code containing </think> inside <think>
  const quotedFence = [
    "<think>",
    "> ```xml",
    "> </think>",
    "> ```",
    "VERDICT: PASS",
    "still drafting",
    "</think>",
    "VERDICT: FIX_NEEDED",
    "Details.",
  ].join("\n");
  assert.equal(parseCriticVerdict(quotedFence), "FIX_NEEDED");

  // Astra H5c: without outer </think>, lazy continuation must fail closed
  const lazyNoOuter = [
    "<think>",
    "> Sample <think>",
    "literal",
    "> </think>",
    "### STATUS",
    "DONE",
    "### CHANGES",
    "none",
    "### VERIFICATION",
    "none",
    "### NOT DONE",
    "none",
    "### RISKS",
    "none",
  ].join("\n");
  assert.deepEqual(parseWorkerVerdict(lazyNoOuter), { verdict: null, statusCount: 0 });

  // Astra H6: sawSameOpenerAfterClose stays masked when a real outer </think> follows
  const sameOpenerAfterClose = [
    "<think>",
    "```md",
    "</think>",
    "```ts",
    "x",
    "```",
    "VERDICT: PASS",
    "still drafting",
    "</think>",
    "VERDICT: FIX_NEEDED",
    "Details.",
  ].join("\n");
  assert.equal(parseCriticVerdict(sameOpenerAfterClose), "FIX_NEEDED");

  // Astra H7: leading code fence before unclosed <think> fails closed
  const leadingFenceUnclosed = [
    "> quote",
    "```txt",
    "example",
    "```",
    "<think>",
    "hidden",
    "### STATUS",
    "DONE",
    "### CHANGES",
    "none",
    "### VERIFICATION",
    "none",
    "### NOT DONE",
    "none",
    "### RISKS",
    "none",
  ].join("\n");
  assert.deepEqual(parseWorkerVerdict(leadingFenceUnclosed), { verdict: null, statusCount: 0 });
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, leadingFenceUnclosed), false);

  // Astra M1 / Neon M3: balanced trailing <think>...</think> must not suppress mispairedFence unmask
  const mispairedPlusTrailingBalanced = [
    "<think>",
    "```",
    "note",
    "</think>",
    "```",
    "```",
    "```ts",
    "const x = 1;",
    "```",
    "### STATUS",
    "DONE",
    "### CHANGES",
    "Updated file.",
    "### VERIFICATION",
    "exit 0",
    "### NOT DONE",
    "None.",
    "### RISKS",
    "Example <think>text</think> extra.",
  ].join("\n");
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, mispairedPlusTrailingBalanced), true);
  assert.deepEqual(parseWorkerVerdict(mispairedPlusTrailingBalanced), { verdict: "DONE", statusCount: 1 });

  const criticMispairedTrailingBalanced = [
    "<think>",
    "```",
    "note",
    "</think>",
    "```",
    "```",
    "```ts",
    "const x = 1;",
    "```",
    "VERDICT: FIX_NEEDED",
    "Example <think>text</think> extra.",
  ].join("\n");
  assert.equal(parseCriticVerdict(criticMispairedTrailingBalanced), "FIX_NEEDED");
});

test("FINAL-r17 (Neon HIGH-1): lazy-continuation think tags and blank-line/nested blockquoted fences", () => {
  // 1. Lazy continuation carrying </think> must not prematurely close outer <think>
  const lazyClose = [
    "<think>",
    "> Sample <think>",
    "lazy continuation </think>",
    "VERDICT: PASS",
    "still drafting",
    "</think>",
    "VERDICT: FIX_NEEDED",
    "Details.",
  ].join("\n");
  assert.equal(parseCriticVerdict(lazyClose), "FIX_NEEDED");

  // 2. Lazy continuation carrying <think> followed by > </think> must not bump outer depth
  const lazyOpen = [
    "<think>",
    "> Sample quote",
    "lazy <think>",
    "> </think>",
    "VERDICT: PASS",
    "</think>",
    "VERDICT: FIX_NEEDED",
    "Details.",
  ].join("\n");
  assert.equal(parseCriticVerdict(lazyOpen), "FIX_NEEDED");

  // 3. Blank-line-terminated blockquoted fence containing </think> must stay masked
  const blankTerminatedQuotedFence = [
    "<think>",
    "> ```xml",
    "> </think>",
    "",
    "### STATUS",
    "DONE",
    "### CHANGES",
    "none",
    "### VERIFICATION",
    "none",
    "### NOT DONE",
    "none",
    "### RISKS",
    "none",
  ].join("\n");
  assert.deepEqual(parseWorkerVerdict(blankTerminatedQuotedFence), { verdict: null, statusCount: 0 });
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, blankTerminatedQuotedFence), false);

  // 4. Nested > > ``` inside depth-1 > ```md must not close the outer quoted fence
  const nestedQuotedFence = [
    "<think>",
    "> ```md",
    "> > ```",
    "> </think>",
    "> ```",
    "### STATUS",
    "DONE",
    "### CHANGES",
    "none",
    "### VERIFICATION",
    "none",
    "### NOT DONE",
    "none",
    "### RISKS",
    "none",
  ].join("\n");
  assert.deepEqual(parseWorkerVerdict(nestedQuotedFence), { verdict: null, statusCount: 0 });
  assert.equal(reportCompleteV2("worker", WORKER_HEADINGS, nestedQuotedFence), false);
});

test("FINAL-r17b Option A: quoted fence closer non-reopen, masked-fence quoted reset, lazy <think> backward Dyck, and EOF quoted fence", () => {
  // 1. Quoted fence closer must not re-open a phantom quoted fence that masks a following > quoted </think> or real </think>
  const quotedCloserThenClose = [
    "<think>",
    "> ```xml",
    "> <tag/>",
    "> ```",
    "> quoted </think>",
    "draft",
    "</think>",
    "VERDICT: FIX_NEEDED",
    "Details.",
  ].join("\n");
  assert.equal(parseCriticVerdict(quotedCloserThenClose), "FIX_NEEDED");

  // 2. Longer quoted fence closer (> ````) followed by real </think> parses FIX_NEEDED
  const longerQuotedCloser = [
    "<think>",
    "> ```md",
    "> body",
    "> ````",
    "note",
    "</think>",
    "VERDICT: FIX_NEEDED",
    "Details.",
  ].join("\n");
  assert.equal(parseCriticVerdict(longerQuotedCloser), "FIX_NEEDED");

  // 3. Closed top-level fence resets inQuotedParagraph and quotedLocalOpens so trailing </think> closes outer <think>
  const topLevelFenceReset = [
    "<think>",
    "> <think>",
    "```txt",
    "example",
    "```",
    "</think>",
    "VERDICT: FIX_NEEDED",
    "Details.",
  ].join("\n");
  assert.equal(parseCriticVerdict(topLevelFenceReset), "FIX_NEEDED");

  // 4. Closed blockquoted fence resets inQuotedParagraph so unquoted </think> closes outer <think>
  const quotedFenceReset = [
    "<think>",
    "> <think>",
    "> ```txt",
    "> example",
    "> ```",
    "</think>",
    "VERDICT: FIX_NEEDED",
    "Details.",
  ].join("\n");
  assert.equal(parseCriticVerdict(quotedFenceReset), "FIX_NEEDED");

  // 5. Lazy continuation <think> does not cancel the final </think> in hasUnmatchedCloseAfter
  const lazyOpenBackwardDyck = [
    "<think>",
    "> quoted </think>",
    "> intro",
    "<think>",
    "</think>",
    "VERDICT: FIX_NEEDED",
    "Details.",
  ].join("\n");
  assert.equal(parseCriticVerdict(lazyOpenBackwardDyck), "FIX_NEEDED");

  // 6. Unclosed blockquoted fence at EOF with no trailing newline fails closed
  const eofQuotedFence = "<think>\n> ```xml\n> </think>";
  assert.equal(parseCriticVerdict(eofQuotedFence), null);
});

test("win32 native: validateWorkerResultV2 accepts Windows drive target paths and rejects traversal or forward slashes", { skip: process.platform !== "win32" }, () => {
  const base = {
    schema_version: 2,
    role: "worker",
    outcome: "CLEAN_RESULT",
    execution: "completed",
    verdict: "DONE",
    exit: 0,
    status: "completed",
    sweep_ok: true,
    survivors: [],
    verify: null,
    verify_changes: null,
    changed_files: [],
    patch: "C:\\Users\\demo\\state\\runs\\r1\\change.patch",
    patch_sha256: "a".repeat(64),
    base_tree: "b".repeat(40),
    work_tree: "c".repeat(40),
    errors: [],
    target: "C:\\Users\\demo\\repo",
  };
  assert.equal(validateWorkerResultV2(base).ok, true);
  assert.equal(validateWorkerResultV2({ ...base, target: "C:\\Users\\..\\repo" }).ok, false);
  assert.equal(validateWorkerResultV2({ ...base, target: "C:relative" }).ok, false);
  assert.equal(validateWorkerResultV2({ ...base, target: "C:/Users/demo/repo" }).ok, false);
});
