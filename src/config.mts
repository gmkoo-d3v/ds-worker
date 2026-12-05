// ds-worker settings: the one place that knows the keys, their defaults and how
// the config file is read. Precedence: environment > config file > default.
// The file is parsed, never sourced: a settings file must not run commands.
import { readFileSync, statSync } from "node:fs";

export const KEYS = ["DS_MODEL", "DS_MODEL_CRITIC", "DS_MODEL_ENDPOINT", "DS_MODEL_API_KEY_ENV", "DS_IDLE_TIMEOUT", "DS_MAX_RUNTIME", "DS_STATE_DIR"] as const;
export type Key = (typeof KEYS)[number];

const HOME = process.env.HOME ?? "";
export const configPath = process.env.DS_CONFIG || `${process.env.XDG_CONFIG_HOME || `${HOME}/.config`}/ds-worker/config`;

// The last non-empty `KEY = value` line, without quotes or a trailing ` # comment`.
export function fileValue(key: Key): string {
  if (!statSync(configPath, { throwIfNoEntry: false })?.isFile()) return "";
  const line = new RegExp(`^\\s*${key}\\s*=(.*)`);
  return readFileSync(configPath, "utf8").split("\n")
    .map((text) => (line.exec(text)?.[1] ?? "").replace(/\s#.*/, "").trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1"))
    .filter(Boolean).at(-1) ?? "";
}

function defaultValue(key: Key): string {
  switch (key) {
    case "DS_IDLE_TIMEOUT": return "1200";
    case "DS_MAX_RUNTIME": return "3600";
    case "DS_STATE_DIR": return `${process.env.XDG_STATE_HOME || `${HOME}/.local/state`}/ds-worker`;
    default: return "";
  }
}

export function setting(key: Key): { value: string; source: "environment" | "config file" | "default" } {
  const home = (value: string) => (key === "DS_STATE_DIR" ? value.replace(/^~/, () => HOME) : value);
  const fromEnvironment = process.env[key], fromFile = fileValue(key);
  if (fromEnvironment) return { value: home(fromEnvironment), source: "environment" };
  if (fromFile) return { value: home(fromFile), source: "config file" };
  return { value: defaultValue(key), source: "default" };
}

export function loadConfig(): Record<Key, string> {
  return Object.fromEntries(KEYS.map((key) => [key, setting(key).value])) as Record<Key, string>;
}
