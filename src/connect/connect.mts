import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { overlapsPi } from "../config/config.mts";
import { envValue, resolveHome } from "../platform/io.mts";
import {
  applyCodexMcpUnlink,
  commitCodexMcpInstall,
  ensureCodexDirSafe,
  getCodexMcpStatus,
  prepareCodexMcpInstall,
  updateCodexMcpToml,
} from "./connect-toml.mts";
import type { CodexMcpStatus, PreparedCodexMcpInstall } from "./connect-toml.mts";
import { safeRealpath, inspectStatus, linkTool, unlinkTool } from "./connect-link.mts";
import type { ConnectToolId, ConnectToolTier, ConnectTool, ConnectStatus } from "./connect-link.mts";

export { getCodexMcpStatus, updateCodexMcpToml };
export type { CodexMcpStatus };
export type { ConnectToolId, ConnectToolTier, ConnectTool, ConnectStatus };

export const CONNECT_TOOLS: readonly ConnectTool[] = [
  {
    id: "claude",
    label: "Claude Code",
    tier: "core",
    targetPath: (home) => join(home, ".claude", "skills", "worker"),
  },
  {
    id: "codex",
    label: "Codex",
    tier: "core",
    targetPath: (home) => join(home, ".codex", "skills", "worker"),
  },
  {
    id: "agy",
    label: "Antigravity (agy)",
    tier: "core",
    targetPath: (home) => join(home, ".gemini", "config", "skills", "worker"),
  },
  {
    id: "gemini",
    label: "Gemini CLI",
    tier: "core",
    targetPath: (home) => join(home, ".gemini", "skills", "worker"),
  },
  {
    id: "opencode",
    label: "OpenCode (skill only, standalone ds-worker CLI)",
    tier: "extra",
    targetPath: (home, xdgConfigHome) => join(xdgConfigHome || join(home, ".config"), "opencode", "skills", "worker"),
  },
  {
    id: "omp",
    label: "Oh My Pi (omp)",
    tier: "extra",
    targetPath: (home) => join(home, ".omp", "agent", "skills", "worker"),
  },
  {
    id: "hermes",
    label: "Hermes Agent",
    tier: "extra",
    targetPath: (home) => join(home, ".hermes", "skills", "worker"),
  },
];

const TOOL_BY_ID = new Map<string, ConnectTool>(CONNECT_TOOLS.map((t) => [t.id, t]));
const DEFAULT_SKILL_DIR = resolve(fileURLToPath(new URL("../..", import.meta.url)));

const CONNECT_USAGE = `usage: ds-worker connect [list | core | all | <tool...>] [--unlink]
       ds-worker connect codex --mcp [--unlink]

core tools (Big-3 default, linked by ./install.sh):
  claude     Claude Code (~/.claude/skills/worker)
  codex      Codex (~/.codex/skills/worker)
  agy        Antigravity (~/.gemini/config/skills/worker)
  gemini     Gemini CLI (~/.gemini/skills/worker)

optional extra tools (opt-in via ds-worker connect):
  opencode   OpenCode skill (~/.config/opencode/skills/worker)
  omp        Oh My Pi (~/.omp/agent/skills/worker)
  hermes     Hermes Agent (~/.hermes/skills/worker)

options:
  --mcp      (codex only) configure opt-in [mcp_servers.ds-worker] in \${CODEX_HOME:-~/.codex}/config.toml
  --unlink   unlink target tool skill(s), or with 'codex --mcp' remove only [mcp_servers.ds-worker]

examples:
  ds-worker connect                     interactive selector
  ds-worker connect list                show current connection status
  ds-worker connect core                link Big-3 default tools (claude, codex, agy, gemini)
  ds-worker connect codex --mcp         link Codex skill and configure Codex MCP bridge
  ds-worker connect codex --mcp --unlink remove [mcp_servers.ds-worker] (keeps Codex skill linked)
  ds-worker connect opencode omp hermes link optional extra tools
  ds-worker connect all                 link skills into all supported tools
  ds-worker connect opencode --unlink   remove ds-worker symlink from OpenCode`;

export type ConnectOptions = {
  home?: string;
  xdgConfigHome?: string;
  skillDir?: string;
  codexHome?: string;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  commandPath?: string;
  isTTY?: boolean;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  promptLine?: (label: string) => Promise<string | null>;
};

function readInteractiveLine(prompt: string, stdin: NodeJS.ReadableStream, stdout: NodeJS.WritableStream): Promise<string | null> {
  return new Promise((resolvePromise) => {
    stdout.write(prompt);
    let buf = "";
    const rawCapable = stdin as NodeJS.ReadStream;
    const onData = (chunk: Buffer | string): void => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const ch of text) {
        if (ch === "\r" || ch === "\n") {
          cleanup();
          resolvePromise(buf);
          return;
        }
        buf += ch;
      }
    };
    const onEnd = (): void => { cleanup(); resolvePromise(buf.length > 0 ? buf : null); };
    const onSigint = (): void => { cleanup(); stdout.write("\n"); resolvePromise(null); };
    const cleanup = (): void => {
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      process.off("SIGINT", onSigint);
      if (typeof rawCapable.pause === "function") rawCapable.pause();
    };
    if (typeof rawCapable.resume === "function") rawCapable.resume();
    process.once("SIGINT", onSigint);
    stdin.on("data", onData);
    stdin.on("end", onEnd);
  });
}

function printList(
  home: string,
  xdgConfigHome: string,
  skillReal: string,
  stdout: NodeJS.WritableStream,
  codexHomeOpt?: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const writeGroup = (heading: string, tier: ConnectToolTier): void => {
    stdout.write(`${heading}\n`);
    CONNECT_TOOLS.forEach((tool, idx) => {
      if (tool.tier !== tier) return;
      const dest = tool.targetPath(home, xdgConfigHome);
      const status = inspectStatus(dest, skillReal);
      stdout.write(`  [${idx + 1}] ${tool.id.padEnd(9)} ${status.padEnd(15)} ${dest} (${tool.label})\n`);
    });
  };
  writeGroup("Core (Big-3 default via ./install.sh):", "core");
  writeGroup("Optional (extra tools):", "extra");

  const mcpStatus = getCodexMcpStatus({ home, codexHome: codexHomeOpt, env });
  if (mcpStatus.state === "error") {
    stdout.write(`codex mcp: error (${mcpStatus.reason})\n`);
  } else {
    stdout.write(`codex mcp: ${mcpStatus.state} (${mcpStatus.path})\n`);
  }
}

export type ConnectToolStatus = {
  id: ConnectToolId;
  label: string;
  tier: ConnectToolTier;
  path: string;
  status: ConnectStatus;
};

export function getConnectStatuses(opts: { home?: string; xdgConfigHome?: string; skillDir?: string } = {}): ConnectToolStatus[] {
  const home = opts.home ?? resolveHome(process.env);
  const xdgConfigHome = opts.xdgConfigHome ?? process.env.XDG_CONFIG_HOME ?? "";
  const skillDir = resolve(opts.skillDir ?? DEFAULT_SKILL_DIR);
  const skillReal = safeRealpath(skillDir) ?? skillDir;
  if (home === "") return [];
  return CONNECT_TOOLS.map((tool) => {
    const path = tool.targetPath(home, xdgConfigHome);
    return { id: tool.id, label: tool.label, tier: tool.tier, path, status: inspectStatus(path, skillReal) };
  });
}

export function applyConnectAction(
  toolIds: readonly ConnectToolId[],
  unlink: boolean,
  opts: { home?: string; xdgConfigHome?: string; skillDir?: string; env?: NodeJS.ProcessEnv } = {},
): { ok: boolean; messages: string[]; statuses: ConnectToolStatus[] } {
  const env = opts.env ?? process.env;
  const home = opts.home ?? resolveHome(env);
  const xdgConfigHome = opts.xdgConfigHome ?? envValue(env, "XDG_CONFIG_HOME") ?? "";
  const skillDir = resolve(opts.skillDir ?? DEFAULT_SKILL_DIR);
  const skillReal = safeRealpath(skillDir) ?? skillDir;
  const messages: string[] = [];
  if (home === "") {
    return { ok: false, messages: ["HOME is not set"], statuses: [] };
  }
  const collectOut = { write: (s: string) => { messages.push(s.replace(/\n+$/, "")); } } as unknown as NodeJS.WritableStream;
  let ok = true;
  for (const id of toolIds) {
    const tool = TOOL_BY_ID.get(id);
    if (!tool) {
      messages.push(`unknown tool '${id}'`);
      ok = false;
      continue;
    }
    const dest = tool.targetPath(home, xdgConfigHome);
    const done = unlink
      ? unlinkTool(tool, dest, skillReal, home, collectOut, collectOut, env)
      : linkTool(tool, dest, skillDir, skillReal, home, collectOut, collectOut, env);
    if (!done) ok = false;
  }
  return { ok, messages, statuses: getConnectStatuses({ home, xdgConfigHome, skillDir }) };
}

export async function runConnect(argv: string[], opts: ConnectOptions = {}): Promise<number> {
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  const stdin = opts.stdin ?? process.stdin;
  const env = opts.env ?? process.env;
  const home = opts.home ?? resolveHome(env);
  const xdgConfigHome = opts.xdgConfigHome ?? envValue(env, "XDG_CONFIG_HOME") ?? "";
  const skillDir = resolve(opts.skillDir ?? DEFAULT_SKILL_DIR);
  const isTTY = opts.isTTY ?? Boolean((stdin as NodeJS.ReadStream).isTTY);

  if (home === "") {
    stderr.write("ds-worker connect: HOME is not set\n");
    return 2;
  }
  const skillReal = safeRealpath(skillDir) ?? skillDir;

  let unlink = false;
  let mcp = false;
  let listMode = false;
  let sawGroup = false;
  const requested: ConnectTool[] = [];
  const seen = new Set<ConnectToolId>();
  const addTool = (t: ConnectTool): void => {
    if (!seen.has(t.id)) { seen.add(t.id); requested.push(t); }
  };

  for (const arg of argv) {
    if (arg === "-h" || arg === "--help") {
      stdout.write(`${CONNECT_USAGE}\n`);
      return 0;
    }
    if (arg === "--unlink") { unlink = true; continue; }
    if (arg === "--mcp") { mcp = true; continue; }
    if (arg === "list" || arg === "--list") { listMode = true; continue; }
    if (arg === "core") {
      sawGroup = true;
      for (const t of CONNECT_TOOLS) if (t.tier === "core") addTool(t);
      continue;
    }
    if (arg === "all") {
      sawGroup = true;
      for (const t of CONNECT_TOOLS) addTool(t);
      continue;
    }
    if (arg.startsWith("-")) {
      const safe = arg.includes("=") ? `${arg.slice(0, arg.indexOf("="))}=...` : arg;
      stderr.write(`ds-worker connect: unknown option '${safe}'\n`);
      return 2;
    }
    const found = TOOL_BY_ID.get(arg);
    if (!found) {
      stderr.write(`ds-worker connect: unknown tool (expected list|core|all|${CONNECT_TOOLS.map((t) => t.id).join("|")})\n`);
      return 2;
    }
    addTool(found);
  }

  if (mcp) {
    if (listMode || sawGroup || requested.length !== 1 || requested[0]!.id !== "codex") {
      stderr.write("ds-worker connect: --mcp is only supported with 'codex' (use 'ds-worker connect codex --mcp [--unlink]')\n");
      return 2;
    }
    const codexTool = requested[0]!;
    if (unlink) {
      return applyCodexMcpUnlink(home, opts.codexHome, env, stdout, stderr) ? 0 : 2;
    }
    const dest = codexTool.targetPath(home, xdgConfigHome);
    if (overlapsPi(dest, undefined, home, env)) {
      stderr.write(`ds-worker connect: refused ${codexTool.id}: path (${dest}) overlaps ~/.pi\n`);
      return 2;
    }
    let plan: PreparedCodexMcpInstall;
    try {
      plan = prepareCodexMcpInstall(
        home,
        xdgConfigHome,
        skillDir,
        opts.codexHome,
        opts.configPath,
        opts.commandPath,
        env,
      );
      ensureCodexDirSafe(dirname(resolve(plan.codexConfig)));
    } catch (error) {
      stderr.write(`ds-worker connect: ${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
    const skillOk = linkTool(codexTool, dest, skillDir, skillReal, home, stdout, stderr, env);
    if (!skillOk) return 2;
    return commitCodexMcpInstall(plan, stdout, stderr) ? 0 : 2;
  }

  if (listMode) {
    printList(home, xdgConfigHome, skillReal, stdout, opts.codexHome, env);
    return 0;
  }

  if (requested.length === 0) {
    if (!isTTY) {
      stderr.write(`${CONNECT_USAGE}\n`);
      return 2;
    }
    printList(home, xdgConfigHome, skillReal, stdout, opts.codexHome, env);
    const prompt = opts.promptLine ?? ((label: string) => readInteractiveLine(label, stdin, stdout));
    const ans = await prompt("\nConnect tool(s) (e.g. 1 2, core, all, u 5 to unlink, Enter to exit): ");
    if (ans === null) { stderr.write("ds-worker connect: cancelled\n"); return 130; }
    const tokens = ans.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return 0;
    if (tokens[0] === "u" || tokens[0] === "unlink") {
      unlink = true;
      tokens.shift();
    }
    for (const tok of tokens) {
      if (tok === "core") {
        for (const t of CONNECT_TOOLS) if (t.tier === "core") addTool(t);
        continue;
      }
      if (tok === "all") {
        for (const t of CONNECT_TOOLS) addTool(t);
        continue;
      }
      const num = Number.parseInt(tok, 10);
      if (Number.isInteger(num) && String(num) === tok && num >= 1 && num <= CONNECT_TOOLS.length) {
        addTool(CONNECT_TOOLS[num - 1]!);
        continue;
      }
      const found = TOOL_BY_ID.get(tok);
      if (!found) {
        stderr.write(`ds-worker connect: invalid selection\n`);
        return 2;
      }
      addTool(found);
    }
    if (requested.length === 0) return 0;
  }

  let ok = true;
  for (const tool of requested) {
    const dest = tool.targetPath(home, xdgConfigHome);
    const done = unlink
      ? unlinkTool(tool, dest, skillReal, home, stdout, stderr, env)
      : linkTool(tool, dest, skillDir, skillReal, home, stdout, stderr, env);
    if (!done) ok = false;
  }
  return ok ? 0 : 2;
}
