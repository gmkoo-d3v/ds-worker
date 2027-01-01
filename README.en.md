# ds-worker

**English** · [한국어](README.md)

`ds-worker` v3 is a **Node.js CLI** that lets coding agents (Claude Code, Codex, Antigravity `agy` / Gemini CLI, etc.) delegate small tasks to a local model server or an OpenAI-compatible API.

It has zero dependency on OpenCode, `curl`, or any `pi` fork/SDK, and stays
completely isolated from official `pi` (`~/.pi/`).

```mermaid
flowchart LR
  A["Coding Agent (Supervisor)<br>decides and verifies"] -- one small task --> B["ds-worker Head<br>(Node.js fetch/SSE)"]
  B -- HTTP/SSE --> M["Local model / OpenAI-compatible API<br>(optional API key)"]
  B -- "stdin/fd JSON IPC" --> H["ds-worker Hands<br>Seatbelt / bwrap when enabled"]
  H -- "worker only" --> W["Working copy (work/)"]
  B -- "report, JSON v2, patch, verify result" --> A
  A -- "ds-worker apply after review" --> D["Your folder"]
```

## Key features

- **Zero runtime npm dependencies**. The repository ships compiled `skills/worker/lib/**/*.mjs` files. End users can skip `npm install` and the TypeScript build.
- **OS sandboxing**. macOS enables Seatbelt by default. Linux/WSL2 defaults to `off`. Set `DS_WORKER_SANDBOX=on` in a config file to enable `bwrap` there. Native Windows has no OS sandbox and rejects `on`. **With `off`, the sandbox enforces no filesystem or network restrictions, including during `--verify`.**
- **Uniform URL + optional API key**: leave the API key blank for local servers, or use `DS_*_API_KEY_ENV` (recommended) or a `0600` direct key for hosted APIs.
- **Per-role overrides for all 5 roles**: `EXPLORER | REVIEWER | WORKER | CRITIC | DIRECT` inherit from the default profile and can individually override model, endpoint, effort, wire, and budgets. `DS_WIRE=chat` (OpenAI-compatible) and `DS_WIRE=anthropic` (Anthropic Messages API, official and custom compatible endpoints) are supported on all 5 roles; `DS_WIRE=responses` is supported **only** for 0-tool roles (`critic`, `direct`).
- **Automatic `reasoning_effort` fallback**: the `local` preset defaults to `DS_EFFORT=max`, and if a local server (vLLM, SGLang, llama.cpp, etc.) rejects `reasoning_effort` with HTTP `400`/`422`, `ds-worker` automatically drops the parameter and retries (`ds-doctor --probe-effort` checks this up front).
- **Atomic result staging & workspace integrity**: runs stage results atomically (`.result.staged.json` → `result.json`) before releasing locks; `ds-worker apply` defends against concurrent edits and symlink-swap/TOCTOU races using base-hash verification, pinned descriptors, and preserved rescue archives.
- **Secret redaction & safe credential handling**: API keys and common credential patterns (`Bearer`, `sk-`, `fw_`, `ghp_`, etc.) are redacted across logs, errors, JSON outputs, `/models` probes, and `ds-worker ui` responses while preserving JSON structure, and secret-like `DS_*_API_KEY_ENV` names are refused.
- **Working copy and verification**. Only `worker` copies the tree under `--dir` into `work/`, including uncommitted changes and untracked dependencies (CoW on APFS). It excludes the original `.git` metadata, nested repositories, `DS_STATE_DIR`, special files and hard links. The copy can have its own Git repository. Sandboxing also covers the helper when enabled. The helper separates edits (`change.patch`) from `--verify` changes (`verify.patch`, `VERIFY_DIRTY`). By default, `apply` requires `CLEAN_RESULT`, a `DONE` verdict and matching base hashes for target files.
- **Windows locking and Git**. A capability probe checks for NTFS-style locking via an exclusive handle on a temporary file. Copies handling branch name collisions use disjoint fetch mappings for ordinary branches (`origin`) and reserved `head` or `head/*` branches (`dswork-head`). Both remotes disable push.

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

- macOS, Linux/WSL2 or native Windows 11
- [Node.js](https://nodejs.org) **22 or newer** and `git`
- Windows requires Git Bash from Git for Windows. Set `DS_GIT_BASH` to specify the executable. Git Bash commands use a Win32 Job Object runner compiled on demand with .NET Framework’s `%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`. The lookup falls back to `Framework` in place of `Framework64`. Compilation fails if neither compiler exists.
- An OpenAI-compatible model endpoint (vLLM, llama.cpp, SGLang, Ollama, LM Studio, Fireworks, OpenAI, etc.)

## Install & quick start

Add `~/.local/bin` to `PATH` if missing. The installer only prints a reminder.

- **POSIX** uses symlinks for commands and skills. The examples below use a POSIX shell.
- **Windows** users should run `./install.sh` in Git Bash. It creates skill junctions and a `.cmd` / `.shim.mjs` pair per command in `~/.local/bin`. Then use `ds-worker.cmd` and `ds-doctor.cmd` in PowerShell or cmd. Executable lookup rejects partially quoted `PATH` entries. Double quotes must enclose the entire entry.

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
- `openai`, `anthropic` (Claude, `https://api.anthropic.com/v1`, `ANTHROPIC_API_KEY`, `DS_WIRE=anthropic`), `google` (Gemini, `https://generativelanguage.googleapis.com/v1beta/openai`, `GEMINI_API_KEY`/`GOOGLE_API_KEY`, `DS_WIRE=chat`), `deepseek`, `openrouter`, `custom` (OpenAI-compatible), `custom-anthropic` (any custom Anthropic Messages-compatible URL)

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
ds-worker connect codex --mcp --unlink # Remove only [mcp_servers.ds-worker] (keeps Codex skill link)
ds-worker connect opencode omp hermes  # Connect optional extra tools on demand
ds-worker connect opencode --unlink

# Local web GUI (127.0.0.1 only, EN/Korean toggle, random session token + CSRF/Origin checks, never returns raw API keys)
ds-worker ui [--port <n>] [--no-open] [--config <path>]
```

> Sends per-run UUID `CommandCode-Session-Id` only to `api.commandcode.ai` and `x-fireworks-session-id` only to `api.fireworks.ai` / `us.api.fireworks.ai`. Never sent to local or other hosts.

Run diagnostics with the standalone `ds-doctor` command. There is no `ds-worker doctor` subcommand.
- `ds-doctor --config`: config summary only (no network; exits `0` even if models are unset)
- `ds-doctor --offline` shows routing for all five roles and security policy without network access. It probes Seatbelt or `bwrap` only when enabled and otherwise reports `off`.
- `ds-doctor` (default): offline checks + deduplicated `GET /models` probe
- Both `ds-doctor --live` and `ds-doctor --probe-effort` request real inference without tools. Only `--probe-effort` enables a diagnostic retry without `reasoning_effort` when the server rejects it.

## Configuration (`~/.config/ds-worker/config`)

See `skills/worker/config.example` for every key:

```ini
# Default profile (local server example: vLLM, llama.cpp, Ollama, LM Studio — leave API key empty)
DS_MODEL=local
DS_ENDPOINT=http://127.0.0.1:8000/v1
DS_EFFORT=max                  # none | low | medium | high | max | off | minimal | xhigh
DS_WIRE=chat
DS_CONTEXT_WINDOW=131072
DS_MAX_OUTPUT_TOKENS=65536
DS_TOKEN_BUDGET=1000000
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

# DS_WORKER_SANDBOX=on is allowed in trusted home and redirected config files (--config, DS_CONFIG, XDG_CONFIG_HOME)
# (redirected on tightens even if trusted home sets off); explicit on is unsupported on native Windows.
# DS_WORKER_SANDBOX=off and DS_VERIFY_NETWORK=loopback are trusted home config only (rejected in redirected configs).
# Environment DS_WORKER_SANDBOX / DS_VERIFY_NETWORK are ignored.
#DS_WORKER_SANDBOX=on          # on | off (macOS default: on; Linux/WSL2 default: off (opt-in bwrap); Windows default: off)
#DS_VERIFY_NETWORK=none        # none | loopback
```

- `DS_MAX_OUTPUT_TOKENS` defaults to `65536` and implicitly clamps to `max(1024, floor(contextWindow / 2))` when unset and `DS_CONTEXT_WINDOW < 131072`. `DS_TOKEN_BUDGET` (default `1000000`) caps cumulative tokens across all turns in a single run, not the single-request context window.
- State directory precedence is `DS_STATE_DIR` in the environment → `DS_STATE_DIR` in config → `$XDG_STATE_HOME/ds-worker` → `~/.local/state/ds-worker`. Windows recognizes mixed-case environment variable names.
- For `DS_ALLOW_DOTENV`, the environment takes precedence over config. The default allows loopback only. Use `1/true/yes/on` to allow all or `0/false/no/off` to block all. MCP `ds_run.allow_dotenv=true` passes `--allow-dotenv` to override a valid policy. A value of `false` or an omitted field inherits the policy.
- Prefer `DS_API_KEY_ENV` on Windows. Config files containing direct keys are checked for owner-only NTFS ACLs, which `ds-worker setup` hardens automatically.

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

- CLI `--effort` and MCP `effort` also accept `minimal` and `xhigh`.
- CLI `direct` rejects `--dir` and `--idle-timeout`. MCP `direct` validates `dir` and uses it as the working directory without passing `--dir`.
- Give `apply <run>` one run ID or run directory.
- By default, `gc` previews eligible runs older than `7d` (dry run). For `--older-than`, append `s`, `m`, `h` or `d` to a positive integer. Use `--yes` to delete.

### Operating discipline & quota break-even (local / smaller models)

- **When NOT to delegate `worker`**: if the supervisor already has the file open and the fix is small (`~1–30` lines) or involves subtle concurrency/security design, edit directly rather than spending extra orchestration turns and tokens.
- **When delegation pays off**: multi-file searches (`explorer`), long test/build logs (`reviewer`), first-pass doc audits (`critic`), and medium/large mechanical edits (`50–300+` lines, boilerplate, module splits, bulk tests) or edits requiring isolation when Seatbelt or bwrap is enabled (`worker`). Review `change.patch` (`git diff`) plus result metadata (`changed_files`, `flagged`, `ignored`, `excluded`, `verify_changes`) rather than re-reading full files.
- **Tight scope & narrow `--verify`**: keep each `worker` call to 1 file (`<= 800–1,000` lines recommended) and 1–4 targeted edits, forbid running full repo test suites or creating temp build dirs (e.g. `.build-*`) inside `work/`, and pass a fast single-file verify command (e.g. `npx tsc -p . --noEmit --incremental false`).
- **Serialize shared local GPU calls**: run strictly **1** `ds-worker` process at a time against a shared local model server to avoid queue contention and timeouts.

### Long runs and the Codex MCP bridge

Completion notifications, token costs and shell timeouts vary by client and version. Start jobs that may outlast the shell with `--detach`. Run `wait` in the background if the client supports completion notifications. Otherwise, check `status` later. Progress goes to stderr every 60 seconds by default (`--progress-interval 60`).

`ds-worker connect codex --mcp` registers `[mcp_servers.ds-worker]` in `${CODEX_HOME:-~/.codex}/config.toml`. Windows prefers the installed `ds-worker.cmd`. POSIX uses `ds-worker`. The entry sets `args = ["mcp"]`, `tool_timeout_sec = 3600` and `startup_timeout_sec = 15` and records only variable names in `env_vars`. The stdio tools `ds_run`, `ds_status`, `ds_wait` and `ds_cancel` use on-disk run state so you can retrieve results after a bridge restart.

```bash
ds-worker worker --detach --json --dir . --verify "npm test" "..."
ds-worker wait <run> --timeout 0 --json        # Wait indefinitely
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

`npm run build` maps **149 modules** from `src/**/*.mts` one-to-one to `skills/worker/lib/**/*.mjs`, preserving directory structure. There are 144 modules across 17 domain folders and five entry points at the root of `src/` (`ds-worker`, `ds-doctor`, `hands-runner`, `helper-runner`, `install`).

## Tests (contributors)

`test_unit.sh` recursively discovers 38 compiled test files (31 at the top level and 7 under `property/`). `run-all.sh` runs all 24 `tests/test_*.sh` scripts, including the unit, Seatbelt and `bwrap` suites.

```bash
npm install && npm run build   # Prepare tests after editing TypeScript
bash tests/test_types.sh
bash tests/test_shellcheck.sh
bash tests/test_v3_cli.sh
bash tests/test_unit.sh
bash tests/test_sandbox_default_deny.sh   # macOS-only; run solo for Seatbelt IPC latency checks
bash tests/test_sandbox_bwrap_linux.sh    # Linux/WSL2 bwrap sandbox probes
bash tests/run-all.sh
DS_STRICT_TESTS=1 bash tests/run-all.sh
```

Enable strict mode with `DS_STRICT_TESTS=1`. `run-all.sh` does not parse a `--strict` flag. A line starting with `SKIP` causes exit code `1`, while `NOTE SKIP` is informational. On a typical single OS, at least one of Seatbelt and `bwrap` reports `SKIP`, so strict mode fails.

**Verification at `0c66498`** (passed / failed / skipped)

- Windows 11 (Node 26.15.1) ran all 38 compiled test files with `node --test --test-concurrency=1` and recorded **553 / 0 / 86**.
- WSL2 Ubuntu (Node 22.24.0) passed five shell suites (`types`, `isolation`, `gc`, `install`, `ds_doctor`). The two compiled files (`holistic-r2`, `isolated-copy-v3`) recorded **8 / 0 / 49**. The full Linux suite, macOS Seatbelt, ShellCheck and TLA+ were skipped.
