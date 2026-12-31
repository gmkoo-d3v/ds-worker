import "./isolated-env.mts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRedactor } from "../../src/config/config.mts";
import { formatBashToolOutput, runBashInHands, runFileToolInHands } from "../../src/hands/hands.mts";
import type { HandsContext } from "../../src/hands/hands.mts";
import { processTable } from "../../src/platform/process-sweep.mts";
import { MAX_HANDS_REQ_BYTES, MAX_TOOL_OUTPUT_BYTES } from "../../src/tools/tools.mts";

function makeHandsFixture(cancel: AbortSignal = new AbortController().signal, deadlineMs?: number): {
  root: string;
  ctx: HandsContext;
} {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-hands-unit-")));
  const work = join(root, "work");
  const run = join(root, "run");
  const tmp = join(root, "tmp");
  const fakeHome = join(root, "home");
  mkdirSync(work, { recursive: true });
  mkdirSync(run, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });
  return {
    root,
    ctx: {
      role: "worker",
      rootDir: work,
      cwd: work,
      runDir: run,
      tmpDir: tmp,
      fakeHome,
      stateDir: root,
      sandbox: "off",
      deadlineMs,
      cancel,
      redact: (s) => s,
    },
  };
}

test("formatBashToolOutput preserves exit_code/timed_out/interrupted after 32 KiB truncation and multibyte UTF-8", () => {
  const huge = "한글🚀".repeat(12_000);
  const out = formatBashToolOutput(huge, 2, false, false);
  const bytes = Buffer.byteLength(out, "utf8");
  assert.ok(bytes <= MAX_TOOL_OUTPUT_BYTES, `expected <= ${MAX_TOOL_OUTPUT_BYTES} bytes, got ${bytes}`);
  assert.equal(out.includes("\ufffd"), false);
  assert.ok(out.includes("truncated"));
  assert.ok(out.endsWith("\n[exit_code: 2; timed_out: false; interrupted: false]"));

  const timedOut = formatBashToolOutput(huge, 124, true, false);
  assert.ok(Buffer.byteLength(timedOut, "utf8") <= MAX_TOOL_OUTPUT_BYTES);
  assert.ok(timedOut.endsWith("\n[command timed out; exit_code: 124; timed_out: true; interrupted: false]"));

  const interrupted = formatBashToolOutput(huge, 130, false, true);
  assert.ok(Buffer.byteLength(interrupted, "utf8") <= MAX_TOOL_OUTPUT_BYTES);
  assert.ok(interrupted.endsWith("\n[command interrupted; exit_code: 130; timed_out: false; interrupted: true]"));

  const noNewline = formatBashToolOutput("partial", 7, false, false);
  assert.equal(noNewline, "partial\n[exit_code: 7; timed_out: false; interrupted: false]");

  const empty = formatBashToolOutput("", 0, false, false);
  assert.equal(empty, "(no output)\n[exit_code: 0; timed_out: false; interrupted: false]");
});

test("Astra #5: runBashInHands distinguishes exit 0 vs non-zero exit with identical stdout, even after truncation", async () => {
  const { root, ctx } = makeHandsFixture();
  try {
    const okRes = await runBashInHands(ctx, 'printf "tests complete\\n"; exit 0');
    const failRes = await runBashInHands(ctx, 'printf "tests complete\\n"; exit 1');

    assert.equal(okRes.ok, true);
    assert.equal(okRes.exitCode, 0);
    assert.equal(failRes.ok, false);
    assert.equal(failRes.exitCode, 1);

    assert.notEqual(okRes.output, failRes.output, "exit 0 and exit 1 must never produce identical tool output");
    assert.equal(okRes.output, "tests complete\n[exit_code: 0; timed_out: false; interrupted: false]");
    assert.equal(failRes.output, "tests complete\n[exit_code: 1; timed_out: false; interrupted: false]");

    // No trailing newline should still separate status cleanly onto its own line
    const noNl = await runBashInHands(ctx, 'printf "still-failed"; exit 3');
    assert.equal(noNl.ok, false);
    assert.equal(noNl.exitCode, 3);
    assert.equal(noNl.output, "still-failed\n[exit_code: 3; timed_out: false; interrupted: false]");

    // Huge stdout truncated at 32 KiB still preserves non-zero exit_code suffix
    const hugeFail = await runBashInHands(ctx, 'head -c 65536 /dev/zero | tr "\\0" "A"; exit 2');
    assert.equal(hugeFail.ok, false);
    assert.equal(hugeFail.exitCode, 2);
    assert.ok(Buffer.byteLength(hugeFail.output, "utf8") <= MAX_TOOL_OUTPUT_BYTES);
    assert.ok(hugeFail.output.includes("truncated"));
    assert.ok(hugeFail.output.endsWith("\n[exit_code: 2; timed_out: false; interrupted: false]"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Astra #5: runBashInHands conveys timedOut and interrupted status alongside non-empty stdout", async () => {
  const { root, ctx } = makeHandsFixture();
  try {
    const toRes = await runBashInHands(ctx, 'echo "before-timeout"; sleep 10', { timeoutSec: 1 });
    assert.equal(toRes.ok, false);
    assert.equal(toRes.sweepOk, true, toRes.output);
    assert.deepEqual(toRes.survivors, []);
    assert.equal(toRes.timedOut, true);
    assert.equal(toRes.interrupted, false);
    assert.equal(toRes.exitCode, 124);
    assert.ok(toRes.output.includes("before-timeout"));
    assert.ok(toRes.output.includes("command timed out"));
    assert.ok(toRes.output.includes("exit_code: 124"));
    assert.ok(toRes.output.includes("timed_out: true"));

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 200);
    timer.unref();
    const intrCtx: HandsContext = { ...ctx, cancel: ac.signal };
    const intrRes = await runBashInHands(intrCtx, 'echo "before-interrupt"; sleep 10');
    clearTimeout(timer);
    assert.equal(intrRes.ok, false);
    assert.equal(intrRes.sweepOk, true, intrRes.output);
    assert.deepEqual(intrRes.survivors, []);
    assert.equal(intrRes.interrupted, true);
    assert.equal(intrRes.timedOut, false);
    assert.equal(intrRes.exitCode, 130);
    assert.ok(intrRes.output.includes("before-interrupt"));
    assert.ok(intrRes.output.includes("command interrupted"));
    assert.ok(intrRes.output.includes("exit_code: 130"));
    assert.ok(intrRes.output.includes("interrupted: true"));

    // Pre-aborted and pre-expired early returns also convey status clearly
    const preAborted = new AbortController();
    preAborted.abort();
    const preIntr = await runBashInHands({ ...ctx, cancel: preAborted.signal }, "echo never");
    assert.equal(preIntr.interrupted, true);
    assert.ok(preIntr.output.includes("interrupted") && preIntr.output.includes("exit_code: 130"));

    const preExp = await runBashInHands({ ...ctx, deadlineMs: performance.now() - 1 }, "echo never");
    assert.equal(preExp.timedOut, true);
    assert.ok(preExp.output.includes("timed out") && preExp.output.includes("exit_code: 124"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Qwen B1: runFileToolInHands runs in a watchdog-supervised child under sandbox=off and aborts backtracking grep via cancel and deadlineMs", async () => {
  const { root, ctx } = makeHandsFixture();
  try {
    writeFileSync(join(ctx.rootDir, "normal.txt"), "hello-hands\n");
    writeFileSync(join(ctx.rootDir, "backtrack.txt"), `${"a".repeat(38)}!\n`);

    // Normal file tool runs via hands-runner child (records leader PID) with clean sweepOk: true
    const expectedRetained = process.platform === "win32" ? 0 : 1;
    const trackLeaders = (target: Set<number>, seen: Set<number>): Set<number> => {
      const origAdd = target.add.bind(target);
      target.add = (v: number) => {
        seen.add(v);
        return origAdd(v);
      };
      return target;
    };
    const leaders = new Set<number>();
    const leadersSeen = new Set<number>();
    trackLeaders(leaders, leadersSeen);
    const okRes = await runFileToolInHands({ ...ctx, leaders }, "read", { path: "normal.txt" });
    assert.equal(okRes.ok, true, okRes.output);
    assert.ok(okRes.output.includes("hello-hands"));
    assert.equal(okRes.sweepOk, true);
    assert.deepEqual(okRes.survivors, []);
    assert.equal(leadersSeen.size, 1, "sandbox=off file tool must spawn supervised hands-runner child");
    assert.equal(leaders.size, expectedRetained);

    const canListProcs = processTable() !== null;
    const assertPidDead = (pid: number): void => {
      assert.throws(
        () => process.kill(pid, 0),
        (err: unknown) => (err as NodeJS.ErrnoException | undefined)?.code === "ESRCH",
        `expected child pid ${pid} to be terminated`,
      );
    };

    // Aborting catastrophic-backtracking grep via cancel.abort() under sandbox=off
    const cancelLeaders = new Set<number>();
    const cancelSeen = new Set<number>();
    trackLeaders(cancelLeaders, cancelSeen);
    const ac = new AbortController();
    const cancelTimer = setTimeout(() => ac.abort(), 150);
    cancelTimer.unref();
    const tCancel0 = performance.now();
    const cancelRes = await runFileToolInHands(
      { ...ctx, cancel: ac.signal, leaders: cancelLeaders },
      "grep",
      { path: "backtrack.txt", pattern: "(a+)+$", regex: true },
    );
    clearTimeout(cancelTimer);
    const cancelElapsed = performance.now() - tCancel0;
    assert.equal(cancelRes.ok, false);
    assert.equal(cancelRes.interrupted, true);
    assert.equal(cancelSeen.size, 1);
    assert.equal(cancelLeaders.size, expectedRetained);
    for (const pid of cancelSeen) assertPidDead(pid);
    if (canListProcs) {
      assert.equal(cancelRes.sweepOk, true);
      assert.deepEqual(cancelRes.survivors, []);
    }
    assert.ok(cancelElapsed < 5000, `cancel should abort promptly, took ${cancelElapsed.toFixed(0)}ms`);

    // Aborting catastrophic-backtracking grep via deadlineMs under sandbox=off
    const deadlineLeaders = new Set<number>();
    const deadlineSeen = new Set<number>();
    trackLeaders(deadlineLeaders, deadlineSeen);
    const tDeadline0 = performance.now();
    const deadlineRes = await runFileToolInHands(
      { ...ctx, deadlineMs: performance.now() + 200, leaders: deadlineLeaders },
      "grep",
      { path: "backtrack.txt", pattern: "(a+)+$", regex: true },
    );
    const deadlineElapsed = performance.now() - tDeadline0;
    assert.equal(deadlineRes.ok, false);
    assert.equal(deadlineRes.timedOut, true);
    assert.equal(deadlineSeen.size, 1);
    assert.equal(deadlineLeaders.size, expectedRetained);
    for (const pid of deadlineSeen) assertPidDead(pid);
    if (canListProcs) {
      assert.equal(deadlineRes.sweepOk, true);
      assert.deepEqual(deadlineRes.survivors, []);
    }
    assert.ok(deadlineElapsed < 5000, `deadline should abort promptly, took ${deadlineElapsed.toFixed(0)}ms`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Astra #20: runFileToolInHands re-applies UTF-8-safe 32 KiB truncation after redaction expansion", async () => {
  const { root, ctx } = makeHandsFixture();
  try {
    // Exact Astra #20 reproducer: "demo ".repeat(6500) with secret "demo"
    writeFileSync(join(ctx.rootDir, "demo.txt"), "demo ".repeat(6500));
    const redact = buildRedactor(["demo"]);
    const res = await runFileToolInHands({ ...ctx, redact }, "read", { path: "demo.txt" });
    assert.equal(res.ok, true, res.output);
    assert.equal(res.sweepOk, true);
    assert.ok(
      Buffer.byteLength(res.output, "utf8") <= MAX_TOOL_OUTPUT_BYTES,
      `expected <= ${MAX_TOOL_OUTPUT_BYTES} bytes, got ${Buffer.byteLength(res.output, "utf8")}`,
    );
    assert.equal(res.output.includes("demo"), false);
    assert.ok(res.output.includes("[REDACTED]"));
    assert.ok(res.output.includes("truncated"));
    assert.equal(res.output.includes("\ufffd"), false);

    // Multibyte UTF-8 combined with redaction expansion stays valid UTF-8 and <= 32 KiB
    writeFileSync(join(ctx.rootDir, "utf8-demo.txt"), "한demo🚀 ".repeat(3000));
    const mbRes = await runFileToolInHands({ ...ctx, redact }, "read", { path: "utf8-demo.txt" });
    assert.equal(mbRes.ok, true, mbRes.output);
    assert.ok(Buffer.byteLength(mbRes.output, "utf8") <= MAX_TOOL_OUTPUT_BYTES);
    assert.equal(mbRes.output.includes("demo"), false);
    assert.ok(mbRes.output.includes("[REDACTED]"));
    assert.ok(mbRes.output.includes("truncated"));
    assert.equal(mbRes.output.includes("\ufffd"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("L8 (Qwen #4) + P5.9 L7: hands-runner IPC accepts 6x JSON-escaped 4 MiB write & dual-4 MiB edit payloads and pre-checks > 52 MiB requests", async () => {
  assert.equal(MAX_HANDS_REQ_BYTES, 52 * 1024 * 1024);
  const { root, ctx } = makeHandsFixture();
  try {
    // 2.2 MiB of ESC (0x1b) expands to ~13.2 MiB JSON (well below 52 MiB cap)
    const ansiHeavy = "\x1b".repeat(2_200_000);
    const writeRes = await runFileToolInHands(ctx, "write", { path: "ansi.log", content: ansiHeavy });
    assert.equal(writeRes.ok, true, `expected <= 4 MiB heavily escaped write to succeed, got: ${writeRes.output}`);
    assert.equal(readFileSync(join(ctx.rootDir, "ansi.log"), "utf8").length, ansiHeavy.length);

    // P5.9 L7: edit with both oldText and newText at 2.3 MiB ESC (~27.6 MiB JSON > old 26 MiB cap) succeeds
    const editOld = "\x1b".repeat(2_300_000);
    const editNew = "\x1b".repeat(2_299_999) + "Z";
    const seedRes = await runFileToolInHands(ctx, "write", { path: "ansi-edit.log", content: editOld });
    assert.equal(seedRes.ok, true, seedRes.output);
    const editRes = await runFileToolInHands(ctx, "edit", { path: "ansi-edit.log", oldText: editOld, newText: editNew });
    assert.equal(editRes.ok, true, `expected ~27.6 MiB JSON edit request to succeed, got: ${editRes.output}`);
    assert.equal(readFileSync(join(ctx.rootDir, "ansi-edit.log"), "utf8").endsWith("Z"), true);

    // Oversize JSON request (> 52 MiB) is pre-checked in hands.mts without spawning a child
    const leaders = new Set<number>();
    const tooBig = "\x1b".repeat(9_200_000); // ~55.2 MiB JSON > 52 MiB
    const overRes = await runFileToolInHands({ ...ctx, leaders }, "write", { path: "huge.log", content: tooBig });
    assert.equal(overRes.ok, false);
    assert.match(overRes.output, /exceed 52 MiB IPC limit/i);
    assert.equal(leaders.size, 0, "oversize IPC request should be rejected before spawning child");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("win32 native: runBashInHands executes Git Bash and sweeps nested descendants with 0 survivors", { skip: process.platform !== "win32" }, async () => {
  const { root, ctx } = makeHandsFixture();
  const pidFile = join(ctx.rootDir, "grandchild.pid");
  try {
    const okRes = await runBashInHands(ctx, "printf 'win-bash-ok' | grep -q 'win-bash-ok' && echo PASS");
    assert.equal(okRes.ok, true, okRes.output);
    assert.equal(okRes.exitCode, 0);
    assert.equal(okRes.sweepOk, true);
    assert.deepEqual(okRes.survivors, []);
    assert.ok(okRes.output.includes("PASS"));

    const nodePath = process.execPath.replace(/\\/g, "/");
    const pidOut = pidFile.replace(/\\/g, "/");
    const nestedCmd = `"${nodePath}" -e "const cp=require('node:child_process'),fs=require('node:fs');const c=cp.spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'ignore',windowsHide:true});fs.writeFileSync('${pidOut}',String(c.pid));setTimeout(()=>{},60000);"`;
    const leaders = new Set<number>();
    const toRes = await runBashInHands({ ...ctx, leaders }, nestedCmd, { timeoutSec: 2 });
    assert.equal(toRes.ok, false);
    assert.equal(toRes.timedOut, true);
    assert.equal(toRes.sweepOk, true);
    assert.deepEqual(toRes.survivors, []);
    const gcPid = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(Number.isInteger(gcPid) && gcPid > 1);
    assert.throws(
      () => process.kill(gcPid, 0),
      (err: unknown) => (err as NodeJS.ErrnoException | undefined)?.code === "ESRCH",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
