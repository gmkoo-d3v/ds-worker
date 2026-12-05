// OpenCode v2 CLI adapter: what ds-worker, ds-doctor and install.sh need to know
// about its command line. tests/test_opencode_v2_contract.sh checks it against
// the real binary.
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jqString, parseJson } from "./io.mts";

// The reply in the shape ds-worker builds from a run.
export type Parsed = { session: unknown; tools: unknown[]; tokens: unknown; text: string; errors: string[] };

// OpenCode commands that answer at once, or have hung.
export function opencode(args: string[], cwd?: string): { ok: boolean; stdout: string } {
  let dir: string;
  try {
    dir = mkdtempSync(join(tmpdir(), "oc-"));
  } catch {
    return { ok: false, stdout: "" };
  }
  const file = join(dir, "stdout");
  try {
    const fd = openSync(file, "w");
    let status: number | null = null;
    try {
      status = spawnSync("opencode", args, {
        cwd,
        stdio: ["ignore", fd, "ignore"],
        timeout: 30000,
        killSignal: "SIGKILL",
        env: cwd ? { ...process.env, PWD: cwd } : process.env,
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

// The agents in `opencode debug agents` output, or null when it is not such a list.
function agents(json: string): Agent[] | null {
  try {
    const list: unknown = parseJson(json);
    const items = Array.isArray(list) ? list : typeof list === "object" && list !== null ? Object.values(list) : [];
    return items.every((item) => typeof item === "object") ? (items as Agent[]) : null;
  } catch {
    return null;
  }
}

// Prints `ok` when an agent may be used in a directory, else what is wrong.
// OpenCode can replace an unusable agent with the unrestricted default one, and a
// project can redefine an agent, so this reads the permissions in effect there:
// after the last deny-everything rule, only the role's own tools may be allowed.
export function checkAgent(agent: string, dir: string, access: "read-only" | "write"): string {
  // Ask a private server first, like the one that will do the run. It starts cold,
  // and one that is still loading answers with a part of the list: on a busy
  // computer our agents were missing every time (2026-12-05). Then the background
  // service, which is warm but may be down, and which can be a second behind.
  let found: Agent[] = [];
  for (const server of ["--standalone", "", "--standalone", ""]) {
    const run = opencode(["debug", "agents", ...(server ? [server] : [])], dir);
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

// A field of an object, or null where jq's `.field?` would be empty.
function at(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : null;
}

// The events of a run, read as jq reads them: one line, one JSON value; lines
// that are not objects are skipped; a field of the wrong type is skipped.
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

// Ask the service to interrupt a session a run was given up on, and say what it did.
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
