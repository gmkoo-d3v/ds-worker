import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { allocateDetachedRunDir, spawnDetachedRun, runCancel } from "../../src/detach/detach.mts";
import { readConfigSnapshot } from "../../src/config/config.mts";
import { isPidAlive } from "../../src/detach/detach-process.mts";
import { runWithWatchdog } from "../../src/platform/process-watchdog.mts";
import { launchWin32Job } from "../../src/platform/win32-job.mts";
import { validateWorkerResultV2 } from "../../src/outcome/outcome.mts";

const windows = { skip: process.platform !== "win32" };
const entry = path.resolve("skills/worker/lib/ds-worker.mjs");

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ds-hr1-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  let index = 0;
  const run = async (args: string[], env?: Record<string, string>, exactEnv = false) => {
    const stdout = path.join(root, String(index++));
    const result = await runWithWatchdog(args, { cwd: root, stdout, stderr: stdout + ".err", env, exactEnv },
      { idle: 0, max: 10, progress: 0 }, new AbortController().signal);
    assert.equal(result.sweepOk, true);
    return result.code;
  };
  return { root, run };
}

async function listen(t: TestContext, server: http.Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return "http://127.0.0.1:" + address.port + "/v1";
}

test("F-01 cancel during detached workspace preparation", windows, async t => {
  const { root } = fixture(t);
  const endpoint = await listen(t, http.createServer());
  const stateDir = path.join(root, "state");
  const repo = path.join(root, "repo");
  const cfg = path.join(root, "config");
  fs.mkdirSync(stateDir);
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, windowsHide: true, stdio: "ignore" });
  git("init", "-q");
  for (let d = 0; d < 15; d++) {
    fs.mkdirSync(path.join(repo, String(d)));
    for (let f = 0; f < 100; f++) fs.writeFileSync(path.join(repo, String(d), f + ".txt"), "x\n");
  }
  git("add", ".");
  git("-c", "user.email=a@b.c", "-c", "user.name=a", "commit", "-qm", "init");
  fs.writeFileSync(cfg, `DS_ENDPOINT="${endpoint}"\nDS_MODEL="m"\nDS_STATE_DIR=${JSON.stringify(stateDir)}\n`);
  const env = { ...process.env, DS_CONFIG: cfg, DS_STATE_DIR: stateDir };
  const { run, runDir } = allocateDetachedRunDir(stateDir, "worker", {
    dir: repo, failOnVerdict: false, jsonMode: true, scriptPath: entry, blockProjectSecrets: false,
  });
  const meta = await spawnDetachedRun({
    entryScript: entry,
    safeArgs: ["worker", "--internal-detached-run", run, "--dir", repo, "--idle-timeout", "60", "--max-runtime", "60", "--progress-interval", "0", "--json", "--quiet", "-"],
    prompt: "noop", run, runDir, role: "worker", dir: repo,
    failOnVerdict: false, jsonMode: true, blockProjectSecrets: false, cwd: repo, env,
  });
  let out = "";
  const cancel = () => runCancel(stateDir, [run, "--json"], {
    cwd: repo, env, stdout: { write(s: unknown) { out += String(s); return true; } } as NodeJS.WritableStream,
    snapshot: readConfigSnapshot(cfg), onHelp: () => { throw new Error("help"); },
  });
  const rc = await cancel();
  const { state, signalled, stopped } = JSON.parse(out);
  await new Promise(resolve => setTimeout(resolve, 1000));
  const alive = isPidAlive(meta.pid);
  if (alive) await cancel();
  assert.deepEqual({ rc, state, signalled, stopped, alive }, { rc: 0, state: "cancelled", signalled: true, stopped: true, alive: false });
});

test("L1 cmd simple arguments", windows, async t => {
  assert.equal(await fixture(t).run([process.env.ComSpec!, "/d", "/c", "exit", "9"]), 9);
});

test("F-02 search only PATH files and ignore directories", windows, async t => {
  const { root, run } = fixture(t);
  fs.mkdirSync(path.join(root, "cmd.com"));
  assert.equal(await run(["cmd", "/c", "ver"]), 0);
  fs.writeFileSync(path.join(root, "cmd.exe"), "");
  assert.equal(await run(["cmd", "/c", "ver"]), 0);
  fs.unlinkSync(path.join(root, "cmd.exe"));
  assert.equal(await run(["cmd", "/c", "ver"], { PATH: root + ";" + path.dirname(process.env.ComSpec!) }), 0);
});

test("F-02 exact environment without PATH", windows, async t => {
  const { run } = fixture(t);
  assert.equal(await run(["whoami"], { SystemRoot: process.env.SystemRoot! }, true), 127);
  assert.equal(await run(["whoami"], {}, true), 127);
});

test("F-02 dotted stem and quoted PATH containing semicolon", windows, async t => {
  const { root, run } = fixture(t);
  const bin = path.join(root, "my;bin");
  fs.mkdirSync(bin);
  fs.copyFileSync(process.execPath, path.join(bin, "my.tool.exe"));
  assert.equal(await run(["my.tool", "-v"], { PATH: '"' + bin + '"', SystemRoot: process.env.SystemRoot! }, true), 0);
});

test("F-02 and L2 last Windows environment key controls lookup and child", windows, async t => {
  const { root, run } = fixture(t);
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.copyFileSync(process.execPath, path.join(bin, "wd-test.exe"));
  const args = ["wd-test", "-e", "process.exit(process.env.PATH===process.argv[1]?4:5)", bin];
  assert.equal(await run(args, { Path: root, PATH: bin }, true), 4);
  assert.equal(await run(args, { PATH: root, Path: bin }), 4);
  assert.equal(await run(args, { PATH: bin }), 4);
});

test("F-03 failed wrapper spawn settles piped streams", windows, async t => {
  let cwd = fixture(t).root;
  while (cwd.length < 270) cwd = path.join(cwd, "a".repeat(40));
  fs.mkdirSync(cwd, { recursive: true });
  const job = launchWin32Job([process.execPath, "-e", ""], { cwd, env: process.env });
  assert.ok(job);
  assert.equal((await job.completion).reason, "not-started");
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(job.child.stdout?.destroyed && job.child.stderr?.destroyed);
});

test("L3 long verify cwd publishes refusal in log and result", windows, async t => {
  const { root } = fixture(t);
  const src = path.join(root, "repo");
  execFileSync("git", ["init", "-q", src], { windowsHide: true });
  const content = "### STATUS\nDONE\n\n### CHANGES\nnone\n\n### VERIFICATION\nnone\n\n### NOT DONE\nnone\n\n### RISKS\nnone\n";
  const endpoint = await listen(t, http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = { choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } };
    res.end("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n");
  }));
  const state = path.join(root, "s".repeat(224 - root.length));
  const env = { ...process.env, DS_STATE_DIR: state, DS_CONTEXT_WINDOW: "131072", DS_MAX_OUTPUT_TOKENS: "4096" };
  const child = spawn(process.execPath, [entry, "worker", "--dir", src, "--endpoint", endpoint, "--model", "m", "--verify", "echo ok", "--json", "test"], { env, windowsHide: true });
  let data = "";
  child.stdout.on("data", b => data += b);
  child.stderr.resume();
  assert.equal(await new Promise(resolve => child.on("close", resolve)), 5);
  const v = JSON.parse(fs.readFileSync(path.join(state, "runs", JSON.parse(data).run, "result.json"), "utf8"));
  assert.equal(validateWorkerResultV2(v).ok, true);
  assert.equal(v.verify.exit, 125);
  assert.equal(v.outcome, "VERIFY_FAILED");
  assert.match(fs.readFileSync(v.verify.log, "utf8"), /CreateProcessW limit/);
  assert.match(v.errors.join("\n"), /CreateProcessW limit/);
});
