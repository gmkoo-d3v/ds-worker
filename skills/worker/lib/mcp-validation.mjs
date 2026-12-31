import { realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { VALID_EFFORT_VALUES, canonicalPath, overlapsPi, pathsOverlap, readConfigSnapshot, realHome, resolveStateDirFromSnapshot, } from "./config.mjs";
import { IS_WIN32, fold, foldPath, insideFolder, resolveHome, stripTrailingSep } from "./io.mjs";
import { writerRefusal } from "./isolated-copy.mjs";
import { SYSTEM_DENY_ROOTS, USER_SECRET_SUBPATHS } from "./sandbox.mjs";
function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
export const MAX_ATTACHED_FILES = 64;
const ALLOWED_ROLES = new Set(["explorer", "reviewer", "worker", "critic", "direct"]);
const WORKSPACE_ROLES = new Set(["explorer", "reviewer", "worker"]);
const EFFORT_RE = /^[A-Za-z0-9._-]+$/;
export const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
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
export function expandTildePath(raw, env) {
    const home = resolveHome(env) || realHome();
    if (raw === "~")
        return home;
    if (raw.startsWith("~/") || (IS_WIN32 && raw.startsWith("~\\")))
        return join(home, raw.slice(2));
    return raw;
}
function isSameOrInsidePath(child, parent) {
    const c = foldPath(stripTrailingSep(child));
    const p = foldPath(stripTrailingSep(parent));
    if (c === "" || p === "")
        return false;
    if (parse(p).root === p)
        return c.startsWith(p);
    return c === p || c.startsWith(`${p}${sep}`);
}
export function collectDeniedRoots(cfgPath, env, serverCwd) {
    const roots = new Set();
    const add = (p) => {
        if (!p)
            return;
        const abs = resolve(serverCwd, p);
        roots.add(abs);
        roots.add(canonicalPath(abs, serverCwd));
    };
    const homes = new Set();
    const rh = realHome();
    if (rh)
        homes.add(rh);
    const envHome = resolveHome(env);
    if (envHome !== "")
        homes.add(envHome);
    const procHome = resolveHome(process.env);
    if (procHome !== "")
        homes.add(procHome);
    if (typeof env.HOME === "string" && env.HOME !== "")
        homes.add(env.HOME);
    if (typeof process.env.HOME === "string" && process.env.HOME !== "")
        homes.add(process.env.HOME);
    for (const h of homes) {
        for (const sub of USER_SECRET_SUBPATHS) {
            add(join(h, sub));
        }
    }
    if (typeof env.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME !== "") {
        add(join(env.XDG_CONFIG_HOME, "ds-worker"));
        add(join(env.XDG_CONFIG_HOME, "opencode"));
    }
    add(cfgPath);
    const cfgDir = dirname(resolve(serverCwd, cfgPath));
    if (fold(basename(cfgDir)) === "ds-worker")
        add(cfgDir);
    const cfgCanDir = dirname(canonicalPath(cfgPath, serverCwd));
    if (fold(basename(cfgCanDir)) === "ds-worker")
        add(cfgCanDir);
    if (typeof env.DS_STATE_DIR === "string" && env.DS_STATE_DIR !== "") {
        add(expandTildePath(env.DS_STATE_DIR, env));
    }
    const snapshot = readConfigSnapshot(cfgPath);
    const cfgStateRaw = snapshot.entries.get("DS_STATE_DIR") ?? "";
    if (cfgStateRaw !== "") {
        add(expandTildePath(cfgStateRaw, env));
    }
    const resolvedState = resolveStateDirFromSnapshot(snapshot, env);
    if (resolvedState !== "")
        add(resolvedState);
    for (const sysRoot of SYSTEM_DENY_ROOTS) {
        add(sysRoot);
    }
    add("/etc");
    add("/private/etc");
    if (process.platform === 'linux') {
        add('/proc');
        add('/sys');
    }
    return [...roots];
}
function isInsideDenied(rawPath, realPathStr, baseDir, env, deniedRoots) {
    const resolvedRaw = resolve(baseDir, rawPath);
    const canRaw = canonicalPath(rawPath, baseDir);
    const canReal = canonicalPath(realPathStr, baseDir);
    const candidates = [
        resolvedRaw,
        canRaw,
        realPathStr,
        canReal,
        stripDataVolumePrefix(resolvedRaw),
        stripDataVolumePrefix(canRaw),
        stripDataVolumePrefix(realPathStr),
        stripDataVolumePrefix(canReal),
    ];
    const homes = new Set();
    const rh = realHome();
    if (rh)
        homes.add(rh);
    const envHome = resolveHome(env);
    if (envHome !== "")
        homes.add(envHome);
    const procHome = resolveHome(process.env);
    if (procHome !== "")
        homes.add(procHome);
    if (typeof env.HOME === "string" && env.HOME !== "")
        homes.add(env.HOME);
    if (typeof process.env.HOME === "string" && process.env.HOME !== "")
        homes.add(process.env.HOME);
    for (const h of homes) {
        const piRaw = resolve(h, ".pi");
        const piCan = canonicalPath(piRaw);
        for (const c of candidates) {
            if (isSameOrInsidePath(c, piRaw) || isSameOrInsidePath(c, piCan))
                return true;
        }
    }
    for (const c of candidates) {
        for (const d of deniedRoots) {
            if (isSameOrInsidePath(c, d))
                return true;
        }
    }
    return false;
}
function stripDataVolumePrefix(pathStr) {
    return pathStr.replace(/^\/System\/Volumes\/Data(?=\/|$)/i, "") || "/";
}
export function overlapsDenied(rawPath, realOrCanPath, baseDir, env, deniedRoots) {
    if (overlapsPi(rawPath, baseDir, env.HOME))
        return true;
    if (realOrCanPath !== null && overlapsPi(realOrCanPath, baseDir, env.HOME))
        return true;
    const resolvedRaw = resolve(baseDir, rawPath);
    const canRaw = canonicalPath(rawPath, baseDir);
    const candidates = [
        resolvedRaw,
        canRaw,
        stripDataVolumePrefix(resolvedRaw),
        stripDataVolumePrefix(canRaw),
    ];
    if (realOrCanPath !== null) {
        const canReal = canonicalPath(realOrCanPath, baseDir);
        candidates.push(realOrCanPath, canReal, stripDataVolumePrefix(realOrCanPath), stripDataVolumePrefix(canReal));
    }
    for (const c of candidates) {
        if (overlapsPi(c, baseDir, env.HOME))
            return true;
        for (const d of deniedRoots) {
            if (pathsOverlap(c, d))
                return true;
        }
    }
    return false;
}
function isHomeOrAbove(realDir, env) {
    if (writerRefusal(realDir))
        return true;
    const envHomeRaw = resolveHome(env);
    if (envHomeRaw !== "") {
        const nh = foldPath(stripTrailingSep(canonicalPath(envHomeRaw)));
        const nr = foldPath(stripTrailingSep(realDir));
        if (nh !== "" && (nh === nr || (parse(nr).root === nr ? nh.startsWith(nr) : nh.startsWith(`${nr}${sep}`)))) {
            return true;
        }
    }
    return false;
}
function hasPathHygieneError(label, value) {
    if (value === "")
        return `${label} must be a non-empty path`;
    if (CTRL_CHAR_RE.test(value))
        return `${label} must not contain control characters or NUL`;
    if (value.includes("~"))
        return `${label} must not contain '~'`;
    return null;
}
function hasGitSegment(pathStr) {
    return pathStr.split(IS_WIN32 ? /[\\/]/ : "/").some((part) => part !== "" && fold(part) === ".git");
}
function validateConfinementRoot(rawRoot, label, serverCwd, env, deniedRoots) {
    const hygiene = hasPathHygieneError(label, rawRoot);
    if (hygiene !== null)
        return { ok: false, error: hygiene };
    if (!isAbsolute(rawRoot))
        return { ok: false, error: `${label} must be an absolute path` };
    if (hasGitSegment(rawRoot))
        return { ok: false, error: `${label} must not be inside a .git directory` };
    if (overlapsDenied(rawRoot, null, serverCwd, env, deniedRoots)) {
        return { ok: false, error: `${label} overlaps a restricted path` };
    }
    let realRoot;
    try {
        realRoot = realpathSync.native(rawRoot);
    }
    catch {
        return { ok: false, error: `${label} does not exist` };
    }
    let isDir = false;
    try {
        isDir = statSync(realRoot).isDirectory();
    }
    catch {
        isDir = false;
    }
    if (!isDir)
        return { ok: false, error: `${label} is not a directory` };
    if (hasGitSegment(realRoot))
        return { ok: false, error: `${label} resolves inside a .git directory` };
    if (isHomeOrAbove(realRoot, env)) {
        return { ok: false, error: `${label} must not be '/' or the home directory (or above it)` };
    }
    if (overlapsDenied(rawRoot, realRoot, serverCwd, env, deniedRoots)) {
        return { ok: false, error: `${label} overlaps a restricted path` };
    }
    return { ok: true, realRoot };
}
function validateAttachedFile(rawFile, realRoot, env, deniedRoots) {
    const hygiene = hasPathHygieneError("files entry", rawFile);
    if (hygiene !== null)
        return { ok: false, error: hygiene };
    const candidate = isAbsolute(rawFile) ? rawFile : resolve(realRoot, rawFile);
    if (hasGitSegment(rawFile) || hasGitSegment(candidate)) {
        return { ok: false, error: "file path must not be inside a .git directory" };
    }
    if (overlapsDenied(rawFile, candidate, realRoot, env, deniedRoots)) {
        return { ok: false, error: "file path overlaps a restricted path" };
    }
    let realFile;
    try {
        realFile = realpathSync.native(candidate);
    }
    catch {
        return { ok: false, error: `file does not exist: ${rawFile}` };
    }
    let isFile = false;
    try {
        isFile = statSync(realFile).isFile();
    }
    catch {
        isFile = false;
    }
    if (!isFile)
        return { ok: false, error: `file is not a regular file: ${rawFile}` };
    if (hasGitSegment(realFile)) {
        return { ok: false, error: "resolved file path must not be inside a .git directory" };
    }
    if (realFile === realRoot || !insideFolder(realFile, realRoot)) {
        return { ok: false, error: `file escapes workspace confinement root: ${rawFile}` };
    }
    if (overlapsDenied(rawFile, realFile, realRoot, env, deniedRoots)) {
        return { ok: false, error: "resolved file path overlaps a restricted path" };
    }
    return { ok: true, realFile };
}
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
            // Allow no-dir no-files `direct` calls when MCP server starts from $HOME or `/`
            // (or above $HOME), spawning in the surviving `realServerCwd` (which ds-worker.mts
            // permits for no-files direct) while refusing sensitive directories like /etc, ~/.ssh,
            // ~/.pi, DS_STATE_DIR, or .git — avoiding any temporary cwd teardown race on detach:true.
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
