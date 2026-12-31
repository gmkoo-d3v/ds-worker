import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  V3_ROLES,
  configPath as defaultConfigPath,
  isSecretLikeEnvName,
  overlapsPi,
  readConfigSnapshot,
} from "../config/config.mts";
import { IS_WIN32, envValue, resolveHome } from "../platform/io.mts";
import { CTRL_CHAR_RE, CodexMcpError } from "./connect-toml-lex.mts";
import { analyzeCodexToml, updateCodexMcpToml } from "./connect-toml-update.mts";
import {
  backupFile,
  sameCodexSnapshot,
  withCodexConfigLock,
  checkCodexPathSafety,
  readCodexConfigNoFollow,
  ensureCodexDirSafe,
  writeCodexConfigAtomic,
} from "./connect-toml-fs.mts";
import type { ReadCodexConfigResult } from "./connect-toml-fs.mts";

export { updateCodexMcpToml, ensureCodexDirSafe };

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BASE_MCP_ENV_VARS: readonly string[] = [
  "DS_CONFIG",
  "DS_STATE_DIR",
  "DS_ALLOW_DOTENV",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
];

export type CodexMcpStatus =
  | { state: "configured"; path: string }
  | { state: "not configured"; path: string }
  | { state: "error"; path: string; reason: string };

function resolveCodexHome(home: string, codexHomeOpt: string | undefined, env: NodeJS.ProcessEnv): string {
  const raw = codexHomeOpt !== undefined && codexHomeOpt !== ""
    ? codexHomeOpt
    : (env.CODEX_HOME !== undefined && env.CODEX_HOME !== "" ? env.CODEX_HOME : (home !== "" ? join(home, ".codex") : ""));
  if (raw === "") {
    throw new CodexMcpError("HOME is not set");
  }
  if (CTRL_CHAR_RE.test(raw)) {
    throw new CodexMcpError("CODEX_HOME must not contain control characters or NUL");
  }
  return resolve(raw);
}

function resolveDsConfigPath(
  home: string,
  xdgConfigHome: string,
  configPathOpt: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  if (configPathOpt !== undefined && configPathOpt !== "") return configPathOpt;
  const config = envValue(env, "DS_CONFIG");
  if (config) return config;
  if (home !== "" || xdgConfigHome !== "") {
    return join(xdgConfigHome || join(home, ".config"), "ds-worker", "config");
  }
  return defaultConfigPath;
}

function resolveCommandPath(home: string, skillDir: string, commandPathOpt: string | undefined): string {
  let cmd: string;
  if (commandPathOpt !== undefined && commandPathOpt !== "") {
    cmd = commandPathOpt;
  } else if (IS_WIN32) {
    const localBinCmd = join(home, ".local", "bin", "ds-worker.cmd");
    const localBin = join(home, ".local", "bin", "ds-worker");
    const skillBinCmd = join(skillDir, "bin", "ds-worker.cmd");
    cmd = existsSync(localBinCmd)
      ? localBinCmd
      : (existsSync(localBin) ? localBin : (existsSync(skillBinCmd) ? skillBinCmd : join(skillDir, "bin", "ds-worker")));
  } else {
    const localBin = join(home, ".local", "bin", "ds-worker");
    cmd = existsSync(localBin) ? localBin : join(skillDir, "bin", "ds-worker");
  }
  if (cmd.trim() === "" || CTRL_CHAR_RE.test(cmd)) {
    throw new CodexMcpError("command path must be non-empty and free of control characters or NUL");
  }
  return cmd;
}

function collectMcpEnvVars(cfgPath: string, env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (name: string): void => {
    if (name !== "" && ENV_VAR_NAME_RE.test(name) && !isSecretLikeEnvName(name, env) && !seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  };

  for (const name of BASE_MCP_ENV_VARS) add(name);

  const apiKeyEnvKeys = ["DS_API_KEY_ENV", ...V3_ROLES.map((role) => `DS_${role.toUpperCase()}_API_KEY_ENV`)];
  const snapshot = readConfigSnapshot(cfgPath);
  if (snapshot.exists && snapshot.error === null) {
    for (const key of apiKeyEnvKeys) {
      const val = (snapshot.entries.get(key) ?? "").trim();
      add(val);
    }
  }
  for (const key of apiKeyEnvKeys) {
    const raw = env[key];
    if (typeof raw === "string") add(raw.trim());
  }

  add("DS_API_KEY");
  for (const role of V3_ROLES) {
    const key = `DS_${role.toUpperCase()}_API_KEY`;
    if (Object.hasOwn(env, key) && typeof env[key] === "string" && env[key] !== "") {
      add(key);
    }
  }

  return out;
}

export type PreparedCodexMcpInstall = {
  codexConfig: string;
  existing: ReadCodexConfigResult;
  nextText: string;
  changed: boolean;
};

class CodexConfigStore {
  private readonly codexConfig: string;

  constructor(codexConfig: string) {
    this.codexConfig = codexConfig;
  }

  read(): ReadCodexConfigResult {
    return readCodexConfigNoFollow(this.codexConfig);
  }

  write(existing: ReadCodexConfigResult, nextText: string, stdout: NodeJS.WritableStream): void {
    const { codexConfig } = this;
    const mode = existing.exists ? ((existing.stat.mode & 0o777) || 0o600) : 0o600;
    withCodexConfigLock(codexConfig, () => {
      const current = this.read();
      if (!sameCodexSnapshot(current, existing)) {
        throw new CodexMcpError(`refused codex mcp: ${codexConfig} was modified concurrently; aborting write`);
      }
      if (existing.exists) {
        backupFile(codexConfig, stdout, { bytes: existing.bytes, stat: existing.stat });
      }
      writeCodexConfigAtomic(codexConfig, nextText, mode, existing);
    });
  }

  status(): CodexMcpStatus {
    const { codexConfig } = this;
    const snap = this.read();
    if (!snap.exists) {
      return { state: "not configured", path: codexConfig };
    }
    const analysis = analyzeCodexToml(snap.text);
    const configured = analysis.exactTables.length > 0 || analysis.dottedEntries.length > 0;
    return { state: configured ? "configured" : "not configured", path: codexConfig };
  }

  prepare(commandPath: string, envVars: string[]): PreparedCodexMcpInstall {
    const { codexConfig } = this;
    const existing = this.read();
    const updated = updateCodexMcpToml(existing.text, { mode: "upsert", commandPath, envVars });
    return { codexConfig, existing, nextText: updated.text, changed: updated.changed };
  }

  install(plan: PreparedCodexMcpInstall, stdout: NodeJS.WritableStream): boolean {
    const { codexConfig, existing, nextText, changed } = plan;
    if (existing.exists && !changed) {
      stdout.write(`ok     codex mcp already configured -> ${codexConfig}\n`);
      return true;
    }

    ensureCodexDirSafe(dirname(resolve(codexConfig)));
    this.write(existing, nextText, stdout);
    if (existing.exists) {
      stdout.write(`updated codex mcp ${codexConfig}\n`);
    } else {
      stdout.write(`configured codex mcp ${codexConfig}\n`);
    }
    return true;
  }

  unlink(stdout: NodeJS.WritableStream): boolean {
    const { codexConfig } = this;
    const existing = this.read();
    if (!existing.exists) {
      stdout.write(`skip   codex mcp not configured (${codexConfig})\n`);
      return true;
    }

    const updated = updateCodexMcpToml(existing.text, { mode: "remove" });
    if (!updated.existed) {
      stdout.write(`skip   codex mcp not configured (${codexConfig})\n`);
      return true;
    }

    this.write(existing, updated.text, stdout);
    stdout.write(`removed codex mcp ${codexConfig}\n`);
    return true;
  }
}

export function getCodexMcpStatus(opts: {
  home?: string;
  codexHome?: string;
  env?: NodeJS.ProcessEnv;
} = {}): CodexMcpStatus {
  const env = opts.env ?? process.env;
  const home = opts.home ?? resolveHome(env);
  let codexHome: string;
  try {
    codexHome = resolveCodexHome(home, opts.codexHome, env);
  } catch (error) {
    return { state: "error", path: "", reason: error instanceof Error ? error.message : String(error) };
  }
  const codexConfig = join(codexHome, "config.toml");
  try {
    checkCodexPathSafety(codexHome, codexConfig, home, env);
    return new CodexConfigStore(codexConfig).status();
  } catch (error) {
    return {
      state: "error",
      path: codexConfig,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export function prepareCodexMcpInstall(
  home: string,
  xdgConfigHome: string,
  skillDir: string,
  codexHomeOpt: string | undefined,
  configPathOpt: string | undefined,
  commandPathOpt: string | undefined,
  env: NodeJS.ProcessEnv,
): PreparedCodexMcpInstall {
  const codexHome = resolveCodexHome(home, codexHomeOpt, env);
  const codexConfig = join(codexHome, "config.toml");
  checkCodexPathSafety(codexHome, codexConfig, home, env);

  const commandPath = resolveCommandPath(home, skillDir, commandPathOpt);
  const config = envValue(env, "DS_CONFIG");
  const cfgPath = resolveDsConfigPath(home, xdgConfigHome, configPathOpt, env);
  if (
    overlapsPi(cfgPath, undefined, home, env)
    || (config && overlapsPi(config, undefined, home, env))
  ) {
    throw new CodexMcpError(`refused codex mcp: DS_CONFIG path (${cfgPath}) overlaps ~/.pi`);
  }
  const envVars = collectMcpEnvVars(cfgPath, env);
  return new CodexConfigStore(codexConfig).prepare(commandPath, envVars);
}

export function commitCodexMcpInstall(
  plan: PreparedCodexMcpInstall,
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
): boolean {
  try {
    return new CodexConfigStore(plan.codexConfig).install(plan, stdout);
  } catch (error) {
    stderr.write(`ds-worker connect: ${error instanceof Error ? error.message : String(error)}\n`);
    return false;
  }
}

export function applyCodexMcpUnlink(
  home: string,
  codexHomeOpt: string | undefined,
  env: NodeJS.ProcessEnv,
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
): boolean {
  try {
    const codexHome = resolveCodexHome(home, codexHomeOpt, env);
    const codexConfig = join(codexHome, "config.toml");
    checkCodexPathSafety(codexHome, codexConfig, home, env);
    return new CodexConfigStore(codexConfig).unlink(stdout);
  } catch (error) {
    stderr.write(`ds-worker connect: ${error instanceof Error ? error.message : String(error)}\n`);
    return false;
  }
}
