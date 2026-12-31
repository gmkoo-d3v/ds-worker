---
name: worker
description: Use when delegating work to a configured worker model (a local model server or a hosted OpenAI-compatible API) via standalone zero-dependency Node.js ds-worker v3 — codebase exploration, repeated searches, implementation-candidate research, test log analysis, document auditing, or tightly specified implementation. Establishes the supervisor role: you decompose, decide, and verify; ds-worker (ds = delegated subagent) executes. Triggers on "ds-worker", "delegate to the local model", "delegate to the worker", "supervisor mode", "hand the search off".
---

# worker

You are the supervisor. The worker — whatever model `DS_MODEL` (or a role override
`DS_<ROLE>_MODEL`) names, local or hosted — is your hands, not your judgment.
*ds* = delegated subagent.

`ds-worker` v3 is a standalone zero-runtime-dependency Node.js (`>=22`) CLI with a
Head/Hands architecture: Head talks to any OpenAI-compatible HTTP/SSE endpoint (zero
OpenCode, zero `curl`, completely separate from `~/.pi`); Hands runs file tools and
bash commands inside zero-network allowlist OS sandboxes (macOS Seatbelt `reader.sb`/
`worker.sb`/`helper.sb` or Linux `bwrap`). On native Windows 11 (`Node >= 22` + Git for
Windows), `DS_WORKER_SANDBOX` defaults to `off` (Git Bash without OS sandboxing),
`DS_API_KEY_ENV` is preferred (direct-key configs verify owner-only NTFS ACLs), and
CLI entrypoints are `skills/worker/bin/ds-worker.cmd` and `skills/worker/bin/ds-doctor.cmd`.

## You do this yourself (never delegate)

You decompose, decide, verify, and handle every exchange with the user. Never ask
a worker "how should we do this?" Decide first, then hand over execution.

## You delegate this

| Work | role | Why |
|---|---|---|
| Codebase exploration | `explorer` | Read-only (4 tools: `read`, `grep`, `glob`, `list`) across `--dir`. Conclusion stays yours |
| Repeated search | `explorer` | Same pattern N times across `--dir` — tedious and mechanical |
| Implementation candidates | `explorer` | Gathering options via `--dir`. Choosing is yours |
| Test log / diff analysis | `reviewer` | Read-only (4 tools) via `--file` or `--dir`. Pulling signal out of logs, traces, or diffs |
| Tightly specified implementation | `worker` | 7 tools (`read`, `grep`, `glob`, `list`, `edit`, `write`, `bash`) in an isolated copy (`work/`) |
| Document audit before delivery | `critic` | 0-tool audit (`--file` required, `chat`\|`responses`), `VERDICT: PASS\|FIX_NEEDED` |
| Judgment over material handed whole | `direct` | 0-tool single request (`--file` optional, `chat`\|`responses`) |

Never delegate vague tasks, unsettled design, hard-to-undo changes, anything you
will say to the user, commits, pushes, or PRs. Use `worker` only when you have named
the file and function, decided the change, there is a command that decides
completion, and being wrong is cheap to undo.

## Invoking

```bash
ds-worker explorer --dir src "Find every call site of checkToken — all of them, file:line."
ds-worker reviewer --file test.log "Rank the root-cause candidates, reading to the end."
ds-worker worker --dir . --verify "npm test -- auth" "Make checkToken return 401 for an expired token. This function only."
ds-worker critic --file docs/plan/foo.md "Audit this document before delivery."
ds-worker direct --file test.log "Rank the root-cause candidates."
```

Each of the 5 roles (`explorer`, `reviewer`, `worker`, `critic`, `direct`) inherits
from the default profile (`DS_MODEL`, `DS_ENDPOINT`, `DS_EFFORT`, `DS_WIRE`, etc.)
and supports per-role overrides (`DS_<ROLE>_*`). `./install.sh` links the Big-3
coding tools (`Claude Code`, `Codex`, `Antigravity (agy)`, `Gemini CLI`) by default;
optional tools (`opencode`, `omp`, `hermes`) are connected on demand via
`ds-worker connect [list|core|all|claude|codex|agy|gemini|opencode|omp|hermes] [--unlink]`,
opt-in `ds-worker connect codex --mcp [--unlink]` (registers `ds-worker mcp` in Codex),
or `ds-worker ui` (`ds-worker setup --gui`, `127.0.0.1`-only local web control center;
never touches `~/.pi`). Run `ds-worker setup` (interactive preset wizard with `local`,
`fireworks`, `fireworks-us`, `coralbricks`, `commandcode`, `opencode-zen`,
`opencode-go`, `openai`, `deepseek`, `openrouter`, `custom`, host/port input, env-key
detection, and `/models` picker — Fireworks presets dynamically discover the official
versioned, flash, ultrafast, and US router lineup including `deepseek-v4p1-flash-1214`,
`-ultrafast`, `glm-5p4`, and `kimi-k3p1-pro` from the Fireworks API and official
`docs.fireworks.ai` docs) or `ds-worker setup --non-interactive --preset <id> --model <model>`
(add `--endpoint <url>` for `custom` or non-default `local` ports); run
`ds-doctor [--config|--offline|--live|--probe-effort]` to verify.

Options: `--file` attach (repeatable; 4 MiB each, 8 MiB total; required for `critic`, optional for `direct`) · `--model` ·
`--endpoint` · `--api-key-env` (never `--api-key` on argv) · `--effort` / `--variant` (`none|low|medium|high|max|off|minimal|xhigh`)
· `--wire chat|responses` (`responses` supported **only** for 0-tool roles `critic`/`direct`; tool roles use `chat` and reject `responses`) · `--max-runtime <sec>`
· `--json` (JSON v2 result object) · `--fail-on-verdict` (exit 6 on non-passing verdict)
· `--allow-dotenv` (opt in to project secret files `.env`, private keys, and credential files on remote endpoints; default blocks them on non-loopback endpoints and allows on loopback; `DS_ALLOW_DOTENV=0` blocks on loopback too; template files like `.env.example` and `*.pub` stay allowed; `worker` `work/` still copies `.env` for `--verify` and `bash`)
· `--detach` (run in background; inspect via `status`/`wait`/`cancel`)
· `--quiet` · `--progress-interval <sec>` (default `60`).
Not for `direct`: `--dir`, `--idle-timeout`. `worker` only: `--verify <command>`.
`--session`, `--continue`, and `--raw` were removed in v3 — every run starts fresh.
`-` reads the prompt from stdin; `--` ends options; full list: `ds-worker --help`.

### Avoiding parent CLI bash timeouts on local models

Local reasoning models can run 20–60 minutes (`DS_IDLE_TIMEOUT=1200`, `DS_MAX_RUNTIME=3600`),
exceeding typical supervisor bash timeouts (2–10 minutes). **NEVER poll `ds-worker status`,
`ds-worker wait`, or `write_stdin` in a loop or via cron** (every wakeup burns supervisor tokens).

- **Antigravity (`agy`) & Claude Code** (native 0-token completion push notifications via
  background `run_command` / `Bash` `run_in_background: true`): run `ds-worker ...` directly
  as a native background shell task (**Pattern A**), or launch with `--detach` so the local
  run survives disconnects/compactions and then run `ds-worker wait <run> --timeout 0` as a
  native background task (**Pattern B**, sleeps at **0 tokens** and wakes once on exit).
- **Codex CLI** (no automatic `on_exit: wake`; defaults to `background_terminal_max_timeout = 300000`ms
  = 5 min): CLI + `--detach` remains the universal default layer (Antigravity and Claude Code
  already have native 0-token background push) — for `<=5` min tasks pass `--max-runtime 240`,
  and for 20–60 min local runs use `--detach`, never poll `write_stdin`/`wait` in a loop, and
  collect results later via `ds-worker status <run>`. For long blocking calls in Codex without
  30s polling loops or the 5m shell cap, opt in via `ds-worker connect codex --mcp` (unlink
  with `ds-worker connect codex --mcp --unlink`, keeping the skill linked): it writes
  `[mcp_servers.ds-worker]` with `tool_timeout_sec = 3600`, `startup_timeout_sec = 15`, and
  `env_vars` forwarding for `ds-worker mcp`, exposing only 4 detach-backed tools (`ds_run`,
  `ds_status`, `ds_wait`, `ds_cancel`) that remain recoverable on disk across crashes/reloads.
- Bounded `ds-worker wait <run> --timeout <sec>` exits `7` if still running; `ds-worker cancel <run>`
  stops an active run.

## Writing the instruction

1. One goal, one sentence — more than one goal means more than one call.
2. State the boundary: "this file only", "this function only", "touch nothing else".
3. Give a completion test; for `worker`, always include `--verify <command>`.
4. Tell it to stop when unsure: "if this is ambiguous, make no edits and return BLOCKED".
5. State the exhaustion bound for any enumeration: "all 12 call sites, not a sample".
6. Include background only where it changes the result.

### Operating discipline & quota break-even for local / smaller worker models

- **Quota break-even (when NOT to delegate `worker`)**: If you already have the file
  open and the fix is small (`~1–30` lines) or involves subtle concurrency/security edge
  cases, edit it directly — writing a detailed prompt plus reviewing/applying the patch
  burns more supervisor turns/tokens than a single direct edit. Delegate `explorer`
  (broad multi-file search, keeps raw files out of supervisor context), `reviewer`
  (long test/build logs), `critic` (first-pass doc audit), and `worker` for
  medium/large mechanical edits (`50–300+` lines, boilerplate, file splits, bulk tests)
  or when OS sandbox isolation (macOS Seatbelt / Linux bwrap) is needed, reviewing `change.patch` (`git diff`) along with result metadata (`changed_files`, `flagged`, `ignored`, `excluded`, `verify_changes`).
- **Scope tightly**: Keep each `worker` call to 1 file (ideally `<= 800–1,000` lines;
  split `1,500+`-line files into 1–2 focused calls) and 1–4 surgical edits, naming the
  exact file, functions, and approximate line ranges (`~lines N–M`).
- **Prevent over-verification loops**: Explicitly instruct *"Do NOT run full repository
  test suites or create temporary build directories (e.g. `.build-*`) inside the repo;
  run only the single narrow check specified."* Without this guardrail, local models
  frequently burn 40–50 tool calls and hit `MAX_RUNTIME` or `TOKEN_BUDGET_EXCEEDED`.
- **Keep `--verify` fast and single-file safe**: For single-file source edits before a
  repo rebuild, pass a fast check (e.g. `npx tsc -p . --noEmit --incremental false`)
  rather than a build-sync script or loopback-socket test suite (which `worker.sb`
  blocks by default). Run full builds and host/integration tests yourself after
  `ds-worker apply`.
- **Keep judgment with the supervisor**: Never delegate unsettled design,
  concurrency/security architecture, or deep edge-case QA audits to a local model —
  decide the diff first, delegate mechanical execution, inspect `change.patch`, and
  verify on the host.
- **Serialize local server calls**: Run strictly **1** `ds-worker` process at a time
  against a shared local GPU server to avoid queue contention and timeouts.

## Verifying output

Worker output is a claim, not a fact. Open every `file:line` from `explorer` before
quoting it. A `worker`'s `VERIFICATION` without command output is unverified; run
the command yourself. A `reviewer`'s diagnosis is a hypothesis — run its test.
Check the extent of a `worker`'s edit with `changed_files`, `flagged`, `ignored`,
`excluded`, `verify_changes`, and the patch before `ds-worker apply`. Never run
project commands inside a run's `work_dir`: read the patch instead.
Procedure: [references/verification.md](references/verification.md).

## The worker flow: run, review, apply

A `worker` never writes `--dir`. It copies the entire current working tree under `--dir`
(including uncommitted dirty changes and untracked dependencies like `node_modules` / `.venv`)
into `$DS_STATE_DIR/runs/<run>/work/` using Copy-on-Write clones (`COPYFILE_FICLONE`,
near-zero disk overhead on macOS APFS, with self-contained `work/.git` via `--no-local`),
while excluding `.git`, nested repos, `DS_STATE_DIR`, special files, and hardlinks (`nlink > 1`).
After the agent loop ends and process sweep succeeds (`sweep_ok: true`), the helper
(`helper.sb` on macOS, `helper (bwrap)` on Linux/WSL2 with `DS_WORKER_SANDBOX=on`)
captures patch A (`change.patch`, `patch_sha256`). If `--verify <command>` is set,
it runs inside `worker.sb` (macOS) or `worker (bwrap)` (Linux/WSL2 with `DS_WORKER_SANDBOX=on`);
zero-network by default, and `DS_VERIFY_NETWORK=loopback` is allowed only in
`~/.config/ds-worker/config` and refused in env/CLI/redirected configs (under `bwrap`,
loopback is sandbox-namespace-local and host `127.0.0.1` remains unreachable). Native
Windows 11 runs via Git Bash without OS sandboxing (`DS_WORKER_SANDBOX=off` default).
After a passing `--verify`, the helper runs a second scan (`verify_changes`, `verify.patch`).

1. Run with `--json` (and `--fail-on-verdict` for automation):

   ```bash
   ds-worker worker --json --fail-on-verdict --dir . --verify "npm test -- auth" "Make checkToken return 401 for an expired token. This function only."
   ```

2. Review before applying:
   - `changed_files`: every file patch A carries (`apply` writes patch A only).
   - `verify_changes`: `{ state: "ok"|"failed", dirty, paths, diff_path }`. If
     `dirty: true`, outcome is `VERIFY_DIRTY` and `apply` refuses by default.
   - `ignored`: changed files matched by `.gitignore` / `.git/info/exclude` (never applied;
     outside a Git repository, e.g. `--dir` on a non-Git folder, `.gitignore` rules are
     not evaluated and all changed files are included in the patch).
   - `flagged`: tool-config paths (`package.json`, `.github/`, `.pi/`, `.opencode/`,
     `opencode.json*`, `.envrc`, `.vscode/`, `.claude/`, `.codex/`, `.gemini/`,
     `.agents/`, `.mcp.json`, `.husky/`, `.lefthook*`, `.npmrc`, `CLAUDE.md`,
     `AGENTS.md`, `GEMINI.md`, `.cursor*`, `.yarnrc*`, `.pnpmfile.*`, `.cargo/config*`,
     `rust-toolchain*`, `bunfig.toml`, `mise*`, `.devcontainer*`, etc.), escaping or
     `.git*` symlink targets, and binary files.
   - `excluded`: paths not copied/captured (`.git`, nested repos, special files, pre-existing `nlink > 1`).

   ```bash
   cat <patch>
   jq '.outcome, .verdict, .changed_files, .flagged, .ignored, .verify_changes' "$(dirname <patch>)/result.json"
   ```

3. Apply or clean up:

   ```bash
   ds-worker apply <run>
   ds-worker apply <run> --allow-flagged
   ds-worker apply <run> --allow-verify-dirty   # applies patch A only (never verify.patch)
   ds-worker gc --older-than 7d --dry-run
   ```

   `apply` succeeds only when `schema_version === 2`, `role === "worker"`,
   `execution === "completed"`, `verdict === "DONE"`, `sweep_ok === true`, patch A is
   intact, every target file's base hash still matches the original workspace (otherwise
   `apply` refuses with exit `2` on concurrent edits), and `verify_changes` is consistent
   (`CLEAN_RESULT` or `VERIFY_DIRTY` with `--allow-verify-dirty`). Non-`DONE` verdicts,
   `sweep_ok: false` (surviving child process could not be terminated), and failed or
   timed-out runs have no override.

   `gc` defaults to `--dry-run` and preserves `active`, `applying`, `partial`, unknown
   runs, and unapplied `CLEAN_RESULT`/`VERIFY_DIRTY` runs unless `--include-unapplied`.

## Exit codes

- `0` — completed (`CLEAN_RESULT` or `VERIFY_DIRTY`). Note: `VERIFY_DIRTY` exits `0` while `apply` refuses it by default (exit `2`) unless `--allow-verify-dirty` is passed — automation should inspect `result.json` for `.outcome == "CLEAN_RESULT"` and `.verdict == "DONE"` rather than relying solely on exit code `0`.
- `1` — failed (`FAILED`, `MODEL_PROTOCOL_ERROR`, `TOKEN_BUDGET_EXCEEDED`, `sweep_ok: false`, capture A/B failure, HTTP error).
- `2` — refused / not started (bad args, `--api-key` on argv, `--session`/`--continue`/`--raw`, legacy v2 keys without v3 endpoint, missing `--file` on `critic`, missing/exceeded `DS_CONTEXT_WINDOW`, unsafe path/`~/.pi` overlap, apply refusal).
- `3` — `SANDBOX_NOT_APPLIED` (macOS Seatbelt or Linux bwrap refused, e.g. nested sandbox or missing/unavailable bwrap). Run outside any outer sandbox. Disabling `DS_WORKER_SANDBOX` is allowed only in `~/.config/ds-worker/config` (refused in env/CLI/redirected configs) and removes every boundary.
- `4` — `FINAL_ARTIFACT_MISSING` (missing/duplicate `### STATUS` on `worker`, line-1 `VERDICT:` mismatch on `critic`, missing headings, empty `direct` reply).
- `5` — `VERIFY_FAILED` (`--verify` exited non-zero).
- `6` — non-passing verdict with `--fail-on-verdict` (`worker !== DONE` or `critic !== PASS`).
- `7` — `STILL_RUNNING` (`ds-worker wait --timeout <sec>` elapsed while a detached run is still active).
- `124` — `IDLE_TIMEOUT` or `MAX_RUNTIME`. Do not blindly re-run a writing task.
- `130` — `INTERRUPTED` (cancelled).

See [references/worker-copy.md](references/worker-copy.md) for isolation, capture, `apply`,
and Seatbelt / bwrap sandbox details.

If a worker fails the same task twice, stop delegating and do it yourself.
