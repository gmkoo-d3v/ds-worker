import { chmodSync, closeSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asObject, at, headLines, jqString, parseJson, readHead, readWhole, settle } from "./io.mts";
import { removeRun } from "./isolated-copy.mts";
import { runWithWatchdog } from "./process-watchdog.mts";
import type { GivenUp } from "./process-watchdog.mts";

export type Parsed = { session: unknown; tools: unknown[]; tokens: unknown; text: string; errors: string[] };

export type Wrap = (command: string[]) => string[];

export class LaunchRefused extends Error {}

export class Interrupted extends Error {}

export function launchRefusal(code: number | null, stderrHead: string): string | null {
  if (code !== 71) return null;
  return /^sandbox(_apply|-exec):.*$/m.exec(stderrHead)?.[0] ?? null;
}

export function opencode(args: string[], cwd?: string): { ok: boolean; status: number | null; stdout: string; stderr: string } {
  let dir: string;
  try {
    dir = mkdtempSync(join(tmpdir(), "oc-"));
  } catch {
    return { ok: false, status: null, stdout: "", stderr: "" };
  }
  const file = join(dir, "stdout");
  const errFile = join(dir, "stderr");
  const where = cwd ?? dir;
  let fd: number | null = null;
  let errFd: number | null = null;
  try {
    fd = openSync(file, "w");
    errFd = openSync(errFile, "w");
    const status = spawnSync("opencode", args, {
      cwd: where,
      stdio: ["ignore", fd, errFd],
      timeout: 30000,
      killSignal: "SIGKILL",
      env: { ...process.env, PWD: where },
    }).status;
    closeSync(fd); fd = null;
    closeSync(errFd); errFd = null;
    return { ok: status === 0, status, stdout: readFileSync(file, "utf8"), stderr: headLines(errFile, 5) };
  } catch {
    return { ok: false, status: null, stdout: "", stderr: "" };
  } finally {
    if (fd !== null) try { closeSync(fd); } catch {}
    if (errFd !== null) try { closeSync(errFd); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
}

type Listing = { status: number | null; givenUp: GivenUp; stdout: string; stderr: string; oversized: boolean };

const OUTPUT_MAX = 16 * 1024 * 1024;
const OVERSIZED = "could not be checked: `opencode debug agents` answered with more than 16 MiB, which ds-worker does not read";

async function listAgents(dir: string, cancel: AbortSignal, wrap?: Wrap, env?: Record<string, string>, scratch?: string): Promise<Listing> {
  const failed: Listing = { status: null, givenUp: "", stdout: "", stderr: "", oversized: false };
  let tmp: string;
  try {
    tmp = mkdtempSync(join(scratch ?? tmpdir(), "oc-"));
  } catch {
    return failed;
  }
  let givenUp: GivenUp = "";
  try {
    const stdout = join(tmp, "stdout");
    const stderr = join(tmp, "stderr");
    const command = ["opencode", "debug", "agents", "--standalone"];
    const run = await runWithWatchdog(
      wrap === undefined ? command : wrap(command),
      { cwd: dir, stdout, stderr, ...(env === undefined ? {} : { env }) },
      { idle: 0, max: 30, progress: 0 },
      cancel,
    );
    givenUp = run.givenUp;
    if (givenUp !== "") return { ...failed, status: run.code, givenUp };
    const head = (readHead(stderr, 64 * 1024) ?? "").split("\n").slice(0, 5).join("\n");
    const answer = readWhole(stdout, OUTPUT_MAX);
    return { status: run.code, givenUp, stdout: answer?.text ?? "", stderr: head, oversized: answer?.oversized ?? false };
  } catch {
    return { ...failed, givenUp };
  } finally {
    const left = removeRun(tmp);
    if (left.length > 0) process.stderr.write(`ds-worker: could not remove ${left.join(", ")}\n`);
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

export async function checkAgent(agent: string, dir: string, access: "read-only" | "write", cancel: AbortSignal, wrap?: Wrap, env?: Record<string, string>, scratch?: string): Promise<string> {
  let found: Agent[] = [];
  let oversized = false;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await settle();
    if (cancel.aborted) throw new Interrupted("the agent check was interrupted");
    const run = await listAgents(dir, cancel, wrap, env, scratch);
    if (run.givenUp === "interrupted") throw new Interrupted("the agent check was interrupted");
    const refused = wrap === undefined ? null : launchRefusal(run.status, run.stderr);
    if (refused !== null) throw new LaunchRefused(refused);
    oversized = run.oversized;
    if (oversized) break;
    found = (run.status === 0 && agents(run.stdout)?.filter((item) => item?.name === agent)) || [];
    if (found.length > 0) break;
  }
  return oversized ? OVERSIZED : verdict(found, access);
}

export const ALLOWED_EXTERNAL_DIRS = new Set<string>([
  "/private/var/folders/*/*/T/opencode",
  "/private/var/folders/*/*/T/opencode/**",
  "/var/folders/*/*/T/opencode",
  "/var/folders/*/*/T/opencode/**",
  "/private/var/folders/*/*/T/ds-worker-*/opencode",
  "/private/var/folders/*/*/T/ds-worker-*/opencode/**",
  "/var/folders/*/*/T/ds-worker-*/opencode",
  "/var/folders/*/*/T/ds-worker-*/opencode/**",
  "/run/user/*/opencode",
  "/run/user/*/opencode/**",
  "/run/user/*/tmp/opencode",
  "/run/user/*/tmp/opencode/**",
  "/run/user/*/ds-worker-*/opencode",
  "/run/user/*/ds-worker-*/opencode/**",
]);

export function readerTempBase(
  platform: NodeJS.Platform,
  tmp: string,
  xdgRuntimeDir: string,
  realpath: (p: string) => string = realpathSync.native,
  isDir: (p: string) => boolean = (p) => statSync(p).isDirectory(),
): string | null {
  if (platform === "darwin") {
    try {
      const real = realpath(tmp);
      if (/^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/.test(real)) return real;
    } catch {}
    return null;
  }
  if (platform === "linux" && xdgRuntimeDir !== "") {
    try {
      const real = realpath(xdgRuntimeDir);
      if (/^\/run\/user\/\d+$/.test(real) && isDir(real)) return real;
    } catch {}
    return null;
  }
  return null;
}

export function readerTempDir(): string | null {
  const base = readerTempBase(process.platform, tmpdir(), process.env.XDG_RUNTIME_DIR ?? "");
  if (base === null) return null;
  const dir = mkdtempSync(join(base, "ds-worker-"));
  chmodSync(dir, 0o700);
  return dir;
}

export function verdict(found: Agent[], access: "read-only" | "write"): string {
  const tools: unknown[] = ["read", "glob", "grep", "list", "lsp", ...(access === "write" ? ["edit", "shell"] : [])];
  const [current] = found;
  if (found.length === 0) {
    return "is not listed by `opencode debug agents` (run install.sh; in a sandbox or on a busy computer that command can fail)";
  }
  if (found.length > 1) return "is defined more than once";
  if (current?.mode === "subagent") return "is mode=subagent, which `opencode run` cannot use (run install.sh)";
  if (current?.mode !== "all" && current?.mode !== "primary") {
    return `has unexpected mode=${String(current?.mode ?? "")} (run install.sh)`;
  }
  const rules = current?.permissions;
  if (!Array.isArray(rules) || !rules.every((rule) => rule === null || typeof rule === "object")) {
    return "has malformed permissions in `opencode debug agents` (run install.sh)";
  }
  const deny = rules.map((rule) => at(rule, "action") === "*" && at(rule, "resource") === "*" && at(rule, "effect") === "deny").lastIndexOf(true);
  let extDenied = false;
  const extra: (Permission | null)[] = [];
  for (const rule of rules.slice(deny + 1)) {
    const effect = at(rule, "effect");
    const action = at(rule, "action");
    const resource = at(rule, "resource");
    if (effect === "deny") {
      if (action === "external_directory" && resource === "*") extDenied = true;
      continue;
    }
    if (tools.includes(action)) continue;
    if (access === "read-only" && extDenied && action === "external_directory" && effect === "allow"
      && typeof resource === "string" && ALLOWED_EXTERNAL_DIRS.has(resource)) {
      continue;
    }
    extra.push(rule);
  }
  return deny >= 0 && extra.length === 0
    ? "ok"
    : "has more permissions here than its role allows (run install.sh, or look for an agent of the same name in this project)";
}

type OpenCodeEvent = { type?: unknown; sessionID?: unknown; part?: unknown; error?: unknown };
type Part = { tool?: unknown; text?: unknown; tokens?: unknown };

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
    if (event.sessionID !== null && event.sessionID !== undefined && event.sessionID !== false && event.sessionID !== "") session = event.sessionID;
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
      const chosen = message !== null && message !== undefined && message !== false && message !== "" ? message
        : error !== null && error !== undefined && error !== false && error !== "" ? error : "error";
      errors.push(jqString(chosen));
    }
  }
  return { session, tools, tokens, text: texts.join("\n"), errors };
}
