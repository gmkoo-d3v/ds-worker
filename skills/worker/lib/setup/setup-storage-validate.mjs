import { dirname, join } from "node:path";
import { V3_ALL_KEYS, V3_ROLES, VALID_EFFORT_VALUES, canonicalPath, isSecretLikeEnvName, normalizeEndpointForBinding, overlapsPi, parseAllowDotenv, parseConfigValue, pathsOverlap, validateConfigDirAncestors, } from "../config/config.mjs";
import { validateV3Endpoint } from "../http/http-client.mjs";
import { IS_WIN32, callerDir, resolveHome } from "../platform/io.mjs";
const API_KEY_ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_NON_IDENT_PREFIX_RE = /^(?:sk-|xox[baprs]-|glpat-|pypi-|ya29\.|bearer\s)/i;
const POSITIVE_INT_RE = /^\d+$/;
const CTRL_RE = /[\r\n\0]/;
const ALL_KEYS_SET = new Set(V3_ALL_KEYS);
export class SetupError extends Error {
    exitCode;
    code;
    constructor(message, exitCode = 2, code) {
        super(message);
        this.name = "SetupError";
        this.exitCode = exitCode;
        if (code !== undefined)
            this.code = code;
    }
}
export function isDirectKeyName(key) {
    return key === "DS_API_KEY" || /^DS_[A-Z]+_API_KEY$/.test(key);
}
const TOOL_ROLES = ["explorer", "reviewer", "worker"];
export function validateMergedWireConfig(entries) {
    const rawBaseWire = entries.get("DS_WIRE") ?? "";
    const baseWire = rawBaseWire === "" ? "chat" : rawBaseWire;
    if (baseWire !== "chat" && baseWire !== "responses" && baseWire !== "anthropic") {
        throw new SetupError("DS_WIRE must be 'chat', 'responses', or 'anthropic'", 2);
    }
    const invalidToolRoles = [];
    for (const role of V3_ROLES) {
        const roleWireKey = `DS_${role.toUpperCase()}_WIRE`;
        const rawRoleWire = entries.get(roleWireKey) ?? "";
        if (rawRoleWire !== "" && rawRoleWire !== "chat" && rawRoleWire !== "responses" && rawRoleWire !== "anthropic") {
            throw new SetupError(`${roleWireKey} must be 'chat', 'responses', or 'anthropic'`, 2);
        }
        const effectiveWire = rawRoleWire !== "" ? rawRoleWire : baseWire;
        if (effectiveWire === "responses" && TOOL_ROLES.includes(role)) {
            invalidToolRoles.push(role);
        }
    }
    if (invalidToolRoles.length > 0) {
        const roleList = invalidToolRoles.join(", ");
        const overrides = invalidToolRoles.map((r) => `DS_${r.toUpperCase()}_WIRE=chat`).join(", ");
        throw new SetupError(`wire=responses is only allowed for critic and direct roles; tool-using role(s) [${roleList}] would resolve to 'responses' (set ${overrides} or use DS_WIRE=chat)`, 2);
    }
}
export function validateMergedAuthAndTransport(entries) {
    const get = (key) => entries.get(key) ?? "";
    const isExplicitBlank = (key) => entries.has(key) && entries.get(key) === "";
    for (const prefix of ["DS_", ...V3_ROLES.map((r) => `DS_${r.toUpperCase()}_`)]) {
        const direct = get(`${prefix}API_KEY`);
        const envRef = get(`${prefix}API_KEY_ENV`);
        if (direct !== "" && envRef !== "") {
            throw new SetupError(`${prefix}API_KEY and ${prefix}API_KEY_ENV cannot both be set`, 2);
        }
    }
    const baseEp = get("DS_ENDPOINT");
    const baseHasKey = get("DS_API_KEY") !== "" || get("DS_API_KEY_ENV") !== "";
    if (baseEp !== "") {
        try {
            validateV3Endpoint(baseEp, baseHasKey);
        }
        catch (error) {
            throw new SetupError(`DS_ENDPOINT: ${error instanceof Error ? error.message : String(error)}`, 2);
        }
    }
    let baseNorm = "";
    if (baseEp !== "") {
        try {
            baseNorm = normalizeEndpointForBinding(baseEp);
        }
        catch {
            baseNorm = "";
        }
    }
    for (const r of V3_ROLES) {
        const p = `DS_${r.toUpperCase()}_`;
        const roleEp = get(`${p}ENDPOINT`);
        const effEp = roleEp !== "" ? roleEp : baseEp;
        const hasRoleKey = get(`${p}API_KEY`) !== "" || get(`${p}API_KEY_ENV`) !== "";
        const hasRoleBlankOptOut = isExplicitBlank(`${p}API_KEY`) || isExplicitBlank(`${p}API_KEY_ENV`);
        let sameAsBase = roleEp === "";
        if (!sameAsBase && baseNorm !== "") {
            try {
                sameAsBase = normalizeEndpointForBinding(roleEp) === baseNorm;
            }
            catch {
                sameAsBase = false;
            }
        }
        const roleHasKey = hasRoleKey || (sameAsBase && !hasRoleBlankOptOut && baseHasKey);
        if (effEp !== "") {
            try {
                validateV3Endpoint(effEp, roleHasKey);
            }
            catch (error) {
                throw new SetupError(`${p}ENDPOINT: ${error instanceof Error ? error.message : String(error)}`, 2);
            }
        }
    }
}
export function validateSetupEntry(key, value, targetConfig, env = process.env) {
    if (!ALL_KEYS_SET.has(key)) {
        throw new SetupError(`unknown or unsupported config key '${key}'`, 2);
    }
    if (CTRL_RE.test(value)) {
        throw new SetupError(`${key} must not contain CR, LF, or NUL`, 2);
    }
    if (value === "")
        return;
    if (key === "DS_API_KEY_ENV" || key.endsWith("_API_KEY_ENV")) {
        if (SECRET_NON_IDENT_PREFIX_RE.test(value) || (API_KEY_ENV_RE.test(value) && isSecretLikeEnvName(value, env))) {
            throw new SetupError(`${key} looks like an API key rather than an environment variable name (use a variable name such as FIREWORKS_API_KEY, or --prompt-api-key for a direct key)`, 2);
        }
        if (!API_KEY_ENV_RE.test(value)) {
            throw new SetupError(`${key} must be a valid environment variable name`, 2);
        }
        return;
    }
    if (key === "DS_ENDPOINT" || key.endsWith("_ENDPOINT")) {
        try {
            validateV3Endpoint(value, false);
        }
        catch (error) {
            throw new SetupError(`${key}: ${error instanceof Error ? error.message : String(error)}`, 2);
        }
        return;
    }
    if (key === "DS_STATE_DIR") {
        const base = callerDir();
        const home = resolveHome(env);
        const expanded = value === "~" ? home : (value.startsWith("~/") ? join(home, value.slice(2)) : (IS_WIN32 && value.startsWith("~\\") ? join(home, value.slice(2)) : value));
        if (overlapsPi(expanded, base, home, env)) {
            throw new SetupError("DS_STATE_DIR must not overlap ~/.pi", 2);
        }
        if (targetConfig !== undefined) {
            const stateCan = canonicalPath(expanded, base);
            const cfgCan = canonicalPath(targetConfig, base);
            const cfgDirCan = canonicalPath(dirname(targetConfig), base);
            if (pathsOverlap(stateCan, cfgCan) || pathsOverlap(stateCan, cfgDirCan)) {
                throw new SetupError("DS_STATE_DIR must not overlap config path", 2);
            }
        }
        return;
    }
    if (key === "DS_EFFORT" || key.endsWith("_EFFORT")) {
        if (!VALID_EFFORT_VALUES.has(value.trim().toLowerCase())) {
            throw new SetupError(`${key} must be one of: none, low, medium, high, max, off, minimal, xhigh`, 2);
        }
        return;
    }
    if (key === "DS_WIRE" || key.endsWith("_WIRE")) {
        if (value !== "chat" && value !== "responses" && value !== "anthropic") {
            throw new SetupError(`${key} must be 'chat', 'responses', or 'anthropic'`, 2);
        }
        if (value === "responses" &&
            (key.startsWith("DS_EXPLORER_") || key.startsWith("DS_REVIEWER_") || key.startsWith("DS_WORKER_"))) {
            throw new SetupError(`${key}=responses is only allowed for critic and direct roles`, 2);
        }
        return;
    }
    if (key === "DS_STREAM_OPTIONS_USAGE" || key.endsWith("_STREAM_OPTIONS_USAGE")) {
        if (value !== "auto" && value !== "on" && value !== "off") {
            throw new SetupError(`${key} must be 'auto', 'on', or 'off'`, 2);
        }
        return;
    }
    if (key === "DS_IDLE_TIMEOUT") {
        if (!POSITIVE_INT_RE.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 0) {
            throw new SetupError("DS_IDLE_TIMEOUT must be a non-negative integer", 2);
        }
        return;
    }
    if (key === "DS_CONTEXT_WINDOW" ||
        key.endsWith("_CONTEXT_WINDOW") ||
        key === "DS_MAX_OUTPUT_TOKENS" ||
        key.endsWith("_MAX_OUTPUT_TOKENS") ||
        key === "DS_TOKEN_BUDGET" ||
        key.endsWith("_TOKEN_BUDGET") ||
        key === "DS_MAX_RUNTIME") {
        if (!POSITIVE_INT_RE.test(value) || Number(value) <= 0 || !Number.isSafeInteger(Number(value))) {
            throw new SetupError(`${key} must be a positive integer`, 2);
        }
        return;
    }
    if (key === "DS_WORKER_SANDBOX") {
        if (value !== "on" && value !== "off") {
            throw new SetupError(`${key} must be 'on' or 'off'`, 2);
        }
        return;
    }
    if (key === "DS_VERIFY_NETWORK") {
        if (value !== "none" && value !== "loopback") {
            throw new SetupError(`${key} must be 'none' or 'loopback'`, 2);
        }
        return;
    }
    if (key === "DS_ALLOW_DOTENV") {
        try {
            parseAllowDotenv(value, key);
        }
        catch (error) {
            throw new SetupError(error instanceof Error ? error.message : String(error), 2);
        }
    }
}
export function checkParentDirSafe(dir, allowMissing = false) {
    const err = validateConfigDirAncestors(dir, { allowMissing });
    if (err !== null) {
        throw new SetupError(`${err}: ${dir}`, 2);
    }
}
export function parseExistingEntries(text, opts = {}) {
    const out = new Map();
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i].replace(/\r$/, "");
        const trimmed = line.trim();
        if (trimmed === "" || trimmed.startsWith("#"))
            continue;
        const eq = line.indexOf("=");
        if (eq < 0)
            continue;
        const key = line.slice(0, eq).trim();
        if (key === "")
            continue;
        if (opts.strict && !API_KEY_ENV_RE.test(key))
            continue;
        const parsed = parseConfigValue(line.slice(eq + 1));
        if (parsed.error !== undefined) {
            if (opts.strict) {
                throw new SetupError(`config syntax error at line ${i + 1} (${key}): ${parsed.error}`, 2);
            }
            continue;
        }
        out.set(key, parsed.value);
    }
    return out;
}
export function clearStaleAuth(existing, updates, explicitDeletes) {
    const cleared = [];
    const deletes = new Set();
    const isDeleted = (key) => explicitDeletes?.has(key) === true;
    const isUntouched = (key) => !updates.has(key) && !isDeleted(key);
    const next = (key) => (isDeleted(key) ? "" : (updates.get(key) ?? existing.get(key) ?? ""));
    for (const prefix of ["DS_", ...V3_ROLES.map((role) => `DS_${role.toUpperCase()}_`)]) {
        const endpoint = `${prefix}ENDPOINT`;
        const endpointTouched = updates.has(endpoint) || updates.has("DS_ENDPOINT")
            || isDeleted(endpoint) || isDeleted("DS_ENDPOINT");
        if (!endpointTouched)
            continue;
        const key = `${prefix}API_KEY`;
        const ref = `${key}_ENV`;
        const hasStaleCred = [key, ref].some((name) => (existing.get(name) ?? "") !== "" && isUntouched(name));
        if (!hasStaleCred)
            continue;
        const stale = [key, ref].filter((name) => existing.has(name) && isUntouched(name));
        if (stale.length === 0)
            continue;
        const before = existing.get(endpoint) || existing.get("DS_ENDPOINT") || "";
        const after = next(endpoint) || next("DS_ENDPOINT");
        if (before === after)
            continue;
        try {
            if (before && after && normalizeEndpointForBinding(before) === normalizeEndpointForBinding(after))
                continue;
        }
        catch {
        }
        for (const name of stale)
            deletes.add(name);
        cleared.push(`${endpoint} changed destination, cleared ${stale.join(" and ")}`);
    }
    return { cleared, deletes };
}
