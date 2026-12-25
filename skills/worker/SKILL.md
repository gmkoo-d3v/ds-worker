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
· `--json` one result object · `--quiet` errors only · `--progress-interval <sec>`.
Not for `direct`: `--dir`, `--variant`, `--session`, `--continue`, `--raw`,
`--idle-timeout`. `worker` only: `--verify <command>`. Not for `worker`: `--session`,
`--continue`. `-` reads stdin; `--` ends options; full list: `ds-worker --help`.
Every call is one attempt: one model, one run. For `direct`, attached `--file` sizes
are capped at 4 MiB each and 8 MiB total.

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
Check the extent of a `worker`'s edit with `changed_files`, `flagged`, `ignored`,
`excluded` and the patch, before `ds-worker apply`. Never run OpenCode, `ds-worker` or
the project's commands in a run's `work_dir`: it holds what the worker wrote. Read the
patch instead.
Procedure: [references/verification.md](references/verification.md).

## The worker flow: run, review, apply

A `worker` never writes `--dir`. It works in a copy in
`$DS_STATE_DIR/runs/<run>/work/`: the whole repository when `--dir` is inside one,
otherwise `--dir`. Ignored files (`node_modules`, `.env`) are copied too.
`--verify <command>` runs in the copy after a run that ended normally; a failing
verify makes the call exit 5. Use `--verify` whenever a command decides completion.
The worker and `--verify` get no `GIT_*` variables (`GIT_SSH_COMMAND`, `GIT_ASKPASS`,
`GIT_AUTHOR_*`): a `--verify` that fetches private git dependencies can fail for that
reason; run it yourself after `apply`.

1. Run it with `--json`, so you see every field. Note `run` and `patch`:

   ```bash
   ds-worker worker --json --dir . --verify "npm test -- auth" "Make checkToken return 401 for an expired token. This function only."
   ```

   The same result, plus `target`, `prefix`, `base_tree` and `work_tree`, is kept in
   `result.json` next to the patch.

2. Review before anything reaches the user's folder:
   - `changed_files`: every file the patch carries, which is what `apply` writes.
     Files that `--verify` wrote are included and get applied too. Anything outside
     the scope you set means the run is not usable as it is.
   - `ignored`: changed files that the user's ignore rules match (`.gitignore` as
     the run found it, and `.git/info/exclude`), such as `node_modules/` or
     `__pycache__/`. They are not in the patch and are never applied. A source
     outside git has no ignore rules.
   - `flagged`: changed files that make a tool run code later (`package.json`,
     `.git*` such as `.github/` and `.gitattributes`, `.opencode/`, `opencode.json`,
     `opencode.jsonc`, `.envrc`, `.vscode/`, `.idea/`, `.claude/`, `.codex/`,
     `.gemini/`, `.agents/`, `.mcp.json`, `.husky/`, `.lefthook*`,
     `.pre-commit-config.yaml`, `.npmrc`, `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`,
     `AGENTS.override.md`, `GEMINI.md`, `.cursor/`, `.cursorrules`, `.yarnrc*`,
     `.yarn/plugins/`, `.yarn/releases/`, `.pnp.*`, `.pnpmfile.*`, `pnpmfile.js`,
     `pnpm-workspace.yaml`, `.cargo/config*`, `rust-toolchain*`, `bunfig.toml`,
     `mise*`, `.mise*`, `.config/mise*`, `.devcontainer*`, at any depth), escaping
     or `.git*` symlink targets, and every written file whose new content git shows as
     binary (a NUL byte): its hunk is a `GIT binary patch` you cannot read. Read each
     one in the patch; decode a binary hunk before you approve it.
   - `excluded`: what was not copied or not captured, with the reason (`.git`,
     nested repositories, special files). A change there is lost.
   - the patch, at the path in `patch`:

     ```bash
     cat <patch>
     jq '.changed_files, .flagged, .ignored, .excluded' "$(dirname <patch>)/result.json"
     ```

3. Apply it, from any folder:

   ```bash
   ds-worker apply <run>
   ds-worker apply <run> --allow-flagged
   ```

   Use `--allow-flagged` only after you have read every flagged file in the patch.

   Exit 0: applied; `base/` and `work/` are removed, the patch and logs stay. A
   `warning:` lists what could not be removed (a file the worker locked); the change
   is applied all the same. The message also lists the run's `ignored` files, which
   it did not write. Then run the verification command yourself in the user's
   folder. Exit 2: nothing was written; the message names the reason and the paths:
   - `the run ended <OUTCOME>; it is not applied`: only a `CLEAN_RESULT` run is
     applied. There is no override; re-run the worker.
   - `changed since the run`: the user's file differs from the one the worker started
     from. Re-run the worker on the current files; never copy over it.
   - `flagged paths, applied only with --allow-flagged`: read them, then decide.
   - `apply these by hand`: two names fold to the same name, or a file and a folder
     swap places. Make that change yourself.
   - `not complete`, `applied already`, `does not match the sha256`: the run's capture
     failed, it was applied, or its files changed. Do not force it; re-run.
   - `another apply is running for`: wait for it, then try again. The message names
     the lock; a lock whose process is gone is taken over by itself.
   - `now inside a repository of its own`: a folder on the way became a git
     repository after the run. Tell the user.
   - `unsafe paths`, `paths in .git`, `a folder on the way is now a link`,
     `no longer a folder at that path`: something is wrong with the run or the target.
     Stop and tell the user.

   Exit 1: it failed part-way. It prints what it wrote; the run is kept. Show the
   user that list.

`apply` writes into the folder the run copied: the repository's top folder, not only
`--dir`. It stages nothing in git. A run whose outcome is not `CLEAN_RESULT` (1, 3, 4,
5, 124, 130) is never applied.

## Parallelism and sessions

Independent read-only pieces go at once. Two `worker`s can run at once, each in its
own copy, but give them disjoint files: after the first `apply`, the second refuses
if its patch touches a path the first one changed. Default to a fresh call (new session
or new subagent) for every task. After a task completes, do not reuse its `--session` /
`--continue` (or OpenCode subagent `task_id`) for the next task — reusing local-model
sessions accumulates context, triggers compaction, and drops literal `file:line`
evidence. Use `--session <id>` only for a single same-task recovery when a read-only
role exits 4 (`FINAL_ARTIFACT_MISSING`) to emit the required report without re-reading.
A `worker` cannot continue a session: give a follow-up a fresh run with the full
instruction. `--json` gives the session id and tokens.

## When it fails

- 0 — verify before using the result. A `worker` may have answered `BLOCKED` under STATUS: then nothing was done.
- 1 — failed; read `raw_log`, `stderr_log` and `errors`. A `worker` whose capture
  failed (for example a file it left unreadable) is 1 too: its run cannot be applied.
  Do not retry blindly.
- 2 — not started (bad arguments, no model, missing tool, agent not installed or
  with more permissions than its role allows, `--dir` missing, `--dir` with `..`
  through a link, `--dir` inside `DS_STATE_DIR` (for `direct`: the current folder),
  `--dir` inside a `.git` folder). For `worker` also: `--session` or `--continue`;
  `--dir` is `/`, the home folder or above it, or its repository is the home folder;
  git fails in `--dir` for another reason than "not a git repository". Fix the cause.
- 3 — OpenCode ran the unrestricted default agent: discard the run, never apply it,
  and re-run `install.sh`. Or (worker, macOS) the sandbox could not be applied: when
  that happens before the run, nothing ran; when it hits `--verify`, the worker
  already ran, in the copy, and the user's folder is untouched. Run `ds-worker`
  outside your own sandbox. `DS_WORKER_SANDBOX=off` removes every boundary: the
  worker could then write the user's folder, `private.git` and `result.json`. Never
  set it on your own; ask the user first.
- 4 — no required final report, or the model/OpenCode reported an error alongside
  an HTTP 2xx or exit-0 run. For a read-only role, continue the same `--session` once
  to ask for the formatted report (do not reuse for a new task); otherwise treat the
  run as incomplete.
- 5 — `--verify` failed: the work is not done. Read the verify log.
- 124 — a time limit ended it; the work is uncertain. Inspect `raw_log`, `stderr_log`,
  `changed_files` and the patch; never automatically re-run a writing task.
- 130 — cancelled, also when the signal came during the agent check or the capture.
  The user's folder is untouched; a run cancelled before it started removes its run
  folder (what it cannot remove is printed).
- `Operation not permitted` in a sandboxed `--verify` log (macOS) — the command wrote
  outside the copy and the run's `tmp` (a cache in the home folder), or used a macOS
  service the sandbox refuses (the keychain, the clipboard; the sandbox allows only
  user-name lookups). `log show --last 10m --predicate 'eventMessage CONTAINS
  "ds-worker"'` names what was refused. Move the cache into the project (an
  environment variable or a flag of the tool), or run the check yourself after
  `apply`. Do not turn the sandbox off for it without asking the
  user (see 3).
- Certificate errors in a sandboxed `--verify` log (macOS; `unable to get local
  issuer certificate`, curl exit 60) — Apple's `curl`, git and Xcode's `python3` cannot
  reach macOS's certificate services in the sandbox. Give curl or git a current bundle
  inside the `--verify` command (`curl --cacert`, `GIT_SSL_CAINFO=...`; inherited
  `GIT_*` variables are removed), or run the check yourself after `apply`.

Why the worker works this way, and its known limits:
[references/worker-copy.md](references/worker-copy.md) (the copy, capture and
`apply`) and [references/opencode-cli.md](references/opencode-cli.md) (OpenCode and
the macOS sandbox).

If a worker fails the same task twice, stop delegating and do it yourself.
