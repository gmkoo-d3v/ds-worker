import { maskFlag, isPlainObject } from "../platform/guards.mts";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { isAbsolute, join, resolve } from "node:path";
import {
  buildRedactor,
  collectSecretValues,
  configPath as defaultConfigPath,
  overlapsPi,
  readConfigSnapshot,
  realHome,
  resolveStateDirFromSnapshot,
} from "../config/config.mts";
import { MAX_LINE_BYTES, decodeBoundedBuffer } from "./mcp-protocol.mts";
import { IS_WIN32, callerDir, resolveHome } from "../platform/io.mts";
import { launchWin32Job, type Win32Job } from "../platform/win32-job.mts";
import { CTRL_CHAR_RE, expandTildePath } from "./mcp-validation.mts";

export const DEFAULT_MAX_CHILD_STDOUT_BYTES = 256 * 1024;
export const DEFAULT_MAX_CHILD_STDERR_BYTES = 32 * 1024;
export const DEFAULT_PROGRESS_INTERVAL_MS = 5000;
export const DEFAULT_CHILD_KILL_GRACE_MS = 250;

const MCP_USAGE = `usage: ds-worker mcp [options]
  --config <path>   target config file (default: ${defaultConfigPath})
  -h, --help        show this help`;

export type McpServerOptions = {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  configPath?: string;
  dsWorkerScript?: string;
  progressIntervalMs?: number;
  maxLineBytes?: number;
  maxChildStdoutBytes?: number;
  maxChildStderrBytes?: number;
  childKillGraceMs?: number;
  shutdownFlushTimeoutMs?: number;
  installSignalHandlers?: boolean;
};

export type JsonRpcRequestId = string | number;
export type JsonRpcId = JsonRpcRequestId | null;
export type ProgressToken = string | number;
export type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError: boolean;
};

type SpawnCliResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  spawnError: string | null;
};

export type ManagedChild = {
  child: ChildProcess;
  terminate: () => Promise<void>;
};

export type ActiveJob = {
  key: string;
  kind: "run" | "wait" | "status" | "cancel";
  detach: boolean;
  cancelled: boolean;
  suppressResponse: boolean;
  runId: string | null;
  launchEnv: NodeJS.ProcessEnv | null;
  cancelRunInvoked: boolean;
  currentChild: ManagedChild | null;
  launchDone: Promise<void> | null;
  progressTimer: ReturnType<typeof setInterval> | null;
  launchCancelTimer: ReturnType<typeof setTimeout> | null;
};

export type ToolHandler = (
  id: JsonRpcRequestId,
  args: Record<string, unknown>,
  progressToken: ProgressToken | undefined,
) => Promise<void>;

export { isPlainObject };

export function isValidRpcId(value: unknown): value is JsonRpcRequestId {
  return typeof value === "string" || (typeof value === "number" && Number.isInteger(value) && Number.isSafeInteger(value));
}

export function requestIdKey(id: JsonRpcRequestId): string {
  return `${typeof id}:${String(id)}`;
}

function resolveEffectiveConfigPath(
  explicitConfig: string | undefined,
  env: NodeJS.ProcessEnv,
  cwd: string,
): string {
  if (explicitConfig !== undefined && explicitConfig !== "") {
    return resolve(cwd, explicitConfig);
  }
  if (typeof env.DS_CONFIG === "string" && env.DS_CONFIG !== "") {
    return resolve(cwd, env.DS_CONFIG);
  }
  const home = resolveHome(env) || realHome();
  const xdg = typeof env.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME !== ""
    ? env.XDG_CONFIG_HOME
    : (home !== "" ? join(home, ".config") : "");
  return resolve(cwd, xdg !== "" ? join(xdg, "ds-worker", "config") : defaultConfigPath);
}

export function buildMcpRedactor(cfgPath: string, env: NodeJS.ProcessEnv): (text: string) => string {
  const snapshot = readConfigSnapshot(cfgPath);
  const extraEnvSecrets: string[] = [];
  for (const key of Object.keys(env)) {
    const val = env[key];
    if (typeof val !== "string" || val.length < 8) continue;
    if (/_API_KEY$/i.test(key)) {
      extraEnvSecrets.push(val);
    }
  }
  const baseRedact = buildRedactor(collectSecretValues(snapshot, env, extraEnvSecrets));
  return (text: string): string => {
    let out = baseRedact(text);
    out = out.replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}/gi, "$1[REDACTED]");
    out = out.replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]");
    out = out.replace(/\bfw_[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]");
    return out;
  };
}

function signalProcessGroup(child: ChildProcess, sig: NodeJS.Signals): void {
  const pid = child.pid;
  if (!IS_WIN32 && pid !== undefined && pid > 1) {
    try {
      process.kill(-pid, sig);
      return;
    } catch {
    }
  }
  try {
    if (child.exitCode === null && child.signalCode === null) child.kill(sig);
  } catch {}
}

export const clearJobTimers = (job: ActiveJob): void => {
  if (job.progressTimer !== null) {
    clearInterval(job.progressTimer);
    job.progressTimer = null;
  }
  if (job.launchCancelTimer !== null) {
    clearTimeout(job.launchCancelTimer);
    job.launchCancelTimer = null;
  }
};

export function resolveMcpStartupConfig(argv: string[], opts: McpServerOptions, defaultDsWorkerScript: string) {
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  const serverCwd = resolve(opts.cwd ?? callerDir());
  const baseEnv: NodeJS.ProcessEnv = { ...(opts.env ?? process.env) };
  if (IS_WIN32) {
    for (const key of Object.keys(baseEnv)) {
      const upper = key.toUpperCase();
      if (key === upper || !["HOME", "USERPROFILE", "DS_CONFIG", "DS_STATE_DIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME"].includes(upper)) continue;
      baseEnv[upper] ??= baseEnv[key];
      delete baseEnv[key];
    }
  }
  delete baseEnv.CDPATH;

  let explicitConfig = opts.configPath;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      stdout.write(`${MCP_USAGE}\n`);
      return 0;
    }
    if (arg === "--config") {
      const val = argv[i + 1];
      i += 1;
      if (val === undefined || val === "" || CTRL_CHAR_RE.test(val) || val.startsWith("--") || val === "-h") {
        stderr.write("ds-worker mcp: missing or invalid value for --config\n");
        return 2;
      }
      if (overlapsPi(val, serverCwd, undefined, baseEnv)) {
        stderr.write(`ds-worker mcp: --config (${val}) overlaps ~/.pi\n`);
        return 2;
      }
      explicitConfig = val;
      continue;
    }
    stderr.write(`ds-worker mcp: unknown option '${maskFlag(arg)}'\n`);
    return 2;
  }

  if (typeof baseEnv.DS_CONFIG === "string" && baseEnv.DS_CONFIG !== "" && overlapsPi(baseEnv.DS_CONFIG, serverCwd, undefined, baseEnv)) {
    stderr.write(`ds-worker mcp: DS_CONFIG (${baseEnv.DS_CONFIG}) overlaps ~/.pi\n`);
    return 2;
  }
  if (typeof baseEnv.DS_STATE_DIR === "string" && baseEnv.DS_STATE_DIR !== "" && overlapsPi(baseEnv.DS_STATE_DIR, serverCwd, undefined, baseEnv)) {
    stderr.write(`ds-worker mcp: DS_STATE_DIR (${baseEnv.DS_STATE_DIR}) overlaps ~/.pi\n`);
    return 2;
  }

  if (
    typeof baseEnv.XDG_CONFIG_HOME === "string"
    && baseEnv.XDG_CONFIG_HOME !== ""
    && !isAbsolute(baseEnv.XDG_CONFIG_HOME)
  ) {
    baseEnv.XDG_CONFIG_HOME = resolve(serverCwd, baseEnv.XDG_CONFIG_HOME);
  }
  if (
    typeof baseEnv.XDG_STATE_HOME === "string"
    && baseEnv.XDG_STATE_HOME !== ""
    && !isAbsolute(baseEnv.XDG_STATE_HOME)
    && baseEnv.XDG_STATE_HOME !== "~"
    && !baseEnv.XDG_STATE_HOME.startsWith("~/")
  ) {
    baseEnv.XDG_STATE_HOME = resolve(serverCwd, baseEnv.XDG_STATE_HOME);
  }

  const cfgPath = resolveEffectiveConfigPath(explicitConfig, baseEnv, serverCwd);
  if (overlapsPi(cfgPath, serverCwd, undefined, baseEnv)) {
    stderr.write(`ds-worker mcp: config path (${cfgPath}) overlaps ~/.pi\n`);
    return 2;
  }
  baseEnv.DS_CONFIG = cfgPath;

  const envHasExplicitStateDir = typeof baseEnv.DS_STATE_DIR === "string" && baseEnv.DS_STATE_DIR !== "";
  if (envHasExplicitStateDir) {
    const expandedEnvState = expandTildePath(baseEnv.DS_STATE_DIR!, baseEnv);
    const resolvedEnvState = resolve(serverCwd, expandedEnvState);
    if (
      overlapsPi(expandedEnvState, serverCwd, undefined, baseEnv)
      || overlapsPi(resolvedEnvState, serverCwd, undefined, baseEnv)
    ) {
      stderr.write(`ds-worker mcp: DS_STATE_DIR (${baseEnv.DS_STATE_DIR}) overlaps ~/.pi\n`);
      return 2;
    }
    baseEnv.DS_STATE_DIR = resolvedEnvState;
  } else {
    const startupSnapshot = readConfigSnapshot(cfgPath);
    const rawResolvedState = resolveStateDirFromSnapshot(startupSnapshot, baseEnv);
    const resolvedState = rawResolvedState !== "" ? resolve(serverCwd, rawResolvedState) : "";
    if (
      rawResolvedState !== ""
      && (overlapsPi(rawResolvedState, serverCwd, undefined, baseEnv) || overlapsPi(resolvedState, serverCwd, undefined, baseEnv))
    ) {
      stderr.write(`ds-worker mcp: DS_STATE_DIR (${rawResolvedState}) overlaps ~/.pi\n`);
      return 2;
    }
  }

  const dsWorkerScript = opts.dsWorkerScript ?? defaultDsWorkerScript;
  const maxLineBytes = opts.maxLineBytes ?? MAX_LINE_BYTES;
  const maxChildStdoutBytes = opts.maxChildStdoutBytes ?? DEFAULT_MAX_CHILD_STDOUT_BYTES;
  const maxChildStderrBytes = opts.maxChildStderrBytes ?? DEFAULT_MAX_CHILD_STDERR_BYTES;
  const progressIntervalMs = opts.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS;
  const childKillGraceMs = opts.childKillGraceMs ?? DEFAULT_CHILD_KILL_GRACE_MS;
  const shutdownFlushTimeoutMs = opts.shutdownFlushTimeoutMs ?? 5000;
  const installSignalHandlers = opts.installSignalHandlers ?? (opts.stdin === undefined && opts.stdout === undefined);

  return {
    stdin, stdout, serverCwd, baseEnv, cfgPath, envHasExplicitStateDir, dsWorkerScript,
    maxLineBytes, maxChildStdoutBytes, maxChildStderrBytes, progressIntervalMs,
    childKillGraceMs, shutdownFlushTimeoutMs, installSignalHandlers,
  };
}

export type BuildChildEnv = () => { ok: true; env: NodeJS.ProcessEnv } | { ok: false; error: string };

type SpawnContext = {
  buildChildEnv: BuildChildEnv;
  dsWorkerScript: string;
  maxChildStdoutBytes: number;
  maxChildStderrBytes: number;
  childKillGraceMs: number;
};

export class McpProcessSupervisor {
  private readonly config: SpawnContext;
  private readonly activeChildren: Set<ManagedChild>;
  private readonly cancelChildren: Set<ManagedChild>;

  constructor(config: SpawnContext, activeChildren = new Set<ManagedChild>(), cancelChildren = new Set<ManagedChild>()) {
    this.activeChildren = activeChildren;
    this.cancelChildren = cancelChildren;
    this.config = config;
  }

  terminateNonDeferred(deferred: ReadonlySet<ManagedChild>): Promise<void>[] {
    return [...this.activeChildren].filter(child => !deferred.has(child)).map(child => child.terminate());
  }

  terminateAll(): Promise<void>[] {
    return [...this.activeChildren].map(child => child.terminate());
  }

  hasCancelChildren(): boolean {
    return this.cancelChildren.size > 0;
  }

  terminateCancels(): Promise<void>[] {
    return [...this.cancelChildren].map(child => child.terminate());
  }

  readonly spawn = (
    cliArgs: string[],
    spawnOpts: { cwd: string; stdinText?: string; attachToJob?: ActiveJob; isCancel?: boolean; envOverride?: NodeJS.ProcessEnv },
  ): Promise<SpawnCliResult> => {
    const { buildChildEnv, dsWorkerScript, maxChildStdoutBytes, maxChildStderrBytes, childKillGraceMs } = this.config;
    const { activeChildren, cancelChildren } = this;
    return new Promise<SpawnCliResult>((resolveSpawn) => {
      let childEnv: NodeJS.ProcessEnv;
      if (spawnOpts.envOverride !== undefined) {
        childEnv = spawnOpts.envOverride;
      } else {
        const childEnvRes = buildChildEnv();
        if (!childEnvRes.ok) {
          resolveSpawn({
            code: null,
            signal: null,
            stdout: "",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
            spawnError: childEnvRes.error,
          });
          return;
        }
        childEnv = childEnvRes.env;
      }
      let child: ChildProcess;
      let owner: Win32Job | null = null;
      try {
        if (IS_WIN32 && cliArgs[1] !== "--detach") {
          owner = launchWin32Job([process.execPath, dsWorkerScript, ...cliArgs], {
            cwd: spawnOpts.cwd, env: { ...childEnv, PWD: spawnOpts.cwd }, input: spawnOpts.stdinText ?? "",
          });
          if (!owner) throw new Error("Win32 job did not start");
          child = owner.child;
        } else child = spawn(process.execPath, [dsWorkerScript, ...cliArgs], {
          cwd: spawnOpts.cwd,
          env: { ...childEnv, PWD: spawnOpts.cwd },
          stdio: ["pipe", "pipe", "pipe"],
          shell: false,
          detached: true,
          windowsHide: true,
        });
      } catch (error) {
        resolveSpawn({
          code: null,
          signal: null,
          stdout: "",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          spawnError: error instanceof Error ? error.message : String(error),
        });
        return;
      }

      const outChunks: Buffer[] = [];
      let outBytes = 0;
      let outTruncated = false;
      const errChunks: Buffer[] = [];
      let errBytes = 0;
      let errTruncated = false;
      let settled = false;
      let exited = false;
      let killPromise: Promise<void> | null = null;
      let exitWaiters: Array<() => void> = [];

      const notifyExited = (): void => {
        if (exited) return;
        exited = true;
        const waiters = exitWaiters.splice(0);
        for (const w of waiters) w();
      };

      const managed: ManagedChild = {
        child,
        terminate: (): Promise<void> => {
          if (owner) return owner.stop().then(() => {});
          if (killPromise !== null) return killPromise;
          killPromise = new Promise<void>((resolveKill) => {
            if (exited) {
              resolveKill();
              return;
            }
            let done = false;
            const finish = (): void => {
              if (done) return;
              done = true;
              clearTimeout(graceTimer);
              clearTimeout(hardTimer);
              resolveKill();
            };
            exitWaiters.push(finish);
            try { child.stdin?.destroy(); } catch {}
            signalProcessGroup(child, "SIGTERM");
            const graceTimer = setTimeout(() => {
              if (!exited) {
                signalProcessGroup(child, "SIGKILL");
                try { child.stdout?.destroy(); } catch {}
                try { child.stderr?.destroy(); } catch {}
              }
            }, childKillGraceMs);
            graceTimer.unref();
            const hardTimer = setTimeout(() => {
              finish();
            }, childKillGraceMs + 1000);
            hardTimer.unref();
          });
          return killPromise;
        },
      };

      const childBucket = spawnOpts.isCancel ? cancelChildren : activeChildren;
      childBucket.add(managed);
      if (spawnOpts.attachToJob !== undefined) {
        spawnOpts.attachToJob.currentChild = managed;
      }

      const finish = (result: SpawnCliResult): void => {
        if (settled) return;
        settled = true;
        childBucket.delete(managed);
        if (spawnOpts.attachToJob !== undefined && spawnOpts.attachToJob.currentChild === managed) {
          spawnOpts.attachToJob.currentChild = null;
        }
        notifyExited();
        resolveSpawn(result);
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        if (outTruncated) return;
        const remaining = maxChildStdoutBytes - outBytes;
        if (chunk.length <= remaining) {
          outChunks.push(chunk);
          outBytes += chunk.length;
        } else {
          if (remaining > 0) {
            outChunks.push(Buffer.from(chunk.subarray(0, remaining)));
            outBytes += remaining;
          }
          outTruncated = true;
        }
      });
      child.stdout?.on("error", () => {});

      child.stderr?.on("data", (chunk: Buffer) => {
        if (errTruncated) return;
        const remaining = maxChildStderrBytes - errBytes;
        if (chunk.length <= remaining) {
          errChunks.push(chunk);
          errBytes += chunk.length;
        } else {
          if (remaining > 0) {
            errChunks.push(Buffer.from(chunk.subarray(0, remaining)));
            errBytes += remaining;
          }
          errTruncated = true;
        }
      });
      child.stderr?.on("error", () => {});

      child.stdin?.on("error", () => {});

      child.once("error", (err: Error) => {
        if (owner && child.pid !== undefined) return;
        finish({
          code: null,
          signal: null,
          stdout: "",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          spawnError: err.message,
        });
      });

      child.once("close", async (code, signal) => {
        const proof = await owner?.completion;
        finish({
          code: proof ? proof.code : code,
          signal,
          stdout: decodeBoundedBuffer(outChunks, outBytes, outTruncated),
          stderr: decodeBoundedBuffer(errChunks, errBytes, errTruncated),
          stdoutTruncated: outTruncated,
          stderrTruncated: errTruncated,
          spawnError: proof && !proof.ok ? "Win32 job: " + proof.reason : null,
        });
      });

      if (owner) return;
      if (spawnOpts.stdinText !== undefined) {
        try {
          child.stdin?.end(spawnOpts.stdinText, "utf8");
        } catch {}
      } else {
        try {
          child.stdin?.end();
        } catch {}
      }
    });
  };
}

export function createMcpSpawnCli(config: SpawnContext & {
  activeChildren: Set<ManagedChild>;
  cancelChildren: Set<ManagedChild>;
}) {
  return new McpProcessSupervisor(config, config.activeChildren, config.cancelChildren).spawn;
}

export type RpcContext = {
  isShuttingDown: () => boolean;
  activeJobs: Map<string, ActiveJob>;
  sendResult: (id: JsonRpcId, result: unknown) => void;
  sendError: (id: JsonRpcId, code: number, message: string) => void;
};
