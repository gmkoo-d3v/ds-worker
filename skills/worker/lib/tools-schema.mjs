export const TOOL_NAMES_READER = ["read", "grep", "glob", "list"];
export const TOOL_NAMES_WORKER = ["read", "grep", "glob", "list", "edit", "write", "bash"];
export const MAX_TOOL_OUTPUT_BYTES = 32 * 1024;
export const MAX_WRITE_BYTES = 4 * 1024 * 1024;
export const MAX_HANDS_REQ_BYTES = 52 * 1024 * 1024;
export function allowedToolsForRole(role) {
    if (role === "worker")
        return TOOL_NAMES_WORKER;
    if (role === "explorer" || role === "reviewer")
        return TOOL_NAMES_READER;
    return [];
}
export function getToolDefinitions(role) {
    const allowed = new Set(allowedToolsForRole(role));
    if (allowed.size === 0)
        return [];
    const all = [
        {
            type: "function",
            function: {
                name: "read",
                description: "Read a UTF-8 text file with optional 1-indexed offset and line limit.",
                parameters: {
                    type: "object",
                    properties: {
                        path: { type: "string", description: "Path relative to workspace cwd or inside workspace root." },
                        offset: { type: "integer", description: "1-indexed start line (default 1)." },
                        limit: { type: "integer", description: "Maximum number of lines to return (default 400)." },
                    },
                    required: ["path"],
                    additionalProperties: false,
                },
            },
        },
        {
            type: "function",
            function: {
                name: "grep",
                description: "Search files for a literal string or regular expression.",
                parameters: {
                    type: "object",
                    properties: {
                        pattern: { type: "string", description: "Search pattern (max 512 chars)." },
                        path: { type: "string", description: "Optional directory or file path (default cwd)." },
                        regex: { type: "boolean", description: "Treat pattern as RegExp (default false)." },
                        ignoreCase: { type: "boolean", description: "Case-insensitive match (default false)." },
                    },
                    required: ["pattern"],
                    additionalProperties: false,
                },
            },
        },
        {
            type: "function",
            function: {
                name: "glob",
                description: "Find files matching a glob pattern (e.g. '**/*.ts').",
                parameters: {
                    type: "object",
                    properties: {
                        pattern: { type: "string", description: "Glob pattern." },
                        path: { type: "string", description: "Optional base directory (default cwd)." },
                    },
                    required: ["pattern"],
                    additionalProperties: false,
                },
            },
        },
        {
            type: "function",
            function: {
                name: "list",
                description: "List directory entries up to a bounded depth.",
                parameters: {
                    type: "object",
                    properties: {
                        path: { type: "string", description: "Optional directory path (default cwd)." },
                        depth: { type: "integer", description: "Max recursion depth (default 2, max 5)." },
                    },
                    additionalProperties: false,
                },
            },
        },
        {
            type: "function",
            function: {
                name: "edit",
                description: "Replace exactly one exact occurrence of oldText with newText in a UTF-8 text file.",
                parameters: {
                    type: "object",
                    properties: {
                        path: { type: "string", description: "Target file path." },
                        oldText: { type: "string", description: "Exact non-empty text to replace (must match exactly once)." },
                        newText: { type: "string", description: "Replacement text." },
                    },
                    required: ["path", "oldText", "newText"],
                    additionalProperties: false,
                },
            },
        },
        {
            type: "function",
            function: {
                name: "write",
                description: "Write a complete UTF-8 file atomically (creates parent directories inside workspace).",
                parameters: {
                    type: "object",
                    properties: {
                        path: { type: "string", description: "Target file path." },
                        content: { type: "string", description: "Full file content." },
                    },
                    required: ["path", "content"],
                    additionalProperties: false,
                },
            },
        },
        {
            type: "function",
            function: {
                name: "bash",
                description: "Run a shell command inside the isolated workspace copy with stdin=/dev/null.",
                parameters: {
                    type: "object",
                    properties: {
                        command: { type: "string", description: "Shell command to run." },
                        timeoutSec: { type: "integer", description: "Optional timeout in seconds." },
                    },
                    required: ["command"],
                    additionalProperties: false,
                },
            },
        },
    ];
    return all.filter((t) => allowed.has(t.function.name));
}
function isPlainObject(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}
export function validateToolCallArgs(role, name, rawArgs) {
    const allowed = allowedToolsForRole(role);
    if (!allowed.includes(name)) {
        return { ok: false, error: `tool '${name}' is not allowed for role '${role}'` };
    }
    if (!isPlainObject(rawArgs)) {
        return { ok: false, error: `tool '${name}' arguments must be a JSON object` };
    }
    const hasStr = (k, allowEmpty = false) => typeof rawArgs[k] === "string" && (allowEmpty || rawArgs[k].length > 0);
    const optStr = (k) => rawArgs[k] === undefined || typeof rawArgs[k] === "string";
    const optInt = (k, min = 1) => rawArgs[k] === undefined || (typeof rawArgs[k] === "number" && Number.isSafeInteger(rawArgs[k]) && rawArgs[k] >= min);
    const optBool = (k) => rawArgs[k] === undefined || typeof rawArgs[k] === "boolean";
    const onlyKeys = (allowedKeys) => {
        for (const k of Object.keys(rawArgs)) {
            if (!allowedKeys.includes(k))
                return false;
        }
        return true;
    };
    switch (name) {
        case "read":
            if (!onlyKeys(["path", "offset", "limit"]) || !hasStr("path") || !optInt("offset", 1) || !optInt("limit", 1)) {
                return { ok: false, error: "read requires non-empty string path and optional positive integer offset/limit (no extra keys)" };
            }
            return { ok: true, args: rawArgs };
        case "grep":
            if (!onlyKeys(["pattern", "path", "regex", "ignoreCase"]) || !hasStr("pattern") || !optStr("path") || !optBool("regex") || !optBool("ignoreCase")) {
                return { ok: false, error: "grep requires non-empty string pattern (no extra keys)" };
            }
            return { ok: true, args: rawArgs };
        case "glob":
            if (!onlyKeys(["pattern", "path"]) || !hasStr("pattern") || !optStr("path")) {
                return { ok: false, error: "glob requires non-empty string pattern (no extra keys)" };
            }
            return { ok: true, args: rawArgs };
        case "list":
            if (!onlyKeys(["path", "depth"]) || !optStr("path") || !optInt("depth", 1)) {
                return { ok: false, error: "list accepts optional string path and positive integer depth (no extra keys)" };
            }
            return { ok: true, args: rawArgs };
        case "edit":
            if (!onlyKeys(["path", "oldText", "newText"]) || !hasStr("path") || !hasStr("oldText") || !hasStr("newText", true)) {
                return { ok: false, error: "edit requires non-empty path, non-empty oldText, and string newText (no extra keys)" };
            }
            return { ok: true, args: rawArgs };
        case "write":
            if (!onlyKeys(["path", "content"]) || !hasStr("path") || !hasStr("content", true)) {
                return { ok: false, error: "write requires non-empty path and string content (no extra keys)" };
            }
            return { ok: true, args: rawArgs };
        case "bash":
            if (!onlyKeys(["command", "timeoutSec"]) || !hasStr("command") || !optInt("timeoutSec", 1)) {
                return { ok: false, error: "bash requires non-empty command and optional positive integer timeoutSec (no extra keys)" };
            }
            return { ok: true, args: rawArgs };
        default:
            return { ok: false, error: `unknown tool '${name}'` };
    }
}
export function truncateUtf8(text, maxBytes = MAX_TOOL_OUTPUT_BYTES, notice = "\n...[truncated at 32 KiB; continue reading with offset/limit]") {
    const buf = Buffer.from(text, "utf8");
    if (buf.length <= maxBytes)
        return text;
    const noticeBuf = Buffer.from(notice, "utf8");
    const useNotice = maxBytes > noticeBuf.length;
    const budget = useNotice ? maxBytes - noticeBuf.length : Math.max(0, maxBytes);
    let end = budget;
    while (end > 0 && (buf[end] & 0xc0) === 0x80)
        end -= 1;
    if (end > 0) {
        const lead = buf[end];
        if (lead >= 0xc0) {
            const seqLen = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : 2;
            if (end + seqLen <= budget) {
                end += seqLen;
            }
        }
    }
    const sliced = buf.subarray(0, end).toString("utf8");
    return useNotice ? `${sliced}${notice}` : sliced;
}
