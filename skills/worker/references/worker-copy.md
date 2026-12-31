# The worker's copy, capture and apply

`src/isolated-copy.mts`, `src/capture.mts` and `src/apply.mts`. A `worker` run never
writes the user's folder. It works in a copy; ds-worker turns the copy's changes into a
patch; `ds-worker apply` writes that patch into the user's folder after review. Each
reason below says why.

## The run folder

Each worker run gets `$DS_STATE_DIR/runs/<stamp>-worker/` (mode 700), for example
`runs/20261206-141502-4242-worker`. The folder's name is the result's `run`. It holds:

- `base/` — the copy as it was before the run. Nobody writes it.
- `work/` — the worker's copy. The agent and `--verify` run in `work/<prefix>`, where
  `<prefix>` is `--dir` relative to the copied root.
- `private.git/` — a bare repository that only ds-worker uses: the blobs and trees of
  the capture.
- `tmp/` — the run's `TMPDIR`, with the sandbox on or off.
- `home/` — the run's isolated fake `HOME` and `XDG_CONFIG_HOME`, read-only inside
  the OS sandbox (Seatbelt / bwrap).
- `bin/` — the `mktemp` shim (sandbox on).
- `raw.json`, `stderr.log`, `worker.verify` — the run logs.
- `change.patch`, `verify.patch` (for non-ignored changes made by `--verify`), `lifecycle.json`,
  `scripts/`, and `result.json`.

The read-only roles have no run folder; their logs are `runs/<stamp>-<role>.*`.

`work/` holds what the worker wrote, so it is untrusted. Project commands
(`npm test`, `make`) run what the folder says. So every role refuses a `--dir`
inside `DS_STATE_DIR`, and `direct` refuses to run from a folder inside it. Read
the patch instead of running anything in `work_dir`. Paths are compared after
`realpath` with the file system's own spelling (`realpathSync.native`): on APFS
the JavaScript `realpath` keeps the case it was given, so `state/` and `State/`
would not match.

Every role also refuses a `--dir` with a path component that folds to `.git`
(`repo/.git/hooks`): that folder would become the copied root, and a `pre-commit`
the worker made there would be applied unflagged and run on the next commit.

## The copy

The copied root is the top folder of the git repository that holds `--dir`; if `--dir`
is in no repository, it is `--dir` itself. A whole repository is copied so that the
worker's tools see the project as it is, and `apply` can name every path from one root.

Files are copied with copy-on-write where the file system supports it
(`COPYFILE_FICLONE`). On APFS that costs next to nothing; on Linux ext4 it is a full
copy. Ignored files such as `node_modules` and `.env` are copied into `work/`, so
`--verify` commands (such as `pytest` or `npm test` reading `.env`) keep working.
Model file tools (`read`, `edit`, `write`, `grep`, `glob`, `list`) and CLI `--file`
block project secret files (`.env`, `.env.*` except `.env.example`/`.sample`/`.template`/`.dist`/`.defaults`,
private keys, keystores, `.netrc`/`.npmrc`/`.pypirc`) on non-loopback endpoints by
default unless `--allow-dotenv` or `DS_ALLOW_DOTENV=1` is set (`DS_ALLOW_DOTENV=0`
blocks them on loopback endpoints too). Because `work/` keeps the copied files for
`--verify`, `worker` `bash` commands still see copied `work/` files when they run.

Not copied, and listed in `excluded` with a reason:

| What | `reason` |
|---|---|
| the top `.git` | `repository metadata` |
| a folder that holds a `.git` entry (submodule, nested repository) | `a repository of its own` |
| `DS_STATE_DIR`, when it lies inside the copied root | `ds-worker state` |
| FIFOs, sockets, devices | `not a regular file` |
| hard-linked regular files (`nlink > 1`) | `hard-linked file (nlink > 1)` |
| a name that is not valid UTF-8 (Linux) | `name is not valid UTF-8` |

Refused before anything is copied (exit 2): `--dir` equal to `/`, to `$HOME` or to an
ancestor of `$HOME`, or a `--dir` whose repository is the home folder (the copy would be
the whole home folder); a `--dir` inside `DS_STATE_DIR`; `--session` and `--continue`;
a `--dir` where git fails for any reason other than "not a git repository" (a broken
`.git/config`, for example), with git's message. Reason: treating every git failure as
"no repository" silently copied only the subfolder.

I/O errors fail closed. Only `ENOENT` and `ENOTDIR` mean "absent"; any other error
while the copy looks for a nested `.git`, or while capture reads an entry, stops that
step. Before, an `EIO` made a nested repository look absent (its metadata was copied),
and made an edited file look deleted (the patch deleted it while the run reported
`CLEAN_RESULT`). A link's target is copied as bytes, so a target that is not UTF-8
stays the same.
For every role, a `--dir` that names another folder than its real path (`..` after a
link) is refused, so the folder that is checked is the folder that is used.

For a git source, `work/.git` is a self-contained throwaway repository: a `git clone --no-local` of the
user's repository (zero external alternates, verified offline with `rev-list --objects --missing=print`), with `HEAD` read into its index and its push URL set to
`/dev/null/ds-worker-copy`. The worker sees the history and `git diff`. ds-worker never
reads it after the worker has run: it can hold anything the worker wrote. A source
outside git has no `work/.git`.

The worker role removes every inherited `GIT_*` variable before it starts, so the
worker's and `--verify`'s git see none of them. Otherwise a caller's `GIT_DIR` or
`GIT_WORK_TREE` would lead them to the user's repository. The cost: `GIT_SSH_COMMAND`,
`GIT_ASKPASS`, `GIT_SSL_CAINFO` and `GIT_AUTHOR_*` do not reach them either, so a
`--verify` that fetches private git dependencies may fail.

`SIGINT`, `SIGTERM` or `SIGHUP` before the run starts removes the run folder and exits
130. A sandbox launch refusal exits 3. Both paths attempt cleanup and report leftovers.

ds-worker owns the three signals for its whole life. A signal marks the run cancelled
whenever it comes; the watchdog stops active tool processes and cancels pending HTTP
streams. Then the run folder goes, and ds-worker exits 130 through its exit code, so
the cancellation line drains, with a 2 s forced exit if nobody reads stderr.

Node runs the handler only when the event loop turns, so ds-worker lets it turn after
the capture: a signal during the capture ends the run `INTERRUPTED`, exit 130, and
`result.json` is kept. Before, a signal during the capture gave `CLEAN_RESULT`.

## Capture

The order is **Stage A → optional `--verify` → Stage B**. Before Stage A the
worker checks the process groups and sessions it started. If a sweep cannot
confirm termination, `sweep_ok` is false and apply is blocked. A daemon that
detaches into another session may escape enumeration.

On macOS with Seatbelt enabled, `helper.sb` confines each capture to its own run;
on Linux/WSL2 with bwrap enabled, `helper (bwrap)` confines each capture to its own run.
Stage A freezes the patch and checks the post-A manifest in the same helper
invocation. Only a successful verification proceeds to Stage B. Both stages
keep the original runtime limit. Head sends the remaining milliseconds and
the helper computes a deadline on its own monotonic clock.

1. Candidates: `work/` is scanned again and compared with the scan taken right after
   the copy (type, inode, ctime, size, mode of every entry). This does not ask git, so
   skip-worktree, `info/exclude`, `.gitignore` and a missing `HEAD` cannot hide a change.
2. Each candidate is hashed from `base/` and from `work/` into `private.git` with
   `git hash-object -w --no-filters`; links are stored as links. An entry exists only if
   its exact name is in its folder's listing, so on a case-insensitive file system a
   rename to another case or Unicode form shows as a delete plus an add.
3. Two trees are written, and `change.patch` is `git diff --binary --full-index
   --no-renames` between them. `patch_sha256` is its hash; `result.json` records
   `base_tree` and `work_tree` as well. The on-disk patch contains raw Git diff
   bytes, including any secrets in changed lines. Treat it as sensitive.
   String values in JSON reports are redacted before serialization.

`changed_files` is every path whose content, type or executable bit differs between
`base/` and `work/` after Stage A (before `--verify`), `excluded` and `ignored` paths
left out. Files that `--verify` wrote are captured separately in Stage B (`verify.patch`
/ `verify_changes`, outcome `VERIFY_DIRTY`) and are never included in `change.patch`
or applied. Stage B lists ignored verification changes separately in the
optional `verify_changes.ignored` array. Ignored paths alone leave `dirty`
false and `paths` empty, with no `verify.patch`.

`ignored` lists the changed paths that the user's ignore rules match (owner decision,
2026-12-06): `node_modules/`, `__pycache__/` and other build output that the worker or
`--verify` wrote. They are left out of both trees and the patch, so `apply` never
writes them. The rules come only from the pristine side: the `.gitignore` files in
`base/`, and the repository's `info/exclude`, copied into `private.git/info/exclude`
when the run starts. ds-worker runs `git check-ignore --no-index --stdin -z` with
`--git-dir=private.git --work-tree=base` and `core.excludesFile=/dev/null`, so the
result depends neither on `work/` (a worker that adds `*.py` to its `.gitignore` does
not hide its `.py` change; that `.gitignore` change is flagged) nor on the user's global
ignore file. A source outside git has no ignore rules: everything is in the patch.
Each path is sent as `./<path>`: check-ignore reads its input as pathspecs, so a file
named `:!y.js` failed the capture ("pathspec magic not supported") and `:build/x.js`
was matched as `build/x.js` (found in review). A path whose folder in `base/` is a link
or a file is not sent at all (git refuses a path "beyond a symbolic link"); it is not
ignored, and is captured like any other change. `apply`'s success message lists the
`ignored` paths it did not write. Folders are not
listed: an empty folder the worker made is not captured. A path git refuses to store
(a name it treats as its own metadata) is moved to `excluded`.

Capture and apply run git only against `private.git`, with `--git-dir`,
`core.hooksPath=/dev/null`, `core.fsmonitor=false`, `core.attributesFile=/dev/null`,
`--no-ext-diff`, `--no-textconv`, `--no-filters`, and an environment without any
inherited `GIT_*`, with `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`,
`GIT_CONFIG_COUNT=0` and `GIT_ATTR_NOSYSTEM=1`. Reason: a clean filter or fsmonitor
from the user's config, a commondir or a gitlink ran inside ds-worker's git when it read
the worker's folder (found in review). `core.attributesFile` is pinned because the
user's `$XDG_CONFIG_HOME/git/attributes` (`*.txt -diff`) changes how the same trees
print, so a run captured before such a change failed apply's sha256 check.

Before the worker runs, `prepareRun` also runs git elsewhere, with the same clean
environment and hooks and fsmonitor off: `rev-parse` (the top folder and the path of
`info/exclude`) and `clone --no-local` in the user's repository, and `config` and
`read-tree` on the fresh `work/.git`. After the worker has started, ds-worker never runs
git in `work/`.

A capture that fails, for example on a file the worker left unreadable, makes the run
`FAILED`, exit 1, unless 3, 124 or 130 applies. The error is in `errors`, the capture
fields are null, and `result.json` is still written. Such a run cannot be applied.

## Flagged paths

`flagged` lists the changed paths that make a tool run code later. `apply` refuses them
without `--allow-flagged`:

- any path component starting with `.git`: `.gitattributes`, `.gitmodules`, `.github/**`;
- any component named `.opencode`, `.pi`, `.vscode`, `.idea`, `.claude`, `.husky`, `.cursor`,
  `.devcontainer`, `.codex`, `.gemini`, `.agents`, `.lefthook`, `.lefthook-local`,
  `mise-tasks` or `.mise-tasks`;
- a file named `opencode.json`, `opencode.jsonc`, `.pi`, `.envrc`, `.mcp.json`,
  `.pre-commit-config.yaml`, `.npmrc`, `package.json`, `CLAUDE.md`, `CLAUDE.local.md`,
  `AGENTS.md`, `AGENTS.override.md`, `GEMINI.md`, `.cursorrules`, `.devcontainer.json`,
  `.yarnrc`, `.yarnrc.yml`, `.pnpmfile.cjs`, `.pnpmfile.mjs`, `pnpmfile.js`, `.pnp.cjs`,
  `.pnp.loader.mjs`, `mise.toml`, `.mise.toml`, `mise.local.toml`, `.mise.local.toml`,
  `mise.<env>.toml`, `.mise.<env>.toml`, `rust-toolchain`, `rust-toolchain.toml`,
  `bunfig.toml`, `pnpm-workspace.yaml`, or `lefthook`/`lefthook-local` (with optional
  leading `.` and `.yml`/`.yaml`/`.toml`/`.json`/`.jsonc`), at any depth;
- multi-segment tool paths at any depth: `.yarn/plugins/**`, `.yarn/releases/**`,
  `.cargo/config`, `.cargo/config.toml`, `.mise/config.toml`, `.mise/config.local.toml`,
  `.mise/tasks/**`, `.mise/conf.d/*.toml` (and the `mise/` and `.config/mise/`
  equivalents, plus `.config/mise.toml` and `.config/mise.local.toml`);
  (agent instructions, package-manager hooks, tool-version managers and dev
  containers all make a tool act on their content later);
- any changed path whose new content contains a NUL byte or that git shows as binary
  (`git diff --numstat` prints `-`), new files included (Ruling 27). One NUL byte turns
  a source change into a `GIT binary patch` hunk that a reviewer cannot read, so hidden
  code would be applied and run by `node index.js` or `./build.sh` (found in review).
  Decode such a hunk before approving it: `git --git-dir=<run>/private.git cat-file -p
  <work_tree>:<path> | od -c | less`.
- any new or edited symbolic link (`mode 120000`) whose target text is absolute, escapes
  the copied root after normalizing with its parent folder, names a `.git*` component
  or any directory in `FLAGGED_DIRS` (including `.pi`) in the raw or normalized target,
  or is not valid UTF-8 (a target whose folded path components include exact `.git`, such as
  `x/../.Git/hooks/...`, is never applied even with `--allow-flagged`). This inspects
  the link target text, not a chain of existing symlinks on disk.

Capture puts the path rule and the content rule together in `flagged`. `apply` does not
trust that list: it recomputes both rules from the trees in `private.git`.

Names are compared after NFKC, removal of invisible format characters, and case folding,
because APFS opens `.GitAttributes` or `package.jſon` (long s) as the flagged name; `ſ`
counts as `s`, `K` (Kelvin sign) as `k`, and `ẞ`, `ß` and `ss` are one name, as APFS treats them.
The fold is lowercase, uppercase, lowercase, so that folding twice gives the same name
(`tests/unit/property/fold.test.mts` checks every code point).

## `ds-worker apply <run> [--allow-flagged] [--allow-verify-dirty]`

`<run>` is the result's `run`, a folder name under `DS_STATE_DIR/runs`, or a path to such
a folder (anything with a `/` is taken as a path). The target is the copied root that
`result.json` names.

A live worker holds its run lock until finalization. Apply exits 2 with
`a worker run is active for <run>` while that lock is held. GC skips locked runs
and reader logs, reporting `a worker run is active for <run>` or
`a reader run is active for <stamp>` for a live log owner.

Apply takes two locks: one for the target folder and one for the run, each created
via an atomic `mkdtemp` and `rename` into `$DS_STATE_DIR/locks/<sha256 of the realpath>`
holding the holder's pid and a random token. Only applies that share one `DS_STATE_DIR` and one process-id namespace
exclude each other: a stale holder is found by asking the kernel about its pid.
A second apply on the same folder or run exits 2, "another apply is running for
<target>", and writes nothing. Reason: two overlapping applies both passed the base
check, both exited 0, and the folder ended with a mix of the two runs (found in review).
A lock whose pid no longer exists is taken over, but only by the apply that holds
`<lock>.break`. That apply reads the pid again and removes the lock only when it is
still the same lock, token included. Reason: `rename` has no compare-and-swap. Without the breaker,
two applies that both saw the dead pid could clear a live lock that a third apply had
just taken, and two applies then held one target. TLC finds that run in
`models/ApplyLockOld.tla`; `models/ApplyLock.tla` mirrors the code and holds in every
state (`tests/test_tla.sh`). The token matters because a pid can be reused: a new apply
with the dead holder's pid must not lose its lock (`models/ApplyLockPid.cfg` shows how it
would). Release removes the lock only while it still holds this apply's token. An apply
that finds the breaker held exits 2 and names it; a leftover `<lock>.break` blocks
only stale-lock recovery for that lock (fresh claims proceed without reading it).
Remove `<lock>.break` by hand only after confirming no `apply` is active. The preflight
runs while both locks are held, and they are released when apply ends.

Before it writes anything, apply checks the following. Any failure is exit 2 with nothing
written:

- `result.json` is readable (`schema_version === 2`), `sweep_ok === true`,
  `lifecycle.json` is `finalized`, and complete capture fields are present; `base/` and
  `work/` are still there (a run that was applied has neither);
- the recorded `outcome` is `CLEAN_RESULT` with `verdict === "DONE"`. A `VERIFY_DIRTY`
  run is refused by default and requires `--allow-verify-dirty` (which applies patch A
  only, never `verify.patch`). Any other outcome (`VERIFY_FAILED`, `MAX_RUNTIME`,
  `IDLE_TIMEOUT`, `INTERRUPTED`, `FAILED`, `FINAL_ARTIFACT_MISSING`,
  `SANDBOX_NOT_APPLIED`, `UNRESTRICTED_AGENT`) or non-`DONE` verdict is refused with
  no override;
- `change.patch` hashes to `patch_sha256`, and the diff of the recorded trees in
  `private.git` hashes to it too; the tree's paths equal `changed_files`;
- the target is still a folder at that path, not a link;
- no unsafe path (absolute, empty part, `.`, `..`), no path inside a `.git`, nothing but
  files and links;
- no flagged path, unless `--allow-flagged`;
- no two paths that fold to the same name, and no file and folder that swap places
  ("apply these by hand");
- no link with an empty target, a NUL byte, or a target naming `.git`;
- no parent folder in the user's folder that became a link or a file;
- no parent folder inside the target that now holds a `.git` entry ("now inside a
  repository of its own"): the copy leaves nested repositories out, so apply must not
  write into one that appeared after the run;
- every path, in the user's folder, still matches the base tree: same exact name, same
  content and executable bit, or still absent for an added file. Otherwise "changed
  since the run". A rename to another case or Unicode form counts as a change.

Then it writes. The bytes come from `private.git`, never from `work/`, and each blob is
hashed again against its id. Each file goes to a temporary name in its folder, then is
renamed into place. Links are recreated as links. The user's mode bits are kept, apart
from setuid, setgid and sticky, which are dropped. A new file gets the default mode
(the umask applies) and then its mode is set explicitly with `fchmod`, so a reviewed
executable bit survives a umask such as `0177` (the user's read bits decide which
exec bits it gets).
Deletions come last. Folders that deletions empty stay. The user's `.git` and index are
never touched.

Exit 0: applied; `base/` and `work/` are removed, the patch, `private.git`, the logs and
`result.json` stay. If part of them cannot be removed (a worker can leave a file with
`chflags uchg` in `work/`), apply removes what it can and still exits 0, with the full
listing and a `warning:` naming what is left. Before, that ended in exit 1 with no
listing, after every write had succeeded, and the run could never be retried. Exit 1:
it failed part-way; it prints what it wrote and keeps the run. `SIGINT`, `SIGTERM` and `SIGHUP` are ignored while apply runs, so a write is not cut
in half.

Only a `CLEAN_RESULT` (or `VERIFY_DIRTY` with `--allow-verify-dirty`, patch A only)
run with `verdict === "DONE"` is applied (see above).

## Cleanup

On macOS with Seatbelt enabled, apply invokes the synchronous `remove-run`
operation under `helper.sb` (on Linux/WSL2 with `DS_WORKER_SANDBOX=on`, under
`helper (bwrap)`) to remove only `base/` and `work/`. For an aborted
run or GC quarantine, `RUN_DIR` names that exact container. The helper empties
it and Head calls `rmdir` on the empty directory. A helper failure leaves a
warning or a GC error with the quarantine path. Head never retries recursive
cleanup outside the sandbox. Windows and trusted sandbox-off runs use direct cleanup.

## The sandbox profile, rule by rule (macOS)

The v3 zero-network Seatbelt profiles `skills/worker/sandbox/reader.sb`,
`skills/worker/sandbox/worker.sb`, and `skills/worker/sandbox/helper.sb` deny
everything by default and follow the canonical 6-stage emission order (`PLAN v1.7`
§2.4). `tests/test_sandbox_default_deny.sh` fails when any rule line across the three
profiles has no reason below, or when a reason names a rule none of the three profiles
contain.

Refusals are logged with the word ds-worker (`log show --last 10m --style compact
--predicate 'eventMessage CONTAINS "ds-worker"'`), except three that every program
causes at start and that are refused silently: the system log (`com.apple.logd`),
darwin notifications (`com.apple.system.notification_center`) and
`/dev/dtracehelper`. A missing log line does not mean an operation was allowed.

- `(deny default (with message "ds-worker"))` — everything not allowed below is refused, macOS services nobody has examined included.
- `(allow process-fork)` — shells, git and test runners start other programs.
- `(allow process-exec)` — the same; what they start stays in this sandbox (macOS refuses set-user-ID programs such as `ps` and `sudo` in any sandbox).
- `(allow file-map-executable)` — programs load libraries and native modules from wherever they can read them.
- `(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name-prefix "machdep.") (sysctl-name-prefix "vm.") (sysctl-name "kern.argmax") (sysctl-name "kern.boottime") (sysctl-name "kern.osversion") (sysctl-name "kern.osrelease") (sysctl-name "kern.ostype") (sysctl-name "kern.version") (sysctl-name "kern.hostname") (sysctl-name "kern.maxfilesperproc") (sysctl-name "kern.ngroups") (sysctl-name "kern.usrstack64") (sysctl-name "kern.secure_kernel") (sysctl-name "kern.wq_limit_cooperative_threads") (sysctl-name "kern.osproductversion") (sysctl-name "kern.bootsessionuuid") (sysctl-name "kern.hv_vmm_present") (sysctl-name "kern.memorystatus_level") (sysctl-name "kern.tcsm_available"))` — narrow named sysctl allowlist (no blanket `sysctl-read`, no `kern.` prefix) so runtimes start without exposing `KERN_PROCARGS2(ppid)`.
- `(deny process-info* (with message "ds-worker"))` — blocks inspecting parent or sibling processes outside this sandbox (combined with the narrow `sysctl-read` allowlist, closes `KERN_PROCARGS2(ppid)` parent-env leaks).
- `(allow process-info* (target same-sandbox))` — allows a sandboxed process to query itself and children it spawned inside the same sandbox.
- `(allow signal (target same-sandbox))` — a program may stop what it started, never a program outside the sandbox (the supervising agent, ds-worker, the user's apps).
- `(allow ipc-posix-sem (ipc-posix-name-prefix "/mp-"))` — Python's `multiprocessing` (Pool, Lock, Queue) names its semaphores `/mp-...`; other names are refused, and an `/mp-...` name made outside could be opened or removed only by guessing it (random, not listable).
- `(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"))` — user and group names (`id`, `ls -l`, Node's `os.userInfo()`, which throws without it); the only Mach service the sandbox allows, and it only answers lookups.
- `(deny mach-lookup (global-name "com.apple.logd") (with no-log))` — every program asks for the system log at start; refused without a log line, so the log shows the refusals that matter.
- `(deny mach-lookup (global-name "com.apple.system.notification_center") (with no-log))` — the same for darwin notifications.
- `(deny file-write-data (literal "/dev/dtracehelper") (with no-log))` — the same for the DTrace probes that programs register at start.
- `(allow file-read* (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") (regex #"^/dev/fd/"))` — minimal safe device reads and inherited descriptors.
- `(allow file-write* (literal "/dev/null") (regex #"^/dev/fd/"))` — programs throw output away to `/dev/null` or reopen already-held descriptors via `/dev/fd/N`.
- `(deny file-read* (regex #"^/dev/(tty|pty|ptmx)") (with message "ds-worker"))` — defense-in-depth terminal deny: reading the user's terminal takes keys the user types, a password included.
- `(allow file-read* (literal "/") (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/System") (subpath "/Library/Developer") (subpath "/Library/Frameworks") (subpath "/private/etc") (subpath "/private/var/db/dyld") (subpath "/private/var/db/timezone") (subpath "/private/var/select") (subpath "/opt/homebrew/bin") (subpath "/opt/homebrew/opt") (subpath "/opt/homebrew/Cellar") (subpath "/opt/homebrew/lib"))` — Stage 2 fixed system and Homebrew runtime read allowlist (plus non-recursive root literal for `dyld`).
- `(allow file-read-metadata (literal "/") (literal "/opt") (literal "/opt/homebrew") (literal "/private") (literal "/private/var") (literal "/private/var/db") (literal "/private/tmp") (literal "/etc") (literal "/var") (literal "/tmp") (literal "/Library"))` — Stage 2 metadata-only traversal on fixed system ancestors (non-recursive).
- `(deny file-read* (subpath (param "STATE_DIR")) (with message "ds-worker"))` — Stage 3 early deny on `DS_STATE_DIR` so sibling runs, `base/`, `private.git/`, and `result.json` stay blocked even when `DS_STATE_DIR` lies under an allowed outer root.
- `(deny file-write* (subpath (param "STATE_DIR")) (with message "ds-worker"))` — Stage 3 early write deny on `DS_STATE_DIR` before Stage 4 opens only the current run's narrow subpaths.
- `(allow file-read* (subpath (param "WORK")))` — Stage 4 read access to the isolated copy (`work/` or `--dir`).
- `(allow file-write* (subpath (param "WORK")))` — Stage 4 write access to the worker's copy (`worker.sb` only).
- `(allow file-read* (subpath (param "TMP")))` — Stage 4 read access to the worker run's own `$TMPDIR` (`worker.sb` only).
- `(allow file-write* (subpath (param "TMP")))` — Stage 4 write access to the worker run's own `$TMPDIR` (`worker.sb` only).
- `(allow file-read* (subpath (param "FAKE_HOME")))` — Stage 4 read-only isolated fake `HOME`/`XDG_CONFIG_HOME` separated from writable `TMP`.
- `(allow file-read* (literal (param "MKTEMP_SHIM")))` — Stage 4 read-only `run/bin/mktemp` shim literal (`worker.sb` only).
- `(allow file-read* (subpath (param "RUN_DIR")))` — Stage 4 read access scoped strictly to this single `<run>/` directory (`helper.sb` only, for capture A/B and cleanup).
- `(allow file-write* (subpath (param "RUN_DIR")))` — Stage 4 write access scoped strictly to this single `<run>/` directory (`helper.sb` only).
- `(deny file-read* (subpath "/usr/local/etc") (subpath "/usr/local/var") (subpath "/opt/homebrew/etc") (subpath "/opt/homebrew/var") (subpath "/Library/Keychains") (subpath "/Library/Application Support") (subpath "/Library/Preferences") (subpath "/private/var/db/dslocal") (with message "ds-worker"))` — Stage 6 terminal post-allow deny on sensitive system and Homebrew config/state directories (last-match-wins).

No rule allows `/dev/tty`. ds-worker starts every sandboxed step in a session of its
own (`detached`), so no step has a controlling terminal and `/dev/tty` cannot be
opened at all; the earlier profile's `/dev/tty` write allowance had nothing left to
serve and was removed.

### Toolchains measured under the profile

A typical check of each toolchain installed on the measuring Mac (2026-12-07, macOS
27.2), run in a run's copy under this profile and under the earlier `(allow default)`
profile. Nothing was widened for them.

| Toolchain | Check | This profile | Earlier profile |
| --- | --- | --- | --- |
| git 2.x (Homebrew) | `git add`, `git commit`, `git status` | pass | pass |
| node 26, npm 11 | `npm test` (`node --test`) | pass | pass |
| pnpm | `pnpm test` | pass | pass |
| TypeScript (`tsc`) | `tsc -p .` | pass | pass |
| python3 3.9 (Xcode), pytest 8.4 | `python3 -m pytest`, `multiprocessing` Pool and Lock | pass | pass |
| make, clang (Xcode) | `make` building and running a C program | pass | pass |
| ruby 2.6 | minitest | pass | pass |
| perl 5 | `prove` (Test::More) | pass | pass |
| swiftc (Xcode) | compile and run one file | `Operation not permitted` on `~/.cache/clang/ModuleCache`; passes with `-module-cache-path` in the project | same |
| swift build (SwiftPM) | build a package | fails: SwiftPM starts its own `sandbox-exec` (refused inside a sandbox); with `--disable-sandbox` and caches in the project, the link step is refused | fails |
| uv | `uv run` | `Operation not permitted` on `~/.cache/uv`; passes with `UV_CACHE_DIR` in the project | same |
| Go, Rust (cargo), a JVM | — | not installed on the measuring Mac; not measured | — |

A check that fails only inside the sandbox runs after `apply`, outside it.

### Certificate errors in `--verify`

Node verifies HTTPS certificates itself and the sandbox has zero network access by
default (`DS_VERIFY_NETWORK=none`). When `DS_VERIFY_NETWORK=loopback` is enabled in
trusted-home config, only loopback HTTP/TCP is allowed. External HTTPS commands run
after `apply`, outside the sandbox.

## Known limits

- **Parent folders between check and write.** Node has no `openat`. apply checks each
  parent folder with `lstat`, then opens or renames by path. A parent swapped for a link
  between the check and the write could be followed. Only a process writing the user's
  folder at that very moment can do that.
- **Without the sandbox** (Windows, Linux with default off, or `DS_WORKER_SANDBOX=off`) the worker can write the
  run folder too: `base/`, `private.git` and other runs. The checks above then guard
  against accidents, not against a hostile worker. Isolate the worker with bubblewrap
  and a separate account.
- A save through a temporary file and a rename that changes the case or Unicode form
  of a name shows as a delete plus an add, and apply refuses it ("apply these by
  hand"). The fold check is broader than APFS and also refuses two distinct files on
  Linux.
- A deletion of a path that is already gone is listed as written.
- **A daemon that outlives the run.** A process the worker starts in a session of its
  own (`setsid`), and whose parent has ended by the time ds-worker lists, is not found
  and can keep writing `work/` after capture. What it writes later is not applied: apply takes its bytes from the trees in
  `private.git`, so what is applied equals the reviewed patch. With the sandbox off it
  can also write elsewhere (see above).
- **Ignore rules match without the index.** `check-ignore --no-index` ignores whether a
  file is tracked, so a tracked file under an ignored folder (force-added `dist/`) is
  listed in `ignored` and not applied. It is listed, so nothing is hidden; apply it by
  hand.

## Linux and WSL2 sandbox (`bwrap`)

On Linux and WSL2, setting `DS_WORKER_SANDBOX=on` enables the bubblewrap (`bwrap`) OS
sandbox backend (`result.sandbox = "v3-bwrap"`). `DS_WORKER_SANDBOX=on` is allowed in
both the trusted home config (`~/.config/ds-worker/config`) and redirected
`--config` / `DS_CONFIG` / `XDG_CONFIG_HOME` config files; a redirected `on` keeps
sandboxing on even if the trusted home config sets `off`. `DS_WORKER_SANDBOX=off` and
`DS_VERIFY_NETWORK=loopback` are trusted home config only and are rejected in redirected
configs. On native Windows 11, OS sandboxing is unavailable and explicit
`DS_WORKER_SANDBOX=on` is unsupported. The default on Linux remains `off` unless
explicitly enabled in config; `ds-doctor --offline` probes `reader (bwrap)`,
`worker (bwrap)`, and `helper (bwrap)` when enabled, and prints an informational hint
when `bwrap` is on `PATH` while off.

- **Default-deny filesystem layout**: `bwrap` mounts explicit read-only system roots
  (`/usr`, `/etc`, adaptive `--symlink` or `--ro-bind` for `/bin`, `/sbin`, `/lib`,
  `/lib64`, plus `/lib32` and `/libx32` when present), read-only masked `/usr/local/etc`
  and `/usr/local/var` when present as real directories (`--tmpfs` + `--remount-ro`), minimal `/dev`,
  private `/proc`, private `--tmpfs /tmp`, derived user-space toolchains (read-only),
  trusted runner files (read-only), and role-scoped binds (`reader`: read-only `work`
  and `fakeHome`; `worker`: read-write `work` and `tmp`, read-only `fakeHome`; `helper`:
  read-write `runDir`), followed by `--remount-ro /`. Host `$HOME`, sibling runs,
  `base/`, and `private.git/` are hidden (`ENOENT`) and writes outside allowed binds
  fail with `EROFS`.
- **Namespace and network isolation**: Every profile runs with `--die-with-parent`,
  `--new-session`, `--unshare-pid`, `--unshare-ipc`, `--unshare-uts`,
  `--unshare-cgroup-try`, `--unshare-net`, and `--clearenv`. Because `--unshare-net`
  creates a private network namespace, external network and host `127.0.0.1` are
  unreachable while in-sandbox loopback tests can still bind and connect to their own
  ephemeral `127.0.0.1` ports.
- **Troubleshooting**: If `bwrap` is missing, install `bubblewrap` (for example
  `sudo apt install bubblewrap`). On Ubuntu 24.04+ hosts where
  `kernel.apparmor_restrict_unprivileged_userns=1` blocks unprivileged user namespaces,
  install or enable the `bubblewrap` AppArmor profile, or set `DS_WORKER_SANDBOX=off`
  in `~/.config/ds-worker/config`. Note that a redirected config's
  `DS_WORKER_SANDBOX=on` still keeps sandboxing on even if the trusted home config sets
  `off`; clear or remove that redirected setting as well when disabling the sandbox.
