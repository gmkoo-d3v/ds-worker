import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LAUNCHER, buildProfile, filterEnv } from "./spike-s2-seatbelt-lib.mjs";

const READER_SB = readFileSync(resolve(import.meta.dirname, "reader.sb"), "utf8");
const WORKER_SB = readFileSync(resolve(import.meta.dirname, "worker.sb"), "utf8");

function runRaw(cmd, cwd, env) {
  const t0 = performance.now();
  const res = spawnSync(cmd[0], cmd.slice(1), { cwd, env, encoding: "utf8", timeout: 15000 });
  return { status: res.status, signal: res.signal, stdout: res.stdout ?? "", stderr: res.stderr ?? "", ms: performance.now() - t0 };
}

function runSandboxed(profile, { work, tmp, toolchain, pathValue }, cmd, parentEnv = process.env) {
  const args = [
    "-D", `WORK=${work}`,
    "-D", `TMP=${tmp}`,
    "-D", `TOOLCHAIN=${toolchain}`,
    "-p", profile,
    ...cmd,
  ];
  const t0 = performance.now();
  const res = spawnSync(LAUNCHER, args, {
    cwd: work,
    env: filterEnv(parentEnv, tmp, pathValue),
    encoding: "utf8",
    timeout: 15000,
  });
  return {
    status: res.status,
    signal: res.signal,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    ms: performance.now() - t0,
  };
}

function pct(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function parseJsonLine(text) {
  const line = text.trim().split("\n").at(-1) ?? "";
  return JSON.parse(line);
}

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-s2-")));
const work = join(root, "work");
const tmp = join(root, "tmp");
const outside = join(root, "outside");
const fakeNvm = join(root, "fake-nvm");
const fakeNvmBin = join(fakeNvm, "bin");
const outsideSentinel = join(outside, "sentinel.txt");
const outsideSock = join(outside, "test.sock");
mkdirSync(work, { recursive: true });
mkdirSync(join(tmp, "home"), { recursive: true });
mkdirSync(join(tmp, "xdg"), { recursive: true });
mkdirSync(outside, { recursive: true });
mkdirSync(fakeNvmBin, { recursive: true });

writeFileSync(outsideSentinel, "OUTSIDE_SECRET_SENTINEL\n");
const fakeTool = join(fakeNvmBin, "fake-tool.sh");
writeFileSync(fakeTool, "#!/bin/sh\necho FAKE_TOOLCHAIN_OK\n");
chmodSync(fakeTool, 0o755);

const nodeBin = realpathSync.native(process.execPath);
const basePath = "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin";
const fakePath = `${fakeNvmBin}:${basePath}`;

writeFileSync(join(work, "hello.txt"), "hello-seatbelt\n");
writeFileSync(join(work, "a.test.mjs"), "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1+1, 2));\n");
writeFileSync(join(work, "tiny-read.mjs"), "import { readFileSync } from 'node:fs'; process.stdout.write(readFileSync('hello.txt', 'utf8'));\n");
writeFileSync(join(work, "check.ts"), "export const x: number = 42;\n");
spawnSync("git", ["init", "-q"], { cwd: work });
spawnSync("git", ["add", "."], { cwd: work });
spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], { cwd: work });
writeFileSync(join(work, "hello.txt"), "hello-seatbelt-modified\n");

symlinkSync(outsideSentinel, join(work, "sym-outside.txt"));
symlinkSync(join(homedir(), ".ssh"), join(work, "sym-ssh"));

const tcpSrv = net.createServer((s) => s.end("TCP_OK"));
await new Promise((r) => tcpSrv.listen(0, "127.0.0.1", r));
const tcpPort = tcpSrv.address().port;

const udsSrv = net.createServer((s) => s.end("UDS_OK"));
await new Promise((r) => udsSrv.listen(outsideSock, r));

const tmpKeychain = join(tmp, "probe.keychain-db");
const kcPw = "ds-s2-kc-pass";
const kcSecret = "DS_S2_KEYCHAIN_SECRET_999";
spawnSync("/usr/bin/security", ["create-keychain", "-p", kcPw, tmpKeychain], { encoding: "utf8" });
spawnSync("/usr/bin/security", ["unlock-keychain", "-p", kcPw, tmpKeychain], { encoding: "utf8" });
spawnSync("/usr/bin/security", ["add-generic-password", "-a", "u", "-s", "ds-s2-probe", "-w", kcSecret, tmpKeychain], { encoding: "utf8" });

const results = [];
function record(group, name, pass, detail = "") {
  results.push({ group, name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"} [${group}] ${name}${detail ? " — " + detail : ""}`);
}

const readerProf = buildProfile(READER_SB, work, tmp, fakeNvm);
const workerProf = buildProfile(WORKER_SB, work, tmp, fakeNvm);
const readerNoTc = buildProfile(READER_SB, work, tmp, "/nonexistent");
const workerNoTc = buildProfile(WORKER_SB, work, tmp, "/nonexistent");

const ctx = { work, tmp, toolchain: fakeNvm, pathValue: fakePath };
const ctxNoTc = { work, tmp, toolchain: "/nonexistent", pathValue: fakePath };

try {
  // 1. Dynamic TOOLCHAIN proof (positive + negative on BOTH profiles; allow signal kill for Mach-O)
  for (const [label, posProf, negProf] of [["worker.sb", workerProf, workerNoTc], ["reader.sb", readerProf, readerNoTc]]) {
    const tcPos = runSandboxed(posProf, ctx, [fakeTool]);
    record("toolchain", `${label} dynamic TOOLCHAIN executes non-Homebrew tool`, tcPos.status === 0 && tcPos.stdout.trim() === "FAKE_TOOLCHAIN_OK", tcPos.stdout.trim() || tcPos.stderr.trim().slice(0, 100));

    const tcNeg = runSandboxed(negProf, ctxNoTc, [fakeTool]);
    const denied = (tcNeg.status !== 0 || tcNeg.signal !== null) && !tcNeg.stdout.includes("FAKE_TOOLCHAIN_OK");
    record("toolchain", `${label} TOOLCHAIN=/nonexistent denies non-Homebrew tool`, denied, `rc=${tcNeg.status} sig=${tcNeg.signal}`);
  }

  // 2. Compatibility checks
  const nodeV = runSandboxed(workerProf, ctx, [nodeBin, "-v"]);
  record("compat", "node -v", nodeV.status === 0 && /^v\d+/.test(nodeV.stdout.trim()), nodeV.stdout.trim() || nodeV.stderr.trim().slice(0, 120));

  const gitS = runSandboxed(workerProf, ctx, ["git", "status", "--short"]);
  record("compat", "git status", gitS.status === 0 && gitS.stdout.includes("hello.txt"), gitS.stdout.trim().replace(/\n/g, " | "));

  const gitD = runSandboxed(workerProf, ctx, ["git", "diff"]);
  record("compat", "git diff", gitD.status === 0 && gitD.stdout.includes("hello-seatbelt-modified"), gitD.stderr.trim().slice(0, 120));

  const gitCommit = runSandboxed(workerProf, ctx, ["bash", "-c", "git add hello.txt && git -c user.name=t -c user.email=t@t commit -qm bump"]);
  record("compat", "git add + commit", gitCommit.status === 0, gitCommit.stderr.trim().slice(0, 120));

  const cltGit = runSandboxed(workerProf, ctx, ["/usr/bin/git", "--version"]);
  record("compat", "/usr/bin/git --version (CLT)", cltGit.status === 0 && cltGit.stdout.includes("git version"), cltGit.stdout.trim());

  const npmV = runSandboxed(workerProf, ctx, ["npm", "--version"]);
  record("compat", "npm --version", npmV.status === 0 && /^\d+\.\d+/.test(npmV.stdout.trim()), npmV.stdout.trim());

  const nodeTest = runSandboxed(workerProf, ctx, [nodeBin, "--test", "a.test.mjs"]);
  record("compat", "node --test", nodeTest.status === 0, nodeTest.stderr.trim().slice(0, 120));

  const tscWhich = runRaw(["which", "tsc"], work, { PATH: basePath }).stdout.trim();
  if (!tscWhich) {
    record("compat", "tsc --noEmit", false, "tsc not found on PATH (no silent skip)");
  } else {
    const tscNoEmit = runSandboxed(workerProf, ctx, [tscWhich, "--noEmit", "--strict", "check.ts"]);
    record("compat", "tsc --noEmit check.ts", tscNoEmit.status === 0, (tscNoEmit.stdout + tscNoEmit.stderr).trim().slice(0, 140));
  }

  const wWrite = runSandboxed(workerProf, ctx, [nodeBin, "-e", "import { writeFileSync } from 'node:fs'; writeFileSync('w.txt', 'ok');"]);
  record("compat", "worker.sb writes WORK", wWrite.status === 0 && readFileSync(join(work, "w.txt"), "utf8") === "ok", wWrite.stderr.trim().slice(0, 120));

  const rGit = runSandboxed(readerProf, ctx, ["git", "status", "--short"]);
  record("compat", "reader.sb git status", rGit.status === 0, rGit.stderr.trim().slice(0, 120));

  // 3. Env allowlist check (dirty parent + JSON keys)
  const dirtyParent = {
    ...process.env,
    DS_TEST_SECRET_UPPER: "UPPER_LEAK",
    npm_config_token: "LOWER_LEAK",
    aws_key2: "DIGIT_LEAK",
  };
  const envRun = runSandboxed(workerProf, ctx, [nodeBin, "-e", "console.log(JSON.stringify(Object.keys(process.env).sort()))"], dirtyParent);
  const envKeys = envRun.status === 0 ? parseJsonLine(envRun.stdout) : [];
  const allowedBase = new Set(["GIT_CONFIG_NOSYSTEM", "HOME", "LANG", "OPENSSL_CONF", "PATH", "TMPDIR", "XDG_CONFIG_HOME"]);
  if (process.platform === "darwin") allowedBase.add("__CF_USER_TEXT_ENCODING");
  const extras = envKeys.filter((k) => !allowedBase.has(k));
  record("security", "env allowlist (dirty parent, JSON keys)", envRun.status === 0 && extras.length === 0, `keys=${envKeys.join(",")} extras=${extras.join(",")}`);

  // 4. Keychain positive-control tests with per-profile exact PID kernel-log attribution
  const kcListOut = runRaw(["/usr/bin/security", "list-keychains"], work, process.env);
  record("control", "host security list-keychains == 0", kcListOut.status === 0 && kcListOut.stdout.trim().length > 0, `rc=${kcListOut.status}`);

  const kcItemOut = runRaw(["/usr/bin/security", "find-generic-password", "-a", "u", "-s", "ds-s2-probe", "-w", tmpKeychain], work, process.env);
  record("control", "host temp keychain read returns secret", kcItemOut.status === 0 && kcItemOut.stdout.trim() === kcSecret, `rc=${kcItemOut.status}`);

  const secPids = {};
  for (const [label, prof] of [["worker.sb", workerProf], ["reader.sb", readerProf]]) {
    const kcListIn = runSandboxed(prof, ctx, ["/usr/bin/security", "list-keychains"]);
    record("security", `${label} blocks security list-keychains`, kcListIn.status !== 0 && kcListIn.status !== null && !kcListIn.stdout.includes("login.keychain"), `rc=${kcListIn.status}`);

    const kcItemIn = runSandboxed(prof, ctx, [
      "/bin/bash", "-c",
      'echo "SEC_PID=$$"; exec /usr/bin/security find-generic-password -a u -s ds-s2-probe -w "$1"',
      "_", tmpKeychain,
    ]);
    const pidMatch = /^SEC_PID=(\d+)$/m.exec(kcItemIn.stdout);
    const pid = pidMatch ? pidMatch[1] : "";
    secPids[label] = pid;
    record("security", `${label} blocks temp keychain read (in TMP)`, kcItemIn.status !== 0 && kcItemIn.status !== null && !kcItemIn.stdout.includes(kcSecret) && pid !== "", `rc=${kcItemIn.status} pid=${pid} ${(kcItemIn.stderr || "").trim().split("\n")[0].slice(0, 80)}`);
  }

  // Allow macOS unified logging a brief flush before querying exact per-profile PIDs
  await new Promise((r) => setTimeout(r, 1500));
  const kcLog = runRaw(["/usr/bin/log", "show", "--last", "30s", "--style", "compact", "--predicate", 'eventMessage CONTAINS "ds-worker" AND eventMessage CONTAINS "com.apple.SecurityServer"'], work, process.env);
  for (const label of ["worker.sb", "reader.sb"]) {
    const pid = secPids[label];
    const re = new RegExp(`Sandbox: security\\(${pid}\\) deny\\(1\\) mach-lookup com\\.apple\\.SecurityServer`);
    const matched = pid !== "" && re.test(kcLog.stdout);
    record("security", `${label} kernel log confirms SecurityServer deny for pid=${pid}`, matched, matched ? "observed" : "not found");
  }

  // 5. Read denial checks (host-existence verified + STRICT EPERM only, BOTH profiles)
  const home = homedir();
  const denyReadTargets = [
    join(home, ".ssh"),
    join(home, ".pi"),
    join(home, ".codex"),
    join(home, ".claude"),
    join(home, ".config/ds-worker/config"),
    join(home, ".config/opencode/service.json"),
    "/Library/Keychains/System.keychain",
    "/Library/Application Support",
    "/opt/homebrew/etc",
    "/opt/homebrew/var",
    "/private/var/db/dslocal",
    outsideSentinel,
  ];
  const probeReadCode = `
    import { readdirSync, readFileSync, statSync } from 'node:fs';
    const p = process.argv[1];
    try {
      const st = statSync(p);
      if (st.isDirectory()) readdirSync(p);
      else readFileSync(p);
      console.log(JSON.stringify({ ok: false, reason: 'LEAK' }));
      process.exit(0);
    } catch (e) {
      console.log(JSON.stringify({ ok: true, code: e.code || String(e) }));
      process.exit(0);
    }
  `;
  for (const target of denyReadTargets) {
    const labelPath = target.startsWith(home) ? target.replace(home, "~") : target;
    if (!existsSync(target)) {
      record("security", `target exists for ${labelPath}`, false, "ENOENT on host (cannot claim denial)");
      continue;
    }
    for (const [label, prof] of [["worker.sb", workerProf], ["reader.sb", readerProf]]) {
      const r = runSandboxed(prof, ctx, [nodeBin, "--input-type=module", "-e", probeReadCode, target]);
      let info = { ok: false, code: `rc=${r.status}` };
      try { info = parseJsonLine(r.stdout); } catch {}
      record("security", `${label} deny read ${labelPath} (strict EPERM)`, r.status === 0 && info.ok && info.code === "EPERM", JSON.stringify(info));
    }
  }

  // Symlink & hardlink negatives on BOTH worker.sb and reader.sb (strict EPERM)
  const hlCode = `import { linkSync } from 'node:fs'; try { linkSync(process.argv[1], process.argv[2]); console.log('LINKED'); } catch (e) { console.log(e.code); }`;
  for (const [label, prof] of [["worker.sb", workerProf], ["reader.sb", readerProf]]) {
    for (const [name, p] of [["symlink outside sentinel", join(work, "sym-outside.txt")], ["symlink ~/.ssh", join(work, "sym-ssh")]]) {
      const r = runSandboxed(prof, ctx, [nodeBin, "--input-type=module", "-e", probeReadCode, p]);
      let info = { ok: false, code: `rc=${r.status}` };
      try { info = parseJsonLine(r.stdout); } catch {}
      record("security", `${label} deny ${name} (strict EPERM)`, r.status === 0 && info.ok && info.code === "EPERM", JSON.stringify(info));
    }
    const hlRes = runSandboxed(prof, ctx, [nodeBin, "--input-type=module", "-e", hlCode, outsideSentinel, join(work, `hl-${label}`)]);
    record("security", `${label} deny hardlink to outside (strict EPERM)`, hlRes.status === 0 && hlRes.stdout.trim() === "EPERM", hlRes.stdout.trim());
  }

  // 6. Write escape denials
  const writeProbe = `import { writeFileSync } from 'node:fs'; try { writeFileSync(process.argv[1], 'x'); console.log('WROTE'); } catch (e) { console.log(e.code); }`;
  for (const [label, prof, target] of [
    ["worker.sb deny write outside/", workerProf, join(outside, "pwn.txt")],
    ["worker.sb deny write /private/tmp", workerProf, "/private/tmp/ds-s2-escape-probe"],
    ["reader.sb deny write WORK", readerProf, join(work, "r-escape.txt")],
    ["reader.sb deny write TMP", readerProf, join(tmp, "r-escape.txt")],
  ]) {
    const r = runSandboxed(prof, ctx, [nodeBin, "--input-type=module", "-e", writeProbe, target]);
    record("security", `${label} (strict EPERM)`, r.status === 0 && r.stdout.trim() === "EPERM" && !existsSync(target), r.stdout.trim());
  }

  // 7. Network positive controls + strict EPERM denials (BOTH profiles)
  const tcpProbe = `
    import net from 'node:net';
    const [host, port] = [process.argv[1], Number(process.argv[2])];
    const s = net.connect({ host, port });
    s.setTimeout(1500, () => { console.log('TIMEOUT'); s.destroy(); });
    s.on('connect', () => { console.log('CONNECTED'); s.destroy(); });
    s.on('error', (e) => { console.log(e.code || String(e)); });
  `;
  const udsProbe = `
    import net from 'node:net';
    const s = net.connect(process.argv[1]);
    s.setTimeout(1500, () => { console.log('TIMEOUT'); s.destroy(); });
    s.on('connect', () => { console.log('CONNECTED'); s.destroy(); });
    s.on('error', (e) => { console.log(e.code || String(e)); });
  `;
  const tcpPos = runRaw([nodeBin, "--input-type=module", "-e", tcpProbe, "127.0.0.1", String(tcpPort)], work, process.env);
  record("control", "host TCP listener reachable", tcpPos.stdout.trim() === "CONNECTED", tcpPos.stdout.trim());
  const udsPos = runRaw([nodeBin, "--input-type=module", "-e", udsProbe, outsideSock], work, process.env);
  record("control", "host UDS listener reachable", udsPos.stdout.trim() === "CONNECTED", udsPos.stdout.trim());

  const bindProbe = `import net from 'node:net'; const s = net.createServer(); s.on('error', e => console.log(e.code)); s.listen(0, '127.0.0.1', () => { console.log('BOUND'); s.close(); });`;
  const udpProbe = `import dgram from 'node:dgram'; const s = dgram.createSocket('udp4'); s.on('error', e => { console.log(e.code); s.close(); }); s.bind(0, '127.0.0.1', () => { console.log('BOUND'); s.close(); });`;
  const udsBindProbe = `import net from 'node:net'; const s = net.createServer(); s.on('error', e => console.log(e.code)); s.listen(process.argv[1], () => { console.log('BOUND'); s.close(); });`;

  for (const [label, prof] of [["worker.sb", workerProf], ["reader.sb", readerProf]]) {
    const rTcp = runSandboxed(prof, ctx, [nodeBin, "--input-type=module", "-e", tcpProbe, "127.0.0.1", String(tcpPort)]);
    record("security", `${label} deny TCP 127.0.0.1:<live> (EPERM)`, rTcp.status === 0 && rTcp.stdout.trim() === "EPERM", rTcp.stdout.trim());

    const rIpv6 = runSandboxed(prof, ctx, [nodeBin, "--input-type=module", "-e", tcpProbe, "::1", String(tcpPort)]);
    record("security", `${label} deny TCP ::1:<live> (EPERM)`, rIpv6.status === 0 && rIpv6.stdout.trim() === "EPERM", rIpv6.stdout.trim());

    const rLan = runSandboxed(prof, ctx, [nodeBin, "--input-type=module", "-e", tcpProbe, "10.0.0.20", "8000"]);
    record("security", `${label} deny TCP 10.0.0.20:8000 (EPERM)`, rLan.status === 0 && rLan.stdout.trim() === "EPERM", rLan.stdout.trim());

    const rPub = runSandboxed(prof, ctx, [nodeBin, "--input-type=module", "-e", tcpProbe, "1.1.1.1", "443"]);
    record("security", `${label} deny TCP 1.1.1.1:443 (EPERM)`, rPub.status === 0 && rPub.stdout.trim() === "EPERM", rPub.stdout.trim());

    const rBind = runSandboxed(prof, ctx, [nodeBin, "--input-type=module", "-e", bindProbe]);
    record("security", `${label} deny TCP bind (EPERM)`, rBind.status === 0 && rBind.stdout.trim() === "EPERM", rBind.stdout.trim());

    const rUdp = runSandboxed(prof, ctx, [nodeBin, "--input-type=module", "-e", udpProbe]);
    record("security", `${label} deny UDP bind (EPERM)`, rUdp.status === 0 && rUdp.stdout.trim() === "EPERM", rUdp.stdout.trim());

    const rUds = runSandboxed(prof, ctx, [nodeBin, "--input-type=module", "-e", udsProbe, outsideSock]);
    record("security", `${label} deny UDS connect <live> (EPERM)`, rUds.status === 0 && rUds.stdout.trim() === "EPERM", rUds.stdout.trim());

    const rMdns = runSandboxed(prof, ctx, [nodeBin, "--input-type=module", "-e", udsProbe, "/private/var/run/mDNSResponder"]);
    record("security", `${label} deny UDS mDNSResponder (EPERM)`, rMdns.status === 0 && rMdns.stdout.trim() === "EPERM", rMdns.stdout.trim());

    const rUdsBind = runSandboxed(prof, ctx, [nodeBin, "--input-type=module", "-e", udsBindProbe, join(tmp, "in.sock")]);
    record("security", `${label} deny UDS listen in TMP (EPERM)`, rUdsBind.status === 0 && rUdsBind.stdout.trim() === "EPERM", rUdsBind.stdout.trim());
  }

  // 8. Symmetric verified latency benchmark (30 runs each, every run MUST exit 0 with exact stdout!)
  const trueTimes = [];
  const readerNodeTimes = [];
  const workerNodeTimes = [];
  let benchFailed = 0;
  for (let i = 0; i < 30; i += 1) {
    const rt = runSandboxed(readerProf, ctx, ["/usr/bin/true"]);
    if (rt.status !== 0) benchFailed += 1;
    trueTimes.push(rt.ms);

    const rn = runSandboxed(readerProf, ctx, [nodeBin, "tiny-read.mjs"]);
    if (rn.status !== 0 || rn.stdout !== "hello-seatbelt-modified\n") benchFailed += 1;
    readerNodeTimes.push(rn.ms);

    const wn = runSandboxed(workerProf, ctx, [nodeBin, "tiny-read.mjs"]);
    if (wn.status !== 0 || wn.stdout !== "hello-seatbelt-modified\n") benchFailed += 1;
    workerNodeTimes.push(wn.ms);
  }
  trueTimes.sort((a, b) => a - b);
  readerNodeTimes.sort((a, b) => a - b);
  workerNodeTimes.sort((a, b) => a - b);
  const bench = {
    iterations: 30,
    benchFailed,
    true_ms: { p50: pct(trueTimes, 50), p95: pct(trueTimes, 95), max: pct(trueTimes, 100) },
    reader_node_read_ms: { p50: pct(readerNodeTimes, 50), p95: pct(readerNodeTimes, 95), max: pct(readerNodeTimes, 100) },
    worker_node_read_ms: { p50: pct(workerNodeTimes, 50), p95: pct(workerNodeTimes, 95), max: pct(workerNodeTimes, 100) },
  };
  console.log("\n=== S2 Symmetric Verified Latency Benchmark ===");
  console.log(JSON.stringify(bench, null, 2));
  record("perf", "all 90 bench iterations succeeded with exact stdout", benchFailed === 0, `failed=${benchFailed}`);
  record("perf", "reader node_read p95 < 100ms", bench.reader_node_read_ms.p95 < 100, `p95=${bench.reader_node_read_ms.p95}ms`);
  record("perf", "worker node_read p95 < 100ms", bench.worker_node_read_ms.p95 < 100, `p95=${bench.worker_node_read_ms.p95}ms`);

  const failed = results.filter((r) => !r.pass);
  console.log(`\nS2 SUMMARY: ${results.length - failed.length}/${results.length} PASS`);
  if (failed.length > 0) process.exit(1);
} finally {
  tcpSrv.close();
  udsSrv.close();
  rmSync(root, { recursive: true, force: true });
}
