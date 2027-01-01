import { envValue } from "../platform/io.mts";
import type { Stats } from "node:fs";

export const MAX_CONFIG_BYTES = 1024 * 1024;

export const V3_ROLES = ["explorer", "reviewer", "worker", "critic", "direct"] as const;
export type V3Role = (typeof V3_ROLES)[number];
export type WireMode = "chat" | "responses" | "anthropic";
export type StreamUsageMode = "auto" | "on" | "off";
export type VerifyNetworkMode = "none" | "loopback";

export const EFFORT_LEVELS = ["none", "low", "medium", "high", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];
export const VALID_EFFORT_VALUES: ReadonlySet<string> = new Set([
  ...EFFORT_LEVELS,
  "off",
  "minimal",
  "xhigh",
]);

export const V3_ROLE_SUFFIXES = [
  "MODEL",
  "ENDPOINT",
  "API_KEY",
  "API_KEY_ENV",
  "EFFORT",
  "WIRE",
  "CONTEXT_WINDOW",
  "MAX_OUTPUT_TOKENS",
  "TOKEN_BUDGET",
  "STREAM_OPTIONS_USAGE",
] as const;

export const V3_BASE_KEYS = [
  "DS_MODEL",
  "DS_ENDPOINT",
  "DS_API_KEY",
  "DS_API_KEY_ENV",
  "DS_EFFORT",
  "DS_WIRE",
  "DS_CONTEXT_WINDOW",
  "DS_MAX_OUTPUT_TOKENS",
  "DS_TOKEN_BUDGET",
  "DS_STREAM_OPTIONS_USAGE",
  "DS_IDLE_TIMEOUT",
  "DS_MAX_RUNTIME",
  "DS_STATE_DIR",
  "DS_WORKER_SANDBOX",
  "DS_VERIFY_NETWORK",
  "DS_ALLOW_DOTENV",
] as const;

export const V3_ALL_KEYS: readonly string[] = [
  ...V3_BASE_KEYS,
  ...V3_ROLES.flatMap((role) => V3_ROLE_SUFFIXES.map((suffix) => `DS_${role.toUpperCase()}_${suffix}`)),
];

export const V3_LEGACY_KEY_MAP: Readonly<Record<string, string>> = {
  DS_MODEL_CRITIC: "DS_CRITIC_MODEL",
  DS_MODEL_ENDPOINT: "DS_ENDPOINT",
  DS_MODEL_API_KEY_ENV: "DS_API_KEY_ENV",
};

export const API_KEY_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const POSITIVE_INT_RE = /^\d+$/;
export const CTRL_RE = /[\r\n\0]/;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export function parseConfigValue(raw: string): { value: string; error?: string } {
  if (CTRL_RE.test(raw)) {
    return { value: "", error: "config value must not contain CR, LF, or NUL" };
  }
  const trimmed = raw.trim();
  if (trimmed === "" || /^\s+#/.test(raw)) return { value: "" };
  const quote = trimmed[0];
  if (quote === '"') {
    let out = "";
    let closed = false;
    let i = 1;
    while (i < trimmed.length) {
      const ch = trimmed[i]!;
      if (ch === "\\") {
        if (i + 1 >= trimmed.length) return { value: "", error: "unterminated escape in quoted config value" };
        const next = trimmed[i + 1]!;
        if (next === '"' || next === "\\") out += next;
        else out += `\\${next}`;
        i += 2;
        continue;
      }
      if (ch === '"') {
        closed = true;
        i += 1;
        break;
      }
      out += ch;
      i += 1;
    }
    if (!closed) return { value: "", error: "unclosed double-quoted config value" };
    const rest = trimmed.slice(i);
    if (rest !== "" && !/^\s+(#.*)?$/.test(rest) && !/^\s*$/.test(rest)) {
      return { value: "", error: "unexpected trailing characters after double-quoted config value" };
    }
    if (CTRL_RE.test(out)) return { value: "", error: "config value must not contain CR, LF, or NUL" };
    return { value: out };
  }
  if (quote === "'") {
    const closeIdx = trimmed.indexOf("'", 1);
    if (closeIdx < 0) return { value: "", error: "unclosed single-quoted config value" };
    const out = trimmed.slice(1, closeIdx);
    const rest = trimmed.slice(closeIdx + 1);
    if (rest !== "" && !/^\s+(#.*)?$/.test(rest) && !/^\s*$/.test(rest)) {
      return { value: "", error: "unexpected trailing characters after single-quoted config value" };
    }
    if (CTRL_RE.test(out)) return { value: "", error: "config value must not contain CR, LF, or NUL" };
    return { value: out };
  }
  const unquoted = trimmed.replace(/\s#.*/, "").trim();
  if (CTRL_RE.test(unquoted)) return { value: "", error: "config value must not contain CR, LF, or NUL" };
  return { value: unquoted };
}

export function serializeConfigValue(value: string): string {
  if (CTRL_RE.test(value)) {
    throw new ConfigError("config value must not contain CR, LF, or NUL");
  }
  if (value === "" || /[\s#"'\\]/.test(value)) {
    const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `"${escaped}"`;
  }
  return value;
}

export type ConfigSnapshot = {
  path: string;
  exists: boolean;
  entries: Map<string, string>;
  presentKeys: Set<string>;
  warnings: string[];
  stat: Stats | null;
  hasDirectApiKey: boolean;
  error: string | null;
};

export function isDirectApiKeyName(key: string): boolean {
  return key === "DS_API_KEY" || /^DS_[A-Z]+_API_KEY$/.test(key);
}

export function checkNoCtrl(label: string, value: string): void {
  if (CTRL_RE.test(value)) {
    throw new ConfigError(`${label} must not contain CR, LF, or NUL`);
  }
}

const DUMMY_API_KEY_VALUES = new Set([
  "local",
  "test",
  "none",
  "null",
  "dummy",
  "vllm",
  "ollama",
  "lmstudio",
  "lm-studio",
  "token",
  "apikey",
  "api-key",
  "secret",
  "changeme",
  "placeholder",
  "not-needed",
  "no-key",
  "anything",
]);

export type AllowDotenvPolicy = "default" | "allow" | "block";

export function parseAllowDotenv(raw: string, sourceLabel = "DS_ALLOW_DOTENV"): AllowDotenvPolicy {
  if (raw === "") return "default";
  if (CTRL_RE.test(raw)) {
    throw new ConfigError(`${sourceLabel} must be 1|true|yes|on|0|false|no|off`);
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on") {
    return "allow";
  }
  if (normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off") {
    return "block";
  }
  throw new ConfigError(`${sourceLabel} must be 1|true|yes|on|0|false|no|off`);
}

export function resolveAllowDotenv(
  snapshot: ConfigSnapshot,
  cliAllowDotenv: boolean,
  env: NodeJS.ProcessEnv = process.env,
): AllowDotenvPolicy {
  const envRaw = envValue(env, "DS_ALLOW_DOTENV") ?? "";
  const cfgRaw = snapshot.entries.get("DS_ALLOW_DOTENV") ?? "";
  const effectiveRaw = envRaw !== "" ? envRaw : cfgRaw;
  const parsed = parseAllowDotenv(effectiveRaw, "DS_ALLOW_DOTENV");
  if (cliAllowDotenv) return "allow";
  return parsed;
}

export function shouldBlockProjectSecrets(policy: AllowDotenvPolicy, isLoopbackEndpoint: boolean): boolean {
  if (policy === "allow") return false;
  if (policy === "block") return true;
  return !isLoopbackEndpoint;
}

export function findDummyOrShortApiKeyReason(key: string): string | null {
  if (key === "") return null;
  if (DUMMY_API_KEY_VALUES.has(key.trim().toLowerCase())) {
    return `matches a common placeholder value (${key.length} chars)`;
  }
  if (key.length < 8) {
    return `is shorter than 8 characters (${key.length} chars)`;
  }
  return null;
}
