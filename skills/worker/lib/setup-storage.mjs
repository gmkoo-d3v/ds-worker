import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, readSync, renameSync, rmdirSync, unlinkSync, writeSync, } from "node:fs";
import { dirname, join, parse, resolve, sep } from "node:path";
import { ConfigError, V3_ALL_KEYS, V3_ROLES, VALID_EFFORT_VALUES, canonicalPath, isSecretLikeEnvName, normalizeEndpointForBinding, overlapsPi, parseAllowDotenv, parseConfigValue, pathsOverlap, serializeConfigValue, validateConfigDirAncestors, } from "./config.mjs";
import { validateV3Endpoint } from "./http-client.mjs";
import { IS_WIN32, absent, callerDir, openNoFollowSync, resolveHome } from "./io.mjs";
const API_KEY_ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_NON_IDENT_PREFIX_RE = /^(?:sk-|xox[baprs]-|glpat-|pypi-|ya29\.|bearer\s)/i;
const POSITIVE_INT_RE = /^\d+$/;
const CTRL_RE = /[\r\n\0]/;
const MAX_CONFIG_BYTES = 1024 * 1024;
const LOCK_STALE_MS = 60_000;
const MAX_LOCK_META_BYTES = 4096;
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
    if (baseWire !== "chat" && baseWire !== "responses") {
        throw new SetupError("DS_WIRE must be 'chat' or 'responses'", 2);
    }
    const invalidToolRoles = [];
    for (const role of V3_ROLES) {
        const roleWireKey = `DS_${role.toUpperCase()}_WIRE`;
        const rawRoleWire = entries.get(roleWireKey) ?? "";
        if (rawRoleWire !== "" && rawRoleWire !== "chat" && rawRoleWire !== "responses") {
            throw new SetupError(`${roleWireKey} must be 'chat' or 'responses'`, 2);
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
        if (overlapsPi(expanded, base, home)) {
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
        if (value !== "chat" && value !== "responses") {
            throw new SetupError(`${key} must be 'chat' or 'responses'`, 2);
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
export function readExistingForUpdate(file) {
    let fd;
    try {
        fd = openNoFollowSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    }
    catch (error) {
        if (absent(error))
            return { text: "", stat: null, sha256: "" };
        const code = error?.code;
        if (code === "ELOOP") {
            throw new SetupError(`config file must not be a symlink: ${file}`, 2);
        }
        throw new SetupError(`cannot open config file ${file}: ${error instanceof Error ? error.message : String(error)}`, 2);
    }
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) {
            throw new SetupError(`config path is not a regular file: ${file}`, 2);
        }
        if (!IS_WIN32) {
            const uid = process.getuid?.();
            if (uid !== undefined && stat.uid !== uid) {
                throw new SetupError(`config file is not owned by current user: ${file}`, 2);
            }
            if ((stat.mode & 0o022) !== 0) {
                throw new SetupError(`existing config file must not be group- or world-writable: ${file}`, 2);
            }
        }
        const parts = [];
        const chunk = Buffer.alloc(64 * 1024);
        let total = 0;
        const limit = MAX_CONFIG_BYTES + 1;
        while (total < limit) {
            const n = readSync(fd, chunk, 0, Math.min(chunk.length, limit - total), null);
            if (n === 0)
                break;
            parts.push(Buffer.from(chunk.subarray(0, n)));
            total += n;
        }
        if (total > MAX_CONFIG_BYTES) {
            throw new SetupError("config file exceeds 1 MiB limit", 2);
        }
        const buf = Buffer.concat(parts);
        return { text: buf.toString("utf8"), stat, sha256: createHash("sha256").update(buf).digest("hex") };
    }
    finally {
        closeSync(fd);
    }
}
function sameSnapshot(a, b) {
    if (a.stat === null && b.stat === null)
        return true;
    if (a.stat === null || b.stat === null)
        return false;
    return a.stat.dev === b.stat.dev
        && a.stat.ino === b.stat.ino
        && a.stat.size === b.stat.size
        && a.stat.mtimeMs === b.stat.mtimeMs
        && a.stat.ctimeMs === b.stat.ctimeMs
        && a.sha256 === b.sha256;
}
function sameStat(a, b) {
    if (a === null && b === null)
        return true;
    if (a === null || b === null)
        return false;
    return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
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
// Setup, UI, and install all write through this path. Include roles inheriting a
// changed or deleted endpoint, while preserving keys bound to an unchanged destination.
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
        // A pre-existing blank opt-out (with no untouched non-empty credential in
        // the pair) carries no binding to the old destination and survives rebinding.
        // Only when an untouched non-empty credential is stale do we clear the
        // untouched half/pair so a leftover companion "" cannot block inheritance.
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
            // A malformed old destination cannot establish an equivalent binding.
        }
        for (const name of stale)
            deletes.add(name);
        cleared.push(`${endpoint} changed destination, cleared ${stale.join(" and ")}`);
    }
    return { cleared, deletes };
}
function mergeConfigLines(existingText, updates, targetConfig, deletes, env) {
    const formatted = new Map();
    for (const [k, v] of updates) {
        if (deletes?.has(k))
            continue;
        validateSetupEntry(k, v, targetConfig, env);
        try {
            formatted.set(k, serializeConfigValue(v));
        }
        catch (error) {
            throw new SetupError(error instanceof ConfigError ? error.message : String(error), 2);
        }
    }
    const hadContent = existingText.length > 0;
    const rawLines = hadContent ? existingText.replace(/\r\n/g, "\n").split("\n") : [];
    if (hadContent && rawLines.at(-1) === "")
        rawLines.pop();
    const lastIndexByKey = new Map();
    for (let i = 0; i < rawLines.length; i += 1) {
        const line = rawLines[i];
        const trimmed = line.trim();
        if (trimmed === "" || trimmed.startsWith("#"))
            continue;
        const eq = line.indexOf("=");
        if (eq < 0)
            continue;
        const key = line.slice(0, eq).trim();
        if (formatted.has(key))
            lastIndexByKey.set(key, i);
    }
    const out = [];
    const written = new Set();
    for (let i = 0; i < rawLines.length; i += 1) {
        const line = rawLines[i];
        const trimmed = line.trim();
        if (trimmed !== "" && !trimmed.startsWith("#")) {
            const eq = line.indexOf("=");
            if (eq >= 0) {
                const key = line.slice(0, eq).trim();
                if (deletes?.has(key))
                    continue;
                if (formatted.has(key)) {
                    if (lastIndexByKey.get(key) === i) {
                        out.push(`${key}=${formatted.get(key)}`);
                        written.add(key);
                    }
                    // Drop duplicate earlier active assignments for updated keys.
                    continue;
                }
            }
        }
        out.push(line);
    }
    for (const [k, fv] of formatted) {
        if (!written.has(k))
            out.push(`${k}=${fv}`);
    }
    return out.length === 0 ? "" : `${out.join("\n")}\n`;
}
function ensureConfigDir(dir) {
    const absDir = resolve(dir);
    checkParentDirSafe(absDir, true);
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
                throw new SetupError(`config parent path is not a directory: ${next}`, 2);
            }
        }
        catch (error) {
            if (error instanceof SetupError)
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
    checkParentDirSafe(absDir, false);
}
let cachedWinUserSid = null;
function currentWindowsUserSid() {
    if (cachedWinUserSid !== null)
        return cachedWinUserSid;
    const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value"], { encoding: "utf8", timeout: 10_000, windowsHide: true });
    const sid = res.status === 0 && typeof res.stdout === "string" ? res.stdout.trim() : "";
    if (!/^S-1-\d+(?:-\d+)+$/.test(sid)) {
        throw new SetupError("failed to resolve current Windows user SID for NTFS ACL hardening", 2);
    }
    cachedWinUserSid = sid;
    return sid;
}
function hardenWindowsDirectKeyAcl(filePath) {
    const sid = currentWindowsUserSid();
    const res = spawnSync("icacls.exe", [filePath, "/inheritance:r", "/grant:r", `*${sid}:(R,W)`], {
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
    });
    if (res.error !== undefined || res.status !== 0) {
        throw new SetupError(`failed to harden NTFS ACL on ${filePath}`, 2);
    }
}
function sleepSyncMs(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function renameWithWinRetry(src, dst) {
    const maxAttempts = IS_WIN32 ? 3 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
            renameSync(src, dst);
            return;
        }
        catch (error) {
            const code = error?.code;
            if (IS_WIN32 && attempt + 1 < maxAttempts && (code === "EPERM" || code === "EBUSY")) {
                sleepSyncMs(20);
                continue;
            }
            throw error;
        }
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
function toConfigWriteError(error, absFile) {
    if (error instanceof SetupError)
        return error;
    const code = error?.code;
    if (code === "EACCES" || code === "EPERM" || code === "EROFS" || code === "EISDIR") {
        const detail = code === "EROFS"
            ? "read-only filesystem"
            : code === "EISDIR"
                ? "target path is a directory"
                : "permission denied";
        return new SetupError(`cannot write config file ${absFile}: ${detail} (${code})`, 2, code);
    }
    return error;
}
function readSmallNoFollow(file) {
    let fd = -1;
    try {
        fd = openNoFollowSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
        const st = fstatSync(fd);
        if (!st.isFile())
            return null;
        const buf = Buffer.alloc(MAX_LOCK_META_BYTES);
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
function parseLockMeta(raw) {
    const trimmed = raw.trim();
    if (trimmed === "")
        return null;
    if (trimmed.startsWith("{")) {
        try {
            const parsed = JSON.parse(trimmed);
            const pid = typeof parsed.pid === "number" ? parsed.pid : NaN;
            const createdAtMs = typeof parsed.createdAtMs === "number" ? parsed.createdAtMs : 0;
            const dev = typeof parsed.dev === "number" ? parsed.dev : undefined;
            const ino = typeof parsed.ino === "number" ? parsed.ino : undefined;
            if (Number.isSafeInteger(pid) && pid > 0) {
                return { pid, createdAtMs, dev, ino };
            }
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
            return { pid, createdAtMs: 0 };
    }
    return null;
}
function writeLockMeta(lockMeta, lockStat) {
    let fd = -1;
    try {
        fd = openNoFollowSync(lockMeta, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
        const payload = Buffer.from(JSON.stringify({ pid: process.pid, createdAtMs: Date.now(), dev: lockStat.dev, ino: lockStat.ino }), "utf8");
        let off = 0;
        while (off < payload.length) {
            off += writeSync(fd, payload, off, payload.length - off);
        }
        return fstatSync(fd).ino;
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
function tryRecoverStaleConfigLock(lock, lockMeta, dir) {
    let st;
    try {
        st = lstatSync(lock, { throwIfNoEntry: false });
    }
    catch {
        return false;
    }
    if (st === undefined)
        return true;
    if (st.isSymbolicLink())
        return false;
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== uid)
        return false;
    if (!st.isDirectory() && !st.isFile())
        return false;
    let ownerPid = null;
    let metaMatchesLock = false;
    if (st.isDirectory()) {
        const rawMeta = readSmallNoFollow(lockMeta);
        if (rawMeta !== null) {
            const meta = parseLockMeta(rawMeta);
            if (meta !== null && meta.dev === st.dev && meta.ino === st.ino) {
                ownerPid = meta.pid;
                metaMatchesLock = true;
            }
        }
        if (ownerPid === null) {
            const rawInside = readSmallNoFollow(join(lock, "owner"));
            if (rawInside !== null) {
                const meta = parseLockMeta(rawInside);
                if (meta !== null)
                    ownerPid = meta.pid;
            }
        }
    }
    else {
        const rawFile = readSmallNoFollow(lock);
        if (rawFile !== null) {
            const meta = parseLockMeta(rawFile);
            if (meta !== null)
                ownerPid = meta.pid;
        }
    }
    let stale = false;
    if (ownerPid !== null) {
        stale = isPidDead(ownerPid);
    }
    else {
        stale = Date.now() - st.mtimeMs >= LOCK_STALE_MS;
    }
    if (!stale)
        return false;
    // Re-verify inode right before atomic rename-aside so we do not displace a brand-new live lock.
    let cur;
    try {
        cur = lstatSync(lock, { throwIfNoEntry: false });
    }
    catch {
        return false;
    }
    if (cur === undefined)
        return true;
    if (cur.dev !== st.dev || cur.ino !== st.ino || cur.isSymbolicLink())
        return false;
    const staleAside = join(dir, `.config.lock.stale-${process.pid.toString(36)}-${randomBytes(6).toString("hex")}`);
    try {
        renameSync(lock, staleAside);
    }
    catch (error) {
        return absent(error);
    }
    try {
        const movedSt = lstatSync(staleAside, { throwIfNoEntry: false });
        if (movedSt?.isDirectory()) {
            try {
                unlinkSync(join(staleAside, "owner"));
            }
            catch { }
            try {
                rmdirSync(staleAside);
            }
            catch { }
        }
        else if (movedSt !== undefined) {
            try {
                unlinkSync(staleAside);
            }
            catch { }
        }
    }
    catch { }
    if (metaMatchesLock) {
        try {
            const rawMetaAfter = readSmallNoFollow(lockMeta);
            const parsedAfter = rawMetaAfter === null ? null : parseLockMeta(rawMetaAfter);
            if (parsedAfter !== null && parsedAfter.dev === st.dev && parsedAfter.ino === st.ino) {
                unlinkSync(lockMeta);
            }
        }
        catch { }
    }
    return true;
}
function prepareConfigUpdateText(absFile, existingText, updates, opts = {}) {
    const existingEntries = parseExistingEntries(existingText);
    const { cleared, deletes } = clearStaleAuth(existingEntries, updates, opts.deletes);
    if (opts.deletes !== undefined) {
        for (const k of opts.deletes)
            deletes.add(k);
    }
    const nextText = mergeConfigLines(existingText, updates, absFile, deletes, opts.env);
    const nextEntries = parseExistingEntries(nextText, { strict: true });
    validateMergedWireConfig(nextEntries);
    validateMergedAuthAndTransport(nextEntries);
    let hasDirectApiKey = false;
    for (const [k, v] of nextEntries) {
        if (isDirectKeyName(k) && v !== "") {
            hasDirectApiKey = true;
            break;
        }
    }
    const data = Buffer.from(nextText, "utf8");
    if (data.length > MAX_CONFIG_BYTES) {
        throw new SetupError("resulting config file exceeds 1 MiB limit", 2);
    }
    return { cleared, nextText, data, hasDirectApiKey };
}
export function validateConfigUpdate(file, updates, opts = {}) {
    const env = opts.env ?? process.env;
    const absFile = resolve(callerDir(), file);
    if (overlapsPi(absFile, callerDir(), env.HOME)) {
        throw new SetupError(`config path (${absFile}) overlaps ~/.pi`, 2);
    }
    checkParentDirSafe(dirname(absFile), opts.allowMissingDir !== false);
    const existing = readExistingForUpdate(absFile);
    const baseText = existing.stat === null ? (opts.baseTextIfAbsent ?? "") : existing.text;
    prepareConfigUpdateText(absFile, baseText, updates, { deletes: opts.deletes, env });
}
export function updateConfigFileAtomic(file, updates, opts = {}) {
    const env = opts.env ?? process.env;
    const absFile = resolve(callerDir(), file);
    if (overlapsPi(absFile, callerDir(), env.HOME)) {
        throw new SetupError(`config path (${absFile}) overlaps ~/.pi`, 2);
    }
    const dir = dirname(absFile);
    try {
        checkParentDirSafe(dir, opts.createDir !== false);
    }
    catch (error) {
        throw toConfigWriteError(error, absFile);
    }
    const existing = readExistingForUpdate(absFile);
    if (opts.expectedStat !== undefined && !sameStat(existing.stat, opts.expectedStat)) {
        throw new SetupError(`config file ${absFile} was modified concurrently; aborting write`, 2);
    }
    if (opts.expectedSha256 !== undefined && existing.sha256 !== opts.expectedSha256) {
        throw new SetupError(`config file ${absFile} was modified concurrently; aborting write`, 2);
    }
    const { cleared, data, hasDirectApiKey } = prepareConfigUpdateText(absFile, existing.text, updates, {
        deletes: opts.deletes,
        env,
    });
    try {
        if (opts.createDir !== false)
            ensureConfigDir(dir);
        else
            checkParentDirSafe(dir, false);
    }
    catch (error) {
        throw toConfigWriteError(error, absFile);
    }
    let tmpPath = "";
    let fd = -1;
    for (let attempt = 0; attempt < 16; attempt += 1) {
        tmpPath = join(dir, `.config.tmp-${process.pid.toString(36)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
        try {
            fd = openNoFollowSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
            break;
        }
        catch (error) {
            if (error?.code !== "EEXIST") {
                tmpPath = "";
                throw toConfigWriteError(error, absFile);
            }
        }
    }
    if (fd < 0)
        throw new SetupError("failed to create unique temporary config file", 2);
    try {
        let off = 0;
        while (off < data.length) {
            off += writeSync(fd, data, off, data.length - off);
        }
        fsyncSync(fd);
        if (IS_WIN32 && hasDirectApiKey) {
            hardenWindowsDirectKeyAcl(tmpPath);
        }
        // Two setup processes can both pass the final snapshot check before
        // either renames. Serialize only the check and publication, never prompts.
        const lock = `${absFile}.lock`;
        const lockMeta = `${absFile}.lock.meta`;
        let acquired = false;
        for (let lockAttempt = 0; lockAttempt < 2; lockAttempt += 1) {
            try {
                mkdirSync(lock, { mode: 0o700 });
                acquired = true;
                break;
            }
            catch (error) {
                if (error.code !== "EEXIST") {
                    throw toConfigWriteError(error, absFile);
                }
                if (lockAttempt === 0 && tryRecoverStaleConfigLock(lock, lockMeta, dir)) {
                    continue;
                }
                throw new SetupError(`concurrent config update or leftover lock at ${lock}; aborting write`, 2);
            }
        }
        if (!acquired) {
            throw new SetupError(`concurrent config update or leftover lock at ${lock}; aborting write`, 2);
        }
        let metaIno = null;
        try {
            const lockSt = lstatSync(lock, { throwIfNoEntry: false });
            if (lockSt !== undefined && lockSt.isDirectory() && !lockSt.isSymbolicLink()) {
                metaIno = writeLockMeta(lockMeta, lockSt);
            }
        }
        catch { }
        let writtenStat;
        try {
            const latest = readExistingForUpdate(absFile);
            if (!sameSnapshot(latest, existing)) {
                throw new SetupError(`config file ${absFile} was modified concurrently; aborting write`, 2);
            }
            if (IS_WIN32) {
                closeSync(fd);
                fd = -1;
                try {
                    renameWithWinRetry(tmpPath, absFile);
                }
                catch (error) {
                    throw toConfigWriteError(error, absFile);
                }
                tmpPath = "";
                writtenStat = lstatSync(absFile);
            }
            else {
                try {
                    renameSync(tmpPath, absFile);
                }
                catch (error) {
                    throw toConfigWriteError(error, absFile);
                }
                tmpPath = "";
                writtenStat = fstatSync(fd);
                closeSync(fd);
                fd = -1;
                fsyncDirectory(dir);
            }
        }
        finally {
            if (metaIno !== null) {
                try {
                    const curMeta = lstatSync(lockMeta, { throwIfNoEntry: false });
                    if (curMeta !== undefined && curMeta.isFile() && curMeta.ino === metaIno) {
                        unlinkSync(lockMeta);
                    }
                }
                catch { }
            }
            try {
                rmdirSync(lock);
            }
            catch { }
        }
        for (const note of cleared) {
            if (opts.onClear)
                opts.onClear(note);
            else
                process.stderr.write(`ds-worker: ${note}\n`);
        }
        return writtenStat;
    }
    catch (error) {
        throw toConfigWriteError(error, absFile);
    }
    finally {
        if (fd >= 0)
            closeSync(fd);
        if (tmpPath !== "") {
            try {
                unlinkSync(tmpPath);
            }
            catch { }
        }
    }
}
