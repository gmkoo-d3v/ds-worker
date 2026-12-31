import {
  chmodSync, closeSync, constants, fsyncSync, linkSync, openSync, readlinkSync, renameSync,
  symlinkSync, unlinkSync, writeSync,
} from "node:fs";
import { IS_WIN32, absent, openNoFollowSync } from "./io.mts";

export interface WinRetryPolicy {
  readonly maxAttempts: number;
  readonly delayMs: number;
  readonly codes: ReadonlySet<string>;
  readonly chmodBeforeRetry: "each" | "once" | "none";
  readonly chmodBothOnRename?: boolean;
}

export interface SyncSleeper {
  sleep(ms: number): void;
}

export class SharedArraySleeper implements SyncSleeper {
  private readonly buf: Int32Array;

  constructor() {
    this.buf = new Int32Array(new SharedArrayBuffer(4));
  }

  sleep(ms: number): void {
    Atomics.wait(this.buf, 0, 0, ms);
  }
}

const DEFAULT_SLEEPER = new SharedArraySleeper();

export function sleepSyncMs(ms: number): void {
  DEFAULT_SLEEPER.sleep(ms);
}

export const WIN_RENAME_BASIC_POLICY: WinRetryPolicy = {
  maxAttempts: 3,
  delayMs: 20,
  codes: new Set(["EPERM", "EBUSY"]),
  chmodBeforeRetry: "none",
};

export const WIN_RENAME_EACCES_POLICY: WinRetryPolicy = {
  ...WIN_RENAME_BASIC_POLICY,
  codes: new Set([...WIN_RENAME_BASIC_POLICY.codes, "EACCES"]),
};

export const WIN_RENAME_CHMOD_POLICY: WinRetryPolicy = {
  ...WIN_RENAME_EACCES_POLICY,
  chmodBeforeRetry: "each",
  chmodBothOnRename: true,
};

export const WIN_UNLINK_THROW_POLICY: WinRetryPolicy = {
  ...WIN_RENAME_EACCES_POLICY,
  chmodBeforeRetry: "each",
};

export const WIN_UNLINK_TREE_POLICY: WinRetryPolicy = {
  ...WIN_UNLINK_THROW_POLICY,
  maxAttempts: 4,
  chmodBeforeRetry: "once",
};

function makeWritable(target: string | Buffer): void {
  try { chmodSync(target, 0o666); } catch {}
}

export class FsRetry {
  private readonly sleeper: SyncSleeper;
  private readonly isWin32: boolean;

  constructor(sleeper: SyncSleeper = DEFAULT_SLEEPER, isWin32: boolean = IS_WIN32) {
    this.sleeper = sleeper;
    this.isWin32 = isWin32;
  }

  rename(src: string, dst: string, policy: WinRetryPolicy): void {
    for (let attempt = 1; ; attempt++) {
      try {
        renameSync(src, dst);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (!this.isWin32 || attempt >= policy.maxAttempts || !code || !policy.codes.has(code)) throw error;
        if (policy.chmodBothOnRename && (code === "EPERM" || code === "EACCES")) {
          makeWritable(dst);
          makeWritable(src);
        }
        this.sleeper.sleep(policy.delayMs);
      }
    }
  }

  unlink(target: string | Buffer, policy: WinRetryPolicy): void {
    const tree = policy.chmodBeforeRetry === "once";
    for (let attempt = 1; ; attempt++) {
      try {
        unlinkSync(target);
        return;
      } catch (error) {
        if (tree && absent(error)) return;
        if (!this.isWin32 || attempt >= policy.maxAttempts) throw error;
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if ((!tree || attempt === 1) && (!code || !policy.codes.has(code))) throw error;
        if (policy.chmodBeforeRetry === "each" || (tree && attempt === 1)) makeWritable(target);
        if (!tree || attempt > 1) this.sleeper.sleep(policy.delayMs);
      }
    }
  }

  unlinkBestEffort(target: string | Buffer, policy: WinRetryPolicy): boolean {
    try {
      this.unlink(target, policy);
      return true;
    } catch (error) {
      return absent(error);
    }
  }
}

export interface FsyncDirOptions {
  readonly noFollow?: boolean;
  readonly ignoreCloseError?: boolean;
}

export function fsyncDir(dir: string, opts: FsyncDirOptions = {}): void {
  if (IS_WIN32) return;
  let fd = -1;
  try {
    fd = opts.noFollow ? openNoFollowSync(dir, constants.O_RDONLY) : openSync(dir, constants.O_RDONLY);
    fsyncSync(fd);
  } catch {
  } finally {
    if (fd >= 0) {
      if (opts.ignoreCloseError ?? !opts.noFollow) {
        try { closeSync(fd); } catch {}
      } else {
        closeSync(fd);
      }
    }
  }
}

export function writeAllSync(fd: number, data: Buffer): void {
  let off = 0;
  while (off < data.length) off += writeSync(fd, data, off, data.length - off);
}

export function restoreMovedEntryBestEffort(
  savedPath: string, dest: string, wasSymlink: boolean, asJunction = IS_WIN32,
): boolean {
  try {
    if (wasSymlink) {
      const target = readlinkSync(savedPath, { encoding: "buffer" });
      if (IS_WIN32 && asJunction) symlinkSync(target, dest, "junction");
      else symlinkSync(target, dest);
    } else {
      linkSync(savedPath, dest);
    }
    unlinkSync(savedPath);
    return true;
  } catch {
    return false;
  }
}
