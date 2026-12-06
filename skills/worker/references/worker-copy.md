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
- `tmp/` — the run's `TMPDIR` (sandbox on).
- `opencode/` — the run's OpenCode data and state (sandbox on).
- `bin/` — the `mktemp` shim (sandbox on).
- `worker.ndjson`, `worker.stderr`, `worker.verify` — the logs.
- `change.patch` and `result.json`.

The read-only roles have no run folder; their logs are `runs/<stamp>-<role>.*`.

## The copy

The copied root is the top folder of the git repository that holds `--dir`; if `--dir`
is in no repository, it is `--dir` itself. A whole repository is copied so that the
worker's tools see the project as it is, and `apply` can name every path from one root.

Files are copied with copy-on-write where the file system supports it
(`COPYFILE_FICLONE`). On APFS that costs next to nothing; on Linux ext4 it is a full
copy. Ignored files such as `node_modules` and `.env` are copied, so `--verify` works.
The worker can read them, as it could in the user's folder.

Not copied, and listed in `excluded` with a reason:

| What | `reason` |
|---|---|
| the top `.git` | `repository metadata` |
| a folder that holds a `.git` entry (submodule, nested repository) | `a repository of its own` |
| `DS_STATE_DIR`, when it lies inside the copied root | `ds-worker state` |
| FIFOs, sockets, devices | `not a regular file` |
| a name that is not valid UTF-8 (Linux) | `name is not valid UTF-8` |

Refused before anything is copied (exit 2): `--dir` equal to `/`, to `$HOME` or to an
ancestor of `$HOME`, or a `--dir` whose repository is the home folder (the copy would be
the whole home folder); a `--dir` inside `DS_STATE_DIR`; `--session` and `--continue`.
For every role, a `--dir` that names another folder than its real path (`..` after a
link) is refused, so the folder that is checked is the folder that is used.

`work/.git` is a throwaway repository: a `git clone --shared` of the user's repository,
with `HEAD` read into its index and its push URL set to `/dev/null/ds-worker-copy`. The
worker sees the history and `git diff`. ds-worker never reads it: it can hold anything
the worker wrote.

The worker role removes every inherited `GIT_*` variable before it starts, so the
worker's and `--verify`'s git see none of them. Otherwise a caller's `GIT_DIR` or
`GIT_WORK_TREE` would lead them to the user's repository. The cost: `GIT_SSH_COMMAND`,
`GIT_ASKPASS`, `GIT_SSL_CAINFO` and `GIT_AUTHOR_*` do not reach them either, so a
`--verify` that fetches private git dependencies may fail.

`SIGINT`, `SIGTERM` or `SIGHUP` before the run starts removes the run folder and exits
130. A sandbox that cannot be applied, or a failed agent check, also removes it.

## Capture

Capture runs after the run and `--verify` have ended and their process groups were
stopped, so nothing changes `work/` while it reads.

1. Candidates: `work/` is scanned again and compared with the scan taken right after
   the copy (type, inode, ctime, size, mode of every entry). This does not ask git, so
   skip-worktree, `info/exclude`, `.gitignore` and a missing `HEAD` cannot hide a change.
2. Each candidate is hashed from `base/` and from `work/` into `private.git` with
   `git hash-object -w --no-filters`; links are stored as links. An entry exists only if
   its exact name is in its folder's listing, so on a case-insensitive file system a
   rename to another case or Unicode form shows as a delete plus an add.
3. Two trees are written, and `change.patch` is `git diff --binary --full-index
   --no-renames` between them. `patch_sha256` is its hash; `result.json` records
   `base_tree` and `work_tree` as well.

`changed_files` is every path whose content, type or executable bit differs between
`base/` and `work/`, ignored files included, `excluded` paths left out. Folders are not
listed: an empty folder the worker made is not captured. A path git refuses to store
(a name it treats as its own metadata) is moved to `excluded`.

ds-worker's own git runs only against `private.git`, with `--git-dir`,
`core.hooksPath=/dev/null`, `core.fsmonitor=false`, `--no-ext-diff`, `--no-textconv`,
`--no-filters`, and an environment without any inherited `GIT_*`, with
`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_COUNT=0` and
`GIT_ATTR_NOSYSTEM=1`. Reason: a clean filter or fsmonitor from the user's config, a
commondir or a gitlink ran inside ds-worker's git when it read the worker's folder
(found in review). It never runs git in `work/`.

A capture that fails, for example on a file the worker left unreadable, makes the run
`FAILED`, exit 1, unless 3, 124 or 130 applies. The error is in `errors`, the capture
fields are null, and `result.json` is still written. Such a run cannot be applied.

## Flagged paths

`flagged` lists the changed paths that make a tool run code later. `apply` refuses them
without `--allow-flagged`:

- any path component starting with `.git`: `.gitattributes`, `.gitmodules`, `.github/**`;
- any component named `.opencode`, `.vscode`, `.idea`, `.claude` or `.husky`;
- a file named `opencode.json`, `opencode.jsonc`, `.envrc`, `.mcp.json`,
  `.pre-commit-config.yaml`, `.npmrc` or `package.json`, at any depth.

Names are compared after NFKC, removal of invisible format characters, and case folding,
because APFS opens `.GitAttributes` or `package.jſon` (long s) as the flagged name; `ſ`
counts as `s`, `K` (Kelvin sign) as `k`.

## `ds-worker apply <run> [--allow-flagged]`

`<run>` is the result's `run`, a folder name under `DS_STATE_DIR/runs`, or a path to such
a folder (anything with a `/` is taken as a path). The target is the copied root that
`result.json` names.

Before it writes anything, apply checks the following. Any failure is exit 2 with nothing
written:

- `result.json` is readable and names complete capture fields; `base/` and `work/` are
  still there (a run that was applied has neither);
- `change.patch` hashes to `patch_sha256`, and the diff of the recorded trees in
  `private.git` hashes to it too; the tree's paths equal `changed_files`;
- the target is still a folder at that path, not a link;
- no unsafe path (absolute, empty part, `.`, `..`), no path inside a `.git`, nothing but
  files and links;
- no flagged path, unless `--allow-flagged`;
- no two paths that fold to the same name, and no file and folder that swap places
  ("apply these by hand");
- no link with an empty target or a NUL byte;
- no parent folder in the user's folder that became a link or a file;
- every path, in the user's folder, still matches the base tree: same exact name, same
  content and executable bit, or still absent for an added file. Otherwise "changed
  since the run". A rename to another case or Unicode form counts as a change.

Then it writes. The bytes come from `private.git`, never from `work/`, and each blob is
hashed again against its id. Each file goes to a temporary name in its folder, then is
renamed into place. Links are recreated as links. The user's mode bits are kept, apart
from setuid, setgid and sticky, which are dropped; a new file gets the default mode.
Deletions come last. Folders that deletions empty stay. The user's `.git` and index are
never touched.

Exit 0: applied; `base/` and `work/` are removed, the patch, `private.git`, the logs and
`result.json` stay. Exit 1: it failed part-way; it prints what it wrote and keeps the
run. `SIGINT`, `SIGTERM` and `SIGHUP` are ignored while apply runs, so a write is not cut
in half.

apply does not look at the outcome. A run that ended with 5, 124 or 130 can be applied
after review, on purpose.

## Known limits

- **Parent folders between check and write.** Node has no `openat`. apply checks each
  parent folder with `lstat`, then opens or renames by path. A parent swapped for a link
  between the check and the write could be followed. Only a process writing the user's
  folder at that very moment can do that.
- **Without the sandbox** (Linux, or `DS_WORKER_SANDBOX=off`) the worker can write the
  run folder too: `base/`, `private.git` and other runs. The checks above then guard
  against accidents, not against a hostile worker. Isolate the worker with bubblewrap
  and a separate account.
- A save through a temporary file and a rename that changes the case or Unicode form
  of a name shows as a delete plus an add, and apply refuses it ("apply these by
  hand"). The fold check is broader than APFS and also refuses two distinct files on
  Linux.
- A deletion of a path that is already gone is listed as written.
