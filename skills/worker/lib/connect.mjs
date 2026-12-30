import { randomBytes } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync, } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { overlapsPi, } from "./config.mjs";
import { IS_WIN32, foldPath, resolveHome } from "./io.mjs";
import { applyCodexMcpUnlink, commitCodexMcpInstall, ensureCodexDirSafe, getCodexMcpStatus, prepareCodexMcpInstall, updateCodexMcpToml, } from "./connect-toml.mjs";
export { getCodexMcpStatus, updateCodexMcpToml };
export const CONNECT_TOOLS = [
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
const TOOL_BY_ID = new Map(CONNECT_TOOLS.map((t) => [t.id, t]));
const DEFAULT_SKILL_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));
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
function safeRealpath(p) {
    try {
        return realpathSync.native(p);
    }
    catch {
        return null;
    }
}
function inspectRealpath(p) {
    try {
        return { status: 'ok', path: realpathSync.native(p) };
    }
    catch (error) {
        const code = error?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP')
            return { status: 'missing' };
        return { status: 'error', error };
    }
}
function inspectStatus(dest, skillReal) {
    let st;
    try {
        st = lstatSync(dest, { throwIfNoEntry: false });
    }
    catch {
        return "not linked";
    }
    if (!st)
        return "not linked";
    if (st.isSymbolicLink()) {
        const destReal = safeRealpath(dest);
        return destReal !== null && foldPath(destReal) === foldPath(skillReal) ? "linked" : "other symlink";
    }
    if (st.isDirectory())
        return "real directory";
    return "regular file";
}
function readInteractiveLine(prompt, stdin, stdout) {
    return new Promise((resolvePromise) => {
        stdout.write(prompt);
        let buf = "";
        const rawCapable = stdin;
        const onData = (chunk) => {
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
        const onEnd = () => { cleanup(); resolvePromise(buf.length > 0 ? buf : null); };
        const onSigint = () => { cleanup(); stdout.write("\n"); resolvePromise(null); };
        const cleanup = () => {
            stdin.off("data", onData);
            stdin.off("end", onEnd);
            process.off("SIGINT", onSigint);
            if (typeof rawCapable.pause === "function")
                rawCapable.pause();
        };
        if (typeof rawCapable.resume === "function")
            rawCapable.resume();
        process.once("SIGINT", onSigint);
        stdin.on("data", onData);
        stdin.on("end", onEnd);
    });
}
// ---------------------------------------------------------------------------
// Skill Link/Unlink & Public API
// ---------------------------------------------------------------------------
function formatLinkFsError(error) {
    const code = error?.code;
    if (code === "EACCES" || code === "EPERM")
        return `permission denied (${code})`;
    if (code === "EROFS")
        return `read-only filesystem (${code})`;
    if (code)
        return code;
    return error instanceof Error ? error.message : String(error);
}
function reserveSiblingPlaceholder(prefix) {
    for (let attempt = 0; attempt < 32; attempt += 1) {
        const candidate = `${prefix}.${randomBytes(6).toString("base64url").slice(0, 6)}`;
        try {
            writeFileSync(candidate, "", { flag: "wx", mode: 0o600 });
            return candidate;
        }
        catch (error) {
            if (error?.code !== "EEXIST")
                throw error;
        }
    }
    throw new Error(`could not reserve temporary path for ${prefix}`);
}
function createSkillLink(target, dest) {
    if (IS_WIN32) {
        symlinkSync(target, dest, "junction");
    }
    else {
        symlinkSync(target, dest);
    }
}
function restoreMovedEntryBestEffort(savedPath, dest, wasSymlink) {
    try {
        if (wasSymlink) {
            createSkillLink(readlinkSync(savedPath, { encoding: "buffer" }), dest);
            unlinkSync(savedPath);
        }
        else {
            linkSync(savedPath, dest);
            unlinkSync(savedPath);
        }
        return true;
    }
    catch {
        return false;
    }
}
function linkTool(tool, dest, skillDir, skillReal, home, stdout, stderr) {
    if (overlapsPi(dest, undefined, home)) {
        stderr.write(`ds-worker connect: refused ${tool.id}: path (${dest}) overlaps ~/.pi\n`);
        return false;
    }
    let asidePath = "";
    let savedSlot = "";
    try {
        const parent = dirname(dest);
        for (let pass = 0; pass < 4; pass += 1) {
            let existing = lstatSync(dest, { throwIfNoEntry: false });
            if (existing === undefined) {
                mkdirSync(parent, { recursive: true });
                try {
                    createSkillLink(skillDir, dest);
                    stdout.write(`linked ${tool.id.padEnd(9)} ${dest} -> ${skillDir}\n`);
                    return true;
                }
                catch (error) {
                    if (error?.code !== "EEXIST")
                        throw error;
                    existing = lstatSync(dest, { throwIfNoEntry: false });
                    if (existing === undefined)
                        continue;
                }
            }
            if (existing.isSymbolicLink()) {
                const destReal = safeRealpath(dest);
                if (destReal !== null && foldPath(destReal) === foldPath(skillReal)) {
                    stdout.write(`ok     ${tool.id.padEnd(9)} already linked -> ${dest}\n`);
                    return true;
                }
            }
            else if (existing.isDirectory()) {
                stdout.write(`KEPT   ${tool.id.padEnd(9)} ${dest} is a real directory; remove it manually to link\n`);
                return true;
            }
            mkdirSync(parent, { recursive: true });
            const wasInitiallySymlink = existing.isSymbolicLink();
            const targetSlot = wasInitiallySymlink
                ? reserveSiblingPlaceholder(join(parent, `.link.aside-${process.pid.toString(36)}`))
                : reserveSiblingPlaceholder(`${dest}.bak`);
            asidePath = targetSlot;
            try {
                renameSync(dest, targetSlot);
            }
            catch (error) {
                try {
                    unlinkSync(targetSlot);
                }
                catch { }
                asidePath = "";
                const code = error?.code;
                if (code === "ENOENT")
                    continue;
                if (code === "ENOTDIR" || code === "EISDIR" || code === "ENOTEMPTY" || code === "EEXIST") {
                    const after = lstatSync(dest, { throwIfNoEntry: false });
                    if (after?.isDirectory() && !after.isSymbolicLink()) {
                        stdout.write(`KEPT   ${tool.id.padEnd(9)} ${dest} is a real directory; remove it manually to link\n`);
                        return true;
                    }
                }
                throw error;
            }
            // The user's original entry now lives at targetSlot. The finally block must never
            // unlink it, so drop asidePath and remember the slot for the post-move block.
            asidePath = "";
            savedSlot = targetSlot;
            let movedIsSymlink = wasInitiallySymlink;
            let backupPath = "";
            try {
                const moved = lstatSync(targetSlot, { throwIfNoEntry: false });
                movedIsSymlink = moved?.isSymbolicLink() === true;
                if (!wasInitiallySymlink) {
                    backupPath = targetSlot;
                    savedSlot = "";
                    stdout.write(`backed up ${dest} -> ${backupPath}\n`);
                }
                else if (!movedIsSymlink && moved !== undefined) {
                    // A concurrent regular file replaced the foreign symlink before renameSync: preserve it as backup.
                    savedSlot = "";
                    let candidate = "";
                    try {
                        candidate = reserveSiblingPlaceholder(`${dest}.bak`);
                        renameSync(targetSlot, candidate);
                        backupPath = candidate;
                    }
                    catch (bakErr) {
                        if (candidate !== "") {
                            try {
                                unlinkSync(candidate);
                            }
                            catch { }
                        }
                        restoreMovedEntryBestEffort(targetSlot, dest, false);
                        throw bakErr;
                    }
                    stdout.write(`backed up ${dest} -> ${backupPath}\n`);
                }
            }
            catch (postMoveError) {
                if (savedSlot !== "") {
                    restoreMovedEntryBestEffort(savedSlot, dest, wasInitiallySymlink);
                }
                throw postMoveError;
            }
            try {
                createSkillLink(skillDir, dest);
            }
            catch (error) {
                const code = error?.code;
                if (code === "EEXIST") {
                    if (savedSlot !== "") {
                        try {
                            unlinkSync(savedSlot);
                        }
                        catch { }
                        savedSlot = "";
                    }
                    const after = lstatSync(dest, { throwIfNoEntry: false });
                    if (after?.isDirectory() && !after.isSymbolicLink()) {
                        stdout.write(`KEPT   ${tool.id.padEnd(9)} ${dest} is a real directory; remove it manually to link\n`);
                        return true;
                    }
                    if (after?.isSymbolicLink() && safeRealpath(dest) !== null && foldPath(safeRealpath(dest)) === foldPath(skillReal)) {
                        stdout.write(`ok     ${tool.id.padEnd(9)} already linked -> ${dest}\n`);
                        return true;
                    }
                    stderr.write(`ds-worker connect: failed to link ${tool.id} (${dest}): concurrent modification detected; existing entry preserved\n`);
                    return false;
                }
                if (backupPath !== "") {
                    restoreMovedEntryBestEffort(backupPath, dest, movedIsSymlink);
                }
                else if (savedSlot !== "") {
                    restoreMovedEntryBestEffort(savedSlot, dest, true);
                    savedSlot = "";
                }
                throw error;
            }
            if (savedSlot !== "") {
                try {
                    unlinkSync(savedSlot);
                }
                catch { }
                savedSlot = "";
            }
            stdout.write(`linked ${tool.id.padEnd(9)} ${dest} -> ${skillDir}\n`);
            return true;
        }
        stderr.write(`ds-worker connect: failed to link ${tool.id} (${dest}): concurrent destination changes\n`);
        return false;
    }
    catch (error) {
        stderr.write(`ds-worker connect: failed to link ${tool.id} (${dest}): ${formatLinkFsError(error)}\n`);
        return false;
    }
    finally {
        if (asidePath !== "") {
            try {
                unlinkSync(asidePath);
            }
            catch { }
        }
    }
}
function unlinkTool(tool, dest, skillReal, home, stdout, stderr) {
    if (overlapsPi(dest, undefined, home)) {
        stderr.write(`ds-worker connect: refused ${tool.id}: path (${dest}) overlaps ~/.pi\n`);
        return false;
    }
    try {
        const existing = lstatSync(dest, { throwIfNoEntry: false });
        if (existing === undefined) {
            stdout.write(`skip   ${tool.id.padEnd(9)} not linked\n`);
            return true;
        }
        if (existing.isSymbolicLink()) {
            const preReal = inspectRealpath(dest);
            if (preReal.status === 'error') {
                stderr.write(`ds-worker connect: failed to unlink ${tool.id} (${dest}): ${formatLinkFsError(preReal.error)}\n`);
                return false;
            }
            if (preReal.status !== 'ok' || foldPath(preReal.path) !== foldPath(skillReal)) {
                stderr.write(`ds-worker connect: kept ${tool.id} (${dest} is a other symlink, not a ds-worker symlink)\n`);
                return true;
            }
            const parent = dirname(dest);
            const aside = reserveSiblingPlaceholder(join(parent, `.link.aside-${process.pid.toString(36)}`));
            if (IS_WIN32) {
                try {
                    unlinkSync(aside);
                }
                catch { }
            }
            try {
                renameSync(dest, aside);
            }
            catch (error) {
                try {
                    unlinkSync(aside);
                }
                catch { }
                throw error;
            }
            let movedIsSymlink = false;
            let movedKind = "regular file";
            let asideIsSkill = false;
            try {
                const moved = lstatSync(aside, { throwIfNoEntry: false });
                movedIsSymlink = moved?.isSymbolicLink() === true;
                movedKind = moved?.isDirectory() === true ? "real directory" : "regular file";
                if (movedIsSymlink) {
                    const asideReal = inspectRealpath(aside);
                    if (asideReal.status === 'error')
                        throw asideReal.error;
                    asideIsSkill = asideReal.status === 'ok' && foldPath(asideReal.path) === foldPath(skillReal);
                }
            }
            catch (err) {
                const restored = restoreMovedEntryBestEffort(aside, dest, true) || restoreMovedEntryBestEffort(aside, dest, false);
                if (!restored) {
                    stderr.write(`ds-worker connect: failed to unlink ${tool.id} (${dest}): ${formatLinkFsError(err)}; original preserved at ${aside}\n`);
                }
                else {
                    stderr.write(`ds-worker connect: failed to unlink ${tool.id} (${dest}): ${formatLinkFsError(err)}\n`);
                }
                return false;
            }
            if (asideIsSkill) {
                try {
                    unlinkSync(aside);
                }
                catch (err) {
                    const restored = restoreMovedEntryBestEffort(aside, dest, true);
                    if (!restored) {
                        stderr.write(`ds-worker connect: failed to unlink ${tool.id} (${dest}): ${formatLinkFsError(err)}; original preserved at ${aside}\n`);
                    }
                    else {
                        stderr.write(`ds-worker connect: failed to unlink ${tool.id} (${dest}): ${formatLinkFsError(err)}\n`);
                    }
                    return false;
                }
                stdout.write(`unlinked ${tool.id.padEnd(7)} ${dest}\n`);
                return true;
            }
            const isSym = movedIsSymlink;
            const restored = restoreMovedEntryBestEffort(aside, dest, isSym);
            if (restored) {
                if (isSym) {
                    stderr.write(`ds-worker connect: kept ${tool.id} (${dest} is a other symlink, not a ds-worker symlink)\n`);
                }
                else {
                    stderr.write(`ds-worker connect: kept ${tool.id} (${dest} is a ${movedKind}, not a ds-worker symlink)\n`);
                }
                return true;
            }
            let preserved = aside;
            if (!isSym) {
                let reserved = "";
                try {
                    reserved = reserveSiblingPlaceholder(`${dest}.bak`);
                    renameSync(aside, reserved);
                    preserved = reserved;
                }
                catch {
                    if (reserved !== "") {
                        try {
                            unlinkSync(reserved);
                        }
                        catch { }
                    }
                    preserved = aside;
                }
            }
            stderr.write(`ds-worker connect: failed to restore ${tool.id} (${dest}); original preserved at ${preserved}\n`);
            return false;
        }
        const kind = existing.isDirectory() ? "real directory" : "regular file";
        stderr.write(`ds-worker connect: kept ${tool.id} (${dest} is a ${kind}, not a ds-worker symlink)\n`);
        return true;
    }
    catch (error) {
        stderr.write(`ds-worker connect: failed to unlink ${tool.id} (${dest}): ${formatLinkFsError(error)}\n`);
        return false;
    }
}
function printList(home, xdgConfigHome, skillReal, stdout, codexHomeOpt, env = process.env) {
    const writeGroup = (heading, tier) => {
        stdout.write(`${heading}\n`);
        CONNECT_TOOLS.forEach((tool, idx) => {
            if (tool.tier !== tier)
                return;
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
    }
    else {
        stdout.write(`codex mcp: ${mcpStatus.state} (${mcpStatus.path})\n`);
    }
}
export function getConnectStatuses(opts = {}) {
    const home = opts.home ?? resolveHome(process.env);
    const xdgConfigHome = opts.xdgConfigHome ?? process.env.XDG_CONFIG_HOME ?? "";
    const skillDir = resolve(opts.skillDir ?? DEFAULT_SKILL_DIR);
    const skillReal = safeRealpath(skillDir) ?? skillDir;
    if (home === "")
        return [];
    return CONNECT_TOOLS.map((tool) => {
        const path = tool.targetPath(home, xdgConfigHome);
        return { id: tool.id, label: tool.label, tier: tool.tier, path, status: inspectStatus(path, skillReal) };
    });
}
export function applyConnectAction(toolIds, unlink, opts = {}) {
    const home = opts.home ?? resolveHome(process.env);
    const xdgConfigHome = opts.xdgConfigHome ?? process.env.XDG_CONFIG_HOME ?? "";
    const skillDir = resolve(opts.skillDir ?? DEFAULT_SKILL_DIR);
    const skillReal = safeRealpath(skillDir) ?? skillDir;
    const messages = [];
    if (home === "") {
        return { ok: false, messages: ["HOME is not set"], statuses: [] };
    }
    const collectOut = { write: (s) => { messages.push(s.replace(/\n+$/, "")); } };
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
            ? unlinkTool(tool, dest, skillReal, home, collectOut, collectOut)
            : linkTool(tool, dest, skillDir, skillReal, home, collectOut, collectOut);
        if (!done)
            ok = false;
    }
    return { ok, messages, statuses: getConnectStatuses({ home, xdgConfigHome, skillDir }) };
}
export async function runConnect(argv, opts = {}) {
    const stdout = opts.stdout ?? process.stdout;
    const stderr = opts.stderr ?? process.stderr;
    const stdin = opts.stdin ?? process.stdin;
    const env = opts.env ?? process.env;
    const home = opts.home ?? resolveHome(env);
    const xdgConfigHome = opts.xdgConfigHome ?? env.XDG_CONFIG_HOME ?? "";
    const skillDir = resolve(opts.skillDir ?? DEFAULT_SKILL_DIR);
    const isTTY = opts.isTTY ?? Boolean(stdin.isTTY);
    if (home === "") {
        stderr.write("ds-worker connect: HOME is not set\n");
        return 2;
    }
    const skillReal = safeRealpath(skillDir) ?? skillDir;
    let unlink = false;
    let mcp = false;
    let listMode = false;
    let sawGroup = false;
    const requested = [];
    const seen = new Set();
    const addTool = (t) => {
        if (!seen.has(t.id)) {
            seen.add(t.id);
            requested.push(t);
        }
    };
    for (const arg of argv) {
        if (arg === "-h" || arg === "--help") {
            stdout.write(`${CONNECT_USAGE}\n`);
            return 0;
        }
        if (arg === "--unlink") {
            unlink = true;
            continue;
        }
        if (arg === "--mcp") {
            mcp = true;
            continue;
        }
        if (arg === "list" || arg === "--list") {
            listMode = true;
            continue;
        }
        if (arg === "core") {
            sawGroup = true;
            for (const t of CONNECT_TOOLS)
                if (t.tier === "core")
                    addTool(t);
            continue;
        }
        if (arg === "all") {
            sawGroup = true;
            for (const t of CONNECT_TOOLS)
                addTool(t);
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
        if (listMode || sawGroup || requested.length !== 1 || requested[0].id !== "codex") {
            stderr.write("ds-worker connect: --mcp is only supported with 'codex' (use 'ds-worker connect codex --mcp [--unlink]')\n");
            return 2;
        }
        const codexTool = requested[0];
        if (unlink) {
            return applyCodexMcpUnlink(home, opts.codexHome, env, stdout, stderr) ? 0 : 2;
        }
        const dest = codexTool.targetPath(home, xdgConfigHome);
        if (overlapsPi(dest, undefined, home)) {
            stderr.write(`ds-worker connect: refused ${codexTool.id}: path (${dest}) overlaps ~/.pi\n`);
            return 2;
        }
        // Validate MCP target & existing TOML before mutating either skill link or config.toml.
        let plan;
        try {
            plan = prepareCodexMcpInstall(home, xdgConfigHome, skillDir, opts.codexHome, opts.configPath, opts.commandPath, env);
            ensureCodexDirSafe(dirname(resolve(plan.codexConfig)));
        }
        catch (error) {
            stderr.write(`ds-worker connect: ${error instanceof Error ? error.message : String(error)}\n`);
            return 2;
        }
        const skillOk = linkTool(codexTool, dest, skillDir, skillReal, home, stdout, stderr);
        if (!skillOk)
            return 2;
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
        const prompt = opts.promptLine ?? ((label) => readInteractiveLine(label, stdin, stdout));
        const ans = await prompt("\nConnect tool(s) (e.g. 1 2, core, all, u 5 to unlink, Enter to exit): ");
        if (ans === null) {
            stderr.write("ds-worker connect: cancelled\n");
            return 130;
        }
        const tokens = ans.trim().split(/\s+/).filter(Boolean);
        if (tokens.length === 0)
            return 0;
        if (tokens[0] === "u" || tokens[0] === "unlink") {
            unlink = true;
            tokens.shift();
        }
        for (const tok of tokens) {
            if (tok === "core") {
                for (const t of CONNECT_TOOLS)
                    if (t.tier === "core")
                        addTool(t);
                continue;
            }
            if (tok === "all") {
                for (const t of CONNECT_TOOLS)
                    addTool(t);
                continue;
            }
            const num = Number.parseInt(tok, 10);
            if (Number.isInteger(num) && String(num) === tok && num >= 1 && num <= CONNECT_TOOLS.length) {
                addTool(CONNECT_TOOLS[num - 1]);
                continue;
            }
            const found = TOOL_BY_ID.get(tok);
            if (!found) {
                stderr.write(`ds-worker connect: invalid selection\n`);
                return 2;
            }
            addTool(found);
        }
        if (requested.length === 0)
            return 0;
    }
    let ok = true;
    for (const tool of requested) {
        const dest = tool.targetPath(home, xdgConfigHome);
        const done = unlink
            ? unlinkTool(tool, dest, skillReal, home, stdout, stderr)
            : linkTool(tool, dest, skillDir, skillReal, home, stdout, stderr);
        if (!done)
            ok = false;
    }
    return ok ? 0 : 2;
}
