import { CodexMcpError, tomlBasicString, formatTomlKeySegment, skipHorizontalWs, parseTomlDottedKey, parseTableHeader, scanTomlValueLine, listInlineTableTopKeys, inlineTableHasKey, } from "./connect-toml-lex.mjs";
const MANAGED_CODEX_MCP_KEYS = [
    "command",
    "args",
    "tool_timeout_sec",
    "startup_timeout_sec",
    "env_vars",
];
const MANAGED_CODEX_MCP_KEY_SET = new Set(MANAGED_CODEX_MCP_KEYS);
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
export function analyzeCodexToml(text) {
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
