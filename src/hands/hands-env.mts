import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { fileURLToPath } from "node:url";
import type { V3Role } from "../config/config.mts";
import { DEV_NULL, IS_WIN32 } from "../platform/io.mts";
import { buildSanitizedPath, deriveToolchains } from "../sandbox/sandbox.mts";

export type HandsContext = {
  role: V3Role;
  leaders?: Set<number>;
  leaderStarts?: Map<number, string>;
  rootDir: string;
  cwd: string;
  runDir: string;
  tmpDir: string;
  fakeHome: string;
  stateDir: string;
  activeConfigPath?: string;
  sandbox: "on" | "off";
  verifyNetwork?: "none" | "loopback";
  blockProjectSecrets?: boolean;
  deadlineMs?: number;
  cancel: AbortSignal;
  redact: (s: string) => string;
};

class HandsArtifactCache {
  private readonly resolvedModuleCache = new Map<string, string>();
  private readonly trustedFilesCache = new Map<string, string[]>();
  private readonly toolchainCache = new Map<string, { extraRoots: string[]; resolvedBins: string[] }>();

  private readonly derive: typeof deriveToolchains;

  constructor(derive = deriveToolchains) {
    this.derive = derive;
  }

  clear(): void {
    this.resolvedModuleCache.clear();
    this.trustedFilesCache.clear();
    this.toolchainCache.clear();
  }

  resolveBuiltModule(name: string): string {
    const cached = this.resolvedModuleCache.get(name);
    if (cached !== undefined) return cached;
    const candidates = [
      `../${name}.mjs`,
      `../../skills/worker/lib/${name}.mjs`,
      `../../../../skills/worker/lib/${name}.mjs`,
      `../../../../../skills/worker/lib/${name}.mjs`,
    ];
    for (const rel of candidates) {
      const p = fileURLToPath(new URL(rel, import.meta.url));
      if (existsSync(p)) {
        const real = realpathSync.native(p);
        this.resolvedModuleCache.set(name, real);
        return real;
      }
    }
    return fileURLToPath(new URL(`../${name}.mjs`, import.meta.url));
  }

  trustedRunnerFiles(entry: "hands-runner" | "helper-runner"): string[] {
    const cached = this.trustedFilesCache.get(entry);
    if (cached !== undefined) return cached;
    const names = entry === "hands-runner"
      ? [
          "hands-runner", "tools/tools", "tools/tools-schema", "tools/tools-paths", "tools/tools-fs", "tools/tools-search", "platform/io",
          "platform/fs-retry", "platform/guards", "platform/ipc", "platform/path-match",
        ]
      : [
          "helper-runner", "workspace/capture-serial",
          "platform/fs-retry", "platform/guards", "platform/ipc", "platform/path-match", "platform/win32-job", "platform/win32-job-runner",
          "workspace/capture", "workspace/capture-git", "workspace/capture-ignore", "workspace/capture-diff", "workspace/capture-trees",
          "workspace/isolated-copy", "workspace/isolated-copy-tree", "workspace/isolated-copy-git", "workspace/isolated-copy-run",
          "platform/io", "platform/process-watchdog", "platform/process-sweep", "config/config",
          "config/config-schema", "config/config-secrets", "config/config-paths", "config/config-policy", "config/config-resolve",
        ];
    const files: string[] = [];
    for (const n of names) {
      const p = this.resolveBuiltModule(n);
      if (existsSync(p)) files.push(p);
    }
    const result = [...new Set(files)];
    this.trustedFilesCache.set(entry, result);
    return result;
  }

  getCachedToolchains(
    stateDir: string,
    activeConfigPath?: string,
    platform: NodeJS.Platform = process.platform,
    skipExtraRoots = false,
  ): { extraRoots: string[]; resolvedBins: string[] } {
    const key = `${skipExtraRoots}\0${platform}\0${stateDir}\0${activeConfigPath ?? ""}\0${process.env.PATH ?? ""}\0${process.execPath}`;
    const cached = this.toolchainCache.get(key);
    if (cached !== undefined) return cached;
    const tc = this.derive({ stateDir, activeConfigPath, platform, skipExtraRoots });
    this.toolchainCache.set(key, tc);
    return tc;
  }
}

const artifacts = new HandsArtifactCache();

export function resolveBuiltModule(name: string): string {
  return artifacts.resolveBuiltModule(name);
}

export function trustedRunnerFiles(entry: "hands-runner" | "helper-runner"): string[] {
  return artifacts.trustedRunnerFiles(entry);
}

export function getCachedToolchains(
  stateDir: string,
  activeConfigPath?: string,
  platform: NodeJS.Platform = process.platform,
  skipExtraRoots = false,
): { extraRoots: string[]; resolvedBins: string[] } {
  return artifacts.getCachedToolchains(stateDir, activeConfigPath, platform, skipExtraRoots);
}

export function buildNonSandboxEnv(ctx: HandsContext): Record<string, string> {
  if (IS_WIN32) {
    const tc = getCachedToolchains(ctx.stateDir, ctx.activeConfigPath, "win32");
    const pathVal = buildSanitizedPath({
      resolvedBins: tc.resolvedBins,
      extraRoots: tc.extraRoots,
      workDir: ctx.rootDir,
      tmpDir: ctx.tmpDir,
      fakeHome: ctx.fakeHome,
      seatbeltActive: false,
      platform: "win32",
    });
    const sysRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
    const tmpTarget = ctx.role === "explorer" || ctx.role === "reviewer" ? ctx.fakeHome : ctx.tmpDir;
    return {
      PATH: pathVal,
      SystemRoot: sysRoot,
      WINDIR: process.env.WINDIR || sysRoot,
      COMSPEC: process.env.COMSPEC || join(sysRoot, "System32", "cmd.exe"),
      PATHEXT: process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD",
      OS: process.env.OS || "Windows_NT",
      PROCESSOR_ARCHITECTURE: process.env.PROCESSOR_ARCHITECTURE || "AMD64",
      NUMBER_OF_PROCESSORS: process.env.NUMBER_OF_PROCESSORS || "1",
      HOME: ctx.fakeHome,
      USERPROFILE: ctx.fakeHome,
      APPDATA: join(ctx.fakeHome, "AppData", "Roaming"),
      LOCALAPPDATA: join(ctx.fakeHome, "AppData", "Local"),
      TEMP: tmpTarget,
      TMP: tmpTarget,
      TMPDIR: tmpTarget,
      MSYS_NO_PATHCONV: "1",
      GIT_CONFIG_GLOBAL: DEV_NULL,
      GIT_CONFIG_SYSTEM: DEV_NULL,
      GIT_CONFIG_NOSYSTEM: "1",
      OPENSSL_CONF: DEV_NULL,
      ...(ctx.role === "worker"
        ? {
            XDG_CACHE_HOME: join(ctx.tmpDir, "cache"),
            npm_config_cache: join(ctx.tmpDir, "npm-cache"),
          }
        : {}),
    };
  }
  const tc = getCachedToolchains(ctx.stateDir, ctx.activeConfigPath, process.platform, true);
  const pathVal = buildSanitizedPath({
    resolvedBins: tc.resolvedBins,
    extraRoots: tc.extraRoots,
    workDir: ctx.rootDir,
    tmpDir: ctx.tmpDir,
    fakeHome: ctx.fakeHome,
    seatbeltActive: false,
  });
  return {
    PATH: pathVal,
    HOME: ctx.fakeHome,
    XDG_CONFIG_HOME: join(ctx.fakeHome, ".config"),
    TMPDIR: ctx.role === "explorer" || ctx.role === "reviewer" ? ctx.fakeHome : ctx.tmpDir,
    LANG: process.env.LANG || "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    OPENSSL_CONF: "/dev/null",
    ...(ctx.role === "worker"
      ? {
          XDG_CACHE_HOME: join(ctx.tmpDir, "cache"),
          npm_config_cache: join(ctx.tmpDir, "npm-cache"),
        }
      : {}),
  };
}

export function pickShortWin32SpawnCwd(cwd: string): string {
  if (!IS_WIN32 || cwd.length < 240) return cwd;
  const root = parse(process.execPath).root || "C:\\";
  for (const candidate of [tmpdir(), dirname(process.execPath), root]) {
    if (candidate && candidate.length < 240 && existsSync(candidate)) return candidate;
  }
  return root;
}
