import { maskFlag } from "../platform/guards.mts";
import { hasGitSegment } from "../platform/path-match.mts";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { VerifyChanges } from "../workspace/capture.mts";
import { normalizeEffort } from "../config/config.mts";
import type { ConfigSnapshot, ResolvedRoleConfig, SandboxPolicy, VerifyNetworkPolicy } from "../config/config.mts";
import { DEFAULT_PROGRESS_INTERVAL_SEC, isSafeRunId } from "../detach/detach.mts";
import { IS_WIN32, hasWin32Stream, callerDir, foldPath, onPath } from "../platform/io.mts";
import type { Excluded } from "../workspace/isolated-copy.mts";
import type { Execution, Verdict } from "../outcome/outcome.mts";
import { armDeadlineTimer } from "../platform/process-watchdog.mts";
import type { AttachedFile } from "../runtime/prompts.mts";

const MAX_TIME_LIMIT_SEC = BigInt(Number.MAX_SAFE_INTEGER);

const USAGE = `ds-worker — standalone zero-dependency delegated subagent runner (v3).
The caller is the supervisor: what this prints is a claim to verify.

  ds-worker <role> [options] "<prompt>"        ("-" reads the prompt from stdin)
  ds-worker status <run> [--json]              inspect a detached or recorded run's status
  ds-worker wait <run> [--timeout <sec>] [--poll-ms <ms>] [--fail-on-verdict] [--json]
                                               wait for a detached run to finish (exit 7 if still running)
  ds-worker cancel <run> [--json]              cancel a running detached run via SIGTERM
  ds-worker setup [options]                    configure endpoints, presets, roles, and defaults (--gui for browser UI)
  ds-worker ui [--port <n>] [--no-open] [--config <path>]
                                               open local web control center (127.0.0.1 only)
  ds-worker mcp [--config <path>]              start zero-dependency stdio MCP bridge
  ds-worker connect [list|core|all|<tool...>] [--unlink]
                                               link ds-worker skill into coding tools (claude/codex/agy/gemini/opencode/omp/hermes)
  ds-worker connect codex --mcp [--unlink]     link Codex skill and configure [mcp_servers.ds-worker] (--unlink removes it)
  ds-worker apply <run> [--allow-flagged] [--allow-verify-dirty]
                                               write a worker run's change into its folder
  ds-worker gc [--older-than <dur>] [--dry-run] [--yes] [--include-unapplied] [--json]
                                               clean expired runs, reader logs, and dead locks

roles:
  explorer   read-only: map code, repeat a search, gather candidates
  reviewer   read-only: diagnose a log, a stack trace, a diff
  worker     make a tightly specified change in an isolated copy under DS_STATE_DIR/runs
  critic     0-tool document audit (requires --file)
  direct     0-tool single request with --file contents inlined

options:
  --file <path>              attach a file (repeatable)
  --model <name>             override model for this call
  --endpoint <url>           override OpenAI-compatible endpoint URL
  --api-key-env <VAR>        override env var name holding the API key
  --effort <level>           override reasoning effort (none|low|medium|high|max|off|minimal|xhigh)
  --variant <level>          alias for --effort
  --wire <chat|responses|anthropic>  override wire protocol (responses only for critic/direct)
  --max-runtime <sec>        give the run up after this long
  --detach                   start in background and return immediately with run ID & PID
  --json                     print the result as one JSON v2 object
  --fail-on-verdict          exit 6 when worker is not DONE or critic is FIX_NEEDED
  --allow-dotenv             allow project secret files (.env, private keys) on remote endpoints
  --quiet                    suppress summary and progress heartbeats on stderr (keep errors)
  --progress-interval <sec>  periodic progress heartbeat on stderr (default 60, 0 = never)
not for direct:
  --dir <path>               where the agent works (default: the current directory)
  --idle-timeout <sec>       give the run up after this long without stream progress (0 disables idle timeout; bounded by --max-runtime)
worker only:
  --verify <command>         run this in the copy afterwards and report its real result

apply: <run> is the result's run, or its folder under DS_STATE_DIR/runs. Refuses (exit 2)
  any run that is not CLEAN_RESULT + verdict DONE (or VERIFY_DIRTY + DONE with
  --allow-verify-dirty, which applies patch A only), flagged paths without --allow-flagged,
  changed target files, unsafe or .git paths, or active locks.

exit: 0 done, 1 failed, 2 refused/not started, 3 sandbox not applied, 4 no final report,
  5 --verify failed, 6 non-passing verdict (--fail-on-verdict), 7 still running (wait --timeout),
  124 timeout, 130 cancelled
`;

export class Refusal extends Error {
  readonly code: number;
  readonly sweepOk: boolean;
  readonly survivors: number[];
  constructor(message: string, code = 2, sweepOk = true, survivors: number[] = []) {
    super(message);
    this.code = code;
    this.sweepOk = sweepOk;
    this.survivors = survivors;
  }
}

type Role = "explorer" | "reviewer" | "worker" | "critic" | "direct";

export type Options = {
  role: Role;
  model: string;
  modelExplicit: boolean;
  endpoint: string;
  apiKeyEnv: string | undefined;
  effort: string;
  wire: string;
  dir: string;
  realDir: string;
  variant: string;
  verify: string;
  json: boolean;
  failOnVerdict: boolean;
  allowDotenv: boolean;
  quiet: boolean;
  detach: boolean;
  internalDetachedRun: string | null;
  progress: number;
  files: string[];
  prompt: string;
  idleTimeout: number;
  maxRuntime: number;
  deadlineMs: number;
};

export type ValidatedRun = {
  resolved: ResolvedRoleConfig;
  redact: (s: string) => string;
  netPolicy: VerifyNetworkPolicy;
  attachments: AttachedFile[];
  blockProjectSecrets: boolean;
};

export type Logs = { raw: string; err: string; verify: string };

export type Result = {
  schema_version: 2;
  role: string;
  outcome: string;
  execution: Execution;
  verdict: Verdict;
  exit: number;
  status: string;
  agent: string | null;
  model: string | null;
  dir: string;
  work_dir: string | null;
  run: string | null;
  session: null;
  tools: unknown[];
  tokens: unknown;
  text: string;
  errors: string[];
  sweep_ok: boolean;
  survivors: number[];
  changed_files: string[] | null;
  excluded: Excluded[] | null;
  flagged: string[] | null;
  ignored: string[] | null;
  patch: string | null;
  patch_sha256: string | null;
  raw_log: string;
  stderr_log: string;
  verify: { command: string; exit: number; timed_out?: boolean; log: string } | null;
  verify_changes: VerifyChanges | null;
  sandbox: string;
};

export type Redact = (s: string) => string;
export type OnRedact = (redact: Redact) => void;
export type Lifecycle = { run: string; started: boolean };
export type RunContext = {
  options: Options;
  stateDir: string;
  snapshot: ConfigSnapshot;
  policy: SandboxPolicy;
  validated: ValidatedRun;
  detachedRunDir: string | null;
  lifecycle: Lifecycle;
  cancelSignal: AbortSignal;
  processStartMs: number;
};

export type ActiveDetachedContext = {
  runDir: string;
  run: string;
  role: string;
  dir: string;
  failOnVerdict: boolean;
  jsonMode: boolean;
};

export function usage(): never {
  process.stderr.write(USAGE);
  throw new Refusal("");
}

export function isOptionLikeValue(v: string): boolean {
  return v.startsWith("--") || v === "-h" || v === "-q";
}

export { maskFlag };

export async function parseArgs(
  argv: string[],
  snapshot: ConfigSnapshot,
  lifecycle: Lifecycle,
  cancelSignal: AbortSignal,
  processStartMs: number,
  onOutputJson: (value: boolean) => void,
): Promise<Options> {
  if (argv.length === 0) usage();
  const roleArg = argv[0] ?? "";
  if (roleArg === "-h" || roleArg === "--help") usage();

  if (!["explorer", "reviewer", "worker", "critic", "direct"].includes(roleArg)) {
    throw new Refusal(`unknown role '${roleArg}' (expected: explorer | reviewer | worker | critic | direct)`);
  }
  const role = roleArg as Role;

  const defaultIdle = process.env.DS_IDLE_TIMEOUT || snapshot.entries.get("DS_IDLE_TIMEOUT") || "1200";
  const defaultMax = process.env.DS_MAX_RUNTIME || snapshot.entries.get("DS_MAX_RUNTIME") || "3600";

  let model = "";
  let modelExplicit = false;
  let endpoint = "";
  let apiKeyEnv: string | undefined;
  let effort = "";
  let wire = "";
  let dir = "";
  let variant = "";
  let verify = "";
  let json = false;
  let failOnVerdict = false;
  let allowDotenv = false;
  let quiet = false;
  let detach = false;
  let internalDetachedRun: string | null = null;
  let progress = String(DEFAULT_PROGRESS_INTERVAL_SEC);
  const files: string[] = [];
  let prompt = "";
  let idleTimeout = defaultIdle;
  let maxRuntime = defaultMax;
  let stdinUsed = false;

  const valueFlags = new Set([
    "--file", "--model", "--endpoint", "--api-key-env", "--effort", "--wire",
    "--max-runtime", "--dir", "--variant", "--idle-timeout", "--verify", "--progress-interval",
    "--internal-detached-run",
  ]);
  let preJson = false;
  let preMaxRaw = defaultMax;
  let preMaxMissing = false;
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i] ?? "";
    if (a === "--") break;
    if (a === "-h" || a === "--help") usage();
    if (a === "--json") preJson = true;
    else if (a === "--max-runtime") {
      const next = argv[i + 1] ?? "";
      if (i + 1 >= argv.length || next === "" || isOptionLikeValue(next)) {
        preMaxMissing = true;
      } else {
        preMaxRaw = next;
        preMaxMissing = false;
        i += 1;
      }
    } else if (valueFlags.has(a)) {
      const next = argv[i + 1] ?? "";
      if (i + 1 < argv.length && next !== "" && !isOptionLikeValue(next)) i += 1;
    }
  }
  onOutputJson(preJson);
  if (preMaxMissing) {
    throw new Refusal("--max-runtime needs a value");
  }
  if (!/^\d+$/.test(preMaxRaw)) {
    throw new Refusal("time limits must be whole seconds");
  }
  const preMaxBig = BigInt(preMaxRaw);
  if (preMaxBig <= 0n) {
    throw new Refusal("--max-runtime must be greater than zero");
  }
  if (preMaxBig > MAX_TIME_LIMIT_SEC) {
    throw new Refusal("--max-runtime is out of range");
  }
  const preMaxSec = Number(preMaxRaw);
  const deadlineMs = processStartMs + preMaxSec * 1000;
  if (performance.now() >= deadlineMs) {
    throw new Refusal("max-runtime exceeded during startup", 124);
  }

  let index = 1;
  while (index < argv.length) {
    const arg = argv[index] ?? "";
    const value = argv[index + 1] ?? "";
    if (arg === "--session" || arg === "--continue" || arg.startsWith("--session=")) {
      throw new Refusal("--session and --continue were removed in ds-worker v3; every run starts fresh");
    }
    if (arg === "--api-key" || arg.startsWith("--api-key=")) {
      throw new Refusal("--api-key is forbidden on argv (use --api-key-env or configure DS_API_KEY in 0600 config)");
    }
    if (arg === "--raw") {
      throw new Refusal("--raw was removed in ds-worker v3; use --json");
    }
    if (role === "direct" && ["--dir", "--idle-timeout"].includes(arg)) {
      throw new Refusal(`direct: ${arg} does not apply to 0-tool single-request calls`);
    }
    if (arg === "--verify" && role !== "worker") throw new Refusal(`${arg} is for the worker role`);
    if (valueFlags.has(arg) && (value === "" || isOptionLikeValue(value))) {
      throw new Refusal(`${arg} needs a value`);
    }
    switch (arg) {
      case "--file": {
        if (hasWin32Stream(value)) throw new Refusal("--file must not contain a Windows stream");
        const file = IS_WIN32 ? (isAbsolute(value) ? value : resolve(callerDir(), value)) : (value.startsWith("/") ? value : `${callerDir()}/${value}`);
        let exists = false;
        try { exists = statSync(file).isFile(); } catch {}
        if (!exists) throw new Refusal(`--file ${value} does not exist`);
        files.push(file);
        index += 1;
        break;
      }
      case "--model": model = value; modelExplicit = true; index += 1; break;
      case "--endpoint": endpoint = value; index += 1; break;
      case "--api-key-env": apiKeyEnv = value; index += 1; break;
      case "--effort": {
        try {
          effort = normalizeEffort("--effort", value);
        } catch (error) {
          throw new Refusal(error instanceof Error ? error.message : String(error));
        }
        index += 1;
        break;
      }
      case "--variant": {
        try {
          variant = normalizeEffort("--variant", value);
        } catch (error) {
          throw new Refusal(error instanceof Error ? error.message : String(error));
        }
        index += 1;
        break;
      }
      case "--wire": wire = value; index += 1; break;
      case "--max-runtime": maxRuntime = value; index += 1; break;
      case "--dir": dir = value; index += 1; break;
      case "--idle-timeout": idleTimeout = value; index += 1; break;
      case "--verify": verify = value; index += 1; break;
      case "--progress-interval": progress = value; index += 1; break;
      case "--internal-detached-run": internalDetachedRun = value; index += 1; break;
      case "--detach": detach = true; break;
      case "--json": json = true; onOutputJson(true); break;
      case "--fail-on-verdict": failOnVerdict = true; break;
      case "--allow-dotenv": allowDotenv = true; break;
      case "--quiet": quiet = true; break;
      case "-h":
      case "--help": usage();
      case "--": {
        const rest = argv.slice(index + 1).join(" ");
        prompt = prompt === "" ? rest : `${prompt} ${rest}`;
        index = argv.length;
        continue;
      }
      case "-": {
        if (stdinUsed) throw new Refusal("no prompt given");
        stdinUsed = true;
        const fromStdin = await new Promise<string>((resolveStdin, rejectStdin) => {
          const chunks: Buffer[] = [];
          let settled = false;
          let stopTimer: () => void = () => {};
          const cleanup = (): void => {
            stopTimer();
            cancelSignal.removeEventListener("abort", stop);
            process.stdin.off("data", onData);
            process.stdin.off("error", onError);
            process.stdin.off("end", onEnd);
          };
          const stop = (): void => {
            if (settled) return;
            settled = true;
            cleanup();
            process.stdin.destroy();
            resolveStdin("");
          };
          const onTimeout = (): void => {
            if (settled) return;
            settled = true;
            cleanup();
            process.stdin.destroy();
            rejectStdin(new Refusal("max-runtime exceeded while reading prompt from stdin", 124));
          };
          const onData = (chunk: Buffer): void => { chunks.push(chunk); };
          const onError = (err: Error): void => {
            if (settled) return;
            settled = true;
            cleanup();
            rejectStdin(new Refusal(`could not read prompt from stdin: ${err.message}`));
          };
          const onEnd = (): void => {
            if (settled) return;
            settled = true;
            cleanup();
            resolveStdin(Buffer.concat(chunks).toString("utf8").replace(/\0/g, "").replace(/\n+$/, ""));
          };
          cancelSignal.addEventListener("abort", stop, { once: true });
          process.stdin.on("data", onData);
          process.stdin.on("error", onError);
          process.stdin.on("end", onEnd);
          stopTimer = armDeadlineTimer(deadlineMs, onTimeout);
        });
        if (cancelSignal.aborted && !lifecycle.started) throw new Refusal("cancelled before the run started", 130);
        if (fromStdin !== "") prompt = prompt === "" ? fromStdin : `${prompt} ${fromStdin}`;
        break;
      }
      default:
        if (arg.startsWith("-")) throw new Refusal(`unknown option '${maskFlag(arg)}'`);
        prompt = prompt === "" ? arg : `${prompt} ${arg}`;
        break;
    }
    index += 1;
  }

  if (prompt === "") throw new Refusal("no prompt given");
  if (detach && internalDetachedRun !== null) {
    throw new Refusal("--detach cannot be combined with --internal-detached-run");
  }
  if (internalDetachedRun !== null && !isSafeRunId(internalDetachedRun)) {
    throw new Refusal("invalid --internal-detached-run identifier");
  }
  if (detach && prompt.replace(/\0/g, "").replace(/\n+$/, "") === "") {
    throw new Refusal("no prompt given");
  }
  if (!/^\d+$/.test(idleTimeout) || !/^\d+$/.test(maxRuntime) || !/^\d+$/.test(progress)) {
    throw new Refusal("time limits must be whole seconds");
  }
  const max = BigInt(maxRuntime);
  if (max <= 0n) throw new Refusal("--max-runtime must be greater than zero");
  if (max > MAX_TIME_LIMIT_SEC) throw new Refusal("--max-runtime is out of range");
  if (BigInt(idleTimeout) > MAX_TIME_LIMIT_SEC) throw new Refusal("--idle-timeout is out of range");
  if (BigInt(progress) > MAX_TIME_LIMIT_SEC) throw new Refusal("--progress-interval is out of range");

  const given = dir === "" ? "." : dir;
  if (hasWin32Stream(given)) throw new Refusal("--dir must not contain a Windows stream");
  dir = resolve(callerDir(), given);
  let named = "";
  let real = "";
  try {
    named = realpathSync.native(dir);
    real = realpathSync.native(IS_WIN32 ? (isAbsolute(given) ? given : resolve(process.cwd(), given)) : (given.startsWith("/") ? given : `${process.cwd()}/${given}`));
  } catch {}
  if (real === "" || !statSync(real).isDirectory()) throw new Refusal("--dir does not exist");
  if (foldPath(named) !== foldPath(real)) throw new Refusal(`--dir ${given} names ${named} here, but ${real} through the links it passes: give the folder without ..`);
  if (hasWin32Stream(real)) throw new Refusal("--dir resolves to a Windows stream");
  if (hasGitSegment(real, { normalizeWin32: IS_WIN32 })) {
    throw new Refusal(`${role === "direct" ? "the current folder" : `--dir ${given}`} is inside a repository's .git folder (${real}): give the project folder`);
  }
  if (!onPath("git")) throw new Refusal("git not found on PATH");

  return {
    role, model, modelExplicit, endpoint, apiKeyEnv, effort, wire, dir, realDir: real, variant, verify,
    json, failOnVerdict, allowDotenv, quiet, detach, internalDetachedRun, progress: Number(progress), files, prompt,
    idleTimeout: Number(idleTimeout), maxRuntime: Number(maxRuntime), deadlineMs,
  };
}

export function buildDetachedChildArgs(options: Options, run: string): string[] {
  const args: string[] = [options.role, "--internal-detached-run", run];
  for (const file of options.files) {
    args.push("--file", file);
  }
  if (options.modelExplicit) args.push("--model", options.model);
  if (options.endpoint !== "") args.push("--endpoint", options.endpoint);
  if (options.apiKeyEnv !== undefined) args.push("--api-key-env", options.apiKeyEnv);
  if (options.effort !== "") args.push("--effort", options.effort);
  if (options.variant !== "") args.push("--variant", options.variant);
  if (options.wire !== "") args.push("--wire", options.wire);
  if (options.role !== "direct") {
    args.push("--dir", options.dir);
    args.push("--idle-timeout", String(options.idleTimeout));
  }
  args.push("--max-runtime", String(options.maxRuntime));
  args.push("--progress-interval", String(options.progress));
  if (options.role === "worker" && options.verify !== "") {
    args.push("--verify", options.verify);
  }
  if (options.json) args.push("--json");
  if (options.failOnVerdict) args.push("--fail-on-verdict");
  if (options.allowDotenv) args.push("--allow-dotenv");
  if (options.quiet) args.push("--quiet");
  args.push("-");
  return args;
}
