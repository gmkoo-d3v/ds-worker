import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { armDeadlineTimer, runWithWatchdog } from "../../src/platform/process-watchdog.mts";

test("exactEnv: true strips parent secrets while preserving explicit env and PWD", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-watchdog-exact-"));
  const saved = process.env.DS_SECRET_SENTINEL;
  process.env.DS_SECRET_SENTINEL = "TOP_SECRET_VALUE";
  try {
    const out = join(dir, "out");
    const err = join(dir, "err");
    const r = await runWithWatchdog(
      [process.execPath, "-e", "process.stdout.write(JSON.stringify(process.env))"],
      { cwd: dir, stdout: out, stderr: err, env: { ALLOWED_KEY: "ok" }, exactEnv: true },
      { idle: 0, max: 10, progress: 0 },
      new AbortController().signal,
    );
    assert.equal(r.code, 0);
    const seen = JSON.parse(readFileSync(out, "utf8")) as Record<string, string>;
    assert.equal(seen.DS_SECRET_SENTINEL, undefined);
    assert.equal(seen.ALLOWED_KEY, "ok");
    assert.equal(seen.PWD, dir);
  } finally {
    if (saved === undefined) delete process.env.DS_SECRET_SENTINEL;
    else process.env.DS_SECRET_SENTINEL = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("exactEnv omitted retains existing inherited environment behavior", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-watchdog-inherit-"));
  const saved = process.env.DS_SECRET_SENTINEL;
  process.env.DS_SECRET_SENTINEL = "INHERITED_OK";
  try {
    const out = join(dir, "out");
    const err = join(dir, "err");
    const r = await runWithWatchdog(
      [process.execPath, "-e", "process.stdout.write(JSON.stringify(process.env))"],
      { cwd: dir, stdout: out, stderr: err, env: { EXTRA: "1" } },
      { idle: 0, max: 10, progress: 0 },
      new AbortController().signal,
    );
    assert.equal(r.code, 0);
    const seen = JSON.parse(readFileSync(out, "utf8")) as Record<string, string>;
    assert.equal(seen.DS_SECRET_SENTINEL, "INHERITED_OK");
    assert.equal(seen.EXTRA, "1");
    assert.equal(seen.PWD, dir);
  } finally {
    if (saved === undefined) delete process.env.DS_SECRET_SENTINEL;
    else process.env.DS_SECRET_SENTINEL = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deadlineMs shorter than 200ms poll interval still returns exit 124 max-runtime", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-watchdog-dl-"));
  try {
    const out = join(dir, "out");
    const err = join(dir, "err");
    const deadlineMs = performance.now() + 75;
    const r = await runWithWatchdog(
      [process.execPath, "-e", "setTimeout(() => {}, 140)"],
      { cwd: dir, stdout: out, stderr: err },
      { idle: 0, max: 10, progress: 0, deadlineMs },
      new AbortController().signal,
    );
    assert.equal(r.code, 124);
    assert.equal(r.givenUp, "max-runtime");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("armDeadlineTimer handles delays larger than 32-bit signed int without overflowing", async () => {
  let fired = false;
  const cancel = armDeadlineTimer(performance.now() + 2_592_000_000, () => { fired = true; });
  await new Promise((resolve) => setTimeout(resolve, 30));
  cancel();
  assert.equal(fired, false);
});
