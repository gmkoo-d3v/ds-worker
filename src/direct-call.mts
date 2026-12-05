// The direct role: one chat request to an OpenAI-compatible endpoint. Nothing
// here calls OpenCode, so it keeps working when that CLI changes.
import { readFileSync, statSync } from "node:fs";
import type { Parsed } from "./opencode-cli.mts";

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

const SYSTEM = "You are a read-only analyst working for a supervisor. You have no tools: you cannot open files, run commands or browse. Everything you may rely on is in the user message, including any attached files. Quote file paths and lines exactly as given. If the material does not establish something, say so explicitly instead of guessing.";

export function directRequest(model: string, prompt: string, files: string[]): string {
  let user = `[supervisor task | role=direct | no tools]\n\n${prompt}`;
  for (const file of files) {
    user += `\n\n--- attached file: ${file} ---\n\`\`\`\n${readFileSync(file, "utf8")}\n\`\`\``;
  }
  return JSON.stringify({
    model,
    stream: false,
    messages: [
      { role: "system", content: SYSTEM },
      { role: "user", content: user },
    ],
  });
}

// jq's //: the first value that is neither null nor false.
function firstTruthy(...values: unknown[]): unknown {
  for (const value of values) {
    if (value !== null && value !== undefined && value !== false) return value;
  }
  return values[values.length - 1];
}

function jqToString(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null) return "null";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

// The reply in the shape ds-worker builds from an OpenCode run; tolerates a body
// that is empty or not JSON.
export function parseReply(body: string, http: string, curlError: string): Parsed {
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { parsed = null; }
  const $body: Record<string, unknown> =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  const choices = at($body, "choices");
  const first = Array.isArray(choices) ? choices[0] : null;
  const $choice: Record<string, unknown> =
    typeof first === "object" && first !== null && !Array.isArray(first) ? first as Record<string, unknown> : {};
  const content = at(at($choice, "message"), "content");
  const text = (typeof content === "string" ? content : "").replace(/^\s+/, "").replace(/\s+$/, "");
  const tokens = $body.usage ?? null;
  const finishReason = at($choice, "finish_reason");
  const error = at($body, "error");
  let errors: string[];
  if (!http.startsWith("2")) {
    const reason = firstTruthy(at(error, "message"), at($body, "detail"), body + curlError);
    errors = [`HTTP ${http}: ${jqToString(reason).slice(0, 500)}`];
  } else if (error !== null && error !== undefined && error !== false) {
    errors = [jqToString(firstTruthy(at(error, "message"), error))];
  } else if (text === "" || finishReason === "length" || finishReason === "content_filter") {
    const shown = finishReason === null || finishReason === undefined || finishReason === false ? "none" : jqToString(finishReason);
    errors = [`no complete reply (finish_reason: ${shown})`];
  } else {
    errors = [];
  }
  return { session: null, tools: [], tokens, text, errors };
}
