import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { DeadlineExceeded } from "../platform/process-watchdog.mts";
import {
  sandboxBackendForPlatform,
  resolveBwrapPath,
  bwrapStatusHasChildPid,
  launchRefusal,
  type V3ProfileKind,
  ToolchainRefusalError,
  escapeSbplString,
  isInsideOrEqual,
  safeRealpath,
  userSecretDenyPaths,
  deriveToolchains,
  buildSanitizedPath,
} from "./sandbox-toolchains.mts";

const LAUNCHER = "/usr/bin/sandbox-exec";
const PROBE_TIMEOUT = 10000;

const MKTEMP = `#!/bin/sh
dir="\${TMPDIR:-/tmp}"
dir="\${dir%/}"
bare=1
d=
q=
p=
t=
for arg in "$@"; do
  case "$arg" in
    --) bare=; break ;;
    -d) d=-d ;;
    -q) q=-q ;;
    -dq|-qd) d=-d; q=-q ;;
    *) bare= ;;
  esac
  case "$arg" in
    --tmpdir*|-p*|-[dqu]p*|-[dqu][dqu]p*|-[dqu][dqu][dqu]p*) p=1 ;;
    -t*|-[dqu]t*|-[dqu][dqu]t*|-[dqu][dqu][dqu]t*) t=1 ;;
  esac
done
[ -z "$bare" ] || exec /usr/bin/mktemp $d $q "$dir/tmp.XXXXXXXXXX"
[ -z "$t" ] || [ -n "$p" ] || exec /usr/bin/mktemp -p "$dir" "$@"
exec /usr/bin/mktemp "$@"
`;

function shims(run: string): string {
  const dir = join(run, "bin");
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const mktemp = join(dir, "mktemp");
  writeFileSync(mktemp, MKTEMP, { mode: 0o755 });
  chmodSync(mktemp, 0o755);
  return realpathSync.native(dir);
}

export function resolveV3ProfilePath(kind: V3ProfileKind): string {
  const relCandidates = [
    `../../sandbox/${kind}.sb`,
    `../../skills/worker/sandbox/${kind}.sb`,
    `../../../../../skills/worker/sandbox/${kind}.sb`,
    `../../../../skills/worker/sandbox/${kind}.sb`,
  ];
  for (const rel of relCandidates) {
    const candidate = fileURLToPath(new URL(rel, import.meta.url));
    if (existsSync(candidate)) return candidate;
  }
  return fileURLToPath(new URL(relCandidates[0]!, import.meta.url));
}

export function loadV3Profile(kind: V3ProfileKind): string {
  return builder.loadV3Profile(kind);
}

export function ensureMktempShim(run: string): string {
  return builder.ensureMktempShim(run);
}

function collectAncestors(paths: string[]): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    if (!p || !isAbsolute(p)) continue;
    let cur = dirname(p);
    while (cur !== sep && cur !== "." && cur !== "") {
      out.add(cur);
      const next = dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }
  return [...out];
}

export type V3SandboxOptions = {
  kind: V3ProfileKind;
  stateDir: string;
  runDir: string;
  workDir?: string;
  tmpDir?: string;
  fakeHome: string;
  cwd?: string;
  shimsDir?: string;
  mktempShim?: string;
  stagedScript?: string;
  trustedCodeFiles?: string[];
  extraRoots?: string[];
  resolvedBins?: string[];
  activeConfigPath?: string;
  verifyNetwork?: "none" | "loopback";
  jsonStatusFd?: number;
};

const BWRAP_PATH_BAD_RE = /[\0\r\n]/;

function validateBwrapPath(value: string, label: string): string {
  if (!value || !value.startsWith("/") || BWRAP_PATH_BAD_RE.test(value)) {
    throw new ToolchainRefusalError(`bwrap ${label} must be a safe absolute path`);
  }
  return value;
}

export function buildBwrapSandboxCommand(
  command: string[],
  opts: V3SandboxOptions & { bwrapPath?: string; cwd?: string },
): { command: string[]; profileText: string; env: Record<string, string> } {
  const bwrapBin = opts.bwrapPath ?? resolveBwrapPath() ?? "/usr/bin/bwrap";
  const stateReal = validateBwrapPath(safeRealpath(opts.stateDir), "stateDir");
  const runReal = validateBwrapPath(safeRealpath(opts.runDir), "runDir");
  const workReal = validateBwrapPath(opts.workDir ? safeRealpath(opts.workDir) : runReal, "workDir");
  const tmpReal = validateBwrapPath(opts.tmpDir ? safeRealpath(opts.tmpDir) : join(runReal, "tmp"), "tmpDir");
  const fakeHomeReal = validateBwrapPath(safeRealpath(opts.fakeHome), "fakeHome");
  const cwdReal = validateBwrapPath(
    opts.cwd ? safeRealpath(opts.cwd) : (opts.kind === "helper" ? runReal : workReal),
    "cwd",
  );
  const tc = opts.extraRoots !== undefined && opts.resolvedBins !== undefined
    ? { extraRoots: opts.extraRoots, resolvedBins: opts.resolvedBins }
    : deriveToolchains({ stateDir: stateReal, activeConfigPath: opts.activeConfigPath, platform: "linux" });

  const extraRoots = [...new Set(tc.extraRoots.map((r) => validateBwrapPath(safeRealpath(r), "extraRoot")))];
  const trustedFiles = [...new Set((opts.trustedCodeFiles ?? []).map((f) => validateBwrapPath(safeRealpath(f), "trustedCodeFile")))];

  const pathValue = buildSanitizedPath({
    resolvedBins: tc.resolvedBins,
    extraRoots,
    workDir: workReal,
    tmpDir: tmpReal,
    fakeHome: fakeHomeReal,
    seatbeltActive: true,
    platform: "linux",
  });

  const env: Record<string, string> = {
    PATH: pathValue,
    HOME: fakeHomeReal,
    XDG_CONFIG_HOME: join(fakeHomeReal, ".config"),
    TMPDIR: opts.kind === "reader" ? fakeHomeReal : tmpReal,
    LANG: process.env.LANG || "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    OPENSSL_CONF: "/dev/null",
    ...(opts.kind === "worker"
      ? {
          XDG_CACHE_HOME: join(tmpReal, "cache"),
          npm_config_cache: join(tmpReal, "npm-cache"),
        }
      : {}),
  };

  const args: string[] = [
    "--die-with-parent",
    "--new-session",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--unshare-cgroup-try",
    "--unshare-net",
  ];
  if (opts.jsonStatusFd !== undefined) {
    if (!Number.isInteger(opts.jsonStatusFd) || opts.jsonStatusFd < 3) {
      throw new ToolchainRefusalError("bwrap jsonStatusFd must be an integer >= 3");
    }
    args.push("--json-status-fd", String(opts.jsonStatusFd));
  }
  args.push("--ro-bind", "/usr", "/usr");

  if (process.platform === "linux") {
    for (const maskPath of ["/usr/local/etc", "/usr/local/var"]) {
      try {
        if (lstatSync(maskPath).isDirectory()) {
          args.push("--tmpfs", maskPath, "--remount-ro", maskPath);
        }
      } catch {}
    }
  }

  const sysPaths = process.platform === "linux"
    ? ["/bin", "/sbin", "/lib", "/lib64", "/lib32", "/libx32"]
    : ["/bin", "/sbin", "/lib", "/lib64"];
  for (const sysPath of sysPaths) {
    if (process.platform === "linux") {
      try {
        const st = lstatSync(sysPath);
        if (st.isSymbolicLink()) {
          args.push("--symlink", readlinkSync(sysPath, "utf8"), sysPath);
        } else if (st.isDirectory()) {
          args.push("--ro-bind", sysPath, sysPath);
        }
      } catch {}
    } else {
      args.push("--symlink", `usr${sysPath}`, sysPath);
    }
  }

  args.push(
    "--ro-bind", "/etc", "/etc",
    "--dev", "/dev",
    "--proc", "/proc",
    "--tmpfs", "/tmp",
  );

  for (const r of extraRoots) {
    args.push("--ro-bind", r, r);
  }
  for (const f of trustedFiles) {
    args.push("--ro-bind", f, f);
  }

  if (opts.kind === "reader") {
    args.push("--ro-bind", workReal, workReal);
    args.push("--ro-bind", fakeHomeReal, fakeHomeReal);
  } else if (opts.kind === "worker") {
    args.push("--bind", workReal, workReal);
    args.push("--bind", tmpReal, tmpReal);
    args.push("--ro-bind", fakeHomeReal, fakeHomeReal);
  } else {
    args.push("--bind", runReal, runReal);
  }

  args.push("--remount-ro", "/");
  args.push("--chdir", cwdReal);
  args.push("--clearenv");
  for (const [k, v] of Object.entries({ ...env, PWD: cwdReal })) {
    args.push("--setenv", k, v);
  }
  args.push("--", ...command);

  return { command: [bwrapBin, ...args], profileText: "", env };
}

export function buildSeatbeltSandboxCommand(
  command: string[],
  opts: V3SandboxOptions,
): { command: string[]; profileText: string; env: Record<string, string> } {
  const baseTemplate = loadV3Profile(opts.kind);
  if (baseTemplate === "") {
    throw new Error(`cannot read ${opts.kind}.sb profile`);
  }
  const stateReal = safeRealpath(opts.stateDir);
  const runReal = safeRealpath(opts.runDir);
  const workReal = opts.workDir ? safeRealpath(opts.workDir) : runReal;
  const tmpReal = opts.tmpDir ? safeRealpath(opts.tmpDir) : join(runReal, "tmp");
  const fakeHomeReal = safeRealpath(opts.fakeHome);
  const mktempReal = opts.mktempShim ? safeRealpath(opts.mktempShim) : join(runReal, "bin", "mktemp");
  const tc = opts.extraRoots !== undefined && opts.resolvedBins !== undefined
    ? { extraRoots: opts.extraRoots, resolvedBins: opts.resolvedBins }
    : deriveToolchains({ stateDir: stateReal, activeConfigPath: opts.activeConfigPath });

  const trustedFiles = (opts.trustedCodeFiles ?? []).map((f) => safeRealpath(f));
  const trustedOutsideState = trustedFiles.filter((f) => !isInsideOrEqual(f, stateReal));
  const trustedInsideState = trustedFiles.filter((f) => isInsideOrEqual(f, stateReal));

  const targetPathsForMeta = [
    runReal,
    workReal,
    tmpReal,
    fakeHomeReal,
    ...tc.extraRoots,
    ...trustedFiles,
    ...(opts.kind === "worker" ? [mktempReal] : []),
    ...(opts.stagedScript ? [safeRealpath(opts.stagedScript)] : []),
  ];
  const allAncestors = collectAncestors(targetPathsForMeta);
  const metaOutside = allAncestors.filter((a) => !isInsideOrEqual(a, stateReal));
  const metaInside = allAncestors.filter((a) => isInsideOrEqual(a, stateReal));

  const stage2Lines: string[] = [];
  for (const r of tc.extraRoots) {
    stage2Lines.push(`(allow file-read* (subpath "${escapeSbplString(r)}"))`);
  }
  for (const f of trustedOutsideState) {
    stage2Lines.push(`(allow file-read* (literal "${escapeSbplString(f)}"))`);
  }
  for (const a of metaOutside) {
    stage2Lines.push(`(allow file-read-metadata (literal "${escapeSbplString(a)}"))`);
  }

  const stage4Lines: string[] = [];
  for (const a of metaInside) {
    stage4Lines.push(`(allow file-read-metadata (literal "${escapeSbplString(a)}"))`);
  }
  for (const f of trustedInsideState) {
    stage4Lines.push(`(allow file-read* (literal "${escapeSbplString(f)}"))`);
  }
  if (opts.stagedScript) {
    stage4Lines.push(`(allow file-read* (literal "${escapeSbplString(safeRealpath(opts.stagedScript))}"))`);
  }

  const stage5Lines: string[] = [];
  if (opts.kind === "worker" && opts.verifyNetwork === "loopback") {
    stage5Lines.push('(allow network-bind network-inbound (local tcp "localhost:*"))');
    stage5Lines.push('(allow network-outbound (remote tcp "localhost:*"))');
  }

  const stage6Lines: string[] = [];
  for (const p of userSecretDenyPaths()) {
    const esc = escapeSbplString(p);
    stage6Lines.push(`(deny file-read* (subpath "${esc}") (with message "ds-worker"))`);
    stage6Lines.push(`(deny file-write* (subpath "${esc}") (with message "ds-worker"))`);
  }
  if (opts.activeConfigPath && opts.activeConfigPath !== "") {
    const escCfg = escapeSbplString(safeRealpath(opts.activeConfigPath));
    stage6Lines.push(`(deny file-read* (literal "${escCfg}") (with message "ds-worker"))`);
    stage6Lines.push(`(deny file-write* (literal "${escCfg}") (with message "ds-worker"))`);
  }

  const profileText = baseTemplate
    .replace("; @STAGE2_DYNAMIC", () => stage2Lines.join("\n"))
    .replace("; @STAGE4_DYNAMIC", () => stage4Lines.join("\n"))
    .replace("; @STAGE5_NETWORK", () => stage5Lines.join("\n"))
    .replace("; @STAGE6_USER_DENY", () => stage6Lines.join("\n"));

  const params: Record<string, string> = {
    STATE_DIR: stateReal,
    ...(opts.kind === "helper"
      ? { RUN_DIR: runReal }
      : opts.kind === "reader"
        ? { WORK: workReal, FAKE_HOME: fakeHomeReal }
        : { WORK: workReal, TMP: tmpReal, FAKE_HOME: fakeHomeReal, MKTEMP_SHIM: mktempReal }),
  };

  const cmd = [
    LAUNCHER,
    ...Object.entries(params).flatMap(([k, v]) => ["-D", `${k}=${v}`]),
    "-p",
    profileText,
    ...command,
  ];

  const shimsDir = opts.kind === "worker" ? (opts.shimsDir ?? dirname(mktempReal)) : undefined;
  const pathValue = buildSanitizedPath({
    resolvedBins: tc.resolvedBins,
    extraRoots: tc.extraRoots,
    shimsDir,
    workDir: workReal,
    tmpDir: tmpReal,
    fakeHome: fakeHomeReal,
    seatbeltActive: true,
  });

  const env: Record<string, string> = {
    PATH: pathValue,
    HOME: fakeHomeReal,
    XDG_CONFIG_HOME: join(fakeHomeReal, ".config"),
    TMPDIR: opts.kind === "reader" ? fakeHomeReal : tmpReal,
    LANG: process.env.LANG || "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    OPENSSL_CONF: "/dev/null",
    ...(opts.kind === "worker"
      ? {
          XDG_CACHE_HOME: join(tmpReal, "cache"),
          npm_config_cache: join(tmpReal, "npm-cache"),
        }
      : {}),
  };

  return { command: cmd, profileText, env };
}

const BWRAP_INSTALL_HINT = "DS_WORKER_SANDBOX=on on Linux requires bubblewrap (bwrap); install it (e.g. sudo apt install bubblewrap) or set DS_WORKER_SANDBOX=off in ~/.config/ds-worker/config";

const UNSUPPORTED = "DS_WORKER_SANDBOX=on needs macOS (sandbox-exec) or Linux (bwrap)";

interface SandboxBackendStrategy {
  build: typeof buildV3SandboxCommand;
  probeBinary(): string | null;
  probeOptions(opts: V3SandboxOptions): V3SandboxOptions;
  readonly statusPipe: boolean;
  readonly missingBinaryHint: string;
  formatRefusal(refused: string): string;
}

class BwrapSandboxStrategy implements SandboxBackendStrategy {
  readonly build = buildBwrapSandboxCommand;
  readonly statusPipe = true;
  readonly missingBinaryHint = BWRAP_INSTALL_HINT;

  probeBinary(): string | null {
    if (resolveBwrapPath() === null) return null;
    return existsSync("/usr/bin/true") ? "/usr/bin/true" : "/bin/true";
  }

  probeOptions(opts: V3SandboxOptions): V3SandboxOptions {
    return { ...opts, jsonStatusFd: 4 };
  }

  formatRefusal(refused: string): string {
    if (/uid map|userns|namespace|permission denied|operation not permitted/i.test(refused)) {
      return `${refused} (check /proc/sys/kernel/apparmor_restrict_unprivileged_userns or install the bubblewrap AppArmor profile, or set DS_WORKER_SANDBOX=off in ~/.config/ds-worker/config)`;
    }
    return refused;
  }
}

class SeatbeltSandboxStrategy implements SandboxBackendStrategy {
  readonly build = buildSeatbeltSandboxCommand;
  readonly statusPipe = false;
  readonly missingBinaryHint = UNSUPPORTED;

  probeBinary(): string { return "/usr/bin/true"; }
  probeOptions(opts: V3SandboxOptions): V3SandboxOptions { return opts; }
  formatRefusal(refused: string): string { return refused; }
}

class SandboxCommandBuilder {
  private readonly strategies: ReadonlyMap<ReturnType<typeof sandboxBackendForPlatform>, SandboxBackendStrategy>;
  private readonly v3ProfileCache = new Map<V3ProfileKind, string>();
  private readonly mktempShimCache = new Map<string, string>();

  constructor(strategies: SandboxCommandBuilder["strategies"]) {
    this.strategies = strategies;
  }

  loadV3Profile(kind: V3ProfileKind): string {
    const cached = this.v3ProfileCache.get(kind);
    if (cached !== undefined) return cached;
    try {
      const text = readFileSync(resolveV3ProfilePath(kind), "utf8").replace(/\r\n/g, "\n");
      this.v3ProfileCache.set(kind, text);
      return text;
    } catch {
      return "";
    }
  }

  ensureMktempShim(run: string): string {
    const cached = this.mktempShimCache.get(run);
    if (cached !== undefined && existsSync(cached)) return cached;
    const dir = shims(run);
    const real = realpathSync.native(join(dir, "mktemp"));
    this.mktempShimCache.set(run, real);
    return real;
  }

  build(command: string[], opts: V3SandboxOptions) {
    const strategy = this.strategies.get(sandboxBackendForPlatform(process.platform)) ?? this.strategies.get("seatbelt")!;
    return strategy.build(command, opts);
  }

  problem(opts: V3SandboxOptions, deadlineMs?: number): string | null {
    const strategy = this.strategies.get(sandboxBackendForPlatform(process.platform));
    if (!strategy) return UNSUPPORTED;
    const probeBin = strategy.probeBinary();
    if (probeBin === null) return strategy.missingBinaryHint;
    let built: { command: string[]; profileText: string; env: Record<string, string> };
    try {
      built = strategy.build([probeBin], strategy.probeOptions(opts));
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    let timeout = PROBE_TIMEOUT;
    if (deadlineMs !== undefined && Number.isFinite(deadlineMs)) {
      const left = deadlineMs - performance.now();
      if (left <= 0) throw new DeadlineExceeded("max-runtime exceeded during sandbox probe");
      timeout = Math.max(1, Math.min(PROBE_TIMEOUT, Math.floor(left)));
    }
    const check = spawnSync(built.command[0] ?? "", built.command.slice(1), {
      env: { ...built.env, PWD: opts.cwd ?? opts.workDir ?? opts.runDir },
      encoding: "utf8",
      maxBuffer: Infinity,
      timeout,
      killSignal: "SIGKILL",
      ...(strategy.statusPipe ? { stdio: ["ignore", "pipe", "pipe", "ignore", "pipe"] as const } : {}),
    });
    const code = (check.error as NodeJS.ErrnoException | undefined)?.code;
    const bwrapChildStarted = strategy.statusPipe ? bwrapStatusHasChildPid(String(check.output?.[4] ?? "")) : undefined;
    const refused = launchRefusal(check.status, check.stderr ?? "", process.platform, strategy.statusPipe ? { bwrapChildStarted } : undefined);
    if (refused !== null) return strategy.formatRefusal(refused);
    if (deadlineMs !== undefined && Number.isFinite(deadlineMs) && performance.now() >= deadlineMs) {
      throw new DeadlineExceeded("max-runtime exceeded during sandbox probe");
    }
    if (check.status === 0) return null;
    if (code === "ETIMEDOUT") return `the sandbox probe did not finish in ${PROBE_TIMEOUT / 1000} s`;
    if (code === "ENOENT") {
      return strategy.missingBinaryHint;
    }
    const first = (check.stderr ?? "").split("\n")[0] ?? "";
    return first !== "" ? first : `exit ${check.status ?? 127}`;
  }
}

const builder = new SandboxCommandBuilder(new Map<ReturnType<typeof sandboxBackendForPlatform>, SandboxBackendStrategy>([
  ["bwrap", new BwrapSandboxStrategy()],
  ["seatbelt", new SeatbeltSandboxStrategy()],
]));

export function buildV3SandboxCommand(
  command: string[],
  opts: V3SandboxOptions,
): { command: string[]; profileText: string; env: Record<string, string> } {
  return builder.build(command, opts);
}

export function v3SandboxProblem(
  opts: V3SandboxOptions,
  deadlineMs?: number,
): string | null {
  return builder.problem(opts, deadlineMs);
}
