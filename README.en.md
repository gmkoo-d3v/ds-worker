# ds-worker

**English** · [한국어](README.md)

ds-worker lets your coding agent hand small tasks to a model you run yourself.

Claude Code, Codex and OpenCode can call it. Your model reads the code, searches it and makes small changes. Your agent reads the request it wrote and the report it gets back, not every file the model opened.

```mermaid
flowchart LR
  A["Your agent<br>decides and checks"] -- one small task --> B[ds-worker]
  B --> C["Your model in OpenCode<br>reads, searches, edits"]
  C -- report --> B
  B -- "report, outcome, patch, test result" --> A
  A -- "ds-worker apply, after review" --> D[Your folder]
```

## How it works

1. Your agent calls `ds-worker` with a role and one task.
2. ds-worker runs the task in OpenCode, with an agent that has only the rights of that role. `direct` skips OpenCode and sends one request to the model server.
3. Every OpenCode role asks the model to end with a report in a fixed form, and ds-worker checks it: the headings, or for `critic` one `VERDICT:` line. ds-worker adds what it recorded itself, such as the outcome, the patch and the test's exit code.
4. A `worker` edits a copy of your folder. ds-worker writes the change into your folder only when your agent runs `ds-worker apply` after reading the patch.

The worker's commands run with your rights. On macOS a sandbox keeps them from writing outside the copy and the run's own folders. They can still read your files. On Linux you must isolate them yourself. See [Safety](#safety).

| Role | What it does | Can it change files? |
|---|---|---|
| `explorer` | maps code, repeats a search, gathers candidates | no |
| `reviewer` | diagnoses a log, a stack trace or a diff | no |
| `worker` | makes one tightly specified change and runs commands | yes, in a copy |
| `critic` | audits a document, with the model in `DS_MODEL_CRITIC` | no |
| `direct` | sends one question and the attached files to the model server, with no OpenCode and no tools | no |

Tell your agent what to hand off, in your own words:

| You say | What runs |
|---|---|
| "Have the local model find every caller of `checkToken`." | `explorer` |
| "Let the local model work out why `test.log` fails." | `reviewer` |
| "Delegate this: `checkToken` must return 401 for an expired token. Test with `npm test`." | `worker` |
| "Have the ds-worker critic review `docs/plan.md`." | `critic` |

## Install

You need:

- macOS or Linux only. Windows is not supported.
- [OpenCode](https://opencode.ai) v2. ds-worker is tested with v2.4.5.
- [Node.js](https://nodejs.org) 18 or newer. Check with `node --version`. Ubuntu 22.04 ships Node.js 12, which is too old.
- `git` and `curl`.
- A model served with an OpenAI-compatible API, such as vLLM, llama.cpp, Ollama or LM Studio. For every role except `direct`, the model must support tool calls.

### 1. Add your model to OpenCode

Put your server in `~/.config/opencode/opencode.jsonc`. Replace the address and the model name with your own:

```jsonc
{
  "providers": {
    "local": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "http://localhost:8000/v1", "apiKey": "none" },
      "models": { "my-model": {} }
    }
  }
}
```

Run `opencode models`. It should list `local/my-model`.

ds-worker is built and tested for a model you serve yourself. The read-only roles use your existing OpenCode login, so a hosted model that you add with `opencode auth login` works for them. A `worker` starts OpenCode with empty data of its own, so it does not see that login. See [When something goes wrong](#when-something-goes-wrong).

### 2. Install ds-worker

Keep the cloned folder. The installed commands are links into it.

```bash
git clone https://github.com/gmkoo-d3v/ds-worker.git && cd ds-worker
./install.sh --model local/my-model
```

`install.sh` does this:

- It links `ds-worker` and `ds-doctor` into `~/.local/bin`.
- It links the `worker` skill for Claude Code (`~/.claude/skills/worker`) and Codex (`~/.codex/skills/worker`). A real folder already at one of those paths is kept, and `install.sh` says so.
- It copies the four role agents into `~/.config/opencode/agent/`, and `SKILL.md` with its references into `~/.config/opencode/skills/worker/`, because OpenCode ignores linked agents.
- It writes the `--model` and `--critic-model` you give into `~/.config/ds-worker/config`, and keeps the values you do not give. When that file does not exist yet, it creates it from `skills/worker/config.example` first. Without `--model`, set `DS_MODEL` in that file yourself.

Before it replaces a regular file at a command, skill or agent path that ds-worker never shipped, `install.sh` saves that file as `<name>.bak.<random>` beside it. `install.sh` exits 2 without changing anything on an unknown option or a Node.js older than 18.

`~/.config` here means `$XDG_CONFIG_HOME` when that is set.

To give `critic` its own model, add `--critic-model <provider/model>`.

### 3. Check the installation

```bash
ds-doctor
```

It exits 0 when every check passes and 1 when one fails. A line that starts with `FAIL` names what to fix. Lines that start with `--` are notes. If the shell cannot find `ds-doctor`, add `~/.local/bin` to your `PATH`. `ds-doctor --config` prints the settings file's path, each value in effect with where it comes from, and any `DS_*` line it no longer uses, then exits without running checks.

## Use it

Your agent reads the skill and calls ds-worker by itself. You can also call it from a terminal. These examples assume a project that has a `test.log`:

```bash
ds-worker explorer "List every caller of checkToken, with file:line."
ds-worker reviewer --file test.log "What is the root cause of this failure?"
ds-worker direct --file test.log "Which assertion failed?"
```

The OpenCode roles work in the current folder. To work in another folder, add `--dir <path>`. `direct` takes no `--dir`, so change to the folder first. To read the prompt from standard input, give `-` instead of the prompt. `--` ends the options: what follows is the prompt.

The report goes to standard output. ds-worker's summary goes to standard error, after a line `--`. For scripts, use `--json --quiet` and read the named fields.

ds-worker refuses a `--dir` inside its state folder, because a worker wrote the files there. It also refuses a `--dir` inside a `.git` folder, and a `--dir` whose `..` leads somewhere else through a link. `direct` refuses to run in such a folder for the same reasons.

### Options

`ds-worker --help` prints the same list.

| Option | Roles | Meaning |
|---|---|---|
| `--file <path>` | all | attach a file; repeat it for more. `direct` refuses a file that looks binary. |
| `--model <provider/model>` | all | use this model for this call instead of the setting |
| `--max-runtime <sec>` | all | give the model run up after this long (default `DS_MAX_RUNTIME`); `--verify` gets its own limit of the same length |
| `--json` | all | print the result as one JSON object |
| `--quiet` | all | hide the start notice, progress messages and the summary; errors and cleanup warnings still show |
| `--progress-interval <sec>` | all | say that it is still running this often (default 300, `0` = never) |
| `--dir <path>` | all but `direct` | where the agent works (default: the current folder); a `worker` works in a copy of it |
| `--variant <name>` | all but `direct` | the provider's reasoning effort, such as `high` or `max`; for `critic` only when `DS_MODEL_CRITIC` or `--model` names a model |
| `--idle-timeout <sec>` | all but `direct` | give the run up after this long without new standard output from OpenCode (default `DS_IDLE_TIMEOUT`) |
| `--raw` | all but `direct` | print OpenCode's raw event stream |
| `--session <id>`, `--continue` | `explorer`, `reviewer`, `critic` | continue an earlier session, or the last one |
| `--verify <command>` | `worker` | after OpenCode ends without an error, run this test in the copy and report its real result |

### OpenCode loads the project's plugins

Every OpenCode role loads the OpenCode configuration and plugins of the project it runs in. A worker on macOS reads that configuration in your original folder before its sandbox starts. Run ds-worker only in a project whose OpenCode files you trust. `ds-doctor` runs OpenCode in the current folder too, so run it from a folder you trust.

`direct` needs the address of the model server. When `DS_MODEL_ENDPOINT` is not set, `direct` asks OpenCode for it, and that loads the project's plugins as well. Before you run `direct` in a project you have not checked, set `DS_MODEL_ENDPOINT`.

## Make a change with worker

### 1. Run the worker with a test

Give `worker` a test with `--verify`. When the model finishes without an error, ds-worker runs the test itself, in the copy. This example assumes a project with `src/auth.py` and `test_auth.py`:

```console
$ ds-worker worker --verify "python3 test_auth.py" \
    "In src/auth.py, make check_token return 401 for an expired token. Change nothing else."
### STATUS
DONE. Added the expiry check to check_token.
...
--
role=worker outcome=CLEAN_RESULT exit=0 model=local/my-model session=ses_... tools=6 raw_log=...
changed_files=src/auth.py run=20261206-141502-4242-worker work_dir=... sandbox=seatbelt
patch=/Users/you/.local/state/ds-worker/runs/20261206-141502-4242-worker/change.patch
verify exit=0 log=...
```

`outcome=CLEAN_RESULT` means OpenCode ended without an error, the report has every heading, the change was recorded and, if you gave `--verify`, the test exited 0. It does not mean the task is done. Read the `STATUS` line too. A worker can end `CLEAN_RESULT` with `PARTIAL` or `BLOCKED`.

The worker can edit the test as well as the code. Choose the test command yourself, and check the patch for changes to the test and its inputs.

The worker works in a copy under `~/.local/state/ds-worker/runs/<run>/work`. When `--dir` is inside a git repository, the copy holds the whole repository, with a throwaway `.git` of its own. Otherwise the copy holds `--dir`. ds-worker refuses to copy `/`, your home folder or a folder above it.

The copy includes ignored files such as `node_modules` and `.env`, so the test can run in it. ds-worker makes two copies, the starting state and the worker's copy. On macOS (APFS) the copies usually cost almost no disk space at first. On Linux (ext4) each one is a full copy, so a large repository takes time and space.

These are not copied:

- the repository's `.git` folder
- a folder that is a repository of its own, such as a submodule
- the ds-worker state folder
- sockets, FIFOs and devices
- on Linux, a name that is not valid UTF-8

The `excluded` field of the result lists each one, with the reason. Read it with `--json`, or in the run's `result.json`.

### 2. Read the patch

The summary prints the run name and the path of its patch. Open the patch that your run printed:

```bash
less ~/.local/state/ds-worker/runs/20261206-141502-4242-worker/change.patch
```

Read the patch, not the copy. The worker controlled what is in the copy (`work_dir`). Never run OpenCode, `ds-worker` or the project's own commands there.

Read the whole patch. The summary also marks two kinds of files:

- `flagged=` marks files that need extra care. ds-worker flags them by name or symlink target, because files with these names (`package.json`, `.github/`, `.vscode/`, `.idea/`, `.claude/`, `.codex/`, `.gemini/`, `.agents/`, `CLAUDE.md`, `AGENTS.md`, `AGENTS.override.md`, `GEMINI.md`, `.cursor/`, `.cursorrules`, `.devcontainer/`, `.devcontainer.json`, `.envrc`, `.npmrc`, `opencode.json`, `opencode.jsonc`, `.yarn/plugins/`, `.cargo/config.toml`, `lefthook*`, `mise*`, etc.) can make a tool run code later. Symlinks pointing outside the root and every written file that git treats as binary are flagged too, because the patch cannot show a binary file as text. Decode a binary file before you approve it. The list is not complete. An ordinary script can run code as well.
- `ignored (not in the patch, not applied)=` marks files that your ignore rules match, such as `node_modules/` or `__pycache__/`. This happens only when `--dir` is inside a git repository. ds-worker uses the `.gitignore` files as they were when the run started, and `.git/info/exclude`, not your global excludes file. Ignored files are never applied.

Files that the test wrote are part of the patch, unless they are ignored. They are applied with the rest.

### 3. Apply it

Pass the run name that your run printed, or the path of the run's folder:

```bash
ds-worker apply 20261206-141502-4242-worker
```

`apply` writes the change into the folder the run copied, and exits 0. It takes the bytes from the run's own record, and checks them against the patch. It prints what it wrote and which ignored files it left out. Then it deletes the copies. The patch, the logs and the run's record stay. If part of a copy cannot be deleted, `apply` still exits 0 and names what is left.

`apply` does not stage anything in git. Inside a repository, check the result with `git status` and `git diff`. `git diff` does not show new files, so open those yourself.

`--allow-flagged` lets `apply` write flagged files. It does not override any other check. Read every flagged file in the patch before you add it.

`apply` refuses with exit 2 and changes none of your files in these cases. The message names the reason, and the paths when there are any.

| Reason | What to do |
|---|---|
| The run did not end `CLEAN_RESULT`. For example, the test failed, a time limit ended it, or the report was incomplete. | Read the outcome, then run the worker again. Such a run is never applied. |
| A file in the patch changed in your folder after the run. | Run the worker again on the current files. |
| A folder on the way became a link, a file or a git repository of its own after the run. | Check that folder, then run the worker again. |
| The patch has flagged files. | Read them, then add `--allow-flagged`. |
| Two names differ only in case or Unicode form, or a file and a folder swap places. | Apply these by hand. |
| A path is unsafe, such as a path in `.git`, or the patch, the record or the file list fails an integrity check. | Delete the run, and run the worker again. |
| The run is incomplete or was applied already. | Run the worker again. |
| Another `apply` is running for the same folder or the same run. | Wait for it to finish. |

If `apply` exits 1, it failed part-way. It lists what it wrote, and it keeps the run.

## Safety

Read this section before you give `worker` real work.

**Read-only roles.** The shipped agents of `explorer`, `reviewer` and `critic` cannot edit files or run commands. Before every OpenCode run, ds-worker checks the tools the role's agent may use. It refuses when the agent may edit, run commands or use a tool outside the role's list. If OpenCode still runs its unrestricted default agent, ds-worker exits 3. Discard that result, and check the project for changes.

**The worker runs commands with your rights.** ds-worker itself writes your folder only in `ds-worker apply`. Whether the worker's commands can reach your folder depends on the sandbox.

**macOS.** The worker and the `--verify` test run inside a sandbox (`sandbox-exec`):

- They can write only the worker's copy, the run's `tmp` and OpenCode folders, and a few devices such as `/dev/null`.
- They can connect only to this computer and to the model server's port, and look up host names. Any host on that port is reachable. If ds-worker cannot find the model server's address, the port is 443, which opens most of the web.
- Of the macOS services they can use only the one that looks up user names. They cannot reach OpenCode's background service, open apps, write preferences, send Apple events, use the clipboard, Shortcuts or the keychain, stop programs outside the sandbox, or use your terminal.
- They can read what you can read, including the `.env` in the copy, except terminal devices such as your other terminal tabs.

Keep the sandbox on. With it, the worker cannot write your folder or the run's record that `apply` trusts.

**Linux.** ds-worker has no sandbox of its own on Linux. The worker and the `--verify` test run as the account that runs ds-worker. They can write anywhere that account can, use the network and change the run's record. So `apply`'s checks hold only as far as that account is isolated. Run ds-worker in a container or under a separate account, with a copy of the project and its own `DS_STATE_DIR`. Give that environment no write access to your real folder, and only the network and the credentials the task needs. Read the patch it produces, then bring it to your real folder yourself, for example with `git apply`.

**Cancel and time limits.** When a step ends, whether by itself, by a time limit, by cancelling or by an error, ds-worker stops what it finds of the processes that step started and their children. Some can survive:

- a child that moved to a session of its own and could no longer be traced to the step when ds-worker looked;
- a process that ds-worker could not confirm stopped within two seconds of cleanup. ds-worker names it on standard error;
- any process, where ds-worker cannot list processes. It then says so.

ds-worker stops processes by number after listing them. If a process ends and the system gives its number to a new program in that moment, the new program can be stopped instead. ds-worker does not close this gap.

**Logs.** The logs of each run are in `~/.local/state/ds-worker/runs`. They hold what the model and OpenCode reported. Only your account can read them. Treat a whole run folder as sensitive. It can hold copies of your files, such as `.env`, until you delete it. To drop one run, delete its folder. Replace the run name in this example with yours, and check it before you run the command:

```bash
rm -rf ~/.local/state/ds-worker/runs/20261206-141502-4242-worker
```

## Exit codes

| Code | Outcome | Meaning |
|---|---|---|
| 0 | `CLEAN_RESULT` | The report has what its role requires. If you gave `--verify`, the test exited 0. |
| 1 | `FAILED` | OpenCode or the model server failed, or ds-worker could not record the change. |
| 2 | none | ds-worker refused the request before it started, for example a bad option or an unsafe `--dir`. |
| 3 | `UNRESTRICTED_AGENT` | OpenCode ran an agent with more rights than the role allows. Discard the result. |
| 3 | `SANDBOX_NOT_APPLIED` | The worker sandbox could not be applied. |
| 4 | `FINAL_ARTIFACT_MISSING` | The report is missing a heading or is invalid, OpenCode reported an error, or `direct` returned an HTTP 2xx error or incomplete reply (`length`, `content_filter`, empty/non-JSON). |
| 5 | `VERIFY_FAILED` | Your `--verify` test failed. The change is not done. |
| 124 | `IDLE_TIMEOUT` or `MAX_RUNTIME` | A time limit ended the run. |
| 130 | `INTERRUPTED` | The run was cancelled. |

A run that fails or is cancelled before it starts returns the exit code alone, with no outcome.

## When something goes wrong

Run `ds-doctor` first. It names what is missing. When a row says to run `./install.sh`, run it in the ds-worker folder you kept.

| You see | Do this |
|---|---|
| `is not listed by opencode debug agents` | Run `./install.sh`. If the message stays, run the same `ds-worker` command from your own terminal. If it works there, your coding agent's own sandbox stops OpenCode. |
| `has more permissions here than its role allows` | Run `./install.sh`. If the message stays, look for an agent with the same name in the project. |
| exit 3 with `SANDBOX_NOT_APPLIED` (macOS) | Read the message. Most often your agent's own sandbox is the cause, because macOS cannot start a sandbox inside another one. Run `ds-worker` outside it. If the refusal came at `--verify`, the worker has already run in the copy. Your folder is untouched. |
| `Operation not permitted` in a `--verify` log | The sandbox refused something the test did, often a write outside the copy, such as a cache in your home folder, or a macOS service, such as the keychain. `log show --last 10m --predicate 'eventMessage CONTAINS "ds-worker"'` names what was refused, apart from three refusals that every program causes at start. Point the cache into the project, or leave the test out. Then run the worker again. Run that test yourself after `apply`. |
| certificate errors in `--verify` (macOS), such as `SSL certificate problem: unable to get local issuer certificate` | The sandbox refuses macOS's own certificate services. Apple's `curl`, `git` and Xcode's `python3` then refuse some valid certificates; OpenCode and Node are not affected. Give `curl` or `git` a current certificate bundle inside the test command (`curl --cacert`, `GIT_SSL_CAINFO=...`; inherited `GIT_*` variables are removed), or run that test yourself after `apply`. |
| `--verify` cannot fetch a private git dependency | The worker and the test get no `GIT_*` variables, such as `GIT_SSH_COMMAND` or `GIT_ASKPASS`. Run the worker again without that test, and run the test yourself after `apply`. |
| a sandboxed `worker` with a hosted model cannot log in (macOS) | Each worker run starts OpenCode with empty data, so a login from `opencode auth login` is not there. This is untested. Give the key in `opencode.jsonc` as `"apiKey": "{env:MY_KEY}"`. The worker's commands and the test can read that variable too, so use a key made only for this. |
| exit 4 | Ask again. For `explorer`, `reviewer` or `critic` you can continue the session with `--session <id>`. |
| exit 5 | Read the test log named in `verify exit=`. Fix the task or the test, and run the worker again. |
| exit 124 | The run cannot be applied. If the result names a patch, read it to see how far the worker got. Then try again. |

`DS_WORKER_SANDBOX=off` turns the macOS sandbox off. It is not a routine fix. Without the sandbox the worker can write your folder and the run's record. Turn it off only when you decide to, never because an agent asked for it.

## Settings

Settings live in `~/.config/ds-worker/config`, one `KEY=value` per line. ds-worker reads the file and never runs it. Spaces around a value and a trailing ` # comment` are dropped. Quotes keep `#` and spaces.

An environment variable with the same name wins for one call, unless it is empty. An option such as `--model`, `--max-runtime` or `--idle-timeout` wins over both. `DS_CONFIG` names a different settings file. `ds-doctor --config` shows the values in effect and where each one comes from.

| Setting | Default | Meaning |
|---|---|---|
| `DS_MODEL` | none | the model for every role except `critic` |
| `DS_MODEL_CRITIC` | OpenCode's default model | the model for `critic` |
| `DS_IDLE_TIMEOUT` | `1200` | stop OpenCode after this many seconds without new output. `0` means never. `direct` and `--verify` have no idle limit. |
| `DS_MAX_RUNTIME` | `3600` | stop the model after this many seconds in any case. Must be more than 0. `--verify` gets its own limit of the same length. |
| `DS_MODEL_ENDPOINT` | read from OpenCode | the model server's address, for `direct` only |
| `DS_MODEL_API_KEY_ENV` | none | the *name* of the variable that holds the API key, for `direct` only |
| `DS_STATE_DIR` | `~/.local/state/ds-worker` (`$XDG_STATE_HOME/ds-worker` when that is set) | logs and worker runs |
| `DS_WORKER_SANDBOX` | `on` on macOS, `off` elsewhere | the worker sandbox, macOS only |

Copying the folder and recording the change are not counted in either time limit.

## Update, remove, develop

To update, run this in the ds-worker folder you kept:

```bash
git pull && ./install.sh
```

To remove ds-worker, first move any file or backup you want to keep out of the folders below. These are the default paths; if you set `XDG_CONFIG_HOME`, `XDG_STATE_HOME` or `DS_STATE_DIR`, use yours. Then run these in bash or zsh. The brace lists need one of them.

```bash
rm -f ~/.local/bin/ds-{worker,doctor} ~/.{claude,codex}/skills/worker ~/.config/opencode/agent/{ds-explorer,ds-reviewer,ds-worker,doc-critic}.md
rm -rf ~/.config/opencode/skills/worker ~/.config/ds-worker
```

The second command also deletes the backups that `install.sh` made inside those two folders. Backups made beside a command, a skill link or an agent (`*.bak.*` in `~/.local/bin`, `~/.claude/skills`, `~/.codex/skills` and `~/.config/opencode/agent`) stay. Delete them yourself when you no longer need them. Logs, worker runs and `apply` locks (`locks/`) stay in `~/.local/state/ds-worker`. Worker runs hold copies of your folders. Delete `runs` and `locks` when no `apply` is running (avoid deleting the whole state directory in case `DS_STATE_DIR` shares a folder with other files):

```bash
rm -rf ~/.local/state/ds-worker/runs ~/.local/state/ds-worker/locks
```

To develop:

- The code is TypeScript in `src/`. Run `npm install` once.
- After each change, run `npm run build`. It checks the types and writes the JavaScript in `skills/worker/lib/` that the commands run. Commit both.
- Run the tests with `bash tests/run-all.sh`. It runs the test files in parallel, except the two sandbox files, which run one after the other. They need `jq` and call no model. Without `npm install`, `shellcheck` or `opencode`, the tests that need them print `SKIP`. `tests/test_types.sh` builds the code again and fails when the result differs from the JavaScript in `skills/worker/lib/`.
- The unit and property tests are in `tests/unit/` (TypeScript, `node:test` and fast-check), run by `tests/test_unit.sh`. For more random cases in the candidate and round-trip property tests, set `DS_PROPERTY_RUNS=300`. A failing round-trip case prints a seed and a path. Replay it with `DS_PROPERTY_SEED` and `DS_PROPERTY_PATH`.
- `tests/test_tla.sh` model-checks the lock of `apply` (`models/`). It needs `java` and `tools/tla2tools.jar` from the [TLA+ releases](https://github.com/tlaplus/tlaplus/releases). Without them it prints `SKIP`. `DS_TLA_FULL=1` adds the 4-process run, which takes minutes.
- On macOS, run the tests outside any other sandbox. Otherwise the sandbox tests print `SKIP`.

Your agent reads [SKILL.md](skills/worker/SKILL.md). How the worker's copy, the record of the change and `apply` work is in [worker-copy.md](skills/worker/references/worker-copy.md). The OpenCode behavior that the code relies on is in [opencode-cli.md](skills/worker/references/opencode-cli.md). How to check what a role returns is in [verification.md](skills/worker/references/verification.md).

[MIT license](LICENSE)
