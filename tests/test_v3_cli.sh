#!/usr/bin/env bash
set -euo pipefail
for key in "${!DS_@}"; do unset "$key"; done

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SKILL="$ROOT/skills/worker"
WORKER="$SKILL/bin/ds-worker"
DOCTOR="$SKILL/bin/ds-doctor"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/ds-v3-cli.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

pass() { printf 'PASS %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; exit 1; }

export HOME="$TMP/home"
export XDG_CONFIG_HOME="$HOME/.config"
export DS_STATE_DIR="$TMP/state"
export DS_CONFIG="$TMP/cfg/config"
export TEST_REAL_HOME="$TMP/real-home"
mkdir -p "$HOME/.config/ds-worker" "$TMP/real-home" "$TMP/cfg" "$DS_STATE_DIR" "$TMP/repo"
chmod 700 "$HOME" "$HOME/.config" "$HOME/.config/ds-worker" "$TMP/real-home" "$TMP/cfg" "$DS_STATE_DIR"
cat >"$TMP/trusted-home.cjs" <<'THOOK'
const os = require("os");
const orig = os.userInfo;
os.userInfo = function (...args) {
  const info = orig.apply(this, args);
  return process.env.TEST_REAL_HOME ? { ...info, homedir: process.env.TEST_REAL_HOME } : info;
};
require("module").syncBuiltinESMExports();
THOOK
export NODE_OPTIONS="--require=$TMP/trusted-home.cjs"

# Start a local mock OpenAI-compatible HTTP server (chat + responses + /models)
PORT_FILE="$TMP/port"
REQ_LOG="$TMP/reqs.jsonl"
node - "$PORT_FILE" "$REQ_LOG" <<'EOF' &
import { createServer } from "node:http";
import { appendFileSync, writeFileSync } from "node:fs";

const [portFile, reqLog] = process.argv.slice(2);
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const bodyRaw = Buffer.concat(chunks).toString("utf8");
  const body = bodyRaw ? JSON.parse(bodyRaw) : {};
  appendFileSync(reqLog, JSON.stringify({ method: req.method, url: req.url, auth: req.headers.authorization || "", model: body.model, effort: body.reasoning_effort || body.reasoning?.effort || "", stream: body.stream, tools: (body.tools || []).length }) + "\n");

  if (req.method === "GET" && req.url === "/v1/models") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "mock-local" }, { id: "mock-critic" }, { id: "mock-resp" }] }));
    return;
  }
  if (req.method === "POST" && req.url === "/v1/responses") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "VERDICT: PASS\nAll checks ok." }] }],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    }));
    return;
  }
  if (req.method === "POST" && req.url === "/v1/chat/completions") {
    const promptText = JSON.stringify(body.messages || []);
    let text = "Hello from mock v3.";
    let toolCalls = null;
    if (promptText.includes("Reply with OK.") && body.model === "http500-model") {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "server error" } }));
      return;
    }
    if (promptText.includes("Reply with OK.") && body.model === "effort-reject-model" && body.reasoning_effort) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "reasoning_effort unsupported" } }));
      return;
    }
    if (promptText.includes("PROBE_EFFORT_FAIL") && body.reasoning_effort) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "reasoning_effort unsupported" } }));
      return;
    }
    if (promptText.includes("MAKE_FIX_NEEDED")) {
      text = "VERDICT: FIX_NEEDED\nNeeds clarification.";
    } else if (promptText.includes("MAKE_MISSING_VERDICT")) {
      text = "No verdict header here.";
    } else if (promptText.includes("EXPLORE_NOW")) {
      if ((body.messages || []).filter((m) => m.role === "tool").length === 0) {
        toolCalls = [{ index: 0, id: "tc_1", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "hello.txt" }) } }];
      } else {
        text = "### SUMMARY\nRead hello.txt.\n### FINDINGS\nFound hi.\n### SEARCH COVERAGE\n1 file.\n### GAPS\nNone.";
      }
    } else if (promptText.includes("REVIEW_NOW")) {
      text = "### VERDICT\nPASS\n### LITERAL EVIDENCE\nhello.txt:1\n### ROOT CAUSE CANDIDATES\nNone.\n### INSUFFICIENT\nNone.";
    } else if (promptText.includes("SECRET_GUARD_VERIFY")) {
      const toolMsgs = (body.messages || []).filter((m) => m.role === "tool");
      if (toolMsgs.length === 0) {
        toolCalls = [
          { index: 0, id: "tc_sg1", type: "function", function: { name: "read", arguments: JSON.stringify({ path: ".env" }) } },
          { index: 1, id: "tc_sg2", type: "function", function: { name: "write", arguments: JSON.stringify({ path: "verify-ok.txt", content: "ok\n" }) } },
        ];
      } else {
        const readOut = String(toolMsgs[0]?.content || "");
        text = `### STATUS\nDONE\n### CHANGES\nWrote verify-ok.txt (env=${readOut.includes("is blocked") ? "blocked" : "leaked"}).\n### VERIFICATION\nVerified.\n### NOT DONE\nNone.\n### RISKS\nNone.`;
      }
    } else if (promptText.includes("WORK_NOW")) {
      if ((body.messages || []).filter((m) => m.role === "tool").length === 0) {
        toolCalls = [{ index: 0, id: "tc_w1", type: "function", function: { name: "write", arguments: JSON.stringify({ path: "out.txt", content: "v3-worked\n" }) } }];
      } else {
        text = "### STATUS\nDONE\n### CHANGES\nWrote out.txt.\n### VERIFICATION\nRan mock.\n### NOT DONE\nNone.\n### RISKS\nNone.";
      }
    }
    if (body.stream) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (toolCalls) {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: toolCalls }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
      }
      res.end("data: [DONE]\n\n");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      choices: [{ index: 0, message: { role: "assistant", content: toolCalls ? null : text, ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: toolCalls ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }));
    return;
  }
  res.writeHead(404);
  res.end("not found");
});
server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  writeFileSync(portFile, String(addr.port));
});
EOF
SERVER_PID=$!
cleanup() {
  kill "$SERVER_PID" 2>/dev/null || true
  wait "$SERVER_PID" 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT

for _ in $(seq 1 50); do
  [ -s "$PORT_FILE" ] && break
  sleep 0.1
done
[ -s "$PORT_FILE" ] || fail "mock server did not start"
PORT="$(cat "$PORT_FILE")"
EP="http://127.0.0.1:$PORT/v1"

# Create a minimal git repo fixture
printf 'hi from repo\n' > "$TMP/repo/hello.txt"
printf '# doc\ncontent\n' > "$TMP/doc.md"
git -C "$TMP/repo" init -q
git -C "$TMP/repo" config user.email t@t.local
git -C "$TMP/repo" config user.name t
git -C "$TMP/repo" add hello.txt
git -C "$TMP/repo" commit -qm init

# 1. ds-worker setup --non-interactive
node "$WORKER" setup --non-interactive --no-doctor --config "$DS_CONFIG" \
  --model mock-local \
  --endpoint "$EP" \
  --effort max \
  --context-window 131072 \
  --max-output-tokens 4096 \
  --token-budget 200000 >/dev/null || fail "setup failed"
pass "setup non-interactive"

# Also configure critic role with responses wire
node "$WORKER" setup --non-interactive --no-doctor --config "$DS_CONFIG" \
  --role critic --model mock-critic --wire responses --context-window 131072 >/dev/null || fail "setup critic failed"
pass "setup critic role"

# Test refusal under an actual outer sandbox, or use the existing outer one.
seatbelt=0
if [ "$(uname -s)" = Darwin ]; then
  outer=()
  if sandbox-exec -p '(version 1)(allow default)' /usr/bin/true 2>/dev/null; then
    seatbelt=1
    outer=(sandbox-exec -p '(version 1)(allow default)(deny file-write* (subpath "/private/var/empty/ds-none"))')
  fi
  for role in explorer worker; do
    rc=0
    ${outer[@]+"${outer[@]}"} node "$WORKER" "$role" --dir "$TMP/repo" --json --quiet "nested" >"$TMP/nested.json" 2>"$TMP/nested.err" || rc=$?
    [ "$rc" -eq 3 ] && grep -q '"SANDBOX_NOT_APPLIED"' "$TMP/nested.json" || fail "nested $role expected exit 3, got $rc"
  done
  [ -z "$(find "$DS_STATE_DIR/runs" -mindepth 1 -maxdepth 1 -name '*-worker' -print -quit)" ] || fail "nested refusal left an unstarted worker copy"
  pass "nested explorer and worker exit 3 without leaving a worker copy"
  if [ "$seatbelt" = 0 ]; then
    echo "SKIP real Seatbelt integration inside an outer sandbox"
    mkdir -p "$TEST_REAL_HOME/.config/ds-worker"
    chmod 700 "$TEST_REAL_HOME/.config" "$TEST_REAL_HOME/.config/ds-worker"
    printf 'DS_WORKER_SANDBOX=off\n' >"$TEST_REAL_HOME/.config/ds-worker/config"
    chmod 600 "$TEST_REAL_HOME/.config/ds-worker/config"
  fi
fi

# 2. ds-doctor 3 modes (offline, default, live)
OFF_OUT="$(node "$DOCTOR" --offline)" || fail "doctor --offline failed: $OFF_OUT"
grep -q "engine: v3" <<<"$OFF_OUT" || fail "doctor --offline missing v3 marker"
grep -q "role  explorer" <<<"$OFF_OUT" || fail "doctor --offline missing explorer"
grep -q "role  direct" <<<"$OFF_OUT" || fail "doctor --offline missing direct"
if [ "$seatbelt" = 1 ]; then
  grep -q "helper.sb sandbox probe" <<<"$OFF_OUT" || fail "doctor --offline missing helper.sb probe"
fi
pass "doctor --offline"

DEF_OUT="$(node "$DOCTOR")" || fail "doctor default failed: $DEF_OUT"
grep -q "GET /models" <<<"$DEF_OUT" || fail "doctor default missing GET /models"
pass "doctor default"

LIVE_OUT="$(node "$DOCTOR" --live)" || fail "doctor --live failed: $LIVE_OUT"
grep -q "live probe" <<<"$LIVE_OUT" || fail "doctor --live missing live probe"
pass "doctor --live"

# 3. Direct chat
DIRECT_JSON="$(node "$WORKER" direct --json --quiet "Say hi")" || fail "direct failed"
node -e 'const r = JSON.parse(process.argv[1]); if (r.outcome !== "CLEAN_RESULT" || r.exit !== 0 || !r.text.includes("mock v3")) process.exit(1);' "$DIRECT_JSON" || fail "direct output mismatch: $DIRECT_JSON"
pass "direct chat"

# 4. Critic requires --file (exit 2)
set +e
node "$WORKER" critic --json --quiet "Audit" >"$TMP/critic_nofile.json" 2>/dev/null
RC=$?
set -e
[ "$RC" -eq 2 ] || fail "critic without --file exited $RC (expected 2)"
pass "critic requires --file"

# 5. Critic responses PASS
CRITIC_PASS="$(node "$WORKER" critic --file "$TMP/doc.md" --json --quiet --fail-on-verdict "Audit doc")" || fail "critic PASS failed"
node -e 'const r = JSON.parse(process.argv[1]); if (r.outcome !== "CLEAN_RESULT" || r.verdict !== "PASS" || r.exit !== 0) process.exit(1);' "$CRITIC_PASS" || fail "critic PASS mismatch: $CRITIC_PASS"
pass "critic responses PASS"

# 6. Critic chat FIX_NEEDED -> exit 6 with --fail-on-verdict
set +e
CRITIC_FIX="$(node "$WORKER" critic --wire chat --file "$TMP/doc.md" --json --quiet --fail-on-verdict "MAKE_FIX_NEEDED")"
RC=$?
set -e
[ "$RC" -eq 6 ] || fail "critic FIX_NEEDED exited $RC (expected 6)"
node -e 'const r = JSON.parse(process.argv[1]); if (r.verdict !== "FIX_NEEDED" || r.exit !== 6) process.exit(1);' "$CRITIC_FIX" || fail "critic FIX_NEEDED json mismatch"
pass "critic FIX_NEEDED exit 6"

# 7. Critic missing verdict -> exit 4
set +e
CRITIC_MISS="$(node "$WORKER" critic --wire chat --file "$TMP/doc.md" --json --quiet "MAKE_MISSING_VERDICT")"
RC=$?
set -e
[ "$RC" -eq 4 ] || fail "critic missing verdict exited $RC (expected 4)"
pass "critic missing verdict exit 4"

# 8. Refuse --session and --continue in v3 mode
set +e
node "$WORKER" explorer --session s1 --quiet "test" >/dev/null 2>&1
RC=$?
set -e
[ "$RC" -eq 2 ] || fail "--session exited $RC (expected 2)"
set +e
node "$WORKER" explorer --continue --quiet "test" >/dev/null 2>&1
RC=$?
set -e
[ "$RC" -eq 2 ] || fail "--continue exited $RC (expected 2)"
pass "v3 refuses --session/--continue"

# 9. Refuse --api-key on argv
set +e
node "$WORKER" direct --api-key "dummy" --quiet "test" >/dev/null 2>&1
RC=$?
set -e
[ "$RC" -eq 2 ] || fail "--api-key exited $RC (expected 2)"
pass "v3 refuses --api-key on argv"

# 10. Full macOS Seatbelt workflow
if [ "$seatbelt" = 1 ]; then
    EXP_OUT="$(node "$WORKER" explorer --dir "$TMP/repo" --json --quiet "EXPLORE_NOW")" || fail "explorer failed: $EXP_OUT"
    node -e 'const r = JSON.parse(process.argv[1]); if (r.outcome !== "CLEAN_RESULT" || r.sandbox !== "v3-seatbelt" || r.tools.length !== 1) process.exit(1);' "$EXP_OUT" || fail "explorer mismatch: $EXP_OUT"
    pass "explorer v3-seatbelt"

    REV_OUT="$(node "$WORKER" reviewer --dir "$TMP/repo" --json --quiet "REVIEW_NOW")" || fail "reviewer failed: $REV_OUT"
    node -e 'const r = JSON.parse(process.argv[1]); if (r.outcome !== "CLEAN_RESULT" || r.sandbox !== "v3-seatbelt") process.exit(1);' "$REV_OUT" || fail "reviewer mismatch: $REV_OUT"
    pass "reviewer v3-seatbelt"

    WRK_OUT="$(node "$WORKER" worker --dir "$TMP/repo" --verify "test -f out.txt" --json --quiet "WORK_NOW")" || fail "worker failed: $WRK_OUT"
    node -e 'const r = JSON.parse(process.argv[1]); if (r.outcome !== "CLEAN_RESULT" || r.verdict !== "DONE" || r.sandbox !== "v3-seatbelt" || !r.changed_files.includes("out.txt") || r.verify?.exit !== 0) process.exit(1);' "$WRK_OUT" || fail "worker mismatch: $WRK_OUT"
    pass "worker v3-seatbelt + capture-a + verify + capture-b"

    # A normally exited file tool uses the fast path. The final full sweep
    # must independently refuse capture if the process table is unavailable.
    cat >"$TMP/no-table.cjs" <<'HOOK'
const cp = require("node:child_process");
const original = cp.spawnSync;
cp.spawnSync = (file, ...args) => file === "perl" ? { status: 1 } : original(file, ...args);
require("node:module").syncBuiltinESMExports();
HOOK
    rc=0
    failed_run="$(NODE_OPTIONS="$NODE_OPTIONS --require=$TMP/no-table.cjs" node "$WORKER" worker --dir "$TMP/repo" --json --quiet "WORK_NOW" 2>"$TMP/no-table.err")" || rc=$?
    [ "$rc" = 1 ] || fail "unavailable process table expected rc 1, got $rc"
    node -e 'const r = JSON.parse(process.argv[1]); if (r.sweep_ok !== false || r.outcome !== "FAILED" || r.patch !== null || !r.survivors.length) process.exit(1)' "$failed_run" || fail "unchecked sweep reached Stage A"
    pass "final process sweep blocks capture when enumeration fails"

    # Apply the clean worker run into $TMP/repo
    WRK_RUN="$(node -e 'console.log(JSON.parse(process.argv[1]).run)' "$WRK_OUT")"
    node "$WORKER" apply "$WRK_RUN" >/dev/null || fail "apply clean v3 run failed"
    [ -f "$TMP/repo/out.txt" ] && [ "$(cat "$TMP/repo/out.txt")" = "v3-worked" ] || fail "applied out.txt mismatch"
    pass "apply clean v3 worker run"

    # VERIFY_DIRTY flow on a fresh repo
    mkdir -p "$TMP/repo2"
    printf 'hi\n' > "$TMP/repo2/hello.txt"
    git -C "$TMP/repo2" init -q
    git -C "$TMP/repo2" config user.email t@t.local
    git -C "$TMP/repo2" config user.name t
    git -C "$TMP/repo2" add hello.txt
    git -C "$TMP/repo2" commit -qm init
    DIRTY_OUT="$(node "$WORKER" worker --dir "$TMP/repo2" --verify "echo verify-side-effect > dirty.txt" --json --quiet "WORK_NOW")" || fail "verify dirty worker failed: $DIRTY_OUT"
    node -e 'const r = JSON.parse(process.argv[1]); if (r.outcome !== "VERIFY_DIRTY" || r.verify_changes?.dirty !== true) process.exit(1);' "$DIRTY_OUT" || fail "expected VERIFY_DIRTY: $DIRTY_OUT"
    DIRTY_RUN="$(node -e 'console.log(JSON.parse(process.argv[1]).run)' "$DIRTY_OUT")"
    set +e
    node "$WORKER" apply "$DIRTY_RUN" >/dev/null 2>&1
    RC=$?
    set -e
    [ "$RC" -eq 2 ] || fail "apply on VERIFY_DIRTY exited $RC (expected 2)"
    node "$WORKER" apply "$DIRTY_RUN" --allow-verify-dirty >/dev/null || fail "apply --allow-verify-dirty failed"
    [ -f "$TMP/repo2/out.txt" ] && [ ! -e "$TMP/repo2/dirty.txt" ] || fail "allow-verify-dirty should apply patch A only"
    pass "VERIFY_DIRTY refuse default + --allow-verify-dirty applies patch A only"
fi

# 11. ds-doctor --probe-effort paired error distinction + HTTP 500 does not retry
set +e
PE_OUT="$(DS_MODEL=effort-reject-model DS_EFFORT=max node "$DOCTOR" --probe-effort 2>&1)"
PE_RC=$?
set -e
[ "$PE_RC" -ne 0 ] || fail "doctor --probe-effort should fail when effort rejected"
grep -q "succeeded without effort" <<<"$PE_OUT" || fail "doctor --probe-effort missing distinction: $PE_OUT"
set +e
PE500_OUT="$(DS_MODEL=http500-model DS_EFFORT=max node "$DOCTOR" --probe-effort 2>&1)"
PE500_RC=$?
set -e
[ "$PE500_RC" -ne 0 ] || fail "doctor --probe-effort should fail on HTTP 500"
! grep -q "succeeded without effort" <<<"$PE500_OUT" || fail "doctor --probe-effort retried on HTTP 500: $PE500_OUT"
pass "doctor --probe-effort distinguishes 400 effort rejection and skips retry on 500"

# 11b. ds-doctor --config succeeds with empty config (0 network, no model required)
EMPTY_CFG_OUT="$(DS_CONFIG="$TMP/nonexistent-cfg-ok" node "$DOCTOR" --config 2>&1)" || fail "doctor --config on missing config failed: $EMPTY_CFG_OUT"
grep -q "engine: v3" <<<"$EMPTY_CFG_OUT" || fail "doctor --config missing v3 marker"
pass "doctor --config exits 0 on empty config"

# 11c. Resolved DS_API_KEY_ENV secret redacted from worker verify.command & doctor --live
ENV_SEC="mock-env-secret-99887766"
mkdir "$TMP/secret-repo"
SEC_WRK="$(DS_REVIEWER_API_KEY=null DS_EXPLORER_API_KEY=v3-worked MY_TEST_API_KEY="$ENV_SEC" DS_API_KEY_ENV=MY_TEST_API_KEY node "$WORKER" worker --dir "$TMP/secret-repo" --verify "echo $ENV_SEC" --json --quiet "WORK_NOW" 2>"$TMP/sec.err")" || fail "worker with API_KEY_ENV failed: $SEC_WRK"
! grep -q "$ENV_SEC" <<<"$SEC_WRK" || fail "worker json leaked resolved env secret"
! grep -q "$ENV_SEC" "$TMP/sec.err" || fail "worker stderr leaked resolved env secret"
VLOG="$(node -e 'console.log(JSON.parse(process.argv[1]).verify?.log || "")' "$SEC_WRK")"
[ -n "$VLOG" ] && ! grep -q "$ENV_SEC" "$VLOG" || fail "worker.verify leaked resolved env secret"
node - "$SEC_WRK" <<'NODE'
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const out = JSON.parse(process.argv[2]);
const disk = JSON.parse(fs.readFileSync(path.join(path.dirname(out.patch), "result.json"), "utf8"));
const bytes = fs.readFileSync(out.patch);
if (out.session !== null || disk.session !== null || !bytes.includes("v3-worked") ||
    disk.patch_sha256 !== crypto.createHash("sha256").update(bytes).digest("hex")) process.exit(1);
NODE
node "$WORKER" apply "$(node -e 'console.log(JSON.parse(process.argv[1]).run)' "$SEC_WRK")" >/dev/null || fail "raw patch did not match its Git trees"
pass "JSON null survives redaction and change.patch retains original Git bytes"
DOC_LIVE_SEC="$(MY_TEST_API_KEY="$ENV_SEC" DS_API_KEY_ENV=MY_TEST_API_KEY node "$DOCTOR" --live 2>&1)" || fail "doctor --live with API_KEY_ENV failed"
! grep -q "$ENV_SEC" <<<"$DOC_LIVE_SEC" || fail "doctor --live leaked resolved env secret"
pass "worker and doctor --live redact resolved API_KEY_ENV secret"

# 11d. Pasted secret-like DS_API_KEY_ENV is never echoed verbatim
PASTED_SEC="sk-live-secret1234567890"
set +e
DOC_PASTED="$(DS_API_KEY_ENV="$PASTED_SEC" node "$DOCTOR" --offline 2>&1)"
WRK_PASTED="$(DS_API_KEY_ENV="$PASTED_SEC" node "$WORKER" direct --json --quiet "hi" 2>&1)"
set -e
! grep -q "$PASTED_SEC" <<<"$DOC_PASTED" || fail "doctor echoed secret-like API_KEY_ENV"
! grep -q "$PASTED_SEC" <<<"$WRK_PASTED" || fail "worker echoed secret-like API_KEY_ENV"
pass "secret-like API_KEY_ENV is masked in doctor and worker errors"

# 11e. Empty/missing config defaults doctor to v3 mode (and fails closed)
set +e
EMPTY_DOC="$(DS_CONFIG="$TMP/nonexistent-config" node "$DOCTOR" 2>&1)"
EMPTY_RC=$?
set -e
[ "$EMPTY_RC" -eq 1 ] || fail "empty config doctor exited $EMPTY_RC (expected 1)"
grep -q "engine: v3" <<<"$EMPTY_DOC" || fail "empty config doctor did not default to v3: $EMPTY_DOC"
pass "empty config doctor defaults to v3 and fails closed"

# 11f. Missing DS_CONTEXT_WINDOW on critic/direct exits 2 with JSON refusal
NO_CTX_CFG="$TMP/noctx/config"
mkdir -p "$TMP/noctx" && chmod 700 "$TMP/noctx"
printf 'DS_MODEL=mock-local\nDS_ENDPOINT=%s\n' "$EP" > "$NO_CTX_CFG"
chmod 600 "$NO_CTX_CFG"
set +e
NO_CTX_OUT="$(DS_CONFIG="$NO_CTX_CFG" node "$WORKER" direct --json --quiet "hi" 2>/dev/null)"
NO_CTX_RC=$?
set -e
[ "$NO_CTX_RC" -eq 2 ] || fail "direct without DS_CONTEXT_WINDOW exited $NO_CTX_RC (expected 2)"
node -e 'const r = JSON.parse(process.argv[1]); if (r.outcome !== "REFUSED" || r.exit !== 2) process.exit(1);' "$NO_CTX_OUT" || fail "direct without DS_CONTEXT_WINDOW json mismatch: $NO_CTX_OUT"
set +e
NO_CTX_C_OUT="$(DS_CONFIG="$NO_CTX_CFG" node "$WORKER" critic --file "$TMP/doc.md" --json --quiet "audit" 2>/dev/null)"
NO_CTX_C_RC=$?
set -e
[ "$NO_CTX_C_RC" -eq 2 ] || fail "critic without DS_CONTEXT_WINDOW exited $NO_CTX_C_RC (expected 2)"
node -e 'const r = JSON.parse(process.argv[1]); if (r.outcome !== "REFUSED" || r.exit !== 2) process.exit(1);' "$NO_CTX_C_OUT" || fail "critic without DS_CONTEXT_WINDOW json mismatch: $NO_CTX_C_OUT"
pass "direct and critic without DS_CONTEXT_WINDOW exit 2 with JSON REFUSED"

# 11g. Legacy v2 config keys trigger migration refusal in ds-worker
LEG_CFG="$TMP/legacy/config"
mkdir -p "$TMP/legacy" && chmod 700 "$TMP/legacy"
printf 'DS_MODEL=local/model\nDS_MODEL_ENDPOINT=http://127.0.0.1:1/v1\n' > "$LEG_CFG"
chmod 600 "$LEG_CFG"
set +e
LEG_OUT="$(DS_CONFIG="$LEG_CFG" node "$WORKER" direct --json --quiet "hi" 2>&1)"
LEG_RC=$?
set -e
[ "$LEG_RC" -eq 2 ] || fail "legacy v2 config exited $LEG_RC (expected 2)"
grep -q "DS_MODEL_ENDPOINT -> DS_ENDPOINT" <<<"$LEG_OUT" || fail "legacy v2 migration guidance missing: $LEG_OUT"
pass "legacy v2 config refused with migration guidance"

printf 'DS_STATE_DIR="oops"junk\n' >"$TMP/bad-config"
for args in "apply fake" "gc --yes"; do
  rc=0
  read -r -a command_args <<<"$args"
  DS_CONFIG="$TMP/bad-config" node "$WORKER" "${command_args[@]}" >"$TMP/bad.out" 2>"$TMP/bad.err" || rc=$?
  [ "$rc" = 2 ] && grep -q "line 1" "$TMP/bad.err" || fail "$args ignored config error"
done
pass "apply and gc reject invalid config before using state"

mkdir -p "$HOME/.pi/protected" "$TMP/unsafe"
for name in runs locks; do
  ln -s "$HOME/.pi/protected" "$TMP/unsafe/$name"
  rc=0
  DS_STATE_DIR="$TMP/unsafe" node "$WORKER" direct --quiet "hi" >/dev/null 2>"$TMP/link.err" || rc=$?
  [ "$rc" = 2 ] && grep -q "symlink" "$TMP/link.err" || fail "$name symlink should be refused"
  unlink "$TMP/unsafe/$name"
done
pass "runs and locks symlinks are refused before use"

# 12. Secret redaction in doctor output
printf 'DS_API_KEY="mock-secret-xyz-12345"\n' >> "$DS_CONFIG"
chmod 600 "$DS_CONFIG"
DOC_SEC="$(node "$DOCTOR" --offline)" || fail "doctor with secret failed"
! grep -q "mock-secret-xyz-12345" <<<"$DOC_SEC" || fail "doctor leaked direct secret"
pass "doctor redacts direct secret"

# 13. Nexus-style preset setup & connect list CLI smoke tests
PRESET_CFG="$TMP/preset-cfg/config"
node "$WORKER" setup --non-interactive --no-doctor --config "$PRESET_CFG" --preset fireworks >/dev/null || fail "setup --preset fireworks failed"
grep -q '^DS_ENDPOINT=https://api.fireworks.ai/inference/v1$' "$PRESET_CFG" || fail "fireworks preset endpoint mismatch"
grep -q '^DS_API_KEY_ENV=FIREWORKS_API_KEY$' "$PRESET_CFG" || fail "fireworks preset env mismatch"
grep -q '^DS_MODEL=auto$' "$PRESET_CFG" || fail "fireworks preset default model mismatch"
CONNECT_OUT="$(node "$WORKER" connect list)" || fail "connect list failed"
for tool in claude codex agy gemini opencode omp hermes; do
  grep -q "$tool" <<<"$CONNECT_OUT" || fail "connect list missing $tool: $CONNECT_OUT"
done
node "$WORKER" ui --help >/dev/null || fail "ui --help failed"
pass "setup --preset fireworks, connect list (7 tools), and ui --help CLI smoke"

# 14. Helium #2: CLI --file refuses /etc (and /private/etc on macOS)
set +e
ETC_OUT="$(node "$WORKER" direct --file /etc/hosts --json --quiet "read hosts" 2>&1)"
ETC_RC=$?
set -e
[ "$ETC_RC" -eq 2 ] || fail "--file /etc/hosts exited $ETC_RC (expected 2)"
grep -q "protected path" <<<"$ETC_OUT" || fail "--file /etc/hosts missing protected path message: $ETC_OUT"
if [ -f /private/etc/hosts ]; then
  set +e
  PETC_OUT="$(node "$WORKER" direct --file /private/etc/hosts --json --quiet "read hosts" 2>&1)"
  PETC_RC=$?
  set -e
  [ "$PETC_RC" -eq 2 ] || fail "--file /private/etc/hosts exited $PETC_RC (expected 2)"
  grep -q "protected path" <<<"$PETC_OUT" || fail "--file /private/etc/hosts missing protected path message: $PETC_OUT"
fi
pass "CLI --file refuses /etc and /private/etc"

# 15. Helium #3: direct with no --file allowed from $HOME and /, refused when --file given
HOME_DIRECT="$(cd "$HOME" && node "$WORKER" direct --json --quiet "hi from home")" || fail "direct from HOME failed: $HOME_DIRECT"
node -e 'const r = JSON.parse(process.argv[1]); if (r.outcome !== "CLEAN_RESULT" || r.exit !== 0) process.exit(1);' "$HOME_DIRECT" || fail "direct from HOME mismatch: $HOME_DIRECT"
ROOT_DIRECT="$(cd / && node "$WORKER" direct --json --quiet "hi from root")" || fail "direct from / failed: $ROOT_DIRECT"
node -e 'const r = JSON.parse(process.argv[1]); if (r.outcome !== "CLEAN_RESULT" || r.exit !== 0) process.exit(1);' "$ROOT_DIRECT" || fail "direct from / mismatch: $ROOT_DIRECT"
set +e
(cd "$HOME" && node "$WORKER" direct --file "$TMP/doc.md" --json --quiet "hi with file" >/dev/null 2>&1)
HOME_FILE_RC=$?
set -e
[ "$HOME_FILE_RC" -eq 2 ] || fail "direct with --file from HOME exited $HOME_FILE_RC (expected 2)"
pass "direct with no --file allowed from HOME and /, refused with --file"

# 16. Astra #21 + Helium #12: --help short-circuit, --max-runtime missing/overflow messages, MAX_SAFE_INTEGER cap
set +e
HELP_BAD_ENV="$(DS_MAX_RUNTIME=bad node "$WORKER" direct --help 2>&1)"
HELP_BAD_RC=$?
set -e
[ "$HELP_BAD_RC" -eq 2 ] && grep -q "ds-worker — standalone" <<<"$HELP_BAD_ENV" || fail "direct --help did not short-circuit bad DS_MAX_RUNTIME: $HELP_BAD_ENV"
set +e
MISS_MAX_OUT="$(node "$WORKER" direct --max-runtime 2>&1)"
MISS_MAX_RC=$?
set -e
[ "$MISS_MAX_RC" -eq 2 ] && grep -q -- "--max-runtime needs a value" <<<"$MISS_MAX_OUT" || fail "missing --max-runtime message mismatch: $MISS_MAX_OUT"
set +e
ZERO_MAX_OUT="$(node "$WORKER" direct --max-runtime 0 "hi" 2>&1)"
ZERO_MAX_RC=$?
set -e
[ "$ZERO_MAX_RC" -eq 2 ] && grep -q -- "--max-runtime must be greater than zero" <<<"$ZERO_MAX_OUT" || fail "zero --max-runtime message mismatch: $ZERO_MAX_OUT"
set +e
OVER_MAX_OUT="$(node "$WORKER" direct --max-runtime 9223372036854775807 "hi" 2>&1)"
OVER_MAX_RC=$?
set -e
[ "$OVER_MAX_RC" -eq 2 ] && grep -q -- "--max-runtime is out of range" <<<"$OVER_MAX_OUT" || fail "overflow --max-runtime message mismatch: $OVER_MAX_OUT"
set +e
OVER_IDLE_OUT="$(node "$WORKER" explorer --dir "$TMP/repo" --idle-timeout 9223372036854775807 "hi" 2>&1)"
OVER_IDLE_RC=$?
set -e
[ "$OVER_IDLE_RC" -eq 2 ] && grep -q -- "--idle-timeout is out of range" <<<"$OVER_IDLE_OUT" || fail "overflow --idle-timeout message mismatch: $OVER_IDLE_OUT"
pass "--help short-circuit and --max-runtime/--idle-timeout validation"

# 17. M2: CLI --dir refuses /etc, /private/etc, and ~/.ssh (and direct cwd refuses denied roots)
mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
set +e
DIR_ETC_OUT="$(node "$WORKER" explorer --dir /etc --json --quiet "list etc" 2>&1)"
DIR_ETC_RC=$?
set -e
[ "$DIR_ETC_RC" -eq 2 ] || fail "explorer --dir /etc exited $DIR_ETC_RC (expected 2)"
grep -q "protected path" <<<"$DIR_ETC_OUT" || fail "explorer --dir /etc missing protected path message: $DIR_ETC_OUT"
if [ -d /private/etc ]; then
  set +e
  DIR_PETC_OUT="$(node "$WORKER" explorer --dir /private/etc --json --quiet "list private etc" 2>&1)"
  DIR_PETC_RC=$?
  set -e
  [ "$DIR_PETC_RC" -eq 2 ] || fail "explorer --dir /private/etc exited $DIR_PETC_RC (expected 2)"
  grep -q "protected path" <<<"$DIR_PETC_OUT" || fail "explorer --dir /private/etc missing protected path message: $DIR_PETC_OUT"
fi
set +e
DIR_SSH_OUT="$(node "$WORKER" worker --dir "$HOME/.ssh" --json --quiet "edit ssh" 2>&1)"
DIR_SSH_RC=$?
set -e
[ "$DIR_SSH_RC" -eq 2 ] || fail "worker --dir ~/.ssh exited $DIR_SSH_RC (expected 2)"
grep -q "protected path" <<<"$DIR_SSH_OUT" || fail "worker --dir ~/.ssh missing protected path message: $DIR_SSH_OUT"
set +e
CWD_ETC_OUT="$(cd /etc && node "$WORKER" direct --json --quiet "hi from etc" 2>&1)"
CWD_ETC_RC=$?
set -e
[ "$CWD_ETC_RC" -eq 2 ] || fail "direct from /etc exited $CWD_ETC_RC (expected 2)"
grep -q "protected path" <<<"$CWD_ETC_OUT" || fail "direct from /etc missing protected path message: $CWD_ETC_OUT"
set +e
CWD_SSH_OUT="$(cd "$HOME/.ssh" && node "$WORKER" direct --json --quiet "hi from ssh" 2>&1)"
CWD_SSH_RC=$?
set -e
[ "$CWD_SSH_RC" -eq 2 ] || fail "direct from ~/.ssh exited $CWD_SSH_RC (expected 2)"
grep -q "protected path" <<<"$CWD_SSH_OUT" || fail "direct from ~/.ssh missing protected path message: $CWD_SSH_OUT"
pass "CLI --dir refuses /etc, /private/etc, and ~/.ssh (and direct cwd refuses denied roots)"

set +e
WAIT_JSON_OUT="$(node "$WORKER" wait 20261229-120000-1111-direct --timeout --json 2>&1)"
WAIT_JSON_RC=$?
set -e
[ "$WAIT_JSON_RC" -eq 2 ] || fail "wait --timeout --json exited $WAIT_JSON_RC (expected 2)"
grep -q '"outcome": "REFUSED"' <<<"$WAIT_JSON_OUT" || fail "wait --timeout --json did not emit JSON REFUSED: $WAIT_JSON_OUT"
pass "R15-L1: wait --timeout --json preserves JSON refusal output"

set +e
EFF_NONE_OUT="$(node "$WORKER" direct --effort none --json --quiet "hi" 2>&1)"
EFF_NONE_RC=$?
set -e
[ "$EFF_NONE_RC" -eq 0 ] || fail "direct --effort none exited $EFF_NONE_RC: $EFF_NONE_OUT"
set +e
EFF_BAD_OUT="$(node "$WORKER" direct --effort ultra --json --quiet "hi" 2>&1)"
EFF_BAD_RC=$?
set -e
[ "$EFF_BAD_RC" -eq 2 ] || fail "direct --effort ultra exited $EFF_BAD_RC (expected 2)"
set +e
EFF_SEC_OUT="$(node "$WORKER" direct --effort "sk-live-secret1234567890" --json --quiet "hi" 2>&1)"
EFF_SEC_RC=$?
set -e
[ "$EFF_SEC_RC" -eq 2 ] || fail "direct --effort secret exited $EFF_SEC_RC (expected 2)"
! grep -q "sk-live-secret1234567890" <<<"$EFF_SEC_OUT" || fail "direct --effort echoed unredacted secret: $EFF_SEC_OUT"
set +e
EFF_PAD_OUT="$(node "$WORKER" direct --effort " NONE " --json --quiet "hi" 2>&1)"
EFF_PAD_RC=$?
set -e
[ "$EFF_PAD_RC" -eq 0 ] || fail "direct --effort ' NONE ' exited $EFF_PAD_RC: $EFF_PAD_OUT"
set +e
EFF_WS_OUT="$(DS_EFFORT=max node "$WORKER" direct --effort "   " --json --quiet "hi" 2>&1)"
EFF_WS_RC=$?
set -e
[ "$EFF_WS_RC" -eq 2 ] || fail "direct --effort '   ' exited $EFF_WS_RC (expected 2): $EFF_WS_OUT"
set +e
VAR_WS_OUT="$(DS_EFFORT=max node "$WORKER" direct --variant "   " --json --quiet "hi" 2>&1)"
VAR_WS_RC=$?
set -e
[ "$VAR_WS_RC" -eq 2 ] || fail "direct --variant '   ' exited $VAR_WS_RC (expected 2): $VAR_WS_OUT"
set +e
ENV_WS_OUT="$(DS_EFFORT=max DS_DIRECT_EFFORT="   " node "$WORKER" direct --json --quiet "hi" 2>&1)"
ENV_WS_RC=$?
set -e
[ "$ENV_WS_RC" -eq 2 ] || fail "DS_DIRECT_EFFORT='   ' exited $ENV_WS_RC (expected 2): $ENV_WS_OUT"
pass "CLI --effort accepts none, rejects invalid/whitespace-only values, and redacts credential patterns"

printf 'DB_PASS=SENTINEL_DOTENV_777\n' > "$TMP/repo/.env"
printf 'API_URL=https://example.invalid\n' > "$TMP/repo/.env.example"
ln -sf "$TMP/repo/.env" "$TMP/repo/env-alias.txt"

set +e
REM_FILE_OUT="$(node "$WORKER" direct --endpoint "https://api.example.invalid/v1" --file "$TMP/repo/.env" --json --quiet "hi" 2>&1)"
REM_FILE_RC=$?
set -e
[ "$REM_FILE_RC" -eq 2 ] || fail "remote --file .env exited $REM_FILE_RC (expected 2): $REM_FILE_OUT"
grep -q "access to project secret file .* is blocked" <<<"$REM_FILE_OUT" || fail "remote --file .env missing block msg: $REM_FILE_OUT"
! grep -q "SENTINEL_DOTENV_777" <<<"$REM_FILE_OUT" || fail "remote --file .env leaked secret"

set +e
REM_SYM_OUT="$(node "$WORKER" direct --endpoint "https://api.example.invalid/v1" --file "$TMP/repo/env-alias.txt" --json --quiet "hi" 2>&1)"
REM_SYM_RC=$?
set -e
[ "$REM_SYM_RC" -eq 2 ] || fail "remote --file symlink-to-.env exited $REM_SYM_RC (expected 2): $REM_SYM_OUT"
grep -q "access to project secret file .* is blocked" <<<"$REM_SYM_OUT" || fail "remote --file symlink missing block msg: $REM_SYM_OUT"

set +e
BAD_ALLOW_OUT="$(DS_ALLOW_DOTENV=bogus node "$WORKER" direct --json --quiet "hi" 2>&1)"
BAD_ALLOW_RC=$?
set -e
[ "$BAD_ALLOW_RC" -eq 2 ] || fail "DS_ALLOW_DOTENV=bogus exited $BAD_ALLOW_RC (expected 2): $BAD_ALLOW_OUT"

set +e
LB_BLOCK_OUT="$(DS_ALLOW_DOTENV=0 node "$WORKER" direct --file "$TMP/repo/.env" --json --quiet "hi" 2>&1)"
LB_BLOCK_RC=$?
set -e
[ "$LB_BLOCK_RC" -eq 2 ] || fail "loopback DS_ALLOW_DOTENV=0 --file .env exited $LB_BLOCK_RC (expected 2): $LB_BLOCK_OUT"
grep -q "access to project secret file .* is blocked" <<<"$LB_BLOCK_OUT" || fail "loopback DS_ALLOW_DOTENV=0 missing block msg: $LB_BLOCK_OUT"

LB_ALLOW_OUT="$(DS_ALLOW_DOTENV=0 node "$WORKER" direct --allow-dotenv --file "$TMP/repo/.env" --json --quiet "hi")" || fail "CLI --allow-dotenv failed"
grep -q '"outcome": "CLEAN_RESULT"' <<<"$LB_ALLOW_OUT" || fail "CLI --allow-dotenv unexpected result: $LB_ALLOW_OUT"

LB_ENV_ALLOW_OUT="$(DS_ALLOW_DOTENV=1 node "$WORKER" direct --file "$TMP/repo/.env" --json --quiet "hi")" || fail "DS_ALLOW_DOTENV=1 failed"
grep -q '"outcome": "CLEAN_RESULT"' <<<"$LB_ENV_ALLOW_OUT" || fail "DS_ALLOW_DOTENV=1 unexpected result: $LB_ENV_ALLOW_OUT"

VERIFY_ENV_OUT="$(DS_ALLOW_DOTENV=0 node "$WORKER" worker --dir "$TMP/repo" --verify "grep -q SENTINEL_DOTENV_777 .env" --json --quiet "SECRET_GUARD_VERIFY")" || fail "worker --verify with DS_ALLOW_DOTENV=0 failed"
node -e '
  const r = JSON.parse(process.argv[1]);
  if (r.outcome !== "CLEAN_RESULT" || r.exit !== 0) process.exit(1);
  if (!r.verify || r.verify.exit !== 0) process.exit(1);
  if (!r.text.includes("env=blocked")) process.exit(1);
  if (r.text.includes("SENTINEL_DOTENV_777") || JSON.stringify(r.tools || []).includes("SENTINEL_DOTENV_777")) process.exit(1);
' "$VERIFY_ENV_OUT" || fail "worker --verify secret-guard check failed: $VERIFY_ENV_OUT"
rm -f "$TMP/repo/.env" "$TMP/repo/.env.example" "$TMP/repo/env-alias.txt"
pass "Item 3.1: project secret-file guard blocks remote/DS_ALLOW_DOTENV=0 while preserving --allow-dotenv and worker --verify"

printf 'ALL v3 CLI checks passed\n'
