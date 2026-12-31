import { API_KEY_ENV_NAME_RE, CTRL_RE, ConfigError, isDirectApiKeyName, } from "./config-schema.mjs";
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
