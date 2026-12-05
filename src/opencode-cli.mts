// OpenCode v2 CLI adapter: what ds-worker, ds-doctor and install.sh need to know
// about its command line. tests/test_opencode_v2_contract.sh checks it against
// the real binary.
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The reply in the shape ds-worker builds from a run.
export type Parsed = { session: string | null; tools: string[]; tokens: unknown; text: string; errors: string[] };

// OpenCode commands that answer at once, or have hung.
export function opencode(args: string[], cwd?: string): { ok: boolean; stdout: string } {
  const dir = mkdtempSync(join(tmpdir(), "oc-"));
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type Permission = { action?: unknown; resource?: unknown; effect?: unknown };
type Agent = { name?: unknown; mode?: unknown; permissions?: Permission[] };

// The agents in `opencode debug agents` output, or null when it is not such a list.
function agents(json: string): Agent[] | null {
  try {
    const list: unknown = JSON.parse(json);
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
  if (!Array.isArray(rules) || !rules.every((rule) => typeof rule === "object" && rule !== null)) {
    return "is not listed by `opencode debug agents` (run install.sh; in a sandbox or on a busy computer that command can fail)";
  }
  const deny = rules.map((rule) => rule.action === "*" && rule.resource === "*" && rule.effect === "deny").lastIndexOf(true);
  const extra = rules.slice(deny + 1).filter((rule) => rule.effect !== "deny" && !tools.includes(rule.action));
  return current?.mode != null && deny >= 0 && extra.length === 0
    ? "ok"
    : "has more permissions here than its role allows (run install.sh, or look for an agent of the same name in this project)";
}

type Event = Record<string, unknown>;

// A field of an object, or null where jq's `.field?` would be empty.
function at(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : null;
}

// The events of a run, read as jq reads them: one line, one JSON value; lines
// that are not objects are skipped; a field of the wrong type is skipped.
export function parseEvents(ndjson: string): Parsed {
  const events: Event[] = [];
  for (const line of ndjson.split("\n")) {
    let value: unknown;
    try { value = JSON.parse(line); } catch { continue; }
    if (typeof value === "object" && value !== null && !Array.isArray(value)) events.push(value as Event);
  }
  let session: string | null = null;
  const tools: string[] = [];
  let tokens: unknown = null;
  const texts: string[] = [];
  const errors: string[] = [];
  for (const event of events) {
    if (typeof event.sessionID === "string") session = event.sessionID;
    if (event.type === "tool_use" || event.type === "tool") {
      const tool = at(event.part, "tool");
      tools.push(typeof tool === "string" ? tool : "unknown");
    }
    if (event.type === "step_finish") {
      const value = at(event.part, "tokens");
      if (value !== null && value !== undefined && value !== false) tokens = value;
    }
    if (event.type === "text") {
      const text = at(event.part, "text");
      if (text === null || text === undefined || text === false) texts.push("");
      else if (typeof text === "string") texts.push(text);
    }
    if (event.type === "error") {
      const error = event.error;
      const message = at(error, "message");
      const chosen = message !== null && message !== undefined && message !== false ? message
        : error !== null && error !== undefined && error !== false ? error : "error";
      errors.push(typeof chosen === "string" ? chosen : JSON.stringify(chosen) ?? "");
    }
  }
  return { session, tools, tokens, text: texts.join("\n"), errors };
}

// Ask the service to interrupt a session a run was given up on, and say what it did.
export function stopSession(id: string | null): "no_session" | "no_service" | "failed" | "still_running" | "interrupted" | "not_running" {
  if (id === null || id === "") return "no_session";
  const status = opencode(["service", "status"]).stdout.split("\n")[0] ?? "";
  if (!status.startsWith("http")) return "no_service";
  const reply = opencode(["api", "session.interrupt", "--param", `sessionID=${id}`]);
  if (!reply.ok) return "failed";
  const active = opencode(["api", "session.active"]);
  if (!active.ok) return "failed";
  if (active.stdout.includes(`"${id}"`)) return "still_running";
  let parsed: unknown;
  try { parsed = JSON.parse(reply.stdout); } catch { parsed = null; }
  return at(parsed, "interrupted") === true ? "interrupted" : "not_running";
}
