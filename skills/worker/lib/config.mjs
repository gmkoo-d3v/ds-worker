import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, readSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { IS_WIN32, absent, canonicalPath, foldPath, openNoFollowSync, resolveHome } from "./io.mjs";
export { canonicalPath };
export function resolveConfigPath(env = process.env, opts = {}) {
    if (env.DS_CONFIG)
        return env.DS_CONFIG;
    const xdg = opts.xdgConfigHome ?? env.XDG_CONFIG_HOME ?? "";
    if (xdg !== "")
        return join(xdg, "ds-worker", "config");
    const home = opts.home ?? resolveHome(env);
    return join(home, ".config", "ds-worker", "config");
}
export const configPath = resolveConfigPath(process.env);
const MAX_CONFIG_BYTES = 1024 * 1024;
export function realHome() {
    try {
        return userInfo().homedir || "";
    }
    catch {
        return "";
    }
}
export function trustedConfigPath() {
    const home = realHome();
    return home === "" ? "" : join(home, ".config", "ds-worker", "config");
}
export function pathsOverlap(a, b) {
    const na = foldPath(a);
    const nb = foldPath(b);
    if (na === "" || nb === "")
        return false;
    if (!IS_WIN32) {
        if (na === sep || nb === sep)
            return true;
        return na === nb || na.startsWith(`${nb}${sep}`) || nb.startsWith(`${na}${sep}`);
    }
    const normRoot = (r) => (r.startsWith("\\\\") && r.endsWith("\\") ? r.slice(0, -1) : r);
    const ra = normRoot(parse(na).root);
    const rb = normRoot(parse(nb).root);
    if (ra !== "" && rb !== "" && ra !== rb)
        return false;
    if (na === nb)
        return true;
    const aPrefix = na.endsWith(sep) ? na : `${na}${sep}`;
    const bPrefix = nb.endsWith(sep) ? nb : `${nb}${sep}`;
    return na.startsWith(bPrefix) || nb.startsWith(aPrefix);
}
export function overlapsPi(p, baseDir, trustedHome) {
    const candidates = [resolve(baseDir ?? process.cwd(), p), canonicalPath(p, baseDir)];
    const homes = new Set([realHome(), process.env.HOME, IS_WIN32 ? process.env.USERPROFILE : undefined, trustedHome]);
    for (const h of homes) {
        if (!h)
            continue;
        const piRaw = resolve(h, ".pi");
        const piCan = canonicalPath(piRaw);
        for (const c of candidates) {
            if (pathsOverlap(c, piRaw) || pathsOverlap(c, piCan))
                return true;
        }
    }
    return false;
}
export function protectedPaths(stateDir, baseDir) {
    const out = [];
    const add = (p) => {
        if (p !== "")
            out.push(canonicalPath(p, baseDir));
    };
    add(configPath);
    const rh = realHome();
    if (rh !== "")
        add(join(rh, ".config", "ds-worker"));
    if (process.env.XDG_CONFIG_HOME)
        add(join(process.env.XDG_CONFIG_HOME, "ds-worker"));
    add(stateDir);
    return [...new Set(out)];
}
function checkTrustedAncestors(file, home, uid) {
    const stop = resolve(home);
    let dir = dirname(resolve(file));
    for (;;) {
        let st;
        try {
            st = lstatSync(dir);
        }
        catch {
            return false;
        }
        if (st.isSymbolicLink() || !st.isDirectory())
            return false;
        if (!IS_WIN32) {
            if (uid !== undefined && st.uid !== uid)
                return false;
            if ((st.mode & 0o022) !== 0)
                return false;
        }
        if (foldPath(dir) === foldPath(stop))
            return true;
        const parent = dirname(dir);
        if (parent === dir)
            return false;
        dir = parent;
    }
}
function trustedSnapshot(path, ls, active) {
    const stat = active?.stat;
    if (ls && stat && ls.dev === stat.dev && ls.ino === stat.ino && ls.uid === stat.uid
        && ls.mode === stat.mode && ls.size === stat.size && ls.mtimeMs === stat.mtimeMs
        && ls.ctimeMs === stat.ctimeMs)
        return active;
    return readConfigSnapshot(path);
}
export function sandboxPolicy(stateDir, activeSnapshot) {
    const warnings = [];
    const trustedPath = trustedConfigPath();
    const def = process.platform === "darwin" ? "on" : "off";
    if (process.env.DS_WORKER_SANDBOX) {
        warnings.push("DS_WORKER_SANDBOX in the environment is ignored; configure it in the trusted home config instead");
    }
    if (trustedPath !== "" && overlapsPi(trustedPath)) {
        return { value: "on", source: "default", error: "trusted home config overlaps ~/.pi", warnings, trustedPath };
    }
    const activeCan = canonicalPath(configPath);
    const trustedCan = trustedPath === "" ? "" : canonicalPath(trustedPath);
    if (stateDir !== undefined && stateDir !== "") {
        const stateCan = canonicalPath(stateDir);
        if (pathsOverlap(stateCan, activeCan) || (trustedCan !== "" && (pathsOverlap(stateCan, trustedCan) || pathsOverlap(stateCan, canonicalPath(dirname(trustedPath)))))) {
            return { value: "on", source: "default", error: "DS_STATE_DIR must not overlap config path", warnings, trustedPath };
        }
    }
    const isRedirected = trustedCan === "" || foldPath(activeCan) !== foldPath(trustedCan);
    let redirectedRequestedOn = false;
    if (isRedirected) {
        const active = activeSnapshot ?? readConfigSnapshot(configPath);
        if (active.error !== null)
            return { value: def, source: "default", error: active.error, warnings, trustedPath };
        if (active.exists) {
            const val = active.entries.get("DS_WORKER_SANDBOX") ?? "";
            if (val === "off") {
                return { value: "on", source: "default", error: "DS_WORKER_SANDBOX=off is only allowed in the trusted home config, not a redirected config", warnings, trustedPath };
            }
            if (val !== "" && val !== "on") {
                return { value: "on", source: "default", error: "DS_WORKER_SANDBOX must be on or off", warnings, trustedPath };
            }
            if (val === "on")
                redirectedRequestedOn = true;
        }
    }
    if (trustedPath !== "") {
        let ls;
        try {
            ls = lstatSync(trustedPath, { throwIfNoEntry: false });
        }
        catch {
            ls = undefined;
        }
        if (ls?.isSymbolicLink()) {
            return { value: "on", source: "default", error: "trusted home config must not be a symlink", warnings, trustedPath };
        }
        const trusted = trustedSnapshot(trustedPath, ls, isRedirected ? undefined : activeSnapshot);
        if (trusted.error !== null) {
            const denied = isRedirected && /^cannot open config file .*?: (?:EPERM|EACCES)$/.test(trusted.error);
            if (denied && redirectedRequestedOn) {
                return { value: "on", source: "config file", error: null, warnings, trustedPath };
            }
            return { value: def, source: "default", error: denied ? null : trusted.error, warnings, trustedPath };
        }
        if (trusted.stat !== null) {
            const val = trusted.entries.get("DS_WORKER_SANDBOX") ?? "";
            if (val !== "") {
                if (val !== "on" && val !== "off") {
                    return { value: val, source: "config file", error: "DS_WORKER_SANDBOX must be on or off", warnings, trustedPath };
                }
                if (val === "off") {
                    const uid = process.getuid?.();
                    const fileOk = IS_WIN32
                        ? !trusted.stat.isSymbolicLink() && trusted.stat.isFile()
                        : (uid === undefined || trusted.stat.uid === uid) && (trusted.stat.mode & 0o022) === 0;
                    const dirsOk = checkTrustedAncestors(trustedPath, realHome(), uid);
                    if (!fileOk || !dirsOk) {
                        return { value: "on", source: "default", error: "trusted home config failed ownership/permission/symlink checks for DS_WORKER_SANDBOX=off", warnings, trustedPath };
                    }
                }
                if (redirectedRequestedOn && val === "off") {
                    return { value: "on", source: "config file", error: null, warnings, trustedPath };
                }
                return { value: val, source: "config file", error: null, warnings, trustedPath };
            }
        }
    }
    if (redirectedRequestedOn) {
        return { value: "on", source: "config file", error: null, warnings, trustedPath };
    }
    return { value: def, source: "default", error: null, warnings, trustedPath };
}
// ---------------------------------------------------------------------------
// v3 Configuration Schema, Single-FD Snapshot, Key Binding & Redaction (P2a)
// ---------------------------------------------------------------------------
export const V3_ROLES = ["explorer", "reviewer", "worker", "critic", "direct"];
export const EFFORT_LEVELS = ["none", "low", "medium", "high", "max"];
export const VALID_EFFORT_VALUES = new Set([
    ...EFFORT_LEVELS,
    "off",
    "minimal",
    "xhigh",
]);
export const V3_ROLE_SUFFIXES = [
    "MODEL",
    "ENDPOINT",
    "API_KEY",
    "API_KEY_ENV",
    "EFFORT",
    "WIRE",
    "CONTEXT_WINDOW",
    "MAX_OUTPUT_TOKENS",
    "TOKEN_BUDGET",
    "STREAM_OPTIONS_USAGE",
];
export const V3_BASE_KEYS = [
    "DS_MODEL",
    "DS_ENDPOINT",
    "DS_API_KEY",
    "DS_API_KEY_ENV",
    "DS_EFFORT",
    "DS_WIRE",
    "DS_CONTEXT_WINDOW",
    "DS_MAX_OUTPUT_TOKENS",
    "DS_TOKEN_BUDGET",
    "DS_STREAM_OPTIONS_USAGE",
    "DS_IDLE_TIMEOUT",
    "DS_MAX_RUNTIME",
    "DS_STATE_DIR",
    "DS_WORKER_SANDBOX",
    "DS_VERIFY_NETWORK",
    "DS_ALLOW_DOTENV",
];
export const V3_ALL_KEYS = [
    ...V3_BASE_KEYS,
    ...V3_ROLES.flatMap((role) => V3_ROLE_SUFFIXES.map((suffix) => `DS_${role.toUpperCase()}_${suffix}`)),
];
export const V3_LEGACY_KEY_MAP = {
    DS_MODEL_CRITIC: "DS_CRITIC_MODEL",
    DS_MODEL_ENDPOINT: "DS_ENDPOINT",
    DS_MODEL_API_KEY_ENV: "DS_API_KEY_ENV",
};
const API_KEY_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const POSITIVE_INT_RE = /^\d+$/;
const CTRL_RE = /[\r\n\0]/;
export class ConfigError extends Error {
    constructor(message) {
        super(message);
        this.name = "ConfigError";
    }
}
export function parseConfigValue(raw) {
    if (CTRL_RE.test(raw)) {
        return { value: "", error: "config value must not contain CR, LF, or NUL" };
    }
    const trimmed = raw.trim();
    if (trimmed === "")
        return { value: "" };
    const quote = trimmed[0];
    if (quote === '"') {
        let out = "";
        let closed = false;
        let i = 1;
        while (i < trimmed.length) {
            const ch = trimmed[i];
            if (ch === "\\") {
                if (i + 1 >= trimmed.length)
                    return { value: "", error: "unterminated escape in quoted config value" };
                const next = trimmed[i + 1];
                if (next === '"' || next === "\\")
                    out += next;
                else
                    out += `\\${next}`;
                i += 2;
                continue;
            }
            if (ch === '"') {
                closed = true;
                i += 1;
                break;
            }
            out += ch;
            i += 1;
        }
        if (!closed)
            return { value: "", error: "unclosed double-quoted config value" };
        const rest = trimmed.slice(i);
        if (rest !== "" && !/^\s+(#.*)?$/.test(rest) && !/^\s*$/.test(rest)) {
            return { value: "", error: "unexpected trailing characters after double-quoted config value" };
        }
        if (CTRL_RE.test(out))
            return { value: "", error: "config value must not contain CR, LF, or NUL" };
        return { value: out };
    }
    if (quote === "'") {
        const closeIdx = trimmed.indexOf("'", 1);
        if (closeIdx < 0)
            return { value: "", error: "unclosed single-quoted config value" };
        const out = trimmed.slice(1, closeIdx);
        const rest = trimmed.slice(closeIdx + 1);
        if (rest !== "" && !/^\s+(#.*)?$/.test(rest) && !/^\s*$/.test(rest)) {
            return { value: "", error: "unexpected trailing characters after single-quoted config value" };
        }
        if (CTRL_RE.test(out))
            return { value: "", error: "config value must not contain CR, LF, or NUL" };
        return { value: out };
    }
    const unquoted = trimmed.replace(/\s#.*/, "").trim();
    if (CTRL_RE.test(unquoted))
        return { value: "", error: "config value must not contain CR, LF, or NUL" };
    return { value: unquoted };
}
export function serializeConfigValue(value) {
    if (CTRL_RE.test(value)) {
        throw new ConfigError("config value must not contain CR, LF, or NUL");
    }
    if (value === "" || /[\s#"'\\]/.test(value)) {
        const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        return `"${escaped}"`;
    }
    return value;
}
function isDirectApiKeyName(key) {
    return key === "DS_API_KEY" || /^DS_[A-Z]+_API_KEY$/.test(key);
}
export function validateConfigDirAncestors(dirPath, opts = {}) {
    const errMsg = "config directory must be owner-owned, non-symlink, and free of unsafe group/world-writable ancestors";
    if (IS_WIN32) {
        const absDir = isAbsolute(dirPath) ? dirPath : resolve(process.cwd(), dirPath);
        const root = parse(absDir).root;
        if (root === "")
            return errMsg;
        const rest = absDir.slice(root.length);
        let cur = root;
        let sawMissing = false;
        for (const seg of rest.split(/[\\/]/).filter((s) => s !== "")) {
            if (seg === ".")
                continue;
            if (seg === "..") {
                if (sawMissing)
                    return errMsg;
                cur = dirname(cur);
                try {
                    const st = lstatSync(cur);
                    if (st.isSymbolicLink() || !st.isDirectory())
                        return errMsg;
                }
                catch {
                    return errMsg;
                }
                continue;
            }
            const next = cur === root ? `${root}${seg}` : `${cur}${sep}${seg}`;
            if (sawMissing) {
                cur = next;
                continue;
            }
            let st;
            try {
                st = lstatSync(next);
            }
            catch (error) {
                if (opts.allowMissing && absent(error)) {
                    sawMissing = true;
                    cur = next;
                    continue;
                }
                return errMsg;
            }
            if (st.isSymbolicLink() || !st.isDirectory())
                return errMsg;
            cur = next;
        }
        if (!sawMissing) {
            try {
                const finalSt = lstatSync(cur);
                if (finalSt.isSymbolicLink() || !finalSt.isDirectory())
                    return errMsg;
            }
            catch {
                return errMsg;
            }
        }
        return null;
    }
    const uid = process.getuid?.();
    const isSafeOwnerDir = (st) => !st.isSymbolicLink() && st.isDirectory() && (uid === undefined || st.uid === uid) && (st.mode & 0o022) === 0;
    const isSafeRootPrefixDir = (st) => !st.isSymbolicLink() && st.isDirectory() && st.uid === 0 && ((st.mode & 0o022) === 0 || (st.mode & 0o1000) !== 0);
    const rawAbs = isAbsolute(dirPath) ? dirPath : `${process.cwd()}/${dirPath}`;
    const segs = rawAbs.split(sep).filter((s) => s !== "");
    try {
        const rootSt = lstatSync(sep);
        if (!isSafeOwnerDir(rootSt) && !isSafeRootPrefixDir(rootSt))
            return errMsg;
    }
    catch {
        return errMsg;
    }
    let cur = sep;
    let sawMissing = false;
    for (const seg of segs) {
        if (seg === ".")
            continue;
        if (seg === "..") {
            if (sawMissing)
                return errMsg;
            cur = dirname(cur);
            try {
                const st = lstatSync(cur);
                if (!isSafeOwnerDir(st) && !isSafeRootPrefixDir(st))
                    return errMsg;
            }
            catch {
                return errMsg;
            }
            continue;
        }
        const next = cur === sep ? `${sep}${seg}` : `${cur}${sep}${seg}`;
        if (sawMissing) {
            cur = next;
            continue;
        }
        let st;
        try {
            st = lstatSync(next);
        }
        catch (error) {
            if (opts.allowMissing && absent(error)) {
                sawMissing = true;
                cur = next;
                continue;
            }
            return errMsg;
        }
        if (st.isSymbolicLink()) {
            const allowedSysLink = cur === sep && st.uid === 0 && (seg === "var" || seg === "tmp" || seg === "home" || seg === "etc");
            if (!allowedSysLink)
                return errMsg;
            let resolved;
            try {
                resolved = realpathSync.native(next);
            }
            catch {
                return errMsg;
            }
            const resSegs = resolved.split(sep).filter((s) => s !== "");
            let checkDir = sep;
            for (const rseg of resSegs) {
                checkDir = checkDir === sep ? `${sep}${rseg}` : `${checkDir}${sep}${rseg}`;
                try {
                    const rst = lstatSync(checkDir);
                    if (!isSafeRootPrefixDir(rst))
                        return errMsg;
                }
                catch {
                    return errMsg;
                }
            }
            cur = resolved;
            continue;
        }
        if (!isSafeOwnerDir(st) && !isSafeRootPrefixDir(st))
            return errMsg;
        cur = next;
    }
    if (!sawMissing) {
        try {
            const finalSt = lstatSync(cur);
            if (!isSafeOwnerDir(finalSt))
                return errMsg;
        }
        catch {
            return errMsg;
        }
    }
    return null;
}
const SECRET_ENV_PREFIX_RE = /^(?:fw_|sk_|gh[pousr]_|github_pat_|hf_|gsk_|AIza|(?:pk|rk)_(?:live|test)_|npm_)./;
const SECRET_NON_IDENT_PREFIX_RE = /^(?:sk-|xox[baprs]-|glpat-|pypi-|ya29\.|bearer\s)/i;
const AWS_KEY_ID_RE = /^(?:AKIA|ASIA)[A-Za-z0-9]{12,}$/;
export function isSecretLikeEnvName(name, env) {
    if (name === "")
        return false;
    if (!API_KEY_ENV_NAME_RE.test(name))
        return true;
    if (SECRET_NON_IDENT_PREFIX_RE.test(name))
        return true;
    if (SECRET_ENV_PREFIX_RE.test(name))
        return true;
    if (AWS_KEY_ID_RE.test(name))
        return true;
    if (env !== undefined && Object.hasOwn(env, name) && typeof env[name] === "string" && env[name] !== "") {
        return false;
    }
    const us = name.indexOf("_");
    if (us > 0) {
        const prefix = name.slice(0, us);
        const payload = name.slice(us + 1);
        if (/^[a-z][a-z0-9]{0,15}$/.test(prefix)) {
            const hasUpper = /[A-Z]/.test(payload);
            const hasLower = /[a-z]/.test(payload);
            const hasDigit = /\d/.test(payload);
            if (hasUpper && hasLower && payload.length >= 8)
                return true;
            if (!payload.includes("_") && payload.length >= 12 && (hasUpper || hasLower) && hasDigit)
                return true;
        }
        for (const seg of name.split("_")) {
            if (seg.length >= 10 && /[A-Z]/.test(seg) && /[a-z]/.test(seg) && /\d/.test(seg))
                return true;
        }
    }
    else if (name.length >= 20) {
        const hasUpper = /[A-Z]/.test(name);
        const hasLower = /[a-z]/.test(name);
        const hasDigit = /\d/.test(name);
        if ((hasUpper && hasLower) || ((hasUpper || hasLower) && hasDigit))
            return true;
    }
    return false;
}
export function maskApiKeyEnvName(name, env) {
    if (name === "")
        return "";
    if (!API_KEY_ENV_NAME_RE.test(name) || isSecretLikeEnvName(name, env)) {
        return "[redacted-invalid-or-secret-like]";
    }
    return name;
}
export function resolveStateDirFromSnapshot(snapshot, env = process.env) {
    const home = resolveHome(env);
    const rawEnv = typeof env.DS_STATE_DIR === "string" && env.DS_STATE_DIR !== "" ? env.DS_STATE_DIR : "";
    const rawFile = snapshot.entries.get("DS_STATE_DIR") ?? "";
    const defaultBase = env.XDG_STATE_HOME || join(home, ".local", "state");
    const raw = rawEnv !== "" ? rawEnv : (rawFile !== "" ? rawFile : join(defaultBase, "ds-worker"));
    if (raw === "~")
        return home;
    if (raw.startsWith("~/"))
        return join(home, raw.slice(2));
    if (IS_WIN32 && raw.startsWith("~\\"))
        return join(home, raw.slice(2));
    return raw;
}
const WIN_ACL_CHECK_SCRIPT = [
    "$ErrorActionPreference='Stop'",
    "$cur=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    "$acl=[System.IO.File]::GetAccessControl($env:DS_ACL_PATH)",
    "$owner=$acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value",
    "$allows=@($acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | Where-Object { $_.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow } | ForEach-Object { $_.IdentityReference.Value })",
    "[PSCustomObject]@{cur=$cur;owner=$owner;allows=$allows} | ConvertTo-Json -Compress",
].join(";");
function checkWindowsDirectKeyAcl(file) {
    const errMsg = "config file with direct API key has overly broad NTFS permissions; run 'ds-worker setup' to restrict ACL to current user or use DS_API_KEY_ENV";
    const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WIN_ACL_CHECK_SCRIPT], {
        env: { ...process.env, DS_ACL_PATH: file },
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
    });
    if (res.error !== undefined || res.status !== 0 || typeof res.stdout !== "string") {
        return errMsg;
    }
    let parsed;
    try {
        parsed = JSON.parse(res.stdout.trim());
    }
    catch {
        return errMsg;
    }
    if (typeof parsed.cur !== "string" || parsed.cur === "" || typeof parsed.owner !== "string" || parsed.owner === "") {
        return errMsg;
    }
    const allowedSids = new Set([parsed.cur, "S-1-5-18", "S-1-5-32-544"]);
    if (!allowedSids.has(parsed.owner))
        return errMsg;
    const allowsRaw = Array.isArray(parsed.allows)
        ? parsed.allows
        : (typeof parsed.allows === "string" ? [parsed.allows] : []);
    if (allowsRaw.length === 0)
        return errMsg;
    for (const sid of allowsRaw) {
        if (typeof sid !== "string" || !allowedSids.has(sid))
            return errMsg;
    }
    return null;
}
function checkDirectKeySecurity(file, stat) {
    if (IS_WIN32) {
        const absFile = isAbsolute(file) ? file : resolve(process.cwd(), file);
        if (validateConfigDirAncestors(dirname(absFile)) !== null) {
            return "config file with direct API key must be non-symlink in a safe non-symlink directory";
        }
        return checkWindowsDirectKeyAcl(absFile);
    }
    const errMsg = "config file with direct API key must be owner-only mode 0600, non-symlink, in a non-group/world-writable directory";
    const uid = process.getuid?.();
    if (uid !== undefined && stat.uid !== uid) {
        return "config file with direct API key must be owned by the current user";
    }
    if ((stat.mode & 0o777) !== 0o600) {
        return errMsg;
    }
    return validateConfigDirAncestors(dirname(isAbsolute(file) ? file : `${process.cwd()}/${file}`)) === null ? null : errMsg;
}
export function readConfigSnapshot(file = configPath) {
    const entries = new Map();
    const presentKeys = new Set();
    const warnings = [];
    let fd;
    try {
        fd = openNoFollowSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    }
    catch (error) {
        const code = error?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
            return { path: file, exists: false, entries, presentKeys, warnings, stat: null, hasDirectApiKey: false, error: null };
        }
        if (code === "ELOOP") {
            return { path: file, exists: true, entries, presentKeys, warnings, stat: null, hasDirectApiKey: false, error: `config file must not be a symlink: ${file}` };
        }
        return { path: file, exists: true, entries, presentKeys, warnings, stat: null, hasDirectApiKey: false, error: `cannot open config file ${file}: ${code ?? String(error)}` };
    }
    let stat;
    let text;
    try {
        stat = fstatSync(fd);
        if (!stat.isFile()) {
            return { path: file, exists: true, entries, presentKeys, warnings, stat, hasDirectApiKey: false, error: `config file must be a regular file: ${file}` };
        }
        const parts = [];
        const buf = Buffer.alloc(64 * 1024);
        let total = 0;
        const limit = MAX_CONFIG_BYTES + 1;
        while (total < limit) {
            const n = readSync(fd, buf, 0, Math.min(buf.length, limit - total), null);
            if (n === 0)
                break;
            parts.push(Buffer.from(buf.subarray(0, n)));
            total += n;
        }
        if (total > MAX_CONFIG_BYTES) {
            return { path: file, exists: true, entries, presentKeys, warnings, stat, hasDirectApiKey: false, error: "config file exceeds 1 MiB limit" };
        }
        text = Buffer.concat(parts).toString("utf8");
    }
    catch (error) {
        return { path: file, exists: true, entries, presentKeys, warnings, stat: null, hasDirectApiKey: false, error: `cannot read config file ${file}: ${error instanceof Error ? error.message : String(error)}` };
    }
    finally {
        closeSync(fd);
    }
    let hasDirectApiKey = false;
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
        const rawLine = lines[i].replace(/\r$/, "");
        const trimmed = rawLine.trim();
        if (trimmed === "" || trimmed.startsWith("#"))
            continue;
        const eq = rawLine.indexOf("=");
        if (eq < 0)
            continue;
        const key = rawLine.slice(0, eq).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
            continue;
        const parsed = parseConfigValue(rawLine.slice(eq + 1));
        if (parsed.error !== undefined) {
            entries.clear();
            presentKeys.clear();
            return { path: file, exists: true, entries, presentKeys, warnings, stat, hasDirectApiKey: false, error: `line ${i + 1} (${key}): ${parsed.error}` };
        }
        if (presentKeys.has(key)) {
            warnings.push(`duplicate key '${key}' in ${file}; using last value`);
        }
        presentKeys.add(key);
        entries.set(key, parsed.value);
        if (isDirectApiKeyName(key) && parsed.value !== "") {
            hasDirectApiKey = true;
        }
    }
    let securityError = null;
    if (hasDirectApiKey) {
        securityError = checkDirectKeySecurity(file, stat);
    }
    return { path: file, exists: true, entries, presentKeys, warnings, stat, hasDirectApiKey, error: securityError };
}
export function evaluateVerifyNetworkPolicy(opts) {
    const warnings = [];
    const { activePath, activeSnapshot, trustedPath, trustedHome, envValue, stateDir, uid } = opts;
    if (envValue) {
        warnings.push("DS_VERIFY_NETWORK in the environment is ignored; configure it in the trusted home config instead");
    }
    if (trustedPath !== "" && overlapsPi(trustedPath, undefined, trustedHome)) {
        return { value: "none", source: "default", error: "trusted home config overlaps ~/.pi", warnings, trustedPath };
    }
    const activeCan = canonicalPath(activePath);
    const trustedCan = trustedPath === "" ? "" : canonicalPath(trustedPath);
    if (stateDir !== undefined && stateDir !== "") {
        const stateCan = canonicalPath(stateDir);
        if (pathsOverlap(stateCan, activeCan) || (trustedCan !== "" && (pathsOverlap(stateCan, trustedCan) || pathsOverlap(stateCan, canonicalPath(dirname(trustedPath)))))) {
            return { value: "none", source: "default", error: "DS_STATE_DIR must not overlap config path", warnings, trustedPath };
        }
    }
    const isRedirected = trustedCan === "" || foldPath(activeCan) !== foldPath(trustedCan);
    if (isRedirected) {
        const active = activeSnapshot ?? readConfigSnapshot(activePath);
        warnings.push(...active.warnings);
        if (active.error !== null) {
            return { value: "none", source: "default", error: active.error, warnings, trustedPath };
        }
        if (active.exists && active.presentKeys.has("DS_VERIFY_NETWORK")) {
            const val = active.entries.get("DS_VERIFY_NETWORK") ?? "";
            if (val === "loopback") {
                return { value: "none", source: "default", error: "DS_VERIFY_NETWORK=loopback is only allowed in the trusted home config, not a redirected config", warnings, trustedPath };
            }
            if (val !== "" && val !== "none") {
                return { value: "none", source: "default", error: "DS_VERIFY_NETWORK must be none or loopback", warnings, trustedPath };
            }
        }
    }
    if (trustedPath !== "") {
        let ls;
        try {
            ls = lstatSync(trustedPath, { throwIfNoEntry: false });
        }
        catch {
            ls = undefined;
        }
        if (ls?.isSymbolicLink()) {
            return { value: "none", source: "default", error: "trusted home config must not be a symlink", warnings, trustedPath };
        }
        const trusted = trustedSnapshot(trustedPath, ls, isRedirected ? undefined : activeSnapshot);
        if (isRedirected
            && trusted.error !== null
            && /^cannot open config file .*?: (?:EPERM|EACCES)$/.test(trusted.error)) {
            return { value: "none", source: "default", error: null, warnings, trustedPath };
        }
        warnings.push(...trusted.warnings);
        if (trusted.error !== null) {
            return { value: "none", source: "default", error: trusted.error, warnings, trustedPath };
        }
        if (trusted.exists && trusted.presentKeys.has("DS_VERIFY_NETWORK")) {
            const val = trusted.entries.get("DS_VERIFY_NETWORK") ?? "";
            if (val !== "") {
                if (val !== "none" && val !== "loopback") {
                    return { value: "none", source: "config file", error: "DS_VERIFY_NETWORK must be none or loopback", warnings, trustedPath };
                }
                if (val === "loopback") {
                    const st = trusted.stat;
                    const fileOk = IS_WIN32
                        ? st !== null && !st.isSymbolicLink() && st.isFile()
                        : st !== null && (uid === undefined || st.uid === uid) && (st.mode & 0o022) === 0;
                    const dirsOk = checkTrustedAncestors(trustedPath, trustedHome, uid);
                    if (!fileOk || !dirsOk) {
                        return { value: "none", source: "default", error: "trusted home config failed ownership/permission/symlink checks for DS_VERIFY_NETWORK=loopback", warnings, trustedPath };
                    }
                }
                return { value: val, source: "config file", error: null, warnings, trustedPath };
            }
        }
    }
    return { value: "none", source: "default", error: null, warnings, trustedPath };
}
export function verifyNetworkPolicy(stateDir, activeSnapshot) {
    return evaluateVerifyNetworkPolicy({
        activePath: activeSnapshot?.path ?? configPath,
        activeSnapshot,
        trustedPath: trustedConfigPath(),
        trustedHome: realHome(),
        envValue: process.env.DS_VERIFY_NETWORK,
        stateDir,
        uid: process.getuid?.(),
    });
}
export function detectLegacyV2Config(snapshot, env = process.env) {
    const hasV3Endpoint = (snapshot.entries.get("DS_ENDPOINT") ?? "") !== "" || (env.DS_ENDPOINT ?? "") !== "";
    if (hasV3Endpoint)
        return { isLegacy: false, legacyKeys: [], guidance: "" };
    const legacyKeys = [];
    for (const key of Object.keys(V3_LEGACY_KEY_MAP)) {
        if ((snapshot.entries.get(key) ?? "") !== "" || (env[key] ?? "") !== "") {
            legacyKeys.push(key);
        }
    }
    if (legacyKeys.length === 0)
        return { isLegacy: false, legacyKeys: [], guidance: "" };
    const mappings = legacyKeys.map((k) => `${k} -> ${V3_LEGACY_KEY_MAP[k]}`).join(", ");
    return {
        isLegacy: true,
        legacyKeys,
        guidance: `Legacy v2 config key(s) detected (${mappings}). Run 'ds-worker setup' or rename them to v3 keys (with DS_ENDPOINT separate from DS_MODEL).`,
    };
}
const SENSITIVE_QUERY_TOKENS = new Set([
    "apikey",
    "authorization",
    "password",
    "passwd",
    "pwd",
    "secret",
    "credential",
    "credentials",
    "passphrase",
    "bearer",
    "jwt",
]);
const SENSITIVE_QUERY_LAST_TOKENS = new Set(["auth", "sig", "signature"]);
const SENSITIVE_QUERY_QUALIFIERS = new Set([
    "api",
    "app",
    "access",
    "auth",
    "client",
    "private",
    "secret",
    "session",
    "refresh",
    "id",
    "subscription",
    "credential",
    "credentials",
    "sig",
    "signature",
    "token",
    "key",
    "bearer",
    "oauth",
    "jwt",
]);
export function isSensitiveEndpointQueryKey(key) {
    const tokens = key
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
        .split(/[-_.\s]+/)
        .map((t) => t.toLowerCase())
        .filter((t) => t !== "");
    if (tokens.length === 0)
        return false;
    if (tokens.some((t) => SENSITIVE_QUERY_TOKENS.has(t)))
        return true;
    const last = tokens[tokens.length - 1] ?? "";
    if (SENSITIVE_QUERY_LAST_TOKENS.has(last))
        return true;
    if (last === "key" || last === "token") {
        if (tokens.length === 1)
            return true;
        if (tokens.slice(0, -1).some((t) => SENSITIVE_QUERY_QUALIFIERS.has(t)))
            return true;
    }
    return false;
}
export function normalizeEndpointForBinding(raw, opts) {
    if (raw === "" || CTRL_RE.test(raw))
        throw new ConfigError("invalid endpoint URL");
    let url;
    try {
        url = new URL(raw);
    }
    catch {
        throw new ConfigError("invalid endpoint URL");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new ConfigError("endpoint must use http:// or https://");
    }
    if (url.hostname === "" || url.port === "0") {
        throw new ConfigError("endpoint must have a valid host and port");
    }
    if (opts?.strict !== false) {
        if (url.username !== "" || url.password !== "") {
            throw new ConfigError("endpoint must not contain userinfo");
        }
        for (const key of url.searchParams.keys()) {
            if (isSensitiveEndpointQueryKey(key)) {
                throw new ConfigError(`endpoint query parameter '${key}' is forbidden`);
            }
        }
    }
    const portNum = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        throw new ConfigError("endpoint must have a valid host and port");
    }
    const path = url.pathname.replace(/\/+$/, "");
    return `${url.protocol}//${url.hostname.toLowerCase()}:${portNum}${path}`;
}
function checkNoCtrl(label, value) {
    if (CTRL_RE.test(value)) {
        throw new ConfigError(`${label} must not contain CR, LF, or NUL`);
    }
}
export function normalizeEffort(label, raw) {
    checkNoCtrl(label, raw);
    if (raw === "")
        return "";
    const trimmed = raw.trim().toLowerCase();
    if (!VALID_EFFORT_VALUES.has(trimmed)) {
        throw new ConfigError(`invalid ${label} '${raw}' (expected none|low|medium|high|max|off|minimal|xhigh)`);
    }
    return trimmed;
}
function parsePositiveInt(label, raw) {
    if (!POSITIVE_INT_RE.test(raw)) {
        throw new ConfigError(`${label} must be a positive integer`);
    }
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n <= 0) {
        throw new ConfigError(`${label} must be a positive integer`);
    }
    return n;
}
function layerFromMap(name, prefix, getter) {
    const get = (suffix) => {
        const res = getter(`${prefix}${suffix}`);
        if (res.present)
            checkNoCtrl(`${prefix}${suffix}`, res.value);
        return res;
    };
    const model = get("MODEL");
    // Defer control-character validation on ENDPOINT to layer resolution so a valid
    // higher-layer override can supersede a malformed lower-layer endpoint (while
    // preventing the malformed lower layer from establishing a credential binding).
    const endpoint = getter(`${prefix}ENDPOINT`);
    const apiKey = get("API_KEY");
    const apiKeyEnv = get("API_KEY_ENV");
    const effort = get("EFFORT");
    const wire = get("WIRE");
    const contextWindow = get("CONTEXT_WINDOW");
    const maxOutputTokens = get("MAX_OUTPUT_TOKENS");
    const tokenBudget = get("TOKEN_BUDGET");
    const streamOptionsUsage = get("STREAM_OPTIONS_USAGE");
    return {
        name,
        model: model.value || undefined,
        endpoint: endpoint.value || undefined,
        endpointLabel: `${prefix}ENDPOINT`,
        hasApiKey: apiKey.present,
        apiKey: apiKey.value,
        hasApiKeyEnv: apiKeyEnv.present,
        apiKeyEnv: apiKeyEnv.value,
        effort: effort.value || undefined,
        wire: wire.value || undefined,
        contextWindow: contextWindow.value || undefined,
        maxOutputTokens: maxOutputTokens.value || undefined,
        tokenBudget: tokenBudget.value || undefined,
        streamOptionsUsage: streamOptionsUsage.value || undefined,
    };
}
function safeNormalize(endpoint) {
    try {
        return endpoint === undefined ? "" : normalizeEndpointForBinding(endpoint);
    }
    catch (error) {
        if (error instanceof ConfigError)
            return "";
        throw error;
    }
}
export function resolveRoleConfig(role, snapshot, cli = {}, env = process.env) {
    if (snapshot.error !== null)
        throw new ConfigError(snapshot.error);
    if (cli.effort !== undefined && cli.variant !== undefined && cli.effort !== "" && cli.variant !== "" && cli.effort !== cli.variant) {
        throw new ConfigError("conflicting --effort and --variant flags");
    }
    const rolePrefix = `DS_${role.toUpperCase()}_`;
    const fromSnapshot = (key) => ({
        present: snapshot.presentKeys.has(key),
        value: snapshot.entries.get(key) ?? "",
    });
    const fromEnv = (key) => {
        const present = Object.hasOwn(env, key) && env[key] !== undefined;
        return { present, value: present ? env[key] : "" };
    };
    const cliEffort = cli.effort || cli.variant || undefined;
    if (cli.model !== undefined)
        checkNoCtrl("--model", cli.model);
    if (cli.apiKeyEnv !== undefined)
        checkNoCtrl("--api-key-env", cli.apiKeyEnv);
    if (cliEffort !== undefined)
        checkNoCtrl("--effort", cliEffort);
    if (cli.wire !== undefined)
        checkNoCtrl("--wire", cli.wire);
    const cliLayer = {
        name: "cli",
        model: cli.model || undefined,
        endpoint: cli.endpoint || undefined,
        endpointLabel: "--endpoint",
        hasApiKey: false,
        apiKey: "",
        hasApiKeyEnv: cli.apiKeyEnv !== undefined,
        apiKeyEnv: cli.apiKeyEnv ?? "",
        effort: cliEffort,
        wire: cli.wire || undefined,
    };
    const baseFile = layerFromMap("base_file", "DS_", fromSnapshot);
    const baseEnv = layerFromMap("base_env", "DS_", fromEnv);
    const layers = [
        baseFile,
        baseEnv,
        layerFromMap("role_file", rolePrefix, fromSnapshot),
        layerFromMap("role_env", rolePrefix, fromEnv),
        cliLayer,
    ];
    let model = "";
    let endpoint = "";
    let normalizedEndpoint = "";
    let apiKey = "";
    let apiKeyEnv = "";
    let effort = "";
    let wireRaw = "chat";
    let contextWindow = null;
    let contextWindowExplicit = false;
    let maxOutputTokens = 8192;
    let tokenBudget = 400_000;
    let streamOptionsUsageRaw = "auto";
    for (let idx = 0; idx < layers.length; idx += 1) {
        const layer = layers[idx];
        if (layer.model !== undefined)
            model = layer.model;
        if (layer.effort !== undefined)
            effort = layer.effort;
        if (layer.wire !== undefined)
            wireRaw = layer.wire;
        if (layer.contextWindow !== undefined) {
            contextWindow = parsePositiveInt(`${layer.name} CONTEXT_WINDOW`, layer.contextWindow);
            contextWindowExplicit = true;
        }
        if (layer.maxOutputTokens !== undefined) {
            maxOutputTokens = parsePositiveInt(`${layer.name} MAX_OUTPUT_TOKENS`, layer.maxOutputTokens);
        }
        if (layer.tokenBudget !== undefined) {
            tokenBudget = parsePositiveInt(`${layer.name} TOKEN_BUDGET`, layer.tokenBudget);
        }
        if (layer.streamOptionsUsage !== undefined) {
            streamOptionsUsageRaw = layer.streamOptionsUsage;
        }
        if (layer.endpoint !== undefined) {
            // A superseded URL (including one with control characters, userinfo, or forbidden query
            // secrets) can establish equivalence only if valid; an active URL with userinfo or
            // query secrets still clears prior binding and defers HTTP refusal to validateV3Endpoint.
            const hasLaterEndpoint = layers.slice(idx + 1).some((l) => l.endpoint !== undefined);
            if (!hasLaterEndpoint) {
                checkNoCtrl(layer.endpointLabel ?? `${layer.name} ENDPOINT`, layer.endpoint);
                normalizeEndpointForBinding(layer.endpoint, { strict: false });
            }
            const nextNorm = safeNormalize(layer.endpoint);
            if (nextNorm === "" || nextNorm !== normalizedEndpoint) {
                apiKey = "";
                apiKeyEnv = "";
            }
            endpoint = layer.endpoint;
            normalizedEndpoint = nextNorm;
        }
        if (layer.hasApiKey || layer.hasApiKeyEnv) {
            // An intervening base_env destination invalidates both file credentials and clears.
            if (layer.name === "role_file" && layer.endpoint === undefined) {
                const bound = safeNormalize(baseFile.endpoint);
                if (baseFile.endpoint !== undefined ? (bound === "" || bound !== normalizedEndpoint) : normalizedEndpoint !== "") {
                    continue;
                }
            }
            if (layer.hasApiKey && layer.apiKey !== "" && layer.hasApiKeyEnv && layer.apiKeyEnv !== "") {
                throw new ConfigError(`${layer.name}: API_KEY and API_KEY_ENV cannot both be set in the same layer`);
            }
            if (layer.hasApiKey && layer.apiKey !== "") {
                apiKey = layer.apiKey;
                apiKeyEnv = "";
            }
            else if (layer.hasApiKeyEnv && layer.apiKeyEnv !== "") {
                if (!API_KEY_ENV_NAME_RE.test(layer.apiKeyEnv) || isSecretLikeEnvName(layer.apiKeyEnv, env)) {
                    throw new ConfigError(`${layer.name}: invalid API_KEY_ENV variable name '${maskApiKeyEnvName(layer.apiKeyEnv, env)}'`);
                }
                apiKey = "";
                apiKeyEnv = layer.apiKeyEnv;
            }
            else {
                // Explicit empty API_KEY="" or API_KEY_ENV="" clears inherited credentials
                apiKey = "";
                apiKeyEnv = "";
            }
        }
    }
    if (apiKeyEnv !== "") {
        const resolved = Object.hasOwn(env, apiKeyEnv) && typeof env[apiKeyEnv] === "string" ? env[apiKeyEnv] : undefined;
        if (resolved === undefined || resolved === "") {
            throw new ConfigError(`API_KEY_ENV variable '${maskApiKeyEnvName(apiKeyEnv, env)}' is unset or empty`);
        }
        checkNoCtrl(apiKeyEnv, resolved);
        apiKey = resolved;
    }
    if (effort !== "") {
        effort = normalizeEffort("EFFORT", effort);
    }
    if (wireRaw !== "chat" && wireRaw !== "responses") {
        throw new ConfigError(`invalid WIRE mode '${wireRaw}' (expected 'chat' or 'responses')`);
    }
    if (wireRaw === "responses" && role !== "critic" && role !== "direct") {
        throw new ConfigError(`wire=responses is only allowed for critic and direct roles (got '${role}')`);
    }
    if (streamOptionsUsageRaw !== "auto" && streamOptionsUsageRaw !== "on" && streamOptionsUsageRaw !== "off") {
        throw new ConfigError(`invalid STREAM_OPTIONS_USAGE '${streamOptionsUsageRaw}' (expected 'auto', 'on', or 'off')`);
    }
    if (!contextWindowExplicit && role !== "critic" && role !== "direct") {
        contextWindow = 131_072;
    }
    return {
        role,
        model,
        endpoint,
        normalizedEndpoint,
        apiKey,
        apiKeyEnv,
        effort,
        wire: wireRaw,
        contextWindow,
        contextWindowExplicit,
        maxOutputTokens,
        tokenBudget,
        streamOptionsUsage: streamOptionsUsageRaw,
    };
}
export function collectSecretValues(snapshot, env = process.env, extraSecrets = []) {
    const secrets = new Set();
    const add = (value) => {
        if (value !== undefined && value !== "")
            secrets.add(value);
    };
    const addEnvVar = (varName) => {
        if (varName === "")
            return;
        if (!API_KEY_ENV_NAME_RE.test(varName) || isSecretLikeEnvName(varName, env)) {
            add(varName);
        }
        if (API_KEY_ENV_NAME_RE.test(varName) && Object.hasOwn(env, varName) && typeof env[varName] === "string") {
            add(env[varName]);
        }
    };
    for (const [k, v] of snapshot.entries) {
        if (isDirectApiKeyName(k))
            add(v);
        if (k === "DS_API_KEY_ENV" || /^DS_[A-Z]+_API_KEY_ENV$/.test(k)) {
            addEnvVar(v);
        }
    }
    for (const k of Object.keys(env)) {
        const v = env[k];
        if (v === undefined || v === "")
            continue;
        if (isDirectApiKeyName(k))
            add(v);
        if (k === "DS_API_KEY_ENV" || /^DS_[A-Z]+_API_KEY_ENV$/.test(k)) {
            addEnvVar(v);
        }
    }
    for (const s of extraSecrets)
        add(s);
    return [...secrets];
}
const ROOT_SCHEMA_STRINGS = new Set([
    "role", "outcome", "execution", "verdict", "status", "patch_sha256", "base_tree", "work_tree",
    "state", "run", "patch", "raw_log", "stderr_log", "work_dir", "target",
]);
const NESTED_SCHEMA_STRINGS = new Map([
    ["verify", new Set(["log"])],
    ["verify_changes", new Set(["state", "diff_path"])],
]);
const ROOT_APPLY_PATH_LISTS = new Set(["changed_files"]);
const NESTED_APPLY_PATH_LISTS = new Map([
    ["verify_changes", new Set(["paths", "ignored"])],
]);
function isStructuralSlot(segments, item, preserveApplyPaths) {
    if (segments.length === 1) {
        const k0 = segments[0];
        if (typeof item === "string" && ROOT_SCHEMA_STRINGS.has(k0))
            return true;
        return preserveApplyPaths && ROOT_APPLY_PATH_LISTS.has(k0)
            && Array.isArray(item) && item.every((v) => typeof v === "string");
    }
    if (segments.length === 2) {
        const [k0, k1] = segments;
        if (typeof item === "string" && NESTED_SCHEMA_STRINGS.get(k0)?.has(k1) === true)
            return true;
        return preserveApplyPaths && NESTED_APPLY_PATH_LISTS.get(k0)?.has(k1) === true
            && Array.isArray(item) && item.every((v) => typeof v === "string");
    }
    return false;
}
const VERIFY_CHANGES_FAILED_PREFIX = "verify_changes failed: ";
function redactJsonValueAt(value, redact, preserveApplyPaths, segments) {
    if (typeof value === "string")
        return redact(value);
    if (Array.isArray(value)) {
        if (segments !== null && segments.length === 1 && segments[0] === "errors") {
            return value.map((item) => {
                if (typeof item === "string" && item.startsWith(VERIFY_CHANGES_FAILED_PREFIX)) {
                    return `${VERIFY_CHANGES_FAILED_PREFIX}${redact(item.slice(VERIFY_CHANGES_FAILED_PREFIX.length))}`;
                }
                return redactJsonValueAt(item, redact, preserveApplyPaths, null);
            });
        }
        return value.map((item) => redactJsonValueAt(item, redact, preserveApplyPaths, null));
    }
    if (value !== null && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => {
            const nextSegments = segments === null ? null : [...segments, key];
            // apply compares changed_files with Git, and verification requires
            // unique, disjoint path lists in private result.json. Public stdout
            // redacts those lists unless preserveApplyPaths is explicitly enabled.
            const structural = nextSegments !== null && isStructuralSlot(nextSegments, item, preserveApplyPaths);
            return [key, structural ? item : redactJsonValueAt(item, redact, preserveApplyPaths, nextSegments)];
        }));
    }
    return value;
}
export function redactJsonValue(value, redact, opts) {
    return redactJsonValueAt(value, redact, opts?.preserveApplyPaths === true, []);
}
function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----(?:(?!-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----)[\s\S])*?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
const BEARER_PROSE_WORDS = new Set(["authentication", "authorization", "credentials", "verification", "validation", "middleware", "challenge"]);
const BEARER_TOKEN_RE = /\b(Bearer[ \t]+)([A-Za-z0-9._\-+/=]{8,})/gi;
const SK_TOKEN_RE = /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{16,}/g;
const FW_TOKEN_RE = /(?<![A-Za-z0-9_-])fw_[A-Za-z0-9_-]{16,}/g;
const GH_TOKEN_RE = /(?<![A-Za-z0-9_-])gh[pousr]_[A-Za-z0-9_]{20,}/g;
const GH_PAT_RE = /(?<![A-Za-z0-9_-])github_pat_[A-Za-z0-9_]{20,}/g;
const AWS_KEY_RE = /(?<![A-Za-z0-9_-])AKIA[0-9A-Z]{16}(?![A-Za-z0-9_-])/g;
function redactCredentialPatterns(text) {
    return text
        .replace(PEM_PRIVATE_KEY_RE, "[REDACTED]")
        .replace(BEARER_TOKEN_RE, (m, p, token) => (BEARER_PROSE_WORDS.has(token.toLowerCase()) ? m : `${p}[REDACTED]`))
        .replace(SK_TOKEN_RE, "[REDACTED]")
        .replace(FW_TOKEN_RE, "[REDACTED]")
        .replace(GH_TOKEN_RE, "[REDACTED]")
        .replace(GH_PAT_RE, "[REDACTED]")
        .replace(AWS_KEY_RE, "[REDACTED]");
}
const DUMMY_API_KEY_VALUES = new Set([
    "local",
    "test",
    "none",
    "null",
    "dummy",
    "vllm",
    "ollama",
    "lmstudio",
    "lm-studio",
    "token",
    "apikey",
    "api-key",
    "secret",
    "changeme",
    "placeholder",
    "not-needed",
    "no-key",
    "anything",
]);
export function parseAllowDotenv(raw, sourceLabel = "DS_ALLOW_DOTENV") {
    if (raw === "")
        return "default";
    if (CTRL_RE.test(raw)) {
        throw new ConfigError(`${sourceLabel} must be 1|true|yes|on|0|false|no|off`);
    }
    const normalized = raw.trim().toLowerCase();
    if (normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on") {
        return "allow";
    }
    if (normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off") {
        return "block";
    }
    throw new ConfigError(`${sourceLabel} must be 1|true|yes|on|0|false|no|off`);
}
export function resolveAllowDotenv(snapshot, cliAllowDotenv, env = process.env) {
    const envRaw = Object.hasOwn(env, "DS_ALLOW_DOTENV") && env.DS_ALLOW_DOTENV !== undefined
        ? env.DS_ALLOW_DOTENV
        : "";
    const cfgRaw = snapshot.entries.get("DS_ALLOW_DOTENV") ?? "";
    const effectiveRaw = envRaw !== "" ? envRaw : cfgRaw;
    const parsed = parseAllowDotenv(effectiveRaw, "DS_ALLOW_DOTENV");
    if (cliAllowDotenv)
        return "allow";
    return parsed;
}
export function shouldBlockProjectSecrets(policy, isLoopbackEndpoint) {
    if (policy === "allow")
        return false;
    if (policy === "block")
        return true;
    return !isLoopbackEndpoint;
}
export function findDummyOrShortApiKeyReason(key) {
    if (key === "")
        return null;
    if (DUMMY_API_KEY_VALUES.has(key.trim().toLowerCase())) {
        return `matches a common placeholder value (${key.length} chars)`;
    }
    if (key.length < 8) {
        return `is shorter than 8 characters (${key.length} chars)`;
    }
    return null;
}
export function buildRedactor(secrets) {
    const variants = new Set();
    for (const secret of secrets) {
        if (!secret)
            continue;
        const jsonEsc = JSON.stringify(secret).slice(1, -1);
        const slashEsc = jsonEsc.replace(/\//g, "\\/");
        const doubleJsonEsc = JSON.stringify(jsonEsc).slice(1, -1);
        let uriEsc = "";
        try {
            uriEsc = encodeURIComponent(secret);
        }
        catch {
            uriEsc = "";
        }
        for (const v of [secret, uriEsc, jsonEsc, slashEsc, doubleJsonEsc]) {
            if (v)
                variants.add(v);
        }
    }
    const ordered = [...variants].sort((a, b) => b.length - a.length);
    if (ordered.length === 0)
        return (text) => redactCredentialPatterns(text);
    const pattern = new RegExp(ordered.map(escapeRegExp).join("|"), "g");
    return (text) => redactCredentialPatterns(text.replace(pattern, () => "[REDACTED]"));
}
