// The direct role: one chat request to an OpenAI-compatible endpoint. Nothing
// here calls OpenCode, so it keeps working when that CLI changes.
import { readFileSync, statSync } from "node:fs";

function at(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : null;
}

// The provider's baseURL in opencode.jsonc, which allows comments and trailing
// commas; both are stripped outside string literals so "http://host" survives.
export function providerBaseUrl(provider: string): string {
  const home = process.env.HOME ?? "";
  const cfg = `${process.env.XDG_CONFIG_HOME || `${home}/.config`}/opencode/opencode.jsonc`;
  if (!statSync(cfg, { throwIfNoEntry: false })?.isFile()) return "";
  const text = readFileSync(cfg, "utf8")
    .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, quoted: string | undefined) => quoted ?? "")
    .replace(/("(?:\\.|[^"\\])*")|,(\s*[\]}])/g, (_, quoted: string | undefined, close: string | undefined) => quoted ?? close ?? "");
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return ""; }
  const first = at(at(at(at(doc, "providers"), provider), "settings"), "baseURL");
  const second = at(at(at(at(doc, "provider"), provider), "options"), "baseURL");
  const chosen = first === null || first === undefined || first === false ? second : first;
  return typeof chosen === "string" ? chosen : "";
}

// The endpoint's API key as a curl config line. It comes from the environment
// variable that DS_MODEL_API_KEY_ENV names and is fed to curl on stdin, so it
// reaches neither the config file nor the process list.
export function authConfig(keyEnv: string): string | null {
  if (keyEnv === "") return "";
  if (/[^A-Za-z0-9_]/.test(keyEnv) || /^[0-9]/.test(keyEnv)) return null;
  const key = (process.env[keyEnv] ?? "").replace(/\s/g, "");
  if (key === "") return null;
  const escaped = key.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `header = "Authorization: Bearer ${escaped}"`;
}
