import { StringDecoder } from "node:string_decoder";
import { platformSandboxDefault } from "../config/config-policy.mjs";
import { timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { expandTildePath } from "../config/config-paths.mjs";
import { V3_ROLES, canonicalPath, maskApiKeyEnvName, readConfigSnapshot, trustedConfigPath, validateConfigDirAncestors, } from "../config/config.mjs";
import { getConnectStatuses } from "../connect/connect.mjs";
import { FIREWORKS_MODEL_CONTEXTS } from "../http/fireworks-catalog.mjs";
import { callerDir, envValue, foldPath } from "../platform/io.mjs";
import { SETUP_PRESETS } from "../setup/setup.mjs";
const MAX_BODY_BYTES = 64 * 1024;
export const MAX_CONCURRENT_PROBES = 2;
export const MAX_CONCURRENT_DOCTORS = 2;
export const SESSION_COOKIE = "ds_ui_session";
export function safeEqual(a, b) {
    const ab = Buffer.from(a, "utf8");
    const bb = Buffer.from(b, "utf8");
    if (ab.length !== bb.length || ab.length === 0)
        return false;
    return timingSafeEqual(ab, bb);
}
export function parseCookies(header) {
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
export function setSecurityHeaders(res) {
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
}
export function sendJson(res, status, body) {
    setSecurityHeaders(res);
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify(body));
}
export function sendText(res, status, text, contentType = "text/plain; charset=utf-8") {
    setSecurityHeaders(res);
    res.statusCode = status;
    res.setHeader("Content-Type", contentType);
    res.end(text);
}
export async function readJsonBody(req) {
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
export function isTrustedTarget(targetConfig) {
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
export function rolePrefix(role) {
    return role === "default" ? "DS_" : `DS_${role.toUpperCase()}_`;
}
export function isValidRoleTarget(role) {
    return role === "default" || (typeof role === "string" && V3_ROLES.includes(role));
}
export function buildState(targetConfig, home, xdgConfigHome, skillDir, env) {
    const snap = readConfigSnapshot(targetConfig);
    const trusted = isTrustedTarget(targetConfig);
    const detectedEnvVars = {};
    for (const preset of SETUP_PRESETS) {
        for (const v of preset.envVars ?? []) {
            detectedEnvVars[v] = (envValue(env, v) ?? "") !== "";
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
    const defaultStateBase = envValue(env, "XDG_STATE_HOME") || join(home, ".local", "state");
    const resolvedStateBase = defaultStateBase === "~"
        ? home
        : (defaultStateBase.startsWith("~/") || (process.platform === "win32" && defaultStateBase.startsWith("~\\"))
            ? join(home, defaultStateBase.slice(2))
            : expandTildePath(defaultStateBase, env));
    const defaultStateDir = join(resolvedStateBase, "ds-worker");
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
            if (p.quickModelContexts) {
                for (const [k, v] of Object.entries(p.quickModelContexts)) {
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
                defaultWire: p.defaultWire ?? "chat",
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
        runtimeDefaults: {
            idleTimeout: "1200",
            maxRuntime: "3600",
            stateDir: defaultStateDir,
            sandbox: platformSandboxDefault(),
            verifyNetwork: "none",
        },
        tools: getConnectStatuses({ home, xdgConfigHome, skillDir }),
    };
}
export function runDoctorSubprocess(doctorScript, mode, targetConfig, env, redact) {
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
        const MAX_DOC_OUT = 128 * 1024;
        const REDACT_MARGIN = 4096;
        const streams = [child.stdout, child.stderr].map((stream) => {
            const decoder = new StringDecoder("utf8");
            let text = "";
            let remaining = MAX_DOC_OUT + REDACT_MARGIN;
            stream.on("data", (chunk) => {
                if (remaining <= 0)
                    return;
                text += decoder.write(chunk.subarray(0, remaining));
                remaining -= chunk.length;
            });
            return () => redact(text + (remaining > 0 ? decoder.end() : ""));
        });
        const bounded = (text) => {
            const bytes = Buffer.from(text);
            return new StringDecoder("utf8").write(bytes.subarray(0, MAX_DOC_OUT));
        };
        child.once("error", (err) => resolvePromise({ exitCode: 1, output: bounded(redact(err.message)) }));
        child.once("close", (code) => {
            resolvePromise({ exitCode: code ?? 1, output: bounded(streams.map((finish) => finish()).join("")) });
        });
    });
}
