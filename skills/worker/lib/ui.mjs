import { randomBytes, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { V3_ROLES, buildRedactor, canonicalPath, collectSecretValues, configPath as defaultConfigPath, isSecretLikeEnvName, maskApiKeyEnvName, normalizeEndpointForBinding, overlapsPi, parseAllowDotenv, readConfigSnapshot, resolveConfigPath, trustedConfigPath, validateConfigDirAncestors, } from "./config.mjs";
import { CONNECT_TOOLS, applyConnectAction, getConnectStatuses } from "./connect.mjs";
import { FIREWORKS_MODEL_CONTEXTS } from "./fireworks-catalog.mjs";
import { HttpClientError, probeModels } from "./http-client.mjs";
import { IS_WIN32, callerDir, foldPath, resolveHome } from "./io.mjs";
import { SETUP_PRESETS, SetupError, updateConfigFileAtomic } from "./setup.mjs";
import { renderHtml } from "./ui-html.mjs";
const MAX_BODY_BYTES = 64 * 1024;
const MAX_CONCURRENT_PROBES = 2;
const MAX_CONCURRENT_DOCTORS = 2;
const SESSION_COOKIE = "ds_ui_session";
const UI_USAGE = `usage: ds-worker ui [options]
  --port <n>        port on 127.0.0.1 (default: 0 = random free port)
  --no-open         do not open the browser automatically
  --config <path>   target config file (default: ${defaultConfigPath})`;
function safeEqual(a, b) {
    const ab = Buffer.from(a, "utf8");
    const bb = Buffer.from(b, "utf8");
    if (ab.length !== bb.length || ab.length === 0)
        return false;
    return timingSafeEqual(ab, bb);
}
function parseCookies(header) {
    const out = {};
    if (!header)
        return out;
    for (const part of header.split(";")) {
        const eq = part.indexOf("=");
        if (eq <= 0)
            continue;
        out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
    }
    return out;
}
function setSecurityHeaders(res) {
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
}
function sendJson(res, status, body) {
    setSecurityHeaders(res);
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify(body));
}
function sendText(res, status, text, contentType = "text/plain; charset=utf-8") {
    setSecurityHeaders(res);
    res.statusCode = status;
    res.setHeader("Content-Type", contentType);
    res.end(text);
}
async function readJsonBody(req) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > MAX_BODY_BYTES) {
            return { ok: false, status: 413, error: "request body too large (max 64 KiB)" };
        }
        chunks.push(buf);
    }
    if (total === 0)
        return { ok: true, data: {} };
    try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            return { ok: false, status: 400, error: "JSON body must be an object" };
        }
        return { ok: true, data: parsed };
    }
    catch {
        return { ok: false, status: 400, error: "invalid JSON body" };
    }
}
function isTrustedTarget(targetConfig) {
    const trusted = trustedConfigPath();
    if (trusted === "")
        return false;
    try {
        if (lstatSync(trusted, { throwIfNoEntry: false })?.isSymbolicLink() === true)
            return false;
    }
    catch {
        return false;
    }
    if (validateConfigDirAncestors(dirname(trusted), { allowMissing: true }) !== null)
        return false;
    return foldPath(canonicalPath(targetConfig, callerDir())) === foldPath(canonicalPath(trusted));
}
function rolePrefix(role) {
    return role === "default" ? "DS_" : `DS_${role.toUpperCase()}_`;
}
function isValidRoleTarget(role) {
    return role === "default" || (typeof role === "string" && V3_ROLES.includes(role));
}
function buildState(targetConfig, home, xdgConfigHome, skillDir, env) {
    const snap = readConfigSnapshot(targetConfig);
    const trusted = isTrustedTarget(targetConfig);
    const detectedEnvVars = {};
    for (const preset of SETUP_PRESETS) {
        for (const v of preset.envVars ?? []) {
            detectedEnvVars[v] = (env[v] ?? "") !== "";
        }
    }
    const get = (k) => snap.entries.get(k) ?? "";
    const buildProfile = (role) => {
        const p = rolePrefix(role);
        const hasDirectKey = get(`${p}API_KEY`) !== "";
        const apiKeyEnv = maskApiKeyEnvName(get(`${p}API_KEY_ENV`), env);
        const hasExplicitNoAuth = !hasDirectKey
            && get(`${p}API_KEY_ENV`) === ""
            && (snap.presentKeys.has(`${p}API_KEY`) || snap.presentKeys.has(`${p}API_KEY_ENV`));
        return {
            model: get(`${p}MODEL`),
            endpoint: get(`${p}ENDPOINT`),
            apiKeyEnv,
            hasDirectKey,
            hasExplicitNoAuth,
            effort: get(`${p}EFFORT`),
            wire: get(`${p}WIRE`),
            contextWindow: get(`${p}CONTEXT_WINDOW`),
            maxOutputTokens: get(`${p}MAX_OUTPUT_TOKENS`),
            tokenBudget: get(`${p}TOKEN_BUDGET`),
            streamOptionsUsage: get(`${p}STREAM_OPTIONS_USAGE`),
        };
    };
    const profiles = {
        default: buildProfile("default"),
    };
    for (const r of V3_ROLES)
        profiles[r] = buildProfile(r);
    return {
        configPath: targetConfig,
        configExists: snap.exists,
        isTrustedHome: trusted,
        configError: snap.error,
        presets: SETUP_PRESETS.map((p) => {
            const quickModelContexts = Object.create(null);
            if (p.id === "fireworks" || p.id === "fireworks-us") {
                for (const [k, v] of Object.entries(FIREWORKS_MODEL_CONTEXTS)) {
                    if (Number.isSafeInteger(v) && v > 0)
                        quickModelContexts[k] = v;
                }
            }
            return {
                id: p.id,
                label: p.label,
                kind: p.kind,
                endpoint: p.endpoint ?? "",
                envVars: p.envVars ?? [],
                quickModels: p.quickModels ?? [],
                quickModelContexts,
                defaultModel: p.defaultModel ?? "",
                defaultEffort: p.defaultEffort,
                supportsResponses: p.supportsResponses,
                defaultContextWindow: p.defaultContextWindow,
            };
        }),
        detectedEnvVars,
        profiles,
        runtime: {
            idleTimeout: get("DS_IDLE_TIMEOUT"),
            maxRuntime: get("DS_MAX_RUNTIME"),
            stateDir: get("DS_STATE_DIR"),
            sandbox: get("DS_WORKER_SANDBOX"),
            verifyNetwork: get("DS_VERIFY_NETWORK"),
            allowDotenv: get("DS_ALLOW_DOTENV"),
        },
        tools: getConnectStatuses({ home, xdgConfigHome, skillDir }),
    };
}
function runDoctorSubprocess(doctorScript, mode, targetConfig, env, redact) {
    return new Promise((resolvePromise) => {
        const args = [];
        if (mode === "config")
            args.push("--config");
        else if (mode === "offline")
            args.push("--offline");
        const child = spawn(process.execPath, [doctorScript, ...args], {
            env: { ...env, DS_CONFIG: targetConfig },
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 20_000,
            windowsHide: true,
        });
        let out = "";
        const push = (chunk) => {
            if (out.length < 128 * 1024)
                out += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        };
        child.stdout.on("data", push);
        child.stderr.on("data", push);
        child.once("error", (err) => resolvePromise({ exitCode: 1, output: redact(err.message) }));
        child.once("close", (code) => resolvePromise({ exitCode: code ?? 1, output: redact(out) }));
    });
}
function openBrowser(url) {
    if (IS_WIN32) {
        try {
            const child = spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], {
                stdio: "ignore",
                detached: true,
                windowsHide: true,
            });
            child.on("error", () => { });
            child.unref();
        }
        catch { }
        return;
    }
    const cmd = process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : null;
    if (!cmd)
        return;
    try {
        const child = spawn(cmd, [url], { stdio: "ignore", detached: true });
        child.on("error", () => { });
        child.unref();
    }
    catch { }
}
export async function startUiServer(opts = {}) {
    const portRequested = opts.port ?? 0;
    const env = opts.env ?? process.env;
    const home = opts.home ?? resolveHome(env);
    const xdgConfigHome = opts.xdgConfigHome ?? env.XDG_CONFIG_HOME ?? "";
    const targetConfig = resolve(callerDir(), opts.configPath ?? resolveConfigPath(env, { home, xdgConfigHome }));
    if (overlapsPi(targetConfig, callerDir(), home)) {
        throw new SetupError(`config path (${targetConfig}) overlaps ~/.pi`, 2);
    }
    const saveEnv = home !== "" && !env.HOME ? { ...env, HOME: home } : env;
    const skillDir = opts.skillDir;
    const probe = opts.probeModels ?? probeModels;
    const doctorScript = opts.doctorScript ?? fileURLToPath(new URL("./ds-doctor.mjs", import.meta.url));
    const entryToken = randomBytes(32).toString("hex");
    let entryTokenUsed = false;
    const sessionToken = randomBytes(32).toString("hex");
    const csrfToken = randomBytes(32).toString("hex");
    let boundPort = 0;
    let activeProbes = 0;
    let activeDoctors = 0;
    let shuttingDown = false;
    const server = createServer(async (req, res) => {
        try {
            const expectedHost = `127.0.0.1:${boundPort}`;
            if (req.headers.host !== expectedHost) {
                sendText(res, 403, "Forbidden: invalid Host header");
                return;
            }
            const rawUrl = req.url ?? "/";
            if (!rawUrl.startsWith("/")
                || rawUrl.startsWith("//")
                || rawUrl.startsWith("/\\")
                || /[\x00-\x1f\x7f]/.test(rawUrl)) {
                sendJson(res, 400, { error: "Bad Request: invalid request target" });
                return;
            }
            let reqUrl;
            try {
                reqUrl = new URL(rawUrl, `http://${expectedHost}`);
            }
            catch {
                sendJson(res, 400, { error: "Bad Request: malformed URL" });
                return;
            }
            if (reqUrl.host !== expectedHost) {
                sendJson(res, 400, { error: "Bad Request: invalid request target" });
                return;
            }
            const cookies = parseCookies(req.headers.cookie);
            const hasValidCookie = safeEqual(cookies[SESSION_COOKIE] ?? "", sessionToken);
            if (req.method === "GET" && reqUrl.pathname === "/") {
                const tokenParam = reqUrl.searchParams.get("token");
                if (tokenParam !== null) {
                    if (entryTokenUsed || !safeEqual(tokenParam, entryToken)) {
                        sendText(res, 403, "Forbidden: invalid or already-used token");
                        return;
                    }
                    entryTokenUsed = true;
                    setSecurityHeaders(res);
                    res.statusCode = 302;
                    res.setHeader("Set-Cookie", `${SESSION_COOKIE}=${sessionToken}; HttpOnly; SameSite=Strict; Path=/`);
                    res.setHeader("Location", "/");
                    res.end();
                    return;
                }
                if (!hasValidCookie) {
                    sendText(res, 403, "Forbidden: open the tokenized URL printed by ds-worker ui");
                    return;
                }
                sendText(res, 200, renderHtml(csrfToken), "text/html; charset=utf-8");
                return;
            }
            if (!reqUrl.pathname.startsWith("/api/")) {
                sendText(res, 404, "Not found");
                return;
            }
            // Every /api/* request requires valid session cookie AND X-DS-Token CSRF header.
            const headerToken = typeof req.headers["x-ds-token"] === "string" ? req.headers["x-ds-token"] : "";
            if (!hasValidCookie || !safeEqual(headerToken, csrfToken)) {
                sendJson(res, 403, { error: "Forbidden: missing or invalid session token" });
                return;
            }
            if (req.method === "POST") {
                const origin = req.headers.origin;
                if (origin !== undefined && origin !== `http://${expectedHost}`) {
                    sendJson(res, 403, { error: "Forbidden: cross-origin request rejected" });
                    return;
                }
            }
            if (req.method === "GET" && reqUrl.pathname === "/api/state") {
                sendJson(res, 200, buildState(targetConfig, home, xdgConfigHome, skillDir, env));
                return;
            }
            if (req.method !== "POST") {
                sendJson(res, 405, { error: "Method not allowed" });
                return;
            }
            const parsed = await readJsonBody(req);
            if (!parsed.ok) {
                sendJson(res, parsed.status, { error: parsed.error });
                return;
            }
            const body = parsed.data;
            if (reqUrl.pathname === "/api/probe") {
                if (activeProbes >= MAX_CONCURRENT_PROBES) {
                    sendJson(res, 429, { error: `Too many concurrent /api/probe requests (max ${MAX_CONCURRENT_PROBES})` });
                    return;
                }
                activeProbes += 1;
                try {
                    const endpoint = typeof body.endpoint === "string" ? body.endpoint.trim() : "";
                    const role = isValidRoleTarget(body.role) ? body.role : "default";
                    const apiKeyEnv = typeof body.apiKeyEnv === "string" ? body.apiKeyEnv.trim() : "";
                    const directApiKey = typeof body.directApiKey === "string" ? body.directApiKey : "";
                    const useStoredKey = body.useStoredKey === true;
                    const inheritAuth = body.inheritAuth === true;
                    let apiKey = "";
                    if (directApiKey !== "") {
                        apiKey = directApiKey;
                    }
                    else if (apiKeyEnv !== "") {
                        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv) || isSecretLikeEnvName(apiKeyEnv, env)) {
                            sendJson(res, 400, { error: "invalid or secret-like apiKeyEnv variable name" });
                            return;
                        }
                        apiKey = Object.hasOwn(env, apiKeyEnv) && typeof env[apiKeyEnv] === "string" ? env[apiKeyEnv] : "";
                    }
                    else if (useStoredKey) {
                        const snap = readConfigSnapshot(targetConfig);
                        if (snap.error === null) {
                            const p = rolePrefix(role);
                            const storedEp = snap.entries.get(`${p}ENDPOINT`) || snap.entries.get("DS_ENDPOINT") || "";
                            let sameOrigin = false;
                            try {
                                sameOrigin = storedEp !== "" && endpoint !== ""
                                    && normalizeEndpointForBinding(storedEp) === normalizeEndpointForBinding(endpoint);
                            }
                            catch {
                                sameOrigin = false;
                            }
                            if (sameOrigin) {
                                apiKey = snap.entries.get(`${p}API_KEY`) ?? "";
                            }
                        }
                    }
                    else if (inheritAuth && role !== "default") {
                        const snap = readConfigSnapshot(targetConfig);
                        if (snap.error === null) {
                            const baseEp = snap.entries.get("DS_ENDPOINT") || "";
                            let sameOrigin = false;
                            try {
                                sameOrigin = baseEp !== "" && endpoint !== ""
                                    && normalizeEndpointForBinding(baseEp) === normalizeEndpointForBinding(endpoint);
                            }
                            catch {
                                sameOrigin = false;
                            }
                            if (sameOrigin) {
                                const baseEnv = snap.entries.get("DS_API_KEY_ENV") ?? "";
                                if (baseEnv !== "" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(baseEnv) && !isSecretLikeEnvName(baseEnv, env)) {
                                    apiKey = Object.hasOwn(env, baseEnv) && typeof env[baseEnv] === "string" ? env[baseEnv] : "";
                                }
                                else {
                                    apiKey = snap.entries.get("DS_API_KEY") ?? "";
                                }
                            }
                        }
                    }
                    const probeSnap = readConfigSnapshot(targetConfig);
                    const redact = buildRedactor(collectSecretValues(probeSnap, env, apiKey === "" ? [] : [apiKey]));
                    const result = await probe({ endpoint, apiKey, timeoutMs: 5000, redact, includeDocsFallback: true });
                    const safeModels = result.models.map((m) => redact(m));
                    const safeContexts = Object.create(null);
                    for (const [k, v] of Object.entries(result.modelContexts)) {
                        if (Number.isSafeInteger(v) && v > 0)
                            safeContexts[redact(k)] = v;
                    }
                    sendJson(res, 200, {
                        ok: result.ok,
                        status: result.status,
                        models: safeModels,
                        modelContexts: safeContexts,
                        source: typeof result.source === "string" && result.source !== "" ? redact(result.source) : null,
                        warning: typeof result.warning === "string" && result.warning !== "" ? redact(result.warning) : null,
                        error: result.error ? redact(result.error) : null,
                    });
                    return;
                }
                finally {
                    activeProbes -= 1;
                }
            }
            if (reqUrl.pathname === "/api/save") {
                const role = isValidRoleTarget(body.role) ? body.role : null;
                if (role === null) {
                    sendJson(res, 400, { error: "invalid role" });
                    return;
                }
                const trusted = isTrustedTarget(targetConfig);
                const snap = readConfigSnapshot(targetConfig);
                const p = rolePrefix(role);
                const updates = new Map();
                const deletes = new Set();
                const applyOptionalString = (field, configKey, rejectEmptyOnDefault = false) => {
                    const raw = body[field];
                    if (raw === undefined)
                        return null;
                    if (typeof raw !== "string")
                        return `invalid ${field} value`;
                    const val = raw.trim();
                    if (val === "") {
                        if (rejectEmptyOnDefault && role === "default") {
                            return `Default ${field} cannot be empty`;
                        }
                        deletes.add(configKey);
                    }
                    else {
                        updates.set(configKey, val);
                    }
                    return null;
                };
                for (const errMsg of [
                    applyOptionalString("endpoint", `${p}ENDPOINT`, true),
                    applyOptionalString("model", `${p}MODEL`, true),
                    applyOptionalString("effort", `${p}EFFORT`),
                    applyOptionalString("wire", `${p}WIRE`),
                    applyOptionalString("contextWindow", `${p}CONTEXT_WINDOW`),
                    applyOptionalString("maxOutputTokens", `${p}MAX_OUTPUT_TOKENS`),
                    applyOptionalString("tokenBudget", `${p}TOKEN_BUDGET`),
                    applyOptionalString("streamOptionsUsage", `${p}STREAM_OPTIONS_USAGE`),
                    applyOptionalString("idleTimeout", "DS_IDLE_TIMEOUT"),
                    applyOptionalString("maxRuntime", "DS_MAX_RUNTIME"),
                    applyOptionalString("stateDir", "DS_STATE_DIR"),
                ]) {
                    if (errMsg !== null) {
                        sendJson(res, 400, { error: errMsg });
                        return;
                    }
                }
                if (body.authMode !== undefined && typeof body.authMode !== "string") {
                    sendJson(res, 400, { error: "invalid authMode" });
                    return;
                }
                const authMode = typeof body.authMode === "string" ? body.authMode : "keep";
                if (authMode === "inherit") {
                    if (role === "default") {
                        sendJson(res, 400, { error: "authMode 'inherit' is only allowed for non-default roles" });
                        return;
                    }
                    deletes.add(`${p}API_KEY_ENV`);
                    deletes.add(`${p}API_KEY`);
                }
                else if (authMode === "none") {
                    updates.set(`${p}API_KEY_ENV`, "");
                    updates.set(`${p}API_KEY`, "");
                }
                else if (authMode === "env") {
                    if (typeof body.apiKeyEnv !== "string" || body.apiKeyEnv.trim() === "") {
                        sendJson(res, 400, { error: "apiKeyEnv is required when authMode is 'env'" });
                        return;
                    }
                    updates.set(`${p}API_KEY_ENV`, body.apiKeyEnv.trim());
                    deletes.add(`${p}API_KEY`);
                }
                else if (authMode === "direct") {
                    if (typeof body.directApiKey !== "string" || body.directApiKey.trim() === "") {
                        sendJson(res, 400, { error: "directApiKey is required when authMode is 'direct'" });
                        return;
                    }
                    updates.set(`${p}API_KEY`, body.directApiKey);
                    deletes.add(`${p}API_KEY_ENV`);
                }
                else if (authMode !== "keep") {
                    sendJson(res, 400, { error: "invalid authMode" });
                    return;
                }
                if (body.sandbox !== undefined) {
                    if (typeof body.sandbox !== "string") {
                        sendJson(res, 400, { error: "DS_WORKER_SANDBOX must be 'on', 'off', or empty" });
                        return;
                    }
                    const sb = body.sandbox.trim();
                    if (sb !== "" && sb !== "on" && sb !== "off") {
                        sendJson(res, 400, { error: "DS_WORKER_SANDBOX must be 'on', 'off', or empty" });
                        return;
                    }
                    if (!trusted && sb === "off") {
                        sendJson(res, 403, { error: "DS_WORKER_SANDBOX=off is only allowed in the trusted home config" });
                        return;
                    }
                    if (sb === "")
                        deletes.add("DS_WORKER_SANDBOX");
                    else
                        updates.set("DS_WORKER_SANDBOX", sb);
                }
                if (body.verifyNetwork !== undefined) {
                    if (typeof body.verifyNetwork !== "string") {
                        sendJson(res, 400, { error: "DS_VERIFY_NETWORK must be 'none', 'loopback', or empty" });
                        return;
                    }
                    const vn = body.verifyNetwork.trim();
                    if (vn !== "" && vn !== "none" && vn !== "loopback") {
                        sendJson(res, 400, { error: "DS_VERIFY_NETWORK must be 'none', 'loopback', or empty" });
                        return;
                    }
                    if (!trusted && vn === "loopback") {
                        sendJson(res, 403, { error: "DS_VERIFY_NETWORK=loopback is only allowed in the trusted home config" });
                        return;
                    }
                    if (vn === "")
                        deletes.add("DS_VERIFY_NETWORK");
                    else
                        updates.set("DS_VERIFY_NETWORK", vn);
                }
                if (body.allowDotenv !== undefined) {
                    if (typeof body.allowDotenv !== "string") {
                        sendJson(res, 400, { error: "DS_ALLOW_DOTENV must be 1|true|yes|on|0|false|no|off or empty" });
                        return;
                    }
                    const ad = body.allowDotenv.trim();
                    if (ad === "") {
                        deletes.add("DS_ALLOW_DOTENV");
                    }
                    else {
                        try {
                            parseAllowDotenv(ad, "DS_ALLOW_DOTENV");
                        }
                        catch {
                            sendJson(res, 400, { error: "DS_ALLOW_DOTENV must be 1|true|yes|on|0|false|no|off or empty" });
                            return;
                        }
                        updates.set("DS_ALLOW_DOTENV", ad);
                    }
                }
                const cleared = [];
                updateConfigFileAtomic(targetConfig, updates, {
                    expectedStat: snap.stat,
                    deletes,
                    env: saveEnv,
                    onClear: (note) => cleared.push(note),
                });
                sendJson(res, 200, {
                    ok: true,
                    cleared,
                    state: buildState(targetConfig, home, xdgConfigHome, skillDir, env),
                });
                return;
            }
            if (reqUrl.pathname === "/api/connect") {
                const unlink = body.unlink === true;
                const rawTools = body.tools;
                let ids;
                if (rawTools === "all") {
                    ids = CONNECT_TOOLS.map((t) => t.id);
                }
                else if (Array.isArray(rawTools) && rawTools.every((x) => typeof x === "string")) {
                    ids = rawTools;
                }
                else {
                    sendJson(res, 400, { error: "tools must be 'all' or an array of tool ids" });
                    return;
                }
                const resConnect = applyConnectAction(ids, unlink, { home, xdgConfigHome, skillDir });
                sendJson(res, resConnect.ok ? 200 : 400, {
                    ok: resConnect.ok,
                    ...(resConnect.ok ? {} : { error: resConnect.messages.join(" | ") || "connect action failed" }),
                    messages: resConnect.messages,
                    tools: resConnect.statuses,
                });
                return;
            }
            if (reqUrl.pathname === "/api/doctor") {
                if (activeDoctors >= MAX_CONCURRENT_DOCTORS) {
                    sendJson(res, 429, { error: `Too many concurrent /api/doctor requests (max ${MAX_CONCURRENT_DOCTORS})` });
                    return;
                }
                activeDoctors += 1;
                try {
                    const mode = body.mode === "config" || body.mode === "offline" ? body.mode : "models";
                    const snap = readConfigSnapshot(targetConfig);
                    const redact = buildRedactor(collectSecretValues(snap, env));
                    const out = await runDoctorSubprocess(doctorScript, mode, targetConfig, env, redact);
                    sendJson(res, 200, out);
                    return;
                }
                finally {
                    activeDoctors -= 1;
                }
            }
            if (reqUrl.pathname === "/api/shutdown") {
                const triggerShutdown = () => {
                    if (shuttingDown)
                        return;
                    shuttingDown = true;
                    setTimeout(() => {
                        server.close();
                        server.closeAllConnections?.();
                    }, 20).unref();
                };
                res.once("finish", triggerShutdown);
                res.once("close", triggerShutdown);
                res.setHeader("Connection", "close");
                sendJson(res, 200, { ok: true });
                return;
            }
            sendJson(res, 404, { error: "Not found" });
        }
        catch (error) {
            if (error instanceof SetupError) {
                const status = error.code === "EACCES" || error.code === "EPERM" || error.code === "EROFS" ? 403 : 400;
                sendJson(res, status, { error: error.message });
                return;
            }
            if (error instanceof HttpClientError) {
                sendJson(res, 400, { error: error.message });
                return;
            }
            sendJson(res, 500, { error: "Internal server error" });
        }
    });
    await new Promise((resolvePromise, rejectPromise) => {
        server.once("error", rejectPromise);
        server.listen(portRequested, "127.0.0.1", () => {
            server.off("error", rejectPromise);
            resolvePromise();
        });
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
        server.close();
        throw new Error("failed to bind UI server on 127.0.0.1");
    }
    boundPort = addr.port;
    const baseUrl = `http://127.0.0.1:${boundPort}`;
    const entryUrl = `${baseUrl}/?token=${entryToken}`;
    const close = () => new Promise((resolvePromise) => {
        server.close(() => resolvePromise());
        server.closeAllConnections?.();
    });
    return { server, port: boundPort, baseUrl, entryUrl, sessionToken: entryToken, close };
}
export async function runUi(argv, opts = {}) {
    const stdout = opts.stdout ?? process.stdout;
    const stderr = opts.stderr ?? process.stderr;
    let port = opts.port ?? 0;
    let noOpen = opts.noOpen ?? false;
    let cfgPath = opts.configPath;
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === "-h" || arg === "--help") {
            stdout.write(`${UI_USAGE}\n`);
            return 0;
        }
        if (arg === "--no-open") {
            noOpen = true;
            continue;
        }
        if (arg === "--port") {
            const raw = argv[i + 1] ?? "";
            i += 1;
            const n = Number(raw);
            if (!/^\d+$/.test(raw) || !Number.isInteger(n) || n < 0 || n > 65535) {
                stderr.write("ds-worker ui: --port must be an integer between 0 and 65535\n");
                return 2;
            }
            port = n;
            continue;
        }
        if (arg === "--config") {
            const raw = argv[i + 1] ?? "";
            i += 1;
            if (raw === "" || raw.startsWith("--") || raw === "-h") {
                stderr.write("ds-worker ui: missing value for --config\n");
                return 2;
            }
            cfgPath = raw;
            continue;
        }
        const safe = arg.includes("=") ? `${arg.slice(0, arg.indexOf("="))}=...` : arg;
        stderr.write(`ds-worker ui: unknown option '${safe}'\n`);
        return 2;
    }
    let running;
    try {
        running = await startUiServer({ ...opts, port, configPath: cfgPath, noOpen });
    }
    catch (error) {
        stderr.write(`ds-worker ui: ${error instanceof Error ? error.message : String(error)}\n`);
        return error instanceof SetupError ? error.exitCode : 1;
    }
    stdout.write(`ds-worker ui listening on ${running.baseUrl} (127.0.0.1 only)\n`);
    stdout.write(`Open in browser: ${running.entryUrl}\n`);
    stdout.write("Press Ctrl+C (or click Shutdown UI) to stop.\n");
    if (!noOpen)
        openBrowser(running.entryUrl);
    await new Promise((resolvePromise) => {
        const onStop = () => { void running.close().finally(resolvePromise); };
        process.once("SIGINT", onStop);
        process.once("SIGTERM", onStop);
        running.server.once("close", () => {
            process.off("SIGINT", onStop);
            process.off("SIGTERM", onStop);
            resolvePromise();
        });
    });
    return 0;
}
