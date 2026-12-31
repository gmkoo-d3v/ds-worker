import "./isolated-env.mts";
import { test } from "node:test";
import assert from "node:assert/strict";
import cp, { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectLock, lock } from "../../src/apply/apply.mts";
import { parseDurationMs, runGc } from "../../src/gc/gc.mts";

function writeJson(path: string, value: unknown, mtimeDate: Date): void {
  writeFileSync(path, JSON.stringify(value, null, 2));
  utimesSync(path, mtimeDate, mtimeDate);
}

test("parseDurationMs accepts positive s/m/h/d and rejects 0 or invalid strings", () => {
  assert.equal(parseDurationMs("10s"), 10_000);
  assert.equal(parseDurationMs("2m"), 120_000);
  assert.equal(parseDurationMs("3h"), 10_800_000);
  assert.equal(parseDurationMs("7d"), 7 * 24 * 60 * 60 * 1000);
  assert.equal(parseDurationMs("0s"), null);
  assert.equal(parseDurationMs("0d"), null);
  assert.equal(parseDurationMs("-5m"), null);
  assert.equal(parseDurationMs("abc"), null);
  assert.equal(parseDurationMs(""), null);
});

test("runGc preserves active, applying, partial, unknown, symlinks, and unapplied CLEAN_RESULT/VERIFY_DIRTY without --include-unapplied", { skip: process.platform === "win32" }, () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ds-gc-unit-"));
  try {
    const runs = join(stateDir, "runs");
    const locks = join(stateDir, "locks");
    mkdirSync(runs, { recursive: true });
    mkdirSync(locks, { recursive: true });
    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    const oldIso = oldDate.toISOString();

    const makeResult = (outcome: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => {
      const hasCap = outcome === "CLEAN_RESULT" || outcome === "VERIFY_DIRTY" || outcome === "VERIFY_FAILED" || outcome === "FINAL_ARTIFACT_MISSING";
      return {
        schema_version: 2,
        role: "worker",
        outcome,
        execution: outcome === "CLEAN_RESULT" || outcome === "VERIFY_DIRTY" ? "completed" : "failed",
        verdict: outcome === "CLEAN_RESULT" || outcome === "VERIFY_DIRTY" ? "DONE" : null,
        exit: outcome === "CLEAN_RESULT" || outcome === "VERIFY_DIRTY" ? 0 : 1,
        status: outcome === "CLEAN_RESULT" || outcome === "VERIFY_DIRTY" ? "completed" : "failed",
        errors: [],
        sweep_ok: outcome === "CLEAN_RESULT" || outcome === "VERIFY_DIRTY",
        survivors: outcome === "CLEAN_RESULT" || outcome === "VERIFY_DIRTY" ? [] : [999999],
        changed_files: hasCap ? [] : null,
        patch: hasCap ? "/tmp/change.patch" : null,
        patch_sha256: hasCap ? "0".repeat(64) : null,
        base_tree: hasCap ? "a".repeat(40) : null,
        work_tree: hasCap ? "b".repeat(40) : null,
        verify: null,
        verify_changes: null,
        target: stateDir,
        ...overrides,
      };
    };

    const makeRun = (name: string, state: string | null, outcome: string, overrides: Record<string, unknown> = {}): string => {
      const dir = join(runs, name);
      mkdirSync(dir, { recursive: true });
      const realDir = realpathSync.native(dir);
      const base = makeResult(outcome, overrides);
      if (base.patch === "/tmp/change.patch") base.patch = join(realDir, "change.patch");
      if (base.verify !== null && typeof base.verify === "object" && !Array.isArray(base.verify)) {
        const v = { ...(base.verify as Record<string, unknown>) };
        if (v.log === "/tmp/v") v.log = join(realDir, "worker.verify");
        base.verify = v;
      }
      if (base.verify_changes !== null && typeof base.verify_changes === "object" && !Array.isArray(base.verify_changes)) {
        const vc = { ...(base.verify_changes as Record<string, unknown>) };
        if (vc.diff_path === "/tmp/verify.patch") vc.diff_path = join(realDir, "verify.patch");
        base.verify_changes = vc;
      }
      writeJson(join(dir, "result.json"), base, oldDate);
      if (state !== null) {
        const pid = state === "active" ? process.pid : 999999;
        writeJson(join(dir, "lifecycle.json"), { state, pid, updated_at: oldIso }, oldDate);
      }
      utimesSync(dir, oldDate, oldDate);
      return dir;
    };

    const rActive = makeRun("r-active", "active", "CLEAN_RESULT");
    const rApplying = makeRun("r-applying", "applying", "CLEAN_RESULT");
    const rPartial = makeRun("r-partial", "partial", "CLEAN_RESULT");
    const rUnknown = makeRun("r-unknown", null, "CLEAN_RESULT");
    const rClean = makeRun("r-clean", "finalized", "CLEAN_RESULT");
    const rDirty = makeRun("r-dirty", "finalized", "VERIFY_DIRTY", { verify: { command: "true", exit: 0, log: "/tmp/v" }, verify_changes: { state: "ok", dirty: true, paths: ["x"], diff_path: "/tmp/verify.patch" } });
    const rApplied = makeRun("r-applied", "applied", "CLEAN_RESULT");
    const rFailed = makeRun("r-failed", "finalized", "FAILED");

    const readerLog = join(runs, "20200101-000000-123-explorer.ndjson");
    writeFileSync(readerLog, "{}\n");
    utimesSync(readerLog, oldDate, oldDate);

    const unrelatedFile = join(runs, "keep-me.txt");
    writeFileSync(unrelatedFile, "important\n");
    utimesSync(unrelatedFile, oldDate, oldDate);

    const rBadDate = join(runs, "r-bad-date");
    mkdirSync(rBadDate, { recursive: true });
    writeJson(join(rBadDate, "result.json"), { outcome: "FAILED", schema_version: 2, target: stateDir }, oldDate);
    writeJson(join(rBadDate, "lifecycle.json"), { state: "finalized", pid: 999999, updated_at: "not-a-date" }, oldDate);
    utimesSync(rBadDate, oldDate, oldDate);

    const rCorruptResult = join(runs, "r-corrupt-result");
    mkdirSync(rCorruptResult, { recursive: true });
    writeFileSync(join(rCorruptResult, "result.json"), "{broken json");
    writeJson(join(rCorruptResult, "lifecycle.json"), { state: "finalized", pid: 999999, updated_at: oldIso }, oldDate);
    utimesSync(rCorruptResult, oldDate, oldDate);

    const rUnknownOutcome = join(runs, "r-unknown-outcome");
    mkdirSync(rUnknownOutcome, { recursive: true });
    writeJson(join(rUnknownOutcome, "result.json"), { outcome: "UNKNOWN", schema_version: 2, target: stateDir }, oldDate);
    writeJson(join(rUnknownOutcome, "lifecycle.json"), { state: "finalized", pid: 999999, updated_at: oldIso }, oldDate);
    utimesSync(rUnknownOutcome, oldDate, oldDate);

    const rAppliedCorrupt = join(runs, "r-applied-corrupt");
    mkdirSync(rAppliedCorrupt, { recursive: true });
    writeFileSync(join(rAppliedCorrupt, "result.json"), "{bad");
    writeJson(join(rAppliedCorrupt, "lifecycle.json"), { state: "applied", pid: 999999, updated_at: oldIso }, oldDate);
    utimesSync(rAppliedCorrupt, oldDate, oldDate);

    const rInconsistent = makeRun("r-inconsistent", "finalized", "FAILED", { execution: "completed", verdict: "DONE", exit: 0 });
    const rAppliedFailed = makeRun("r-applied-failed", "applied", "FAILED");
    const rVfNull = makeRun("r-vf-null", "finalized", "VERIFY_FAILED", { exit: 5, sweep_ok: true, survivors: [], verify: null });
    const rVfBadSweep = makeRun("r-vf-badsweep", "finalized", "VERIFY_FAILED", { exit: 5, sweep_ok: false, survivors: [999999], verify: { command: "false", exit: 3, log: "/tmp/v" } });
    const rVfWithVc = makeRun("r-vf-vc", "finalized", "VERIFY_FAILED", { exit: 5, sweep_ok: true, survivors: [], verify: { command: "false", exit: 7, log: "/tmp/v" }, verify_changes: { state: "ok", dirty: false, paths: [] } });
    const rAppliedExit6 = makeRun("r-applied-exit6", "applied", "CLEAN_RESULT", { exit: 6 });
    const rAppliedNoPatch = makeRun("r-applied-nopatch", "applied", "CLEAN_RESULT", { patch_sha256: null, changed_files: null });
    const rFinalizedRefused = makeRun("r-finalized-refused", "finalized", "REFUSED", { execution: "refused", exit: 2, status: "failed", sweep_ok: true, survivors: [] });
    const rRefusedBadExit = makeRun("r-refused-badexit", "finalized", "REFUSED", { execution: "refused", exit: 0, status: "failed", sweep_ok: true, survivors: [] });
    const rRefusedWithCap = makeRun("r-refused-withcap", "finalized", "REFUSED", {
      execution: "refused", exit: 2, status: "failed", sweep_ok: true, survivors: [],
      changed_files: [], patch: "/tmp/change.patch", patch_sha256: "0".repeat(64), base_tree: "a".repeat(40), work_tree: "b".repeat(40),
    });
    const rFailedEmptySurv = makeRun("r-failed-emptysurv", "finalized", "FAILED", { sweep_ok: false, survivors: [] });
    const rAppliedTimedOut = makeRun("r-applied-to", "applied", "CLEAN_RESULT", { verify: { command: "true", exit: 0, timed_out: true, log: "/tmp/v" }, verify_changes: { state: "ok", dirty: false, paths: [] } });
    const rFailedBScan = makeRun("r-failed-bscan", "finalized", "FAILED", { sweep_ok: true, survivors: [], verify: { command: "true", exit: 0, log: "/tmp/v" }, verify_changes: { state: "failed", dirty: null, error: "B scan failed" }, errors: ["verify_changes failed: B scan failed"], changed_files: [], patch: "/tmp/change.patch", patch_sha256: "0".repeat(64), base_tree: "a".repeat(40), work_tree: "b".repeat(40) });
    const rFailedBSweep = makeRun("r-failed-b-sweep", "finalized", "FAILED", {
      sweep_ok: false, survivors: [999999], verify: { command: "true", exit: 0, log: "/tmp/v" },
      verify_changes: { state: "failed", dirty: null, error: "helper capture-b process sweep failed" },
      errors: ["verify_changes failed: helper capture-b process sweep failed"], changed_files: [],
      patch: "/tmp/change.patch", patch_sha256: "0".repeat(64), base_tree: "a".repeat(40), work_tree: "b".repeat(40),
    });
    const rFailedBScanNoErr = makeRun("r-failed-bscan-noerr", "finalized", "FAILED", { sweep_ok: true, survivors: [], verify: { command: "true", exit: 0, log: "/tmp/v" }, verify_changes: { state: "failed", dirty: null, error: "B scan failed" }, errors: [], changed_files: [], patch: "/tmp/change.patch", patch_sha256: "0".repeat(64), base_tree: "a".repeat(40), work_tree: "b".repeat(40) });
    const rFailedPatchNul = makeRun("r-failed-patch-nul", "finalized", "FAILED", { changed_files: [], patch: "/tmp/change.patch\0", patch_sha256: "0".repeat(64), base_tree: "a".repeat(40), work_tree: "b".repeat(40) });
    const rFailedPatchVerify = makeRun("r-failed-patch-verify", "finalized", "FAILED", { changed_files: [], patch: "/tmp/verify.patch", patch_sha256: "0".repeat(64), base_tree: "a".repeat(40), work_tree: "b".repeat(40) });
    const rIdleWithVerify = makeRun("r-idle-verify", "finalized", "IDLE_TIMEOUT", { execution: "timed_out", exit: 124, status: "timed_out_unknown", sweep_ok: true, survivors: [], verify: { command: "true", exit: 0, log: "/tmp/v" }, verify_changes: { state: "failed", dirty: null, error: "B scan failed" }, errors: ["verify_changes failed: B scan failed"], changed_files: [], patch: "/tmp/change.patch", patch_sha256: "0".repeat(64), base_tree: "a".repeat(40), work_tree: "b".repeat(40) });
    const rUnrestrictedWithVerify = makeRun("r-unrest-verify", "finalized", "UNRESTRICTED_AGENT", { execution: "refused", exit: 3, status: "failed", sweep_ok: true, survivors: [], verify: { command: "true", exit: 0, log: "/tmp/v" }, verify_changes: { state: "failed", dirty: null, error: "B scan failed" }, errors: ["verify_changes failed: B scan failed"], changed_files: [], patch: "/tmp/change.patch", patch_sha256: "0".repeat(64), base_tree: "a".repeat(40), work_tree: "b".repeat(40) });
    const rDirtyRawPatch = makeRun("r-dirty-raw-patch", "finalized", "VERIFY_DIRTY", { verify: { command: "true", exit: 0, log: "/tmp/v" }, verify_changes: { state: "ok", dirty: true, paths: ["x"], diff_path: "/tmp/raw.patch" } });
    const rDirtyDotDotPatch = makeRun("r-dirty-dotdot-patch", "finalized", "VERIFY_DIRTY", { verify: { command: "true", exit: 0, log: "/tmp/v" }, verify_changes: { state: "ok", dirty: true, paths: ["x"], diff_path: "/tmp/missing/../verify.patch" } });
    const rFailedTrailPatch = makeRun("r-failed-trail-patch", "finalized", "FAILED", { changed_files: [], patch: join(realpathSync.native(runs), "r-failed-trail-patch", "change.patch") + "/", patch_sha256: "0".repeat(64), base_tree: "a".repeat(40), work_tree: "b".repeat(40) });
    const rFailedTrailLog = makeRun("r-failed-trail-log", "finalized", "FAILED", { sweep_ok: true, survivors: [], verify: { command: "true", exit: 0, log: join(realpathSync.native(runs), "r-failed-trail-log", "worker.verify") + "/" }, verify_changes: { state: "failed", dirty: null, error: "B scan failed" }, errors: ["verify_changes failed: B scan failed"], changed_files: [], patch: "/tmp/change.patch", patch_sha256: "0".repeat(64), base_tree: "a".repeat(40), work_tree: "b".repeat(40) });
    const rFailedOtherPatch = makeRun("r-failed-other-patch", "finalized", "FAILED", { changed_files: [], patch: join(realpathSync.native(runs), "other-run", "change.patch"), patch_sha256: "0".repeat(64), base_tree: "a".repeat(40), work_tree: "b".repeat(40) });
    const rDirtyTrailDiff = makeRun("r-dirty-trail-diff", "finalized", "VERIFY_DIRTY", { verify: { command: "true", exit: 0, log: "/tmp/v" }, verify_changes: { state: "ok", dirty: true, paths: ["x"], diff_path: join(realpathSync.native(runs), "r-dirty-trail-diff", "verify.patch") + "/" } });
    const rMaxRuntimeVcOk = makeRun("r-maxrt-vc-ok", "finalized", "MAX_RUNTIME", { execution: "timed_out", exit: 124, status: "timed_out_unknown", sweep_ok: true, survivors: [], verify: { command: "true", exit: 0, log: "/tmp/v" }, verify_changes: { state: "ok", dirty: true, paths: ["x"], diff_path: "/tmp/verify.patch" }, changed_files: [], patch: "/tmp/change.patch", patch_sha256: "0".repeat(64), base_tree: "a".repeat(40), work_tree: "b".repeat(40) });
    const rInterruptedVcOk = makeRun("r-intr-vc-ok", "finalized", "INTERRUPTED", { execution: "cancelled", exit: 130, status: "failed", sweep_ok: true, survivors: [], verify: { command: "true", exit: 0, log: "/tmp/v" }, verify_changes: { state: "ok", dirty: true, paths: ["x"], diff_path: "/tmp/verify.patch" }, changed_files: [], patch: "/tmp/change.patch", patch_sha256: "0".repeat(64), base_tree: "a".repeat(40), work_tree: "b".repeat(40) });
    const rFailedNulTarget = makeRun("r-failed-nul-target", "finalized", "FAILED", { target: `${stateDir}\0` });
    const rFailedBadSha = makeRun("r-failed-badsha", "finalized", "FAILED", { changed_files: [], patch: "/tmp/change.patch", patch_sha256: "bogus", base_tree: "a".repeat(40), work_tree: "b".repeat(40) });
    const rFailedNullWorkTree = makeRun("r-failed-nullwt", "finalized", "FAILED", { changed_files: [], patch: "/tmp/change.patch", patch_sha256: "0".repeat(64), base_tree: "a".repeat(40), work_tree: null });
    const rFailedBadChanged = makeRun("r-failed-badcf", "finalized", "FAILED", { changed_files: [123] });
    const rFailedOkSweepVerify7 = makeRun("r-failed-v7-novc", "finalized", "FAILED", { sweep_ok: true, survivors: [], verify: { command: "false", exit: 7, log: "/tmp/v" }, verify_changes: null, changed_files: [], patch: "/tmp/change.patch", patch_sha256: "0".repeat(64), base_tree: "a".repeat(40), work_tree: "b".repeat(40) });
    const rDirtyEmptyPath = makeRun("r-dirty-empty-path", "finalized", "VERIFY_DIRTY", { verify: { command: "true", exit: 0, log: "/tmp/v" }, verify_changes: { state: "ok", dirty: true, paths: [""], diff_path: "/tmp/verify.patch" } });
    const rDirtyDupPath = makeRun("r-dirty-dup-path", "finalized", "VERIFY_DIRTY", { verify: { command: "true", exit: 0, log: "/tmp/v" }, verify_changes: { state: "ok", dirty: true, paths: ["x", "x"], diff_path: "/tmp/verify.patch" } });
    const rDirtySameDiffPath = makeRun("r-dirty-same-diff", "finalized", "VERIFY_DIRTY", { verify: { command: "true", exit: 0, log: "/tmp/v" }, verify_changes: { state: "ok", dirty: true, paths: ["x"], diff_path: "/tmp/change.patch" } });
    const rFailedVerifyNullVc = makeRun("r-failed-vnull-vc", "finalized", "FAILED", { verify: null, verify_changes: { state: "ok", dirty: false, paths: [] } });
    const rFailedOkVerifyNoVc = makeRun("r-failed-vok-novc", "finalized", "FAILED", { sweep_ok: true, survivors: [], verify: { command: "true", exit: 0, log: "/tmp/v" }, verify_changes: null });
    const rVfNoPatch = makeRun("r-vf-nopatch", "finalized", "VERIFY_FAILED", { exit: 5, sweep_ok: true, survivors: [], verify: { command: "false", exit: 3, log: "/tmp/v" }, changed_files: null, patch: null, patch_sha256: null, base_tree: null, work_tree: null });
    const rCleanWithErrors = makeRun("r-clean-errors", "finalized", "CLEAN_RESULT", { errors: ["boom"] });
    const rDirtyIgnoredOverlap = makeRun("r-dirty-ignored-overlap", "finalized", "VERIFY_DIRTY", { verify: { command: "true", exit: 0, log: "/tmp/v" }, verify_changes: { state: "ok", dirty: true, paths: ["x"], ignored: ["x"], diff_path: "/tmp/verify.patch" } });
    const rVcOkWithError = makeRun("r-vc-ok-error", "finalized", "CLEAN_RESULT", { verify: { command: "true", exit: 0, log: "/tmp/v" }, verify_changes: { state: "ok", dirty: false, paths: [], error: "bad" } });
    const rNoSurvivors = makeRun("r-no-survivors", "finalized", "FAILED");
    writeJson(join(rNoSurvivors, "result.json"), (() => {
      const obj = makeResult("FAILED");
      delete obj.survivors;
      return obj;
    })(), oldDate);
    const rMinimal = join(runs, "r-minimal");
    mkdirSync(rMinimal, { recursive: true });
    writeJson(join(rMinimal, "result.json"), { outcome: "FAILED" }, oldDate);
    writeJson(join(rMinimal, "lifecycle.json"), { state: "finalized", pid: 999999, updated_at: oldIso }, oldDate);
    utimesSync(rMinimal, oldDate, oldDate);

    const extTarget = mkdtempSync(join(tmpdir(), "ds-gc-ext-"));
    const sym = join(runs, "r-sym");
    symlinkSync(extTarget, sym);

    const staleLock = join(locks, ".stale-dead");
    mkdirSync(staleLock);
    writeFileSync(join(staleLock, "pid"), "999999 dead gc\n");
    utimesSync(staleLock, oldDate, oldDate);

    const corruptLock = join(locks, ".new-corrupt");
    mkdirSync(corruptLock);
    writeFileSync(join(corruptLock, "pid"), "garbage\n");
    utimesSync(corruptLock, oldDate, oldDate);

    const hugeLock = join(locks, ".stale-huge");
    mkdirSync(hugeLock);
    writeFileSync(join(hugeLock, "pid"), "9999999999999999999999 dead gc\n");
    utimesSync(hugeLock, oldDate, oldDate);

    const hexLock = join(locks, ".stale-hex");
    mkdirSync(hexLock);
    writeFileSync(join(hexLock, "pid"), "0x999999 dead gc\n");
    utimesSync(hexLock, oldDate, oldDate);

    // Dry-run deletes nothing AND must not mutate locks/
    const freshState = mkdtempSync(join(tmpdir(), "ds-gc-ro-"));
    try {
      mkdirSync(join(freshState, "runs", "r-ro-applied"), { recursive: true });
      writeJson(join(freshState, "runs", "r-ro-applied", "result.json"), { outcome: "CLEAN_RESULT", schema_version: 2, target: freshState }, oldDate);
      writeJson(join(freshState, "runs", "r-ro-applied", "lifecycle.json"), { state: "applied", pid: 999999, updated_at: oldIso }, oldDate);
      runGc(freshState, { olderThanMs: 1000, dryRun: true, includeUnapplied: false });
      assert.equal(existsSync(join(freshState, "locks")), false);
    } finally {
      rmSync(freshState, { recursive: true, force: true });
    }

    const dry = runGc(stateDir, { olderThanMs: 1000, dryRun: true, includeUnapplied: false });
    assert.equal(dry.dry_run, true);
    assert.ok(existsSync(rApplied));
    assert.ok(existsSync(rFailed));
    assert.ok(existsSync(readerLog));

    // Real GC without --include-unapplied
    const res1 = runGc(stateDir, { olderThanMs: 1000, dryRun: false, includeUnapplied: false });
    assert.equal(res1.errors.length, 0);
    assert.ok(!existsSync(rFailedBSweep));
    assert.ok(existsSync(rActive));
    assert.ok(existsSync(rApplying));
    assert.ok(existsSync(rPartial));
    assert.ok(existsSync(rUnknown));
    assert.ok(existsSync(rBadDate));
    assert.ok(existsSync(rCorruptResult));
    assert.ok(existsSync(rClean));
    assert.ok(existsSync(rDirty));
    assert.ok(existsSync(unrelatedFile));
    assert.ok(existsSync(corruptLock));
    assert.ok(existsSync(sym));
    assert.ok(existsSync(extTarget));
    assert.ok(!existsSync(rApplied));
    assert.ok(!existsSync(rFailed));
    assert.ok(!existsSync(rFailedBScan));
    assert.ok(!existsSync(rFinalizedRefused));
    assert.ok(!existsSync(readerLog));
    assert.ok(!existsSync(staleLock));

    // Real GC WITH --include-unapplied still preserves active/applying/partial/unknown/corrupt
    const res2 = runGc(stateDir, { olderThanMs: 1000, dryRun: false, includeUnapplied: true });
    assert.equal(res2.errors.length, 0);
    assert.ok(existsSync(rActive));
    assert.ok(existsSync(rApplying));
    assert.ok(existsSync(rPartial));
    assert.ok(existsSync(rUnknown));
    assert.ok(existsSync(rBadDate));
    assert.ok(existsSync(rCorruptResult));
    assert.ok(existsSync(rUnknownOutcome));
    assert.ok(existsSync(rAppliedCorrupt));
    assert.ok(existsSync(rInconsistent));
    assert.ok(existsSync(rAppliedFailed));
    assert.ok(existsSync(rVfNull));
    assert.ok(existsSync(rVfBadSweep));
    assert.ok(existsSync(rVfWithVc));
    assert.ok(existsSync(rAppliedExit6));
    assert.ok(existsSync(rAppliedNoPatch));
    assert.ok(existsSync(rRefusedBadExit));
    assert.ok(existsSync(rRefusedWithCap));
    assert.ok(existsSync(rFailedEmptySurv));
    assert.ok(existsSync(rAppliedTimedOut));
    assert.ok(existsSync(rFailedBScanNoErr));
    assert.ok(existsSync(rFailedPatchNul));
    assert.ok(existsSync(rFailedPatchVerify));
    assert.ok(existsSync(rIdleWithVerify));
    assert.ok(existsSync(rUnrestrictedWithVerify));
    assert.ok(existsSync(rDirtyRawPatch));
    assert.ok(existsSync(rDirtyDotDotPatch));
    assert.ok(existsSync(rFailedTrailPatch));
    assert.ok(existsSync(rFailedTrailLog));
    assert.ok(existsSync(rFailedOtherPatch));
    assert.ok(existsSync(rDirtyTrailDiff));
    assert.ok(existsSync(rMaxRuntimeVcOk));
    assert.ok(existsSync(rInterruptedVcOk));
    assert.ok(existsSync(rFailedNulTarget));
    assert.ok(existsSync(rFailedBadSha));
    assert.ok(existsSync(rFailedNullWorkTree));
    assert.ok(existsSync(rFailedBadChanged));
    assert.ok(existsSync(rFailedOkSweepVerify7));
    assert.ok(existsSync(rDirtyEmptyPath));
    assert.ok(existsSync(rDirtyDupPath));
    assert.ok(existsSync(rDirtySameDiffPath));
    assert.ok(existsSync(rFailedVerifyNullVc));
    assert.ok(existsSync(rFailedOkVerifyNoVc));
    assert.ok(existsSync(rVfNoPatch));
    assert.ok(existsSync(rCleanWithErrors));
    assert.ok(existsSync(rDirtyIgnoredOverlap));
    assert.ok(existsSync(rVcOkWithError));
    assert.ok(existsSync(rNoSurvivors));
    assert.ok(existsSync(rMinimal));
    assert.ok(existsSync(unrelatedFile));
    assert.ok(existsSync(corruptLock));
    assert.ok(existsSync(hugeLock));
    assert.ok(existsSync(hexLock));
    assert.ok(!existsSync(rClean));
    assert.ok(!existsSync(rDirty));

    rmSync(extTarget, { recursive: true, force: true });
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("runGc reclaims expired detached non-worker runs and REFUSED runs while keeping truly malformed non-worker runs", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ds-gc-detached-roles-"));
  try {
    const runs = join(stateDir, "runs");
    mkdirSync(runs, { recursive: true });
    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    const oldIso = oldDate.toISOString();

    const makeNonWorker = (
      name: string,
      role: string,
      lifecycleState: string,
      overrides: Record<string, unknown> = {},
    ): string => {
      const dir = join(runs, name);
      mkdirSync(dir, { recursive: true });
      const base: Record<string, unknown> = {
        schema_version: 2,
        role,
        outcome: "CLEAN_RESULT",
        execution: "completed",
        verdict: role === "critic" ? "PASS" : null,
        exit: 0,
        status: "completed",
        errors: [],
        sweep_ok: true,
        survivors: [],
        changed_files: null,
        patch: null,
        patch_sha256: null,
        verify: null,
        verify_changes: null,
        ...overrides,
      };
      writeJson(join(dir, "result.json"), base, oldDate);
      writeJson(join(dir, "lifecycle.json"), { state: lifecycleState, pid: 999999, updated_at: oldIso }, oldDate);
      utimesSync(dir, oldDate, oldDate);
      return dir;
    };

    const rDirectClean = makeNonWorker("r-direct-clean", "direct", "finalized");
    const rExplorerClean = makeNonWorker("r-explorer-clean", "explorer", "finalized");
    const rReviewerClean = makeNonWorker("r-reviewer-clean", "reviewer", "finalized");
    const rCriticPass = makeNonWorker("r-critic-pass", "critic", "finalized", { verdict: "PASS", exit: 0 });
    const rCriticFix6 = makeNonWorker("r-critic-fix6", "critic", "finalized", { verdict: "FIX_NEEDED", exit: 6 });
    const rDirectFailed = makeNonWorker("r-direct-failed", "direct", "finalized", {
      outcome: "FAILED", execution: "failed", exit: 1, status: "failed", errors: ["boom"],
    });
    const rDirectRefused = makeNonWorker("r-direct-refused", "direct", "finalized", {
      outcome: "REFUSED", execution: "refused", exit: 2, status: "failed", errors: ["bad args"],
    });

    // Malformed non-worker runs must still be kept
    const rDirectApplied = makeNonWorker("r-direct-applied", "direct", "applied");
    const rDirectWithPatch = makeNonWorker("r-direct-patch", "direct", "finalized", { patch: "/tmp/change.patch" });
    const rDirectBadVerdict = makeNonWorker("r-direct-verdict", "direct", "finalized", { verdict: "DONE" });
    const rDirectCleanErr = makeNonWorker("r-direct-clean-err", "direct", "finalized", { errors: ["unexpected"] });

    // Without --include-unapplied, all valid non-worker runs are reclaimed (nothing to apply)
    const res = runGc(stateDir, { olderThanMs: 1000, dryRun: false, includeUnapplied: false, sandbox: "off" });
    assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
    assert.ok(!existsSync(rDirectClean));
    assert.ok(!existsSync(rExplorerClean));
    assert.ok(!existsSync(rReviewerClean));
    assert.ok(!existsSync(rCriticPass));
    assert.ok(!existsSync(rCriticFix6));
    assert.ok(!existsSync(rDirectFailed));
    assert.ok(!existsSync(rDirectRefused));

    assert.ok(existsSync(rDirectApplied));
    assert.ok(existsSync(rDirectWithPatch));
    assert.ok(existsSync(rDirectBadVerdict));
    assert.ok(existsSync(rDirectCleanErr));
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("runGc skips young and active starting detached runs without touching locks/", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ds-gc-nolock-"));
  try {
    const runs = join(stateDir, "runs");
    mkdirSync(runs, { recursive: true });
    const nowDate = new Date();
    const nowIso = nowDate.toISOString();

    // Freshly spawned detached run (no lifecycle.json yet, no result.json yet)
    const starting = join(runs, "20260101-000000-100-direct");
    mkdirSync(starting, { recursive: true });
    writeJson(join(starting, "detached.json"), {
      schema_version: 1,
      run: "20260101-000000-100-direct",
      role: "direct",
      pid: 999999,
      started_at: nowIso,
      state: "running",
      dir: stateDir,
      fail_on_verdict: false,
      json_mode: true,
      result_path: join(starting, "result.json"),
      stdout_log: join(starting, "detached.stdout.log"),
      stderr_log: join(starting, "detached.stderr.log"),
    }, nowDate);

    // Young active detached run (with lifecycle.json = active)
    const activeYoung = join(runs, "20260101-000001-101-explorer");
    mkdirSync(activeYoung, { recursive: true });
    writeJson(join(activeYoung, "detached.json"), {
      schema_version: 1,
      run: "20260101-000001-101-explorer",
      role: "explorer",
      pid: 999999,
      started_at: nowIso,
      state: "running",
      dir: stateDir,
      fail_on_verdict: false,
      json_mode: true,
      result_path: join(activeYoung, "result.json"),
      stdout_log: join(activeYoung, "detached.stdout.log"),
      stderr_log: join(activeYoung, "detached.stderr.log"),
    }, nowDate);
    writeJson(join(activeYoung, "lifecycle.json"), { state: "active", pid: 999999, updated_at: nowIso }, nowDate);

    // Young finalized run (newer than 7d TTL)
    const youngDone = join(runs, "20260101-000002-102-direct");
    mkdirSync(youngDone, { recursive: true });
    writeJson(join(youngDone, "result.json"), {
      schema_version: 2, role: "direct", outcome: "CLEAN_RESULT", execution: "completed",
      verdict: null, exit: 0, status: "completed", errors: [], sweep_ok: true, survivors: [],
      changed_files: null, patch: null, patch_sha256: null, verify: null, verify_changes: null,
    }, nowDate);
    writeJson(join(youngDone, "lifecycle.json"), { state: "finalized", pid: 999999, updated_at: nowIso }, nowDate);

    const res = runGc(stateDir, { olderThanMs: 60_000, dryRun: false, includeUnapplied: true, sandbox: "off" });
    assert.equal(res.deleted.length, 0);
    assert.equal(res.errors.length, 0);
    assert.equal(res.kept.length, 3);
    // Proof that GC took ZERO locks on starting/active/young runs: locks/ was not even created!
    assert.equal(existsSync(join(stateDir, "locks")), false);
    assert.ok(existsSync(starting));
    assert.ok(existsSync(activeYoung));
    assert.ok(existsSync(youngDone));
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("runGc reclaims expired provably dead SIGKILLed detached runs while preserving live/locked/young ones", { skip: process.platform === "win32" }, async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ds-gc-sigkill-"));
  const sleeper = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
  try {
    assert.ok(typeof sleeper.pid === "number" && sleeper.pid > 0);
    const runs = join(stateDir, "runs");
    mkdirSync(runs, { recursive: true });
    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    const oldIso = oldDate.toISOString();
    const nowDate = new Date();
    const nowIso = nowDate.toISOString();

    const makeDetached = (
      name: string,
      pid: number,
      date: Date,
      iso: string,
      lifecycle: { state: string; pid: number; updated_at: string; note?: string } | null,
    ): string => {
      const dir = join(runs, name);
      mkdirSync(dir, { recursive: true });
      writeJson(join(dir, "detached.json"), {
        schema_version: 1,
        run: name,
        role: "worker",
        pid,
        started_at: iso,
        state: "running",
        dir: stateDir,
        fail_on_verdict: false,
        json_mode: true,
        result_path: join(dir, "result.json"),
        stdout_log: join(dir, "detached.stdout.log"),
        stderr_log: join(dir, "detached.stderr.log"),
      }, date);
      if (lifecycle !== null) {
        writeJson(join(dir, "lifecycle.json"), lifecycle, date);
      }
      utimesSync(dir, date, date);
      return dir;
    };

    const deadActive = makeDetached("dead-active", 999999, oldDate, oldIso, {
      state: "active", pid: 999999, updated_at: oldIso,
    });
    const deadFinalizedCrashed = makeDetached("dead-finalized-crashed", 999999, oldDate, oldIso, {
      state: "finalized", pid: process.pid, updated_at: oldIso, note: "crashed",
    });
    const deadNoLifecycle = makeDetached("dead-no-lc", 999999, oldDate, oldIso, null);
    const reusedPid = makeDetached("reused-pid", sleeper.pid, oldDate, oldIso, {
      state: "active", pid: sleeper.pid, updated_at: oldIso,
    });

    const liveSentinel = makeDetached("live-self", process.pid, oldDate, oldIso, {
      state: "active", pid: process.pid, updated_at: oldIso,
    });
    const deadYoung = makeDetached("dead-young", 999999, nowDate, nowIso, {
      state: "active", pid: 999999, updated_at: nowIso,
    });
    const deadLocked = makeDetached("dead-locked", 999999, oldDate, oldIso, {
      state: "active", pid: 999999, updated_at: oldIso,
    });
    const releaseLiveLock = lock(stateDir, realpathSync.native(deadLocked), deadLocked, [], "worker");
    try {
      const res = runGc(stateDir, { olderThanMs: 60_000, dryRun: false, includeUnapplied: false, sandbox: "off" });
      assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
      assert.ok(!existsSync(deadActive), "dead active detached run should be reclaimed");
      assert.ok(!existsSync(deadFinalizedCrashed), "dead finalized(crashed) detached run should be reclaimed");
      assert.ok(!existsSync(deadNoLifecycle), "dead detached run without lifecycle should be reclaimed");
      assert.ok(!existsSync(reusedPid), "detached run whose PID was reused by unrelated process should be reclaimed");

      assert.ok(existsSync(liveSentinel), "live detached run must be kept");
      assert.ok(existsSync(deadYoung), "young dead detached run must be kept");
      assert.ok(existsSync(deadLocked), "dead detached run with live lock must be kept");
    } finally {
      releaseLiveLock();
    }
  } finally {
    sleeper.kill("SIGKILL");
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("runGc reports active/running lock reasons before applying/TTL reasons and cleans expired .release- lock leftovers", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ds-gc-lockorder-"));
  const targetDir = mkdtempSync(join(tmpdir(), "ds-gc-target-"));
  try {
    const runs = join(stateDir, "runs");
    const locks = join(stateDir, "locks");
    mkdirSync(runs, { recursive: true });
    mkdirSync(locks, { recursive: true });
    const nowDate = new Date();
    const nowIso = nowDate.toISOString();
    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);

    const makeWorkerRun = (name: string, lcState: string): string => {
      const dir = join(runs, name);
      mkdirSync(dir, { recursive: true });
      const realDir = realpathSync.native(dir);
      writeJson(join(dir, "result.json"), {
        schema_version: 2, role: "worker", outcome: "CLEAN_RESULT", execution: "completed",
        verdict: "DONE", exit: 0, status: "completed", errors: [], sweep_ok: true, survivors: [],
        changed_files: [], patch: join(realDir, "change.patch"), patch_sha256: "0".repeat(64),
        base_tree: "a".repeat(40), work_tree: "b".repeat(40), verify: null, verify_changes: null,
        target: realpathSync.native(targetDir),
      }, nowDate);
      writeJson(join(dir, "lifecycle.json"), { state: lcState, pid: process.pid, updated_at: nowIso }, nowDate);
      return dir;
    };

    makeWorkerRun("winner", "applying");
    makeWorkerRun("other", "finalized");

    const staleRelease = join(locks, `${"a".repeat(64)}.release-deadbeef`);
    mkdirSync(staleRelease);
    writeFileSync(join(staleRelease, "pid"), "999999 tok apply\n");
    utimesSync(staleRelease, oldDate, oldDate);

    const releaseTarget = lock(stateDir, realpathSync.native(targetDir), targetDir, [], "apply");
    try {
      const res = runGc(stateDir, { olderThanMs: 24 * 60 * 60 * 1000, dryRun: false, includeUnapplied: false, sandbox: "off" });
      assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
      for (const name of ["winner", "other"]) {
        const entry = res.kept.find((e) => e.name === name);
        assert.ok(entry !== undefined && /running|active/.test(entry.reason), `expected running/active reason for ${name}, got ${JSON.stringify(entry)}`);
      }
      assert.equal(existsSync(staleRelease), false, "expired dead-holder .release- leftover should be removed");
    } finally {
      releaseTarget();
    }
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(targetDir, { recursive: true, force: true });
  }
});

test("Astra #7: runGc resumes and deletes valid quarantined .gc-<hex>-<run> runs while still keeping corrupt or protected .gc- dirs", { skip: process.platform === "win32" }, () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ds-gc-quarantine-"));
  const extTarget = mkdtempSync(join(tmpdir(), "ds-gc-q-ext-"));
  try {
    const runs = join(stateDir, "runs");
    mkdirSync(runs, { recursive: true });
    const realRuns = realpathSync.native(runs);
    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    const oldIso = oldDate.toISOString();

    const makeWorkerRun = (
      origName: string,
      quarantinePrefix: string,
      lifecycleState: string,
      overrides: Record<string, unknown> = {},
    ): string => {
      const origDir = join(realRuns, origName);
      mkdirSync(join(origDir, "work"), { recursive: true });
      const base: Record<string, unknown> = {
        schema_version: 2,
        role: "worker",
        run: origName,
        work_dir: join(origDir, "work"),
        outcome: "CLEAN_RESULT",
        execution: "completed",
        verdict: "DONE",
        exit: 0,
        status: "completed",
        errors: [],
        sweep_ok: true,
        survivors: [],
        changed_files: [],
        patch: join(origDir, "change.patch"),
        patch_sha256: "0".repeat(64),
        base_tree: "a".repeat(40),
        work_tree: "b".repeat(40),
        verify: { command: "true", exit: 0, log: join(origDir, "worker.verify") },
        verify_changes: { state: "ok", dirty: false, paths: [] },
        target: stateDir,
        ...overrides,
      };
      writeJson(join(origDir, "result.json"), base, oldDate);
      const pid = lifecycleState === "active" ? process.pid : 999999;
      writeJson(join(origDir, "lifecycle.json"), { state: lifecycleState, pid, updated_at: oldIso }, oldDate);
      utimesSync(origDir, oldDate, oldDate);
      const quarantined = join(realRuns, `${quarantinePrefix}${origName}`);
      renameSync(origDir, quarantined);
      return quarantined;
    };

    // Valid quarantined expired applied run (simulates failed cleanup after renameSync)
    const qApplied = makeWorkerRun("r-applied-ok", ".gc-a1b2c3d4e5f6-", "applied");
    // Valid quarantined expired unapplied run (must obey --include-unapplied!)
    const qUnapplied = makeWorkerRun("r-clean-unapplied", ".gc-112233445566-", "finalized");
    // Valid quarantined dead detached run without result.json
    const qDeadDetachedOrig = join(realRuns, "dead-detached");
    mkdirSync(qDeadDetachedOrig, { recursive: true });
    writeJson(join(qDeadDetachedOrig, "detached.json"), {
      schema_version: 1,
      run: "dead-detached",
      role: "worker",
      pid: 999999,
      started_at: oldIso,
      state: "running",
      dir: stateDir,
      fail_on_verdict: false,
      json_mode: true,
      result_path: join(qDeadDetachedOrig, "result.json"),
      stdout_log: join(qDeadDetachedOrig, "detached.stdout.log"),
      stderr_log: join(qDeadDetachedOrig, "detached.stderr.log"),
    }, oldDate);
    writeJson(join(qDeadDetachedOrig, "lifecycle.json"), { state: "active", pid: 999999, updated_at: oldIso }, oldDate);
    const qDeadDetached = join(realRuns, ".gc-deadbeefcafe-dead-detached");
    renameSync(qDeadDetachedOrig, qDeadDetached);

    // Genuinely corrupt / forged / protected .gc- directories must STILL be kept safely!
    const qCorruptJson = join(realRuns, ".gc-abcdef123456-corrupt-json");
    mkdirSync(qCorruptJson, { recursive: true });
    writeFileSync(join(qCorruptJson, "result.json"), "{broken");
    writeJson(join(qCorruptJson, "lifecycle.json"), { state: "applied", pid: 999999, updated_at: oldIso }, oldDate);

    const qForgedPatch = makeWorkerRun("r-forged-patch", ".gc-abcdef123457-", "applied", {
      patch: join(realRuns, "other-run", "change.patch"),
    });
    const qForgedRun = makeWorkerRun("r-forged-run", ".gc-abcdef123458-", "applied", {
      run: "other-run",
    });
    const qForgedWorkDir = makeWorkerRun("r-forged-workdir", ".gc-abcdef123459-", "applied", {
      work_dir: "/etc/passwd",
    });
    const qProtectedActive = makeWorkerRun("r-active-q", ".gc-abcdef12345a-", "active");
    const qProtectedPartial = makeWorkerRun("r-partial-q", ".gc-abcdef12345b-", "partial");
    const qNestedPrefix = join(realRuns, ".gc-111111-.gc-222222-r-nested");
    mkdirSync(qNestedPrefix, { recursive: true });
    writeJson(join(qNestedPrefix, "result.json"), {
      schema_version: 2, role: "worker", outcome: "CLEAN_RESULT", execution: "completed",
      verdict: "DONE", exit: 0, status: "completed", errors: [], sweep_ok: true, survivors: [],
      changed_files: [], patch: join(realRuns, ".gc-222222-r-nested", "change.patch"),
      patch_sha256: "0".repeat(64), base_tree: "a".repeat(40), work_tree: "b".repeat(40),
      verify: null, verify_changes: null, target: stateDir,
    }, oldDate);
    writeJson(join(qNestedPrefix, "lifecycle.json"), { state: "applied", pid: 999999, updated_at: oldIso }, oldDate);

    const qSymlink = join(realRuns, ".gc-abcdef12345c-r-sym");
    symlinkSync(extTarget, qSymlink);

    // 1. Dry-run without --include-unapplied plans to delete qApplied and qDeadDetached, keeps everything else
    const dry = runGc(stateDir, { olderThanMs: 1000, dryRun: true, includeUnapplied: false, sandbox: "off" });
    assert.equal(dry.errors.length, 0);
    assert.ok(dry.deleted.some((e) => e.name === ".gc-a1b2c3d4e5f6-r-applied-ok"), JSON.stringify(dry));
    assert.ok(dry.deleted.some((e) => e.name === ".gc-deadbeefcafe-dead-detached"), JSON.stringify(dry));
    assert.ok(dry.kept.some((e) => e.name === ".gc-112233445566-r-clean-unapplied" && e.reason.includes("unapplied")));
    assert.ok(dry.kept.some((e) => e.name === ".gc-abcdef123456-corrupt-json"));
    assert.ok(dry.kept.some((e) => e.name === ".gc-abcdef123457-r-forged-patch"));
    assert.ok(dry.kept.some((e) => e.name === ".gc-abcdef123458-r-forged-run"));
    assert.ok(dry.kept.some((e) => e.name === ".gc-abcdef123459-r-forged-workdir"));
    assert.ok(dry.kept.some((e) => e.name === ".gc-abcdef12345a-r-active-q"));
    assert.ok(dry.kept.some((e) => e.name === ".gc-abcdef12345b-r-partial-q"));
    assert.ok(dry.kept.some((e) => e.name === ".gc-111111-.gc-222222-r-nested"));
    assert.ok(dry.kept.some((e) => e.name === ".gc-abcdef12345c-r-sym"));

    // 2. Real GC without --include-unapplied deletes qApplied and qDeadDetached only
    const res1 = runGc(stateDir, { olderThanMs: 1000, dryRun: false, includeUnapplied: false, sandbox: "off" });
    assert.equal(res1.errors.length, 0, JSON.stringify(res1.errors));
    assert.equal(existsSync(qApplied), false);
    assert.equal(existsSync(qDeadDetached), false);
    assert.equal(existsSync(qUnapplied), true);
    assert.equal(existsSync(qCorruptJson), true);
    assert.equal(existsSync(qForgedPatch), true);
    assert.equal(existsSync(qForgedRun), true);
    assert.equal(existsSync(qForgedWorkDir), true);
    assert.equal(existsSync(qProtectedActive), true);
    assert.equal(existsSync(qProtectedPartial), true);
    assert.equal(existsSync(qNestedPrefix), true);
    assert.equal(existsSync(qSymlink), true);
    assert.equal(existsSync(extTarget), true);

    // 3. Real GC WITH --include-unapplied deletes qUnapplied while STILL keeping all corrupt/forged/protected dirs
    const res2 = runGc(stateDir, { olderThanMs: 1000, dryRun: false, includeUnapplied: true, sandbox: "off" });
    assert.equal(res2.errors.length, 0, JSON.stringify(res2.errors));
    assert.equal(existsSync(qUnapplied), false);
    assert.equal(existsSync(qCorruptJson), true);
    assert.equal(existsSync(qForgedPatch), true);
    assert.equal(existsSync(qForgedRun), true);
    assert.equal(existsSync(qForgedWorkDir), true);
    assert.equal(existsSync(qProtectedActive), true);
    assert.equal(existsSync(qProtectedPartial), true);
    assert.equal(existsSync(qNestedPrefix), true);
    assert.equal(existsSync(qSymlink), true);
    assert.equal(existsSync(extTarget), true);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(extTarget, { recursive: true, force: true });
  }
});

test("Neon #2 + Astra #19: failed payload removal in GC quarantine preserves metadata and retry GC cleanly deletes .gc- dir", { skip: process.platform === "win32" }, () => {
  const req = createRequire(import.meta.url);
  const fsCjs = req("node:fs") as {
    unlinkSync: typeof import("node:fs").unlinkSync;
    chmodSync: typeof import("node:fs").chmodSync;
  };
  const origUnlink = fsCjs.unlinkSync;
  const origChmod = fsCjs.chmodSync;
  const stateDir = mkdtempSync(join(tmpdir(), "ds-gc-partial-quarantine-"));
  try {
    const runs = join(stateDir, "runs");
    mkdirSync(runs, { recursive: true });
    const realRuns = realpathSync.native(runs);
    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    const oldIso = oldDate.toISOString();

    // Case 1 (Astra #19): expired direct run where raw.json fails with EBUSY
    const directDir = join(realRuns, "r-direct-ebusy");
    mkdirSync(join(directDir, "tmp"), { recursive: true });
    writeFileSync(join(directDir, "tmp", "scratch.txt"), "tmp\n");
    writeFileSync(join(directDir, "raw.json"), "{\"raw\":true}\n");
    writeJson(join(directDir, "result.json"), {
      schema_version: 2,
      role: "direct",
      run: "r-direct-ebusy",
      outcome: "CLEAN_RESULT",
      execution: "completed",
      verdict: null,
      exit: 0,
      status: "completed",
      errors: [],
      sweep_ok: true,
      survivors: [],
      changed_files: null,
      patch: null,
      patch_sha256: null,
      verify: null,
      verify_changes: null,
    }, oldDate);
    writeJson(join(directDir, "lifecycle.json"), { state: "finalized", pid: 999999, updated_at: oldIso }, oldDate);
    writeJson(join(directDir, "detached.json"), {
      schema_version: 1,
      run: "r-direct-ebusy",
      role: "direct",
      pid: 999999,
      started_at: oldIso,
      state: "completed",
      dir: stateDir,
      fail_on_verdict: false,
      json_mode: true,
      result_path: join(directDir, "result.json"),
      stdout_log: join(directDir, "detached.stdout.log"),
      stderr_log: join(directDir, "detached.stderr.log"),
    }, oldDate);

    // Case 2 (Neon #2): expired applied worker run where work/locked-sub fails (chmod 0500 + blocked chmodSync)
    const workerDir = join(realRuns, "r-worker-rosub");
    const lockedSub = join(workerDir, "work", "locked-sub");
    mkdirSync(lockedSub, { recursive: true });
    writeFileSync(join(lockedSub, "file.txt"), "work\n");
    writeJson(join(workerDir, "result.json"), {
      schema_version: 2,
      role: "worker",
      run: "r-worker-rosub",
      work_dir: join(workerDir, "work"),
      outcome: "CLEAN_RESULT",
      execution: "completed",
      verdict: "DONE",
      exit: 0,
      status: "completed",
      errors: [],
      sweep_ok: true,
      survivors: [],
      changed_files: [],
      patch: join(workerDir, "change.patch"),
      patch_sha256: "0".repeat(64),
      base_tree: "a".repeat(40),
      work_tree: "b".repeat(40),
      verify: null,
      verify_changes: null,
      target: stateDir,
    }, oldDate);
    writeJson(join(workerDir, "lifecycle.json"), { state: "applied", pid: 999999, updated_at: oldIso }, oldDate);
    chmodSync(lockedSub, 0o500);

    let faultActive = true;
    fsCjs.unlinkSync = (function (this: unknown, p: Parameters<typeof origUnlink>[0]) {
      if (faultActive && String(p).endsWith("-r-direct-ebusy/raw.json")) {
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      }
      return origUnlink.call(this, p);
    }) as typeof origUnlink;
    fsCjs.chmodSync = (function (this: unknown, p: Parameters<typeof origChmod>[0], mode: Parameters<typeof origChmod>[1]) {
      if (faultActive && String(p).endsWith("-r-worker-rosub/work/locked-sub")) {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      }
      return origChmod.call(this, p, mode);
    }) as typeof origChmod;
    syncBuiltinESMExports();

    let firstRes;
    try {
      firstRes = runGc(stateDir, { olderThanMs: 1000, dryRun: false, includeUnapplied: false, sandbox: "off" });
    } finally {
      faultActive = false;
      fsCjs.unlinkSync = origUnlink;
      fsCjs.chmodSync = origChmod;
      syncBuiltinESMExports();
    }

    assert.equal(firstRes.errors.length, 2, JSON.stringify(firstRes));
    const qDirect = readdirSync(realRuns).find((n) => n.startsWith(".gc-") && n.endsWith("-r-direct-ebusy"));
    const qWorker = readdirSync(realRuns).find((n) => n.startsWith(".gc-") && n.endsWith("-r-worker-rosub"));
    assert.ok(qDirect !== undefined, "direct run should be quarantined");
    assert.ok(qWorker !== undefined, "worker run should be quarantined");
    // Metadata files MUST still exist inside both quarantined dirs
    assert.equal(existsSync(join(realRuns, qDirect!, "raw.json")), true);
    assert.equal(existsSync(join(realRuns, qDirect!, "lifecycle.json")), true);
    assert.equal(existsSync(join(realRuns, qDirect!, "result.json")), true);
    assert.equal(existsSync(join(realRuns, qDirect!, "detached.json")), true);
    assert.equal(existsSync(join(realRuns, qDirect!, "tmp")), false);
    assert.equal(existsSync(join(realRuns, qWorker!, "lifecycle.json")), true);
    assert.equal(existsSync(join(realRuns, qWorker!, "result.json")), true);

    // Clear read-only subdir bit and retry GC -> both .gc- dirs must be cleanly deleted!
    chmodSync(join(realRuns, qWorker!, "work", "locked-sub"), 0o700);
    const retryRes = runGc(stateDir, { olderThanMs: 1000, dryRun: false, includeUnapplied: false, sandbox: "off" });
    assert.equal(retryRes.errors.length, 0, JSON.stringify(retryRes));
    assert.equal(retryRes.deleted.some((e) => e.name === qDirect), true, JSON.stringify(retryRes));
    assert.equal(retryRes.deleted.some((e) => e.name === qWorker), true, JSON.stringify(retryRes));
    assert.deepEqual(readdirSync(realRuns), []);
  } finally {
    try {
      for (const e of readdirSync(join(stateDir, "runs"))) {
        const sub = join(stateDir, "runs", e, "work", "locked-sub");
        if (existsSync(sub)) chmodSync(sub, 0o700);
      }
    } catch {}
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("Neon #6: isDetachedPidDeadOrMismatched treats macOS empty-args zombie Z+ as dead while keeping empty-args live S+", { skip: process.platform === "win32" }, (t) => {
  if (process.platform === "linux") return;
  const stateDir = mkdtempSync(join(tmpdir(), "ds-gc-zombie-"));
  const zombieMockChild = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
  const liveEmptyArgsChild = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
  try {
    assert.ok(typeof zombieMockChild.pid === "number" && zombieMockChild.pid > 0);
    assert.ok(typeof liveEmptyArgsChild.pid === "number" && liveEmptyArgsChild.pid > 0);
    const runs = join(stateDir, "runs");
    mkdirSync(runs, { recursive: true });
    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    const oldIso = oldDate.toISOString();

    const makeDetached = (name: string, pid: number): string => {
      const dir = join(runs, name);
      mkdirSync(dir, { recursive: true });
      writeJson(join(dir, "detached.json"), {
        schema_version: 1,
        run: name,
        role: "worker",
        pid,
        started_at: oldIso,
        state: "running",
        dir: stateDir,
        fail_on_verdict: false,
        json_mode: true,
        result_path: join(dir, "result.json"),
        stdout_log: join(dir, "detached.stdout.log"),
        stderr_log: join(dir, "detached.stderr.log"),
      }, oldDate);
      writeJson(join(dir, "lifecycle.json"), { state: "active", pid, updated_at: oldIso }, oldDate);
      return dir;
    };

    const zombieDir = makeDetached("r-zombie-empty-args", zombieMockChild.pid);
    const liveDir = makeDetached("r-live-empty-args", liveEmptyArgsChild.pid);
    const origSpawnSync = cp.spawnSync;
    const mock = t.mock.method(cp, "spawnSync", (cmd: string, args?: readonly string[], opts?: unknown) => {
      if (cmd === "ps" && Array.isArray(args)) {
        const pidIdx = args.indexOf("-p");
        const targetPid = pidIdx >= 0 ? Number(args[pidIdx + 1]) : -1;
        if (targetPid === zombieMockChild.pid) {
          return { status: 0, stdout: "Z+\n", stderr: "", pid: 0, output: [], signal: null };
        }
        if (targetPid === liveEmptyArgsChild.pid) {
          return { status: 0, stdout: "S+\n", stderr: "", pid: 0, output: [], signal: null };
        }
      }
      return origSpawnSync(cmd, args as string[], opts as never);
    });
    syncBuiltinESMExports();
    try {
      const res = runGc(stateDir, { olderThanMs: 60_000, dryRun: false, includeUnapplied: false, sandbox: "off" });
      assert.equal(res.errors.length, 0, JSON.stringify(res));
      assert.equal(existsSync(zombieDir), false, "empty-args Z+ zombie detached run must be reclaimed");
      assert.equal(existsSync(liveDir), true, "empty-args non-zombie S+ detached run must be kept conservatively");
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  } finally {
    zombieMockChild.kill("SIGKILL");
    liveEmptyArgsChild.kill("SIGKILL");
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("Qwen B5 + Astra #4: GC handles starting/pid:0 placeholders, dead no-detached active runs, and .result.staged.json fallback", { skip: process.platform === "win32" }, (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "ds-gc-b5-a4-"));
  const liveForeground = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
  const zombieForeground = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
  try {
    assert.ok(typeof liveForeground.pid === "number" && liveForeground.pid > 0);
    assert.ok(typeof zombieForeground.pid === "number" && zombieForeground.pid > 0);
    const runs = join(stateDir, "runs");
    mkdirSync(runs, { recursive: true });
    const realRuns = realpathSync.native(runs);
    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    const oldIso = oldDate.toISOString();
    const nowDate = new Date();
    const nowIso = nowDate.toISOString();

    // 1. detached.json placeholder { state: "starting", pid: 0 }
    const makeStarting = (name: string, lcPid: number | null, date: Date, iso: string): string => {
      const dir = join(realRuns, name);
      mkdirSync(dir, { recursive: true });
      writeJson(join(dir, "detached.json"), {
        schema_version: 1,
        run: name,
        role: "worker",
        pid: 0,
        started_at: iso,
        state: "starting",
        dir: stateDir,
        fail_on_verdict: false,
        json_mode: true,
        result_path: join(dir, "result.json"),
        stdout_log: join(dir, "detached.stdout.log"),
        stderr_log: join(dir, "detached.stderr.log"),
      }, date);
      if (lcPid !== null) {
        writeJson(join(dir, "lifecycle.json"), { state: "active", pid: lcPid, updated_at: iso }, date);
      }
      return dir;
    };

    const startingDead = makeStarting("r-starting-dead", 999999, oldDate, oldIso);
    const startingLive = makeStarting("r-starting-live", liveForeground.pid, oldDate, oldIso);
    const startingYoung = makeStarting("r-starting-young", 999999, nowDate, nowIso);
    const startingNoLc = makeStarting("r-starting-nolc", null, oldDate, oldIso);

    // 2. Active run WITHOUT detached.json and WITHOUT result.json
    const makeNoDetachedActive = (name: string, lcPid: number, date: Date, iso: string): string => {
      const dir = join(realRuns, name);
      mkdirSync(dir, { recursive: true });
      writeJson(join(dir, "lifecycle.json"), { state: "active", pid: lcPid, updated_at: iso }, date);
      return dir;
    };

    const activeNoDetachedDead = makeNoDetachedActive("r-active-nodet-dead", 999999, oldDate, oldIso);
    const activeNoDetachedLive = makeNoDetachedActive("r-active-nodet-live", liveForeground.pid, oldDate, oldIso);
    const activeNoDetachedYoung = makeNoDetachedActive("r-active-nodet-young", 999999, nowDate, nowIso);
    const activeNoDetachedZombie = makeNoDetachedActive("r-active-nodet-zombie", zombieForeground.pid, oldDate, oldIso);

    // Active run with CORRUPT detached.json must be kept (not misclassified as no-detached)
    const activeCorruptDetached = makeNoDetachedActive("r-active-corrupt-det", 999999, oldDate, oldIso);
    writeFileSync(join(activeCorruptDetached, "detached.json"), "{corrupt");

    // 3. Astra #4: .result.staged.json fallback when result.json is absent
    const stagedDirect = join(realRuns, "r-staged-direct");
    mkdirSync(stagedDirect, { recursive: true });
    writeJson(join(stagedDirect, ".result.staged.json"), {
      schema_version: 2,
      role: "direct",
      run: "r-staged-direct",
      outcome: "CLEAN_RESULT",
      execution: "completed",
      verdict: null,
      exit: 0,
      status: "completed",
      errors: [],
      sweep_ok: true,
      survivors: [],
      changed_files: null,
      patch: null,
      patch_sha256: null,
      verify: null,
      verify_changes: null,
    }, oldDate);
    writeJson(join(stagedDirect, "lifecycle.json"), { state: "finalized", pid: 999999, updated_at: oldIso }, oldDate);
    writeJson(join(stagedDirect, "detached.json"), {
      schema_version: 1, run: "r-staged-direct", role: "direct", pid: 999999,
      started_at: oldIso, state: "completed", dir: stateDir, fail_on_verdict: false, json_mode: true,
      result_path: join(stagedDirect, "result.json"), stdout_log: join(stagedDirect, "o"), stderr_log: join(stagedDirect, "e"),
    }, oldDate);

    const makeStagedWorker = (name: string, lcState: string, outcome: string): string => {
      const dir = join(realRuns, name);
      mkdirSync(dir, { recursive: true });
      const clean = outcome === "CLEAN_RESULT";
      writeJson(join(dir, ".result.staged.json"), {
        schema_version: 2,
        role: "worker",
        run: name,
        outcome,
        execution: clean ? "completed" : "failed",
        verdict: clean ? "DONE" : null,
        exit: clean ? 0 : 1,
        status: clean ? "completed" : "failed",
        errors: clean ? [] : ["boom"],
        sweep_ok: clean,
        survivors: clean ? [] : [999999],
        changed_files: clean ? [] : null,
        patch: clean ? join(dir, "change.patch") : null,
        patch_sha256: clean ? "0".repeat(64) : null,
        base_tree: clean ? "a".repeat(40) : null,
        work_tree: clean ? "b".repeat(40) : null,
        verify: null,
        verify_changes: null,
        target: stateDir,
      }, oldDate);
      writeJson(join(dir, "lifecycle.json"), { state: lcState, pid: 999999, updated_at: oldIso }, oldDate);
      return dir;
    };

    const stagedWorkerClean = makeStagedWorker("r-staged-worker-clean", "finalized", "CLEAN_RESULT");
    const stagedWorkerFailed = makeStagedWorker("r-staged-worker-failed", "finalized", "FAILED");
    const stagedWorkerApplied = makeStagedWorker("r-staged-worker-applied", "applied", "CLEAN_RESULT");

    const stagedCorrupt = join(realRuns, "r-staged-corrupt");
    mkdirSync(stagedCorrupt, { recursive: true });
    writeFileSync(join(stagedCorrupt, ".result.staged.json"), "{broken");
    writeJson(join(stagedCorrupt, "lifecycle.json"), { state: "finalized", pid: 999999, updated_at: oldIso }, oldDate);

    const origSpawnSync = cp.spawnSync;
    const mock = process.platform === "linux"
      ? null
      : t.mock.method(cp, "spawnSync", (cmd: string, args?: readonly string[], opts?: unknown) => {
          if (cmd === "ps" && Array.isArray(args)) {
            const pidIdx = args.indexOf("-p");
            const targetPid = pidIdx >= 0 ? Number(args[pidIdx + 1]) : -1;
            if (targetPid === zombieForeground.pid) {
              return { status: 0, stdout: "Z+\n", stderr: "", pid: 0, output: [], signal: null };
            }
          }
          return origSpawnSync(cmd, args as string[], opts as never);
        });
    if (mock) syncBuiltinESMExports();
    try {
      const res1 = runGc(stateDir, { olderThanMs: 60_000, dryRun: false, includeUnapplied: false, sandbox: "off" });
      assert.equal(res1.errors.length, 0, JSON.stringify(res1));

      // Reclaimed without --include-unapplied:
      assert.equal(existsSync(startingDead), false, "expired dead starting/pid:0 run should be reclaimed");
      assert.equal(existsSync(activeNoDetachedDead), false, "expired dead active run without detached.json should be reclaimed");
      if (process.platform !== "linux") {
        assert.equal(existsSync(activeNoDetachedZombie), false, "expired zombie active run without detached.json should be reclaimed");
      }
      assert.equal(existsSync(stagedDirect), false, "expired direct run with .result.staged.json should be reclaimed");
      assert.equal(existsSync(stagedWorkerFailed), false, "expired failed worker run with .result.staged.json should be reclaimed");
      assert.equal(existsSync(stagedWorkerApplied), false, "expired applied worker run with .result.staged.json should be reclaimed");

      // Preserved without --include-unapplied:
      assert.equal(existsSync(startingLive), true, "starting/pid:0 with live launcher pid must be kept");
      assert.equal(existsSync(startingYoung), true, "young starting/pid:0 must be kept");
      assert.equal(existsSync(startingNoLc), true, "starting/pid:0 without lifecycle must be kept");
      assert.equal(existsSync(activeNoDetachedLive), true, "live foreground active run without detached.json must NOT be reclaimed");
      assert.equal(existsSync(activeNoDetachedYoung), true, "young active run without detached.json must be kept");
      assert.equal(existsSync(activeCorruptDetached), true, "active run with corrupt detached.json must be kept");
      assert.equal(existsSync(stagedWorkerClean), true, "unapplied worker CLEAN_RESULT in .result.staged.json must be protected without --include-unapplied");
      assert.equal(existsSync(stagedCorrupt), true, "corrupt .result.staged.json must be kept for manual cleanup");

      // With --include-unapplied, stagedWorkerClean is reclaimed while protected/corrupt stay kept
      const res2 = runGc(stateDir, { olderThanMs: 60_000, dryRun: false, includeUnapplied: true, sandbox: "off" });
      assert.equal(res2.errors.length, 0, JSON.stringify(res2));
      assert.equal(existsSync(stagedWorkerClean), false, "unapplied staged worker CLEAN_RESULT should be reclaimed with --include-unapplied");
      assert.equal(existsSync(activeNoDetachedLive), true);
      assert.equal(existsSync(startingLive), true);
      assert.equal(existsSync(stagedCorrupt), true);
    } finally {
      if (mock) {
        mock.mock.restore();
        syncBuiltinESMExports();
      }
    }
  } finally {
    liveForeground.kill("SIGKILL");
    zombieForeground.kill("SIGKILL");
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("M5 (Astra #8 / Qwen #2) + M9 (Astra #7) + M8 (Sol #8 / Astra #13): dead active staged runs, zombie locks, and metadata unlink failure quarantines", { skip: process.platform === "win32" }, (t) => {
  const req = createRequire(import.meta.url);
  const fsCjs = req("node:fs") as {
    unlinkSync: typeof import("node:fs").unlinkSync;
  };
  const origUnlink = fsCjs.unlinkSync;
  const stateDir = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-gc-p5p8-")));
  const zombieHolder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  const liveProc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  try {
    const runs = join(stateDir, "runs");
    mkdirSync(runs, { recursive: true });
    const realRuns = realpathSync.native(runs);
    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    const oldIso = oldDate.toISOString();

    const makeActiveStagedWorker = (name: string, pid: number, withDetached: boolean): string => {
      const dir = join(realRuns, name);
      mkdirSync(dir, { recursive: true });
      writeJson(join(dir, ".result.staged.json"), {
        schema_version: 2,
        role: "worker",
        run: name,
        outcome: "CLEAN_RESULT",
        execution: "completed",
        verdict: "DONE",
        exit: 0,
        status: "completed",
        errors: [],
        sweep_ok: true,
        survivors: [],
        changed_files: [],
        patch: join(dir, "change.patch"),
        patch_sha256: "0".repeat(64),
        base_tree: "a".repeat(40),
        work_tree: "b".repeat(40),
        verify: null,
        verify_changes: null,
        target: stateDir,
      }, oldDate);
      writeJson(join(dir, "lifecycle.json"), { state: "active", pid, updated_at: oldIso }, oldDate);
      if (withDetached) {
        writeJson(join(dir, "detached.json"), {
          schema_version: 1,
          run: name,
          role: "worker",
          pid,
          started_at: oldIso,
          state: "running",
          dir: stateDir,
          fail_on_verdict: false,
          json_mode: true,
          result_path: join(dir, "result.json"),
          stdout_log: join(dir, "o"),
          stderr_log: join(dir, "e"),
        }, oldDate);
      }
      return dir;
    };

    // 1. M5: Dead active run with .result.staged.json (detached + foreground) obeys unapplied protection instead of stranding in "protected state: active"
    const deadDetStaged = makeActiveStagedWorker("r-dead-active-staged-det", 999999, true);
    const deadFgStaged = makeActiveStagedWorker("r-dead-active-staged-fg", 999999, false);
    const liveFgStaged = makeActiveStagedWorker("r-live-active-staged-fg", liveProc.pid!, false);

    // Dead active direct run with .result.staged.json is reclaimed immediately without --include-unapplied
    const deadDetDirect = join(realRuns, "r-dead-active-staged-direct");
    mkdirSync(deadDetDirect, { recursive: true });
    writeJson(join(deadDetDirect, ".result.staged.json"), {
      schema_version: 2, role: "direct", run: "r-dead-active-staged-direct", outcome: "CLEAN_RESULT",
      execution: "completed", verdict: null, exit: 0, status: "completed", errors: [],
      sweep_ok: true, survivors: [], changed_files: null, patch: null, patch_sha256: null,
      verify: null, verify_changes: null,
    }, oldDate);
    writeJson(join(deadDetDirect, "lifecycle.json"), { state: "active", pid: 999999, updated_at: oldIso }, oldDate);
    writeJson(join(deadDetDirect, "detached.json"), {
      schema_version: 1, run: "r-dead-active-staged-direct", role: "direct", pid: 999999,
      started_at: oldIso, state: "running", dir: stateDir, fail_on_verdict: false, json_mode: true,
      result_path: join(deadDetDirect, "result.json"), stdout_log: join(deadDetDirect, "o"), stderr_log: join(deadDetDirect, "e"),
    }, oldDate);

    // 2. M9: Expired run holding a lock whose PID is a confirmed zombie Z+ is NOT blocked by GC
    const zombieLockedRun = join(realRuns, "r-zombie-locked-direct");
    mkdirSync(zombieLockedRun, { recursive: true });
    writeJson(join(zombieLockedRun, "result.json"), {
      schema_version: 2, role: "direct", run: "r-zombie-locked-direct", outcome: "CLEAN_RESULT",
      execution: "completed", verdict: null, exit: 0, status: "completed", errors: [],
      sweep_ok: true, survivors: [], changed_files: null, patch: null, patch_sha256: null,
      verify: null, verify_changes: null,
    }, oldDate);
    writeJson(join(zombieLockedRun, "lifecycle.json"), { state: "finalized", pid: 999999, updated_at: oldIso }, oldDate);
    const relZLock = lock(stateDir, zombieLockedRun, zombieLockedRun, [], "worker");
    const zLockInfo = inspectLock(stateDir, zombieLockedRun);
    writeFileSync(join(zLockInfo.path, "pid"), `${zombieHolder.pid!} deadbeef worker\n`, { mode: 0o600 });
    t.after(() => { try { relZLock(); } catch {} });

    const origSpawnSync = cp.spawnSync;
    const psMock = process.platform === "linux"
      ? null
      : t.mock.method(cp, "spawnSync", (cmd: string, args?: readonly string[], opts?: unknown) => {
          if (cmd === "ps" && Array.isArray(args)) {
            const pidIdx = args.indexOf("-p");
            const pid = pidIdx >= 0 ? Number(args[pidIdx + 1]) : -1;
            if (pid === zombieHolder.pid) {
              return { status: 0, stdout: "Z+\n", stderr: "", pid: 0, output: [], signal: null };
            }
          }
          return origSpawnSync(cmd, args as string[], opts as never);
        });
    if (psMock) syncBuiltinESMExports();
    try {
      // Without --include-unapplied: deadDetDirect & zombieLockedRun deleted; deadDetStaged/deadFgStaged kept as unapplied (NOT "protected state: active")
      const r1 = runGc(stateDir, { olderThanMs: 60_000, dryRun: false, includeUnapplied: false, sandbox: "off" });
      assert.equal(r1.errors.length, 0, JSON.stringify(r1));
      assert.equal(existsSync(deadDetDirect), false, "dead active direct run with staged result should be reclaimed");
      if (process.platform !== "linux") {
        assert.equal(existsSync(zombieLockedRun), false, "zombie Z+ worker lock must NOT block GC");
      }
      assert.equal(existsSync(deadDetStaged), true);
      assert.equal(existsSync(deadFgStaged), true);
      assert.equal(existsSync(liveFgStaged), true);
      const detKept = r1.kept.find((e) => e.name === "r-dead-active-staged-det");
      const fgKept = r1.kept.find((e) => e.name === "r-dead-active-staged-fg");
      const liveKept = r1.kept.find((e) => e.name === "r-live-active-staged-fg");
      assert.match(detKept?.reason ?? "", /unapplied CLEAN_RESULT/);
      assert.match(fgKept?.reason ?? "", /unapplied CLEAN_RESULT/);
      assert.match(liveKept?.reason ?? "", /protected state: active/);

      // With --include-unapplied: both dead active staged worker runs are reclaimed, live one stays kept!
      const r2 = runGc(stateDir, { olderThanMs: 60_000, dryRun: false, includeUnapplied: true, sandbox: "off" });
      assert.equal(r2.errors.length, 0, JSON.stringify(r2));
      assert.equal(existsSync(deadDetStaged), false, "dead active detached staged worker run must be reclaimed with --include-unapplied");
      assert.equal(existsSync(deadFgStaged), false, "dead active foreground staged worker run must be reclaimed with --include-unapplied");
      assert.equal(existsSync(liveFgStaged), true, "live active staged worker run must stay kept");
    } finally {
      if (psMock) {
        psMock.mock.restore();
        syncBuiltinESMExports();
      }
    }

    // 3. M8 (Sol #8 / Astra #13): EPERM on lifecycle.json unlink AND EIO on result.json unlink in quarantine must both resume cleanly on retry GC
    const makeExpiredDirect = (name: string): string => {
      const dir = join(realRuns, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "raw.json"), "{}\n");
      writeJson(join(dir, "result.json"), {
        schema_version: 2, role: "direct", run: name, outcome: "CLEAN_RESULT",
        execution: "completed", verdict: null, exit: 0, status: "completed", errors: [],
        sweep_ok: true, survivors: [], changed_files: null, patch: null, patch_sha256: null,
        verify: null, verify_changes: null,
      }, oldDate);
      writeJson(join(dir, "detached.json"), {
        schema_version: 1, run: name, role: "direct", pid: 999999,
        started_at: oldIso, state: "completed", dir: stateDir, fail_on_verdict: false, json_mode: true,
        result_path: join(dir, "result.json"), stdout_log: join(dir, "o"), stderr_log: join(dir, "e"),
      }, oldDate);
      writeJson(join(dir, "lifecycle.json"), { state: "finalized", pid: 999999, updated_at: oldIso }, oldDate);
      return dir;
    };

    makeExpiredDirect("r-fail-lc");
    makeExpiredDirect("r-fail-res");

    let injectFaults = true;
    fsCjs.unlinkSync = (function (this: unknown, p: Parameters<typeof origUnlink>[0]) {
      const s = String(p);
      if (injectFaults && s.includes("-r-fail-lc/") && s.endsWith("/lifecycle.json")) {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      }
      if (injectFaults && s.includes("-r-fail-res/") && s.endsWith("/result.json")) {
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      }
      return origUnlink.call(this, p);
    }) as typeof origUnlink;
    syncBuiltinESMExports();
    let failRes;
    try {
      failRes = runGc(stateDir, { olderThanMs: 60_000, dryRun: false, includeUnapplied: false, sandbox: "off" });
    } finally {
      injectFaults = false;
      fsCjs.unlinkSync = origUnlink;
      syncBuiltinESMExports();
    }
    assert.equal(failRes.errors.length, 2, JSON.stringify(failRes));

    const qLc = readdirSync(realRuns).find((n) => n.startsWith(".gc-") && n.endsWith("-r-fail-lc"));
    const qRes = readdirSync(realRuns).find((n) => n.startsWith(".gc-") && n.endsWith("-r-fail-res"));
    assert.ok(qLc !== undefined && qRes !== undefined);
    // r-fail-lc has ONLY lifecycle.json left (payload + result.json + detached.json already deleted)
    assert.deepEqual(readdirSync(join(realRuns, qLc!)), ["lifecycle.json"]);
    // r-fail-res stopped on result.json, preserving result.json + detached.json + lifecycle.json
    assert.equal(existsSync(join(realRuns, qRes!, "result.json")), true);
    assert.equal(existsSync(join(realRuns, qRes!, "detached.json")), true);
    assert.equal(existsSync(join(realRuns, qRes!, "lifecycle.json")), true);

    // Also add an empty .gc- quarantine directory (simulating rmdirSync failure after all files unlinked)
    const qEmpty = join(realRuns, ".gc-abcdef012345-r-empty");
    mkdirSync(qEmpty, { recursive: true });

    // Retry GC cleanly deletes all three quarantines (NOT stranded as corrupt!)
    const retryRes = runGc(stateDir, { olderThanMs: 60_000, dryRun: false, includeUnapplied: false, sandbox: "off" });
    assert.equal(retryRes.errors.length, 0, JSON.stringify(retryRes));
    assert.equal(existsSync(join(realRuns, qLc!)), false, "lifecycle-only quarantine must be resumed & deleted");
    assert.equal(existsSync(join(realRuns, qRes!)), false, "result-failed quarantine must be resumed & deleted");
    assert.equal(existsSync(qEmpty), false, "empty quarantine dir must be resumed & deleted");
  } finally {
    zombieHolder.kill("SIGKILL");
    liveProc.kill("SIGKILL");
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("P5.9 M1 + L3 + L1: GC recovers dead active runs with direct result.json, reclaims dead-holder .break locks, and matches 4-hex reader log stamps", () => {
  const stateDir = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-gc-p5p9-")));
  try {
    const runs = join(stateDir, "runs");
    const locks = join(stateDir, "locks");
    mkdirSync(runs, { recursive: true });
    mkdirSync(locks, { recursive: true });
    const realRuns = realpathSync.native(runs);
    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    const oldIso = oldDate.toISOString();

    // M1: dead active worker run with direct result.json (not staged) must NOT stick in protected state: active
    const deadActiveDirect = join(realRuns, "r-m1-dead-active-direct");
    mkdirSync(deadActiveDirect, { recursive: true });
    writeJson(join(deadActiveDirect, "result.json"), {
      schema_version: 2, role: "worker", run: "r-m1-dead-active-direct", outcome: "CLEAN_RESULT",
      execution: "completed", verdict: "DONE", exit: 0, status: "completed", errors: [],
      sweep_ok: true, survivors: [], changed_files: [], patch: join(deadActiveDirect, "change.patch"),
      patch_sha256: "0".repeat(64), base_tree: "a".repeat(40), work_tree: "b".repeat(40),
      verify: null, verify_changes: null, target: stateDir,
    }, oldDate);
    writeJson(join(deadActiveDirect, "lifecycle.json"), { state: "active", pid: 999999, updated_at: oldIso }, oldDate);

    // L3: dead-holder .break lock is reclaimed while live-holder .break lock stays kept
    const deadBreak = join(locks, `${"a".repeat(64)}.break`);
    mkdirSync(deadBreak);
    writeFileSync(join(deadBreak, "pid"), "999999 deadbeef apply\n");
    utimesSync(deadBreak, oldDate, oldDate);

    const liveBreak = join(locks, `${"b".repeat(64)}.break`);
    mkdirSync(liveBreak);
    writeFileSync(join(liveBreak, "pid"), `${process.pid} livebeef apply\n`);
    utimesSync(liveBreak, oldDate, oldDate);

    // L1: reader log with 4-hex runStamp suffix is matched and reclaimed
    const hexReaderLog = join(realRuns, "20200101-000000-123-a1b2-explorer.ndjson");
    writeFileSync(hexReaderLog, "{}\n");
    utimesSync(hexReaderLog, oldDate, oldDate);

    const r1 = runGc(stateDir, { olderThanMs: 60_000, dryRun: false, includeUnapplied: false, sandbox: "off" });
    assert.equal(r1.errors.length, 0, JSON.stringify(r1));
    assert.equal(existsSync(deadBreak), false, "expired dead-holder .break lock must be reclaimed");
    assert.equal(existsSync(liveBreak), true, "live-holder .break lock must be preserved");
    assert.equal(existsSync(hexReaderLog), false, "4-hex reader log must be reclaimed");
    assert.equal(existsSync(deadActiveDirect), true);
    const keptEntry = r1.kept.find((e) => e.name === "r-m1-dead-active-direct");
    assert.match(keptEntry?.reason ?? "", /unapplied CLEAN_RESULT/);

    const r2 = runGc(stateDir, { olderThanMs: 60_000, dryRun: false, includeUnapplied: true, sandbox: "off" });
    assert.equal(r2.errors.length, 0, JSON.stringify(r2));
    assert.equal(existsSync(deadActiveDirect), false, "dead active direct result.json run must be reclaimed with --include-unapplied");
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("FINAL-r16 B3 (Astra H3): runGc keeps detached worker run whose result.json claims role=direct", () => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "ds-gc-r16-")));
  const runs = join(stateDir, "runs");
  const runId = "20200101-000000-r16-worker";
  const runDir = join(runs, runId);
  mkdirSync(runDir, { recursive: true });
  const oldDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const oldIso = oldDate.toISOString();
  try {
    writeJson(join(runDir, "lifecycle.json"), { state: "finalized", pid: 999999, updated_at: oldIso }, oldDate);
    writeJson(join(runDir, "detached.json"), {
      schema_version: 1,
      run: runId,
      role: "worker",
      pid: 999999,
      started_at: oldIso,
      state: "completed",
      dir: stateDir,
      fail_on_verdict: false,
      json_mode: true,
      result_path: join(runDir, "result.json"),
      stdout_log: join(runDir, "detached.stdout.log"),
      stderr_log: join(runDir, "detached.stderr.log"),
    }, oldDate);
    writeJson(join(runDir, "result.json"), {
      schema_version: 2,
      role: "direct",
      run: runId,
      outcome: "CLEAN_RESULT",
      execution: "completed",
      verdict: null,
      exit: 0,
      status: "completed",
      sweep_ok: true,
      survivors: [],
      changed_files: null,
      patch: null,
      patch_sha256: null,
      verify: null,
      verify_changes: null,
      errors: [],
      text: "spoofed direct",
    }, oldDate);
    const res = runGc(stateDir, { olderThanMs: 1000, dryRun: true, includeUnapplied: false, sandbox: "off" });
    assert.equal(res.deleted.some((e) => e.name === runId), false, "role-mismatched detached worker must NOT be deleted");
    const kept = res.kept.find((e) => e.name === runId);
    assert.ok(kept !== undefined);
    assert.match(kept.reason, /corrupt\/inconsistent/);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("FINAL-r17b Option A (Astra #4): runGc keeps timestamped -critic run without detached.json when result.json claims role=worker", () => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "ds-gc-r17b-")));
  const runs = join(stateDir, "runs");
  const runId = "20200101-000000-1234-a1b2-critic";
  const runDir = join(runs, runId);
  mkdirSync(runDir, { recursive: true });
  const oldDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const oldIso = oldDate.toISOString();
  try {
    writeJson(join(runDir, "lifecycle.json"), { state: "finalized", pid: 999999, updated_at: oldIso }, oldDate);
    writeJson(join(runDir, "result.json"), {
      schema_version: 2,
      role: "worker",
      run: runId,
      outcome: "CLEAN_RESULT",
      execution: "completed",
      verdict: "DONE",
      exit: 0,
      status: "completed",
      sweep_ok: true,
      survivors: [],
      changed_files: [],
      patch: join(runDir, "change.patch"),
      patch_sha256: "0".repeat(64),
      base_tree: "a".repeat(40),
      work_tree: "b".repeat(40),
      verify: null,
      verify_changes: null,
      errors: [],
      target: stateDir,
    }, oldDate);
    const res = runGc(stateDir, { olderThanMs: 1000, dryRun: true, includeUnapplied: true, sandbox: "off" });
    assert.equal(res.deleted.some((e) => e.name === runId), false, "role-mismatched timestamped -critic run must NOT be deleted");
    const kept = res.kept.find((e) => e.name === runId);
    assert.ok(kept !== undefined);
    assert.match(kept.reason, /corrupt\/inconsistent/);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("win32 native: runGc recognizes live vs dead detached Windows PIDs via CIM without spawning ps", { skip: process.platform !== "win32" }, async () => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "ds-gc-win32-cim-")));
  const runs = join(stateDir, "runs");
  const liveRunId = "20200101-000000-1234-live-worker";
  const deadRunId = "20200101-000000-1234-dead-worker";
  const liveDir = join(runs, liveRunId);
  const deadDir = join(runs, deadRunId);
  mkdirSync(liveDir, { recursive: true });
  mkdirSync(deadDir, { recursive: true });
  const oldDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const oldIso = oldDate.toISOString();
  const child = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 10000);", "--", "--internal-detached-run", liveRunId],
    { stdio: "ignore", windowsHide: true },
  );
  try {
    assert.ok(typeof child.pid === "number" && child.pid > 0);
    writeJson(join(liveDir, "lifecycle.json"), { state: "active", pid: child.pid, updated_at: oldIso }, oldDate);
    writeJson(join(liveDir, "detached.json"), {
      schema_version: 1,
      run: liveRunId,
      role: "worker",
      pid: child.pid,
      started_at: oldIso,
      state: "running",
      dir: stateDir,
      fail_on_verdict: false,
      json_mode: true,
      result_path: join(liveDir, "result.json"),
      stdout_log: join(liveDir, "detached.stdout.log"),
      stderr_log: join(liveDir, "detached.stderr.log"),
    }, oldDate);

    writeJson(join(deadDir, "lifecycle.json"), { state: "active", pid: 999999, updated_at: oldIso }, oldDate);
    writeJson(join(deadDir, "detached.json"), {
      schema_version: 1,
      run: deadRunId,
      role: "worker",
      pid: 999999,
      started_at: oldIso,
      state: "running",
      dir: stateDir,
      fail_on_verdict: false,
      json_mode: true,
      result_path: join(deadDir, "result.json"),
      stdout_log: join(deadDir, "detached.stdout.log"),
      stderr_log: join(deadDir, "detached.stderr.log"),
    }, oldDate);

    const res = runGc(stateDir, { olderThanMs: 1000, dryRun: true, includeUnapplied: true, sandbox: "off" });
    assert.equal(res.kept.some((e) => e.name === liveRunId && e.reason.includes("active")), true);
    assert.equal(res.deleted.some((e) => e.name === deadRunId), true);
  } finally {
    try { child.kill(); } catch {}
    rmSync(stateDir, { recursive: true, force: true });
  }
});
