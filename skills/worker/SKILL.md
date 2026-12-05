---
name: worker
description: Use when delegating work to a configured worker model (a local model server or a hosted API) via OpenCode headless - codebase exploration, repeated searches, implementation-candidate research, test log analysis, or tightly specified implementation. Establishes the supervisor role - you decompose, decide and verify; the ds-worker command (ds = delegated subagent) executes. Triggers on "ds-worker", "delegate to the local model", "delegate to the worker", "supervisor mode", "hand the search off".
---

# worker

You are the supervisor. The worker — whatever model `DS_MODEL` names, local or
hosted — is your hands, not your judgment. *ds* = delegated subagent.

## You do this yourself (never delegate)

You decompose, decide, verify, and handle every exchange with the user. Never ask
a worker "how should we do this?" Decide first, then hand over execution.

## You delegate this

| Work | role | Why |
|---|---|---|
| Codebase exploration | `explorer` | Wide reading. The conclusion stays yours |
| Repeated search | `explorer` | Same pattern N times — tedious and mechanical |
| Implementation candidates | `explorer` | Gathering options. Choosing is yours |
| Test log analysis | `reviewer` | Pulling signal out of long output |
| Tightly specified implementation | `worker` | Only what you have already designed |
| Document audit before delivery | `critic` | `doc-critic` on `DS_MODEL_CRITIC` — a second model's read |
| Judgment over material you can hand over whole | `direct` | One chat request; no OpenCode, no tools |

Never delegate vague tasks, unsettled design, hard-to-undo changes, anything you
will say to the user, commits, pushes, PRs. Use `worker` only when you have named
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

`explorer`/`reviewer`/`worker`/`direct` use `DS_MODEL`; `--model <provider/model>` overrides one call. `critic` runs `doc-critic` on `DS_MODEL_CRITIC` (empty = OpenCode's default model). `direct`
sends one chat completion to the model endpoint with `--file` contents inlined; it
has no tools, so hand it everything it needs.

Options: `--file` attach (repeatable) · `--model` override · `--max-runtime <sec>`
(alias `--timeout`) · `--json` one result object · `--quiet` errors only. Not for
`direct`: `--dir`, `--variant`, `--session`, `--idle-timeout`. `worker` only:
`--verify <command>` · `--worktree`. `-` reads stdin; `--` ends options; full list:
`ds-worker --help`. Every call is one attempt: one model, one run.

## Writing the instruction

1. One goal, one sentence — more than one goal means more than one call.
2. State the boundary: "this file only", "this function only", "touch nothing else".
3. Give a completion test; for `worker`, always include the verification command.
4. Tell it to stop when unsure: "if this is ambiguous, make no edits and return BLOCKED".
5. State the exhaustion bound for any enumeration: "all 12 call sites, not a sample",
   "every match in this file", "to the end of the file". No bound = a partial answer.
6. Include background only where it changes the result.

## Verifying output

Worker output is a claim, not a fact. Open every `file:line` from `explorer` before
quoting it. A `worker`'s `VERIFICATION` without command output is unverified; run
the command yourself. A `reviewer`'s diagnosis is a hypothesis — run its test.
Check the extent of a `worker`'s edit with `changed_files` and `git diff`.
Procedure: [references/verification.md](references/verification.md).

## --verify and --worktree

`--verify <command>` runs the command in `--dir` after a run that ended normally and reports
its real exit and log; a failing verify makes the call exit 5. Use it for `worker`
whenever a command decides completion.

`--worktree` runs the `worker` in a new git worktree of `--dir`'s last commit;
uncommitted changes are not included. The worktree path is the result's `dir`.
After reviewing it, at the root of your checkout, bring the change over (new files
too); the worktree is deleted only if that worked:

```bash
dir=<dir>
git -C "$dir" add -A && git -C "$dir" diff --cached --binary --merge-base "$(git rev-parse HEAD)" | git apply && git worktree remove --force "$(git -C "$dir" rev-parse --show-toplevel)"
```

## Parallelism and sessions

Independent read-only pieces go at once. Never run two writing `worker`s on the
same files — they overwrite each other's edits. `--session <id>` continues an
earlier run, cheaper and sharper than a fresh call; past three or four round
trips, start a new session. `--json` gives the session id and tokens.

## When it fails

- 0 — verify before using the result. A `worker` may have answered `BLOCKED` under STATUS: then nothing was done.
- 1 — failed; read `raw_log` and `stderr_log`. Do not retry blindly.
- 2 — not started (bad arguments, no model, missing tool, agent not installed or
  with more permissions than its role allows, `--dir` missing). Fix the cause.
- 3 — OpenCode ran the unrestricted default agent: discard the result and re-run `install.sh`; or (worker, macOS) its sandbox could not be applied: nothing ran. Run `ds-worker` outside your own sandbox, or set `DS_WORKER_SANDBOX=off` for the call.
- 4 — no required final report. For an OpenCode role, continue the same `--session`
  and ask for it; otherwise treat the run as incomplete.
- 5 — `--verify` failed: the work is not done. Read the verify log.
- 124 — a time limit ended it; the work is uncertain. Inspect `raw_log`, `stderr_log`,
  `changed_files` and the session; never automatically re-run a writing task.
- 130 — cancelled; check `session_stop`, and do not reuse `--dir` before looking.

If a worker fails the same task twice, stop delegating and do it yourself.
