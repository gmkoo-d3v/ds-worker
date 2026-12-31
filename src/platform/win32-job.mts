import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readSync, statSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { ensureWin32JobRunnerExe } from "./win32-job-runner.mts";

export { ensureWin32JobRunnerExe };

export function creationTime(ft: unknown): { us: bigint; ms: number } | null {
  if (typeof ft !== "string" || !/^[1-9]\d{0,18}$/.test(ft)) return null;
  const ticks = BigInt(ft) - 116444736000000000n;
  if (ticks <= 0n || ticks > 2534023007999999999n) return null;
  return { us: ticks / 10n, ms: Number(ticks / 10000n) };
}

type Sample = {
  rootSignaled: boolean; accountingOk: boolean; active: number; listComplete: boolean;
  assignedCount: number; returnedCount: number; elapsedMs: number;
};

export function classifyObservation(s: Sample): string {
  if (s.elapsedMs > 5000 || s.elapsedMs < 0) return "deadline-unconfirmed";
  const complete = s.listComplete && s.assignedCount === s.returnedCount;
  if (!s.rootSignaled || (s.accountingOk && s.active > 0) || (complete && s.assignedCount > 0)) return "still-active";
  if (!s.accountingOk || !complete) return "query-failed";
  return "confirmed-empty";
}

type Receipt = Sample & {
  v: number; token: string; wrapperPid: number; wrapperCreatedFt: string;
  childPid: number; childCreatedFt: string; phase: string; stopReason: string;
  payloadExit: number | null; spawnError: number; terminateOk: boolean;
  memberIds: number[]; truncated: boolean; reason: string; win32Error: number;
};

export type JobResult = {
  ok: boolean; survivors: number[]; code: number | null; reason: string;
  wrapperCreatedFt?: string; childCreatedFt?: string; childPid?: number;
};

const uint = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 0xffffffff;

function unconfirmed(pid: number, reason: string): JobResult {
  return { ok: false, survivors: [pid], code: null, reason };
}

export function verifyReceipt(bytes: Buffer, token: string, pid: number, exit: number | null, verifiedLive = false, floorMs = 0): JobResult {
  const bad = unconfirmed(pid, "invalid-receipt");
  if (!bytes.length || bytes.length > 65536) return bad;
  let r: Receipt;
  try { r = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes)); } catch { return bad; }
  if (!r || r.v !== 1 || !/^[0-9a-f]{64}$/.test(token) || r.token !== token || r.wrapperPid !== pid || !uint(pid) || pid <= 1
    || (creationTime(r.wrapperCreatedFt)?.ms ?? -Infinity) < floorMs - 32 || ![r.spawnError, r.childPid, r.win32Error, r.elapsedMs, r.active, r.assignedCount, r.returnedCount].every(uint)
    || ![r.terminateOk, r.rootSignaled, r.accountingOk, r.listComplete, r.truncated].every(b => typeof b === "boolean")
    || !Array.isArray(r.memberIds) || r.memberIds.some(id => !uint(id) || id <= 1 || id === pid)
    || new Set(r.memberIds).size !== r.memberIds.length || r.truncated !== (r.returnedCount > 2048)
    || (r.listComplete ? r.assignedCount !== r.returnedCount || r.memberIds.length !== Math.min(r.returnedCount, 2048) : r.memberIds.length !== 0)
    || !["exit", "cancel", "refused"].includes(r.stopReason)
    || (r.stopReason === "exit" ? !uint(r.payloadExit) : r.payloadExit !== null)
    || (r.stopReason === "refused") !== (r.spawnError !== 0)) return bad;
  if (verifiedLive || exit === null) return unconfirmed(pid, "wrapper-unconfirmed");
  const identity = { wrapperCreatedFt: r.wrapperCreatedFt, childCreatedFt: r.childCreatedFt, childPid: r.childPid };
  if (r.phase === "no-child") {
    if (exit !== 0 || r.reason !== "not-started" || r.childPid || r.childCreatedFt !== "0" || r.stopReason === "exit"
      || r.rootSignaled || r.terminateOk || r.accountingOk || r.listComplete || r.active || r.assignedCount || r.returnedCount || r.elapsedMs || r.win32Error) return bad;
    return { ...identity, ok: true, code: 127, survivors: [], reason: r.reason + " (" + r.spawnError + ")" };
  }
  if (r.phase !== "assigned" || r.childPid <= 1 || r.childPid === pid || !creationTime(r.childCreatedFt)
    || BigInt(r.childCreatedFt) < BigInt(r.wrapperCreatedFt)) return bad;
  const observation = classifyObservation(r);
  if (r.reason !== observation && r.reason !== "operation-failed") return bad;
  if (r.reason === "confirmed-empty" && (r.spawnError || r.win32Error || !r.terminateOk)) return bad;
  const ok = exit === 0 && r.reason === "confirmed-empty";
  const live = observation === "still-active" && r.listComplete && !r.truncated ? r.memberIds : [];
  const reason = ok ? r.reason : (r.reason === "confirmed-empty" ? "wrapper-unconfirmed" : r.reason)
    + " (" + (r.win32Error || r.spawnError) + ", " + r.elapsedMs + " ms)";
  return { ...identity, ok, survivors: ok ? [] : live.length ? live : [pid], code: r.payloadExit, reason };
}

export type Win32Job = {
  child: ChildProcess; spawnEpochMs: number; completion: Promise<JobResult>; stop: () => Promise<JobResult>;
};

type LaunchOptions = {
  cwd: string; env: NodeJS.ProcessEnv | NodeJS.ProcessEnv[]; input?: string; stdout?: number; stderr?: number;
  cancel?: AbortSignal; deadlineMs?: number;
};

function windowsEnv(sources: LaunchOptions["env"]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.create(null);
  for (const source of Array.isArray(sources) ? sources : [sources]) {
    for (const [key, value] of Object.entries(source)) env[key.toUpperCase()] = value;
  }
  return env;
}

function executable(name: string, cwd: string, env: NodeJS.ProcessEnv): string {
  if (!name) throw new Error("Empty executable");
  const dirs = /[\\/:]/.test(name) ? [cwd] : env.PATH?.match(/(?:[^;"]|"[^"]*")+/g) ?? [];
  const suffixes = /\.(exe|com)$/i.test(name) ? [""] : ["", ".com", ".exe"];
  for (const dir of dirs) {
    const directory = dir.replaceAll('"', "");
    if (!directory) continue;
    const base = resolve(cwd, directory, name);
    for (const suffix of suffixes) {
      const file = base + suffix;
      if (statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
    }
  }
  throw new Error("Executable not found");
}

function readReceipt(path: string): Buffer {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536n || stat.nlink !== 1n) throw new Error();
  const fd = openSync(path, "r");
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size || !opened.isFile()) throw new Error();
    const bytes = Buffer.alloc(Number(stat.size) + 1);
    let used = 0;
    while (used < bytes.length) {
      const n = readSync(fd, bytes, used, bytes.length - used, null);
      if (!n) break;
      used += n;
    }
    if (used !== Number(stat.size)) throw new Error();
    return bytes.subarray(0, used);
  } finally { closeSync(fd); }
}

export function launchWin32Job(command: string[], at: LaunchOptions): Win32Job | null {
  const env = windowsEnv(at.env);
  const exe = executable(command[0] ?? "", at.cwd, env);
  const runner = ensureWin32JobRunnerExe();
  const path = join(runner.dir, randomBytes(16).toString("hex") + ".json");
  const token = randomBytes(32);
  const length = Buffer.byteLength(at.input ?? "");
  if (length > 64 * 1024 * 1024) throw new Error("Job input too large");
  const frame = Buffer.alloc(38 + length);
  frame[0] = 1;
  token.copy(frame, 1);
  frame[33] = Number(at.input !== undefined);
  frame.writeUInt32LE(length, 34);
  if (at.input) frame.write(at.input, 38);
  if (at.cancel?.aborted || performance.now() >= (at.deadlineMs ?? Infinity)) return null;
  const spawnEpochMs = Date.now();
  const child = spawn(runner.exePath, [path, exe, ...command], {
    cwd: at.cwd, env, windowsHide: true, stdio: ["pipe", at.stdout ?? "pipe", at.stderr ?? "pipe"],
  });
  child.stdout?.on("error", () => {});
  child.stderr?.on("error", () => {});
  let finished = false;
  let stopping = false;
  let emergency = false;
  let timer: NodeJS.Timeout | undefined;
  let finish!: (result: JobResult) => void;
  const completion = new Promise<JobResult>(resolveJob => {
    finish = result => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.stdin?.destroy();
      if (child.pid === undefined) {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
      resolveJob(result);
    };
  });
  const stop = (): Promise<JobResult> => {
    if (!stopping && !finished) {
      stopping = true;
      timer = setTimeout(() => {
        emergency = true;
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill(); } catch {}
        }
        timer = setTimeout(() => {
          child.unref();
          child.stdout?.destroy();
          child.stderr?.destroy();
          if (child.pid !== undefined) finish(unconfirmed(child.pid, "wrapper-unconfirmed"));
        }, 500);
      }, 6500);
      try { child.stdin?.end(Buffer.of(1)); } catch { child.stdin?.destroy(); }
    }
    return completion;
  };
  child.on("error", () => {
    if (child.pid === undefined) finish({ ok: true, code: 127, survivors: [], reason: "not-started" });
    else void stop();
  });
  child.once("exit", code => {
    const pid = child.pid!;
    try {
      const receipt = verifyReceipt(readReceipt(path), token.toString("hex"), pid, code, false, spawnEpochMs);
      if (receipt.wrapperCreatedFt) try { unlinkSync(path); } catch {}
      finish(emergency ? unconfirmed(pid, "wrapper-unconfirmed") : receipt);
    } catch { finish(unconfirmed(pid, "missing-receipt")); }
  });
  child.stdin?.on("error", () => { void stop(); });
  try { child.stdin?.write(frame); } catch { child.stdin?.destroy(); void stop(); }
  return { child, spawnEpochMs, completion, stop };
}
