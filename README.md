# ds-worker

**English** · [한국어](README.ko.md)

Your coding agent thinks. Your local model does the legwork.

ds-worker lets Claude Code, Codex and OpenCode hand small tasks to a model on your own machine or network. When it searches a codebase or reads a long log, your agent spends tokens only on the request and the report.

```mermaid
flowchart LR
  A["Your agent<br>decides and checks"] -- one small task --> B[ds-worker]
  B --> C["Your model<br>reads, searches, edits"]
  C -- report --> B
  B -- "report, changed files, test result" --> A
```

## What you can ask for

Say it to your agent in your own words:

| You say | What runs | Can it change files? |
|---|---|---|
| "Have the local model find every caller of `checkToken`." | `explorer` | no |
| "Let the local model work out why `test.log` fails." | `reviewer` | no |
| "Delegate this: `checkToken` must return 401 for an expired token. Test with `npm test`." | `worker` | **yes** |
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

`direct` sends one question and the attached files straight to the model, without OpenCode. `ds-worker --help` lists every option.

### Changes you can check

Models sometimes say "done" when it is not. Give `worker` a test, and ds-worker runs it itself:

```console
$ ds-worker worker --verify "python3 test_auth.py" \
    "In src/auth.py, make check_token return 401 for an expired token. Change nothing else."
### STATUS
`DONE` — added the expiry check ...
--
role=worker outcome=CLEAN_RESULT exit=0 ...
changed_files=src/auth.py ...
verify exit=0 ...
```

The lines after `--` come from ds-worker, not from the model.

To review a change before it reaches your files, add `--worktree`. The model then works in a separate copy of your last commit. If you like the result, run this in the top folder of your repository, with the `dir=` path that ds-worker printed:

```bash
dir=<the dir= path>
git -C "$dir" add -A && git -C "$dir" diff --cached --binary --merge-base "$(git rev-parse HEAD)" | git apply && git worktree remove --force "$(git -C "$dir" rev-parse --show-toplevel)"
```

## Safety

- `explorer`, `reviewer` and `critic` cannot edit files or run commands. ds-worker checks this before every run. It refuses to start if a project has loosened the limits.
- `worker` **can run commands** with your user's rights. On macOS it runs inside a sandbox (`sandbox-exec`): it can write only in its folder, the temporary folders and ds-worker's own OpenCode folder, and reach only this computer and the model server's port. Its repository's `.git` config and hooks stay closed, and so does OpenCode's background service. It can still read what you can read and reach other services on this computer, and a hosted model on port 443 opens most of the web. On Linux ds-worker has no sandbox of its own: isolate it as you would any agent, with bubblewrap and a separate account whose rights you set with `chmod`. Leave the project's `.git/config` and `.git/hooks` unwritable for that account: what is written there runs when you use `git` later.
- When you cancel a run or it reaches a time limit, ds-worker also stops what the run started. If it cannot confirm that, it says so.
- Logs of what the model wrote, read and ran are in `~/.local/state/ds-worker/runs`. Only you can read them.

## When something goes wrong

Run `ds-doctor` first. It names what is missing.

| You see | Do this |
|---|---|
| `is not listed by opencode debug agents` | Run `./install.sh`. If your agent runs commands in a sandbox, let it run `ds-worker` outside. |
| `has more permissions here than its role allows` | Run `./install.sh`. If it stays, look for an agent with that name in the project. |
| exit 3 and `the worker sandbox could not be applied` | Run `ds-worker` outside your agent's own sandbox, or set `DS_WORKER_SANDBOX=off` for that call. |
| `Operation not permitted` in a `--verify` log | The test wrote outside the folder, for example a cache under your home folder. Point the cache into the project, or set `DS_WORKER_SANDBOX=off` for that call. |
| exit 4 | The final report is missing or incomplete. Ask again, or continue with `--session <id>`. |
| exit 5 | Your `--verify` test failed. The change is not done. |
| exit 124 | A time limit ended the run. Look at the changed files before you try again. |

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
| `DS_STATE_DIR` | `~/.local/state/ds-worker` | logs and worktrees |
| `DS_WORKER_SANDBOX` | `on` on macOS, `off` elsewhere | the worker's sandbox (macOS only) |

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

The second command also deletes backups (`*.bak.*`) that `install.sh` made in those folders. Logs and worktrees stay in `~/.local/state/ds-worker`. If you delete that folder, run `git worktree prune` in the repositories where you used `--worktree`.

Your agent reads [SKILL.md](skills/worker/SKILL.md). The OpenCode behavior that the code relies on is in [opencode-cli.md](skills/worker/references/opencode-cli.md).

[MIT license](LICENSE)
