import { realpathSync, statSync } from "node:fs";
import { VALID_EFFORT_VALUES } from "./config.mjs";
import { CTRL_CHAR_RE, expandTildePath, collectDeniedRoots, isInsideDenied, overlapsDenied, isHomeOrAbove, hasGitSegment, validateConfinementRoot, validateAttachedFile, } from "./mcp-validation-paths.mjs";
export { CTRL_CHAR_RE, expandTildePath, collectDeniedRoots, overlapsDenied };
function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
export const MAX_ATTACHED_FILES = 64;
const ALLOWED_ROLES = new Set(["explorer", "reviewer", "worker", "critic", "direct"]);
const WORKSPACE_ROLES = new Set(["explorer", "reviewer", "worker"]);
const EFFORT_RE = /^[A-Za-z0-9._-]+$/;
const FORBIDDEN_ARG_KEYS = new Set([
    "__proto__",
    "constructor",
    "prototype",
    "toString",
    "valueOf",
    "hasOwnProperty",
]);
const DS_RUN_ALLOWED_KEYS = new Set([
    "role",
    "prompt",
    "dir",
    "files",
    "model",
    "effort",
    "wire",
    "max_runtime",
    "idle_timeout",
    "verify",
    "detach",
    "fail_on_verdict",
    "allow_dotenv",
]);
export const DS_STATUS_ALLOWED_KEYS = new Set(["run"]);
export const DS_WAIT_ALLOWED_KEYS = new Set(["run", "timeout", "fail_on_verdict"]);
export const DS_CANCEL_ALLOWED_KEYS = new Set(["run"]);
export const MCP_TOOLS = [
    {
        name: "ds_run",
        description: "Run a ds-worker task (blocks unless detach=true).",
        inputSchema: {
            type: "object",
            properties: {
                role: { type: "string", enum: ["explorer", "reviewer", "worker", "critic", "direct"] },
                prompt: { type: "string", minLength: 1 },
                dir: { type: "string", minLength: 1, description: "Absolute workspace path" },
                files: { type: "array", items: { type: "string" }, maxItems: MAX_ATTACHED_FILES },
                model: { type: "string" },
                effort: { type: "string" },
                wire: { type: "string", enum: ["chat", "responses"] },
                max_runtime: { type: "integer", minimum: 1, maximum: 86400 },
                idle_timeout: { type: "integer", minimum: 0, maximum: 86400, description: "0 disables; bounded by max_runtime" },
                verify: { type: "string", minLength: 1 },
                detach: { type: "boolean" },
                fail_on_verdict: { type: "boolean" },
                allow_dotenv: { type: "boolean" },
            },
            required: ["role", "prompt"],
            additionalProperties: false,
            allOf: [
                {
                    if: { properties: { role: { enum: ["explorer", "reviewer", "worker"] } } },
                    then: { required: ["dir"], properties: { wire: { const: "chat" } } },
                },
                {
                    if: { properties: { role: { const: "direct" } } },
                    then: { not: { required: ["idle_timeout"] } },
                },
                {
                    if: { properties: { role: { const: "critic" } } },
                    then: { required: ["files"], properties: { files: { minItems: 1 } } },
                },
                {
                    if: { required: ["verify"] },
                    then: { properties: { role: { const: "worker" } } },
                },
            ],
        },
    },
    {
        name: "ds_status",
        description: "Inspect a ds-worker run.",
        inputSchema: {
            type: "object",
            properties: {
                run: { type: "string" },
            },
            required: ["run"],
            additionalProperties: false,
        },
    },
    {
        name: "ds_wait",
        description: "Wait for a detached run (timeout=0 waits).",
        inputSchema: {
            type: "object",
            properties: {
                run: { type: "string" },
                timeout: { type: "integer", minimum: 0, maximum: 86400 },
                fail_on_verdict: { type: "boolean" },
            },
            required: ["run"],
            additionalProperties: false,
        },
    },
    {
        name: "ds_cancel",
        description: "Cancel a detached run.",
        inputSchema: {
            type: "object",
            properties: {
                run: { type: "string" },
            },
            required: ["run"],
            additionalProperties: false,
        },
    },
];
export function sanitizeToolArguments(rawArgs) {
    if (rawArgs === undefined) {
        return { ok: true, args: Object.create(null) };
    }
    if (!isPlainObject(rawArgs)) {
        return { ok: false, message: "Invalid params: arguments must be an object" };
    }
    const clean = Object.create(null);
    for (const key of Object.keys(rawArgs)) {
        if (!Object.hasOwn(rawArgs, key))
            continue;
        if (FORBIDDEN_ARG_KEYS.has(key)) {
            return { ok: false, message: `Invalid params: forbidden argument key '${key}'` };
        }
        clean[key] = rawArgs[key];
    }
    return { ok: true, args: clean };
}
export function rejectUnknownKeys(args, allowed) {
    for (const key of Object.keys(args)) {
        if (!allowed.has(key)) {
            return `disallowed or unknown argument '${key}'`;
        }
    }
    return null;
}
export function validateDsRunArgs(args, serverCwd, cfgPath, env) {
    const unknownErr = rejectUnknownKeys(args, DS_RUN_ALLOWED_KEYS);
    if (unknownErr !== null)
        return { ok: false, error: unknownErr };
    const role = args.role;
    if (typeof role !== "string" || !ALLOWED_ROLES.has(role)) {
        return { ok: false, error: "role must be one of: explorer, reviewer, worker, critic, direct" };
    }
    const typedRole = role;
    const prompt = args.prompt;
    if (typeof prompt !== "string" || prompt.includes("\0") || prompt.replace(/\n+$/, "").trim() === "") {
        return { ok: false, error: "prompt must be a non-empty string without NUL bytes" };
    }
    let effort;
    if (args.effort !== undefined) {
        if (typeof args.effort !== "string" || args.effort.startsWith("-") || !EFFORT_RE.test(args.effort)) {
            return { ok: false, error: "effort must match ^[A-Za-z0-9._-]+$ and not start with '-'" };
        }
        const normalizedEffort = args.effort.toLowerCase();
        if (!VALID_EFFORT_VALUES.has(normalizedEffort)) {
            return { ok: false, error: "effort must be one of: none, low, medium, high, max, off, minimal, xhigh" };
        }
        effort = normalizedEffort;
    }
    let wire;
    if (args.wire !== undefined) {
        if (args.wire !== "chat" && args.wire !== "responses") {
            return { ok: false, error: "wire must be 'chat' or 'responses'" };
        }
        if (args.wire === "responses" && typedRole !== "critic" && typedRole !== "direct") {
            return { ok: false, error: "wire='responses' is only allowed for critic and direct roles" };
        }
        wire = args.wire;
    }
    let model;
    if (args.model !== undefined) {
        if (typeof args.model !== "string"
            || args.model.trim() === ""
            || args.model.startsWith("-")
            || CTRL_CHAR_RE.test(args.model)) {
            return { ok: false, error: "model must be a non-empty string without control chars or leading '-'" };
        }
        model = args.model;
    }
    let maxRuntime;
    if (args.max_runtime !== undefined) {
        if (typeof args.max_runtime !== "number" || !Number.isInteger(args.max_runtime) || args.max_runtime < 1 || args.max_runtime > 86400) {
            return { ok: false, error: "max_runtime must be an integer between 1 and 86400" };
        }
        maxRuntime = args.max_runtime;
    }
    let idleTimeout;
    if (args.idle_timeout !== undefined) {
        if (typedRole === "direct") {
            return { ok: false, error: "idle_timeout is not allowed for the direct role" };
        }
        if (typeof args.idle_timeout !== "number" || !Number.isInteger(args.idle_timeout) || args.idle_timeout < 0 || args.idle_timeout > 86400) {
            return { ok: false, error: "idle_timeout must be an integer between 0 and 86400" };
        }
        idleTimeout = args.idle_timeout;
    }
    let verify;
    if (args.verify !== undefined) {
        if (typedRole !== "worker") {
            return { ok: false, error: "verify is only allowed for the worker role" };
        }
        if (typeof args.verify !== "string" || args.verify.trim() === "" || CTRL_CHAR_RE.test(args.verify)) {
            return { ok: false, error: "verify must be a non-empty single-line command without control chars" };
        }
        verify = args.verify;
    }
    let detach = false;
    if (args.detach !== undefined) {
        if (typeof args.detach !== "boolean") {
            return { ok: false, error: "detach must be a boolean" };
        }
        detach = args.detach;
    }
    let failOnVerdict = false;
    if (args.fail_on_verdict !== undefined) {
        if (typeof args.fail_on_verdict !== "boolean") {
            return { ok: false, error: "fail_on_verdict must be a boolean" };
        }
        failOnVerdict = args.fail_on_verdict;
    }
    let allowDotenv = false;
    if (args.allow_dotenv !== undefined) {
        if (typeof args.allow_dotenv !== "boolean") {
            return { ok: false, error: "allow_dotenv must be a boolean" };
        }
        allowDotenv = args.allow_dotenv;
    }
    if (WORKSPACE_ROLES.has(typedRole)) {
        if (typeof args.dir !== "string" || args.dir === "") {
            return { ok: false, error: `dir is required (absolute path) for role '${typedRole}'` };
        }
    }
    else if (args.dir !== undefined && typeof args.dir !== "string") {
        return { ok: false, error: "dir must be an absolute path string" };
    }
    const rawFiles = [];
    if (args.files !== undefined) {
        if (!Array.isArray(args.files)) {
            return { ok: false, error: "files must be an array of file paths" };
        }
        if (args.files.length > MAX_ATTACHED_FILES) {
            return { ok: false, error: `files must contain at most ${MAX_ATTACHED_FILES} entries` };
        }
        for (const entry of args.files) {
            if (typeof entry !== "string") {
                return { ok: false, error: "files entries must be strings" };
            }
            rawFiles.push(entry);
        }
    }
    const deniedRoots = collectDeniedRoots(cfgPath, env, serverCwd);
    const isDirectNoDirNoFiles = typedRole === "direct" && args.dir === undefined && rawFiles.length === 0;
    let realRoot;
    if (isDirectNoDirNoFiles) {
        const rootRes = validateConfinementRoot(serverCwd, "server cwd", serverCwd, env, deniedRoots);
        if (rootRes.ok) {
            realRoot = rootRes.realRoot;
        }
        else {
            let realServerCwd = null;
            try {
                const resolved = realpathSync.native(serverCwd);
                if (statSync(resolved).isDirectory())
                    realServerCwd = resolved;
            }
            catch {
                realServerCwd = null;
            }
            if (realServerCwd !== null
                && !hasGitSegment(serverCwd)
                && !hasGitSegment(realServerCwd)
                && isHomeOrAbove(realServerCwd, env)
                && !isInsideDenied(serverCwd, realServerCwd, serverCwd, env, deniedRoots)) {
                realRoot = realServerCwd;
            }
            else {
                return { ok: false, error: rootRes.error };
            }
        }
    }
    else {
        const rawRoot = typeof args.dir === "string" ? args.dir : serverCwd;
        const rootLabel = typeof args.dir === "string" ? "dir" : "server cwd";
        const rootRes = validateConfinementRoot(rawRoot, rootLabel, serverCwd, env, deniedRoots);
        if (!rootRes.ok)
            return { ok: false, error: rootRes.error };
        realRoot = rootRes.realRoot;
    }
    const files = [];
    for (const entry of rawFiles) {
        const fileRes = validateAttachedFile(entry, realRoot, env, deniedRoots);
        if (!fileRes.ok)
            return { ok: false, error: fileRes.error };
        files.push(fileRes.realFile);
    }
    if (typedRole === "critic" && files.length === 0) {
        return { ok: false, error: "critic role requires at least one file in files" };
    }
    return {
        ok: true,
        value: {
            role: typedRole,
            prompt,
            realRoot,
            files,
            model,
            effort,
            wire,
            maxRuntime,
            idleTimeout,
            verify,
            detach,
            failOnVerdict,
            allowDotenv,
        },
    };
}
