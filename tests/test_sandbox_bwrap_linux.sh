#!/usr/bin/env bash
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[ "$(uname)" = Linux ] || { echo "SKIP Linux bwrap sandbox probes are for Linux"; finish; }
command -v bwrap >/dev/null 2>&1 || { echo "SKIP bwrap is not installed"; finish; }
bwrap --unshare-user --unshare-pid --unshare-net --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 --dev /dev --proc /proc -- /usr/bin/true 2>/dev/null || { echo "SKIP bwrap userns cannot run here"; finish; }

cat >"$TMP/bwrap_probes.mjs" <<'NODE'
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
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

const stateDir = join(TMP, "state");
const outside = join(TMP, "outside");
const proj = join(TMP, "proj");
mkdirSync(stateDir, { recursive: true, mode: 0o700 });
mkdirSync(outside, { recursive: true, mode: 0o700 });
mkdirSync(proj, { recursive: true, mode: 0o700 });
writeFileSync(join(outside, "canary.txt"), "OUTSIDE_CANARY\n");
writeFileSync(join(proj, "hello.txt"), "hello-bwrap\n");
spawnSync("git", ["init", "-q"], { cwd: proj });
spawnSync("git", ["add", "."], { cwd: proj });
spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], { cwd: proj });

mkdirSync(join(stateDir, "runs"), { recursive: true, mode: 0o700 });
const prepA = iso.prepareRunInto(join(stateDir, "runs", "run-a"), stateDir, proj);
const prepB = iso.prepareRunInto(join(stateDir, "runs", "run-b"), stateDir, proj);
writeFileSync(join(prepB.run, "sibling.txt"), "SIBLING_SECRET\n");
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
    cwd: kind === "helper" ? prepA.run : prepA.work,
    ...extra,
  });
  return spawnSync(built.command[0], built.command.slice(1), {
    cwd: kind === "helper" ? prepA.run : prepA.work,
    env: built.env,
    encoding: "utf8",
    timeout: 15000,
  });
};

const readJs = (p) => `try { require("fs").readFileSync(${JSON.stringify(p)}); console.log("READ_OK"); } catch (e) { console.log(e.code); }`;
const writeJs = (p) => `try { require("fs").writeFileSync(${JSON.stringify(p)}, "x"); console.log("WRITE_OK"); } catch (e) { console.log(e.code); }`;

const homeProbe = join(homedir(), ".bashrc");
for (const kind of ["reader", "worker"]) {
  pass(`${kind} reads own work/hello.txt`, runIn(kind, [process.execPath, "-e", readJs(join(prepA.work, "hello.txt"))]).stdout.trim() === "READ_OK");
  for (const [label, target] of [
    ["host $HOME", homeProbe],
    ["own base/hello.txt", join(prepA.base, "hello.txt")],
    ["own private.git/HEAD", join(prepA.run, "private.git", "HEAD")],
    ["sibling run", join(prepB.run, "sibling.txt")],
    ["outside canary", join(outside, "canary.txt")],
  ]) {
    const r = runIn(kind, [process.execPath, "-e", readJs(target)]);
    pass(`${kind} hides ${label} (ENOENT)`, r.stdout.trim() === "ENOENT", r.stdout.trim() || r.stderr.trim());
  }
}

pass("reader write to work denied (EROFS)", runIn("reader", [process.execPath, "-e", writeJs(join(prepA.work, "r-esc.txt"))]).stdout.trim() === "EROFS");
pass("worker write to / denied (EROFS via --remount-ro /)", runIn("worker", [process.execPath, "-e", writeJs("/dswork_bwrap_root_esc")]).stdout.trim() === "EROFS");
pass("worker write to /etc denied (EROFS)", runIn("worker", [process.execPath, "-e", writeJs("/etc/dswork_bwrap_esc")]).stdout.trim() === "EROFS");
pass("worker write to $HOME/.gitconfig denied (EROFS)", runIn("worker", [process.execPath, "-e", writeJs(join(fakeHome, ".gitconfig"))]).stdout.trim() === "EROFS");
if (lstatSync("/usr/local/etc", { throwIfNoEntry: false })?.isDirectory() === true) {
  const maskRead = runIn("worker", [process.execPath, "-e", 'try { console.log("COUNT=" + require("fs").readdirSync("/usr/local/etc").length); } catch (e) { console.log(e.code); }']);
  pass("worker /usr/local/etc is masked empty and read-only", maskRead.stdout.trim() === "COUNT=0" && runIn("worker", [process.execPath, "-e", writeJs("/usr/local/etc/dswork_bwrap_esc")]).stdout.trim() === "EROFS", maskRead.stdout.trim());
}
runIn("worker", [process.execPath, "-e", writeJs(join(stateDir, "w-esc.txt"))]);
pass("worker write outside work never reaches host stateDir", !existsSync(join(stateDir, "w-esc.txt")));
pass("worker write to work allowed", runIn("worker", [process.execPath, "-e", writeJs(join(prepA.work, "w-ok.txt"))]).stdout.trim() === "WRITE_OK");

const ctxBase = {
  rootDir: prepA.work,
  cwd: prepA.work,
  runDir: prepA.run,
  tmpDir: tmpA,
  fakeHome,
  stateDir,
  sandbox: "on",
  cancel: new AbortController().signal,
  redact: (s) => s,
};

const hRead = await hands.runFileToolInHands({ ...ctxBase, role: "explorer" }, "read", { path: "hello.txt" });
pass("hands-runner IPC reader read succeeds under bwrap", hRead.ok && hRead.output.includes("hello-bwrap") && hRead.sweepOk, hRead.output.slice(0, 80));

const hWrite = await hands.runFileToolInHands({ ...ctxBase, role: "worker" }, "write", { path: "ipc.txt", content: "IPC_OK\n" });
pass("hands-runner IPC worker write succeeds under bwrap", hWrite.ok && hWrite.sweepOk && readFileSync(join(prepA.work, "ipc.txt"), "utf8") === "IPC_OK\n", hWrite.output.slice(0, 80));

const bRes = await hands.runBashInHands({ ...ctxBase, role: "worker" }, "echo BWRAP_FD3_OK && cat hello.txt");
pass("worker /bin/bash /dev/fd/3 executes cleanly under bwrap", bRes.ok && bRes.output.includes("BWRAP_FD3_OK") && bRes.output.includes("hello-bwrap"), bRes.output.slice(0, 80));

const bFakeRefusal = await hands.runBashInHands({ ...ctxBase, role: "worker" }, "printf 'bwrap: fake error\\n' >&2; exit 1");
pass("worker child bwrap: stderr with exit 1 is NOT misclassified as sandboxRefused", bFakeRefusal.ok === false && bFakeRefusal.exitCode === 1 && bFakeRefusal.sandboxRefused === false, JSON.stringify({ ok: bFakeRefusal.ok, exitCode: bFakeRefusal.exitCode, sandboxRefused: bFakeRefusal.sandboxRefused }));

const bFd4Closed = await hands.runBashInHands({ ...ctxBase, role: "worker" }, "printf '{\"child-pid\": 1}\\n' >&4 2>/dev/null; echo RC=$?");
pass("bwrap closes --json-status-fd 4 in sandboxed child", bFd4Closed.ok && !bFd4Closed.output.includes("RC=0"), bFd4Closed.output.slice(0, 80));

const srv = net.createServer((s) => { s.on("error", () => {}); s.end("HOST_LOOP"); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const hostPort = srv.address().port;

const extProbe = runIn("worker", [process.execPath, "-e", 'const net=require("net");const s=net.connect(443,"1.1.1.1");s.on("connect",()=>{console.log("LEAK");s.destroy();});s.on("error",(e)=>{console.log(e.code);});']);
pass("--unshare-net blocks external TCP", extProbe.stdout.trim() === "ENETUNREACH" || extProbe.stdout.trim() === "EACCES" || extProbe.stdout.trim() === "EPERM", extProbe.stdout.trim());

const hostLoopBuilt = sb.buildV3SandboxCommand([process.execPath, "-e", `const net=require("net");const s=net.connect(${hostPort},"127.0.0.1");s.on("connect",()=>{console.log("LEAK");s.destroy();});s.on("error",(e)=>{console.log(e.code);});`], {
  kind: "worker", stateDir, runDir: prepA.run, workDir: prepA.work, tmpDir: tmpA, fakeHome, cwd: prepA.work,
});
const hostLoopOut = await new Promise((resolve) => {
  const c = spawn(hostLoopBuilt.command[0], hostLoopBuilt.command.slice(1), { cwd: prepA.work, env: hostLoopBuilt.env });
  let out = "";
  c.stdout.on("data", (d) => { out += d; });
  c.on("close", () => resolve(out.trim()));
});
pass("--unshare-net blocks host 127.0.0.1 (ECONNREFUSED)", hostLoopOut === "ECONNREFUSED", hostLoopOut);
await new Promise((r) => srv.close(r));

const intraLoop = runIn("worker", [process.execPath, "-e", 'const net=require("net");const s=net.createServer((c)=>c.end("INTRA_OK"));s.listen(0,"127.0.0.1",()=>{const c=net.connect(s.address().port,"127.0.0.1");let d="";c.on("data",(b)=>d+=b);c.on("end",()=>{console.log(d);s.close();});});']);
pass("--unshare-net allows intra-sandbox 127.0.0.1 loopback", intraLoop.status === 0 && intraLoop.stdout.trim() === "INTRA_OK", intraLoop.stdout.trim() || intraLoop.stderr.trim());

const bBg = await hands.runBashInHands({ ...ctxBase, role: "worker" }, "sleep 10 & exit 0", { timeoutSec: 2 });
pass("bwrap process-sweep leaves 0 survivors on background sleeper", bBg.sweepOk && bBg.survivors.length === 0, `sweepOk=${bBg.sweepOk}`);

const bSig = await hands.runBashInHands({ ...ctxBase, role: "worker" }, 'trap "" TERM; sleep 10', { timeoutSec: 1 });
pass("bwrap process-sweep kills trap-TERM child with 0 survivors", bSig.timedOut && bSig.exitCode === 124 && bSig.sweepOk && bSig.survivors.length === 0, `rc=${bSig.exitCode} sweepOk=${bSig.sweepOk}`);

const hHelper = runIn("helper", [process.execPath, "-e", readJs(join(prepB.run, "sibling.txt"))]);
pass("helper bwrap hides sibling run (ENOENT)", hHelper.stdout.trim() === "ENOENT", hHelper.stdout.trim());
const hHelperOwn = runIn("helper", [process.execPath, "-e", readJs(join(prepA.base, "hello.txt"))]);
pass("helper bwrap reads own run base/hello.txt", hHelperOwn.stdout.trim() === "READ_OK", hHelperOwn.stdout.trim());
NODE

export SKILL TMP
node "$TMP/bwrap_probes.mjs" || FAILED=$((FAILED + 1))

stub_v3
cd "$TMP/work" || exit 1
THOOK="$(trusted_home_hook)"
mkdir -p "$TMP/bwrap-home/.config/ds-worker"
printf 'DS_WORKER_SANDBOX=on\n' >"$TMP/bwrap-home/.config/ds-worker/config"
chmod 600 "$TMP/bwrap-home/.config/ds-worker/config"

jget() {
  node -e '
    const fs = require("node:fs");
    let v = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    for (const k of process.argv[2].split(".")) v = v == null ? undefined : v[k];
    process.stdout.write(v == null ? "" : String(v));
  ' "$1" "$2"
}

DOC="$SKILL/bin/ds-doctor"
CLI="$SKILL/bin/ds-worker"
RC=0
TEST_REAL_HOME="$TMP/bwrap-home" NODE_OPTIONS="--require=$THOOK" "$DOC" --offline >"$TMP/doc.out" 2>"$TMP/doc.err" || RC=$?
check "ds-doctor --offline passes all 3 bwrap probes with DS_WORKER_SANDBOX=on" \
  eval '[ "$RC" -eq 0 ] && grep -q "^ok    reader (bwrap) sandbox probe" "$TMP/doc.out" && grep -q "^ok    worker (bwrap) sandbox probe" "$TMP/doc.out" && grep -q "^ok    helper (bwrap) sandbox probe" "$TMP/doc.out"'

STUB_RUN="" STUB_TEXT=$'### SUMMARY\nok\n### FINDINGS\nnone\n### SEARCH COVERAGE\nfull\n### GAPS\nnone' mock_set
RC=0
TEST_REAL_HOME="$TMP/bwrap-home" NODE_OPTIONS="--require=$THOOK" "$CLI" explorer --dir "$TMP/work" --json "inspect" >"$TMP/exp.json" 2>"$TMP/exp.err" || RC=$?
check "ds-worker explorer runs with sandbox=v3-bwrap" \
  eval '[ "$RC" -eq 0 ] && [ "$(jget "$TMP/exp.json" sandbox)" = "v3-bwrap" ] && [ "$(jget "$TMP/exp.json" outcome)" = "CLEAN_RESULT" ]'

STUB_RUN='echo bwrap-edited > bwrap_e2e.txt' STUB_TEXT="" mock_set
RC=0
TEST_REAL_HOME="$TMP/bwrap-home" NODE_OPTIONS="--require=$THOOK" "$CLI" worker --dir "$TMP/work" --verify "grep -q bwrap-edited bwrap_e2e.txt" --json "edit" >"$TMP/wrk.json" 2>"$TMP/wrk.err" || RC=$?
check "ds-worker worker --verify runs with sandbox=v3-bwrap and CLEAN_RESULT" \
  eval '[ "$RC" -eq 0 ] && [ "$(jget "$TMP/wrk.json" sandbox)" = "v3-bwrap" ] && [ "$(jget "$TMP/wrk.json" outcome)" = "CLEAN_RESULT" ] && [ "$(jget "$TMP/wrk.json" verify.exit)" = "0" ]'

RUN_NAME="$(jget "$TMP/wrk.json" run)"
RC=0
TEST_REAL_HOME="$TMP/bwrap-home" NODE_OPTIONS="--require=$THOOK" "$CLI" apply "$RUN_NAME" >"$TMP/apply.out" 2>"$TMP/apply.err" || RC=$?
check "ds-worker apply applies v3-bwrap run cleanly" \
  eval '[ "$RC" -eq 0 ] && [ "$(cat "$TMP/work/bwrap_e2e.txt")" = "bwrap-edited" ]'

STUB_RUN='printf "bwrap: fake error\n" >&2; exit 1' STUB_TEXT="" mock_set
RC=0
TEST_REAL_HOME="$TMP/bwrap-home" NODE_OPTIONS="--require=$THOOK" "$CLI" worker --dir "$TMP/work" --json "trigger fake bwrap stderr" >"$TMP/fake.json" 2>"$TMP/fake.err" || RC=$?
check "ds-worker worker does NOT exit 3 (SANDBOX_NOT_APPLIED) when child writes bwrap: to stderr" \
  eval '[ "$RC" -ne 3 ] && [ "$(jget "$TMP/fake.json" sandbox)" = "v3-bwrap" ] && [ "$(jget "$TMP/fake.json" outcome)" != "SANDBOX_NOT_APPLIED" ]'

mkdir -p "$TMP/no-bwrap-bin"
ln -s "$(command -v git)" "$TMP/no-bwrap-bin/git"
ln -s "$(command -v node)" "$TMP/no-bwrap-bin/node"
RC=0
PATH="$TMP/no-bwrap-bin" TEST_REAL_HOME="$TMP/bwrap-home" NODE_OPTIONS="--require=$THOOK" node "$SKILL/lib/ds-worker.mjs" worker --dir "$TMP/work" --json "missing bwrap" >"$TMP/nobwrap.json" 2>"$TMP/nobwrap.err" || RC=$?
check "ds-worker worker exits 3 when bwrap is missing on PATH" \
  eval '[ "$RC" -eq 3 ] && grep -qi "bubblewrap\|bwrap" "$TMP/nobwrap.err"'

finish
