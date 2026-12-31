import "./isolated-env.mts";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { createHash } from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runAgentLoop } from "../../src/runtime/agent-loop.mts";
import { applyRun, lock, writeLifecycle } from "../../src/apply/apply.mts";
import { buildRedactor, readConfigSnapshot, redactJsonValue, resolveRoleConfig } from "../../src/config/config.mts";
import { runGc } from "../../src/gc/gc.mts";
import { HelperSweepError, runHelperInSandbox } from "../../src/hands/hands.mts";
import { callChatCompletions, HttpClientError } from "../../src/http/http-client.mts";
import { validateWorkerResultV2 } from "../../src/outcome/outcome.mts";
import { SetupError, updateConfigFileAtomic } from "../../src/setup/setup.mts";
import { capture, captureVerifyChanges } from "../../src/workspace/capture.mts";
import { scanTree } from "../../src/workspace/isolated-copy.mts";
import { finalSweep, parseTable, snapshotOf, sweep } from "../../src/platform/process-sweep.mts";
import { DeadlineExceeded } from "../../src/platform/process-watchdog.mts";

const scratch = () => realpathSync.native(mkdtempSync(join(process.env.HOME!, "integration-")));

test("verify scan propagates an expired deadline even with a valid stage A", () => {
  const root = scratch();
  mkdirSync(join(root, "base"));
  mkdirSync(join(root, "work"));
  writeFileSync(join(root, "work", "added"), "stage A");
  const stage = capture(root, scanTree(join(root, "base"), []).scan, []);
  assert.throws(() => captureVerifyChanges(root, stage.postScan, stage, false, 0), DeadlineExceeded);
  assert.equal(captureVerifyChanges(root, stage.postScan, stage).dirty, false);
});

test("sweeps distrust partial tables before and after signalling but allow an unknown cross-UID session", { skip: process.platform === "win32" }, async (t) => {
  const leader = process.pid + 1000;
  const child = leader + 1;
  const row = (pid: number, pgid: number) => `${pid} 1 ${pgid} -1 S Thu Dec 10 10:00:00 2026\n`;
  const unrelated = row(42, 42);
  const partial = unrelated + "?\n";
  const tables = [unrelated, unrelated, partial, partial, partial + row(child, leader), row(child, leader), partial];
  const ps = t.mock.method(cp, "spawnSync", () => ({ status: 0, stdout: tables.shift() }));
  const signals: number[] = [];
  t.mock.method(process, "kill", (pid: number) => { signals.push(pid); return true; });
  syncBuiltinESMExports();
  try {
    const leaders = new Set([leader]);
    assert.equal(parseTable(unrelated)?.degraded, true);
    assert.equal(parseTable(unrelated)?.malformed, false);
    assert.equal(parseTable(partial)?.malformed, true);
    assert.deepEqual(finalSweep(leaders), { ok: true, survivors: [] });
    assert.deepEqual(await sweep(leader, new Map(), false), { ok: true, survivors: [] });
    assert.deepEqual(finalSweep(leaders), { ok: false, survivors: [leader] });
    assert.deepEqual(await sweep(leader, new Map(), false), { ok: false, survivors: [leader] });
    assert.deepEqual(await sweep(leader, new Map(), true), { ok: false, survivors: [leader] });
    assert.deepEqual(signals, []);
    assert.deepEqual(await sweep(leader, new Map(), true), { ok: false, survivors: [child] });
    assert.deepEqual(signals, [child]);
    assert.equal(tables.length, 0);
    // Even a later good listing must not inherit a target from a dropped row,
    // and sweep must fail closed when the snapshot listing was malformed or null.
    tables.push(partial + row(child, leader), row(child, 42));
    const snapshot = snapshotOf(leader);
    assert.deepEqual(await sweep(leader, snapshot, false), { ok: false, survivors: [leader] });
    assert.deepEqual(signals, [child]);
    assert.equal(tables.length, 0);

    // A failed ps invocation (status !== 0 -> null table) also taints the snapshot.
    ps.mock.mockImplementationOnce(() => ({ status: 1, stdout: "" }));
    const nullSnap = snapshotOf(leader);
    tables.push(row(child, 42));
    assert.deepEqual(await sweep(leader, nullSnap, false), { ok: false, survivors: [leader] });
    assert.deepEqual(signals, [child]);
    assert.equal(tables.length, 0);

    // When a tainted snapshot still sees and kills a live child, survivors reports killed PIDs.
    tables.push(partial, row(child, leader), row(child, 42));
    const killSnap = snapshotOf(leader);
    assert.deepEqual(await sweep(leader, killSnap, false), { ok: false, survivors: [child] });
    assert.deepEqual(signals, [child, child]);
    assert.equal(tables.length, 0);
  } finally {
    ps.mock.restore();
    syncBuiltinESMExports();
  }
});

type Request = { url: string; body: Record<string, unknown> };
async function chaos(t: TestContext, respond: (res: ServerResponse, hit: number) => void) {
  const requests: Request[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url!, body: JSON.parse(Buffer.concat(chunks).toString()) });
    respond(res, requests.length);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const endpoint = "http://127.0.0.1:" + addr.port + "/v1";
  return { requests, endpoint, model: "mock", messages: [] };
}

function json(res: ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

test("HTTP status and Retry-After alone never replay a paid POST", async (t) => {
  const codes = [429, 500, 502, 400, 401];
  let status = codes[0]!;
  const opts = await chaos(t, (res) => {
    res.setHeader("Retry-After", "1");
    json(res, { error: { message: "generic failure secret" } }, status);
  });
  for (const code of codes) {
    status = code;
    const before = opts.requests.length;
    await assert.rejects(callChatCompletions({ ...opts, apiKey: "secret", idleTimeoutMs: 3000 }), (err) => {
      assert.ok(err instanceof HttpClientError);
      assert.equal(err.status, code);
      assert.doesNotMatch(err.message, /secret/);
      return true;
    });
    assert.equal(opts.requests.length, before + 1);
  }
});

test("fallback retries change one rejected option at a time and stop after non-streaming", async (t) => {
  const reasons = ["unsupported max_tokens", "unknown parameter: stream_options", "streaming disabled"];
  const opts = await chaos(t, (res, n) => {
    if (n <= reasons.length) return json(res, { error: { message: reasons[n - 1] } }, 400);
    json(res, { choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
  });
  const result = await callChatCompletions({ ...opts, maxOutputTokens: 73 });
  assert.equal(result.mode, "fallback");
  assert.deepEqual(opts.requests.map(({ body: b }) =>
    [b.stream, !!b.stream_options, b.max_tokens, b.max_completion_tokens]), [
    [true, true, 73, undefined], [true, true, undefined, 73],
    [true, false, undefined, 73], [false, false, undefined, 73],
  ]);
});

test("a mid-stream reset never returns partial content or triggers a replay", async (t) => {
  let active: ServerResponse;
  const opts = await chaos(t, (res) => {
    active = res;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"incomplete"}}]}\n\n');
  });
  let received = false;
  await assert.rejects(callChatCompletions({ ...opts, idleTimeoutMs: 3000, onProgress() {
    received = true;
    active.destroy();
  } }));
  assert.equal(received, true);
  assert.equal(opts.requests.length, 1);
});

test("a stalled stream of comments gets an idle timeout, not a fallback", async (t) => {
  const opts = await chaos(t, (res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(": keepalive\n\n");
    const interval = setInterval(() => res.write(": keepalive\n\n"), 15);
    res.on("close", () => clearInterval(interval));
  });
  await assert.rejects(callChatCompletions({ ...opts, idleTimeoutMs: 250, deadlineMs: performance.now() + 4000 }),
    { abortReason: "idle" });
  assert.equal(opts.requests.length, 1);
});

function zeroTool(endpoint: string, role: "direct" | "critic", wire: "chat" | "responses") {
  const config = resolveRoleConfig(role, readConfigSnapshot(join(scratch(), "absent")), { endpoint, model: "mock", wire }, {});
  return runAgentLoop({
    config: { ...config, contextWindow: 32768, maxOutputTokens: 128, tokenBudget: 10000 },
    task: "Read", attachments: [{ path: "test", content: "doc", bytes: 3 }],
    cancel: new AbortController().signal, redact: buildRedactor(["secret"]), idleTimeoutMs: 3000,
  });
}

for (const wire of ["responses", "chat"] as const) {
  test(wire + " errors charge usage and enforce the same post-request budget as success", async (t) => {
    let amount = 13;
    const opts = await chaos(t, (res) => {
      const body = { error: { message: "secret" }, usage: { input_tokens: amount, output_tokens: 3 } };
      if (wire === "responses") return json(res, body);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end("data: " + JSON.stringify(body) + "\n\n");
    });
    const failed = await zeroTool(opts.endpoint, "direct", wire);
    assert.equal(failed.spentTokens, 16);
    assert.equal(failed.exitCode, 1);
    assert.doesNotMatch(failed.errors.join(" "), /secret/);
    amount = 10000;
    const exceeded = await zeroTool(opts.endpoint, "critic", wire);
    assert.equal(exceeded.spentTokens, 10003);
    assert.equal(exceeded.outcome, "TOKEN_BUDGET_EXCEEDED");
    assert.equal(opts.requests.length, 2);
    assert.ok(opts.requests.every((req) => req.url === (wire === "chat" ? "/v1/chat/completions" : "/v1/responses")));
  });
}

test("critic has no tools, rejects attempted writes and requires a leading verdict", async (t) => {
  const path = join(scratch(), "immutable");
  writeFileSync(path, "before");
  const tool = { id: "a", function: { name: "write", arguments: JSON.stringify({ path, content: "bad" }) } };
  const opts = await chaos(t, (res, n) => {
    const message = n === 1 ? { tool_calls: [tool], content: "VERDICT: PASS" }
      : { content: n === 2 ? "preface\nVERDICT: PASS" : "VERDICT: FIX_NEEDED\nreason" };
    json(res, { choices: [{ message, finish_reason: n === 1 ? "tool_calls" : "stop" }] });
  });
  for (const expected of ["MODEL_PROTOCOL_ERROR", "FINAL_ARTIFACT_MISSING", "CLEAN_RESULT"]) {
    const res = await zeroTool(opts.endpoint, "critic", "chat");
    assert.equal(res.outcome, expected);
    assert.equal(res.verdict, expected === "CLEAN_RESULT" ? "FIX_NEEDED" : null);
    assert.equal(res.toolCallsExecuted, 0);
  }
  assert.ok(opts.requests.every((r) => !("tools" in r.body)));
  assert.equal(readFileSync(path, "utf8"), "before");
});

function gitRun(renameOnly = false) {
  const root = scratch();
  const state = join(root, "worker-state");
  const run = join(state, "runs", "patch-worker");
  const target = join(root, "worker-project");
  const base = join(run, "base");
  const work = join(run, "work");
  for (const path of [target, base, work]) mkdirSync(path, { recursive: true });
  cp.execFileSync("git", ["init", "-q", target]);
  for (const dir of [base, target]) writeFileSync(join(dir, "worker.txt"), "old\n");
  writeFileSync(join(work, renameOnly ? "WORKER.txt" : "worker.txt"), "worker patch\n");
  const stage = capture(run, scanTree(base, []).scan, []);
  writeLifecycle(run, "finalized");
  const record = {
    schema_version: 2, role: "worker", outcome: "CLEAN_RESULT", execution: "completed", verdict: "DONE",
    exit: 0, status: "completed", sweep_ok: true, survivors: [], verify: null, verify_changes: null,
    errors: [], target, patch: stage.patch, patch_sha256: stage.sha256, changed_files: stage.changed,
    base_tree: stage.baseTree, work_tree: stage.workTree,
  };
  const save = (data: unknown) => writeFileSync(join(run, "result.json"), JSON.stringify(data));
  const apply = (allowDirty = false) => applyRun(run, target, false, state, allowDirty, "off");
  return { run, work, state, target, stage, record, save, apply };
}

test("dirty verification, verdict and base drift gates protect raw patch A through redaction and apply", () => {
  const { run, work, target, stage, record, save, apply } = gitRun();
  const file = join(target, "worker.txt");
  const raw = readFileSync(stage.patch);
  assert.match(raw.toString(), /\+worker patch/);
  assert.equal(createHash("sha256").update(raw).digest("hex"), record.patch_sha256);
  writeFileSync(join(work, "patch.txt"), "verify only");
  const verify_changes = captureVerifyChanges(run, stage.postScan, stage);
  assert.equal(verify_changes.dirty, true);
  const dirty = {
    ...record, outcome: "VERIFY_DIRTY", verify_changes,
    verify: { command: "echo worker", log: join(run, "worker.verify"), exit: 0 },
  };
  const redact = buildRedactor(["worker", "patch"]);
  const safe = redactJsonValue(dirty, redact, { preserveApplyPaths: true });
  assert.ok(validateWorkerResultV2(safe).ok);
  const publicJson = redactJsonValue(dirty, redact) as typeof dirty;
  assert.deepEqual(publicJson.changed_files, ["[REDACTED].txt"]);
  assert.deepEqual(publicJson.verify_changes.paths, ["[REDACTED].txt"]);
  assert.equal(publicJson.patch, dirty.patch);
  assert.equal(publicJson.patch_sha256, createHash("sha256").update(raw).digest("hex"));
  save({ ...dirty, verdict: "PARTIAL" });
  assert.match(apply(true).message, /only DONE/);
  save(safe);
  assert.match(apply().message, /VERIFY_DIRTY/);
  assert.equal(readFileSync(file, "utf8"), "old\n");
  writeFileSync(file, "drift");
  assert.match(apply(true).message, /changed since the run/);
  assert.equal(readFileSync(file, "utf8"), "drift");
  writeFileSync(file, "old\n");
  const result = apply(true);
  assert.equal(result.code, 0, result.message);
  assert.equal(readFileSync(file, "utf8"), "worker patch\n");
  assert.ok(!existsSync(join(target, "patch.txt")));
  assert.deepEqual(readFileSync(stage.patch), raw);
  assert.deepEqual(safe, { ...dirty, verify: { ...dirty.verify, command: "echo [REDACTED]" } });
});

test("a case-only rename cannot overwrite the original, even on a case-sensitive volume", () => {
  const { save, record, target, apply } = gitRun(true);
  save(record);
  const result = apply();
  assert.equal(result.code, 2);
  assert.match(result.message, /differ only in case/);
  assert.equal(readFileSync(join(target, "worker.txt"), "utf8"), "old\n");
});

test("GC sees the same reader lock across a symlinked state directory and the canonical path", { skip: process.platform === "win32" }, () => {
  const state = scratch();
  const alias = join(scratch(), "alias");
  symlinkSync(state, alias);
  mkdirSync(join(state, "runs"));
  const stem = join(state, "runs", "20261210-101010-123-direct");
  const log = stem + ".json";
  writeFileSync(log, "{}");
  utimesSync(log, 0, 0);
  const release = lock(alias, stem, stem, [], "reader");
  const gc = (path: string, dryRun: boolean) => runGc(path, { dryRun, olderThanMs: 1, includeUnapplied: true });
  try {
    for (const path of [alias, state]) for (const dry of [true, false]) {
      const r = gc(path, dry);
      assert.deepEqual(r.errors, []);
      assert.match(r.kept[0]!.reason, /reader/);
      assert.ok(existsSync(log));
    }
  } finally {
    release();
  }
  assert.equal(gc(alias, false).deleted.length, 1);
  assert.ok(!existsSync(log));
});

test("a second setup at the final rename cannot report success and lose its edits", (t) => {
  const root = scratch();
  const file = join(root, "config");
  writeFileSync(file, "DS_MODEL=old\nDS_EFFORT=low\n", { mode: 0o600 });
  const rename = fs.renameSync;
  let contender: cp.SpawnSyncReturns<string> | undefined;
  const hook = t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (to === file) {
      // The first writer already checked its snapshot. Run a complete second
      // setup in this exact window, without sleeps or scheduler assumptions.
      contender = cp.spawnSync(process.execPath, [
        join(process.cwd(), "skills/worker/bin/ds-worker"), "setup", "--config", file,
        "--non-interactive", "--no-doctor", "--effort", "high",
      ], { encoding: "utf8", timeout: 5000 });
    }
    rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    updateConfigFileAtomic(file, new Map([["DS_MODEL", "new"]]));
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(contender);
  assert.equal(contender.status, 2, contender.stderr);
  assert.match(contender.stderr, /concurrent/);
  assert.equal(readFileSync(file, "utf8"), "DS_MODEL=new\nDS_EFFORT=low\n");
  updateConfigFileAtomic(file, new Map([["DS_EFFORT", "high"]]));
  assert.equal(readFileSync(file, "utf8"), "DS_MODEL=new\nDS_EFFORT=high\n");
  assert.deepEqual(readdirSync(root), ["config"]);
});

test("external lock removal during updateConfigFileAtomic does not throw ENOENT or mask SetupError", (t) => {
  const root = scratch();
  const file = join(root, "config");
  const lockDir = `${file}.lock`;
  writeFileSync(file, "DS_MODEL=old\n", { mode: 0o600 });

  // Case 1: external removal of .lock right before rename still commits and returns stat.
  const rename = fs.renameSync;
  let hook = t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (to === file && existsSync(lockDir)) fs.rmdirSync(lockDir);
    rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    const stat = updateConfigFileAtomic(file, new Map([["DS_MODEL", "committed"]]));
    assert.ok(stat.size > 0);
    assert.equal(readFileSync(file, "utf8"), "DS_MODEL=committed\n");
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }

  // Case 2: external removal of .lock plus concurrent edit still surfaces SetupError, never ENOENT.
  const mkdir = fs.mkdirSync;
  hook = t.mock.method(fs, "mkdirSync", (path: fs.PathLike, opts?: fs.MakeDirectoryOptions | fs.Mode | null) => {
    const res = mkdir(path, opts as fs.MakeDirectoryOptions);
    if (path === lockDir) {
      writeFileSync(file, "DS_MODEL=concurrent\n", { mode: 0o600 });
      fs.rmdirSync(lockDir);
    }
    return res;
  });
  syncBuiltinESMExports();
  try {
    assert.throws(
      () => updateConfigFileAtomic(file, new Map([["DS_MODEL", "lost"]])),
      (err: unknown) => err instanceof SetupError && /modified concurrently/.test(err.message),
    );
    assert.equal(readFileSync(file, "utf8"), "DS_MODEL=concurrent\n");
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});

test("updateConfigFileAtomic returns post-rename writtenStat unaffected by post-unlock competing writes", (t) => {
  const root = scratch();
  const file = join(root, "config");
  const lockDir = `${file}.lock`;
  writeFileSync(file, "DS_MODEL=old\n", { mode: 0o600 });

  // Chaining returned Stats as expectedStat must pass sameStat() (incl. post-rename ctimeMs).
  const s1 = updateConfigFileAtomic(file, new Map([["DS_MODEL", "step1"]]));
  const ino1 = fs.lstatSync(file, { bigint: true }).ino;
  const s2 = updateConfigFileAtomic(file, new Map([["DS_EFFORT", "high"]]), { expectedStat: s1 });
  const ino2 = fs.lstatSync(file, { bigint: true }).ino;
  assert.notEqual(ino1, ino2);
  assert.equal(readFileSync(file, "utf8"), "DS_MODEL=step1\nDS_EFFORT=high\n");

  // Competing write immediately after lock release must not alter the outer call's returned stat.
  const rmdir = fs.rmdirSync;
  let injected = false;
  let innerStat: fs.Stats | null = null;
  let preCompIno: bigint | null = null;
  let postCompIno: bigint | null = null;
  let preCompNumIno: number | null = null;
  let postCompNumIno: number | null = null;
  const hook = t.mock.method(fs, "rmdirSync", (path: fs.PathLike) => {
    rmdir(path);
    if (!injected && path === lockDir) {
      injected = true;
      preCompIno = fs.lstatSync(file, { bigint: true }).ino;
      preCompNumIno = fs.lstatSync(file).ino;
      innerStat = updateConfigFileAtomic(
        file,
        new Map([["DS_MODEL", "competing-much-longer-value-after-unlock"]]),
      );
      postCompIno = fs.lstatSync(file, { bigint: true }).ino;
      postCompNumIno = fs.lstatSync(file).ino;
    }
  });
  syncBuiltinESMExports();
  try {
    const outerStat = updateConfigFileAtomic(file, new Map([["DS_MODEL", "outer"]]));
    const comp = innerStat as fs.Stats | null;
    assert.equal(injected, true);
    assert.ok(comp !== null);
    assert.equal(outerStat.size, Buffer.byteLength("DS_MODEL=outer\nDS_EFFORT=high\n"));
    assert.notEqual(outerStat.size, comp.size);
    assert.ok(preCompIno !== null && postCompIno !== null);
    assert.notEqual(preCompIno, postCompIno);
    assert.equal(outerStat.ino, preCompNumIno);
    assert.equal(comp.ino, postCompNumIno);
    assert.equal(readFileSync(file, "utf8"), "DS_MODEL=competing-much-longer-value-after-unlock\nDS_EFFORT=high\n");
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});

test("an unconfirmed helper blocks apply, GC respects its lock and quarantines refused cleanup", async (t) => {
  const { run, state, record, save, apply } = gitRun();
  const ctx = { runDir: run, stateDir: state, fakeHome: join(run, "home"), sandbox: "on" as const,
    cancel: new AbortController().signal, redact: buildRedactor([]) };
  const spawn = cp.spawn;
  const sync = cp.spawnSync;
  const darwin = process.platform === "darwin";
  const linux = process.platform === "linux";
  const supported = darwin || linux;
  const isLauncher = (file: string): boolean => darwin ? file === "/usr/bin/sandbox-exec" : (file === "bwrap" || file.endsWith("/bwrap"));
  const child = t.mock.method(cp, "spawn", (file: string, _args: string[], opts: cp.SpawnOptions) => {
    assert.equal(isLauncher(file), true, `unexpected launcher: ${file}`);
    return spawn(process.execPath, ["-e", "process.stdin.resume()"], opts);
  });
  const probe = t.mock.method(cp, "spawnSync", (file: string, args: string[], opts: cp.SpawnSyncOptions) => {
    if (file === "perl" || file === "ps") return { status: 0, stdout: "42 1 42 -1 S Thu Dec 10 10:00:00 2026\n?\n" };
    if (isLauncher(file)) {
      return darwin
        ? { status: 71, stderr: Buffer.from("sandbox-exec: refused") }
        : { status: 1, stderr: Buffer.from("bwrap: refused") };
    }
    return sync(file, args, opts);
  });
  syncBuiltinESMExports();
  try {
    let failure = new HelperSweepError("capture-b", [999999]);
    if (supported) {
      await assert.rejects(runHelperInSandbox(ctx, "capture-b", {}), (e) => {
        assert.ok(e instanceof HelperSweepError);
        assert.ok(e.survivors.length > 0);
        failure = e;
        return true;
      });
    }
    const error = failure.message;
    const failed = {
      ...record, sweep_ok: false, survivors: failure.survivors, verdict: null, execution: "failed",
      outcome: "FAILED", exit: 1, status: "failed", errors: ["verify_changes failed: " + error],
      verify: { command: "true", exit: 0, log: join(run, "worker.verify") },
      verify_changes: { state: "failed", dirty: null, error },
    };
    assert.ok(validateWorkerResultV2(failed).ok);
    save(failed);
    assert.equal(apply().code, 2);
    const gc = () => runGc(state, { olderThanMs: 0, dryRun: false, includeUnapplied: true, sandbox: "on" });
    const release = lock(state, run, run, [], "worker");
    try {
      assert.match(gc().kept[0]!.reason, /worker/);
      assert.ok(existsSync(run));
    } finally {
      release();
    }
    const result = gc();
    if (supported) {
      assert.deepEqual(result.deleted, []);
      assert.match(result.errors[0]!.reason, darwin ? /sandbox-exec: refused/ : /bwrap: refused/);
      const quarantined = result.errors[0]!.path;
      assert.match(quarantined, /\/\.gc-/);
      assert.ok(existsSync(join(quarantined, "work")));
      // Astra #7: once cleanup succeeds again, the next GC pass resumes and deletes the quarantined dir cleanly.
      const dryResume = runGc(state, { olderThanMs: 0, dryRun: true, includeUnapplied: false, sandbox: "off" });
      assert.equal(dryResume.deleted.length, 1, JSON.stringify(dryResume));
      assert.equal(dryResume.kept.length, 0, JSON.stringify(dryResume));
      const resumed = runGc(state, { olderThanMs: 0, dryRun: false, includeUnapplied: false, sandbox: "off" });
      assert.equal(resumed.errors.length, 0, JSON.stringify(resumed.errors));
      assert.equal(resumed.deleted.length, 1);
      assert.equal(existsSync(quarantined), false);
    } else {
      assert.equal(result.deleted.length, 1);
    }
    assert.deepEqual(readdirSync(join(state, "locks")), []);
  } finally {
    child.mock.restore();
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});

test("win32 native: worker --verify via Git Bash, apply, and gc full roundtrip", { skip: process.platform !== "win32" }, async (t) => {
  const root = scratch();
  const repo = join(root, "repo");
  const state = join(root, "state");
  const cfg = join(root, "config");
  mkdirSync(repo, { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(join(repo, "hello.txt"), "before\n");
  cp.execFileSync("git", ["init", "-q"], { cwd: repo, windowsHide: true });
  cp.execFileSync("git", ["config", "user.email", "t@t.invalid"], { cwd: repo, windowsHide: true });
  cp.execFileSync("git", ["config", "user.name", "t"], { cwd: repo, windowsHide: true });
  cp.execFileSync("git", ["add", "hello.txt"], { cwd: repo, windowsHide: true });
  cp.execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo, windowsHide: true });

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages?: Array<{ role?: string }> };
      const toolCount = (body.messages ?? []).filter((m) => m.role === "tool").length;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (toolCount === 0) {
        const chunk = {
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: "tc_win_1",
                type: "function",
                function: { name: "write", arguments: JSON.stringify({ path: "hello.txt", content: "after win32\n" }) },
              }],
            },
            finish_reason: "tool_calls",
          }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        };
        res.write(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
      } else {
        const chunk = {
          choices: [{
            delta: {
              content: "### STATUS\nDONE\n### CHANGES\nUpdated hello.txt.\n### VERIFICATION\nVerified.\n### NOT DONE\nNone.\n### RISKS\nNone.",
            },
            finish_reason: "stop",
          }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        };
        res.write(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
      }
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  writeFileSync(cfg, `DS_MODEL=test-win\nDS_ENDPOINT=http://127.0.0.1:${port}/v1\nDS_STATE_DIR=${state}\nDS_CONTEXT_WINDOW=32768\n`);

  const script = join(process.cwd(), "skills", "worker", "lib", "ds-worker.mjs");
  const env: NodeJS.ProcessEnv = { ...process.env, DS_CONFIG: cfg, DS_STATE_DIR: state };
  delete env.DS_WORKER_SANDBOX;
  const runAsync = (args: string[]) => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = cp.spawn(process.execPath, [script, ...args], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
  const runRes = await runAsync(["worker", "--dir", repo, "--verify", "grep -q 'after win32' hello.txt", "--json", "Update hello.txt"]);
  assert.equal(runRes.status, 0, runRes.stderr || runRes.stdout);
  const parsed = JSON.parse(runRes.stdout) as { outcome: string; verdict: string; run: string; verify: { exit: number } };
  assert.equal(parsed.outcome, "CLEAN_RESULT");
  assert.equal(parsed.verdict, "DONE");
  assert.equal(parsed.verify.exit, 0);

  const applyRes = await runAsync(["apply", parsed.run]);
  assert.equal(applyRes.status, 0, applyRes.stderr || applyRes.stdout);
  assert.equal(readFileSync(join(repo, "hello.txt"), "utf8"), "after win32\n");

  const gcRes = runGc(state, { olderThanMs: 0, dryRun: false, includeUnapplied: true, sandbox: "off" });
  assert.equal(gcRes.errors.length, 0, JSON.stringify(gcRes.errors));
  assert.equal(gcRes.deleted.length, 1);
});
