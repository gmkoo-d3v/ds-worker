import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, copyFileSync, fchmodSync, fstatSync, fsyncSync, existsSync, lstatSync, mkdirSync, readSync, renameSync, unlinkSync, utimesSync, writeFileSync, writeSync, } from "node:fs";
import { dirname, join, parse, resolve, sep } from "node:path";
import { V3_ROLES, configPath as defaultConfigPath, isSecretLikeEnvName, overlapsPi, readConfigSnapshot, validateConfigDirAncestors, } from "./config.mjs";
import { IS_WIN32, absent, openNoFollowSync, resolveHome } from "./io.mjs";
const MAX_CODEX_CONFIG_BYTES = 2 * 1024 * 1024;
const CODEX_LOCK_STALE_MS = 60_000;
const MAX_CODEX_LOCK_META_BYTES = 4096;
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const BARE_KEY_RE = /^[A-Za-z0-9_-]+/;
const BASE_MCP_ENV_VARS = [
    "DS_CONFIG",
    "DS_STATE_DIR",
    "DS_ALLOW_DOTENV",
    "XDG_CONFIG_HOME",
    "XDG_STATE_HOME",
];
class CodexMcpError extends Error {
    constructor(message) {
        super(message);
        this.name = "CodexMcpError";
    }
}
function writeAllSync(fd, data) {
    let off = 0;
    while (off < data.length) {
        off += writeSync(fd, data, off, data.length - off);
    }
}
function backupFile(file, stdout, snapshot) {
    const stat = snapshot?.stat ?? lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new CodexMcpError(`refused to back up non-regular file: ${file}`);
    }
    const mode = (stat.mode & 0o777) || 0o600;
    for (;;) {
        const copy = `${file}.bak.${randomBytes(6).toString("base64url").slice(0, 6)}`;
        let fd = -1;
        try {
            if (snapshot !== undefined) {
                fd = openNoFollowSync(copy, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
                writeAllSync(fd, snapshot.bytes);
                fchmodSync(fd, mode);
                fsyncSync(fd);
                closeSync(fd);
                fd = -1;
                utimesSync(copy, stat.atime, stat.mtime);
            }
            else {
                writeFileSync(copy, "", { flag: "wx", mode: 0o600 });
                copyFileSync(file, copy);
                chmodSync(copy, mode);
                utimesSync(copy, stat.atime, stat.mtime);
            }
            stdout.write(`backed up ${file} -> ${copy}\n`);
            return;
        }
        catch (error) {
            if (fd >= 0) {
                try {
                    closeSync(fd);
                }
                catch { }
            }
            if (error.code !== "EEXIST")
                throw error;
        }
    }
}
// ---------------------------------------------------------------------------
// Surgical Zero-Dep Codex TOML Parser & Updater
// ---------------------------------------------------------------------------
function resolveCodexHome(home, codexHomeOpt, env) {
    const raw = codexHomeOpt !== undefined && codexHomeOpt !== ""
        ? codexHomeOpt
        : (env.CODEX_HOME !== undefined && env.CODEX_HOME !== "" ? env.CODEX_HOME : (home !== "" ? join(home, ".codex") : ""));
    if (raw === "") {
        throw new CodexMcpError("HOME is not set");
    }
    if (CTRL_CHAR_RE.test(raw)) {
        throw new CodexMcpError("CODEX_HOME must not contain control characters or NUL");
    }
    return resolve(raw);
}
function resolveDsConfigPath(home, xdgConfigHome, configPathOpt, env) {
    if (configPathOpt !== undefined && configPathOpt !== "")
        return configPathOpt;
    if (env.DS_CONFIG !== undefined && env.DS_CONFIG !== "")
        return env.DS_CONFIG;
    if (home !== "" || xdgConfigHome !== "") {
        return join(xdgConfigHome || join(home, ".config"), "ds-worker", "config");
    }
    return defaultConfigPath;
}
function resolveCommandPath(home, skillDir, commandPathOpt) {
    let cmd;
    if (commandPathOpt !== undefined && commandPathOpt !== "") {
        cmd = commandPathOpt;
    }
    else if (IS_WIN32) {
        const localBinCmd = join(home, ".local", "bin", "ds-worker.cmd");
        const localBin = join(home, ".local", "bin", "ds-worker");
        const skillBinCmd = join(skillDir, "bin", "ds-worker.cmd");
        cmd = existsSync(localBinCmd)
            ? localBinCmd
            : (existsSync(localBin) ? localBin : (existsSync(skillBinCmd) ? skillBinCmd : join(skillDir, "bin", "ds-worker")));
    }
    else {
        const localBin = join(home, ".local", "bin", "ds-worker");
        cmd = existsSync(localBin) ? localBin : join(skillDir, "bin", "ds-worker");
    }
    if (cmd.trim() === "" || CTRL_CHAR_RE.test(cmd)) {
        throw new CodexMcpError("command path must be non-empty and free of control characters or NUL");
    }
    return cmd;
}
function tomlBasicString(value) {
    if (CTRL_CHAR_RE.test(value)) {
        throw new CodexMcpError("TOML string value must not contain control characters or NUL");
    }
    const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `"${escaped}"`;
}
function collectMcpEnvVars(cfgPath, env) {
    const out = [];
    const seen = new Set();
    const add = (name) => {
        if (name !== "" && ENV_VAR_NAME_RE.test(name) && !isSecretLikeEnvName(name, env) && !seen.has(name)) {
            seen.add(name);
            out.push(name);
        }
    };
    for (const name of BASE_MCP_ENV_VARS)
        add(name);
    const apiKeyEnvKeys = ["DS_API_KEY_ENV", ...V3_ROLES.map((role) => `DS_${role.toUpperCase()}_API_KEY_ENV`)];
    const snapshot = readConfigSnapshot(cfgPath);
    if (snapshot.exists && snapshot.error === null) {
        for (const key of apiKeyEnvKeys) {
            const val = (snapshot.entries.get(key) ?? "").trim();
            add(val);
        }
    }
    for (const key of apiKeyEnvKeys) {
        const raw = env[key];
        if (typeof raw === "string")
            add(raw.trim());
    }
    // Forward shell-provided API key env var names (NEVER secret values).
    add("DS_API_KEY");
    for (const role of V3_ROLES) {
        const key = `DS_${role.toUpperCase()}_API_KEY`;
        if (Object.hasOwn(env, key) && typeof env[key] === "string" && env[key] !== "") {
            add(key);
        }
    }
    return out;
}
const MANAGED_CODEX_MCP_KEYS = [
    "command",
    "args",
    "tool_timeout_sec",
    "startup_timeout_sec",
    "env_vars",
];
const MANAGED_CODEX_MCP_KEY_SET = new Set(MANAGED_CODEX_MCP_KEYS);
function formatTomlKeySegment(key) {
    if (/^[A-Za-z0-9_-]+$/.test(key))
        return key;
    return tomlBasicString(key);
}
function buildManagedCodexMcpEntries(commandPath, envVars) {
    const renderedEnvVars = envVars.map((v) => tomlBasicString(v)).join(", ");
    return new Map([
        ["command", `command = ${tomlBasicString(commandPath)}`],
        ["args", 'args = ["mcp"]'],
        ["tool_timeout_sec", "tool_timeout_sec = 3600"],
        ["startup_timeout_sec", "startup_timeout_sec = 15"],
        ["env_vars", `env_vars = [${renderedEnvVars}]`],
    ]);
}
function renderCodexMcpBlock(commandPath, envVars) {
    const managed = buildManagedCodexMcpEntries(commandPath, envVars);
    return [
        "[mcp_servers.ds-worker]",
        ...MANAGED_CODEX_MCP_KEYS.map((k) => managed.get(k)),
    ];
}
function skipHorizontalWs(line, pos) {
    while (pos < line.length && (line[pos] === " " || line[pos] === "\t"))
        pos += 1;
    return pos;
}
function parseBasicQuotedSegment(line, start) {
    if (line[start] !== '"')
        return null;
    let i = start + 1;
    let out = "";
    while (i < line.length) {
        const ch = line[i];
        if (ch === '"')
            return { value: out, nextPos: i + 1 };
        if (ch === "\\") {
            if (i + 1 >= line.length)
                return null;
            const esc = line[i + 1];
            switch (esc) {
                case '"':
                    out += '"';
                    i += 2;
                    break;
                case "\\":
                    out += "\\";
                    i += 2;
                    break;
                case "b":
                    out += "\b";
                    i += 2;
                    break;
                case "f":
                    out += "\f";
                    i += 2;
                    break;
                case "n":
                    out += "\n";
                    i += 2;
                    break;
                case "r":
                    out += "\r";
                    i += 2;
                    break;
                case "t":
                    out += "\t";
                    i += 2;
                    break;
                case "u": {
                    const hex = line.slice(i + 2, i + 6);
                    if (!/^[0-9A-Fa-f]{4}$/.test(hex))
                        return null;
                    const cp = Number.parseInt(hex, 16);
                    if (cp >= 0xd800 && cp <= 0xdfff)
                        return null;
                    out += String.fromCodePoint(cp);
                    i += 6;
                    break;
                }
                case "U": {
                    const hex = line.slice(i + 2, i + 10);
                    if (!/^[0-9A-Fa-f]{8}$/.test(hex))
                        return null;
                    const cp = Number.parseInt(hex, 16);
                    if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff))
                        return null;
                    out += String.fromCodePoint(cp);
                    i += 10;
                    break;
                }
                default:
                    return null;
            }
            continue;
        }
        if (CTRL_CHAR_RE.test(ch) && ch !== "\t")
            return null;
        out += ch;
        i += 1;
    }
    return null;
}
function parseLiteralQuotedSegment(line, start) {
    if (line[start] !== "'")
        return null;
    const close = line.indexOf("'", start + 1);
    if (close < 0)
        return null;
    return { value: line.slice(start + 1, close), nextPos: close + 1 };
}
function parseTomlKeySegment(line, start) {
    const pos = skipHorizontalWs(line, start);
    if (pos >= line.length)
        return null;
    const ch = line[pos];
    if (ch === '"')
        return parseBasicQuotedSegment(line, pos);
    if (ch === "'")
        return parseLiteralQuotedSegment(line, pos);
    const m = BARE_KEY_RE.exec(line.slice(pos));
    if (!m)
        return null;
    return { value: m[0], nextPos: pos + m[0].length };
}
function parseTomlDottedKey(line, start) {
    const first = parseTomlKeySegment(line, start);
    if (!first)
        return null;
    const keys = [first.value];
    let pos = skipHorizontalWs(line, first.nextPos);
    while (pos < line.length && line[pos] === ".") {
        const seg = parseTomlKeySegment(line, pos + 1);
        if (!seg)
            return null;
        keys.push(seg.value);
        pos = skipHorizontalWs(line, seg.nextPos);
    }
    return { keys, nextPos: pos };
}
function parseTableHeader(line) {
    const start = skipHorizontalWs(line, 0);
    if (line[start] !== "[")
        return null;
    const isArray = line[start + 1] === "[";
    const parsed = parseTomlDottedKey(line, start + (isArray ? 2 : 1));
    if (!parsed)
        return null;
    let pos = skipHorizontalWs(line, parsed.nextPos);
    if (isArray) {
        if (line[pos] !== "]" || line[pos + 1] !== "]")
            return null;
        pos += 2;
    }
    else {
        if (line[pos] !== "]")
            return null;
        pos += 1;
    }
    pos = skipHorizontalWs(line, pos);
    if (pos < line.length && line[pos] !== "#")
        return null;
    return { isArray, path: parsed.keys };
}
function scanTomlValueLine(line, startPos, state) {
    let i = startPos;
    while (i < line.length) {
        if (state.multilineString === '"""') {
            const ch = line[i];
            if (ch === "\\") {
                i += i + 1 < line.length ? 2 : 1;
                continue;
            }
            if (ch === '"') {
                let run = 1;
                while (i + run < line.length && line[i + run] === '"')
                    run += 1;
                if (run >= 6) {
                    throw new CodexMcpError("malformed TOML multi-line basic string");
                }
                if (run >= 3) {
                    state.multilineString = null;
                }
                i += run;
                continue;
            }
            i += 1;
            continue;
        }
        if (state.multilineString === "'''") {
            if (line[i] === "'") {
                let run = 1;
                while (i + run < line.length && line[i + run] === "'")
                    run += 1;
                if (run >= 6) {
                    throw new CodexMcpError("malformed TOML multi-line literal string");
                }
                if (run >= 3) {
                    state.multilineString = null;
                }
                i += run;
                continue;
            }
            i += 1;
            continue;
        }
        const ch = line[i];
        if (ch === "#")
            return;
        if (ch === '"') {
            if (line.startsWith('"""', i)) {
                state.multilineString = '"""';
                i += 3;
                continue;
            }
            i += 1;
            let closed = false;
            while (i < line.length) {
                const c = line[i];
                if (c === "\\") {
                    i += i + 1 < line.length ? 2 : 1;
                    continue;
                }
                if (c === '"') {
                    i += 1;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if (!closed) {
                throw new CodexMcpError("unterminated TOML basic string");
            }
            continue;
        }
        if (ch === "'") {
            if (line.startsWith("'''", i)) {
                state.multilineString = "'''";
                i += 3;
                continue;
            }
            const close = line.indexOf("'", i + 1);
            if (close < 0) {
                throw new CodexMcpError("unterminated TOML literal string");
            }
            i = close + 1;
            continue;
        }
        if (ch === "[") {
            state.bracketDepth += 1;
            i += 1;
            continue;
        }
        if (ch === "]") {
            if (state.bracketDepth === 0) {
                throw new CodexMcpError("unexpected ']' in TOML value");
            }
            state.bracketDepth -= 1;
            i += 1;
            continue;
        }
        if (ch === "{") {
            state.braceDepth += 1;
            i += 1;
            continue;
        }
        if (ch === "}") {
            if (state.braceDepth === 0) {
                throw new CodexMcpError("unexpected '}' in TOML value");
            }
            state.braceDepth -= 1;
            i += 1;
            continue;
        }
        i += 1;
    }
}
function listInlineTableTopKeys(rawValue) {
    const trimmed = rawValue.trim();
    if (!trimmed.startsWith("{"))
        return null;
    const keys = [];
    let i = 1;
    const skipWsAndComments = () => {
        while (i < trimmed.length) {
            const ch = trimmed[i];
            if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
                i += 1;
                continue;
            }
            if (ch === "#") {
                while (i < trimmed.length && trimmed[i] !== "\n")
                    i += 1;
                continue;
            }
            break;
        }
    };
    skipWsAndComments();
    while (i < trimmed.length && trimmed[i] !== "}") {
        const parsed = parseTomlDottedKey(trimmed, i);
        if (!parsed)
            return null;
        keys.push(parsed.keys[0]);
        i = parsed.nextPos;
        skipWsAndComments();
        if (trimmed[i] !== "=")
            return null;
        i += 1;
        // Advance past this entry's value at depth 0 until ',' or '}'.
        let bracket = 0;
        let brace = 0;
        while (i < trimmed.length) {
            const ch = trimmed[i];
            if (ch === '"') {
                if (trimmed.startsWith('"""', i)) {
                    i += 3;
                    while (i < trimmed.length) {
                        if (trimmed[i] === "\\") {
                            i += i + 1 < trimmed.length ? 2 : 1;
                            continue;
                        }
                        if (trimmed[i] === '"') {
                            let run = 1;
                            while (i + run < trimmed.length && trimmed[i + run] === '"')
                                run += 1;
                            if (run >= 6) {
                                throw new CodexMcpError("malformed TOML multi-line basic string");
                            }
                            i += run;
                            if (run >= 3)
                                break;
                            continue;
                        }
                        i += 1;
                    }
                    continue;
                }
                i += 1;
                while (i < trimmed.length) {
                    if (trimmed[i] === "\\") {
                        i += i + 1 < trimmed.length ? 2 : 1;
                        continue;
                    }
                    if (trimmed[i] === '"') {
                        i += 1;
                        break;
                    }
                    i += 1;
                }
                continue;
            }
            if (ch === "'") {
                if (trimmed.startsWith("'''", i)) {
                    i += 3;
                    while (i < trimmed.length) {
                        if (trimmed[i] === "'") {
                            let run = 1;
                            while (i + run < trimmed.length && trimmed[i + run] === "'")
                                run += 1;
                            if (run >= 6) {
                                throw new CodexMcpError("malformed TOML multi-line literal string");
                            }
                            i += run;
                            if (run >= 3)
                                break;
                            continue;
                        }
                        i += 1;
                    }
                    continue;
                }
                const close = trimmed.indexOf("'", i + 1);
                i = close < 0 ? trimmed.length : close + 1;
                continue;
            }
            if (ch === "#") {
                while (i < trimmed.length && trimmed[i] !== "\n")
                    i += 1;
                continue;
            }
            if (ch === "[")
                bracket += 1;
            else if (ch === "]")
                bracket = Math.max(0, bracket - 1);
            else if (ch === "{")
                brace += 1;
            else if (ch === "}") {
                if (brace === 0 && bracket === 0)
                    break;
                brace = Math.max(0, brace - 1);
            }
            else if (ch === "," && brace === 0 && bracket === 0) {
                i += 1;
                break;
            }
            i += 1;
        }
        skipWsAndComments();
    }
    return keys;
}
function inlineTableHasKey(rawValue, targetKey) {
    const keys = listInlineTableTopKeys(rawValue);
    return keys !== null && keys.includes(targetKey);
}
function analyzeCodexToml(text) {
    const hasBom = text.startsWith("\uFEFF");
    const cleanText = hasBom ? text.slice(1) : text;
    const eol = cleanText.includes("\r\n") ? "\r\n" : "\n";
    const lines = cleanText.length === 0 ? [] : cleanText.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === "")
        lines.pop();
    const state = { multilineString: null, bracketDepth: 0, braceDepth: 0 };
    let currentSection = 0;
    let currentTablePath = [];
    let currentTable = null;
    let activeKv = null;
    let activeKvLines = [];
    const exactTables = [];
    const exactTableEntries = [];
    const subTables = [];
    const arrayTargetTables = [];
    const mcpServersTables = [];
    const dottedEntries = [];
    const dottedSubEntries = [];
    const mcpServersInlineEntries = [];
    const finalizeKv = () => {
        if (activeKv === null)
            return;
        activeKv.rawValue = activeKvLines.join("\n");
        const fp = activeKv.fullPath;
        const insideExactTable = currentTable !== null
            && !currentTable.isArray
            && currentTable.path.length === 2
            && currentTable.path[0] === "mcp_servers"
            && currentTable.path[1] === "ds-worker";
        if (fp.length === 1 && fp[0] === "mcp_servers") {
            mcpServersInlineEntries.push(activeKv);
        }
        else if (fp.length >= 2 && fp[0] === "mcp_servers" && fp[1] === "ds-worker") {
            if (fp.length > 3
                || (fp.length === 3 && (fp[2] === "env" || activeKv.rawValue.trim().startsWith("{")))) {
                dottedSubEntries.push(activeKv);
            }
            else if (fp.length === 2 && inlineTableHasKey(activeKv.rawValue, "env")) {
                dottedSubEntries.push({ ...activeKv, fullPath: ["mcp_servers", "ds-worker", "env"] });
            }
            else if (insideExactTable) {
                exactTableEntries.push(activeKv);
            }
            else {
                dottedEntries.push(activeKv);
            }
        }
        activeKv = null;
        activeKvLines = [];
    };
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (state.multilineString !== null || state.bracketDepth > 0 || state.braceDepth > 0) {
            if (activeKv !== null) {
                activeKv.endLine = i;
                activeKvLines.push(line);
                if (currentTable !== null)
                    currentTable.lastContentLine = i;
            }
            scanTomlValueLine(line, 0, state);
            if (state.multilineString === null && state.bracketDepth === 0 && state.braceDepth === 0) {
                finalizeKv();
            }
            continue;
        }
        const pos = skipHorizontalWs(line, 0);
        if (pos >= line.length || line[pos] === "#")
            continue;
        if (line[pos] === "[") {
            const header = parseTableHeader(line);
            if (!header) {
                throw new CodexMcpError(`invalid TOML table header on line ${i + 1}`);
            }
            currentSection += 1;
            currentTablePath = header.path;
            currentTable = {
                sectionIndex: currentSection,
                headerLine: i,
                lastContentLine: i,
                isArray: header.isArray,
                path: header.path,
            };
            if (header.path.length === 1 && header.path[0] === "mcp_servers") {
                mcpServersTables.push(currentTable);
            }
            else if (header.path.length >= 2 && header.path[0] === "mcp_servers" && header.path[1] === "ds-worker") {
                if (header.path.length > 2) {
                    subTables.push(currentTable);
                }
                else if (header.isArray) {
                    arrayTargetTables.push(currentTable);
                }
                else {
                    exactTables.push(currentTable);
                }
            }
            continue;
        }
        const parsedKey = parseTomlDottedKey(line, pos);
        if (!parsedKey) {
            throw new CodexMcpError(`invalid TOML statement on line ${i + 1}`);
        }
        const eqPos = skipHorizontalWs(line, parsedKey.nextPos);
        if (line[eqPos] !== "=") {
            throw new CodexMcpError(`expected '=' in TOML assignment on line ${i + 1}`);
        }
        const afterEq = eqPos + 1;
        activeKv = {
            sectionIndex: currentSection,
            startLine: i,
            endLine: i,
            keyPath: parsedKey.keys,
            fullPath: [...currentTablePath, ...parsedKey.keys],
            rawValue: "",
        };
        activeKvLines = [line.slice(afterEq)];
        if (currentTable !== null)
            currentTable.lastContentLine = i;
        scanTomlValueLine(line, afterEq, state);
        if (state.multilineString === null && state.bracketDepth === 0 && state.braceDepth === 0) {
            finalizeKv();
        }
    }
    if (state.multilineString !== null || state.bracketDepth > 0 || state.braceDepth > 0) {
        throw new CodexMcpError("unterminated TOML multi-line value in config.toml");
    }
    finalizeKv();
    // Ambiguity & duplicate detection — refuse without touching file.
    if (arrayTargetTables.length > 0) {
        throw new CodexMcpError("ambiguous [[mcp_servers.ds-worker]] array table in config.toml");
    }
    if (subTables.length > 0) {
        const subName = subTables[0].path.join(".");
        throw new CodexMcpError(`unmanaged sub-table [${subName}] in config.toml; edit manually`);
    }
    if (dottedSubEntries.length > 0) {
        const subName = dottedSubEntries[0].fullPath.join(".");
        throw new CodexMcpError(`unmanaged nested key '${subName}' in config.toml; edit manually`);
    }
    for (const entry of mcpServersInlineEntries) {
        if (inlineTableHasKey(entry.rawValue, "ds-worker")) {
            throw new CodexMcpError("ambiguous inline mcp_servers table containing 'ds-worker' in config.toml; edit manually");
        }
    }
    if (exactTables.length > 1) {
        throw new CodexMcpError("duplicate [mcp_servers.ds-worker] definitions in config.toml");
    }
    if (exactTables.length > 0 && dottedEntries.length > 0) {
        throw new CodexMcpError("ambiguous config.toml: mixed [mcp_servers.ds-worker] table and dotted ds-worker keys");
    }
    const hasInlineMcpServers = mcpServersInlineEntries.length > 0;
    const hasArrayMcpServers = mcpServersTables.some((t) => t.isArray);
    if (dottedEntries.length > 0) {
        if (hasArrayMcpServers) {
            throw new CodexMcpError("ambiguous config.toml: [[mcp_servers]] array table with dotted ds-worker keys");
        }
        if (mcpServersTables.length > 1) {
            throw new CodexMcpError("ambiguous config.toml: duplicate [mcp_servers] tables with dotted ds-worker keys");
        }
        const sectionIds = new Set(dottedEntries.map((e) => e.sectionIndex));
        if (sectionIds.size > 1) {
            throw new CodexMcpError("ambiguous config.toml: ds-worker MCP dotted keys span multiple sections");
        }
        const leafSeen = new Set();
        let hasInlineWhole = false;
        let hasLeafKey = false;
        for (const entry of dottedEntries) {
            if (entry.fullPath.length === 2) {
                if (hasInlineWhole) {
                    throw new CodexMcpError("duplicate mcp_servers.ds-worker definitions in config.toml");
                }
                hasInlineWhole = true;
            }
            else {
                hasLeafKey = true;
                const leaf = entry.fullPath.slice(2).join(".");
                if (leafSeen.has(leaf)) {
                    throw new CodexMcpError(`duplicate mcp_servers.ds-worker.${leaf} key in config.toml`);
                }
                leafSeen.add(leaf);
            }
        }
        if (hasInlineWhole && hasLeafKey) {
            throw new CodexMcpError("ambiguous config.toml: mixed mcp_servers.ds-worker inline table and dotted keys");
        }
    }
    if (exactTables.length === 1) {
        const exactLeafSeen = new Set();
        for (const entry of exactTableEntries) {
            const leaf = entry.fullPath[2] ?? "";
            if (leaf !== "" && exactLeafSeen.has(leaf)) {
                throw new CodexMcpError(`duplicate key '${leaf}' in [mcp_servers.ds-worker] in config.toml`);
            }
            if (leaf !== "")
                exactLeafSeen.add(leaf);
        }
    }
    return { lines, eol, hasBom, exactTables, exactTableEntries, dottedEntries, hasInlineMcpServers, hasArrayMcpServers };
}
function spliceRemoveRanges(lines, ranges) {
    if (ranges.length === 0)
        return [...lines];
    const removed = new Array(lines.length).fill(false);
    for (const r of ranges) {
        for (let i = r.start; i <= r.end; i += 1)
            removed[i] = true;
    }
    const out = [];
    let justRemoved = false;
    for (let i = 0; i < lines.length; i += 1) {
        if (removed[i]) {
            justRemoved = true;
            continue;
        }
        if (justRemoved && lines[i].trim() === "" && (out.length === 0 || out[out.length - 1].trim() === "")) {
            continue;
        }
        justRemoved = false;
        out.push(lines[i]);
    }
    if (justRemoved) {
        while (out.length > 0 && out[out.length - 1].trim() === "")
            out.pop();
    }
    return out;
}
function serializeTomlLines(lines, eol, hasBom) {
    const prefix = hasBom ? "\uFEFF" : "";
    if (lines.length === 0)
        return prefix;
    return `${prefix}${lines.join(eol)}${eol}`;
}
function appendSectionLines(baseLines, sectionLines) {
    const out = [...baseLines];
    while (out.length > 0 && out[out.length - 1].trim() === "")
        out.pop();
    if (out.length > 0)
        out.push("");
    out.push(...sectionLines);
    return out;
}
export function updateCodexMcpToml(existingText, action) {
    const analysis = analyzeCodexToml(existingText);
    const existed = analysis.exactTables.length > 0 || analysis.dottedEntries.length > 0;
    if (action.mode === "remove") {
        if (!existed) {
            return { text: existingText, changed: false, existed: false };
        }
        const ranges = analysis.exactTables.length > 0
            ? [{ start: analysis.exactTables[0].headerLine, end: analysis.exactTables[0].lastContentLine }]
            : analysis.dottedEntries.map((e) => ({ start: e.startLine, end: e.endLine }));
        const nextLines = spliceRemoveRanges(analysis.lines, ranges);
        const nextText = serializeTomlLines(nextLines, analysis.eol, analysis.hasBom);
        return { text: nextText, changed: nextText !== existingText, existed: true };
    }
    if (analysis.hasInlineMcpServers) {
        throw new CodexMcpError("cannot configure [mcp_servers.ds-worker]: config.toml defines 'mcp_servers' as an inline value; convert it to [mcp_servers] tables or edit manually");
    }
    if (analysis.hasArrayMcpServers) {
        throw new CodexMcpError("cannot configure [mcp_servers.ds-worker]: config.toml defines [[mcp_servers]] as an array table");
    }
    const managed = buildManagedCodexMcpEntries(action.commandPath, action.envVars);
    const block = renderCodexMcpBlock(action.commandPath, action.envVars);
    let nextLines;
    if (analysis.exactTables.length === 1) {
        const tbl = analysis.exactTables[0];
        const entryByStartLine = new Map();
        for (const entry of analysis.exactTableEntries) {
            entryByStartLine.set(entry.startLine, entry);
        }
        const updatedTableLines = ["[mcp_servers.ds-worker]"];
        const seenManaged = new Set();
        for (let i = tbl.headerLine + 1; i <= tbl.lastContentLine; i += 1) {
            const entry = entryByStartLine.get(i);
            if (entry !== undefined) {
                const leafKey = entry.fullPath[2] ?? "";
                if (MANAGED_CODEX_MCP_KEY_SET.has(leafKey)) {
                    updatedTableLines.push(managed.get(leafKey));
                    seenManaged.add(leafKey);
                }
                else {
                    for (let j = entry.startLine; j <= entry.endLine; j += 1) {
                        updatedTableLines.push(analysis.lines[j]);
                    }
                }
                i = entry.endLine;
            }
            else {
                updatedTableLines.push(analysis.lines[i]);
            }
        }
        for (const key of MANAGED_CODEX_MCP_KEYS) {
            if (!seenManaged.has(key)) {
                updatedTableLines.push(managed.get(key));
            }
        }
        nextLines = [
            ...analysis.lines.slice(0, tbl.headerLine),
            ...updatedTableLines,
            ...analysis.lines.slice(tbl.lastContentLine + 1),
        ];
    }
    else if (analysis.dottedEntries.length > 0) {
        const preservedUserLines = [];
        for (const entry of analysis.dottedEntries) {
            if (entry.fullPath.length === 2) {
                const inlineKeys = listInlineTableTopKeys(entry.rawValue);
                const unmanaged = inlineKeys?.filter((k) => !MANAGED_CODEX_MCP_KEY_SET.has(k)) ?? [];
                if (unmanaged.length > 0) {
                    throw new CodexMcpError(`unmanaged key '${unmanaged[0]}' in inline mcp_servers.ds-worker table in config.toml; edit manually`);
                }
            }
            else if (entry.fullPath.length === 3) {
                const leafKey = entry.fullPath[2];
                if (!MANAGED_CODEX_MCP_KEY_SET.has(leafKey)) {
                    const valLines = entry.rawValue.split("\n");
                    preservedUserLines.push(`${formatTomlKeySegment(leafKey)} =${valLines[0] ?? ""}`);
                    for (let j = 1; j < valLines.length; j += 1) {
                        preservedUserLines.push(valLines[j]);
                    }
                }
            }
        }
        const ranges = analysis.dottedEntries.map((e) => ({ start: e.startLine, end: e.endLine }));
        const stripped = spliceRemoveRanges(analysis.lines, ranges);
        nextLines = appendSectionLines(stripped, [...block, ...preservedUserLines]);
    }
    else {
        nextLines = appendSectionLines(analysis.lines, block);
    }
    const nextText = serializeTomlLines(nextLines, analysis.eol, analysis.hasBom);
    return { text: nextText, changed: nextText !== existingText, existed };
}
function sameCodexSnapshot(a, b) {
    if (!a.exists && !b.exists)
        return true;
    if (!a.exists || !b.exists)
        return false;
    return a.stat.dev === b.stat.dev
        && a.stat.ino === b.stat.ino
        && a.stat.size === b.stat.size
        && a.stat.mtimeMs === b.stat.mtimeMs
        && a.stat.ctimeMs === b.stat.ctimeMs
        && a.sha256 === b.sha256;
}
function isPidDead(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return false;
    }
    catch (error) {
        return error?.code === "ESRCH";
    }
}
function parseCodexLockPid(raw) {
    const trimmed = raw.trim();
    if (trimmed === "")
        return null;
    if (trimmed.startsWith("{")) {
        try {
            const parsed = JSON.parse(trimmed);
            const pid = typeof parsed.pid === "number" ? parsed.pid : NaN;
            if (Number.isSafeInteger(pid) && pid > 0)
                return pid;
        }
        catch {
            return null;
        }
        return null;
    }
    const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? "";
    if (/^\d+$/.test(firstLine)) {
        const pid = Number(firstLine);
        if (Number.isSafeInteger(pid) && pid > 0)
            return pid;
    }
    return null;
}
function readSmallCodexLockFile(file, expectedDev, expectedIno) {
    let fd = -1;
    try {
        fd = openNoFollowSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
        const st = fstatSync(fd);
        if (!st.isFile() || st.dev !== expectedDev || st.ino !== expectedIno)
            return null;
        const buf = Buffer.alloc(MAX_CODEX_LOCK_META_BYTES);
        const n = readSync(fd, buf, 0, buf.length, 0);
        return buf.subarray(0, n).toString("utf8");
    }
    catch {
        return null;
    }
    finally {
        if (fd >= 0) {
            try {
                closeSync(fd);
            }
            catch { }
        }
    }
}
function tryRecoverStaleCodexLock(lockPath, dir) {
    let st;
    try {
        st = lstatSync(lockPath, { throwIfNoEntry: false });
    }
    catch {
        return false;
    }
    if (st === undefined)
        return true;
    if (st.isSymbolicLink() || !st.isFile())
        return false;
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== uid)
        return false;
    const raw = readSmallCodexLockFile(lockPath, st.dev, st.ino);
    const ownerPid = raw !== null ? parseCodexLockPid(raw) : null;
    const stale = ownerPid !== null
        ? isPidDead(ownerPid)
        : (Date.now() - st.mtimeMs >= CODEX_LOCK_STALE_MS);
    if (!stale)
        return false;
    // Re-verify inode right before atomic rename-aside so we do not displace a brand-new live lock.
    let cur;
    try {
        cur = lstatSync(lockPath, { throwIfNoEntry: false });
    }
    catch {
        return false;
    }
    if (cur === undefined)
        return true;
    if (cur.isSymbolicLink() || !cur.isFile() || cur.dev !== st.dev || cur.ino !== st.ino)
        return false;
    const staleAside = join(dir, `.config.toml.lock.stale-${process.pid.toString(36)}-${randomBytes(6).toString("hex")}`);
    try {
        renameSync(lockPath, staleAside);
    }
    catch (error) {
        return absent(error);
    }
    try {
        unlinkSync(staleAside);
    }
    catch { }
    return true;
}
function withCodexConfigLock(codexConfig, fn) {
    const absConfig = resolve(codexConfig);
    const dir = dirname(absConfig);
    const lockPath = `${absConfig}.lock`;
    let lockFd = -1;
    let lockStat = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            lockFd = openNoFollowSync(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
            break;
        }
        catch (error) {
            const code = error?.code;
            if (code === "ELOOP") {
                throw new CodexMcpError(`refused codex mcp: lock file must not be a symlink (${lockPath})`);
            }
            if (code === "EEXIST") {
                if (attempt === 0 && tryRecoverStaleCodexLock(lockPath, dir)) {
                    continue;
                }
                throw new CodexMcpError(`concurrent Codex config update or leftover lock at ${lockPath}; aborting write`);
            }
            throw new CodexMcpError(`cannot acquire lock ${lockPath}: ${code ?? (error instanceof Error ? error.message : String(error))}`);
        }
    }
    if (lockFd < 0) {
        throw new CodexMcpError(`concurrent Codex config update or leftover lock at ${lockPath}; aborting write`);
    }
    try {
        lockStat = fstatSync(lockFd);
        const meta = Buffer.from(JSON.stringify({ pid: process.pid, createdAtMs: Date.now() }) + "\n", "utf8");
        writeAllSync(lockFd, meta);
        fchmodSync(lockFd, 0o600);
        try {
            fsyncSync(lockFd);
        }
        catch { }
        closeSync(lockFd);
        lockFd = -1;
    }
    catch (error) {
        if (lockFd >= 0) {
            try {
                closeSync(lockFd);
            }
            catch { }
            lockFd = -1;
        }
        if (lockStat !== null) {
            try {
                const cur = lstatSync(lockPath, { throwIfNoEntry: false });
                if (cur !== undefined && !cur.isSymbolicLink() && cur.isFile() && cur.dev === lockStat.dev && cur.ino === lockStat.ino) {
                    unlinkSync(lockPath);
                }
            }
            catch { }
        }
        else {
            try {
                unlinkSync(lockPath);
            }
            catch { }
        }
        throw error;
    }
    try {
        return fn();
    }
    finally {
        try {
            const cur = lstatSync(lockPath, { throwIfNoEntry: false });
            if (cur !== undefined && !cur.isSymbolicLink() && cur.isFile() && cur.dev === lockStat.dev && cur.ino === lockStat.ino) {
                unlinkSync(lockPath);
            }
        }
        catch { }
    }
}
function checkCodexPathSafety(codexHome, codexConfig, home) {
    if (overlapsPi(codexHome, undefined, home) || overlapsPi(codexConfig, undefined, home)) {
        throw new CodexMcpError(`refused codex mcp: path (${codexConfig}) overlaps ~/.pi`);
    }
    const parentErr = validateConfigDirAncestors(dirname(resolve(codexConfig)), { allowMissing: true });
    if (parentErr !== null) {
        throw new CodexMcpError(`refused codex mcp: ${parentErr} (${dirname(resolve(codexConfig))})`);
    }
}
function readCodexConfigNoFollow(codexConfig) {
    const ls = lstatSync(codexConfig, { throwIfNoEntry: false });
    if (ls !== undefined) {
        if (ls.isSymbolicLink()) {
            throw new CodexMcpError(`refused codex mcp: config file must not be a symlink (${codexConfig})`);
        }
        if (!ls.isFile()) {
            throw new CodexMcpError(`refused codex mcp: config path is not a regular file (${codexConfig})`);
        }
    }
    let fd;
    try {
        fd = openNoFollowSync(codexConfig, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    }
    catch (error) {
        if (absent(error)) {
            return { exists: false, bytes: Buffer.alloc(0), text: "", stat: null, sha256: "" };
        }
        const code = error?.code;
        if (code === "ELOOP") {
            throw new CodexMcpError(`refused codex mcp: config file must not be a symlink (${codexConfig})`);
        }
        throw new CodexMcpError(`cannot open ${codexConfig}: ${code ?? (error instanceof Error ? error.message : String(error))}`);
    }
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) {
            throw new CodexMcpError(`refused codex mcp: config path is not a regular file (${codexConfig})`);
        }
        const parts = [];
        const chunk = Buffer.alloc(64 * 1024);
        let total = 0;
        const limit = MAX_CODEX_CONFIG_BYTES + 1;
        while (total < limit) {
            const n = readSync(fd, chunk, 0, Math.min(chunk.length, limit - total), null);
            if (n === 0)
                break;
            parts.push(Buffer.from(chunk.subarray(0, n)));
            total += n;
        }
        if (total > MAX_CODEX_CONFIG_BYTES) {
            throw new CodexMcpError(`refused codex mcp: ${codexConfig} exceeds 2 MiB limit`);
        }
        const bytes = Buffer.concat(parts);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        return { exists: true, bytes, text: bytes.toString("utf8"), stat, sha256 };
    }
    finally {
        closeSync(fd);
    }
}
export function ensureCodexDirSafe(dir) {
    const absDir = resolve(dir);
    const preErr = validateConfigDirAncestors(absDir, { allowMissing: true });
    if (preErr !== null) {
        throw new CodexMcpError(`refused codex mcp: ${preErr} (${absDir})`);
    }
    const root = parse(absDir).root || sep;
    const rest = absDir.slice(root.length);
    const segs = rest.split(IS_WIN32 ? /[\\/]/ : "/").filter(Boolean);
    let cur = root;
    for (const seg of segs) {
        const next = cur === root ? `${root}${seg}` : `${cur}${sep}${seg}`;
        try {
            const st = lstatSync(next);
            if (st.isSymbolicLink()) {
                cur = next;
                continue;
            }
            if (!st.isDirectory()) {
                throw new CodexMcpError(`refused codex mcp: parent path is not a directory (${next})`);
            }
        }
        catch (error) {
            if (error instanceof CodexMcpError)
                throw error;
            if (!absent(error))
                throw error;
            mkdirSync(next, { mode: 0o700 });
            if (!IS_WIN32) {
                try {
                    const createdSt = lstatSync(next);
                    if (!createdSt.isSymbolicLink() && createdSt.isDirectory()) {
                        chmodSync(next, 0o700);
                    }
                }
                catch { }
            }
        }
        cur = next;
    }
    const postErr = validateConfigDirAncestors(absDir, { allowMissing: false });
    if (postErr !== null) {
        throw new CodexMcpError(`refused codex mcp: ${postErr} (${absDir})`);
    }
}
function fsyncDirectory(dir) {
    if (IS_WIN32)
        return;
    let fd = -1;
    try {
        fd = openNoFollowSync(dir, constants.O_RDONLY);
        fsyncSync(fd);
    }
    catch {
    }
    finally {
        if (fd >= 0)
            closeSync(fd);
    }
}
function writeCodexConfigAtomic(codexConfig, nextText, mode, expected) {
    const dir = dirname(resolve(codexConfig));
    const data = Buffer.from(nextText, "utf8");
    if (data.length > MAX_CODEX_CONFIG_BYTES) {
        throw new CodexMcpError(`refused codex mcp: resulting ${codexConfig} exceeds 2 MiB limit`);
    }
    let tmpPath = "";
    let fd = -1;
    for (let attempt = 0; attempt < 16; attempt += 1) {
        tmpPath = join(dir, `.config.toml.tmp-${process.pid.toString(36)}-${randomBytes(6).toString("hex")}`);
        try {
            fd = openNoFollowSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
            break;
        }
        catch (error) {
            if (error?.code !== "EEXIST")
                throw error;
        }
    }
    if (fd < 0) {
        throw new CodexMcpError("failed to create unique temporary file for Codex config");
    }
    try {
        writeAllSync(fd, data);
        fchmodSync(fd, mode);
        fsyncSync(fd);
        closeSync(fd);
        fd = -1;
        const latest = readCodexConfigNoFollow(codexConfig);
        if (!sameCodexSnapshot(latest, expected)) {
            throw new CodexMcpError(`refused codex mcp: ${codexConfig} was modified concurrently; aborting write`);
        }
        renameSync(tmpPath, codexConfig);
        tmpPath = "";
        fsyncDirectory(dir);
    }
    finally {
        if (fd >= 0) {
            try {
                closeSync(fd);
            }
            catch { }
        }
        if (tmpPath !== "") {
            try {
                unlinkSync(tmpPath);
            }
            catch { }
        }
    }
}
export function getCodexMcpStatus(opts = {}) {
    const env = opts.env ?? process.env;
    const home = opts.home ?? resolveHome(env);
    let codexHome;
    try {
        codexHome = resolveCodexHome(home, opts.codexHome, env);
    }
    catch (error) {
        return { state: "error", path: "", reason: error instanceof Error ? error.message : String(error) };
    }
    const codexConfig = join(codexHome, "config.toml");
    try {
        checkCodexPathSafety(codexHome, codexConfig, home);
        const snap = readCodexConfigNoFollow(codexConfig);
        if (!snap.exists) {
            return { state: "not configured", path: codexConfig };
        }
        const analysis = analyzeCodexToml(snap.text);
        const configured = analysis.exactTables.length > 0 || analysis.dottedEntries.length > 0;
        return { state: configured ? "configured" : "not configured", path: codexConfig };
    }
    catch (error) {
        return {
            state: "error",
            path: codexConfig,
            reason: error instanceof Error ? error.message : String(error),
        };
    }
}
export function prepareCodexMcpInstall(home, xdgConfigHome, skillDir, codexHomeOpt, configPathOpt, commandPathOpt, env) {
    const codexHome = resolveCodexHome(home, codexHomeOpt, env);
    const codexConfig = join(codexHome, "config.toml");
    checkCodexPathSafety(codexHome, codexConfig, home);
    const commandPath = resolveCommandPath(home, skillDir, commandPathOpt);
    const cfgPath = resolveDsConfigPath(home, xdgConfigHome, configPathOpt, env);
    if (overlapsPi(cfgPath, undefined, home)
        || (env.DS_CONFIG !== undefined && env.DS_CONFIG !== "" && overlapsPi(env.DS_CONFIG, undefined, home))) {
        throw new CodexMcpError(`refused codex mcp: DS_CONFIG path (${cfgPath}) overlaps ~/.pi`);
    }
    const envVars = collectMcpEnvVars(cfgPath, env);
    const existing = readCodexConfigNoFollow(codexConfig);
    const updated = updateCodexMcpToml(existing.text, { mode: "upsert", commandPath, envVars });
    return { codexConfig, existing, nextText: updated.text, changed: updated.changed };
}
export function commitCodexMcpInstall(plan, stdout, stderr) {
    try {
        const { codexConfig, existing, nextText, changed } = plan;
        if (existing.exists && !changed) {
            stdout.write(`ok     codex mcp already configured -> ${codexConfig}\n`);
            return true;
        }
        ensureCodexDirSafe(dirname(resolve(codexConfig)));
        const mode = existing.exists ? ((existing.stat.mode & 0o777) || 0o600) : 0o600;
        withCodexConfigLock(codexConfig, () => {
            const current = readCodexConfigNoFollow(codexConfig);
            if (!sameCodexSnapshot(current, existing)) {
                throw new CodexMcpError(`refused codex mcp: ${codexConfig} was modified concurrently; aborting write`);
            }
            if (existing.exists) {
                backupFile(codexConfig, stdout, { bytes: existing.bytes, stat: existing.stat });
            }
            writeCodexConfigAtomic(codexConfig, nextText, mode, existing);
        });
        if (existing.exists) {
            stdout.write(`updated codex mcp ${codexConfig}\n`);
        }
        else {
            stdout.write(`configured codex mcp ${codexConfig}\n`);
        }
        return true;
    }
    catch (error) {
        stderr.write(`ds-worker connect: ${error instanceof Error ? error.message : String(error)}\n`);
        return false;
    }
}
export function applyCodexMcpUnlink(home, codexHomeOpt, env, stdout, stderr) {
    try {
        const codexHome = resolveCodexHome(home, codexHomeOpt, env);
        const codexConfig = join(codexHome, "config.toml");
        checkCodexPathSafety(codexHome, codexConfig, home);
        const existing = readCodexConfigNoFollow(codexConfig);
        if (!existing.exists) {
            stdout.write(`skip   codex mcp not configured (${codexConfig})\n`);
            return true;
        }
        const updated = updateCodexMcpToml(existing.text, { mode: "remove" });
        if (!updated.existed) {
            stdout.write(`skip   codex mcp not configured (${codexConfig})\n`);
            return true;
        }
        const mode = (existing.stat.mode & 0o777) || 0o600;
        withCodexConfigLock(codexConfig, () => {
            const current = readCodexConfigNoFollow(codexConfig);
            if (!sameCodexSnapshot(current, existing)) {
                throw new CodexMcpError(`refused codex mcp: ${codexConfig} was modified concurrently; aborting write`);
            }
            backupFile(codexConfig, stdout, { bytes: existing.bytes, stat: existing.stat });
            writeCodexConfigAtomic(codexConfig, updated.text, mode, existing);
        });
        stdout.write(`removed codex mcp ${codexConfig}\n`);
        return true;
    }
    catch (error) {
        stderr.write(`ds-worker connect: ${error instanceof Error ? error.message : String(error)}\n`);
        return false;
    }
}
