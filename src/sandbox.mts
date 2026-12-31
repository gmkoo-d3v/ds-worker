import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalPath, pathsOverlap, realHome } from "./config.mts";
import { findOnPath, foldPath, resolveGitBashPath, stripTrailingSep } from "./io.mts";
import { DeadlineExceeded } from "./process-watchdog.mts";

const LAUNCHER = "/usr/bin/sandbox-exec";
const PROBE_TIMEOUT = 10000;

export type SandboxBackend = "seatbelt" | "bwrap" | "none";

export const FIXED_LINUX_SYSTEM_READ_ROOTS: readonly string[] = [
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/lib32",
  "/libx32",
  "/etc",
];

export function sandboxBackendForPlatform(platform: NodeJS.Platform = process.platform): SandboxBackend {
  if (platform === "darwin") return "seatbelt";
  if (platform === "linux") return "bwrap";
  return "none";
}

export function isOsSandboxSupportedPlatform(platform: NodeJS.Platform = process.platform): boolean {
  return sandboxBackendForPlatform(platform) !== "none";
}

export function resolveBwrapPath(envPath?: string): string | null {
  return findBinaryOnPath("bwrap", envPath ?? process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin");
}

export function bwrapStatusHasChildPid(raw: string): boolean {
  for (const line of raw.split("\n")) {
    const trimmed = line.replace(/\r$/, "").trim();
    if (trimmed === "") continue;
    try {
      const parsed = JSON.parse(trimmed) as { "child-pid"?: unknown };
      const pid = parsed["child-pid"];
      if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) return true;
    } catch {}
  }
  return false;
}

export function launchRefusal(
  status: number | null,
  stderr: string,
  platform: NodeJS.Platform = process.platform,
  opts?: { bwrapChildStarted?: boolean },
): string | null {
  if (platform === "linux") {
    if (opts?.bwrapChildStarted === true) return null;
    if (status === 0 || status === null) return null;
    for (const raw of stderr.split("\n")) {
      const line = raw.replace(/\r$/, "").trim();
      if (/^bwrap:/.test(line)) return line;
    }
    if (opts?.bwrapChildStarted === false) {
      for (const raw of stderr.split("\n")) {
        const line = raw.replace(/\r$/, "").trim();
        if (line !== "") return line;
      }
      return "bwrap failed before launching child";
    }
    return null;
  }
  if (status !== 71) return null;
  for (const raw of stderr.split("\n")) {
    const line = raw.replace(/\r$/, "").trim();
    if (/^sandbox-exec:/.test(line)) return line;
  }
  return null;
}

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

// ---------------------------------------------------------------------------
// v3 Zero-Network Allowlist Seatbelt Engine (P2b)
// ---------------------------------------------------------------------------

export type V3ProfileKind = "reader" | "worker" | "helper";

export class ToolchainRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolchainRefusalError";
  }
}

export const FIXED_SYSTEM_READ_ROOTS: readonly string[] = [
  "/usr",
  "/bin",
  "/sbin",
  "/System",
  "/Library/Developer",
  "/Library/Frameworks",
  "/opt/homebrew/bin",
  "/opt/homebrew/opt",
  "/opt/homebrew/Cellar",
  "/opt/homebrew/lib",
];

export const SYSTEM_DENY_ROOTS: readonly string[] = [
  "/usr/local/etc",
  "/usr/local/var",
  "/opt/homebrew/etc",
  "/opt/homebrew/var",
  "/Library/Keychains",
  "/Library/Application Support",
  "/Library/Preferences",
  "/private/var/db/dslocal",
];

export const USER_SECRET_SUBPATHS: readonly string[] = [
  ".ssh",
  ".pi",
  ".codex",
  ".claude",
  ".config/ds-worker",
  ".config/opencode",
  ".aws",
  ".gnupg",
];

// eslint-disable-next-line no-control-regex
const SBPL_CTRL_RE = /[\x00-\x1f\x7f]/;

export function escapeSbplString(value: string): string {
  if (SBPL_CTRL_RE.test(value)) {
    throw new ToolchainRefusalError("SBPL path contains forbidden control character");
  }
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function isInsideOrEqual(target: string, root: string): boolean {
  const t = foldPath(target);
  const r = foldPath(root);
  if (r === sep) return t.startsWith(sep);
  return t === r || t.startsWith(`${r}${sep}`);
}

function isStrictOrEqualAncestor(ancestor: string, descendant: string): boolean {
  return isInsideOrEqual(descendant, ancestor);
}

function safeRealpath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return canonicalPath(p);
  }
}

export function userSecretDenyPaths(): string[] {
  const out = new Set<string>();
  const home = realHome();
  const homes = new Set<string>();
  if (home !== "") {
    homes.add(home);
    homes.add(safeRealpath(home));
  }
  for (const h of homes) {
    for (const rel of USER_SECRET_SUBPATHS) {
      const joined = join(h, rel);
      out.add(joined);
      out.add(safeRealpath(joined));
    }
  }
  return [...out].filter((p) => p !== "" && p !== sep);
}

function findBinaryOnPath(name: string, pathEnv: string): string | null {
  return findOnPath(name, pathEnv);
}

function isInsideFixedRoots(p: string, platform: NodeJS.Platform = process.platform): boolean {
  const roots = platform === "linux" ? FIXED_LINUX_SYSTEM_READ_ROOTS : FIXED_SYSTEM_READ_ROOTS;
  return roots.some((root) => isInsideOrEqual(p, root));
}

function isForbiddenBroadOrSensitiveRoot(root: string, stateDir: string, activeConfigPath?: string): boolean {
  const home = realHome();
  const homeCan = home === "" ? "" : safeRealpath(home);
  const broadRaw = ["/", "/opt", "/opt/homebrew", "/usr/local", "/Library", "/Users", "/home", "/private", "/private/var", "/private/tmp", "/var", "/tmp", "/System/Volumes", "/System/Volumes/Data"];
  const broad = new Set<string>();
  for (const b of broadRaw) {
    broad.add(b);
    broad.add(safeRealpath(b));
  }
  if (home !== "") {
    broad.add(home);
    broad.add(join(home, ".local"));
    broad.add(safeRealpath(join(home, ".local")));
  }
  if (homeCan !== "") {
    broad.add(homeCan);
    broad.add(join(homeCan, ".local"));
    broad.add(safeRealpath(join(homeCan, ".local")));
  }
  const normRoot = safeRealpath(root);
  for (const b of broad) {
    if (normRoot === b || isStrictOrEqualAncestor(normRoot, b)) return true;
  }
  const sensitive: string[] = [...SYSTEM_DENY_ROOTS, ...userSecretDenyPaths()];
  if (home !== "") {
    sensitive.push(join(home, ".local", "share"));
    sensitive.push(safeRealpath(join(home, ".local", "share")));
  }
  if (homeCan !== "") {
    sensitive.push(join(homeCan, ".local", "share"));
    sensitive.push(safeRealpath(join(homeCan, ".local", "share")));
  }
  if (activeConfigPath && activeConfigPath !== "") sensitive.push(safeRealpath(activeConfigPath));
  if (stateDir !== "") sensitive.push(safeRealpath(stateDir));
  for (const s of sensitive) {
    if (isStrictOrEqualAncestor(normRoot, s) || isInsideOrEqual(normRoot, s)) return true;
  }
  return false;
}

export function deriveToolchains(opts: {
  stateDir: string;
  activeConfigPath?: string;
  execPath?: string;
  envPath?: string;
  platform?: NodeJS.Platform;
}): { extraRoots: string[]; resolvedBins: string[] } {
  const platform = opts.platform ?? process.platform;
  const envPath = opts.envPath ?? process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin";
  const execBin = opts.execPath ?? process.execPath;
  const candidates: string[] = [];
  if (execBin && isAbsolute(execBin)) candidates.push(execBin);
  for (const name of ["git", "npm", "tsc"]) {
    const found = findBinaryOnPath(name, envPath);
    if (found !== null) candidates.push(found);
  }
  const resolvedBins = [...new Set(candidates)];
  if (platform !== "darwin" && platform !== "linux") {
    return { extraRoots: [], resolvedBins };
  }

  const rawRoots = new Set<string>();
  const nmMarker = `${sep}lib${sep}node_modules${sep}`;
  const localRoots = new Set<string>();
  const home = realHome();
  const homeCan = home === "" ? "" : safeRealpath(home);
  if (home !== "") {
    localRoots.add(foldPath(join(home, ".local")));
    localRoots.add(foldPath(safeRealpath(join(home, ".local"))));
  }
  if (homeCan !== "") {
    localRoots.add(foldPath(join(homeCan, ".local")));
    localRoots.add(foldPath(safeRealpath(join(homeCan, ".local"))));
  }
  for (const bin of resolvedBins) {
    const realBin = safeRealpath(bin);
    const realBinDir = stripTrailingSep(safeRealpath(dirname(bin)));
    if (isInsideFixedRoots(bin, platform) && isInsideFixedRoots(realBin, platform)) {
      continue;
    }
    const nmIdx = realBin.indexOf(nmMarker);
    const rootsToAdd: string[] = [];
    if (nmIdx > 0) {
      const prefix = realBin.slice(0, nmIdx);
      const prefixReal = safeRealpath(prefix);
      const isUserLocalRoot = localRoots.has(foldPath(prefix)) || localRoots.has(foldPath(prefixReal));
      if (isUserLocalRoot) {
        rootsToAdd.push(safeRealpath(join(prefix, "lib", "node_modules")));
        if (!isInsideFixedRoots(realBinDir, platform)) rootsToAdd.push(realBinDir);
      } else {
        rootsToAdd.push(prefix);
      }
    } else {
      const startDir = dirname(realBin);
      let picked: string;
      if (existsSync(join(startDir, "lib"))) {
        picked = startDir;
      } else if (startDir.endsWith(`${sep}bin`)) {
        const parent = dirname(startDir);
        const parentReal = safeRealpath(parent);
        const isUserLocalRoot = localRoots.has(foldPath(parent)) || localRoots.has(foldPath(parentReal));
        if (!isUserLocalRoot && existsSync(join(parent, "lib"))) picked = parent;
        else picked = startDir;
        if (isUserLocalRoot && !isInsideFixedRoots(realBinDir, platform)) rootsToAdd.push(realBinDir);
      } else {
        picked = startDir;
      }
      rootsToAdd.push(picked);
    }
    for (const root of rootsToAdd) {
      if (root === "" || isInsideFixedRoots(root, platform)) continue;
      if (isForbiddenBroadOrSensitiveRoot(root, opts.stateDir, opts.activeConfigPath)) {
        throw new ToolchainRefusalError(
          `refusing derived TOOLCHAIN root '${root}' for '${bin}': overlaps broad or sensitive directory`,
        );
      }
      rawRoots.add(root);
    }
  }
  const deduped = [...rawRoots].filter((root) =>
    ![...rawRoots].some((other) => foldPath(other) !== foldPath(root) && isInsideOrEqual(root, other)),
  );
  return { extraRoots: deduped, resolvedBins };
}

export function buildSanitizedPath(opts: {
  resolvedBins: string[];
  extraRoots: string[];
  shimsDir?: string;
  workDir?: string;
  tmpDir?: string;
  fakeHome?: string;
  seatbeltActive: boolean;
  platform?: NodeJS.Platform;
}): string {
  const platform = opts.platform ?? process.platform;
  const isWin = platform === "win32";
  const out: string[] = [];
  const seen = new Set<string>();
  const home = realHome();
  const homeCan = home === "" ? "" : safeRealpath(home);
  const workCan = opts.workDir ? safeRealpath(opts.workDir) : "";
  const tmpCan = opts.tmpDir ? safeRealpath(opts.tmpDir) : "";
  const fakeHomeCan = opts.fakeHome ? safeRealpath(opts.fakeHome) : "";
  const shimsCan = opts.shimsDir ? safeRealpath(opts.shimsDir) : "";
  const extraRootsCan = opts.extraRoots.map((r) => stripTrailingSep(safeRealpath(r)));
  const keyOf = (dir: string): string => (isWin ? foldPath(dir) : dir);

  const add = (dir: string, trustedShim = false): void => {
    if (!dir || !isAbsolute(dir) || SBPL_CTRL_RE.test(dir)) return;
    const key = keyOf(dir);
    if (seen.has(key)) return;
    const can = safeRealpath(dir);
    if (!trustedShim) {
      if (workCan !== "" && pathsOverlap(can, workCan)) return;
      if (tmpCan !== "" && pathsOverlap(can, tmpCan)) return;
      if (fakeHomeCan !== "" && pathsOverlap(can, fakeHomeCan)) return;
      if (home !== "" && keyOf(dir) === keyOf(home)) return;
      if (homeCan !== "" && keyOf(can) === keyOf(homeCan)) return;
      if (opts.seatbeltActive) {
        const okFixed = isInsideFixedRoots(dir, platform) && isInsideFixedRoots(can, platform);
        const okExtra = extraRootsCan.some((r) => isInsideOrEqual(can, r) && isInsideOrEqual(dir, r));
        if (!okFixed && !okExtra) return;
      }
    } else if (shimsCan !== "" && keyOf(can) !== keyOf(shimsCan)) {
      return;
    }
    seen.add(key);
    out.push(dir);
  };

  if (opts.shimsDir) add(opts.shimsDir, true);
  for (const bin of opts.resolvedBins) add(stripTrailingSep(safeRealpath(dirname(bin))));
  if (isWin) {
    const gitBash = resolveGitBashPath();
    if (gitBash !== null) {
      const bashDir = dirname(gitBash);
      add(bashDir);
      const gitRoot = dirname(bashDir);
      const usrBin = join(gitRoot, "usr", "bin");
      if (existsSync(usrBin)) add(usrBin);
      const binDir = join(gitRoot, "bin");
      if (existsSync(binDir)) add(binDir);
    }
    const sysRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
    for (const sys of [
      join(sysRoot, "System32"),
      sysRoot,
      join(sysRoot, "System32", "WindowsPowerShell", "v1.0"),
    ]) {
      add(sys);
    }
    return out.join(";");
  }
  for (const root of opts.extraRoots) {
    const rootCan = stripTrailingSep(safeRealpath(root));
    if (basename(rootCan) === "bin") {
      add(rootCan);
    } else {
      const binDir = join(rootCan, "bin");
      let isDir = false;
      try {
        isDir = lstatSync(binDir).isDirectory();
      } catch {
        isDir = false;
      }
      if (isDir) add(binDir);
    }
  }
  for (const sys of ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]) {
    if (!seen.has(sys)) {
      seen.add(sys);
      out.push(sys);
    }
  }
  return out.join(":");
}

export function resolveV3ProfilePath(kind: V3ProfileKind): string {
  const relCandidates = [
    `../sandbox/${kind}.sb`,
    `../skills/worker/sandbox/${kind}.sb`,
    `../../../../skills/worker/sandbox/${kind}.sb`,
    `../../../skills/worker/sandbox/${kind}.sb`,
  ];
  for (const rel of relCandidates) {
    const candidate = fileURLToPath(new URL(rel, import.meta.url));
    if (existsSync(candidate)) return candidate;
  }
  return fileURLToPath(new URL(relCandidates[0]!, import.meta.url));
}

const v3ProfileCache = new Map<V3ProfileKind, string>();
const mktempShimCache = new Map<string, string>();

export function loadV3Profile(kind: V3ProfileKind): string {
  const cached = v3ProfileCache.get(kind);
  if (cached !== undefined) return cached;
  try {
    const text = readFileSync(resolveV3ProfilePath(kind), "utf8").replace(/\r\n/g, "\n");
    v3ProfileCache.set(kind, text);
    return text;
  } catch {
    return "";
  }
}

export function ensureMktempShim(run: string): string {
  const cached = mktempShimCache.get(run);
  if (cached !== undefined && existsSync(cached)) return cached;
  const dir = shims(run);
  const real = realpathSync.native(join(dir, "mktemp"));
  mktempShimCache.set(run, real);
  return real;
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

export function buildV3SandboxCommand(
  command: string[],
  opts: V3SandboxOptions,
): { command: string[]; profileText: string; env: Record<string, string> } {
  if (sandboxBackendForPlatform(process.platform) === "bwrap") {
    return buildBwrapSandboxCommand(command, opts);
  }
  return buildSeatbeltSandboxCommand(command, opts);
}

const BWRAP_INSTALL_HINT = "DS_WORKER_SANDBOX=on on Linux requires bubblewrap (bwrap); install it (e.g. sudo apt install bubblewrap) or set DS_WORKER_SANDBOX=off in ~/.config/ds-worker/config";

export function v3SandboxProblem(
  opts: V3SandboxOptions,
  deadlineMs?: number,
): string | null {
  const backend = sandboxBackendForPlatform(process.platform);
  if (backend === "none") {
    return "DS_WORKER_SANDBOX=on needs macOS (sandbox-exec) or Linux (bwrap)";
  }
  if (backend === "bwrap" && resolveBwrapPath() === null) {
    return BWRAP_INSTALL_HINT;
  }
  const probeBin = backend === "bwrap" && !existsSync("/usr/bin/true") ? "/bin/true" : "/usr/bin/true";
  const isBwrap = backend === "bwrap";
  let built: { command: string[]; profileText: string; env: Record<string, string> };
  try {
    built = buildV3SandboxCommand([probeBin], isBwrap ? { ...opts, jsonStatusFd: 4 } : opts);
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
    ...(isBwrap ? { stdio: ["ignore", "pipe", "pipe", "ignore", "pipe"] as const } : {}),
  });
  const code = (check.error as NodeJS.ErrnoException | undefined)?.code;
  const bwrapChildStarted = isBwrap ? bwrapStatusHasChildPid(String(check.output?.[4] ?? "")) : undefined;
  const refused = launchRefusal(check.status, check.stderr ?? "", process.platform, isBwrap ? { bwrapChildStarted } : undefined);
  if (refused !== null) {
    if (backend === "bwrap" && /uid map|userns|namespace|permission denied|operation not permitted/i.test(refused)) {
      return `${refused} (check /proc/sys/kernel/apparmor_restrict_unprivileged_userns or install the bubblewrap AppArmor profile, or set DS_WORKER_SANDBOX=off in ~/.config/ds-worker/config)`;
    }
    return refused;
  }
  if (deadlineMs !== undefined && Number.isFinite(deadlineMs) && performance.now() >= deadlineMs) {
    throw new DeadlineExceeded("max-runtime exceeded during sandbox probe");
  }
  if (check.status === 0) return null;
  if (code === "ETIMEDOUT") return `the sandbox probe did not finish in ${PROBE_TIMEOUT / 1000} s`;
  if (code === "ENOENT") {
    return backend === "bwrap" ? BWRAP_INSTALL_HINT : "DS_WORKER_SANDBOX=on needs macOS (sandbox-exec) or Linux (bwrap)";
  }
  const first = (check.stderr ?? "").split("\n")[0] ?? "";
  return first !== "" ? first : `exit ${check.status ?? 127}`;
}
