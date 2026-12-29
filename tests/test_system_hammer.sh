#!/usr/bin/env bash
# Black-box v3 pipeline and synchronized CLI contention. No live model.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
set -e
for key in "${!DS_@}"; do unset "$key"; done
stub_v3
cli="$SKILL/bin/ds-worker"
doctor="$SKILL/bin/ds-doctor"
fail() { echo "FAIL $*" >&2; exit 1; }
pass() { echo "PASS $*"; }
trap 'echo "FAIL hammer line $LINENO" >&2; cat "$TMP/stderr" 2>/dev/null || true' ERR

cd "$TMP/work"
git init -q .
printf 'before\n' >worker.txt
printf 'before\n' >patch.txt
endpoint="$DS_ENDPOINT"
unset DS_MODEL DS_ENDPOINT DS_CONTEXT_WINDOW DS_MAX_OUTPUT_TOKENS DS_TOKEN_BUDGET
export DS_CONFIG="$TMP/config-dir/config"
"$cli" setup --non-interactive --no-doctor --endpoint "$endpoint" --model local/model \
  --context-window 32768 --max-output-tokens 512 --token-budget 200000 --set DS_CRITIC_WIRE=responses
"$doctor" >"$TMP/doctor"
grep -q '^ok    GET /models ' "$TMP/doctor"
grep -q 'DS_VERIFY_NETWORK=none' "$TMP/doctor"

role() {
  local name="$1"
  shift
  ds "$name" --quiet --json "$@" "inspect"
  [ "$RC" = 0 ] && jq -e --arg role "$name" \
    '.role==$role and .outcome=="CLEAN_RESULT" and .tokens.total>0 and .sweep_ok' <<<"$OUT" >/dev/null \
    || fail "$name ($RC) $OUT $ERR_OUT"
}
STUB_TEXT="direct ok"
role direct
[ "$(field .text)" = "direct ok" ]
STUB_TEXT=$'VERDICT: PASS\nreviewed'
role critic --file worker.txt --fail-on-verdict
[ "$(field .verdict)" = PASS ]
STUB_TEXT="$EXPLORER_REPORT"
role explorer
STUB_TEXT="$REVIEWER_REPORT"
role reviewer
pass "setup, doctor, direct, critic, explorer, reviewer"

# Collisions with the run suffix, filenames, patch extension and verify log.
export DS_API_KEY=worker DS_DIRECT_API_KEY=patch
STUB_TEXT="$WORKER_REPORT"$'\nsummary worker patch'
STUB_RUN='echo "worker patch" >worker.txt; echo complete >patch.txt'
ds worker --json --verify 'echo "worker patch"; echo "patch worker" >&2' "prepare"
[ "$RC" = 0 ] || fail "$OUT $ERR_OUT"
run="$(field .run)"
dir="$DS_STATE_DIR/runs/$run"
[ "$(field .outcome)" = CLEAN_RESULT ]
[ "$(field .verdict)" = DONE ]
[ "$(field .patch)" = "$(cd "$dir" && pwd -P)/change.patch" ]
[ "$(cat worker.txt)" = before ]
grep -q 'summary \[REDACTED\] \[REDACTED\]' <<<"$(field .text)"
jq -e '.changed_files == ["[REDACTED].txt","[REDACTED].txt"]' <<<"$OUT" >/dev/null || fail "unredacted stdout changed_files: $OUT"
if sed -n '/^--$/,$p' <<<"$ERR_OUT" | grep -Eq 'worker|patch'; then fail "unredacted summary $ERR_OUT"; fi
grep -q '\[REDACTED\]' "$dir/worker.verify"
if grep -Eq 'worker|patch' "$dir/worker.verify"; then fail "unredacted verification log"; fi
jq -e '.role=="worker" and .changed_files==["patch.txt","worker.txt"] and
  (.text|contains("summary [REDACTED] [REDACTED]")) and (.verify.command|contains("[REDACTED]"))' \
  "$dir/result.json" >/dev/null
grep -q '^+worker patch' "$dir/change.patch"
sha() { node -e 'console.log(require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync(process.argv[1])).digest("hex"))' "$1"; }
hash="$(sha "$dir/change.patch")"
[ "$hash" = "$(field .patch_sha256)" ]
[ "$hash" = "$(jq -r .patch_sha256 "$dir/result.json")" ]
"$cli" apply "$run" >"$TMP/applied"
[ "$(cat worker.txt)" = "worker patch" ] && [ "$(cat patch.txt)" = complete ] || fail "incomplete apply"
[ "$(sha "$dir/change.patch")" = "$hash" ]
unset DS_API_KEY DS_DIRECT_API_KEY
node -e 'const fs=require("node:fs"), file=process.argv[1], data=JSON.parse(fs.readFileSync(file));
  if (data.state!=="applied") process.exit(1);
  fs.writeFileSync(file,JSON.stringify({...data,updated_at:"2000-01-01T00:00:00Z"}));' "$dir/lifecycle.json"
"$cli" gc --older-than 1d --yes --json >"$TMP/gc"
jq -e --arg run "$run" '.errors==[] and any(.deleted[]; .name==$run)' "$TMP/gc" >/dev/null
[ ! -e "$dir" ]
pass "worker, redacted text and logs, raw patch checksum, apply, GC"

STUB_TEXT="$WORKER_REPORT"
STUB_RUN=""
mock_set
if [ "$(uname -s)" = Darwin ]; then
  # Bypass the stub launcher to test a real nested Seatbelt refusal.
  outer=()
  if sandbox-exec -p '(version 1)(allow default)' /usr/bin/true 2>/dev/null; then
    outer=(sandbox-exec -p '(version 1)(allow default)(deny file-write* (subpath "/private/var/empty/ds-none"))')
  fi
  rc=0
  env -u FAKE_LAUNCHER ${outer[@]+"${outer[@]}"} "$cli" worker --json --quiet nested \
    >"$TMP/nested" 2>"$TMP/stderr" || rc=$?
  [ "$rc" = 3 ] && jq -e '.outcome=="SANDBOX_NOT_APPLIED"' "$TMP/nested" >/dev/null || fail "nested worker exit $rc"
  [ -z "$(find "$DS_STATE_DIR/runs" -mindepth 1 -maxdepth 1 -type d -print -quit)" ] || fail "unstarted run leaked"
  pass "nested sandbox refusal leaves no run"
fi

# Exercise the CLI-to-profile handoff even when an outer sandbox prevents
# real kernel probes. With Seatbelt available also test the actual socket.
probe_network() {
  local mode="$1" expected="$2" verify="echo probe"
  "$doctor" --config >"$TMP/policy"
  grep -q "DS_VERIFY_NETWORK=$mode" "$TMP/policy"
  if [ "$(uname -s)" != Darwin ]; then return; fi
  if [ "${outer[0]:-}" ]; then
    verify="$(node -p process.execPath) -e 'const net=require(\"net\"), s=net.connect(new URL(\"$endpoint\").port|0,\"127.0.0.1\");
      s.on(\"connect\",()=>{console.log(\"CONNECTED\");s.destroy()});s.on(\"error\",e=>console.log(e.code));'"
    env -u FAKE_LAUNCHER "$cli" worker --quiet --json --verify "$verify" probe >"$TMP/network" 2>"$TMP/stderr"
    grep -qx "$expected" "$(jq -r .verify.log "$TMP/network")"
  else
    : >"$TMP/sandbox-args"
    role worker --verify "$verify"
    jq -es --arg mode "$mode" '
      map(select(.[-1]=="/dev/fd/3") | .[index("-p")+1]) |
      length==1 and (.[0] | contains("allow network-outbound")) == ($mode=="loopback")' "$TMP/sandbox-args" >/dev/null
  fi
}
probe_network none EPERM
"$cli" setup --non-interactive --no-doctor --config "$TEST_REAL_HOME/.config/ds-worker/config" --set DS_VERIFY_NETWORK=loopback
probe_network loopback CONNECTED
pass "verify network policy, default none and trusted loopback"


# Pause a real apply just after its first target rename. The hook only
# synchronizes the signal sender. All writes, locks and signal handlers are real.
cat >"$TMP/barrier.cjs" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const rename = fs.renameSync;
const link = fs.linkSync;
const gate = process.env.APPLY_GATE;
let first = true;
function maybePause(to) {
  if (first && path.dirname(to) === fs.realpathSync.native(".") && path.basename(to) === "a.txt") {
    first = false;
    fs.writeFileSync(gate, "ready");
    const deadline = Date.now() + 30000;
    const pause = new Int32Array(new SharedArrayBuffer(4));
    while (!fs.existsSync(gate + ".go")) {
      if (Date.now() >= deadline) throw new Error("apply barrier timed out");
      Atomics.wait(pause, 0, 0, 10);
    }
  }
}
fs.renameSync = function (from, to) {
  const result = rename(from, to);
  maybePause(to);
  return result;
};
fs.linkSync = function (from, to) {
  const result = link(from, to);
  maybePause(to);
  return result;
};
require("node:module").syncBuiltinESMExports();
NODE

node --input-type=module - "$cli" "$WORKER_REPORT" <<'NODE'
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [, , cli, text] = process.argv;
const { TMP, DS_STATE_DIR: state, MOCK_CONTROL: control } = process.env;
const runs = join(state, "runs");
const locks = join(state, "locks");
const root = realpathSync.native(".");
const read = p => readFileSync(p, "utf8").trim();
const record = (run, name) => JSON.parse(read(join(runs, run, name + ".json")));
const children = new Set();
function start(args, env = {}) {
  const child = spawn(process.execPath, [cli, ...args], {
    env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], timeout: 60000,
  });
  children.add(child);
  let out = "", err = "";
  child.stdout.on("data", b => { out += b; });
  child.stderr.on("data", b => { err += b; });
  const finished = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      children.delete(child);
      resolve({ code, signal, out, err });
    });
  });
  return { child, async expect(code) {
    const res = await finished;
    assert.equal(res.code, code, JSON.stringify({ args, ...res }));
    return res;
  } };
}
async function until(condition, what) {
  const deadline = Date.now() + 30000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("waiting for " + what);
    await delay(20);
  }
}
function respond(settings) {
  writeFileSync(control + ".next", JSON.stringify({ text, ...settings }));
  renameSync(control + ".next", control);
}
const worker = () => start(["worker", "--quiet", "--json", "prepare"]);
const gc = () => start(["gc", "--yes", "--older-than", "1d", "--json"]);
const owner = key => read(join(locks, createHash("sha256").update(key).digest("hex"), "pid"));
const signals = ["SIGTERM", "SIGINT"];
let gate;
try {
  for (const signal of signals) {
    const before = read("patch.txt");
    respond({ run: 'printf "%s\\n" "$$" >a.txt; cp a.txt b.txt; cp a.txt patch.txt' });
    const pair = await Promise.all([worker().expect(0), worker().expect(0)]);
    const [winner, other] = pair.map(r => JSON.parse(r.out));
    assert.notEqual(winner.run, other.run);
    for (const result of [winner, other]) {
      assert.equal(result.outcome, "CLEAN_RESULT");
      assert.deepEqual(result.changed_files, ["a.txt", "b.txt", "patch.txt"]);
      assert.equal(createHash("sha256").update(readFileSync(result.patch)).digest("hex"), result.patch_sha256);
    }
    assert.equal(read("patch.txt"), before);
    const expected = read(join(winner.work_dir, "a.txt"));
    assert.notEqual(expected, before);

    // A long HTTP response holds this worker in its active state. Wait for
    // the server to acknowledge the request before touching locks or signals.
    const touchFile = join(TMP, "http-" + signal);
    respond({ delayMs: 60000, touchFile });
    const pending = worker();
    await until(() => existsSync(touchFile), "active worker HTTP request");
    const active = readdirSync(runs).find(name => name.endsWith("-worker") && record(name, "lifecycle").state === "active");
    assert.ok(active);
    const activePath = realpathSync.native(join(runs, active));
    const workerToken = owner(activePath);
    assert.ok(workerToken.startsWith(pending.child.pid + " "));

    gate = join(TMP, "applying-" + signal);
    const applying = start(["apply", winner.run], {
      APPLY_GATE: gate, NODE_OPTIONS: process.env.NODE_OPTIONS + " --require=" + join(TMP, "barrier.cjs"),
    });
    await until(() => existsSync(gate), "first apply rename");
    const targetToken = owner(root);
    assert.ok(targetToken.startsWith(applying.child.pid + " "));
    const [blocked, busy, collected] = await Promise.all([
      start(["apply", other.run]).expect(2), start(["apply", active]).expect(2), gc().expect(0),
    ]);
    assert.match(blocked.err, /another apply is running/);
    assert.match(busy.err, /worker run is active/);
    const summary = JSON.parse(collected.out);
    assert.deepEqual(summary.errors, []);
    for (const name of [winner.run, other.run, active]) {
      assert.ok(summary.kept.some(e => e.name === name && /running|active/.test(e.reason)), JSON.stringify(summary));
    }
    assert.equal(owner(root), targetToken);
    assert.equal(owner(activePath), workerToken);
    assert.equal(read("a.txt"), expected);
    assert.equal(read("patch.txt"), before);
    assert.ok(applying.child.kill(signal));
    assert.ok(pending.child.kill(signal));
    writeFileSync(gate + ".go", "continue");
    const [, aborted] = await Promise.all([applying.expect(0), pending.expect(130)]);
    assert.equal(JSON.parse(aborted.out).outcome, "INTERRUPTED");
    const interrupted = record(active, "result");
    assert.equal(interrupted.outcome, "INTERRUPTED");
    assert.deepEqual(interrupted.survivors, []);
    assert.equal(interrupted.sweep_ok, true);
    assert.equal(record(active, "lifecycle").state, "finalized");
    assert.equal(record(winner.run, "lifecycle").state, "applied");
    assert.equal(record(other.run, "lifecycle").state, "finalized");
    const drift = await start(["apply", other.run]).expect(2);
    assert.match(drift.err, /changed since the run/);
    for (const path of ["a.txt", "b.txt", "patch.txt"]) assert.equal(read(path), expected);
    assert.deepEqual(readdirSync(locks), []);
    assert.ok(!readdirSync(root).some(f => f.startsWith(".ds-worker-")));
    assert.ok(!readdirSync(runs).some(f => f.startsWith(".")));
    for (const name of readdirSync(runs).filter(n => n.endsWith("-worker"))) {
      assert.ok(!readdirSync(join(runs, name)).some(f => f.includes(".tmp") || f.startsWith(".new-")));
    }
    console.log("PASS contention, active worker interruption and complete apply under " + signal);
  }
} finally {
  if (gate) writeFileSync(gate + ".go", "continue");
  for (const child of children) child.kill("SIGTERM");
}
NODE
