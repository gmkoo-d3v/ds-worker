# ds-worker

**English** · [한국어](README.md)

`ds-worker` v3 is a **standalone, zero-runtime-dependency Node.js CLI** that lets
coding agents (Claude Code, Codex, Antigravity `agy` / Gemini CLI, etc.) delegate
small, bounded tasks to a local model server or any OpenAI-compatible API.

It has zero dependency on OpenCode, `curl`, or any `pi` fork/SDK, and stays
completely isolated from official `pi` (`~/.pi/`).

```mermaid
flowchart LR
  A["Coding Agent (Supervisor)<br>decides and verifies"] -- one small task --> B["ds-worker Head<br>(Node.js fetch/SSE)"]
  B -- HTTP/SSE --> M["Local model / OpenAI-compatible API<br>(optional API key)"]
  B -- "stdin/fd JSON IPC" --> H["ds-worker Hands<br>(zero-network Seatbelt / bwrap)"]
  H --> W["Isolated copy (work/)"]
  B -- "report, JSON v2, patch, verify result" --> A
  A -- "ds-worker apply after review" --> D["Your folder"]
```

## Key features

- **Zero runtime dependencies (no build step for end users)**: pre-compiled `skills/worker/lib/*.mjs` files are committed in the repository, so end users only need `Node.js >= 22` and `git` — zero `npm install` or build step required (`npm install && npm run build` is only for contributors modifying TypeScript sources).
- **Zero-network allowlist OS sandbox (macOS Seatbelt / Linux & WSL2 bwrap)**: on macOS, `reader.sb`, `worker.sb`, and `helper.sb` deny filesystem, IPC, and network access by default; on Linux/WSL2, setting `DS_WORKER_SANDBOX=on` enables the `bwrap` (bubblewrap) backend with the same default-deny filesystem, IPC, and network isolation. `DS_WORKER_SANDBOX=on` is allowed in both the trusted home config (`~/.config/ds-worker/config`) and redirected `--config` / `DS_CONFIG` / `XDG_CONFIG_HOME` config files (redirected `on` tightens even if trusted home sets `off`); explicit `on` is unsupported on native Windows. `DS_WORKER_SANDBOX=off` and `DS_VERIFY_NETWORK=loopback` are trusted home config only and are rejected in redirected configs. Environment variables `DS_WORKER_SANDBOX` and `DS_VERIFY_NETWORK` are ignored. Native Windows 11 defaults to `DS_WORKER_SANDBOX=off` and runs via Git Bash without OS sandboxing.
- **Uniform URL + optional API key**: leave the API key blank for local servers, or use `DS_*_API_KEY_ENV` (recommended) or a `0600` direct key for hosted APIs.
- **Per-role overrides for all 5 roles**: `EXPLORER | REVIEWER | WORKER | CRITIC | DIRECT` inherit from the default profile and can individually override model, endpoint, effort, and budgets. `DS_WIRE=responses` is supported **only** for 0-tool roles (`critic`, `direct`); tool-using roles (`explorer`, `reviewer`, `worker`) use `chat` and reject `responses`.
- **Automatic `reasoning_effort` fallback**: the `local` preset defaults to `DS_EFFORT=max`, and if a local server (vLLM, SGLang, llama.cpp, etc.) rejects `reasoning_effort` with HTTP `400`/`422`, `ds-worker` automatically drops the parameter and retries (`ds-doctor --probe-effort` checks this up front).
- **Atomic result staging & workspace integrity**: runs stage results atomically (`.result.staged.json` → `result.json`) before releasing locks; `ds-worker apply` defends against concurrent edits and symlink-swap/TOCTOU races using base-hash verification, pinned descriptors, and preserved rescue archives.
- **Secret redaction & safe credential handling**: API keys and common credential patterns (`Bearer`, `sk-`, `fw_`, `ghp_`, etc.) are redacted across logs, errors, JSON outputs, `/models` probes, and `ds-worker ui` responses while preserving JSON structure, and secret-like `DS_*_API_KEY_ENV` names are refused.
- **APFS CoW isolated copy (`work/`), 2-stage A/B capture & strict `apply`/`gc`**: `worker` copies the entire current working tree under `--dir` — including uncommitted dirty changes and untracked dependencies such as `node_modules` / `.venv` — into `work/` using Copy-on-Write clones (`COPYFILE_FICLONE`, near-zero disk overhead on macOS APFS), while excluding `.git`, nested repos, `DS_STATE_DIR`, special files, and hardlinks (`nlink > 1`). the helper sandbox (macOS `helper.sb` / Linux `helper (bwrap)`) freezes patch A (`change.patch`) and separates `--verify` side effects (`verify.patch`, `VERIFY_DIRTY`). `ds-worker apply` requires `CLEAN_RESULT` + `verdict === "DONE"` by default and verifies every target file's base hash, refusing (exit `2`) if the original workspace changed concurrently.

## Roles

| Role | Tools | Purpose |
|---|---|---|
| `explorer` | 4 read-only (`read`, `grep`, `glob`, `list`) | Codebase mapping, repeated searches, and candidate gathering via `--dir` |
| `reviewer` | 4 read-only | Diagnosing test logs, stack traces, and diffs via `--file` or `--dir` |
| `worker` | 7 (`read`, `grep`, `glob`, `list`, `edit`, `write`, `bash`) | Tightly specified edits and `--verify` in an isolated copy (`work/`) |
| `critic` | 0 (`--file` required, `chat`\|`responses`) | Document audit (`VERDICT: PASS\|FIX_NEEDED`) |
| `direct` | 0 (`--file` optional, `chat`\|`responses`) | Single-turn prompt (with optional `--file` attachments) |

> Use `explorer` to map codebases and run repeated searches across `--dir`; use `reviewer` to diagnose test logs, diffs, or stack traces via `--file` or `--dir`.

## Requirements

- macOS, Linux, or native Windows 11 (OS sandbox requires macOS Seatbelt or Linux `bwrap`; Windows defaults to `DS_WORKER_SANDBOX=off` and uses Git for Windows / Git Bash)
- [Node.js](https://nodejs.org) **22 or newer** (pre-compiled `skills/worker/lib/*.mjs` included; no `npm install` needed for end users)
- `git` (on Windows, Git for Windows — use `skills/worker/bin/ds-worker.cmd` and `skills/worker/bin/ds-doctor.cmd`)
- An OpenAI-compatible model endpoint (vLLM, llama.cpp, SGLang, Ollama, LM Studio, Fireworks, OpenAI, etc.)

## Install & quick start

```bash
git clone https://github.com/gmkoo-d3v/ds-worker.git && cd ds-worker
./install.sh                 # Links Big-3 skills by default (Claude Code, Codex, Antigravity agy, Gemini CLI)
ds-worker setup              # Interactive wizard (presets, host/port, /models picker, auth auto-detect)
ds-worker ui                 # Local web GUI control center (127.0.0.1 only, alias: ds-worker setup --gui)
ds-worker connect            # Manage tool links (core Big-3: claude/codex/agy/gemini; optional: opencode/omp/hermes)
ds-doctor
```

`./install.sh` links the Big-3 coding tools (`~/.claude/skills/worker`, `~/.codex/skills/worker`, `~/.gemini/config/skills/worker`, `~/.gemini/skills/worker`) by default and seeds `DS_CONTEXT_WINDOW=131072` in the initial config template so local models work without an immediate context-window refusal. Optional tools (`opencode`, `omp`, `hermes`) are connected on demand via `ds-worker connect` or the `ds-worker ui` Connect tab (`~/.pi/` is never touched).

Built-in presets (`--preset <id>`):
- `local`: Local server (vLLM, llama.cpp, Ollama, LM Studio, etc. — no API key, host/port prompt, default `effort=max`)
- `fireworks` / `fireworks-us`: Fireworks / Nexus (`https://api.fireworks.ai/inference/v1` / `https://us.api.fireworks.ai/inference/v1`, `FIREWORKS_API_KEY`) — dynamically discovers the official versioned, flash, ultrafast, and US router lineup (including `deepseek-v4p1-flash-1214`, `-ultrafast`, `glm-5p4`, `kimi-k3p1-pro`, etc.) from the Fireworks `/models` API and official `docs.fireworks.ai` docs
- `coralbricks`: CoralBricks (`https://inference.coralbricks.ai/v1`, `CORALBRICKS_API_KEY`)
- `commandcode`: Command Code (`https://api.commandcode.ai/provider/v1`, `COMMAND_CODE_API_KEY` / `COMMANDCODE_API_KEY`)
- `opencode-zen` / `opencode-go`: OpenCode Zen / Go (`https://opencode.ai/zen/v1`, `https://opencode.ai/zen/go/v1`, `OPENCODE_API_KEY`)
- `openai`, `deepseek`, `openrouter`, `custom`

Non-interactive setup examples:

```bash
# Local server
ds-worker setup --non-interactive --preset local \
  --model local \
  --endpoint http://127.0.0.1:8000/v1 \
  --effort max \
  --context-window 131072

# Fireworks / Nexus
ds-worker setup --non-interactive --preset fireworks --model auto

# Per-role override example (critic only via Command Code)
ds-worker setup --non-interactive --preset commandcode --role critic --model <model-id>

# Tool connections (list | core | all | claude | codex | agy | gemini | opencode | omp | hermes)
ds-worker connect list
ds-worker connect core                 # Link Big-3 default tools (claude, codex, agy, gemini)
ds-worker connect codex --mcp          # (Opt-in) Link Codex skill + register MCP bridge in ~/.codex/config.toml
ds-worker connect codex --mcp --unlink # Remove only [mcp_servers.ds-worker] (keeps Codex skill symlink)
ds-worker connect opencode omp hermes  # Connect optional extra tools on demand
ds-worker connect opencode --unlink

# Local web GUI (127.0.0.1 only, random session token + CSRF/Origin checks, never returns raw API keys)
ds-worker ui [--port <n>] [--no-open] [--config <path>]
```

> Sends per-run UUID `CommandCode-Session-Id` only to `api.commandcode.ai` and `x-fireworks-session-id` only to `api.fireworks.ai` / `us.api.fireworks.ai`. Never sent to local or other hosts.

`ds-doctor` modes:
- `ds-doctor --config`: config summary only (no network; exits `0` even if models are unset)
- `ds-doctor --offline`: 5-role routing table, security policy, `reader.sb`/`worker.sb`/`helper.sb` / Linux bwrap probes (no network)
- `ds-doctor` (default): offline checks + deduplicated `GET /models` probe
- `ds-doctor --live` / `--probe-effort`: minimal 0-tool inference probe (distinguishes `reasoning_effort` 400/422 rejections)

## Configuration (`~/.config/ds-worker/config`)

See `skills/worker/config.example` for every key:

```ini
# Default profile (local server example: vLLM, llama.cpp, Ollama, LM Studio — leave API key empty)
DS_MODEL=local
DS_ENDPOINT=http://127.0.0.1:8000/v1
DS_EFFORT=max                  # none | low | medium | high | max | off | minimal | xhigh
DS_WIRE=chat
DS_CONTEXT_WINDOW=131072
DS_MAX_OUTPUT_TOKENS=8192
DS_TOKEN_BUDGET=400000
DS_STREAM_OPTIONS_USAGE=auto   # auto | on | off
# DS_API_KEY_ENV=
# DS_API_KEY=

# Per-role overrides (EXPLORER | REVIEWER | WORKER | CRITIC | DIRECT)
# DS_CRITIC_MODEL=gpt-critic
# DS_CRITIC_ENDPOINT=https://api.openai.com/v1
# DS_CRITIC_API_KEY_ENV=OPENAI_API_KEY
# DS_CRITIC_EFFORT=high
# DS_CRITIC_WIRE=responses

# Common runtime settings
DS_IDLE_TIMEOUT=1200           # seconds (idle cap without output)
DS_MAX_RUNTIME=3600            # seconds (total wall-clock cap)
DS_STATE_DIR=~/.local/state/ds-worker
# DS_ALLOW_DOTENV=               # unset: block remote, allow loopback; 1/true: allow everywhere; 0/false: block everywhere

# DS_WORKER_SANDBOX=on is allowed in trusted home and redirected config files
# (redirected on tightens even if trusted home sets off); explicit on is unsupported on native Windows.
# DS_WORKER_SANDBOX=off and DS_VERIFY_NETWORK=loopback are trusted home config only (rejected in redirected configs).
# Environment DS_WORKER_SANDBOX / DS_VERIFY_NETWORK are ignored.
#DS_WORKER_SANDBOX=on          # on | off (macOS default: on; Linux/WSL2 default: off (opt-in bwrap); Windows default: off)
#DS_VERIFY_NETWORK=none        # none | loopback
```

> **Linux / WSL2 / Windows note**: OS sandboxing requires macOS Seatbelt or Linux `bwrap`. On native Windows 11, `DS_WORKER_SANDBOX` defaults to `off` and `worker` bash commands run via Git Bash without OS sandboxing. Prefer `DS_API_KEY_ENV` on Windows; direct-key config files are verified against owner-only NTFS ACLs (automatically hardened by `ds-worker setup`). Use `skills/worker/bin/ds-worker.cmd` and `skills/worker/bin/ds-doctor.cmd` on Windows.

## Usage

```bash
ds-worker explorer --dir src "List every caller of checkToken with file:line."
ds-worker reviewer --file test.log "Rank root-cause candidates."
ds-worker worker --dir . --verify "npm test -- auth" --fail-on-verdict --json "Return 401 for expired tokens. This function only."
ds-worker critic --file docs/plan/foo.md --fail-on-verdict "Audit this plan."
ds-worker direct --file test.log "Which assertion failed?"

ds-worker apply <run> [--allow-flagged] [--allow-verify-dirty]
ds-worker gc [--older-than 7d] [--dry-run|--yes] [--include-unapplied] [--json]
```

### Operating discipline & quota break-even (local / smaller models)

- **When NOT to delegate `worker`**: if the supervisor already has the file open and the fix is small (`~1–30` lines) or involves subtle concurrency/security design, edit directly rather than spending extra orchestration turns and tokens.
- **When delegation pays off**: multi-file searches (`explorer`), long test/build logs (`reviewer`), first-pass doc audits (`critic`), and medium/large mechanical edits (`50–300+` lines, boilerplate, module splits, bulk tests) or edits needing OS sandbox (Seatbelt/bwrap) isolation (`worker`). Review `change.patch` (`git diff`) plus result metadata (`changed_files`, `flagged`, `ignored`, `excluded`, `verify_changes`) rather than re-reading full files.
- **Tight scope & narrow `--verify`**: keep each `worker` call to 1 file (`<= 800–1,000` lines recommended) and 1–4 targeted edits, forbid running full repo test suites or creating temp build dirs (e.g. `.build-*`) inside `work/`, and pass a fast single-file verify command (e.g. `npx tsc -p . --noEmit --incremental false`).
- **Serialize shared local GPU calls**: run strictly **1** `ds-worker` process at a time against a shared local model server to avoid queue contention and timeouts.

### Long local runs & parent CLI bash timeouts (per Big-3 tool)

Local reasoning models can take 20–60 minutes (`DS_IDLE_TIMEOUT=1200`, `DS_MAX_RUNTIME=3600`), which exceeds typical parent coding-agent bash timeouts (2–10 minutes). **Never poll `status`/`wait` in a loop or via cron** (polling wastes supervisor tokens on every wakeup). Periodic stderr progress heartbeats default to `--progress-interval 60`.

- **Antigravity (`agy`) & Claude Code** (native 0-token completion push notifications — background `run_command` / `Bash` `run_in_background: true`):
  - **Pattern A**: launch `ds-worker ...` directly as a native background shell task to sleep at 0 tokens and wake once on exit.
  - **Pattern B (`--detach`, recommended)**: start with `--detach` so the local run survives parent disconnects/compactions, then run `ds-worker wait <run> --timeout 0` as a native background task for 0-token completion wakeup.
- **Codex CLI** (no automatic `on_exit: wake`; default `background_terminal_max_timeout = 300000`ms = 5 min):
  - **Default CLI layer (`--detach`)**: run `<=5m` tasks synchronously with `--max-runtime 240`; for 20–60m local runs, launch with `--detach`, **never poll `write_stdin`/`wait` in a loop** (wastes tokens), and collect results later with `ds-worker status <run>`.
  - **Opt-in Codex MCP bridge (`ds-worker connect codex --mcp`)**: surgically writes `[mcp_servers.ds-worker]` into `${CODEX_HOME:-~/.codex}/config.toml` with `tool_timeout_sec = 3600`, `startup_timeout_sec = 15`, and `env_vars` name forwarding (never writing secret values). The zero-dep `ds-worker mcp` stdio server exposes only 4 tools (`ds_run`, `ds_status`, `ds_wait`, `ds_cancel`), all backed by on-disk `--detach` state — eliminating Codex's 30s polling loops and 5m shell cap while staying recoverable across bridge crashes or reloads (remove with `ds-worker connect codex --mcp --unlink`; CLI + `--detach` remains the universal default layer since Antigravity and Claude Code already have native 0-token background push).

```bash
ds-worker worker --detach --json --dir . --verify "npm test" "..."
ds-worker wait <run> --timeout 0 --json        # Antigravity / Claude Code native background task (0-token sleep, single wakeup)
ds-worker status <run> [--json]                # One-off status/result check (e.g. Codex; never poll in a loop)
ds-worker wait <run> [--timeout 120] [--json]  # Bounded wait exits 7 if still running when --timeout expires
ds-worker cancel <run> [--json]
ds-worker connect codex --mcp [--unlink]       # (Opt-in) Register/remove Codex stdio MCP bridge (`ds-worker mcp`)
```

## Exit codes

| Code | Meaning |
|---:|---|
| `0` | Completed (`CLEAN_RESULT` or `VERIFY_DIRTY`) |
| `1` | Failed (`FAILED`, `MODEL_PROTOCOL_ERROR`, `TOKEN_BUDGET_EXCEEDED`, `sweep_ok: false`, HTTP error) |
| `2` | Refused / not started (bad args, `--api-key` on argv, `--session`/`--continue`/`--raw`, legacy v2 keys, apply refusal) |
| `3` | `SANDBOX_NOT_APPLIED` (e.g., nested macOS sandbox, missing Linux bwrap / blocked userns) |
| `4` | `FINAL_ARTIFACT_MISSING` (missing/duplicate `### STATUS`, critic line-1 `VERDICT:` mismatch, empty `direct` reply) |
| `5` | `VERIFY_FAILED` (`--verify` exited non-zero) |
| `6` | Non-passing verdict with `--fail-on-verdict` (`worker !== DONE` or `critic !== PASS`) |
| `7` | `STILL_RUNNING` (`ds-worker wait --timeout <sec>` elapsed while the detached run is still active) |
| `124` | `IDLE_TIMEOUT` or `MAX_RUNTIME` |
| `130` | `INTERRUPTED` |

> **Automation & key terms**:
> - `VERIFY_DIRTY` exits `0` (both the task and `--verify` succeeded), while `ds-worker apply` refuses it by default (exit `2`) unless `--allow-verify-dirty` is passed. Automation scripts should check `result.json` for `.outcome == "CLEAN_RESULT"` and `.verdict == "DONE"` rather than relying solely on exit code `0`.
> - **`flagged`**: sensitive tool-config/manifest paths (`package.json`, `.github/`, `.claude/`, `.codex/`, `.gemini/`, `AGENTS.md`, `CLAUDE.md`, `.npmrc`, etc.), symlinks escaping the tree or targeting `.git*`, or binary files (`apply` requires `--allow-flagged`).
> - **`sweep_ok: false`**: a surviving background child process could not be confirmed terminated during post-run sweep (`apply` is permanently refused).
> - **Legacy v2 key refusal**: old v2 keys (e.g. `DS_MODEL_ENDPOINT`) set without migrating to a v3 `DS_ENDPOINT` exit with code `2`.

## Repository layout (contributors)

`src/*.mts` is organized as **36 focused modules** in a flat layout with zero runtime npm dependencies, compiled by `npm run build` into `skills/worker/lib/*.mjs`:

- **Engine & CLI**: `ds-worker`, `agent-loop`, `hands`, `hands-runner`, `tools`, `outcome`, `prompts`
- **HTTP / SSE / Catalog**: `http-client`, `http-sse`, `http-models`, `fireworks-catalog`
- **Isolation / Capture / Apply / GC**: `isolated-copy`, `capture`, `helper-runner`, `sandbox`, `apply`, `gc`, `process-sweep`, `process-watchdog`
- **Detach & MCP**: `detach`, `detach-process`, `detach-result`, `mcp`, `mcp-validation`, `mcp-protocol`
- **Setup / Connect / UI / Doctor**: `config`, `setup`, `setup-presets`, `setup-storage`, `connect`, `connect-toml`, `ui`, `ui-html`, `install`, `ds-doctor`, `io`

## Tests (contributors)

End users do not need `npm install` or a build step (pre-compiled `skills/worker/lib/*.mjs` are committed). Contributors modifying TypeScript under `src/*.mts` should install dev dependencies and build first:

```bash
npm install && npm run build   # contributors modifying src/*.mts only
bash tests/test_types.sh
bash tests/test_shellcheck.sh
bash tests/test_v3_cli.sh
bash tests/test_unit.sh        # unit tests (tests/unit/*.test.mts)
bash tests/test_sandbox_default_deny.sh   # macOS-only; run solo for Seatbelt IPC latency checks
bash tests/test_sandbox_bwrap_linux.sh    # Linux/WSL2 bwrap sandbox probes
bash tests/run-all.sh          # unit + 20 integration suites + Seatbelt
DS_STRICT_TESTS=1 bash tests/run-all.sh
```

In strict mode (`DS_STRICT_TESTS=1`), any test reporting `SKIP` makes the suite exit with code `1` (for example, `test_tla.sh` fails under strict mode when Java / `tools/tla2tools.jar` is absent). Lines starting with `NOTE SKIP` remain informational.
