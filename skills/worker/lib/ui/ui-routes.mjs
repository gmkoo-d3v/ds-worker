import { exactSnapshotStat } from "../config/config-paths.mjs";
import { envValue } from "../platform/io.mjs";
import { buildRedactor, collectSecretValues, isSecretLikeEnvName, normalizeEndpointForBinding, parseAllowDotenv, readConfigSnapshot, } from "../config/config.mjs";
import { CONNECT_TOOLS, applyConnectAction } from "../connect/connect.mjs";
import { updateConfigFileAtomic } from "../setup/setup.mjs";
import { MAX_CONCURRENT_PROBES, MAX_CONCURRENT_DOCTORS, sendJson, isTrustedTarget, rolePrefix, isValidRoleTarget, buildState, runDoctorSubprocess, } from "./ui-state.mjs";
export async function handleProbeRoute(ctx, res, body) {
    const { targetConfig, env, probe, counters } = ctx;
    if (counters.activeProbes >= MAX_CONCURRENT_PROBES) {
        sendJson(res, 429, { error: `Too many concurrent /api/probe requests (max ${MAX_CONCURRENT_PROBES})` });
        return;
    }
    counters.activeProbes += 1;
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
            apiKey = envValue(env, apiKeyEnv) ?? "";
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
                        apiKey = envValue(env, baseEnv) ?? "";
                    }
                    else {
                        apiKey = snap.entries.get("DS_API_KEY") ?? "";
                    }
                }
            }
        }
        const probeSnap = readConfigSnapshot(targetConfig);
        const pRole = rolePrefix(role);
        const storedEp = probeSnap.error === null
            ? (probeSnap.entries.get(`${pRole}ENDPOINT`) || probeSnap.entries.get("DS_ENDPOINT") || "")
            : "";
        let wireSameOrigin = false;
        try {
            wireSameOrigin = storedEp !== "" && endpoint !== ""
                && normalizeEndpointForBinding(storedEp) === normalizeEndpointForBinding(endpoint);
        }
        catch {
            wireSameOrigin = false;
        }
        const storedWire = probeSnap.error === null && wireSameOrigin
            ? (probeSnap.entries.get(`${pRole}WIRE`) || probeSnap.entries.get("DS_WIRE") || "")
            : "";
        const rawWire = typeof body.wire === "string" && body.wire.trim() !== ""
            ? body.wire.trim()
            : storedWire;
        const probeWire = rawWire === "anthropic" || rawWire === "responses" || rawWire === "chat"
            ? rawWire
            : "chat";
        const redact = buildRedactor(collectSecretValues(probeSnap, env, apiKey === "" ? [] : [apiKey]));
        const result = await probe({ endpoint, apiKey, wire: probeWire, timeoutMs: 5000, redact, includeDocsFallback: true });
        const safeModels = result.models.map((m) => redact(m));
        const safeContexts = Object.create(null);
        for (const [k, v] of Object.entries(result.modelContexts)) {
            if (Number.isSafeInteger(v) && v > 0)
                safeContexts[redact(k)] = v;
        }
        sendJson(res, 200, {
            ok: result.ok,
            status: result.status,
            hasApiKey: apiKey !== "",
            models: safeModels,
            modelContexts: safeContexts,
            source: typeof result.source === "string" && result.source !== "" ? redact(result.source) : null,
            warning: typeof result.warning === "string" && result.warning !== "" ? redact(result.warning) : null,
            error: result.error ? redact(result.error) : null,
        });
        return;
    }
    finally {
        counters.activeProbes -= 1;
    }
}
export function handleSaveRoute(ctx, res, body) {
    const { targetConfig, home, xdgConfigHome, skillDir, env, saveEnv } = ctx;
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
        expectedStat: exactSnapshotStat(snap) ?? snap.stat,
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
export function handleConnectRoute(ctx, res, body) {
    const { home, xdgConfigHome, skillDir, env } = ctx;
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
    const resConnect = applyConnectAction(ids, unlink, { home, xdgConfigHome, skillDir, env });
    sendJson(res, resConnect.ok ? 200 : 400, {
        ok: resConnect.ok,
        ...(resConnect.ok ? {} : { error: resConnect.messages.join(" | ") || "connect action failed" }),
        messages: resConnect.messages,
        tools: resConnect.statuses,
    });
    return;
}
export async function handleDoctorRoute(ctx, res, body) {
    const { targetConfig, env, doctorScript, counters } = ctx;
    if (counters.activeDoctors >= MAX_CONCURRENT_DOCTORS) {
        sendJson(res, 429, { error: `Too many concurrent /api/doctor requests (max ${MAX_CONCURRENT_DOCTORS})` });
        return;
    }
    counters.activeDoctors += 1;
    try {
        const mode = body.mode === "config" || body.mode === "offline" ? body.mode : "models";
        const snap = readConfigSnapshot(targetConfig);
        const redact = buildRedactor(collectSecretValues(snap, env));
        const out = await runDoctorSubprocess(doctorScript, mode, targetConfig, env, redact);
        sendJson(res, 200, out);
        return;
    }
    finally {
        counters.activeDoctors -= 1;
    }
}
