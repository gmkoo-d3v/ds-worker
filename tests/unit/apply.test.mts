import "./isolated-env.mts";
import { test } from "node:test";
import assert from "node:assert/strict";
import cp, { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LockHeldError,
  STAGED_RESULT_FILENAME,
  applyNamed,
  applyRun,
  inspectLock,
  isProcessAliveNonZombie,
  lock,
  promoteStagedResultFile,
  readLifecycle,
  writeLifecycle,
} from "../../src/apply/apply.mts";
import { capture } from "../../src/workspace/capture.mts";
import { prepareRunInto } from "../../src/workspace/isolated-copy.mts";

const APPLY_MODULE_URL = new URL("../../src/apply/apply.mjs", import.meta.url).href;

function initGitRepo(repo: string, initialFiles: Record<string, string>): void {
  mkdirSync(repo, { recursive: true });
  for (const [rel, content] of Object.entries(initialFiles)) {
    const abs = join(repo, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  const runGit = (args: string[]): void => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" });
    assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  };
  runGit(["init", "-q"]);
  runGit(["add", "."]);
  runGit(["commit", "-qm", "init"]);
}

function createFinalizedWorkerRun(
  stateDir: string,
  repo: string,
  runName: string,
  mutateWork: (work: string) => void,
): string {
  const runsDir = join(stateDir, "runs");
  mkdirSync(runsDir, { recursive: true, mode: 0o700 });
  const runDir = join(runsDir, runName);
  const prep = prepareRunInto(runDir, stateDir, repo);
  mutateWork(prep.work);
  const cap = capture(prep.run, prep.before, prep.excluded, prep.ignoreRules);
  const canonicalRun = realpathSync.native(prep.run);
  const record = {
    schema_version: 2,
    role: "worker",
    run: runName,
    outcome: "CLEAN_RESULT",
    execution: "completed",
    verdict: "DONE",
    exit: 0,
    status: "completed",
    errors: [],
    sweep_ok: true,
    survivors: [],
    changed_files: cap.changed,
    excluded: cap.excluded,
    flagged: cap.flagged,
    ignored: cap.ignored,
    patch: join(canonicalRun, "change.patch"),
    patch_sha256: cap.sha256,
    base_tree: cap.baseTree,
    work_tree: cap.workTree,
    verify: null,
    verify_changes: null,
    target: prep.target,
    prefix: prep.prefix,
  };
  writeFileSync(join(prep.run, "result.json"), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  writeLifecycle(prep.run, "finalized");
  return prep.run;
}

test("applyRun cleanly applies creates, edits, executable bits, symlinks, and deletes", { skip: process.platform === "win32" }, () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-apply-basic-")));
  const stateDir = join(root, "state");
  const repo = join(root, "repo");
  try {
    initGitRepo(repo, {
      "keep.txt": "old\n",
      "delete-me.txt": "bye\n",
    });
    const runDir = createFinalizedWorkerRun(stateDir, repo, "run-basic", (work) => {
      writeFileSync(join(work, "keep.txt"), "new\n");
      mkdirSync(join(work, "nested", "dir"), { recursive: true });
      const script = join(work, "nested", "dir", "tool.sh");
      writeFileSync(script, "#!/bin/sh\necho ok\n");
      chmodSync(script, 0o755);
      symlinkSync("keep.txt", join(work, "link-to-keep"));
      unlinkSync(join(work, "delete-me.txt"));
    });

    const applied = applyRun(runDir, repo, false, stateDir, false, "off");
    assert.equal(applied.code, 0, applied.message);
    assert.equal(readFileSync(join(repo, "keep.txt"), "utf8"), "new\n");
    assert.equal(readFileSync(join(repo, "nested", "dir", "tool.sh"), "utf8"), "#!/bin/sh\necho ok\n");
    assert.equal((statSync(join(repo, "nested", "dir", "tool.sh")).mode & 0o111) !== 0, true);
    assert.equal(readlinkSync(join(repo, "link-to-keep")), "keep.txt");
    assert.equal(existsSync(join(repo, "delete-me.txt")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("holder() and readRecord() never hang on FIFOs and never follow symlinks", { skip: process.platform === "win32" }, () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-apply-fifo-")));
  const stateDir = join(root, "state");
  const locksDir = join(stateDir, "locks");
  const runsDir = join(stateDir, "runs");
  mkdirSync(locksDir, { recursive: true, mode: 0o700 });
  mkdirSync(runsDir, { recursive: true, mode: 0o700 });

  const mkfifo = (p: string): void => {
    const r = spawnSync("mkfifo", [p], { encoding: "utf8" });
    assert.equal(r.status, 0, `mkfifo failed: ${r.stderr}`);
  };

  try {
    // 1. FIFO at locks/<hash>/pid must not hang inspectLock or lock()
    const keyFifo = join(root, "key-fifo");
    const hashFifo = createHash("sha256").update(keyFifo).digest("hex");
    const lockFifoDir = join(locksDir, hashFifo);
    mkdirSync(lockFifoDir, { mode: 0o700 });
    mkfifo(join(lockFifoDir, "pid"));

    const t0 = performance.now();
    const infoFifo = inspectLock(stateDir, keyFifo);
    assert.equal(infoFifo.held, true);
    assert.equal(infoFifo.pid, null);
    assert.throws(() => lock(stateDir, keyFifo, "fifo-test", [], "apply"), LockHeldError);
    assert.ok(performance.now() - t0 < 2000, "FIFO lock pid must not hang");

    // 2. Symlink at locks/<hash>/pid must not follow target
    const outsideSecret = join(root, "outside-pid.txt");
    writeFileSync(outsideSecret, `${process.pid} tok worker\n`);
    const keySym = join(root, "key-sym");
    const hashSym = createHash("sha256").update(keySym).digest("hex");
    const lockSymDir = join(locksDir, hashSym);
    mkdirSync(lockSymDir, { mode: 0o700 });
    symlinkSync(outsideSecret, join(lockSymDir, "pid"));

    const infoSym = inspectLock(stateDir, keySym);
    assert.equal(infoSym.held, true);
    assert.equal(infoSym.pid, null);
    assert.throws(() => lock(stateDir, keySym, "sym-test", [], "apply"), LockHeldError);

    // 3. FIFO at runs/<run>/result.json must not hang applyNamed
    const runFifo = join(runsDir, "run-fifo");
    mkdirSync(runFifo, { mode: 0o700 });
    mkfifo(join(runFifo, "result.json"));
    const t1 = performance.now();
    const resFifo = applyNamed(stateDir, "run-fifo", root, false, false, "off");
    assert.equal(resFifo.code, 2);
    assert.ok(performance.now() - t1 < 2000, "FIFO result.json must not hang applyNamed");

    // 4. Symlink at runs/<run>/result.json must be refused without reading outside target
    const outsideResult = join(root, "outside-result.json");
    writeFileSync(outsideResult, JSON.stringify({ target: root }));
    const runSym = join(runsDir, "run-sym");
    mkdirSync(runSym, { mode: 0o700 });
    symlinkSync(outsideResult, join(runSym, "result.json"));
    const resSym = applyNamed(stateDir, "run-sym", root, false, false, "off");
    assert.equal(resSym.code, 2);
    assert.match(resSym.message, /symlink/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parallel lock() contention never throws spurious ENOTEMPTY on atomic release", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-apply-lockrace-")));
  const stateDir = join(root, "state");
  mkdirSync(join(stateDir, "locks"), { recursive: true, mode: 0o700 });
  const key = join(root, "contended-key");

  const workerScript = `
    import { lock, LockHeldError } from ${JSON.stringify(APPLY_MODULE_URL)};
    const [stateDir, key] = process.argv.slice(1);
    let acquired = 0;
    let deadline = Date.now() + 10000;
    while (acquired < 20 && Date.now() < deadline) {
      const warnings = [];
      let release = null;
      try {
        release = lock(stateDir, key, "contended", warnings, "worker");
      } catch (err) {
        if (err instanceof LockHeldError) {
          await new Promise((r) => setTimeout(r, 1 + Math.floor(Math.random() * 3)));
          continue;
        }
        console.error("UNEXPECTED_LOCK_ERR:", err);
        process.exit(2);
      }
      acquired += 1;
      await new Promise((r) => setTimeout(r, 1));
      try {
        release();
      } catch (err) {
        console.error("UNEXPECTED_RELEASE_ERR:", err);
        process.exit(3);
      }
      if (warnings.length > 0) {
        console.error("UNEXPECTED_WARNINGS:", warnings);
        process.exit(4);
      }
    }
    if (acquired < 20) {
      console.error("ACQUIRED_TOO_FEW:", acquired);
      process.exit(5);
    }
  `;

  try {
    const children = Array.from({ length: 6 }, () =>
      new Promise<{ code: number | null; stderr: string }>((resolve) => {
        const c = spawn(process.execPath, ["--input-type=module", "-e", workerScript, stateDir, key], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stderr = "";
        c.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
        c.on("close", (code) => resolve({ code, stderr }));
      }),
    );
    const results = await Promise.all(children);
    for (const r of results) {
      assert.equal(r.code, 0, `lock worker failed (code=${r.code}): ${r.stderr}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("applyRun defends writes and deletes against concurrent ancestor symlink swap (multi-round)", { skip: process.platform === "win32" }, async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-apply-toctou-")));
  const swapWatcherScript = `
    import { existsSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
    const [readyFile, repoA, backupA, triggerFile, outsideVictim, mode] = process.argv.slice(1);
    writeFileSync(readyFile, "ready");
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const ready = mode === "delete" ? !existsSync(triggerFile) : existsSync(triggerFile);
      if (ready) {
        try {
          renameSync(repoA, backupA);
          symlinkSync(outsideVictim, repoA);
        } catch {}
        break;
      }
    }
  `;
  const macSwapPy = `
import ctypes, os, sys, time
ready, repo_a, link_a, trigger, mode = sys.argv[1:]
open(ready, "w").write("ready")
renamex = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True).renamex_np
RENAME_SWAP = 2
t0 = time.time()
while time.time() - t0 < 8.0:
    ready_now = (not os.path.exists(trigger)) if mode == "delete" else os.path.exists(trigger)
    if ready_now:
        renamex(os.fsencode(repo_a), os.fsencode(link_a), RENAME_SWAP)
        break
`;
  const hasMacSwap = process.platform === "darwin" && existsSync("/usr/bin/python3");

  const spawnSwapper = async (
    rRoot: string,
    repoA: string,
    triggerFile: string,
    outsideVictim: string,
    mode: "write" | "delete",
    useAtomic: boolean,
  ): Promise<ReturnType<typeof spawn>> => {
    const readyFile = join(rRoot, "watcher.ready");
    let watcher: ReturnType<typeof spawn>;
    if (useAtomic && hasMacSwap) {
      const linkA = join(rRoot, "a.link");
      symlinkSync(outsideVictim, linkA);
      watcher = spawn("/usr/bin/python3", ["-c", macSwapPy, readyFile, repoA, linkA, triggerFile, mode], {
        stdio: "ignore",
      });
    } else {
      watcher = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          swapWatcherScript,
          readyFile,
          repoA,
          join(rRoot, "a-backup"),
          triggerFile,
          outsideVictim,
          mode,
        ],
        { stdio: "ignore" },
      );
    }
    for (let w = 0; w < 200 && !existsSync(readyFile); w += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(existsSync(readyFile), true, "swapper did not start");
    return watcher;
  };

  try {
    // Part A: 6 rounds of 300-file deep write apply under a/b/c/d/e/f/g/h/f*.txt
    let writeAborts = 0;
    for (let round = 0; round < 6; round += 1) {
      const rRoot = join(root, `write-round-${round}`);
      const stateDir = join(rRoot, "state");
      const repo = join(rRoot, "repo");
      const deepRel = "a/b/c/d/e/f/g/h";
      const outsideVictim = join(rRoot, "outsideVictim");
      mkdirSync(join(outsideVictim, "b/c/d/e/f/g/h"), { recursive: true });
      initGitRepo(repo, { [`${deepRel}/seed.txt`]: "seed\n" });

      const runDir = createFinalizedWorkerRun(stateDir, repo, `run-w-${round}`, (work) => {
        for (let i = 0; i < 300; i += 1) {
          const fname = `f${String(i).padStart(4, "0")}.txt`;
          writeFileSync(join(work, deepRel, fname), `payload-${round}-${i}\n`);
        }
      });

      const triggerIdx = 2 + round * 2;
      const triggerFile = join(repo, deepRel, `f${String(triggerIdx).padStart(4, "0")}.txt`);
      const watcher = await spawnSwapper(rRoot, join(repo, "a"), triggerFile, outsideVictim, "write", round % 2 === 1);

      const applied = applyRun(runDir, repo, false, stateDir, false, "off");
      await new Promise((r) => watcher.once("close", r));

      const victimLeafDir = join(outsideVictim, "b/c/d/e/f/g/h");
      const victimEntries = readdirSync(victimLeafDir);
      assert.deepEqual(
        victimEntries,
        [],
        `round ${round}: apply leaked files into outsideVictim: ${JSON.stringify(victimEntries)} (code=${applied.code})`,
      );
      if (applied.code !== 0) writeAborts += 1;
    }
    assert.ok(writeAborts >= 4, `expected swapper to trigger mid-apply aborts in >=4/6 write rounds, got ${writeAborts}`);

    // Part B: 4 rounds of deep delete apply under a/b/c/d/e/f/g/h/d*.txt
    let deleteAborts = 0;
    for (let round = 0; round < 4; round += 1) {
      const rRoot = join(root, `delete-round-${round}`);
      const stateDir = join(rRoot, "state");
      const repo = join(rRoot, "repo");
      const deepRel = "a/b/c/d/e/f/g/h";
      const outsideVictim = join(rRoot, "outsideVictim");
      const victimLeafDir = join(outsideVictim, "b/c/d/e/f/g/h");
      mkdirSync(victimLeafDir, { recursive: true });

      const initial: Record<string, string> = {};
      for (let i = 0; i < 200; i += 1) {
        const fname = `d${String(i).padStart(4, "0")}.txt`;
        initial[`${deepRel}/${fname}`] = `orig-${i}\n`;
        writeFileSync(join(victimLeafDir, fname), `canary-${i}\n`);
      }
      initGitRepo(repo, initial);

      const runDir = createFinalizedWorkerRun(stateDir, repo, `run-d-${round}`, (work) => {
        for (let i = 0; i < 200; i += 1) {
          unlinkSync(join(work, deepRel, `d${String(i).padStart(4, "0")}.txt`));
        }
      });

      const triggerIdx = 2 + round * 2;
      const triggerFile = join(repo, deepRel, `d${String(triggerIdx).padStart(4, "0")}.txt`);
      const watcher = await spawnSwapper(rRoot, join(repo, "a"), triggerFile, outsideVictim, "delete", round % 2 === 1);

      const applied = applyRun(runDir, repo, false, stateDir, false, "off");
      await new Promise((r) => watcher.once("close", r));

      const surviving = readdirSync(victimLeafDir);
      assert.equal(
        surviving.length,
        200,
        `delete round ${round}: apply deleted ${200 - surviving.length} canary files in outsideVictim!`,
      );
      if (applied.code !== 0) deleteAborts += 1;
    }
    assert.ok(deleteAborts >= 2, `expected swapper to trigger mid-apply aborts in >=2/4 delete rounds, got ${deleteAborts}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("applyRun closes deterministic pre-unlinkSync, pre-openSync, and pre-renameSync TOCTOU via pinned cwd vnode", { skip: process.platform === "win32" }, () => {
  const req = createRequire(import.meta.url);
  const fsCjs = req("node:fs") as {
    lstatSync: typeof import("node:fs").lstatSync;
    renameSync: typeof import("node:fs").renameSync;
    symlinkSync: typeof import("node:fs").symlinkSync;
    rmdirSync: typeof import("node:fs").rmdirSync;
  };
  const origLstat = fsCjs.lstatSync;
  const origCwd = process.cwd();
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-apply-det-toctou-")));

  const withLstatHook = (hook: (p: unknown, result: unknown) => void, body: () => void): void => {
    fsCjs.lstatSync = (function (this: unknown, p: Parameters<typeof origLstat>[0], opts?: Parameters<typeof origLstat>[1]) {
      const res = origLstat.call(this, p, opts as never);
      hook(p, res);
      return res;
    }) as typeof origLstat;
    syncBuiltinESMExports();
    try {
      body();
    } finally {
      fsCjs.lstatSync = origLstat;
      syncBuiltinESMExports();
    }
  };

  try {
    const deepRel = "a/b/c/d/e/f/g/h";

    // 1. Deterministic swap immediately before unlinkSync(leaf)
    {
      const rRoot = join(root, "det-unlink");
      const stateDir = join(rRoot, "state");
      const repo = join(rRoot, "repo");
      const outsideVictim = join(rRoot, "outsideVictim");
      const victimLeaf = join(outsideVictim, "b/c/d/e/f/g/h");
      mkdirSync(victimLeaf, { recursive: true });
      writeFileSync(join(victimLeaf, "d0000.txt"), "CANARY_INTACT\n");
      initGitRepo(repo, { [`${deepRel}/d0000.txt`]: "orig\n" });
      const runDir = createFinalizedWorkerRun(stateDir, repo, "run-det-del", (work) => {
        unlinkSync(join(work, deepRel, "d0000.txt"));
      });

      let leafChecks = 0;
      let swapped = false;
      let applied = { code: 0 as 0 | 1 | 2, written: [] as string[], message: "" };
      withLstatHook((p) => {
        if (String(p) === "d0000.txt") {
          leafChecks += 1;
          if (leafChecks === 2 && !swapped) {
            swapped = true;
            fsCjs.renameSync(join(repo, "a"), join(rRoot, "a-backup"));
            fsCjs.symlinkSync(outsideVictim, join(repo, "a"));
          }
        }
      }, () => {
        applied = applyRun(runDir, repo, false, stateDir, false, "off");
      });

      assert.equal(swapped, true, "pre-unlinkSync hook must have fired");
      assert.equal(applied.code, 1, `expected partial failure abort, got: ${applied.message}`);
      assert.equal(readFileSync(join(victimLeaf, "d0000.txt"), "utf8"), "CANARY_INTACT\n");
      assert.equal(process.cwd(), origCwd);
    }

    // 2. Deterministic swap immediately before openSync(tempLeaf)
    {
      const rRoot = join(root, "det-open");
      const stateDir = join(rRoot, "state");
      const repo = join(rRoot, "repo");
      const outsideVictim = join(rRoot, "outsideVictim");
      const victimLeaf = join(outsideVictim, "b/c/d/e/f/g/h");
      mkdirSync(victimLeaf, { recursive: true });
      initGitRepo(repo, { [`${deepRel}/seed.txt`]: "seed\n" });
      const runDir = createFinalizedWorkerRun(stateDir, repo, "run-det-open", (work) => {
        writeFileSync(join(work, deepRel, "f0000.txt"), "SECRET_PAYLOAD\n");
      });

      const targetDeepDir = join(repo, deepRel);
      let sawExistingLeaf = false;
      let deepChecksAfterLeaf = 0;
      let swapped = false;
      let applied = { code: 0 as 0 | 1 | 2, written: [] as string[], message: "" };
      withLstatHook((p) => {
        if (String(p) === "f0000.txt") {
          sawExistingLeaf = true;
          return;
        }
        if (sawExistingLeaf && !swapped && String(p) === targetDeepDir) {
          deepChecksAfterLeaf += 1;
          // In verifyChain(), lstatSync(dir) is called twice (in-loop + final check right before openSync)
          if (deepChecksAfterLeaf === 2) {
            swapped = true;
            fsCjs.renameSync(join(repo, "a"), join(rRoot, "a-backup"));
            fsCjs.symlinkSync(outsideVictim, join(repo, "a"));
          }
        }
      }, () => {
        applied = applyRun(runDir, repo, false, stateDir, false, "off");
      });

      assert.equal(swapped, true, "pre-openSync hook must have fired");
      assert.equal(applied.code, 1, `expected partial failure abort, got: ${applied.message}`);
      assert.deepEqual(readdirSync(victimLeaf), []);
      assert.equal(process.cwd(), origCwd);
    }

    // 3. Deterministic swap immediately before renameSync(tempLeaf, leaf)
    {
      const rRoot = join(root, "det-rename");
      const stateDir = join(rRoot, "state");
      const repo = join(rRoot, "repo");
      const outsideVictim = join(rRoot, "outsideVictim");
      const victimLeaf = join(outsideVictim, "b/c/d/e/f/g/h");
      mkdirSync(victimLeaf, { recursive: true });
      initGitRepo(repo, { [`${deepRel}/seed.txt`]: "seed\n" });
      const runDir = createFinalizedWorkerRun(stateDir, repo, "run-det-rename", (work) => {
        writeFileSync(join(work, deepRel, "f0001.txt"), "RENAME_PAYLOAD\n");
      });

      let tempChecks = 0;
      let swapped = false;
      let applied = { code: 0 as 0 | 1 | 2, written: [] as string[], message: "" };
      withLstatHook((p) => {
        if (String(p).startsWith(".ds-worker-")) {
          tempChecks += 1;
          if (tempChecks === 2 && !swapped) {
            swapped = true;
            fsCjs.renameSync(join(repo, "a"), join(rRoot, "a-backup"));
            fsCjs.symlinkSync(outsideVictim, join(repo, "a"));
          }
        }
      }, () => {
        applied = applyRun(runDir, repo, false, stateDir, false, "off");
      });

      assert.equal(swapped, true, "pre-renameSync hook must have fired");
      assert.equal(applied.code, 1, `expected partial failure abort, got: ${applied.message}`);
      assert.deepEqual(readdirSync(victimLeaf), []);
      assert.equal(process.cwd(), origCwd);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("atomic lock release propagates EACCES on rmdirSync matching LOCK_DIR prefix and warns cleanly", () => {
  const req = createRequire(import.meta.url);
  const fsCjs = req("node:fs") as {
    lstatSync: typeof import("node:fs").lstatSync;
    renameSync: typeof import("node:fs").renameSync;
    symlinkSync: typeof import("node:fs").symlinkSync;
    rmdirSync: typeof import("node:fs").rmdirSync;
  };
  const origRmdir = fsCjs.rmdirSync;
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-apply-lockwarn-")));
  const stateDir = join(root, "state");
  const repo = join(root, "repo");
  try {
    initGitRepo(repo, { "a.txt": "before\n" });
    const runDir = createFinalizedWorkerRun(stateDir, repo, "run-warn", (work) => {
      writeFileSync(join(work, "a.txt"), "after\n");
    });
    const lockPrefix = join(stateDir, "locks", createHash("sha256").update(repo).digest("hex"));
    let hit = false;
    fsCjs.rmdirSync = (function (this: unknown, p: Parameters<typeof origRmdir>[0], opts?: Parameters<typeof origRmdir>[1]) {
      if (!hit && String(p).startsWith(lockPrefix)) {
        hit = true;
        const err = Object.assign(new Error("EACCES"), { code: "EACCES" });
        throw err;
      }
      return origRmdir.call(this, p, opts as never);
    }) as typeof origRmdir;
    syncBuiltinESMExports();
    let applied;
    try {
      applied = applyRun(runDir, repo, false, stateDir, false, "off");
    } finally {
      fsCjs.rmdirSync = origRmdir;
      syncBuiltinESMExports();
    }
    assert.equal(hit, true, "rmdirSync hook should match ${lockDir}.release-*");
    assert.equal(applied.code, 0);
    assert.ok(applied.message.includes("warning: a lock could not be released:"), applied.message);
    assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "after\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Astra #1 + Kimi F1: applyRun refuses post-preflight leaf drift on M, A (file & symlink), D, mode, and symlink without clobbering", { skip: process.platform === "win32" }, () => {
  const req = createRequire(import.meta.url);
  const fsCjs = req("node:fs") as {
    renameSync: typeof import("node:fs").renameSync;
    lstatSync: typeof import("node:fs").lstatSync;
  };
  const origRename = fsCjs.renameSync;
  const origLstat = fsCjs.lstatSync;
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-apply-leaf-drift-")));

  const runAfterApplyingLifecycle = (
    runDir: string,
    onApplying: () => void,
    body: () => void,
  ): void => {
    const lifecycleFile = join(runDir, "lifecycle.json");
    let fired = false;
    fsCjs.renameSync = (function (this: unknown, from: Parameters<typeof origRename>[0], to: Parameters<typeof origRename>[1]) {
      const res = origRename.call(this, from, to);
      if (!fired && String(to) === lifecycleFile) {
        fired = true;
        onApplying();
      }
      return res;
    }) as typeof origRename;
    syncBuiltinESMExports();
    try {
      body();
    } finally {
      fsCjs.renameSync = origRename;
      syncBuiltinESMExports();
    }
    assert.equal(fired, true, "lifecycle applying hook must have fired");
  };

  try {
    // 1. M a mutated after preflight -> refused without clobbering a, written=[]
    {
      const rRoot = join(root, "drift-m");
      const stateDir = join(rRoot, "state");
      const repo = join(rRoot, "repo");
      initGitRepo(repo, { a: "base-a\n", c: "base-c\n" });
      const runDir = createFinalizedWorkerRun(stateDir, repo, "run-drift-m", (work) => {
        writeFileSync(join(work, "a"), "patch-a\n");
        writeFileSync(join(work, "b"), "patch-b\n");
        unlinkSync(join(work, "c"));
      });
      let applied = { code: 0 as 0 | 1 | 2, written: [] as string[], message: "" };
      runAfterApplyingLifecycle(runDir, () => {
        writeFileSync(join(repo, "a"), "user-concurrent-a\n");
      }, () => {
        applied = applyRun(runDir, repo, false, stateDir, false, "off");
      });
      assert.equal(applied.code, 1, applied.message);
      assert.deepEqual(applied.written, []);
      assert.equal(readFileSync(join(repo, "a"), "utf8"), "user-concurrent-a\n");
      assert.equal(existsSync(join(repo, "b")), false);
      assert.equal(readFileSync(join(repo, "c"), "utf8"), "base-c\n");
      assert.equal(readLifecycle(runDir)?.state, "partial");
      assert.equal(readdirSync(repo).some((f) => f.startsWith(".ds-worker-")), false);
    }

    // 2. A b created by user after preflight -> a written, b preserved, c untouched
    {
      const rRoot = join(root, "drift-a");
      const stateDir = join(rRoot, "state");
      const repo = join(rRoot, "repo");
      initGitRepo(repo, { a: "base-a\n", c: "base-c\n" });
      const runDir = createFinalizedWorkerRun(stateDir, repo, "run-drift-a", (work) => {
        writeFileSync(join(work, "a"), "patch-a\n");
        writeFileSync(join(work, "b"), "patch-b\n");
        unlinkSync(join(work, "c"));
      });
      let applied = { code: 0 as 0 | 1 | 2, written: [] as string[], message: "" };
      runAfterApplyingLifecycle(runDir, () => {
        writeFileSync(join(repo, "b"), "user-created-b\n");
      }, () => {
        applied = applyRun(runDir, repo, false, stateDir, false, "off");
      });
      assert.equal(applied.code, 1, applied.message);
      assert.deepEqual(applied.written, ["a"]);
      assert.equal(readFileSync(join(repo, "a"), "utf8"), "patch-a\n");
      assert.equal(readFileSync(join(repo, "b"), "utf8"), "user-created-b\n");
      assert.equal(readFileSync(join(repo, "c"), "utf8"), "base-c\n");
      assert.equal(readLifecycle(runDir)?.state, "partial");
      assert.equal(readdirSync(repo).some((f) => f.startsWith(".ds-worker-")), false);
    }

    // 3. A b created right before linkSync (atomic EEXIST) AND A link_b created right before symlinkSync (atomic EEXIST)
    {
      const rRoot = join(root, "drift-a-atomic");
      const stateDir = join(rRoot, "state");
      const repo = join(rRoot, "repo");
      initGitRepo(repo, { seed: "seed\n" });
      const runDir = createFinalizedWorkerRun(stateDir, repo, "run-drift-a-atomic", (work) => {
        writeFileSync(join(work, "b"), "patch-b\n");
      });
      let tempChecks = 0;
      let raced = false;
      fsCjs.lstatSync = (function (this: unknown, p: Parameters<typeof origLstat>[0], opts?: Parameters<typeof origLstat>[1]) {
        const res = origLstat.call(this, p, opts as never);
        if (String(p).includes(".ds-worker-")) {
          tempChecks += 1;
          if (tempChecks === 2 && !raced) {
            raced = true;
            writeFileSync(join(repo, "b"), "raced-user-b\n");
          }
        }
        return res;
      }) as typeof origLstat;
      syncBuiltinESMExports();
      let applied;
      try {
        applied = applyRun(runDir, repo, false, stateDir, false, "off");
      } finally {
        fsCjs.lstatSync = origLstat;
        syncBuiltinESMExports();
      }
      assert.equal(raced, true, "pre-linkSync race must have fired");
      assert.equal(applied.code, 1, applied.message);
      assert.deepEqual(applied.written, []);
      assert.equal(readFileSync(join(repo, "b"), "utf8"), "raced-user-b\n");
      assert.equal(readdirSync(repo).some((f) => f.startsWith(".ds-worker-")), false);

      // Same atomic EEXIST check for newly added symlink
      const rRoot2 = join(root, "drift-a-symlink");
      const stateDir2 = join(rRoot2, "state");
      const repo2 = join(rRoot2, "repo");
      initGitRepo(repo2, { seed: "seed\n" });
      const runDir2 = createFinalizedWorkerRun(stateDir2, repo2, "run-drift-a-sym", (work) => {
        symlinkSync("seed", join(work, "lk"));
      });
      let applied2 = { code: 0 as 0 | 1 | 2, written: [] as string[], message: "" };
      runAfterApplyingLifecycle(runDir2, () => {
        writeFileSync(join(repo2, "lk"), "user-file-at-lk\n");
      }, () => {
        applied2 = applyRun(runDir2, repo2, false, stateDir2, false, "off");
      });
      assert.equal(applied2.code, 1, applied2.message);
      assert.deepEqual(applied2.written, []);
      assert.equal(readFileSync(join(repo2, "lk"), "utf8"), "user-file-at-lk\n");
    }

    // 4. D c modified in place after preflight -> a and b written, c preserved (not deleted!)
    {
      const rRoot = join(root, "drift-d");
      const stateDir = join(rRoot, "state");
      const repo = join(rRoot, "repo");
      initGitRepo(repo, { a: "base-a\n", c: "base-c\n" });
      const runDir = createFinalizedWorkerRun(stateDir, repo, "run-drift-d", (work) => {
        writeFileSync(join(work, "a"), "patch-a\n");
        writeFileSync(join(work, "b"), "patch-b\n");
        unlinkSync(join(work, "c"));
      });
      let applied = { code: 0 as 0 | 1 | 2, written: [] as string[], message: "" };
      runAfterApplyingLifecycle(runDir, () => {
        writeFileSync(join(repo, "c"), "user-saved-c\n");
      }, () => {
        applied = applyRun(runDir, repo, false, stateDir, false, "off");
      });
      assert.equal(applied.code, 1, applied.message);
      assert.deepEqual(applied.written, ["a", "b"]);
      assert.equal(readFileSync(join(repo, "a"), "utf8"), "patch-a\n");
      assert.equal(readFileSync(join(repo, "b"), "utf8"), "patch-b\n");
      assert.equal(readFileSync(join(repo, "c"), "utf8"), "user-saved-c\n");
      assert.equal(readLifecycle(runDir)?.state, "partial");
    }

    // 5. Mode drift on M and symlink target drift on D after preflight -> refused cleanly
    {
      const rRoot = join(root, "drift-mode-sym");
      const stateDir = join(rRoot, "state");
      const repo = join(rRoot, "repo");
      initGitRepo(repo, { m: "orig-m\n" });
      symlinkSync("m", join(repo, "sl"));
      const runDir = createFinalizedWorkerRun(stateDir, repo, "run-drift-mode", (work) => {
        writeFileSync(join(work, "m"), "patch-m\n");
      });
      let appliedMode = { code: 0 as 0 | 1 | 2, written: [] as string[], message: "" };
      runAfterApplyingLifecycle(runDir, () => {
        chmodSync(join(repo, "m"), 0o755);
      }, () => {
        appliedMode = applyRun(runDir, repo, false, stateDir, false, "off");
      });
      assert.equal(appliedMode.code, 1, appliedMode.message);
      assert.deepEqual(appliedMode.written, []);
      assert.equal(readFileSync(join(repo, "m"), "utf8"), "orig-m\n");

      chmodSync(join(repo, "m"), 0o644);
      const runDirSym = createFinalizedWorkerRun(stateDir, repo, "run-drift-sym-del", (work) => {
        unlinkSync(join(work, "sl"));
      });
      let appliedSym = { code: 0 as 0 | 1 | 2, written: [] as string[], message: "" };
      runAfterApplyingLifecycle(runDirSym, () => {
        unlinkSync(join(repo, "sl"));
        symlinkSync("other-target", join(repo, "sl"));
      }, () => {
        appliedSym = applyRun(runDirSym, repo, false, stateDir, false, "off");
      });
      assert.equal(appliedSym.code, 1, appliedSym.message);
      assert.deepEqual(appliedSym.written, []);
      assert.equal(readlinkSync(join(repo, "sl")), "other-target");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Astra #5: post-write/post-delete lstatSync EIO still records mutated paths in partial written", { skip: process.platform === "win32" }, () => {
  const req = createRequire(import.meta.url);
  const fsCjs = req("node:fs") as {
    lstatSync: typeof import("node:fs").lstatSync;
    renameSync: typeof import("node:fs").renameSync;
    linkSync: typeof import("node:fs").linkSync;
    symlinkSync: typeof import("node:fs").symlinkSync;
    unlinkSync: typeof import("node:fs").unlinkSync;
  };
  const origLstat = fsCjs.lstatSync;
  const origRename = fsCjs.renameSync;
  const origLink = fsCjs.linkSync;
  const origSymlink = fsCjs.symlinkSync;
  const origUnlink = fsCjs.unlinkSync;
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-apply-eio-written-")));

  try {
    // 1. Post-linkSync lstatSync EIO on M a -> written MUST include "a"
    {
      const rRoot = join(root, "eio-rename");
      const stateDir = join(rRoot, "state");
      const repo = join(rRoot, "repo");
      initGitRepo(repo, { a: "old-a\n" });
      const runDir = createFinalizedWorkerRun(stateDir, repo, "run-eio-m", (work) => {
        writeFileSync(join(work, "a"), "patch-a\n");
      });
      let failNextLstat = false;
      fsCjs.linkSync = (function (this: unknown, from: Parameters<typeof origLink>[0], to: Parameters<typeof origLink>[1]) {
        const res = origLink.call(this, from, to);
        if (String(to) === join(repo, "a")) failNextLstat = true;
        return res;
      }) as typeof origLink;
      fsCjs.lstatSync = (function (this: unknown, p: Parameters<typeof origLstat>[0], opts?: Parameters<typeof origLstat>[1]) {
        if (failNextLstat && !String(p).includes(".ds-worker-")) {
          failNextLstat = false;
          throw Object.assign(new Error("EIO: post-publish stat failed"), { code: "EIO" });
        }
        return origLstat.call(this, p, opts as never);
      }) as typeof origLstat;
      syncBuiltinESMExports();
      let applied;
      try {
        applied = applyRun(runDir, repo, false, stateDir, false, "off");
      } finally {
        fsCjs.linkSync = origLink;
        fsCjs.lstatSync = origLstat;
        syncBuiltinESMExports();
      }
      assert.equal(applied.code, 1, applied.message);
      assert.deepEqual(applied.written, ["a"]);
      assert.equal(readFileSync(join(repo, "a"), "utf8"), "patch-a\n");
      assert.equal(readLifecycle(runDir)?.state, "partial");
      assert.match(applied.message, /written so far[\s\S]*\n  a\b/);
    }

    // 2. Post-linkSync lstatSync EIO on A b -> written MUST include "b"
    {
      const rRoot = join(root, "eio-link");
      const stateDir = join(rRoot, "state");
      const repo = join(rRoot, "repo");
      initGitRepo(repo, { a: "old-a\n" });
      const runDir = createFinalizedWorkerRun(stateDir, repo, "run-eio-a", (work) => {
        writeFileSync(join(work, "b"), "new-b\n");
      });
      let failAfterLink = false;
      fsCjs.linkSync = (function (this: unknown, from: Parameters<typeof origLink>[0], to: Parameters<typeof origLink>[1]) {
        const res = origLink.call(this, from, to);
        if (String(to) === join(repo, "b")) failAfterLink = true;
        return res;
      }) as typeof origLink;
      fsCjs.lstatSync = (function (this: unknown, p: Parameters<typeof origLstat>[0], opts?: Parameters<typeof origLstat>[1]) {
        if (failAfterLink && !String(p).includes(".ds-worker-")) {
          failAfterLink = false;
          throw Object.assign(new Error("EIO: post-link stat failed"), { code: "EIO" });
        }
        return origLstat.call(this, p, opts as never);
      }) as typeof origLstat;
      syncBuiltinESMExports();
      let applied;
      try {
        applied = applyRun(runDir, repo, false, stateDir, false, "off");
      } finally {
        fsCjs.linkSync = origLink;
        fsCjs.lstatSync = origLstat;
        syncBuiltinESMExports();
      }
      assert.equal(applied.code, 1, applied.message);
      assert.deepEqual(applied.written, ["b"]);
      assert.equal(readFileSync(join(repo, "b"), "utf8"), "new-b\n");
      assert.equal(readLifecycle(runDir)?.state, "partial");
    }

    // 3. Post-symlinkSync lstatSync EIO on A lk -> written MUST include "lk"
    {
      const rRoot = join(root, "eio-symlink");
      const stateDir = join(rRoot, "state");
      const repo = join(rRoot, "repo");
      initGitRepo(repo, { a: "old-a\n" });
      const runDir = createFinalizedWorkerRun(stateDir, repo, "run-eio-sym", (work) => {
        symlinkSync("a", join(work, "lk"));
      });
      let failAfterSym = false;
      fsCjs.symlinkSync = (function (this: unknown, target: Parameters<typeof origSymlink>[0], p: Parameters<typeof origSymlink>[1]) {
        const res = origSymlink.call(this, target, p);
        if (String(p) === join(repo, "lk")) failAfterSym = true;
        return res;
      }) as typeof origSymlink;
      fsCjs.lstatSync = (function (this: unknown, p: Parameters<typeof origLstat>[0], opts?: Parameters<typeof origLstat>[1]) {
        if (failAfterSym) {
          failAfterSym = false;
          throw Object.assign(new Error("EIO: post-symlink stat failed"), { code: "EIO" });
        }
        return origLstat.call(this, p, opts as never);
      }) as typeof origLstat;
      syncBuiltinESMExports();
      let applied;
      try {
        applied = applyRun(runDir, repo, false, stateDir, false, "off");
      } finally {
        fsCjs.symlinkSync = origSymlink;
        fsCjs.lstatSync = origLstat;
        syncBuiltinESMExports();
      }
      assert.equal(applied.code, 1, applied.message);
      assert.deepEqual(applied.written, ["lk"]);
      assert.equal(readlinkSync(join(repo, "lk")), "a");
      assert.equal(readLifecycle(runDir)?.state, "partial");
    }

    // 4. Post-unlinkSync lstatSync EIO on D c -> written MUST include ["a", "b", "c"]
    {
      const rRoot = join(root, "eio-unlink");
      const stateDir = join(rRoot, "state");
      const repo = join(rRoot, "repo");
      initGitRepo(repo, { a: "old-a\n", c: "old-c\n" });
      const runDir = createFinalizedWorkerRun(stateDir, repo, "run-eio-d", (work) => {
        writeFileSync(join(work, "a"), "patch-a\n");
        writeFileSync(join(work, "b"), "patch-b\n");
        unlinkSync(join(work, "c"));
      });
      let failNextLstat = false;
      const origRename = fsCjs.renameSync;
      fsCjs.renameSync = (function (this: unknown, from: Parameters<typeof origRename>[0], to: Parameters<typeof origRename>[1]) {
        const res = origRename.call(this, from, to);
        if (String(from).includes(".ds-worker-rescue-") && String(to).includes("/rescue/") && !existsSync(join(repo, "c"))) failNextLstat = true;
        return res;
      }) as typeof origRename;
      fsCjs.lstatSync = (function (this: unknown, p: Parameters<typeof origLstat>[0], opts?: Parameters<typeof origLstat>[1]) {
        if (failNextLstat) {
          failNextLstat = false;
          throw Object.assign(new Error("EIO: post-unlink stat failed"), { code: "EIO" });
        }
        return origLstat.call(this, p, opts as never);
      }) as typeof origLstat;
      syncBuiltinESMExports();
      let applied;
      try {
        applied = applyRun(runDir, repo, false, stateDir, false, "off");
      } finally {
        fsCjs.renameSync = origRename;
        fsCjs.lstatSync = origLstat;
        syncBuiltinESMExports();
      }
      assert.equal(applied.code, 1, applied.message);
      assert.deepEqual(applied.written, ["a", "b", "c"]);
      assert.equal(existsSync(join(repo, "c")), false);
      assert.equal(readLifecycle(runDir)?.state, "partial");
      assert.match(applied.message, /written so far[\s\S]*\n  c\b/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("H6 (Astra #1): applyRun aborts without clobbering if editor atomically replaces target file mid-hash in readSync", { skip: process.platform === "win32" }, () => {
  const req = createRequire(import.meta.url);
  const fsCjs = req("node:fs") as {
    readSync: typeof import("node:fs").readSync;
  };
  const origRead = fsCjs.readSync;
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-apply-midhash-")));
  try {
    const stateDir = join(root, "state");
    const repo = join(root, "repo");
    initGitRepo(repo, { "doc.txt": "original-before-apply\n" });
    const runDir = createFinalizedWorkerRun(stateDir, repo, "run-midhash", (work) => {
      writeFileSync(join(work, "doc.txt"), "worker-edit\n");
    });

    // Inject editor atomic save (temp file + renameSync over doc.txt) during the final hash readSync
    // inside verifyLeafBefore (which happens AFTER lifecycle.json is written as "applying").
    let replaced = false;
    fsCjs.readSync = (function (
      this: unknown,
      ...args: unknown[]
    ) {
      const n = Reflect.apply(origRead, this, args) as number;
      const buffer = args[1] as NodeJS.ArrayBufferView | undefined;
      const offset = typeof args[2] === "number" ? args[2] : 0;
      if (!replaced && n > 0 && buffer !== undefined && readLifecycle(runDir)?.state === "applying") {
        const chunkText = Buffer.from(buffer.buffer, buffer.byteOffset + offset, n).toString("utf8");
        if (chunkText.includes("original-before-apply")) {
          replaced = true;
          const editorTmp = join(repo, ".editor-atomic-tmp");
          writeFileSync(editorTmp, "user-saved-mid-hash\n");
          renameSync(editorTmp, join(repo, "doc.txt"));
        }
      }
      return n;
    }) as typeof origRead;
    syncBuiltinESMExports();
    let applied;
    try {
      applied = applyRun(runDir, repo, false, stateDir, false, "off");
    } finally {
      fsCjs.readSync = origRead;
      syncBuiltinESMExports();
    }

    assert.equal(replaced, true, "mid-hash atomic replacement hook must have fired");
    assert.equal(applied.code, 1, applied.message);
    assert.deepEqual(applied.written, []);
    assert.equal(readFileSync(join(repo, "doc.txt"), "utf8"), "user-saved-mid-hash\n", "user's atomic save must NEVER be clobbered");
    assert.equal(readLifecycle(runDir)?.state, "partial");
    assert.equal(readdirSync(repo).some((f) => f.startsWith(".ds-worker-")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M9 (Astra #7): inspectLock and lock() treat confirmed zombie Z+ holder as dead while keeping unverified ps conservatively alive", { skip: process.platform === "win32" }, (t) => {
  if (process.platform === "linux") return;
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-apply-zombie-lock-")));
  const stateDir = join(root, "state");
  const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  const targetPid = sleeper.pid!;
  try {
    const key = join(root, "lock-key");
    const rel = lock(stateDir, key, key, [], "worker");
    // Rewrite lock pid file to sleeper.pid so kill(pid, 0) succeeds while ps is mocked
    const lockInfoBefore = inspectLock(stateDir, key);
    writeFileSync(join(lockInfoBefore.path, "pid"), `${targetPid} deadbeef worker\n`, { mode: 0o600 });
    t.after(() => { try { rel(); } catch {} });

    const origSpawnSync = cp.spawnSync;
    let fakeMode: "zombie" | "eperm" | "empty-s" = "zombie";
    const mock = t.mock.method(cp, "spawnSync", (cmd: string, args?: readonly string[], opts?: unknown) => {
      if (cmd === "ps" && Array.isArray(args)) {
        const pidIdx = args.indexOf("-p");
        const pid = pidIdx >= 0 ? Number(args[pidIdx + 1]) : -1;
        if (pid === targetPid) {
          if (fakeMode === "zombie") {
            return { status: 0, stdout: "Z+\n", stderr: "", pid: 0, output: [], signal: null };
          }
          if (fakeMode === "eperm") {
            return { status: 1, stdout: "", stderr: "ps: Operation not permitted\n", pid: 0, output: [], signal: null };
          }
          return { status: 0, stdout: "S+\n", stderr: "", pid: 0, output: [], signal: null };
        }
      }
      return origSpawnSync(cmd, args as string[], opts as never);
    });
    syncBuiltinESMExports();
    try {
      // 1. Unverified ps EPERM stays conservatively alive
      fakeMode = "eperm";
      assert.equal(isProcessAliveNonZombie(targetPid), true);
      assert.equal(inspectLock(stateDir, key).alive, true);
      assert.throws(() => lock(stateDir, key, key, [], "apply"), LockHeldError);

      // 2. Non-zombie S+ stays alive
      fakeMode = "empty-s";
      assert.equal(isProcessAliveNonZombie(targetPid), true);
      assert.equal(inspectLock(stateDir, key).alive, true);

      // 3. Confirmed zombie Z+ is treated as dead and stale lock is broken cleanly by lock()
      fakeMode = "zombie";
      assert.equal(isProcessAliveNonZombie(targetPid), false);
      const zInfo = inspectLock(stateDir, key);
      assert.equal(zInfo.held, true);
      assert.equal(zInfo.alive, false);
      const rel2 = lock(stateDir, key, key, [], "apply");
      try {
        assert.equal(inspectLock(stateDir, key).pid, process.pid);
      } finally {
        rel2();
      }
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  } finally {
    sleeper.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

test("L6: applyNamed and applyRun cleanly promote valid .result.staged.json for finalized and dead-active runs while refusing symlinks/mismatches", { skip: process.platform === "win32" }, async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-apply-staged-")));
  const stateDir = join(root, "state");
  const dead = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const deadPid = dead.pid!;
  await new Promise<void>((r) => dead.once("close", () => r()));
  try {
    // 1. Finalized run with only .result.staged.json -> applyNamed promotes to result.json and applies cleanly
    {
      const repo = join(root, "repo-fin");
      initGitRepo(repo, { "f.txt": "old\n" });
      const runDir = createFinalizedWorkerRun(stateDir, repo, "run-staged-fin", (work) => {
        writeFileSync(join(work, "f.txt"), "new-from-staged\n");
      });
      renameSync(join(runDir, "result.json"), join(runDir, STAGED_RESULT_FILENAME));
      assert.equal(existsSync(join(runDir, "result.json")), false);

      const applied = applyNamed(stateDir, "run-staged-fin", root, false, false, "off");
      assert.equal(applied.code, 0, applied.message);
      assert.equal(readFileSync(join(repo, "f.txt"), "utf8"), "new-from-staged\n");
      assert.equal(existsSync(join(runDir, "result.json")), true);
      assert.equal(existsSync(join(runDir, STAGED_RESULT_FILENAME)), false);
    }

    // 2. Dead unlocked active run with valid .result.staged.json -> applyNamed promotes, finalizes lifecycle, and applies cleanly
    {
      const repo = join(root, "repo-dead-active");
      initGitRepo(repo, { "g.txt": "before\n" });
      const runDir = createFinalizedWorkerRun(stateDir, repo, "run-staged-dead-active", (work) => {
        writeFileSync(join(work, "g.txt"), "after-dead-active\n");
      });
      renameSync(join(runDir, "result.json"), join(runDir, STAGED_RESULT_FILENAME));
      writeFileSync(
        join(runDir, "lifecycle.json"),
        `${JSON.stringify({ state: "active", pid: deadPid, updated_at: new Date(Date.now() - 5000).toISOString() }, null, 2)}\n`,
        { mode: 0o600 },
      );

      const applied = applyNamed(stateDir, "run-staged-dead-active", root, false, false, "off");
      assert.equal(applied.code, 0, applied.message);
      assert.equal(readFileSync(join(repo, "g.txt"), "utf8"), "after-dead-active\n");
      assert.equal(readLifecycle(runDir)?.state, "applied");
    }

    // 3. Symlink .result.staged.json and mismatched record.run are refused cleanly
    {
      const repo = join(root, "repo-bad");
      initGitRepo(repo, { "h.txt": "keep\n" });
      const runDir = createFinalizedWorkerRun(stateDir, repo, "run-staged-bad", (work) => {
        writeFileSync(join(work, "h.txt"), "bad\n");
      });
      const orig = JSON.parse(readFileSync(join(runDir, "result.json"), "utf8")) as Record<string, unknown>;
      unlinkSync(join(runDir, "result.json"));
      writeFileSync(join(runDir, STAGED_RESULT_FILENAME), JSON.stringify({ ...orig, run: "wrong-run-id" }), { mode: 0o600 });
      const mismatchRes = applyNamed(stateDir, "run-staged-bad", root, false, false, "off");
      assert.equal(mismatchRes.code, 2, mismatchRes.message);
      assert.equal(readFileSync(join(repo, "h.txt"), "utf8"), "keep\n");

      unlinkSync(join(runDir, STAGED_RESULT_FILENAME));
      const decoy = join(root, "staged-decoy.json");
      writeFileSync(decoy, JSON.stringify(orig), { mode: 0o600 });
      symlinkSync(decoy, join(runDir, STAGED_RESULT_FILENAME));
      const symRes = applyNamed(stateDir, "run-staged-bad", root, false, false, "off");
      assert.equal(symRes.code, 2, symRes.message);
      assert.match(symRes.message, /symlink/i);
      assert.equal(readFileSync(join(repo, "h.txt"), "utf8"), "keep\n");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P5.9 H5 + H3 + M1 + M2 + M4 + M7: apply rescue-move preserves post-lstat editor edits, binary delete flagged, idempotent active recovery, run mismatch, and promoteStagedResultFile union", async () => {
  const req = createRequire(import.meta.url);
  const fsCjs = req("node:fs") as {
    renameSync: typeof import("node:fs").renameSync;
    linkSync: typeof import("node:fs").linkSync;
  };
  const origRename = fsCjs.renameSync;
  const origLink = fsCjs.linkSync;
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-apply-p5p9-")));
  const stateDir = join(root, "state");
  const dead = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const deadPid = dead.pid!;
  await new Promise<void>((r) => dead.once("close", () => r()));
  try {
    // 1. H5: Editor atomic replace immediately before rescue renameSync on BOTH modify and delete preserves "user-edited"
    for (const mode of ["modify", "delete"] as const) {
      const repo = join(root, `h5-${mode}`);
      initGitRepo(repo, { "doc.txt": "before\n" });
      const runDir = createFinalizedWorkerRun(stateDir, repo, `run-h5-${mode}`, (work) => {
        if (mode === "modify") writeFileSync(join(work, "doc.txt"), "after\n");
        else unlinkSync(join(work, "doc.txt"));
      });
      const targetFile = join(repo, "doc.txt");
      let injected = false;
      fsCjs.renameSync = (function (this: unknown, from: Parameters<typeof origRename>[0], to: Parameters<typeof origRename>[1]) {
        if (!injected && String(from) === targetFile && String(to).includes(".ds-worker-rescue-")) {
          injected = true;
          const editorTmp = join(repo, ".editor-atomic-tmp");
          writeFileSync(editorTmp, "user-edited\n");
          origRename(editorTmp, targetFile);
        }
        return origRename.call(this, from, to);
      }) as typeof origRename;
      syncBuiltinESMExports();
      let res;
      try {
        res = applyRun(runDir, repo, false, stateDir, false, "off");
      } finally {
        fsCjs.renameSync = origRename;
        syncBuiltinESMExports();
      }
      assert.equal(injected, true, `hook must fire for ${mode}`);
      assert.equal(res.code, 1, `expected conflict failure on ${mode}: ${res.message}`);
      assert.equal(readFileSync(targetFile, "utf8"), "user-edited\n", `${mode} must preserve post-lstat editor edit`);
    }

    // 2. M7: Binary file deletion is flagged by capture and refused by applyRun without --allow-flagged
    {
      const repo = join(root, "m7-bin-del");
      initGitRepo(repo, { "keep.txt": "ok\n" });
      writeFileSync(join(repo, "blob.dat"), Buffer.from([1, 0, 2, 3]));
      const runDir = createFinalizedWorkerRun(stateDir, repo, "run-m7-bin-del", (work) => {
        unlinkSync(join(work, "blob.dat"));
      });
      const record = JSON.parse(readFileSync(join(runDir, "result.json"), "utf8")) as { flagged: string[] };
      assert.ok(record.flagged.includes("blob.dat"), `expected blob.dat in flagged: ${JSON.stringify(record.flagged)}`);
      const refused = applyRun(runDir, repo, false, stateDir, false, "off");
      assert.equal(refused.code, 2, refused.message);
      assert.match(refused.message, /flagged/i);
      assert.equal(existsSync(join(repo, "blob.dat")), true);
      const allowed = applyRun(runDir, repo, true, stateDir, false, "off");
      assert.equal(allowed.code, 0, allowed.message);
      assert.equal(existsSync(join(repo, "blob.dat")), false);
    }

    // 3. M1 + M4: Direct result.json + dead active lifecycle recovers idempotently; mismatched run is refused
    {
      const repo = join(root, "m1-direct");
      initGitRepo(repo, { "a.txt": "v1\n" });
      const runDir = createFinalizedWorkerRun(stateDir, repo, "run-m1-direct", (work) => {
        writeFileSync(join(work, "a.txt"), "v2\n");
      });
      writeFileSync(
        join(runDir, "lifecycle.json"),
        `${JSON.stringify({ state: "active", pid: deadPid, updated_at: new Date(Date.now() - 5000).toISOString() }, null, 2)}\n`,
        { mode: 0o600 },
      );
      const applied = applyNamed(stateDir, "run-m1-direct", root, false, false, "off");
      assert.equal(applied.code, 0, applied.message);
      assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "v2\n");
      assert.equal(readLifecycle(runDir)?.state, "applied");

      // M4: mismatched record.run in direct result.json refused with exit 2
      const repoM4 = join(root, "m4-mismatch");
      initGitRepo(repoM4, { "b.txt": "v1\n" });
      const runDirM4 = createFinalizedWorkerRun(stateDir, repoM4, "run-m4-real", (work) => {
        writeFileSync(join(work, "b.txt"), "v2\n");
      });
      const rec = JSON.parse(readFileSync(join(runDirM4, "result.json"), "utf8")) as Record<string, unknown>;
      writeFileSync(join(runDirM4, "result.json"), JSON.stringify({ ...rec, run: "other-run" }), { mode: 0o600 });
      const badM4 = applyNamed(stateDir, "run-m4-real", root, false, false, "off");
      assert.equal(badM4.code, 2, badM4.message);
      assert.match(badM4.message, /does not match/);
      assert.equal(readFileSync(join(repoM4, "b.txt"), "utf8"), "v1\n");
    }

    // 4. H3 + M2: promoteStagedResultFile returns discriminated union (absent / publish_error on EIO / ok on concurrent ENOENT)
    {
      const repoP = join(root, "m2-promote");
      initGitRepo(repoP, { "x.txt": "1\n" });
      const runDirP = createFinalizedWorkerRun(stateDir, repoP, "run-m2-promote", (work) => {
        writeFileSync(join(work, "x.txt"), "2\n");
      });
      const finalP = join(runDirP, "result.json");
      const stagedP = join(runDirP, STAGED_RESULT_FILENAME);
      renameSync(finalP, stagedP);

      // EIO -> publish_error (NOT absent)
      fsCjs.linkSync = (function (this: unknown, s: Parameters<typeof origLink>[0], d: Parameters<typeof origLink>[1]) {
        if (String(d) === finalP) throw Object.assign(new Error("EIO"), { code: "EIO" });
        return origLink.call(this, s, d);
      }) as typeof origLink;
      syncBuiltinESMExports();
      try {
        const eioRes = promoteStagedResultFile(runDirP, "run-m2-promote");
        assert.equal(eioRes.status, "publish_error");
      } finally {
        fsCjs.linkSync = origLink;
        syncBuiltinESMExports();
      }

      // M2: concurrent promoter wins right before linkSync -> ENOENT -> re-reads published result.json -> ok!
      fsCjs.linkSync = (function (this: unknown, s: Parameters<typeof origLink>[0], d: Parameters<typeof origLink>[1]) {
        if (String(d) === finalP) {
          origRename(stagedP, finalP);
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
        return origLink.call(this, s, d);
      }) as typeof origLink;
      syncBuiltinESMExports();
      try {
        const raceRes = promoteStagedResultFile(runDirP, "run-m2-promote");
        assert.equal(raceRes.status, "ok");
        if (raceRes.status === "ok") {
          assert.equal(raceRes.result.data.run, "run-m2-promote");
        }
      } finally {
        fsCjs.linkSync = origLink;
        syncBuiltinESMExports();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("FINAL-r15 B2 (R15-H5, M3, M5, M6, M7, L2, L3): rescue archive preserves open-FD edits, readLifecycleDetailed EIO, corrupt staged publish_error, and closeSync EIO", { skip: process.platform === "win32" }, async () => {
  const { readLifecycleDetailed, readJsonResultFile, promoteStagedResultFile, STAGED_RESULT_FILENAME } = await import("../../src/apply/apply.mts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ds-apply-r15-")));
  const fsCjs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const origOpen = fsCjs.openSync;
  const origClose = fsCjs.closeSync;
  const origReadlink = fsCjs.readlinkSync;
  try {
    // R15-H5: regular-file rescue archived in runs/<run>/rescue/ preserves open-FD writes
    const h5Root = join(root, "h5");
    const stateDir = join(h5Root, "state");
    const repo = join(h5Root, "repo");
    initGitRepo(repo, { a: "old-a\n" });
    const runDir = createFinalizedWorkerRun(stateDir, repo, "run-r15-h5", (work) => {
      writeFileSync(join(work, "a"), "new-a\n");
    });
    const openFd = origOpen(join(repo, "a"), "r+");
    try {
      const applied = applyRun(runDir, repo, false, stateDir, false, "off");
      assert.equal(applied.code, 0, applied.message);
      writeFileSync(openFd, "editor-after-apply\n");
    } finally {
      origClose(openFd);
    }
    const rescueDir = join(runDir, "rescue");
    const archived = readdirSync(rescueDir);
    assert.equal(archived.length, 1);
    assert.match(readFileSync(join(rescueDir, archived[0]!), "utf8"), /editor-after-apply/);
    assert.equal(readdirSync(repo).some((n) => n.startsWith(".ds-worker-")), false);

    // R15-M5: readLifecycleDetailed distinguishes EIO from ENOENT
    assert.equal(readLifecycleDetailed(join(root, "missing-run")).status, "absent");
    const eioRun = join(root, "eio-lc");
    mkdirSync(eioRun, { recursive: true });
    writeFileSync(join(eioRun, "lifecycle.json"), "{}");
    fsCjs.openSync = ((p: Parameters<typeof origOpen>[0], ...rest: unknown[]) => {
      if (String(p).endsWith("eio-lc/lifecycle.json")) {
        throw Object.assign(new Error("EIO lc"), { code: "EIO" });
      }
      return (origOpen as (...a: unknown[]) => number)(p, ...rest);
    }) as typeof origOpen;
    syncBuiltinESMExports();
    try {
      assert.equal(readLifecycleDetailed(eioRun).status, "read_error");
    } finally {
      fsCjs.openSync = origOpen;
      syncBuiltinESMExports();
    }

    // R15-M7: truncated/corrupt .result.staged.json returns publish_error (never absent)
    const badStaged = join(root, "bad-staged");
    mkdirSync(badStaged, { recursive: true });
    writeFileSync(join(badStaged, STAGED_RESULT_FILENAME), '{"schema_version":2,"run":"run-x"');
    assert.equal(promoteStagedResultFile(badStaged, "run-x").status, "publish_error");

    // R15-L3: closeSync EIO in readJsonResultFile returns readError instead of raw throw
    const closeRun = join(root, "close-eio");
    mkdirSync(closeRun, { recursive: true });
    const resFile = join(closeRun, "result.json");
    writeFileSync(resFile, JSON.stringify({ schema_version: 2, run: "close-eio" }));
    fsCjs.closeSync = ((fd: number) => {
      origClose(fd);
      throw Object.assign(new Error("EIO close"), { code: "EIO" });
    }) as typeof origClose;
    syncBuiltinESMExports();
    try {
      const rr = readJsonResultFile(resFile, 65536, "close-eio", true);
      assert.match(rr.readError ?? "", /EIO close/);
    } finally {
      fsCjs.closeSync = origClose;
      syncBuiltinESMExports();
    }

    // R15-M3: symlink readlinkSync EIO after rescue move records mutated path (never "nothing")
    const m3Root = join(root, "m3");
    const m3State = join(m3Root, "state");
    const m3Repo = join(m3Root, "repo");
    initGitRepo(m3Repo, { target: "t\n" });
    symlinkSync("target", join(m3Repo, "lk"));
    const m3Run = createFinalizedWorkerRun(m3State, m3Repo, "run-r15-m3", (work) => {
      unlinkSync(join(work, "lk"));
      symlinkSync("other", join(work, "lk"));
    });
    fsCjs.readlinkSync = ((p: Parameters<typeof origReadlink>[0], ...rest: unknown[]) => {
      if (String(p).includes(".ds-worker-rescue-")) {
        throw Object.assign(new Error("EIO readlink"), { code: "EIO" });
      }
      return (origReadlink as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof origReadlink;
    syncBuiltinESMExports();
    try {
      const res = applyRun(m3Run, m3Repo, false, m3State, false, "off");
      assert.ok(res.code === 1 || res.code === 2, res.message);
    } finally {
      fsCjs.readlinkSync = origReadlink;
      syncBuiltinESMExports();
    }
  } finally {
    fsCjs.openSync = origOpen;
    fsCjs.closeSync = origClose;
    fsCjs.readlinkSync = origReadlink;
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  }
});

test("FINAL-r16 B2 (Astra H1/H3/M3/M7/L4/L5, Neon H1/M1): EIO preserves rescue inode, 245B filename succeeds, delete recreation partial, placeholder cleanup, readRecord EIO, and detached consistency", { skip: process.platform === "win32" }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ds-apply-r16-")));
  const fsCjs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const origRename = fsCjs.renameSync;
  const origOpen = fsCjs.openSync;
  const origFstat = fsCjs.fstatSync;
  const origClose = fsCjs.closeSync;
  try {
    // 1. Astra H1 / Neon H1: EIO on archive rename keeps rescue file intact (nlink=1) & exits 1 partial
    const exRepo = join(root, "ex-repo");
    const exState = join(root, "ex-state");
    initGitRepo(exRepo, { "a.txt": "before\n" });
    const exRun = createFinalizedWorkerRun(exState, exRepo, "run-r16-exdev", (work) => {
      writeFileSync(join(work, "a.txt"), "after\n");
    });
    fsCjs.renameSync = ((from: Parameters<typeof origRename>[0], to: Parameters<typeof origRename>[1]) => {
      if (String(from).includes(".ds-worker-rescue-") && String(to).includes("/rescue/")) {
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      }
      return origRename(from, to);
    }) as typeof origRename;
    syncBuiltinESMExports();
    try {
      const res = applyRun(exRun, exRepo, false, exState, false, "off");
      assert.equal(res.code, 1, res.message);
      assert.equal(readLifecycle(exRun)?.state, "partial");
      const rescues = readdirSync(exRepo).filter((n) => n.startsWith(".ds-worker-rescue-"));
      assert.equal(rescues.length, 1, `expected preserved rescue file on EIO: ${res.message}`);
      assert.equal(readFileSync(join(exRepo, rescues[0]!), "utf8"), "before\n");
    } finally {
      fsCjs.renameSync = origRename;
      syncBuiltinESMExports();
    }

    // 2. Astra M3 / Neon M1: 245-byte filename modify & delete succeed (NAME_MAX=255 safe)
    const longName = "x".repeat(245);
    const lnRepo = join(root, "ln-repo");
    const lnState = join(root, "ln-state");
    initGitRepo(lnRepo, { [longName]: "v1\n" });
    const lnModRun = createFinalizedWorkerRun(lnState, lnRepo, "run-r16-long-mod", (work) => {
      writeFileSync(join(work, longName), "v2\n");
    });
    const modRes = applyRun(lnModRun, lnRepo, false, lnState, false, "off");
    assert.equal(modRes.code, 0, modRes.message);
    assert.equal(readFileSync(join(lnRepo, longName), "utf8"), "v2\n");

    const lnDelRun = createFinalizedWorkerRun(lnState, lnRepo, "run-r16-long-del", (work) => {
      unlinkSync(join(work, longName));
    });
    const delRes = applyRun(lnDelRun, lnRepo, false, lnState, false, "off");
    assert.equal(delRes.code, 0, delRes.message);
    assert.equal(existsSync(join(lnRepo, longName)), false);

    // 3. Astra M7: delete recreated file fails partial while preserving editor2
    const rdRepo = join(root, "rd-repo");
    const rdState = join(root, "rd-state");
    initGitRepo(rdRepo, { "d.txt": "before\n" });
    const rdRun = createFinalizedWorkerRun(rdState, rdRepo, "run-r16-recreate-del", (work) => {
      unlinkSync(join(work, "d.txt"));
    });
    let recreated = false;
    fsCjs.renameSync = ((from: Parameters<typeof origRename>[0], to: Parameters<typeof origRename>[1]) => {
      const r = origRename(from, to);
      if (!recreated && String(from) === join(rdRepo, "d.txt") && String(to).includes(".ds-worker-rescue-")) {
        recreated = true;
        writeFileSync(join(rdRepo, "d.txt"), "editor2\n");
      }
      return r;
    }) as typeof origRename;
    syncBuiltinESMExports();
    try {
      const res = applyRun(rdRun, rdRepo, false, rdState, false, "off");
      assert.equal(res.code, 1, res.message);
      assert.match(res.message, /recreated during delete/);
      assert.equal(readFileSync(join(rdRepo, "d.txt"), "utf8"), "editor2\n");
    } finally {
      fsCjs.renameSync = origRename;
      syncBuiltinESMExports();
    }

    // 4. Astra L4: placeholder fstatSync EIO removes 0-byte placeholder
    const phRepo = join(root, "ph-repo");
    const phState = join(root, "ph-state");
    initGitRepo(phRepo, { "p.txt": "orig\n" });
    const phRun = createFinalizedWorkerRun(phState, phRepo, "run-r16-ph-eio", (work) => {
      writeFileSync(join(work, "p.txt"), "next\n");
    });
    let phFd = -1;
    let phFailed = false;
    fsCjs.openSync = ((p: Parameters<typeof origOpen>[0], ...rest: unknown[]) => {
      const fd = (origOpen as (...a: unknown[]) => number)(p, ...rest);
      if (String(p).includes(".ds-worker-rescue-")) phFd = fd;
      return fd;
    }) as typeof origOpen;
    fsCjs.fstatSync = ((fd: number, ...rest: unknown[]) => {
      if (fd === phFd && !phFailed) {
        phFailed = true;
        throw Object.assign(new Error("EIO fstat"), { code: "EIO" });
      }
      return (origFstat as (...a: unknown[]) => unknown)(fd, ...rest);
    }) as typeof origFstat;
    syncBuiltinESMExports();
    try {
      const res = applyRun(phRun, phRepo, false, phState, false, "off");
      assert.equal(res.code, 1, res.message);
      assert.equal(readdirSync(phRepo).filter((n) => n.startsWith(".ds-worker-rescue-")).length, 0);
      assert.equal(readFileSync(join(phRepo, "p.txt"), "utf8"), "orig\n");
    } finally {
      fsCjs.openSync = origOpen;
      fsCjs.fstatSync = origFstat;
      syncBuiltinESMExports();
    }

    // 5. Astra L5: direct result.json openSync EIO reports read error (not "the run is not complete")
    const eioRepo = join(root, "eio-repo");
    const eioState = join(root, "eio-state");
    initGitRepo(eioRepo, { "e.txt": "v1\n" });
    const eioRun = createFinalizedWorkerRun(eioState, eioRepo, "run-r16-read-eio", (work) => {
      writeFileSync(join(work, "e.txt"), "v2\n");
    });
    const resJsonPath = join(eioRun, "result.json");
    fsCjs.openSync = ((p: Parameters<typeof origOpen>[0], ...rest: unknown[]) => {
      if (String(p) === resJsonPath) {
        throw Object.assign(new Error("EIO open result"), { code: "EIO" });
      }
      return (origOpen as (...a: unknown[]) => number)(p, ...rest);
    }) as typeof origOpen;
    syncBuiltinESMExports();
    try {
      const res = applyRun(eioRun, eioRepo, false, eioState, false, "off");
      assert.equal(res.code, 2, res.message);
      assert.match(res.message, /could not be read.*EIO/);
      assert.doesNotMatch(res.message, /the run is not complete/);
    } finally {
      fsCjs.openSync = origOpen;
      syncBuiltinESMExports();
    }

    // 6. Astra H3: detached run with critic role refused by applyNamed
    const detRepo = join(root, "det-repo");
    const detState = join(root, "det-state");
    initGitRepo(detRepo, { "x.txt": "before\n" });
    const detRun = createFinalizedWorkerRun(detState, detRepo, "run-r16-det-role", (work) => {
      writeFileSync(join(work, "x.txt"), "after\n");
    });
    writeFileSync(join(detRun, "detached.json"), JSON.stringify({
      schema_version: 1,
      run: "run-r16-det-role",
      role: "critic",
      pid: 999999,
      started_at: new Date().toISOString(),
      state: "completed",
      dir: detRepo,
      fail_on_verdict: false,
      json_mode: true,
      result_path: join(detRun, "result.json"),
      stdout_log: join(detRun, "detached.stdout.log"),
      stderr_log: join(detRun, "detached.stderr.log"),
    }));
    const detRes = applyNamed(detState, "run-r16-det-role", detRepo, false, false, "off");
    assert.equal(detRes.code, 2, detRes.message);
    assert.match(detRes.message, /not a worker run/);
    assert.equal(readFileSync(join(detRepo, "x.txt"), "utf8"), "before\n");

    // 7. Option A (Astra #4): timestamped -critic run WITHOUT detached.json containing a staged worker result is refused without promotion
    const sufRepo = join(root, "suf-repo");
    const sufState = join(root, "suf-state");
    const sufRunId = "20261230-120000-1234-a1b2-critic";
    initGitRepo(sufRepo, { "s.txt": "before\n" });
    const sufRun = createFinalizedWorkerRun(sufState, sufRepo, sufRunId, (work) => {
      writeFileSync(join(work, "s.txt"), "after\n");
    });
    const sufResultJson = join(sufRun, "result.json");
    const sufStagedJson = join(sufRun, ".result.staged.json");
    origRename(sufResultJson, sufStagedJson);
    const sufRes = applyNamed(sufState, sufRunId, sufRepo, false, false, "off");
    assert.equal(sufRes.code, 2, sufRes.message);
    assert.match(sufRes.message, /not a worker run/);
    assert.equal(existsSync(sufResultJson), false, "staged result must NOT be promoted for -critic run");
    assert.equal(existsSync(sufStagedJson), true);
    assert.equal(readFileSync(join(sufRepo, "s.txt"), "utf8"), "before\n");
  } finally {
    fsCjs.renameSync = origRename;
    fsCjs.openSync = origOpen;
    fsCjs.fstatSync = origFstat;
    fsCjs.closeSync = origClose;
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  }
});

test("FINAL-r17 B2: EXDEV rescue archive falls back to tmp copy with 0o600 mode, and openSync EIO on rescue .tmp- leaves no .tmp- behind", { skip: process.platform === "win32" }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ds-apply-r17-")));
  const fsCjs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const origRename = fsCjs.renameSync;
  const origOpen = fsCjs.openSync;
  try {
    const okRoot = join(root, "ok");
    const okState = join(okRoot, "state");
    const okRepo = join(okRoot, "repo");
    initGitRepo(okRepo, { "a.txt": "before\n" });
    const okRun = createFinalizedWorkerRun(okState, okRepo, "run-r17-exdev-ok", (work) => {
      writeFileSync(join(work, "a.txt"), "after\n");
    });
    fsCjs.renameSync = ((from: Parameters<typeof origRename>[0], to: Parameters<typeof origRename>[1]) => {
      if (String(from).includes(".ds-worker-rescue-") && String(to).includes("/rescue/")) {
        throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
      }
      return origRename(from, to);
    }) as typeof origRename;
    syncBuiltinESMExports();
    try {
      const res = applyRun(okRun, okRepo, false, okState, false, "off");
      assert.equal(res.code, 0, res.message);
      assert.equal(readFileSync(join(okRepo, "a.txt"), "utf8"), "after\n");
      assert.equal(readdirSync(okRepo).filter((n) => n.startsWith(".ds-worker-rescue-")).length, 0);
      const okRescueDir = join(okRun, "rescue");
      const okArchived = readdirSync(okRescueDir);
      assert.equal(okArchived.length, 1, okArchived.join(","));
      assert.equal(okArchived.filter((n) => n.startsWith(".tmp-")).length, 0);
      const okPath = join(okRescueDir, okArchived[0]!);
      assert.equal(readFileSync(okPath, "utf8"), "before\n");
      assert.equal(statSync(okPath).mode & 0o777, 0o600);
    } finally {
      fsCjs.renameSync = origRename;
      syncBuiltinESMExports();
    }

    const eioRoot = join(root, "eio");
    const eioState = join(eioRoot, "state");
    const eioRepo = join(eioRoot, "repo");
    initGitRepo(eioRepo, { "b.txt": "before-eio\n" });
    const eioRun = createFinalizedWorkerRun(eioState, eioRepo, "run-r17-exdev-eio", (work) => {
      writeFileSync(join(work, "b.txt"), "after-eio\n");
    });
    fsCjs.renameSync = ((from: Parameters<typeof origRename>[0], to: Parameters<typeof origRename>[1]) => {
      if (String(from).includes(".ds-worker-rescue-") && String(to).includes("/rescue/")) {
        throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
      }
      return origRename(from, to);
    }) as typeof origRename;
    fsCjs.openSync = ((p: Parameters<typeof origOpen>[0], ...rest: unknown[]) => {
      if (String(p).includes("/rescue/") && String(p).includes(".tmp-")) {
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      }
      return (origOpen as (...a: unknown[]) => number)(p, ...rest);
    }) as typeof origOpen;
    syncBuiltinESMExports();
    try {
      const res = applyRun(eioRun, eioRepo, false, eioState, false, "off");
      assert.equal(res.code, 1, res.message);
      const eioRescueDir = join(eioRun, "rescue");
      const leftovers = existsSync(eioRescueDir) ? readdirSync(eioRescueDir).filter((n) => n.startsWith(".tmp-")) : [];
      assert.equal(leftovers.length, 0, leftovers.join(","));
      const eioRescues = readdirSync(eioRepo).filter((n) => n.startsWith(".ds-worker-rescue-"));
      assert.equal(eioRescues.length, 1, eioRescues.join(","));
      assert.equal(readFileSync(join(eioRepo, eioRescues[0]!), "utf8"), "before-eio\n");
    } finally {
      fsCjs.renameSync = origRename;
      fsCjs.openSync = origOpen;
      syncBuiltinESMExports();
    }

    const bigBlock = (i: number) => `${String(i).padStart(4, "0")}${String.fromCharCode(65 + (i % 26)).repeat(1020)}`;
    const bigContent = Array.from({ length: 150 }, (_, i) => bigBlock(i)).join("");
    const bigRoot = join(root, "big");
    const bigState = join(bigRoot, "state");
    const bigRepo = join(bigRoot, "repo");
    initGitRepo(bigRepo, { "big.bin": bigContent });
    const bigRun = createFinalizedWorkerRun(bigState, bigRepo, "run-r17-exdev-big", (work) => {
      writeFileSync(join(work, "big.bin"), "after-big\n");
    });
    fsCjs.renameSync = ((from: Parameters<typeof origRename>[0], to: Parameters<typeof origRename>[1]) => {
      if (String(from).includes(".ds-worker-rescue-") && String(to).includes("/rescue/")) {
        throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
      }
      return origRename(from, to);
    }) as typeof origRename;
    syncBuiltinESMExports();
    try {
      const res = applyRun(bigRun, bigRepo, false, bigState, false, "off");
      assert.equal(res.code, 0, res.message);
      assert.equal(readdirSync(bigRepo).filter((n) => n.startsWith(".ds-worker-rescue-")).length, 0);
      const bigRescueDir = join(bigRun, "rescue");
      const bigArchived = readdirSync(bigRescueDir);
      assert.equal(bigArchived.filter((n) => n.startsWith(".tmp-")).length, 0, bigArchived.join(","));
      assert.equal(bigArchived.length, 1, bigArchived.join(","));
      const bigPath = join(bigRescueDir, bigArchived[0]!);
      assert.ok(readFileSync(bigPath).equals(Buffer.from(bigContent, "utf8")));
      assert.equal(statSync(bigPath).mode & 0o777, 0o600);
    } finally {
      fsCjs.renameSync = origRename;
      syncBuiltinESMExports();
    }

    const eioTmpRoot = join(root, "eio-tmp");
    const eioTmpState = join(eioTmpRoot, "state");
    const eioTmpRepo = join(eioTmpRoot, "repo");
    initGitRepo(eioTmpRepo, { "c.txt": "before-eio-tmp\n" });
    const eioTmpRun = createFinalizedWorkerRun(eioTmpState, eioTmpRepo, "run-r17-exdev-eio-tmp", (work) => {
      writeFileSync(join(work, "c.txt"), "after-eio-tmp\n");
    });
    fsCjs.renameSync = ((from: Parameters<typeof origRename>[0], to: Parameters<typeof origRename>[1]) => {
      if (String(from).includes(".ds-worker-rescue-") && String(to).includes("/rescue/")) {
        throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
      }
      if (String(from).includes("/rescue/") && String(from).includes(".tmp-")) {
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      }
      return origRename(from, to);
    }) as typeof origRename;
    syncBuiltinESMExports();
    try {
      const res = applyRun(eioTmpRun, eioTmpRepo, false, eioTmpState, false, "off");
      assert.equal(res.code, 1, res.message);
      const eioTmpRescueDir = join(eioTmpRun, "rescue");
      const eioTmpLeftovers = existsSync(eioTmpRescueDir) ? readdirSync(eioTmpRescueDir).filter((n) => n.startsWith(".tmp-")) : [];
      assert.equal(eioTmpLeftovers.length, 0, eioTmpLeftovers.join(","));
      const eioTmpRescues = readdirSync(eioTmpRepo).filter((n) => n.startsWith(".ds-worker-rescue-"));
      assert.equal(eioTmpRescues.length, 1, eioTmpRescues.join(","));
      assert.equal(readFileSync(join(eioTmpRepo, eioTmpRescues[0]!), "utf8"), "before-eio-tmp\n");
    } finally {
      fsCjs.renameSync = origRename;
      syncBuiltinESMExports();
    }

    const swapRoot = join(root, "swap");
    const swapState = join(swapRoot, "state");
    const swapRepo = join(swapRoot, "repo");
    initGitRepo(swapRepo, { "d.txt": "before-swap\n" });
    const swapRun = createFinalizedWorkerRun(swapState, swapRepo, "run-r17-exdev-swap", (work) => {
      writeFileSync(join(work, "d.txt"), "after-swap\n");
    });
    fsCjs.renameSync = ((from: Parameters<typeof origRename>[0], to: Parameters<typeof origRename>[1]) => {
      if (String(from).includes(".ds-worker-rescue-") && String(to).includes("/rescue/")) {
        throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
      }
      if (String(from).includes("/rescue/") && String(from).includes(".tmp-")) {
        origRename(from, to);
        for (const n of readdirSync(swapRepo).filter((x) => x.startsWith(".ds-worker-rescue-"))) {
          const p = join(swapRepo, n);
          unlinkSync(p);
          writeFileSync(p, "swapped\n");
        }
        return;
      }
      return origRename(from, to);
    }) as typeof origRename;
    syncBuiltinESMExports();
    try {
      const res = applyRun(swapRun, swapRepo, false, swapState, false, "off");
      assert.equal(res.code, 1, res.message);
      const swapRescueDir = join(swapRun, "rescue");
      const swapArchived = existsSync(swapRescueDir) ? readdirSync(swapRescueDir) : [];
      assert.equal(swapArchived.length, 1, swapArchived.join(","));
      assert.equal(readFileSync(join(swapRescueDir, swapArchived[0]!), "utf8"), "before-swap\n");
      const swapRescues = readdirSync(swapRepo).filter((n) => n.startsWith(".ds-worker-rescue-"));
      assert.equal(swapRescues.length, 1, swapRescues.join(","));
      assert.equal(readFileSync(join(swapRepo, swapRescues[0]!), "utf8"), "swapped\n");
    } finally {
      fsCjs.renameSync = origRename;
      syncBuiltinESMExports();
    }
  } finally {
    fsCjs.renameSync = origRename;
    fsCjs.openSync = origOpen;
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  }
});

test("win32 native: capture and applyRun roundtrip create, modify, and delete on Windows paths", { skip: process.platform !== "win32" }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ds-apply-win32-rt-")));
  const state = join(root, "state");
  const repo = join(root, "repo");
  try {
    initGitRepo(repo, { "keep.txt": "original\n", "drop.txt": "remove me\n" });
    const run = createFinalizedWorkerRun(state, repo, "run-win32-rt", (work) => {
      writeFileSync(join(work, "keep.txt"), "modified\n");
      mkdirSync(join(work, "sub"), { recursive: true });
      writeFileSync(join(work, "sub", "added.txt"), "new file\n");
      unlinkSync(join(work, "drop.txt"));
    });
    const res = applyNamed(state, "run-win32-rt", repo, false, false, "off");
    assert.equal(res.code, 0, res.message);
    assert.equal(readFileSync(join(repo, "keep.txt"), "utf8"), "modified\n");
    assert.equal(readFileSync(join(repo, "sub", "added.txt"), "utf8"), "new file\n");
    assert.equal(existsSync(join(repo, "drop.txt")), false);
    assert.equal(existsSync(join(run, "work")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
