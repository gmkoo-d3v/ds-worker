# OpenCode v2 CLI facts ds-worker relies on

`src/opencode-cli.mts` is the adapter. Everything below is used by `ds-worker` (or
by `install.sh` / `ds-doctor`); each reason says why.

## `opencode run`

ds-worker builds:

```bash
opencode run --agent <name> --format json --standalone --auto \
  [--model <provider/model>[#variant]] [--session <id>] [--continue] \
  [--file <path>]... -- "<prompt>"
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
- `--session <id>` / `--continue` — continue an earlier session. The supervisor
  reuses a session for a follow-up or to ask for a missing final report. Read-only
  roles only: `worker` refuses both, because each worker run has its own OpenCode data.
- `--file <path>` (repeatable) — attach a file.
- `--` before the prompt — ends option parsing, so the prompt is not read as the
  value of `--file`.

`run` has no `--dir`: the agent works in the process's working directory. OpenCode
loads plugins and config from that folder, so ds-worker never starts it in a folder
inside `DS_STATE_DIR` (every role refuses such a `--dir`): a worker's `work/` is there,
and a plugin planted in it ran as the user when a read-only role was pointed at it
(found in review). A call that needs no project folder (`service status`) runs in a
fresh empty temporary folder, not in ds-worker's own working directory.
ds-worker starts `opencode run` with that directory, and `PWD`, set to `--dir` for the
read-only roles, and to `work/<prefix>` in the run's copy for `worker`
(`src/process-watchdog.mts`).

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

Before each run, `checkAgent` (`src/opencode-cli.mts`) runs
`opencode debug agents --standalone` in the directory the run will use. For `worker`
it runs inside the same sandbox, working directory (the copy) and environment as the
run. It returns a JSON array of agents with `name`, `mode` and `permissions` (an
array of `{action, resource, effect}`).

A server that is still loading returns a part of that list: `[]`, a cut-off
document, or only the built-in agents. A private server (`--standalone`) always
starts cold, so on a busy computer one answer often lacked our agents.
`opencode run --standalone` waits for the agent and is not affected. ds-worker asks
a private server up to 4 times, until one lists the agent. It never asks the
background service: the service runs with its own environment and folder state, so
its answer can describe another agent than the one the run gets. The same check runs
for `ds-doctor`, without a sandbox; `ds-doctor` skips it in a folder inside
`DS_STATE_DIR`.

When the sandboxed check's launcher fails with exit 71 and a `sandbox-exec:` or
`sandbox_apply:` line, ds-worker stops with exit 3, "the worker sandbox could not be
applied", not exit 2 "is not listed": the sandbox, not the agent, is what failed.

The agent is usable only when, after the last deny-everything rule
(`action:"*"`, `resource:"*"`, `effect:"deny"`), the allowed actions are within the
role's set: `read`, `glob`, `grep`, `list`, `lsp` (plus `edit`, `shell` for `ds-worker`).
`ds-worker` (`write`) requires `external_directory: deny` with zero external allows.
Read-only roles (`ds-explorer`, `ds-reviewer`, `doc-critic`) allow `external_directory`
after `"*": deny` **only** for `ds-worker`'s per-run `0700` isolated temp-dir patterns
(`/private/var/folders/*/*/T/ds-worker-*/opencode{,/**}`,
`/var/folders/*/*/T/ds-worker-*/opencode{,/**}`, and
`/run/user/*/ds-worker-*/opencode{,/**}`), while `ds-worker` CLI injects an isolated
per-run `0700` `TMPDIR` for read-only runs when running under a standard `0700` temp
parent. Shared host temp directories (`/private/var/folders/*/*/T/opencode`,
`/var/folders/*/*/T/opencode`, `/run/user/*/opencode`, `/run/user/*/tmp/opencode`, and
world-writable `/tmp/opencode`) are all denied because OpenCode's `read` tool lists
directory contents and would expose other sessions' temp files. Any other
`external_directory` allow (such as `*`, shared `.../T/opencode`, or `/tmp/**`) or
extra action is refused. Otherwise ds-worker refuses to start. OpenCode can
silently replace an unusable agent with the unrestricted default one, and a project
can redefine an agent of the same name.

`mode: subagent` cannot be used with `run --agent`; it falls back to the default
agent. ds-worker refuses such an agent, because the persona and its permissions
would not apply.

After the run, ds-worker looks for `Falling back to default agent` in stderr and
exits 3. That line means the unrestricted default agent ran. It is checked before a
sandbox refusal: `UNRESTRICTED_AGENT` wins over `SANDBOX_NOT_APPLIED` (D12), because
the supervisor must discard such a run.

## Stopping a run ds-worker gave up on

Cancelling `ds-worker`, or a time limit, stops `opencode run` and what it started
(`src/process-watchdog.mts`, `src/process-sweep.mts`). Its server and each shell run in
process groups of their own, so killing one group is not enough. The agent check and
`--verify` run through the same watchdog, and each step is spawned `detached`, so it
leads a session of its own whose id is its pid.

However a step ends (by itself, a time limit, a signal, or an error in ds-worker after
the start), ds-worker lists the processes and kills, with `SIGKILL`:
- the processes in the step's session or process group, and their descendants;
- the pids it listed before `SIGTERM`, but only while each one's start time (`lstart`,
  to the second) is the same as before.

The first listing always gets one kill pass. Later listings run only within a 2 s
budget, each bounded by what is left of it, until none is left. ds-worker names what
is still listed after the budget, or what it killed but could not confirm stopped. A
step that is given up first gets `SIGTERM` to its process group and up to 3 s to close
down (the grace ends immediately when the leader exits). ds-worker then waits at most
2 s for the step's end and says so if the system never reports it. Time limits use a
monotonic clock.

ds-worker never targets these:
- itself, its own process group or session, a leader that is not an integer above 1,
  or a zombie;
- a session, when its own session is unknown;
- the step's session or group, when the step's pid shows a different or unknown start
  time, or when the leader has already exited and its pid is listed again (reused).

A listing in which some line could not be read, or some session or start time was
unknown, is said once on stderr, and those processes can be missed.

Known limit, pid reuse: ds-worker kills by pid number after a listing. Between the
listing and the kill, a process can end and its pid can go to another program. A start
time to the second cannot tell two programs apart that got the same pid within one
second. macOS has no process handle that would close this; Linux has pidfd, which
ds-worker does not use. The kernel does not reuse a pid while a process group or
session with that id still exists, which covers the step's own session and group while
any member is alive, but not a pid listed alone. When processes cannot be listed at all
(`ps` or perl fails after the leader already exited), ds-worker still sends one blind
`SIGKILL` to `-leader` to avoid leaking orphan group members (residual risk A6).

How the session id is read differs by system:
- macOS: `ps` prints 0 for every session, so ds-worker asks `getsid` through perl
  (`syscall(310)`, `SYS_getsid` in the SDK's `sys/syscall.h`). `tests/test_session_id.sh`
  pins that it is the real session.
- Linux: from `ps -o sid=`.

Where processes cannot be listed (no `ps` or perl, or inside another sandbox),
ds-worker says so once and kills the step's process group only.

What is not found:
- a process that starts a session of its own (`setsid`, a daemon) and whose parent has
  ended by the time ds-worker lists;
- a process the budget did not reach (named, above).

A process that keeps its session, or whose parent is still listed, is found.

A signal during the agent check: ds-worker and `ds-doctor` each own `SIGINT`, `SIGTERM`
and `SIGHUP` for their whole life; the check and the watchdog only read that a signal
came. No further attempt starts after one. The running attempt is stopped as above.

Then the two programs differ:
- **ds-worker** removes the run folder, prints "cancelled before the run started" and
  exits 130 through its exit code, so the line still reaches a stderr pipe that was
  full. If nobody reads that pipe, it exits after 2 s anyway and the line can be lost.
  The removal is best effort; what it could not remove is printed.
- **ds-doctor** exits 130, also for a signal while it judges an agent, between two
  checks, or while it prints (`--config`, its usage). A finalizer turns every return
  into 130 once a signal came.

The time ds-worker takes is about 3 s plus the time to remove the run folder, which
grows with the copy of the user's folder; `tests/test_check_stop.sh` holds it to 5 s
with a small folder.

`ds-doctor`'s steps after the agent checks are synchronous, and it tests for a signal
before each one:
- the provider lookup;
- curl, with `-m 5`;
- the worker's endpoint lookup;
- the sandbox paths, with the service status;
- the sandbox probe, which stops after 10 s.

A signal during one of them takes effect when that step ends. Each OpenCode call there
has a 30 s limit, but the sandbox-paths step holds one: the service status. The
worker's endpoint lookup is its own step. So the delay is at most about 30 s. For
Ctrl-C in a terminal the signal also reaches the child, so the step ends at once.
`ds-doctor`'s `opencode models` call, before the agent checks, also stays
synchronous.

Where the check's answer goes:
- for a `worker`, to a folder in the run folder, which the sandboxed check cannot
  write (only `work/`, `tmp/` and `opencode/` are writable);
- for the reader roles and `ds-doctor`, to the system temporary folder.

ds-worker reads the answer only from regular files. An answer over 16 MiB is refused
("answered with more than 16 MiB"), not read in part. For stderr it reads the first
64 KiB, enough for a launcher refusal, which is stderr's first line. It reads neither
when the watchdog has already marked the attempt interrupted or timed out. A signal
that comes during the read is acted on when the read ends.

ds-worker does not ask OpenCode's shared background service to interrupt the session.
Every run uses `--standalone`, so its
session lives in its private server, which dies with the run. The session id comes
from the event stream, which the model and the worker control, and sending it to the
shared service, outside any sandbox, could interrupt someone else's session (found in
review; Ruling 28).

Known limit: a process that starts a session of its own (`setsid`) after its parent
has ended is not found (above) and can keep running after the run. For a `worker` it
can keep writing `work/` after capture; what is applied still equals the patch, because
`apply` reads its bytes from `private.git`.

## Model names

`opencode models` lists `provider/model` rows; that is the name `DS_MODEL` and
`--model` take.

## The model port

The worker sandbox opens one remote port: the model server's. ds-worker finds it with
`opencode debug config --standalone`, run in the user's original `--dir`, outside the
sandbox and before the worker starts, never in the copy: only the user's own folder
state is trusted, and `debug config` loads project plugins. Of the config sources it
prints, the last one that defines `providers.<p>.settings.baseURL` or
`provider.<p>.options.baseURL` wins, and `{env:NAME}` is expanded with ds-worker's
environment. `--standalone` matters: the background service expands `{env:}` with its
own environment (an empty string on v2.4.5). If `debug config` fails or prints no list
of sources, ds-worker reads the global `opencode.jsonc` instead. With no baseURL at
all, the port is 443. `direct` and `ds-doctor` use the same lookup, in the folder they
run in, when `DS_MODEL_ENDPOINT` is not set: that loads the project's plugins too, so
`direct` refuses to run from a folder inside `DS_STATE_DIR`, and setting
`DS_MODEL_ENDPOINT` avoids OpenCode for `direct` entirely.

## The worker sandbox (macOS)

A `worker` run starts its agent check, `opencode run` and `--verify` through
`/usr/bin/sandbox-exec` with `skills/worker/sandbox/worker.sb` (`src/sandbox.mts`).
The launcher is a fixed path, not looked up on `PATH`. ds-worker reads the profile once
when it starts and passes its text with `-p`, each parameter with `-D`, so nothing
written during the run changes the profile of a later step.

The profile denies everything first (`(deny default)`), then allows one thing per
line: what the worker was measured to need. `worker-copy.md` ("The sandbox profile,
rule by rule") gives each line its reason, and `tests/test_sandbox_default_deny.sh`
fails when a line has none. A refusal is logged with the word ds-worker, except three
that every program causes at start (named in `worker-copy.md`); to see what a run or
its `--verify` was refused:
`log show --last 10m --style compact --predicate 'eventMessage CONTAINS "ds-worker"'`.

ds-worker starts each sandboxed step (the agent check, `opencode run`, `--verify`, and
the probe before them) in a session of its own (`detached`), so no step has a
controlling terminal: `/dev/tty` does not open, and no step can type into or print to
the terminal ds-worker runs in. No step gets a terminal on its standard descriptors:
standard input is closed, the agent check writes to temporary files that ds-worker
reads and removes, the probe to pipes, and `opencode run` and `--verify` to the run's
log files.

Reads stay open, except terminal devices (`/dev/tty*`, `/dev/pty*`, `/dev/ptmx`):
reading another terminal takes the keys the user types there. The sandboxed process
can open for writing only:
- `work/`, the copy;
- `<run>/tmp`, which is its `TMPDIR`;
- `<run>/opencode`, which holds its `XDG_DATA_HOME` (`opencode/data`) and
  `XDG_STATE_HOME` (`opencode/state`);
- `/dev/null` and `/dev/fd/*`.

Every other path is refused: the whole `runs/` folder (this run's `base/`,
`private.git/`, `result.json` and every other run), the user's copied root, the temp
folders, wherever they lie. The run's logs are refused too; the step writes them only
through the standard output and error that ds-worker opened for it.

The environment of the sandboxed steps also sets `PATH` with `<run>/bin` first. It
holds a `mktemp` shim, which the worker cannot write: a bare `mktemp`, `mktemp -d`
and `mktemp -t x` create their file in `$TMPDIR`; anything else goes to
`/usr/bin/mktemp` unchanged.

Why these places:
- **The user temp folder is not writable, and not named.** `DARWIN_USER_TEMP_DIR`
  (the folder `getconf DARWIN_USER_TEMP_DIR` names outside) holds `.bun-*.dylib` files
  that OpenCode (Bun) loads outside any sandbox, and reuses unchecked. A worker that
  could write there could plant code that the next unsandboxed `opencode` runs. Inside,
  the system does not even name it: `dirhelper` is refused, so
  `confstr(_CS_DARWIN_USER_TEMP_DIR)` fails, and `getconf`, `/usr/bin/mktemp` (also in
  a login shell, where `path_helper` puts `/usr/bin` ahead of the shim) and
  `NSTemporaryDirectory` fall back to `$TMPDIR`, the run's `tmp/` (measured on macOS
  27.2). The Darwin user cache folder is not named either. A tool that writes a path
  it worked out by itself still gets `Operation not permitted`. Move such a cache into
  the project, or run that check after `apply`. `DS_WORKER_SANDBOX=off` is not a
  routine way out: it removes every boundary (see below), and the supervising AI must
  ask the user before using it.
- **OpenCode's data is empty and per run.** The user's `~/.local/share/opencode` holds
  plugins, repositories and a database that OpenCode uses later outside any sandbox; a
  shared ds-worker data folder would let one worker run plant something for the next.
  So each run starts with empty data and state. A worker run's sessions live only in
  that run's folder, which is why `worker` refuses `--session` and `--continue`. Anything
  kept only in the data folder is not seen: `opencode auth list --standalone` with an
  empty `XDG_DATA_HOME` lists only credentials from the environment, not those stored
  by `opencode auth login` (measured on v2.4.5). A sandboxed worker with a hosted
  model that needs a stored login was not tested; a key given through the
  environment (`{env:NAME}` in `opencode.jsonc`) does not depend on the data folder.
- **The cache is not moved.** `XDG_CACHE_HOME` is not set, so OpenCode uses the user's
  `~/.cache/opencode` (its programs and the npm plugins it installed): the sandbox
  reads it and cannot write it. A copy would have to be refreshed from outside,
  through a folder the sandbox can change (an independent review showed
  `rsync --delete` following a link planted there and deleting another folder's
  files).
- **The run folders and the user's folder are not writable.** ds-worker reads `base/`,
  `private.git/` and `result.json` after the run, and `apply` trusts them; an older
  run waiting for `apply` must not change either.

Network: outbound allows localhost on any port (OpenCode's private server needs it, on
a port that cannot be chosen), `REMOTE` (`localhost:<port>` for `localhost`, `127.0.0.1`
or `[::1]` model endpoints, and `*:<port>` for remote endpoints; Seatbelt accepts only
`*` or `localhost` as a host), and the name resolver. Denied after that: the port of
OpenCode's background service, as `opencode service status` names it when the run
starts, and 49374, its managed port, whatever that command says. The service runs
outside any sandbox and runs agents for whoever asks on localhost; `GET /session`
answered without a password (measured). Listening is allowed on localhost only, which
Seatbelt takes to mean every address of this computer (see the limits). Other local
TCP servers (a database or a dev server the user runs) stay reachable: each decides
for itself what a connection may do. Unix domain sockets are refused, binding and
connecting, except the name resolver's (connecting was refused before too).

HTTPS: OpenCode (Bun) and Node verify certificates themselves and work as outside
(measured with the model port at 443: valid certificates accepted, expired and
self-signed ones refused). Programs whose TLS falls back to macOS's own trust services
(Apple's `/usr/bin/curl`, git from Apple and from Homebrew, Xcode's `/usr/bin/python3`)
cannot reach those services: they still refuse a bad certificate, but also some valid
ones (`SSL certificate problem: unable to get local issuer certificate`, curl exit 60;
measured: example.com failed, github.com passed). `tests/test_sandbox.sh` checks the
curl failure on example.com (a dated observation: it is skipped if that site's chain
changes) and Node verifying the same site.

Services: of the Mach and XPC services, only the one that answers user and group names
(`com.apple.system.opendirectoryd.libinfo`) may be looked up by name. The refused ones
include those examined first (LaunchServices `open`, cfprefsd's `defaults write`, Apple
events) and those nobody had examined, which the earlier `(allow default)` profile
reached (measured 2026-12-07; `tests/test_sandbox_default_deny.sh` shows each reached
under `(allow default)` and refused under this profile): the clipboard (`pbcopy`, `pbpaste`), Shortcuts
(`shortcuts list`; `shortcuts run` would likely run a user's shortcut outside, not
tried because it runs the user's own content), the
LaunchServices database (`lsregister -f` registered an app the worker built, with its
URL scheme), darwin and distributed notifications, the keychain, TCC, the window
server, FSEvents. Signals reach only programs in the same sandbox: the earlier profile
let the worker kill any program of the user's, ds-worker and the supervising agent
included. The earlier agent check kept the terminal ds-worker runs in, and a program in
it (a plugin in the user's folder, for one) could type a command into that terminal
(TIOCSTI), which the shell then ran outside, and read the user's other terminals
(measured in a pseudo-terminal). Now the steps have no terminal, `file-ioctl` is not
allowed (TIOCSTI on an inherited terminal is refused; Seatbelt still lets some
read-only queries such as the window size through), and terminal devices are not
readable.

Known limits of the sandbox:
- Reads are open: the worker can read whatever the user can, and send it to the
  model, which on port 443 can be most of the web.
- Listening is not limited to 127.0.0.1. Seatbelt counts every address of this
  computer, and a listener on all of them (`0.0.0.0`), as localhost, and it checks
  `network-inbound` at `listen()` against the local address only. A server the worker
  starts on the LAN address answers a connection to that address (measured from this
  computer; not tried from another one), unless the firewall stops it.
- Pressing Ctrl-C in the terminal reaches ds-worker, not the agent check, which runs
  in its own session. ds-worker then stops the check and what it started, as
  "Stopping a run ds-worker gave up on" describes.
- History:
  - Before 2026-12-07 the check ran synchronously. A signal waited for up to four
    30-second attempts, and a program the check started outlived its time limit. A
    sandboxed check could also replace the file ds-worker read its answer from with a
    FIFO, which hung ds-worker for good.
  - Until 2026-12-08 more gaps remained:
    - cleanup followed only the process group and a parentage snapshot, so a child in a
      group of its own outlived a step that ended by itself;
    - the check added and removed its own signal listeners, so `ds-doctor` could lose a
      signal;
    - an answer over 16 MiB was read in part, as if complete.
- What the denial costs (measured; run such a check after `apply`): certificate errors
  from macOS's own TLS (above). `ps`, `top` and `sudo` are set-user-ID, which macOS
  refuses in any sandbox; `pgrep` and `pkill` cannot list processes. No
  pseudo-terminal: OpenCode runs its shell commands without one. Python's
  `multiprocessing.shared_memory`, and semaphores not named `/mp-...` (joblib's loky),
  are refused: shared memory and a semaphore name can belong to a program outside. A
  semaphore named `/mp-...` can be opened and removed inside even when a Python program
  outside made it: Python picks those names at random and macOS cannot list them, so
  the worker would have to guess one.
  FSEvents is refused: OpenCode logs `failed to subscribe` for its config folders and
  watches the work folder another way. The toolchains measured, and what they need, are
  listed in `worker-copy.md`.
- With `DS_WORKER_SANDBOX=off` none of the write, network or service limits apply:
  the worker can write the user's folder, the run's `private.git`, `base/` and
  `result.json`, and other runs. Only the run's own `TMPDIR`, `XDG_DATA_HOME` and
  `XDG_STATE_HOME` remain (D2: OpenCode state is per run, with or without the
  sandbox); the `PATH` shim is a sandbox matter and is left out. This is why the exit-3
  message and the docs tell the supervising AI to ask the user before turning it off.
- Bounded log reads: event and `direct` logs over 64 MiB are not parsed in memory
  and fail cleanly (`FAILED`, exit 1); `--raw` streams `logs.raw` directly to stdout.
- Linux has no ds-worker sandbox. The copy still keeps ds-worker from writing `--dir`,
  but the worker's commands can write wherever the account can. Isolate it with
  bubblewrap and a separate account.

## One refused tool call ends the run

With `--auto`, a tool call that the agent's permissions refuse (for example a path outside the folder, which
`external_directory: deny` judges by the text of the command, so `cd sub && ls ..` or `<(...)` count as outside) ends
the whole run with the error `Session interrupted: shutdown`. ds-worker reports it as `FAILED`, exit 1. Seen five times
on 2026-12-05.

