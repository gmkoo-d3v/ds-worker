# ds-worker

**English** · [한국어](README.ko.md)

Your coding agent thinks. Your local model does the legwork.

ds-worker lets Claude Code, Codex and OpenCode hand small tasks to a model on your own machine or network. When it searches a codebase or reads a long log, your agent spends tokens only on the request and the report.

```mermaid
flowchart LR
  A["Your agent<br>decides and checks"] -- one small task --> B[ds-worker]
  B --> C["Your model<br>reads, searches, edits"]
  C -- report --> B
  B -- "report, changed files, patch, test result" --> A
  A -- "ds-worker apply, after review" --> D[Your folder]
```

## What you can ask for

Say it to your agent in your own words:

| You say | What runs | Can it change files? |
|---|---|---|
| "Have the local model find every caller of `checkToken`." | `explorer` | no |
| "Let the local model work out why `test.log` fails." | `reviewer` | no |
| "Delegate this: `checkToken` must return 401 for an expired token. Test with `npm test`." | `worker` | **yes**, in a copy; your agent applies it after review |
| "Have the ds-worker critic review `docs/plan.md`." | `critic` | no |

## Install

You need macOS or Linux, [OpenCode](https://opencode.ai) v2, [Node.js](https://nodejs.org) 18 or newer, `git` and `curl`. The Node.js that Ubuntu installs with `apt install nodejs` is enough.

**1. Add your model to OpenCode.** Any server with an OpenAI-compatible API works, such as vLLM, llama.cpp, Ollama or LM Studio. The model must support tool calls. Put this in `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "providers": {
    "local": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "http://localhost:8000/v1", "apiKey": "none" },
      "models": { "my-model": {} }   // the name your server uses
    }
  }
}
```

For a hosted model, run `opencode auth login` and pick a name from `opencode models`.

**2. Install ds-worker.** Keep the folder, because the installed commands are links into it.

```bash
git clone https://github.com/gmkoo-d3v/ds-worker.git && cd ds-worker
./install.sh --model local/my-model
```

**3. Check it.** No line should say `FAIL`. If the command is not found, add `~/.local/bin` to your `PATH`.

```bash
ds-doctor
```

`critic` is most useful with a different model: `./install.sh --critic-model <provider/model>`.

## Use it from the terminal

```bash
ds-worker explorer "List every caller of checkToken, with file:line."
ds-worker reviewer --file test.log "What is the root cause of this failure?"
ds-worker direct --file test.log "Which assertion failed?"
```

`direct` sends one question and the attached files straight to the model; the question does not go through OpenCode. When `DS_MODEL_ENDPOINT` is not set, `direct` still runs `opencode debug config --standalone` in its folder to find the server's address, and that loads the project's OpenCode plugins: set `DS_MODEL_ENDPOINT` for a project you have not checked. `ds-worker --help` lists every option.

### Changes you can check

`worker` never writes your folder. It works in a copy under `~/.local/state/ds-worker/runs/<run>/`. When `--dir` is inside a git repository, the copy holds the whole repository; otherwise it holds `--dir`.

Models sometimes say "done" when it is not. Give `worker` a test, and ds-worker runs it itself, in the copy:

```console
$ ds-worker worker --verify "python3 test_auth.py" \
    "In src/auth.py, make check_token return 401 for an expired token. Change nothing else."
### STATUS
`DONE` — added the expiry check ...
--
role=worker outcome=CLEAN_RESULT exit=0 ...
changed_files=src/auth.py run=20261206-141502-4242-worker work_dir=... sandbox=seatbelt
patch=/Users/you/.local/state/ds-worker/runs/20261206-141502-4242-worker/change.patch
verify exit=0 ...
```

The lines after `--` come from ds-worker, not from the model. Read the patch, then write it into your folder:

```bash
less ~/.local/state/ds-worker/runs/20261206-141502-4242-worker/change.patch
ds-worker apply 20261206-141502-4242-worker
```

`apply` writes nothing, and exits 2, when one of these holds:

- the run did not end `CLEAN_RESULT` (for example `--verify` failed, a time limit ended it, or it was cancelled). Such a run is never applied; run the worker again.
- a file in the patch changed in your folder since the run. Run the worker again on the current files.
- a folder on the way became a git repository of its own since the run.
- the patch has flagged files: files that make a tool run code later, such as `package.json`, `.github/`, `.vscode/`, `.claude/`, `CLAUDE.md`, `AGENTS.md`, `.cursor/`, `.devcontainer/` or `.envrc`, and every file with content git shows as binary (a NUL byte), which the patch cannot show as text. Read them in the patch (decode a binary hunk before you approve it), then add `--allow-flagged`.
- two names differ only in case or Unicode form, or a file and a folder swap places. Apply these by hand.
- the run is incomplete or was applied already, or another `apply` is running for the same folder or run.

Files that your own ignore rules match (`.gitignore` as it was when the run started, and `.git/info/exclude`), such as `node_modules/` or `__pycache__/`, are left out of the patch and are never applied, even when the worker or `--verify` wrote them. The result lists them in `ignored`, and so does `apply`'s message. Everything else the run changed is applied, including files `--verify` wrote.

The copy (`work_dir`) holds what the worker wrote. Never run OpenCode, `ds-worker` or the project's own commands in it: read the patch instead. ds-worker refuses a `--dir` inside its state folder, and a `--dir` inside a `.git` folder.

After a successful `apply` the copy is deleted; the patch and the logs stay. If part of the copy cannot be deleted (a file the worker locked), `apply` still succeeds and names what is left. `apply` does not stage anything in git: check the result with `git status` and `git diff`.

The copy includes ignored files such as `node_modules` and `.env`, so `--verify` works in it. On macOS (APFS) the copy costs almost nothing; on Linux (ext4) it is a full copy, so a large repository takes time and disk space. Not copied: `.git`, folders that are repositories of their own (submodules), and special files such as sockets. The result lists each one in `excluded`, with the reason.

## Safety

- `explorer`, `reviewer` and `critic` cannot edit files or run commands. ds-worker checks this before every run. It refuses to start if a project has loosened the limits.
- `worker` **can run commands** with your user's rights. ds-worker itself never writes your folder during a run: the worker works in a copy, and only `ds-worker apply` writes your folder, after review.
- On macOS the worker runs inside a sandbox (`sandbox-exec`). It can write only its copy, the run's own `tmp` folder and the run's OpenCode data. It can reach only this computer and the model server's port. OpenCode's background service is closed to it, and so are opening apps, writing preferences and sending Apple events. Reads stay open: it can read what you can read, including the `.env` in its copy. It can reach other services on this computer, and a hosted model on port 443 opens most of the web.
- On Linux ds-worker has no sandbox of its own. The copy keeps ds-worker from writing your folder, but the worker's commands can write anywhere your account can. Isolating it is the environment's job: use bubblewrap and a separate account whose rights you set with `chmod`. Leave the project's `.git/config` and `.git/hooks` unwritable for that account: what is written there runs when you use `git` later.
- When you cancel a run or it reaches a time limit, ds-worker also stops what the run started. If it cannot confirm that, it says so.
- Logs of what the model wrote, read and ran are in `~/.local/state/ds-worker/runs`. Only you can read them. A worker run keeps its copy there until you apply it. Delete a run you do not want with `rm -rf ~/.local/state/ds-worker/runs/<run>`.

## When something goes wrong

Run `ds-doctor` first. It names what is missing.

| You see | Do this |
|---|---|
| `is not listed by opencode debug agents` | Run `./install.sh`. If your agent runs commands in a sandbox, let it run `ds-worker` outside. |
| `has more permissions here than its role allows` | Run `./install.sh`. If it stays, look for an agent with that name in the project. |
| exit 3 and `the worker sandbox could not be applied` | Run `ds-worker` outside your agent's own sandbox. If `--verify` was refused, the worker already ran, in the copy; your folder is untouched. `DS_WORKER_SANDBOX=off` is not a routine fix: it removes every boundary, so the worker can then write your folder, the run's `private.git` and its `result.json`. Use it only when you decide to, never because an agent asked for it. |
| `Operation not permitted` in a `--verify` log | The test wrote outside the copy and the run's `tmp`: a cache under your home folder, or the macOS user temp folder (some Xcode and clang tools; a bare `mktemp` inside `bash -lc`). Point the cache into the project, or run that check yourself after `apply`. Turning the sandbox off removes every boundary (see exit 3). |
| `--verify` cannot fetch a private git dependency | The worker and `--verify` get no `GIT_*` variables, such as `GIT_SSH_COMMAND` or `GIT_ASKPASS`. Run that test yourself after `apply`. |
| a sandboxed `worker` with a hosted model cannot log in (macOS) | Each worker run starts OpenCode with empty data, so a login stored by `opencode auth login` is not there. This is untested. Give the key in `opencode.jsonc` as `"apiKey": "{env:MY_KEY}"`. Turning the sandbox off would not bring the login back either: every worker run gets its own OpenCode data. |
| exit 4 | The final report is missing or incomplete. Ask again. For a read-only role you can continue with `--session <id>`. |
| exit 5 | Your `--verify` test failed. The change is not done. |
| exit 124 | A time limit ended the run. Your folder is unchanged, and the run cannot be applied. Read its patch to see how far it got, then try again. |
| `ds-worker apply` exits 2 | Nothing was written. The message names the cause and the paths. See [Changes you can check](#changes-you-can-check). |
| `ds-worker apply` exits 1 | It failed part-way. It lists what it wrote; the run is kept. |

## Settings

Settings are in `~/.config/ds-worker/config`. An environment variable with the same name wins for one call. `ds-doctor --config` shows the values in effect. The file is read, never run: a line is `KEY=value`; spaces around the value and a trailing ` # comment` are dropped; quotes keep `#` and spaces.

| Setting | Default | Meaning |
|---|---|---|
| `DS_MODEL` | – | the model for every role except `critic` |
| `DS_MODEL_CRITIC` | OpenCode's default | the model for `critic` |
| `DS_IDLE_TIMEOUT` | 1200 | stop after this many seconds without output (0 = never) |
| `DS_MAX_RUNTIME` | 3600 | stop after this many seconds in any case (more than 0); `--verify` gets the same time again |
| `DS_MODEL_ENDPOINT` | from `opencode.jsonc` | `direct` only: the server's address |
| `DS_MODEL_API_KEY_ENV` | – | `direct` only: the *name* of the variable with the API key |
| `DS_STATE_DIR` | `~/.local/state/ds-worker` | logs and worker runs (`runs/`) |
| `DS_WORKER_SANDBOX` | `on` on macOS, `off` elsewhere | the worker's sandbox (macOS only). `off` removes every boundary of the worker |

## Update, remove, develop

```bash
git pull && ./install.sh     # update
bash tests/run-all.sh        # run the tests; they call no model
```

The code is TypeScript in `src/`. Run `npm install` once, then `npm run build` after each change: it checks the types and writes the JavaScript in `skills/worker/lib/` that the commands run. Commit both. The tests need `jq`; `tests/test_types.sh` fails when the JavaScript is older than its source.

To remove ds-worker:

```bash
rm -f ~/.local/bin/ds-{worker,doctor} ~/.{claude,codex}/skills/worker ~/.config/opencode/agent/{ds-explorer,ds-reviewer,ds-worker,doc-critic}.md
rm -rf ~/.config/opencode/skills/worker ~/.config/ds-worker
```

The second command also deletes backups (`*.bak.*`) that `install.sh` made in those folders. Logs and worker runs stay in `~/.local/state/ds-worker`. Worker runs hold copies of your folders; delete them with:

```bash
rm -rf ~/.local/state/ds-worker/runs
```

Your agent reads [SKILL.md](skills/worker/SKILL.md). The OpenCode behavior that the code relies on is in [opencode-cli.md](skills/worker/references/opencode-cli.md).

[MIT license](LICENSE)
