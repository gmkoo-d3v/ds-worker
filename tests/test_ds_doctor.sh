#!/usr/bin/env bash
# ds-doctor: pure v3 --config, --offline, default GET /models, --live, and --probe-effort checks.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stub_v3
cd "$TMP/work" || exit 1
THOOK="$(trusted_home_hook)"
DOC="$SKILL/bin/ds-doctor"
run() { mock_set; RC=0; "$DOC" "$@" >"$TMP/out" 2>"$TMP/err" || RC=$?; }

# ---- --config ----
printf 'DS_MAX_RUNTIME=99\nDS_MODEL_ENDPOINT=http://legacy.example/v1\nDS_UNKNOWN_OPT=whatever\n' >"$DS_CONFIG"
run --config
check "--config exits 0" [ "$RC" -eq 0 ]
check "--config shows DS_STATE_DIR" grep -q "DS_STATE_DIR *$DS_STATE_DIR" "$TMP/out"
check "--config shows DS_IDLE_TIMEOUT default" grep -q 'DS_IDLE_TIMEOUT *1200' "$TMP/out"
check "--config shows DS_MAX_RUNTIME from config file" grep -q 'DS_MAX_RUNTIME *99' "$TMP/out"
check "--config lists all 5 roles" \
  eval 'grep -q "^role  *explorer " "$TMP/out" && grep -q "^role  *reviewer " "$TMP/out" && grep -q "^role  *worker " "$TMP/out" && grep -q "^role  *critic " "$TMP/out" && grep -q "^role  *direct " "$TMP/out"'
check "--config warns on legacy v2 key" grep -q "legacy v2 key 'DS_MODEL_ENDPOINT'" "$TMP/out"
check "--config warns on unknown DS_* key" grep -q "unknown config key 'DS_UNKNOWN_OPT'" "$TMP/out"

# Missing model/endpoint still exits 0 in --config
printf 'DS_MAX_RUNTIME=120\n' >"$DS_CONFIG"
env -u DS_MODEL -u DS_ENDPOINT "$DOC" --config >"$TMP/out" 2>"$TMP/err"; RC=$?
check "--config exits 0 even with missing model/endpoint" eval '[ "$RC" -eq 0 ] && grep -q "(unset)" "$TMP/out"'

# Redacts raw endpoint URLs and secret-like unset API_KEY_ENV names
printf 'DS_MAX_RUNTIME=120\n' >"$DS_CONFIG"
DS_ENDPOINT="http://127.0.0.1:1/v1?token=sekret" DS_API_KEY_ENV="sk-fake-secret-looking-name-12345" run --config
check "--config redacts raw endpoint URL and query token" \
  eval '[ "$RC" -eq 0 ] && ! grep -qF "sekret" "$TMP/out" && ! grep -qF "127.0.0.1:1" "$TMP/out"'
check "--config masks suspicious unset *_API_KEY_ENV name" \
  eval 'grep -q "redacted-invalid-or-secret-like" "$TMP/out" && ! grep -qF "sk-fake-secret-looking-name-12345" "$TMP/out"'

DS_API_KEY_ENV="fw_3Zabcd1234567890" run --config
check "--config masks short fw_ secret-like *_API_KEY_ENV name" \
  eval '[ "$RC" -eq 0 ] && grep -q "redacted-invalid-or-secret-like" "$TMP/out" && ! grep -qF "fw_3Zabcd1234567890" "$TMP/out"'

DS_API_KEY_ENV="ghp_1234567890abcdef1234" run --config
check "--config masks ghp_ secret-like *_API_KEY_ENV name" \
  eval '[ "$RC" -eq 0 ] && grep -q "redacted-invalid-or-secret-like" "$TMP/out" && ! grep -qF "ghp_1234567890abcdef1234" "$TMP/out"'

env -u COMMAND_CODE_API_KEY DS_API_KEY_ENV="COMMAND_CODE_API_KEY" "$DOC" --config >"$TMP/out" 2>"$TMP/err"; RC=$?
check "--config does NOT falsely mask legitimate 20-char COMMAND_CODE_API_KEY when unset" \
  eval '[ "$RC" -eq 0 ] && grep -qF "COMMAND_CODE_API_KEY" "$TMP/out" && ! grep -q "redacted-invalid-or-secret-like" "$TMP/out"'

COMMAND_CODE_API_KEY="real-cc-secret-value-999" DS_API_KEY_ENV="COMMAND_CODE_API_KEY" "$DOC" --config >"$TMP/out" 2>"$TMP/err"; RC=$?
check "--config shows auth=env:COMMAND_CODE_API_KEY unmasked when set without leaking its value" \
  eval '[ "$RC" -eq 0 ] && grep -qF "auth=env:COMMAND_CODE_API_KEY" "$TMP/out" && ! grep -q "looks secret-like" "$TMP/out" && ! grep -qF "real-cc-secret-value-999" "$TMP/out"'

team_internalApiKey="mixed-case-secret-777" DS_API_KEY_ENV="team_internalApiKey" "$DOC" --config >"$TMP/out" 2>"$TMP/err"; RC=$?
check "--config shows populated mixed-case team_internalApiKey unmasked without leaking its value" \
  eval '[ "$RC" -eq 0 ] && grep -qF "auth=env:team_internalApiKey" "$TMP/out" && ! grep -q "looks secret-like" "$TMP/out" && ! grep -qF "mixed-case-secret-777" "$TMP/out"'

# ---- CLI refusals ----
run --nope
check "an unknown option is refused with exit 2" [ "$RC" -eq 2 ]
run --offline --live
check "--offline combined with --live is refused with exit 2" [ "$RC" -eq 2 ]
DS_CONFIG="$HOME/.pi/config" run --config
check "DS_CONFIG overlapping ~/.pi is refused with exit 2" [ "$RC" -eq 2 ]
NODE_OPTIONS="--require $(old_node)" run --config
check "an old Node: exit 2 and a plain message" \
  [ "$RC" -eq 2 -a "$(cat "$TMP/err")" = "ds-doctor: Node.js 22 or newer is needed (this is v12.22.9)" ]

# ---- --offline & sandbox policy ----
env -u DS_CONTEXT_WINDOW "$DOC" --offline >"$TMP/out" 2>"$TMP/err"; RC=$?
check "--offline fails when context window is unset on 0-tool roles" \
  eval '[ "$RC" -eq 1 ] && grep -q "context window is unset" "$TMP/out"'

trusted_sandbox_off "$TMP/doc-rh"
env -u FAKE_LAUNCHER TEST_REAL_HOME="$TMP/doc-rh" NODE_OPTIONS="--require=$THOOK" "$DOC" --offline >"$TMP/out" 2>"$TMP/err"; RC=$?
check "with trusted home sandbox off it says so" \
  eval '[ "$RC" -eq 0 ] && grep -qx -- "--    v3 sandbox: off" "$TMP/out"'

DS_WORKER_SANDBOX=off run --offline
check "DS_WORKER_SANDBOX in env is ignored" grep -qi "ignored" "$TMP/out"
if [ "$(uname)" = Darwin ]; then
  check "Darwin stays sandboxed by default" eval '! grep -qx -- "--    v3 sandbox: off" "$TMP/out"'
else
  check "Linux keeps its off default" grep -qx -- "--    v3 sandbox: off" "$TMP/out"
fi

if [ "$(uname)" = Darwin ] && sandbox-exec -p '(version 1)(allow default)' /usr/bin/true 2>/dev/null; then
  env -u FAKE_LAUNCHER NODE_OPTIONS="--require=$THOOK" "$DOC" --offline >"$TMP/out" 2>"$TMP/err"; RC=$?
  check "macOS v3 sandbox probes pass" \
    eval '[ "$RC" -eq 0 ] && grep -q "^ok    reader.sb sandbox probe" "$TMP/out" && grep -q "^ok    worker.sb sandbox probe" "$TMP/out" && grep -q "^ok    helper.sb sandbox probe" "$TMP/out"'
  RC=0; env -u FAKE_LAUNCHER NODE_OPTIONS="--require=$THOOK" sandbox-exec -p '(version 1)(allow default)(deny file-write* (subpath "/private/var/empty/ds-none"))' "$DOC" --offline >"$TMP/out" 2>"$TMP/err" || RC=$?
  check "nested sandbox-exec failure reports sandbox probe failure" \
    eval '[ "$RC" -eq 1 ] && grep -q "^FAIL  reader.sb sandbox probe:.*sandbox_apply: Operation not permitted" "$TMP/out" && grep -q "trusted-home-config only" "$TMP/out"'
elif [ "$(uname)" = Linux ]; then
  mkdir -p "$TMP/doc-lin/.config/ds-worker" && printf 'DS_WORKER_SANDBOX=on\n' >"$TMP/doc-lin/.config/ds-worker/config"
  if command -v bwrap >/dev/null 2>&1 && bwrap --unshare-user --unshare-pid --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 --dev /dev --proc /proc -- /usr/bin/true 2>/dev/null; then
    TEST_REAL_HOME="$TMP/doc-lin" NODE_OPTIONS="--require=$THOOK" "$DOC" --offline >"$TMP/out" 2>"$TMP/err"; RC=$?
    check "Linux v3 bwrap sandbox probes pass" \
      eval '[ "$RC" -eq 0 ] && grep -q "^ok    reader (bwrap) sandbox probe" "$TMP/out" && grep -q "^ok    worker (bwrap) sandbox probe" "$TMP/out" && grep -q "^ok    helper (bwrap) sandbox probe" "$TMP/out"'
    printf 'DS_WORKER_SANDBOX=on\nDS_VERIFY_NETWORK=loopback\n' >"$TMP/doc-lin/.config/ds-worker/config"
    RC=0
    TEST_REAL_HOME="$TMP/doc-lin" NODE_OPTIONS="--require=$THOOK" "$DOC" --offline >"$TMP/out" 2>"$TMP/err" || RC=$?
    check "Linux bwrap + DS_VERIFY_NETWORK=loopback warns about namespace-local loopback and exits 0" \
      eval '[ "$RC" -eq 0 ] && grep -qF "warn  DS_VERIFY_NETWORK=loopback under Linux bwrap isolates loopback to the sandbox namespace (host 127.0.0.1 remains unreachable)" "$TMP/out"'
  else
    TEST_REAL_HOME="$TMP/doc-lin" NODE_OPTIONS="--require=$THOOK" "$DOC" --offline >"$TMP/out" 2>"$TMP/err"; RC=$?
    check "Linux DS_WORKER_SANDBOX=on reports actionable bwrap error when unavailable" \
      eval '[ "$RC" -eq 1 ] && grep -qi "bwrap\|bubblewrap" "$TMP/out"'
  fi
fi

# ---- Default GET /models ----
run
check "healthy default GET /models exits 0" \
  eval '[ "$RC" -eq 0 ] && grep -q "^ok    GET /models " "$TMP/out"'

MOCK_FAIL_MODELS=1 run
check "failing GET /models exits 1" \
  eval '[ "$RC" -eq 1 ] && grep -q "^FAIL  GET /models " "$TMP/out"'
unset MOCK_FAIL_MODELS

MOCK_MODELS="other/model" run
check "model missing from /models emits warn" \
  eval '[ "$RC" -eq 0 ] && grep -q "not listed by /models" "$TMP/out"'
unset MOCK_MODELS

DS_ENDPOINT="http://127.0.0.1:1/v1?token=sekret" run
check "endpoint with query token is refused without printing raw URL or secret token" \
  eval '[ "$RC" -eq 1 ] && grep -q "endpoint invalid" "$TMP/out" && ! grep -qF "sekret" "$TMP/out" && ! grep -qF "127.0.0.1:1" "$TMP/out"'

DS_ENDPOINT="http://127.0.0.1:1/v1" run
check "unreachable endpoint fails GET /models without printing raw IP:port" \
  eval '[ "$RC" -eq 1 ] && grep -q "^FAIL  GET /models " "$TMP/out" && ! grep -qF "127.0.0.1:1" "$TMP/out"'

DS_ENDPOINT="localhost:8000/v1" run
check "scheme-less endpoint fails validation without printing raw URL" \
  eval '[ "$RC" -eq 1 ] && grep -q "endpoint must use http:// or https://" "$TMP/out" && ! grep -qF "localhost:8000" "$TMP/out"'

# ---- --live and --probe-effort ----
run --live
check "healthy --live probe exits 0" \
  eval '[ "$RC" -eq 0 ] && grep -q "^ok    live probe " "$TMP/out"'

DS_EFFORT=high MOCK_EFFORT_ERROR=1 run --probe-effort
check "--probe-effort reports unsupported effort and exits 1" \
  eval '[ "$RC" -eq 1 ] && grep -q "failed with effort=.high." "$TMP/out"'
unset MOCK_EFFORT_ERROR DS_EFFORT

# ---- Sol #12: reasoning output-token cap budget, retry with same effort, and distinct classification ----
REASON_URL_FILE="$TMP/reason-url"
REASON_MODE_FILE="$TMP/reason-mode"
REASON_LOG_FILE="$TMP/reason-log.jsonl"
rm -f "$REASON_URL_FILE" "$REASON_LOG_FILE"
printf 'retry-ok\n' >"$REASON_MODE_FILE"
NODE_OPTIONS="" node -e '
  const http = require("node:http");
  const fs = require("node:fs");
  const [urlFile, modeFile, logFile] = process.argv.slice(1);
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const mode = fs.readFileSync(modeFile, "utf8").trim();
      const send = (status, obj) => {
        const b = JSON.stringify(obj);
        res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(b), connection: "close" });
        res.end(b);
      };
      if (req.method === "GET" && req.url.endsWith("/models")) {
        return send(200, { object: "list", data: [{ id: "reason/model", object: "model" }] });
      }
      let body = {};
      try { body = JSON.parse(raw || "{}"); } catch {}
      fs.appendFileSync(logFile, JSON.stringify({ url: req.url, body }) + "\n");
      if (req.url.includes("/chat/completions")) {
        const cap = Number(body.max_tokens || body.max_completion_tokens || 0);
        if (mode === "always-length" || cap < 1000) {
          return send(200, {
            id: "c-len",
            object: "chat.completion",
            model: body.model,
            choices: [{ index: 0, finish_reason: "length", message: { role: "assistant", content: "", reasoning_content: "thinking..." } }],
            usage: { prompt_tokens: 10, completion_tokens: cap, total_tokens: 10 + cap },
          });
        }
        return send(200, {
          id: "c-ok",
          object: "chat.completion",
          model: body.model,
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "OK" } }],
          usage: { prompt_tokens: 10, completion_tokens: 600, total_tokens: 610 },
        });
      }
      if (req.url.includes("/responses")) {
        const cap = Number(body.max_output_tokens || 0);
        if (mode === "content-filter") {
          return send(200, {
            id: "r-cf",
            status: "incomplete",
            incomplete_details: { reason: "content_filter" },
            output: [],
            usage: { input_tokens: 10, output_tokens: 1 },
          });
        }
        if (mode === "always-length" || cap < 1000) {
          return send(200, {
            id: "r-inc",
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" },
            output: [{ type: "reasoning", summary: [{ type: "summary_text", text: "thinking..." }] }],
            usage: { input_tokens: 10, output_tokens: cap },
          });
        }
        return send(200, {
          id: "r-ok",
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
          usage: { input_tokens: 10, output_tokens: 600 },
        });
      }
      send(404, { error: { message: "not found" } });
    });
  });
  server.listen(0, "127.0.0.1", () => {
    fs.writeFileSync(urlFile, `http://127.0.0.1:${server.address().port}/v1\n`);
  });
  setTimeout(() => process.exit(0), 30000).unref();
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
' "$REASON_URL_FILE" "$REASON_MODE_FILE" "$REASON_LOG_FILE" >/dev/null 2>&1 &
REASON_PID=$!
for _ in $(seq 1 100); do
  [ -s "$REASON_URL_FILE" ] && break
  sleep 0.02
done
REASON_EP=""
[ -s "$REASON_URL_FILE" ] && REASON_EP="$(tr -d '\r\n' <"$REASON_URL_FILE")"

# 1. Reasoning Chat + Responses probes exhaust 512 and succeed on bounded 2048 retry with SAME effort.
: >"$REASON_LOG_FILE"
printf 'retry-ok\n' >"$REASON_MODE_FILE"
RC=0
DS_ENDPOINT="$REASON_EP" DS_MODEL="reason/model" DS_EFFORT="high" DS_CRITIC_WIRE="responses" "$DOC" --probe-effort >"$TMP/out" 2>"$TMP/err" || RC=$?
check "Sol #12: reasoning Chat & Responses probes retry bounded cap with same effort and exit 0" \
  eval '[ "$RC" -eq 0 ] && grep -q "^ok    live probe .*wire=chat effort=high" "$TMP/out" && grep -q "^ok    live probe .*wire=responses effort=high" "$TMP/out"'
check "Sol #12: both initial (512) and retry (2048) requests preserved effort=high on Chat and Responses" \
  env NODE_OPTIONS="" node -e '
    const fs = require("node:fs");
    const rows = fs.readFileSync(process.argv[1], "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const chat = rows.filter((r) => r.url.includes("/chat/completions"));
    const resp = rows.filter((r) => r.url.includes("/responses"));
    if (chat.length !== 2 || chat[0].body.max_tokens !== 512 || chat[1].body.max_tokens !== 2048) process.exit(1);
    if (chat[0].body.reasoning_effort !== "high" || chat[1].body.reasoning_effort !== "high") process.exit(1);
    if (resp.length !== 2 || resp[0].body.max_output_tokens !== 512 || resp[1].body.max_output_tokens !== 2048) process.exit(1);
    if (resp[0].body.reasoning?.effort !== "high" || resp[1].body.reasoning?.effort !== "high") process.exit(1);
  ' "$REASON_LOG_FILE"

# 2. Persistent output-cap exhaustion is classified distinctly (NOT as an effort error).
: >"$REASON_LOG_FILE"
printf 'always-length\n' >"$REASON_MODE_FILE"
RC=0
DS_ENDPOINT="$REASON_EP" DS_MODEL="reason/model" DS_EFFORT="high" DS_CRITIC_WIRE="responses" "$DOC" --probe-effort >"$TMP/out" 2>"$TMP/err" || RC=$?
check "Sol #12: persistent output-cap exhaustion fails cleanly with output-token cap exhausted classification (not effort error)" \
  eval '[ "$RC" -eq 1 ] && grep -q "wire=chat.*output-token cap exhausted" "$TMP/out" && grep -q "wire=responses.*output-token cap exhausted" "$TMP/out" && ! grep -q "failed with effort" "$TMP/out"'

# 3. Sol #11 / Astra #17: Responses incomplete(content_filter) is NEVER retried at 2048 or classified as output-cap exhaustion.
: >"$REASON_LOG_FILE"
printf 'content-filter\n' >"$REASON_MODE_FILE"
RC=0
DS_ENDPOINT="$REASON_EP" DS_MODEL="reason/model" DS_EFFORT="high" DS_CRITIC_WIRE="responses" "$DOC" --live >"$TMP/out" 2>"$TMP/err" || RC=$?
check "Sol #11/Astra #17: Responses content_filter fails without output-cap exhaustion classification" \
  eval '[ "$RC" -eq 1 ] && grep -q "FAIL  live probe .*wire=responses" "$TMP/out" && ! grep -q "wire=responses.*output-token cap exhausted" "$TMP/out"'
check "Sol #11/Astra #17: Responses content_filter sends only 1 request (512 tokens, no 2048 retry)" \
  env NODE_OPTIONS="" node -e '
    const fs = require("node:fs");
    const rows = fs.readFileSync(process.argv[1], "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const resp = rows.filter((r) => r.url.includes("/responses"));
    if (resp.length !== 1 || resp[0].body.max_output_tokens !== 512) process.exit(1);
  ' "$REASON_LOG_FILE"

kill "$REASON_PID" 2>/dev/null || true
wait "$REASON_PID" 2>/dev/null || true

# ---- Carbon #6: validate DS_IDLE_TIMEOUT (>=0, <=MAX_SAFE_INTEGER) and DS_MAX_RUNTIME (>0, <=MAX_SAFE_INTEGER) ----
printf 'DS_CONTEXT_WINDOW=131072\n' >"$DS_CONFIG"
DS_IDLE_TIMEOUT=0 DS_MAX_RUNTIME=1 run --config
check "Carbon #6: DS_IDLE_TIMEOUT=0 and DS_MAX_RUNTIME=1 pass validation" [ "$RC" -eq 0 ]

DS_IDLE_TIMEOUT=-1 run --config
check "Carbon #6: negative DS_IDLE_TIMEOUT fails" eval '[ "$RC" -eq 1 ] && grep -q "FAIL  DS_IDLE_TIMEOUT invalid" "$TMP/out"'

DS_IDLE_TIMEOUT=abc run --config
check "Carbon #6: non-numeric DS_IDLE_TIMEOUT fails" eval '[ "$RC" -eq 1 ] && grep -q "FAIL  DS_IDLE_TIMEOUT invalid" "$TMP/out"'

DS_IDLE_TIMEOUT=9223372036854775807 run --config
check "Carbon #6: unsafe-int DS_IDLE_TIMEOUT fails" eval '[ "$RC" -eq 1 ] && grep -q "FAIL  DS_IDLE_TIMEOUT invalid" "$TMP/out"'

DS_MAX_RUNTIME=0 run --config
check "Carbon #6: zero DS_MAX_RUNTIME fails" eval '[ "$RC" -eq 1 ] && grep -q "FAIL  DS_MAX_RUNTIME invalid" "$TMP/out"'

DS_MAX_RUNTIME=9223372036854775807 run --config
check "Carbon #6: unsafe-int DS_MAX_RUNTIME fails" eval '[ "$RC" -eq 1 ] && grep -q "FAIL  DS_MAX_RUNTIME invalid" "$TMP/out"'

DS_EFFORT=none DS_WORKER_EFFORT=max run --config
check "effort ladder: DS_EFFORT=none and DS_WORKER_EFFORT=max pass validation" [ "$RC" -eq 0 ]

DS_EFFORT=ultra run --config
check "effort ladder: invalid DS_EFFORT fails validation" eval '[ "$RC" -eq 1 ] && grep -q "FAIL  DS_EFFORT invalid" "$TMP/out"'

DS_WORKER_EFFORT=bogus run --config
check "effort ladder: invalid DS_WORKER_EFFORT fails validation" eval '[ "$RC" -eq 1 ] && grep -q "FAIL  DS_WORKER_EFFORT invalid" "$TMP/out"'

DS_DIRECT_EFFORT="   " run --config
check "effort ladder: whitespace-only DS_DIRECT_EFFORT fails validation" eval '[ "$RC" -eq 1 ] && grep -q "FAIL  DS_DIRECT_EFFORT invalid" "$TMP/out"'

DS_DIRECT_EFFORT=$'high\r' run --config
check "effort ladder: trailing CR DS_DIRECT_EFFORT fails validation" eval '[ "$RC" -eq 1 ] && grep -q "FAIL  DS_DIRECT_EFFORT invalid" "$TMP/out"'

# ---- Sol #5 (query-routed dedup) & Sol #9 (empty Chat / tool_calls Chat live probe rejection) ----
P57_URL_FILE="$TMP/p57-doc-url"
P57_MODE_FILE="$TMP/p57-doc-mode"
P57_LOG_FILE="$TMP/p57-doc-log.jsonl"
rm -f "$P57_URL_FILE" "$P57_LOG_FILE"
printf 'route-split\n' >"$P57_MODE_FILE"
NODE_OPTIONS="" node -e '
  const http = require("node:http");
  const fs = require("node:fs");
  const [urlFile, modeFile, logFile] = process.argv.slice(1);
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const mode = fs.readFileSync(modeFile, "utf8").trim();
      fs.appendFileSync(logFile, JSON.stringify({ method: req.method, url: req.url }) + "\n");
      const send = (status, obj) => {
        const b = JSON.stringify(obj);
        res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(b), connection: "close" });
        res.end(b);
      };
      if (req.url.includes("route=b")) {
        return send(503, { error: { message: "route b unavailable" } });
      }
      if (req.method === "GET" && req.url.includes("/models")) {
        return send(200, { object: "list", data: [{ id: "probe/model", object: "model" }] });
      }
      if (req.url.includes("/chat/completions")) {
        if (mode === "null-content") {
          return send(200, {
            id: "c-null",
            object: "chat.completion",
            model: "probe/model",
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: null } }],
            usage: { prompt_tokens: 5, completion_tokens: 0, total_tokens: 5 },
          });
        }
        if (mode === "blank-content") {
          return send(200, {
            id: "c-blank",
            object: "chat.completion",
            model: "probe/model",
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "   \n\t " } }],
            usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
          });
        }
        if (mode === "tool-calls") {
          return send(200, {
            id: "c-tc",
            object: "chat.completion",
            model: "probe/model",
            choices: [{
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: "OK",
                tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }],
              },
            }],
            usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
          });
        }
        return send(200, {
          id: "c-ok",
          object: "chat.completion",
          model: "probe/model",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "OK" } }],
          usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
        });
      }
      send(404, { error: { message: "not found" } });
    });
  });
  server.listen(0, "127.0.0.1", () => {
    fs.writeFileSync(urlFile, `http://127.0.0.1:${server.address().port}/v1\n`);
  });
  setTimeout(() => process.exit(0), 30000).unref();
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
' "$P57_URL_FILE" "$P57_MODE_FILE" "$P57_LOG_FILE" >/dev/null 2>&1 &
P57_PID=$!
for _ in $(seq 1 100); do
  [ -s "$P57_URL_FILE" ] && break
  sleep 0.02
done
P57_EP=""
[ -s "$P57_URL_FILE" ] && P57_EP="$(tr -d '\r\n' <"$P57_URL_FILE")"

# Sol #5: distinct query strings ?route=a vs ?route=b must NOT be collapsed in /models or --live probes.
: >"$P57_LOG_FILE"
printf 'route-split\n' >"$P57_MODE_FILE"
RC=0
DS_ENDPOINT="${P57_EP}?route=a" DS_DIRECT_ENDPOINT="${P57_EP}?route=b" DS_MODEL="probe/model" DS_CONTEXT_WINDOW=131072 "$DOC" --live >"$TMP/out" 2>"$TMP/err" || RC=$?
check "Sol #5: failing query-routed endpoint (?route=b) fails ds-doctor --live with exit 1" \
  eval '[ "$RC" -eq 1 ] && grep -q "FAIL  GET /models .*\[direct\]" "$TMP/out" && grep -q "FAIL  live probe .*\[direct\]" "$TMP/out"'
check "Sol #5: both ?route=a and ?route=b were actually called for /models and /chat/completions" \
  env NODE_OPTIONS="" node -e '
    const fs = require("node:fs");
    const rows = fs.readFileSync(process.argv[1], "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const has = (method, sub, q) => rows.some((r) => r.method === method && r.url.includes(sub) && r.url.includes(q));
    if (!has("GET", "/models", "route=a") || !has("GET", "/models", "route=b")) process.exit(1);
    if (!has("POST", "/chat/completions", "route=a") || !has("POST", "/chat/completions", "route=b")) process.exit(1);
  ' "$P57_LOG_FILE"

# Sol #9: Chat live probe with null content, whitespace-only content, or unexpected tool_calls MUST fail.
printf 'null-content\n' >"$P57_MODE_FILE"
RC=0
DS_ENDPOINT="$P57_EP" DS_MODEL="probe/model" DS_CONTEXT_WINDOW=131072 "$DOC" --live >"$TMP/out" 2>"$TMP/err" || RC=$?
check "Sol #9: Chat live probe with null assistant content fails with exit 1" \
  eval '[ "$RC" -eq 1 ] && grep -q "FAIL  live probe .*empty assistant content" "$TMP/out"'

printf 'blank-content\n' >"$P57_MODE_FILE"
RC=0
DS_ENDPOINT="$P57_EP" DS_MODEL="probe/model" DS_CONTEXT_WINDOW=131072 "$DOC" --live >"$TMP/out" 2>"$TMP/err" || RC=$?
check "Sol #9: Chat live probe with whitespace-only assistant content fails with exit 1" \
  eval '[ "$RC" -eq 1 ] && grep -q "FAIL  live probe .*empty assistant content" "$TMP/out"'

printf 'tool-calls\n' >"$P57_MODE_FILE"
RC=0
DS_ENDPOINT="$P57_EP" DS_MODEL="probe/model" DS_CONTEXT_WINDOW=131072 "$DOC" --live >"$TMP/out" 2>"$TMP/err" || RC=$?
check "Sol #9: Chat live probe returning tool_calls in 0-tool probe fails with exit 1" \
  eval '[ "$RC" -eq 1 ] && grep -q "FAIL  live probe .*unexpected tool_calls" "$TMP/out"'

kill "$P57_PID" 2>/dev/null || true
wait "$P57_PID" 2>/dev/null || true

printf 'DS_CONTEXT_WINDOW=131072\n' >"$DS_CONFIG"
DS_API_KEY="z9q" run --config
check "Item 3.2: short API key emits non-fatal warning in --config without echoing raw key" \
  eval '[ "$RC" -eq 0 ] && grep -q "warn  role .*API key.*shorter than 8 characters.*DS_API_KEY.*over-redaction" "$TMP/out" && ! grep -q "z9q" "$TMP/out" && ! grep -q "z9q" "$TMP/err"'

DS_API_KEY="changeme" run --config
check "Item 3.2: dummy placeholder API key emits non-fatal warning in --config without echoing raw key" \
  eval '[ "$RC" -eq 0 ] && grep -q "warn  role .*API key.*placeholder.*DS_API_KEY.*over-redaction" "$TMP/out" && ! grep -q "changeme" "$TMP/out" && ! grep -q "changeme" "$TMP/err"'

DS_API_KEY="sk-valid-long-key-9876543210" run --config
check "Item 3.2: normal >=8 char API key emits no dummy/short warning" \
  eval '[ "$RC" -eq 0 ] && ! grep -q "over-redaction" "$TMP/out" && ! grep -q "sk-valid-long-key-9876543210" "$TMP/out"'

DS_ALLOW_DOTENV=1 run --config
check "Item 3.1: DS_ALLOW_DOTENV=1 passes --config" [ "$RC" -eq 0 ]

DS_ALLOW_DOTENV=0 run --config
check "Item 3.1: DS_ALLOW_DOTENV=0 passes --config" [ "$RC" -eq 0 ]

DS_ALLOW_DOTENV=bogus run --config
check "Item 3.1: invalid DS_ALLOW_DOTENV fails --config with exit 1" \
  eval '[ "$RC" -eq 1 ] && grep -q "FAIL  DS_ALLOW_DOTENV invalid" "$TMP/out"'

cat >"$TMP/ant_server.mjs" <<'NODE'
import http from "node:http";
const server = http.createServer(async (req, res) => {
  const ver = req.headers["anthropic-version"];
  const key = req.headers["x-api-key"];
  if (ver !== "2023-06-01" || key !== "sk-ant-mock-123456") {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "missing anthropic headers" } }));
    return;
  }
  const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
  if (reqUrl.pathname === "/v1/models") {
    res.writeHead(200, { "content-type": "application/json" });
    if (reqUrl.searchParams.has("partial")) {
      res.end(JSON.stringify({ data: [{ id: "first" }], has_more: true }));
      return;
    }
    res.end(JSON.stringify(reqUrl.searchParams.get("after_id") === "first"
      ? { data: [{ id: "custom-claude-model", max_input_tokens: 1000000 }] }
      : { data: [{ id: "first" }], has_more: true, last_id: "first" }));
    return;
  }
  if (reqUrl.pathname === "/v1/messages") {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (body.model === "cap-model") {
      console.error(body.max_tokens);
      res.writeHead(body.max_tokens > 128 ? 400 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(body.max_tokens > 128
        ? { error: { message: "max_tokens must be <= 128" } }
        : { role: "assistant", content: [], stop_reason: "max_tokens" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "msg_doc", type: "message", role: "assistant", stop_reason: "end_turn",
      content: [{ type: "text", text: "OK" }],
      usage: { input_tokens: 4, output_tokens: 1 },
    }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(0, "127.0.0.1", () => { console.log(server.address().port); });
NODE
node "$TMP/ant_server.mjs" >"$TMP/ant.port" 2>"$TMP/ant-caps" &
ANT_PID=$!
for _ in $(seq 1 50); do [ -s "$TMP/ant.port" ] && break; sleep 0.05; done
ANT_PORT="$(cat "$TMP/ant.port")"
printf 'DS_MODEL=custom-claude-model\nDS_ENDPOINT=http://127.0.0.1:%s/v1\nDS_WIRE=anthropic\nDS_API_KEY=sk-ant-mock-123456\nDS_CONTEXT_WINDOW=200000\n' "$ANT_PORT" >"$DS_CONFIG"
chmod 600 "$DS_CONFIG"
RC=0
env -u DS_MODEL -u DS_ENDPOINT -u DS_API_KEY -u DS_API_KEY_ENV -u DS_WIRE "$DOC" --live >"$TMP/out" 2>"$TMP/err" || RC=$?
check "custom anthropic endpoint passes ds-doctor --live with x-api-key and anthropic-version" \
  eval '[ "$RC" -eq 0 ] && grep -q "^ok    GET /models .*2 model(s)" "$TMP/out" && ! grep -q "not listed" "$TMP/out" && grep -q "^ok    live probe .*wire=anthropic" "$TMP/out"'

RC=0
env -u DS_ENDPOINT -u DS_API_KEY -u DS_API_KEY_ENV -u DS_WIRE DS_MODEL=cap-model "$DOC" --live >"$TMP/out" 2>"$TMP/err" || RC=$?
check "doctor reports negotiated cap without retrying above it" \
  eval '[ "$RC" -eq 1 ] && grep -q "output-token cap exhausted at 128 tokens" "$TMP/out" && [ "$(xargs < "$TMP/ant-caps")" = "512 128" ]'

RC=0
printf 'DS_MODEL=custom-claude-model\nDS_ENDPOINT=http://127.0.0.1:%s/v1?partial=1\nDS_WIRE=anthropic\nDS_API_KEY=sk-ant-mock-123456\nDS_CONTEXT_WINDOW=200000\n' "$ANT_PORT" >"$DS_CONFIG"
env -u DS_MODEL -u DS_ENDPOINT -u DS_API_KEY -u DS_API_KEY_ENV -u DS_WIRE "$DOC" >"$TMP/out" 2>"$TMP/err" || RC=$?
kill "$ANT_PID" 2>/dev/null || true
wait "$ANT_PID" 2>/dev/null || true
check "doctor suppresses missing-model warnings for incomplete pages" \
  eval 'grep -q "incomplete /models listing" "$TMP/out" && ! grep -q "not listed" "$TMP/out"'

if [ "$(id -u)" -ne 0 ] && [ "$(uname -s)" != "MINGW64_NT" ]; then
  mkdir -p "$TMP/ro_tmp"
  chmod 500 "$TMP/ro_tmp"
  printf 'DS_MODEL=localllm\nDS_ENDPOINT=http://127.0.0.1:8000/v1\nDS_CONTEXT_WINDOW=131072\n' >"$DS_CONFIG"
  chmod 600 "$DS_CONFIG"
  RC=0
  TMPDIR="$TMP/ro_tmp" env -u DS_MODEL -u DS_ENDPOINT -u DS_API_KEY -u DS_API_KEY_ENV -u DS_WIRE "$DOC" --offline >"$TMP/out" 2>"$TMP/err" || RC=$?
  chmod 700 "$TMP/ro_tmp"
  check "read-only TMPDIR reports sandbox probe error without uncaught mkdtempSync crash" \
    eval '[ "$RC" -eq 1 ] && grep -q "FAIL  v3 sandbox probe error:" "$TMP/out" && ! grep -q "at mkdtempSync" "$TMP/err"'
fi

finish
