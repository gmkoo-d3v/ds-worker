import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jqString, parseJson } from "./io.mts";

export type Parsed = { session: unknown; tools: unknown[]; tokens: unknown; text: string; errors: string[] };

export type Wrap = (command: string[]) => string[];

export function opencode(args: string[], cwd?: string, wrap?: Wrap, env?: Record<string, string>): { ok: boolean; stdout: string } {
  let dir: string;
  try {
    dir = mkdtempSync(join(env?.TMPDIR ?? tmpdir(), "oc-"));
  } catch {
    return { ok: false, stdout: "" };
  }
  const file = join(dir, "stdout");
  const command = wrap === undefined ? ["opencode", ...args] : wrap(["opencode", ...args]);
  try {
    const fd = openSync(file, "w");
    let status: number | null = null;
    try {
      status = spawnSync(command[0] ?? "", command.slice(1), {
        cwd,
        stdio: ["ignore", fd, "ignore"],
        timeout: 30000,
        killSignal: "SIGKILL",
        env: { ...process.env, ...env, ...(cwd ? { PWD: cwd } : {}) },
      }).status;
    } finally {
      closeSync(fd);
    }
    return { ok: status === 0, stdout: readFileSync(file, "utf8") };
  } catch {
    return { ok: false, stdout: "" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type Permission = { action?: unknown; resource?: unknown; effect?: unknown };
type Agent = { name?: unknown; mode?: unknown; permissions?: (Permission | null)[] };

function agents(json: string): Agent[] | null {
  try {
    const list: unknown = parseJson(json);
    const items = Array.isArray(list) ? list : typeof list === "object" && list !== null ? Object.values(list) : [];
    return items.every((item) => typeof item === "object") ? (items as Agent[]) : null;
  } catch {
    return null;
  }
}

export function checkAgent(agent: string, dir: string, access: "read-only" | "write", wrap?: Wrap, env?: Record<string, string>): string {
  let found: Agent[] = [];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const run = opencode(["debug", "agents", "--standalone"], dir, wrap, env);
    found = (run.ok && agents(run.stdout)?.filter((item) => item?.name === agent)) || [];
    if (found.length > 0) break;
  }
  const tools: unknown[] = ["read", "glob", "grep", "list", "lsp", ...(access === "write" ? ["edit", "shell"] : [])];
  const [current] = found;
  if (found.length > 1) return "is defined more than once";
  if (current?.mode === "subagent") return "is mode=subagent, which `opencode run` cannot use (run install.sh)";
  const rules = current?.permissions;
  if (!Array.isArray(rules) || !rules.every((rule) => rule === null || typeof rule === "object")) {
    return "is not listed by `opencode debug agents` (run install.sh; in a sandbox or on a busy computer that command can fail)";
  }
  const deny = rules.map((rule) => at(rule, "action") === "*" && at(rule, "resource") === "*" && at(rule, "effect") === "deny").lastIndexOf(true);
  const extra = rules.slice(deny + 1).filter((rule) => at(rule, "effect") !== "deny" && !tools.includes(at(rule, "action")));
  return current?.mode != null && deny >= 0 && extra.length === 0
    ? "ok"
    : "has more permissions here than its role allows (run install.sh, or look for an agent of the same name in this project)";
}

type OpenCodeEvent = { type?: unknown; sessionID?: unknown; part?: unknown; error?: unknown };
type Part = { tool?: unknown; text?: unknown; tokens?: unknown };

function asObject<T>(value: unknown): T | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as T) : null;
}

function at(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : null;
}

export function parseEvents(ndjson: string): Parsed {
  const events: OpenCodeEvent[] = [];
  for (const line of ndjson.split("\n")) {
    let value: unknown;
    try { value = parseJson(line); } catch { continue; }
    const event = asObject<OpenCodeEvent>(value);
    if (event !== null) events.push(event);
  }
  let session: unknown = null;
  const tools: unknown[] = [];
  let tokens: unknown = null;
  const texts: string[] = [];
  const errors: string[] = [];
  for (const event of events) {
    if (event.sessionID !== null && event.sessionID !== undefined && event.sessionID !== false) session = event.sessionID;
    if (event.type === "tool_use" || event.type === "tool") {
      const tool = asObject<Part>(event.part)?.tool;
      tools.push(tool === null || tool === undefined || tool === false ? "unknown" : tool);
    }
    if (event.type === "step_finish") {
      const value = asObject<Part>(event.part)?.tokens;
      if (value !== null && value !== undefined && value !== false) tokens = value;
    }
    if (event.type === "text") {
      const text = asObject<Part>(event.part)?.text;
      if (text === null || text === undefined || text === false) texts.push("");
      else if (typeof text === "string") texts.push(text);
    }
    if (event.type === "error") {
      const error = event.error;
      const message = asObject<{ message?: unknown }>(error)?.message;
      const chosen = message !== null && message !== undefined && message !== false ? message
        : error !== null && error !== undefined && error !== false ? error : "error";
      errors.push(jqString(chosen));
    }
  }
  return { session, tools, tokens, text: texts.join("\n"), errors };
}

export function stopSession(id: unknown): "no_session" | "no_service" | "failed" | "still_running" | "interrupted" | "not_running" {
  if (id === null || id === "") return "no_session";
  const status = opencode(["service", "status"]).stdout.split("\n")[0] ?? "";
  if (!status.startsWith("http")) return "no_service";
  const reply = opencode(["api", "session.interrupt", "--param", `sessionID=${id}`]);
  if (!reply.ok) return "failed";
  const active = opencode(["api", "session.active"]);
  if (!active.ok) return "failed";
  if (active.stdout.includes(`"${id}"`)) return "still_running";
  let parsed: unknown;
  try { parsed = parseJson(reply.stdout); } catch { parsed = null; }
  return at(parsed, "interrupted") === true ? "interrupted" : "not_running";
}
