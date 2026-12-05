# OpenCode v2 CLI facts ds-worker relies on

`src/opencode-cli.mts` is the adapter. Everything below is used by `ds-worker` (or
by `install.sh` / `ds-doctor`); each reason says why.

## `opencode run`

ds-worker builds:

```bash
opencode run --agent <name> --format json --standalone --auto \
  [--model <provider/model>[#variant]] [--session <id>] [--file <path>]... \
  -- "<prompt>"
```

- `--agent <name>` — the persona. The role's permission boundary comes from the
  agent file, not from the prompt.
- `--format json` — an NDJSON event stream, one object per line. ds-worker parses
  it into `text`, `tools`, `tokens`, `session` and `errors`.
- `--standalone` — a private server per call. The shared background service may
  not reach a model server on the LAN.
- `--auto` — auto-approves permissions that are not explicitly denied. Runs are
  unattended; the agent's `deny` rules still win.
- `--model <provider/model>#<variant>` — model, with reasoning effort as a `#`
  suffix. `--variant` is appended this way.
- `--session <id>` — continue an earlier session. The supervisor reuses a session
  for a follow-up or to ask for a missing final report.
- `--file <path>` (repeatable) — attach a file.
- `--` before the prompt — ends option parsing, so the prompt is not read as the
  value of `--file`.

`run` has no `--dir`: the agent works in the process's working directory.
`oc_in_dir` changes into `--dir` before exec, so per-call `--dir` works.

`run` reads an open stdin pipe to its end before it starts. ds-worker starts it
with `</dev/null`, so an inherited pipe does not delay the run.

## Output events

With `--format json`, ds-worker reads these event types:

- `text` — `.part.text`, concatenated in order; the final answer.
- `tool_use` (or `tool`) — `.part.tool`, the tool name.
- `step_finish` — `.part.tokens`.
- `error` — `.error.message` (or `.error`), copied into `errors`.
- any event — `.sessionID`, the session id.

Lines that are not JSON objects can appear, so the parser drops them.

## Agent permission check

Before each run, `oc_check_agent` runs `opencode debug agents` in `--dir`. It
returns a JSON array of agents with `name`, `mode` and `permissions` (an array of
`{action, resource, effect}`).

A server that is still loading returns a part of that list: `[]`, a cut-off
document, or only the built-in agents. A private server (`--standalone`) always
starts cold, so on a busy computer its list lacked our agents nearly every time.
`opencode run --standalone` waits for the agent and is not affected. The background
service is warm and answers at once, but it can be down, and it takes up to a second
to notice a new agent file in a project. ds-worker therefore asks a private server
first, like the one that does the run, then the service, each twice, until one lists
the agent.

The agent is usable only when, after the last deny-everything rule
(`action:"*"`, `resource:"*"`, `effect:"deny"`), the allowed actions are within the
role's set: `read`, `glob`, `grep`, `list`, `lsp` (plus `edit`, `shell` for the
writing role). Otherwise ds-worker refuses to start. OpenCode can silently replace
an unusable agent with the unrestricted default one, and a project can redefine an
agent of the same name.

`mode: subagent` cannot be used with `run --agent`; it falls back to the default
agent. ds-worker refuses such an agent, because the persona and its permissions
would not apply.

After the run, ds-worker looks for `Falling back to default agent` in stderr and
exits 3. That line means the unrestricted default agent ran.

## Stopping a run ds-worker gave up on

A run that ds-worker killed can live on in OpenCode's background service.
`oc_stop_session` asks the service to interrupt it:

- `opencode service status` — its first line starts with `http` when a service is
  running.
- `opencode api session.interrupt --param sessionID=<id>` — interrupts the session.
- `opencode api session.active` — lists active sessions; if it contains the id, the
  run is still going.

Cancelling `ds-worker`, or a time limit, first stops `opencode run` and every
process it started (`src/process-watchdog.mts`): its server and each shell run in
process groups of their own, so killing one group is not enough.

## Model names

`opencode models` lists `provider/model` rows; that is the name `DS_MODEL` and
`--model` take.

## The worker sandbox (macOS)

A `worker` run starts `opencode run` and `--verify` through `sandbox-exec` with `skills/worker/sandbox/worker.sb`
(`src/sandbox.mts`). OpenCode must write its log, database and cache, so the sandboxed run gets
`XDG_DATA_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME` under `$DS_STATE_DIR/opencode/`: the user's
`~/.local/share/opencode` and `~/.cache/opencode` hold programs and plugins that OpenCode runs later outside any
sandbox, and stay closed. Credentials are still found there (measured on v2.4.4). Sessions of sandboxed runs live in
that folder, so a worker cannot continue a session that an unsandboxed role started, and the other way round.
The cache (`~/.cache/opencode`: OpenCode's programs and the npm plugins it installed) is not moved: the sandbox reads
it and cannot write it. A copy would have to be refreshed from outside, through a folder the sandbox can change (an
independent review showed `rsync --delete` following a link planted there and deleting another folder's files).

What else the profile closes, because something outside the sandbox acts on it later:
- the repository's `.git` entry, its `config`, `config.worktree` and `hooks` (also in the main repository of a linked
  worktree): ds-worker lists the changes with `git` outside the sandbox, and a planted `core.fsmonitor` ran there
  (measured). ds-worker's own `git` calls also pass `core.fsmonitor=false`, `core.hooksPath=/dev/null`,
  `--no-ext-diff` and `--no-textconv`, which is the only wall with `DS_WORKER_SANDBOX=off`.
- the port of OpenCode's background service (`opencode service status`, read when the run starts): it runs agents for
  whoever asks on localhost, and `GET /session` answered without a password (measured). Other local ports stay open:
  OpenCode's private server needs localhost, on a port that cannot be chosen.

## One refused tool call ends the run

With `--auto`, a tool call that the agent's permissions refuse (for example a path outside the folder, which
`external_directory: deny` judges by the text of the command, so `cd sub && ls ..` or `<(...)` count as outside) ends
the whole run with the error `Session interrupted: shutdown`. ds-worker reports it as `FAILED`, exit 1. Seen five times
on 2026-12-05.

