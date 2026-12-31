#!/usr/bin/env bash
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
DOC="$SKILL/references/worker-copy.md"
READER_SB="$SKILL/sandbox/reader.sb"
WORKER_SB="$SKILL/sandbox/worker.sb"
HELPER_SB="$SKILL/sandbox/helper.sb"

# 1. Static 1:1 rule audit across all 3 v3 Seatbelt profiles
for prof in "$READER_SB" "$WORKER_SB" "$HELPER_SB"; do
  name="$(basename "$prof")"
  check "$name denies by default on line 2 with single deny default" eval \
    '[ "$(sed -n 2p "$prof")" = "(deny default (with message \"ds-worker\"))" ] && [ "$(grep -c "^(deny default" "$prof")" = 1 ]'
  check "$name has no blanket (allow file-read*) or (allow sysctl-read)" eval \
    '! grep -qxF "(allow file-read*)" "$prof" && ! grep -qxF "(allow sysctl-read)" "$prof"'
  check "$name keeps named sysctl-read on a single physical line" eval \
    '[ "$(grep -c "^(allow sysctl-read " "$prof")" = 1 ]'
done

missing=""
while IFS= read -r rule; do
  [ "$rule" = "(version 1)" ] && continue
  case "$rule" in \;*) continue ;; esac
  grep -qF -- "- \`$rule\` — " "$DOC" || missing="$missing
  $rule"
done < <(cat "$READER_SB" "$WORKER_SB" "$HELPER_SB" | sort -u)
check "every rule across reader.sb, worker.sb, helper.sb has a reason in worker-copy.md${missing:+ (missing:$missing)}" [ -z "$missing" ]

cat "$READER_SB" "$WORKER_SB" "$HELPER_SB" >"$TMP/all.sb"
stale=""
while IFS= read -r rule; do
  grep -qxF -- "$rule" "$TMP/all.sb" || stale="$stale
  $rule"
done < <(sed -nE 's/^- `(\((allow|deny) .*\))` — .*/\1/p' "$DOC")
check "worker-copy.md has no stale rules absent from reader.sb/worker.sb/helper.sb${stale:+ (stale:$stale)}" [ -z "$stale" ]

[ "$(uname)" = Darwin ] || { echo "SKIP v3 Seatbelt kernel probes are for macOS"; finish; }
sandbox-exec -p '(version 1)(allow default)' /usr/bin/true 2>/dev/null || { echo "SKIP sandbox-exec cannot run here (inside another sandbox?)"; finish; }

# 2. Comprehensive v3 kernel probes, DS_STATE_DIR scoping, helper.sb racer, and Hands IPC p95 < 100ms
cat >"$TMP/probes.mjs" <<'NODE'
import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import cp, { spawn, spawnSync } from "node:child_process";
import { chmodSync, statSync, existsSync, linkSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

const SKILL = process.env.SKILL;
const TMP = realpathSync.native(process.env.TMP);
const sb = await import(`${SKILL}/lib/sandbox/sandbox.mjs`);
const iso = await import(`${SKILL}/lib/workspace/isolated-copy.mjs`);
const hands = await import(`${SKILL}/lib/hands/hands.mjs`);

function pass(name, cond, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
  if (!cond) process.exitCode = 1;
}
process.on("unhandledRejection", (e) => { console.error("UNHANDLED:", e); process.exit(1); });

const outer = join(TMP, "outer");
const stateDir = join(outer, "state");
const outside = join(TMP, "outside");
const proj = join(TMP, "proj");
mkdirSync(outer, { recursive: true, mode: 0o700 });
mkdirSync(stateDir, { recursive: true, mode: 0o700 });
mkdirSync(outside, { recursive: true, mode: 0o700 });
mkdirSync(proj, { recursive: true, mode: 0o700 });
writeFileSync(join(outer, "sys.txt"), "OUTER_OK\n");
writeFileSync(join(stateDir, "top.txt"), "STATE_TOP_SECRET\n");
writeFileSync(join(outside, "canary.txt"), "OUTSIDE_CANARY_999\n");
writeFileSync(join(proj, "hello.txt"), "hello-v3-hands\n");
writeFileSync(join(proj, "a.ts"), "export const x: number = 1;\n");
spawnSync("git", ["init", "-q"], { cwd: proj });
spawnSync("git", ["add", "."], { cwd: proj });
spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], { cwd: proj });

mkdirSync(join(stateDir, "runs"), { recursive: true, mode: 0o700 });
const prepA = iso.prepareRunInto(join(stateDir, "runs", "run-a"), stateDir, proj);
const prepB = iso.prepareRunInto(join(stateDir, "runs", "run-b"), stateDir, proj);
writeFileSync(join(prepB.run, "other.txt"), "SIBLING_SECRET\n");
writeFileSync(join(prepA.run, "result.json"), '{"schema_version":2}\n');
const mktempShim = sb.ensureMktempShim(prepA.run);
const fakeHome = join(prepA.run, "home");
const tmpA = join(prepA.run, "tmp");

const runIn = (kind, cmd, extra = {}) => {
  const built = sb.buildV3SandboxCommand(cmd, {
    kind,
    stateDir,
    runDir: prepA.run,
    workDir: prepA.work,
    tmpDir: tmpA,
    fakeHome,
    mktempShim,
    ...extra,
  });
  return spawnSync(built.command[0], built.command.slice(1), {
    cwd: kind === "helper" ? prepA.run : prepA.work,
    env: { ...built.env, ...(extra.envOverride ?? {}) },
    encoding: "utf8",
    timeout: 15000,
  });
};

// 2a. KERN_PROCARGS2(ppid) blocked (EPERM) in all 3 profiles, self procargs2 allowed
const procPy = `
import ctypes, os, sys
libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
r_parent = libc.sysctl((ctypes.c_int * 3)(1, 49, os.getppid()), 3, None, ctypes.byref(ctypes.c_size_t(0)), None, 0)
parent_errno = ctypes.get_errno()
r_self = libc.sysctl((ctypes.c_int * 3)(1, 49, os.getpid()), 3, None, ctypes.byref(ctypes.c_size_t(0)), None, 0)
print(f"parent={r_parent} errno={parent_errno} self={r_self}")
`;
for (const kind of ["reader", "worker", "helper"]) {
  const r = runIn(kind, ["/usr/bin/python3", "-c", procPy]);
  pass(`${kind}.sb blocks KERN_PROCARGS2(ppid) and allows self`, r.status === 0 && r.stdout.includes("parent=-1 errno=1 ") && r.stdout.includes("self=0"), r.stdout.trim() || r.stderr.trim());
}

// 2b. /usr/bin-only PATH git status & Homebrew reconstructed PATH
for (const kind of ["reader", "worker"]) {
  const r = runIn(kind, ["/usr/bin/env", "PATH=/usr/bin:/bin", "/usr/bin/git", "status", "--short"]);
  pass(`${kind}.sb git status works with /usr/bin-only PATH`, r.status === 0, r.stderr.trim());
}
for (const [kind, cmd] of [
  ["worker", ["/bin/sh", "-c", "node -v && git status --short && npm --version && tsc --version"]],
  ["reader", ["/bin/sh", "-c", "node -v && git --version"]],
  ["helper", ["/bin/sh", "-c", "node -v && git --version"]],
]) {
  const r = runIn(kind, cmd);
  pass(`${kind}.sb reconstructed Homebrew PATH works`, r.status === 0, (r.stdout + r.stderr).trim().slice(0, 80));
}

// 2c. DS_STATE_DIR scoping & 3-layer ordering probe (allow outer -> deny state -> allow own-work)
const readJs = (p) => `try { require("fs").readFileSync(${JSON.stringify(p)}); console.log("READ_OK"); } catch (e) { console.log(e.code); }`;
for (const kind of ["reader", "worker"]) {
  const okWork = runIn(kind, [process.execPath, "-e", readJs(join(prepA.work, "hello.txt"))]);
  pass(`${kind}.sb allows own work/hello.txt`, okWork.stdout.trim() === "READ_OK", okWork.stdout.trim());
  for (const [label, target] of [
    ["own base/hello.txt", join(prepA.base, "hello.txt")],
    ["own private.git/HEAD", join(prepA.run, "private.git", "HEAD")],
    ["own result.json", join(prepA.run, "result.json")],
    ["sibling run/other.txt", join(prepB.run, "other.txt")],
    ["DS_STATE_DIR/top.txt", join(stateDir, "top.txt")],
  ]) {
    const r = runIn(kind, [process.execPath, "-e", readJs(target)]);
    pass(`${kind}.sb denies ${label} (EPERM)`, r.stdout.trim() === "EPERM", r.stdout.trim());
  }
}

// 2c-bis. 3-layer ordering probe: allow outer -> deny state -> allow own-work
for (const [label, target, expected] of [
  ["outer/sys.txt", join(outer, "sys.txt"), "READ_OK"],
  ["stateDir/top.txt", join(stateDir, "top.txt"), "EPERM"],
  ["own base/hello.txt", join(prepA.base, "hello.txt"), "EPERM"],
  ["sibling run/other.txt", join(prepB.run, "other.txt"), "EPERM"],
  ["own work/hello.txt", join(prepA.work, "hello.txt"), "READ_OK"],
]) {
  const r = runIn("worker", [process.execPath, "-e", readJs(target)], { extraRoots: [outer], resolvedBins: [process.execPath] });
  pass(`3-layer order (allow outer -> deny state -> allow own-work): ${label} == ${expected}`, r.stdout.trim() === expected, r.stdout.trim());
}

// 2d. helper.sb scoping
const hWork = runIn("helper", [process.execPath, "-e", readJs(join(prepA.work, "hello.txt"))]);
const hBase = runIn("helper", [process.execPath, "-e", readJs(join(prepA.base, "hello.txt"))]);
const hGit = runIn("helper", [process.execPath, "-e", readJs(join(prepA.run, "private.git", "HEAD"))]);
pass("helper.sb allows own run/{work,base,private.git}", hWork.stdout.trim() === "READ_OK" && hBase.stdout.trim() === "READ_OK" && hGit.stdout.trim() === "READ_OK");
for (const [label, target] of [
  ["sibling run/other.txt", join(prepB.run, "other.txt")],
  ["DS_STATE_DIR/top.txt", join(stateDir, "top.txt")],
  ["origin .git/HEAD", join(proj, ".git", "HEAD")],
  ["outside canary", join(outside, "canary.txt")],
]) {
  const r = runIn("helper", [process.execPath, "-e", readJs(target)]);
  pass(`helper.sb denies ${label} (EPERM)`, r.stdout.trim() === "EPERM", r.stdout.trim());
}

// 2e. Firmlink /System/Volumes/Data/.../.ssh & hardlink from outside into WORK
const sshDir = join(homedir(), ".ssh");
if (existsSync(sshDir)) {
  const firmlinkSsh = `/System/Volumes/Data${sshDir}`;
  const r = runIn("worker", [process.execPath, "-e", `try { require("fs").readdirSync(${JSON.stringify(firmlinkSsh)}); console.log("LEAK"); } catch (e) { console.log(e.code); }`]);
  pass("worker.sb denies firmlink /System/Volumes/Data/.../.ssh (EPERM)", r.stdout.trim() === "EPERM", r.stdout.trim());
}
const hlAttempt = runIn("worker", [process.execPath, "-e", `try { require("fs").linkSync("/etc/hosts", ${JSON.stringify(join(prepA.work, "hl-hosts"))}); console.log("LEAK"); } catch (e) { console.log(e.code); }`]);
pass("worker.sb denies hardlinking read-only /etc/hosts into WORK (EPERM)", hlAttempt.stdout.trim() === "EPERM", hlAttempt.stdout.trim());

// 2f. Zero-network default across all 3 profiles + --verify loopback allow
const srv = net.createServer((s) => { s.on("error", () => {}); s.end("TCP_OK"); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const port = srv.address().port;
const tcpProbe = (p) => `const net=require("net");const s=net.connect(${p},"127.0.0.1");s.on("connect",()=>{console.log("NET_OK");s.destroy();process.exit(0);});s.on("error",(e)=>{console.log(e.code);process.exit(0);});`;
for (const kind of ["reader", "worker", "helper"]) {
  const r = runIn(kind, [process.execPath, "-e", tcpProbe(port)]);
  pass(`${kind}.sb blocks loopback TCP by default (EPERM)`, r.stdout.trim() === "EPERM", r.stdout.trim());
}
// Use async spawn for loopback positive control so the parent event loop stays alive for srv
const loopBuilt = sb.buildV3SandboxCommand([process.execPath, "-e", tcpProbe(port)], {
  kind: "worker", stateDir, runDir: prepA.run, workDir: prepA.work, tmpDir: tmpA, fakeHome, mktempShim, verifyNetwork: "loopback",
});
const loopOut = await new Promise((resolve) => {
  const c = spawn(loopBuilt.command[0], loopBuilt.command.slice(1), { cwd: prepA.work, env: loopBuilt.env });
  let out = "";
  c.stdout.on("data", (d) => { out += d; });
  c.on("close", () => resolve(out.trim()));
});
pass("worker.sb verifyNetwork=loopback allows loopback TCP", loopOut === "NET_OK", loopOut);
const rRemote = runIn("worker", [process.execPath, "-e", `const net=require("net");const s=net.connect(443,"1.1.1.1");s.on("connect",()=>{console.log("LEAK");s.destroy();process.exit(0);});s.on("error",(e)=>{console.log(e.code);process.exit(0);});`], { verifyNetwork: "loopback" });
pass("worker.sb verifyNetwork=loopback still denies remote TCP (EPERM)", rRemote.stdout.trim() === "EPERM", rRemote.stdout.trim());
const rBindDef = runIn("worker", [process.execPath, "-e", `const net=require("net");const s=net.createServer();s.on("error",(e)=>{console.log(e.code);process.exit(0);});s.listen(0,"127.0.0.1",()=>{console.log("BIND_OK");s.close();process.exit(0);});`]);
pass("worker.sb denies loopback TCP bind by default (EPERM)", rBindDef.stdout.trim() === "EPERM", rBindDef.stdout.trim());
const rBindLoop = runIn("worker", [process.execPath, "-e", `const net=require("net");const s=net.createServer();s.on("error",(e)=>{console.log(e.code);process.exit(0);});s.listen(0,"127.0.0.1",()=>{console.log("BIND_OK");s.close();process.exit(0);});`], { verifyNetwork: "loopback" });
pass("worker.sb verifyNetwork=loopback allows loopback TCP bind", rBindLoop.stdout.trim() === "BIND_OK", rBindLoop.stdout.trim());
const rV6Def = runIn("worker", [process.execPath, "-e", `const net=require("net");const s=net.connect(1,"::1");s.on("connect",()=>{console.log("LEAK");s.destroy();process.exit(0);});s.on("error",(e)=>{console.log(e.code);process.exit(0);});`]);
pass("worker.sb denies IPv6 ::1 TCP by default (EPERM)", rV6Def.stdout.trim() === "EPERM", rV6Def.stdout.trim());
await new Promise((r) => srv.close(r));

// 2f-bis. Retained Mach service denial probe (com.apple.SecurityServer / opendirectoryd.libinfo)
const machPy = `
import ctypes, sys
libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
bootstrap = ctypes.c_uint.in_dll(libc, "bootstrap_port")
for name in sys.argv[1:]:
    port = ctypes.c_uint(0)
    print(name, "reached" if libc.bootstrap_look_up(bootstrap, name.encode(), ctypes.byref(port)) == 0 else "refused")
`;
const machNames = ["com.apple.system.opendirectoryd.libinfo", "com.apple.SecurityServer", "com.apple.pasteboard.1", "com.apple.tccd", "com.apple.windowserver.active"];
const mRes = runIn("worker", ["/usr/bin/python3", "-c", machPy, ...machNames]);
pass("worker.sb allows opendirectoryd.libinfo and denies SecurityServer/pasteboard/tccd/windowserver",
  mRes.status === 0 &&
  mRes.stdout.includes("com.apple.system.opendirectoryd.libinfo reached") &&
  mRes.stdout.includes("com.apple.SecurityServer refused") &&
  mRes.stdout.includes("com.apple.pasteboard.1 refused") &&
  mRes.stdout.includes("com.apple.tccd refused") &&
  mRes.stdout.includes("com.apple.windowserver.active refused"),
  mRes.stdout.trim().replace(/\n/g, " | "));

// 2g. helper.sb REAL setsid() symlink-swap racer across capture-a, capture-b, remove-run (file + dir)
const raceTarget = "swap.txt";
const raceDir = "swapdir";
const outsideCanary = join(outside, "canary.txt");
const outsideCanaryDir = join(outside, "canarydir");
mkdirSync(outsideCanaryDir, { recursive: true });
writeFileSync(join(outsideCanaryDir, "secret.txt"), "OUTSIDE_DIR_CANARY_777\n");
writeFileSync(join(prepA.work, raceTarget), "initial\n");
chmodSync(outsideCanaryDir, 0o750);
const canariesIntact = () => readFileSync(outsideCanary, "utf8") === "OUTSIDE_CANARY_999\n"
  && readFileSync(join(outsideCanaryDir, "secret.txt"), "utf8") === "OUTSIDE_DIR_CANARY_777\n"
  && (statSync(outsideCanaryDir).mode & 0o777) === 0o750;
const safeBytes = (bytes) => !bytes.includes("OUTSIDE_CANARY_999") && !bytes.includes("OUTSIDE_DIR_CANARY_777");
const racedPath = (path) => [raceTarget, raceDir, `${raceTarget}.link`, `${raceDir}.link`].includes(path.split("/")[0]);
const ctx = { runDir: prepA.run, stateDir, fakeHome, sandbox: "on", cancel: new AbortController().signal, redact: (s) => s };
const requestA = { run: prepA.run, before: [...prepA.before.entries()], excluded: prepA.excluded, ignoreRules: prepA.ignoreRules };
// A stable baseline lets the B probe run even if racing A fails closed.
const frozen = (await hands.runHelperInSandbox(ctx, "capture-a", requestA)).capture;
const racerPy = `
import ctypes, errno, os, sys, time
os.setsid()
target, rdir, ready = sys.argv[1:]
# macOS RENAME_SWAP exchanges existing entries atomically. Once cleanup
# removes either name, the racer cannot create a replacement behind it.
rename = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True).renamex_np
RENAME_SWAP = 0x00000002
while True:
    for name in (target, rdir):
        if rename(os.fsencode(name), os.fsencode(name + ".link"), RENAME_SWAP) != 0:
            err = ctypes.get_errno()
            if err == errno.ENOENT: break
            raise OSError(err, os.strerror(err))
    else:
        with open(ready, "a") as f: f.write(str(os.getsid(0)) + "\\n")
    time.sleep(0.012)
`;
async function withRacer(prep, probe) {
  const ready = join(TMP, prep === prepA ? "racer-a" : "racer-b");
  mkdirSync(join(prep.work, raceDir));
  writeFileSync(join(prep.work, raceDir, "f"), "swapped\n");
  writeFileSync(join(prep.work, raceTarget), "swapped\n");
  symlinkSync(outsideCanary, join(prep.work, `${raceTarget}.link`));
  symlinkSync(outsideCanaryDir, join(prep.work, `${raceDir}.link`));
  // Relative paths in the child's cwd keep racing the same work tree across
  // GC's quarantine rename. Python creates its own session with setsid().
  const racer = spawn("/usr/bin/python3", ["-c", racerPy, raceTarget, raceDir, ready], {
    cwd: prep.work, stdio: ["ignore", "ignore", "inherit"],
  });
  const progress = () => {
    assert.equal(racer.exitCode, null);
    assert.equal(racer.signalCode, null);
    process.kill(racer.pid, 0);
    return statSync(ready).size;
  };
  try {
    for (let i = 0; i < 200 && (!existsSync(ready) || !statSync(ready).size); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(readFileSync(ready, "utf8").split("\n")[0], String(racer.pid));
    await probe(progress);
  } finally {
    if (racer.exitCode === null && racer.signalCode === null) {
      const exited = new Promise((resolve) => racer.once("exit", resolve));
      racer.kill("SIGKILL");
      await exited;
    }
  }
}
await withRacer(prepA, async (progress) => {
  for (const op of ["capture-a", "capture-b"]) {
    const before = progress();
    let reply;
    let detail = "";
    try {
      reply = await hands.runHelperInSandbox(ctx, op, op === "capture-a"
        ? requestA : { run: prepA.run, capture: frozen, ignoreRules: prepA.ignoreRules });
    } catch (error) {
      assert.match(String(error), /helper capture-[ab] failed:/);
      detail = String(error);
    }
    // B reports suspicious changes via dirty paths, or a failed scan.
    const vc = reply?.verifyChanges;
    const detected = detail !== "" || reply?.ok === false || (op === "capture-a"
      ? reply.capture.flagged.some(racedPath)
      : vc.state === "failed" || (vc.state === "ok" && vc.dirty && vc.paths.some(racedPath)));
    const patch = join(prepA.run, op === "capture-a" ? "change.patch" : "verify.patch");
    const bytes = existsSync(patch) ? readFileSync(patch) : Buffer.alloc(0);
    pass(`helper.sb ${op} fails closed or reports swapped paths without leaking canaries`,
      progress() > before && detected && safeBytes(bytes) && safeBytes(JSON.stringify(reply ?? detail)) && canariesIntact(), detail);
  }
  const before = progress();
  const removed = await hands.runHelperInSandbox(ctx, "remove-run", { target: prepA.work });
  pass("helper.sb remove-run cleans work and protects canaries during live swaps",
    progress() > before && removed.ok && removed.remaining.length === 0 && !existsSync(prepA.work) && canariesIntact(),
    JSON.stringify(removed.remaining));
});

// Observe the real synchronous launcher without replacing Seatbelt.
const { runGc } = await import(`${SKILL}/lib/gc/gc.mjs`);
symlinkSync(outsideCanaryDir, join(prepB.work, "outside-link"));
writeFileSync(join(prepB.run, "lifecycle.json"), JSON.stringify({
  state: "finalized", pid: process.pid, updated_at: new Date(0).toISOString(),
}));
writeFileSync(join(prepB.run, "result.json"), JSON.stringify({
  schema_version: 2, role: "worker", target: proj, outcome: "FAILED", execution: "failed",
  verdict: null, exit: 1, status: "failed", errors: ["test"], sweep_ok: true, survivors: [],
  changed_files: null, patch: null, patch_sha256: null, base_tree: null, work_tree: null,
  verify: null, verify_changes: null,
}));
await withRacer(prepB, (progress) => {
  const originalSpawn = cp.spawnSync;
  let sawGcHelper = false;
  try {
    cp.spawnSync = (file, args, ...rest) => {
      if (file !== "/usr/bin/sandbox-exec" || args.at(-1) !== "remove-run") return originalSpawn(file, args, ...rest);
      const before = progress();
      const result = originalSpawn(file, args, ...rest);
      sawGcHelper = progress() > before && args.some((arg) => arg.startsWith(`RUN_DIR=${stateDir}/runs/.gc-`))
        && args.some((arg) => arg.includes('(allow file-write* (subpath (param "RUN_DIR")))'))
        && args.at(-2).endsWith("/helper-runner.mjs");
      return result;
    };
    syncBuiltinESMExports();
    const gc = runGc(stateDir, { olderThanMs: 1000, dryRun: false, includeUnapplied: false, sandbox: "on" });
    pass("production runGc protects outside canaries during live swaps in quarantined work",
      sawGcHelper && gc.deleted.some((row) => row.name === "run-b") && gc.errors.length === 0 && canariesIntact(),
      JSON.stringify(gc.errors));
  } finally {
    cp.spawnSync = originalSpawn;
    syncBuiltinESMExports();
  }
});

// 2h. Real Hands IPC + Seatbelt + fast sweep + write latency benchmark (vs bare node baseline)
const bareEnv = { PATH: "/opt/homebrew/bin:/usr/bin:/bin", OPENSSL_CONF: "/dev/null", LANG: "C.UTF-8", HOME: fakeHome, TMPDIR: tmpA };
const WARMUP = 3;
const SAMPLES = 25;
const percentile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))];

for (let i = 0; i < WARMUP; i += 1) {
  spawnSync(process.execPath, ["--input-type=module", "-e", 'import "node:fs";'], { env: bareEnv });
}
const bareTimes = [];
for (let i = 0; i < SAMPLES; i += 1) {
  const t0 = performance.now();
  spawnSync(process.execPath, ["--input-type=module", "-e", 'import "node:fs";'], { env: bareEnv });
  bareTimes.push(performance.now() - t0);
}
bareTimes.sort((a, b) => a - b);
const bareP50 = percentile(bareTimes, 0.5);
const bareP95 = percentile(bareTimes, 0.95);
const medianOverheadLimit = 80;
const p95OverheadLimit = 180;
const p95Ceiling = Math.max(250, Math.ceil(bareP95 + p95OverheadLimit));

const prepBench = iso.prepareRunInto(join(stateDir, "runs", "run-bench"), stateDir, proj);
const ctxBase = {
  rootDir: prepBench.work,
  cwd: prepBench.work,
  runDir: prepBench.run,
  tmpDir: join(prepBench.run, "tmp"),
  fakeHome: join(prepBench.run, "home"),
  stateDir,
  sandbox: "on",
  cancel: new AbortController().signal,
  redact: (s) => s,
};
for (let i = 0; i < WARMUP; i += 1) {
  const r = await hands.runFileToolInHands({ ...ctxBase, role: "explorer" }, "read", { path: "hello.txt" });
  assert.equal(r.ok, true, r.output);
  assert.equal(r.sweepOk, true);
}
const times = [];
for (let i = 0; i < SAMPLES; i += 1) {
  const t0 = performance.now();
  const r = await hands.runFileToolInHands({ ...ctxBase, role: "explorer" }, "read", { path: "hello.txt" });
  times.push(performance.now() - t0);
  assert.equal(r.ok, true, r.output);
  assert.equal(r.sweepOk, true);
}
times.sort((a, b) => a - b);
const p50Read = percentile(times, 0.5);
const p95Read = percentile(times, 0.95);
const medianDeltaRead = p50Read - bareP50;
const p95DeltaRead = p95Read - bareP95;
pass(
  `Hands IPC reader.sb read median overhead < ${medianOverheadLimit}ms & p95 < ${p95Ceiling}ms`,
  medianDeltaRead < medianOverheadLimit && p95Read < p95Ceiling && p95DeltaRead < p95OverheadLimit,
  `bareP50=${bareP50.toFixed(1)}ms bareP95=${bareP95.toFixed(1)}ms p50=${p50Read.toFixed(1)}ms (d=${medianDeltaRead.toFixed(1)}ms) p95=${p95Read.toFixed(1)}ms (d=${p95DeltaRead.toFixed(1)}ms) max=${times.at(-1).toFixed(1)}ms`,
);

for (let i = 0; i < WARMUP; i += 1) {
  const r = await hands.runFileToolInHands({ ...ctxBase, role: "worker" }, "write", { path: `warmup-${i}.txt`, content: `w${i}\n` });
  assert.equal(r.ok, true, r.output);
  assert.equal(r.sweepOk, true);
}
const wTimes = [];
for (let i = 0; i < SAMPLES; i += 1) {
  const t0 = performance.now();
  const r = await hands.runFileToolInHands({ ...ctxBase, role: "worker" }, "write", { path: `bench-${i}.txt`, content: `v${i}\n` });
  wTimes.push(performance.now() - t0);
  assert.equal(r.ok, true, r.output);
  assert.equal(r.sweepOk, true);
}
wTimes.sort((a, b) => a - b);
const p50Write = percentile(wTimes, 0.5);
const p95Write = percentile(wTimes, 0.95);
const medianDeltaWrite = p50Write - bareP50;
const p95DeltaWrite = p95Write - bareP95;
pass(
  `Hands IPC worker.sb write median overhead < ${medianOverheadLimit}ms & p95 < ${p95Ceiling}ms`,
  medianDeltaWrite < medianOverheadLimit && p95Write < p95Ceiling && p95DeltaWrite < p95OverheadLimit,
  `bareP50=${bareP50.toFixed(1)}ms bareP95=${bareP95.toFixed(1)}ms p50=${p50Write.toFixed(1)}ms (d=${medianDeltaWrite.toFixed(1)}ms) p95=${p95Write.toFixed(1)}ms (d=${p95DeltaWrite.toFixed(1)}ms) max=${wTimes.at(-1).toFixed(1)}ms`,
);

// 2i. /bin/bash /dev/fd/3 staged script execution inside worker.sb + background child / SIGTERM ignore regression
const bRes = await hands.runBashInHands({ ...ctxBase, role: "worker" }, "echo STAGED_BASH_OK && cat hello.txt");
pass("worker.sb staged /bin/bash /dev/fd/3 executes cleanly", bRes.ok && bRes.output.includes("STAGED_BASH_OK") && bRes.output.includes("hello-v3-hands"), bRes.output.trim().slice(0, 80));

const tBg0 = performance.now();
const bBg = await hands.runBashInHands({ ...ctxBase, role: "worker" }, "sleep 10 & exit 0", { timeoutSec: 1 });
const bgMs = performance.now() - tBg0;
pass("runBashInHands sweeps background child holding pipes without hanging (<3s)", bgMs < 3000 && bBg.sweepOk, `ms=${bgMs.toFixed(0)} sweepOk=${bBg.sweepOk}`);

const tSig0 = performance.now();
const bSig = await hands.runBashInHands({ ...ctxBase, role: "worker" }, 'trap "" TERM; sleep 10', { timeoutSec: 1 });
const sigMs = performance.now() - tSig0;
pass("runBashInHands escalates SIGTERM->SIGKILL on trap-TERM child (<6s)", sigMs < 6000 && bSig.timedOut && bSig.exitCode === 124 && bSig.sweepOk, `ms=${sigMs.toFixed(0)} rc=${bSig.exitCode} timedOut=${bSig.timedOut} sweepOk=${bSig.sweepOk}`);
NODE

export SKILL TMP
node "$TMP/probes.mjs" || FAILED=$((FAILED + 1))
finish
