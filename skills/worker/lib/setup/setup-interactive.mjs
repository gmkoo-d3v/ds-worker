import { V3_ROLES, buildRedactor, collectSecretValues, isSecretLikeEnvName, normalizeEndpointForBinding, readConfigSnapshot, } from "../config/config.mjs";
import { envValue } from "../platform/io.mjs";
import { FIREWORKS_MODEL_CONTEXTS } from "../http/fireworks-catalog.mjs";
import { SETUP_PRESETS, buildLocalEndpoint, detectPresetFromEndpoint, firstDetectedEnv, parseLocalEndpointDefaults, readEnv, } from "./setup-presets.mjs";
import { describeV3Endpoint, probeModels, validateV3Endpoint } from "../http/http-client.mjs";
import { SetupError, validateSetupEntry } from "./setup-storage.mjs";
import { API_KEY_ENV_RE, sanitizeForTty, PRESET_BY_ID, readTtyLine, roleKey } from "./setup-args.mjs";
export async function runInteractiveSetup(parsed, existingEntries, opts, stdin, stdout, stderr, env, probe) {
    const linePrompt = opts.promptLine ?? (async (label, def) => {
        const ans = await readTtyLine(def ? `${label} [${def}]: ` : `${label}: `, stdin, stdout, false);
        if (ans === null)
            return null;
        return ans === "" ? def : ans;
    });
    const secretPrompt = opts.promptSecret ?? ((label) => readTtyLine(label, stdin, stdout, true));
    return new SetupWizard({
        parsed, existingEntries, linePrompt, secretPrompt, stdout, stderr, env, probe,
    }).run();
}
class SetupWizard {
    context;
    role;
    activePreset = null;
    endpoint = "";
    validatedEndpoint;
    probeKey = "";
    selectedModel = "";
    modelContexts = Object.create(null);
    constructor(context) {
        this.context = context;
        this.role = context.parsed.role;
    }
    async run() {
        const targetError = await this.selectTarget();
        if (targetError !== null)
            return targetError;
        const endpointError = await this.selectPresetAndEndpoint();
        if (endpointError !== null)
            return endpointError;
        const authError = await this.resolveAuth();
        if (authError !== null)
            return authError;
        const modelError = await this.selectModel();
        if (modelError !== null)
            return modelError;
        return this.promptRemainingFields();
    }
    async selectTarget() {
        const { parsed, linePrompt, stdout, stderr } = this.context;
        const { roleExplicit, presetArg, pendingRoleFlags, updates } = parsed;
        let { role } = parsed;
        if (!roleExplicit && presetArg === null && pendingRoleFlags.length === 0 && updates.size === 0) {
            stdout.write("\nSelect target:\n  [1] Default profile (all roles)\n");
            V3_ROLES.forEach((r, idx) => stdout.write(`  [${idx + 2}] Role override: ${r}\n`));
            const targetAns = await linePrompt("Target", "1");
            if (targetAns === null) {
                stderr.write("ds-worker setup: cancelled\n");
                return 130;
            }
            const trimmedTarget = targetAns.trim();
            const idx = Number.parseInt(trimmedTarget, 10);
            if (Number.isInteger(idx) && String(idx) === trimmedTarget && idx >= 2 && idx <= V3_ROLES.length + 1) {
                role = V3_ROLES[idx - 2];
            }
            else if (V3_ROLES.includes(trimmedTarget)) {
                role = trimmedTarget;
            }
            else if (trimmedTarget !== "1" && trimmedTarget !== "default") {
                stderr.write("ds-worker setup: invalid target selection\n");
                return 2;
            }
        }
        this.role = role;
        return null;
    }
    async selectPresetAndEndpoint() {
        const { parsed, existingEntries, linePrompt, stdout, stderr } = this.context;
        const { presetArg, updates } = parsed;
        const { role } = this;
        const epKey = roleKey(role, "ENDPOINT");
        let activePreset = presetArg;
        let endpoint = updates.get(epKey) ?? "";
        const existingEp = existingEntries.get(epKey) ?? "";
        if (activePreset === null && endpoint === "") {
            const matched = detectPresetFromEndpoint(existingEp);
            const defaultIdx = matched ? String(SETUP_PRESETS.indexOf(matched) + 1) : "1";
            stdout.write("\nSelect provider:\n");
            SETUP_PRESETS.forEach((p, idx) => stdout.write(`  [${idx + 1}] ${p.label}\n`));
            const pick = await linePrompt("Provider", defaultIdx);
            if (pick === null) {
                stderr.write("ds-worker setup: cancelled\n");
                return 130;
            }
            const trimmed = pick.trim();
            const idx = Number.parseInt(trimmed, 10);
            if (Number.isInteger(idx) && String(idx) === trimmed && idx >= 1 && idx <= SETUP_PRESETS.length) {
                activePreset = SETUP_PRESETS[idx - 1];
            }
            else {
                activePreset = PRESET_BY_ID.get(trimmed) ?? null;
            }
            if (activePreset === null) {
                stderr.write(`ds-worker setup: invalid provider selection (expected 1-${SETUP_PRESETS.length} or preset id)\n`);
                return 2;
            }
        }
        if (endpoint === "") {
            if (activePreset?.kind === "local") {
                const defaults = parseLocalEndpointDefaults(existingEp);
                const hostAns = await linePrompt("Host or IP (or full http(s):// URL)", defaults.host);
                if (hostAns === null) {
                    stderr.write("ds-worker setup: cancelled\n");
                    return 130;
                }
                if (/^https?:\/\//i.test(hostAns.trim())) {
                    endpoint = hostAns.trim();
                }
                else {
                    const portAns = await linePrompt("Port", defaults.port);
                    if (portAns === null) {
                        stderr.write("ds-worker setup: cancelled\n");
                        return 130;
                    }
                    endpoint = buildLocalEndpoint(hostAns, portAns, defaults);
                }
            }
            else if (activePreset?.endpoint) {
                endpoint = activePreset.endpoint;
            }
            else {
                let safeDefaultEp = "https://api.openai.com/v1";
                if (existingEp !== "") {
                    try {
                        validateV3Endpoint(existingEp, false);
                        safeDefaultEp = existingEp;
                    }
                    catch { }
                }
                const epAns = await linePrompt(epKey, safeDefaultEp);
                if (epAns === null) {
                    stderr.write("ds-worker setup: cancelled\n");
                    return 130;
                }
                endpoint = epAns.trim();
            }
            updates.set(epKey, endpoint);
        }
        let validatedEndpoint;
        try {
            validatedEndpoint = validateV3Endpoint(endpoint, false);
        }
        catch (error) {
            stderr.write(`ds-worker setup: ${epKey}: ${error instanceof Error ? error.message : String(error)}\n`);
            return 2;
        }
        if (activePreset === null) {
            activePreset = detectPresetFromEndpoint(endpoint);
        }
        this.activePreset = activePreset;
        this.endpoint = endpoint;
        this.validatedEndpoint = validatedEndpoint;
        return null;
    }
    async resolveAuth() {
        const { parsed, existingEntries, linePrompt, secretPrompt, stdout, stderr, env } = this.context;
        const { targetConfig, updates, promptApiKey } = parsed;
        const { role, activePreset, endpoint } = this;
        const epKey = roleKey(role, "ENDPOINT");
        const apiKeyName = roleKey(role, "API_KEY");
        const apiKeyEnvName = roleKey(role, "API_KEY_ENV");
        let probeKey = "";
        let explicitNoAuth = false;
        let authChanged = updates.has(apiKeyEnvName) || updates.has(apiKeyName);
        const prevEffectiveEp = existingEntries.get(epKey) || existingEntries.get("DS_ENDPOINT") || "";
        let endpointSameOrigin = false;
        try {
            endpointSameOrigin = prevEffectiveEp !== "" && endpoint !== ""
                && normalizeEndpointForBinding(prevEffectiveEp) === normalizeEndpointForBinding(endpoint);
        }
        catch {
            endpointSameOrigin = false;
        }
        if (promptApiKey) {
            const secret = await secretPrompt(`${apiKeyName} (input hidden, leave empty to skip): `);
            if (secret === null) {
                stderr.write("ds-worker setup: cancelled; existing config preserved\n");
                return 130;
            }
            if (secret !== "") {
                updates.set(apiKeyName, secret);
                probeKey = secret;
                authChanged = true;
                if ((existingEntries.get(apiKeyEnvName) ?? "") !== "")
                    updates.set(apiKeyEnvName, "");
            }
            else if (activePreset?.kind === "local") {
                explicitNoAuth = true;
                authChanged = true;
                if (!updates.has(apiKeyEnvName))
                    updates.set(apiKeyEnvName, "");
                if (!updates.has(apiKeyName))
                    updates.set(apiKeyName, "");
            }
        }
        else if (updates.has(apiKeyEnvName)) {
            const flagEnvName = updates.get(apiKeyEnvName);
            try {
                validateSetupEntry(apiKeyEnvName, flagEnvName, targetConfig, env);
            }
            catch (error) {
                stderr.write(`ds-worker setup: ${error instanceof Error ? error.message : String(error)}\n`);
                return error instanceof SetupError ? error.exitCode : 2;
            }
            probeKey = readEnv(env, flagEnvName);
            authChanged = true;
        }
        else if (activePreset?.kind === "local") {
            if (!updates.has(apiKeyEnvName) && !updates.has(apiKeyName)) {
                const roleHasAuth = (existingEntries.get(apiKeyName) ?? "") !== "" || (existingEntries.get(apiKeyEnvName) ?? "") !== "";
                const baseHasAuth = role !== null && ((existingEntries.get("DS_API_KEY") ?? "") !== ""
                    || (existingEntries.get("DS_API_KEY_ENV") ?? "") !== ""
                    || (envValue(env, "DS_API_KEY") ?? "") !== ""
                    || (envValue(env, "DS_API_KEY_ENV") ?? "") !== "");
                if (endpointSameOrigin && roleHasAuth) {
                }
                else {
                    explicitNoAuth = true;
                    if (roleHasAuth || baseHasAuth) {
                        updates.set(apiKeyEnvName, "");
                        updates.set(apiKeyName, "");
                        authChanged = true;
                    }
                }
            }
            else {
                explicitNoAuth = true;
            }
        }
        else {
            const detected = firstDetectedEnv(activePreset, env);
            const hasExistingDirectKey = endpointSameOrigin && (existingEntries.get(apiKeyName) ?? "") !== "";
            if (detected !== null && !hasExistingDirectKey) {
                const confirm = await linePrompt(`Use detected ${detected} from environment? (Y/n)`, "Y");
                if (confirm === null) {
                    stderr.write("ds-worker setup: cancelled\n");
                    return 130;
                }
                if (!/^n/i.test(confirm.trim())) {
                    updates.set(apiKeyEnvName, detected);
                    probeKey = readEnv(env, detected);
                    authChanged = true;
                }
            }
            if (!updates.has(apiKeyEnvName) && !updates.has(apiKeyName)) {
                const defaultEnv = detected ?? activePreset?.envVars?.[0] ?? "API_KEY";
                const allowNoAuth = activePreset === null || activePreset.kind === "custom";
                const keepChoice = allowNoAuth ? "4" : "3";
                stdout.write(`\nAuthentication:\n  [1] Environment variable (${defaultEnv})\n  [2] Enter API key (hidden, saved 0600 in config)\n`);
                if (allowNoAuth) {
                    stdout.write("  [3] No API key\n");
                }
                if (hasExistingDirectKey) {
                    stdout.write(`  [${keepChoice}] Keep existing saved API key\n`);
                }
                const authPick = await linePrompt("Auth", hasExistingDirectKey ? keepChoice : "1");
                if (authPick === null) {
                    stderr.write("ds-worker setup: cancelled\n");
                    return 130;
                }
                const choice = authPick.trim();
                if (hasExistingDirectKey && choice === keepChoice) {
                }
                else if (choice === "2") {
                    const secret = await secretPrompt(`${apiKeyName} (input hidden, leave empty to skip): `);
                    if (secret === null) {
                        stderr.write("ds-worker setup: cancelled; existing config preserved\n");
                        return 130;
                    }
                    if (secret !== "") {
                        updates.set(apiKeyName, secret);
                        probeKey = secret;
                        authChanged = true;
                        if ((existingEntries.get(apiKeyEnvName) ?? "") !== "")
                            updates.set(apiKeyEnvName, "");
                    }
                }
                else if (choice === "3" && allowNoAuth) {
                    updates.set(apiKeyEnvName, "");
                    updates.set(apiKeyName, "");
                    explicitNoAuth = true;
                    authChanged = true;
                }
                else {
                    let accepted = false;
                    for (let attempt = 0; attempt < 5; attempt += 1) {
                        const varName = await linePrompt(apiKeyEnvName, defaultEnv);
                        if (varName === null) {
                            stderr.write("ds-worker setup: cancelled\n");
                            return 130;
                        }
                        const trimmedVar = varName.trim();
                        if (trimmedVar === "") {
                            accepted = true;
                            break;
                        }
                        try {
                            validateSetupEntry(apiKeyEnvName, trimmedVar, targetConfig, env);
                        }
                        catch (error) {
                            stderr.write(`ds-worker setup: ${error instanceof Error ? error.message : String(error)}\n`);
                            continue;
                        }
                        updates.set(apiKeyEnvName, trimmedVar);
                        probeKey = readEnv(env, trimmedVar);
                        authChanged = true;
                        accepted = true;
                        break;
                    }
                    if (!accepted) {
                        stderr.write(`ds-worker setup: too many invalid ${apiKeyEnvName} attempts\n`);
                        return 2;
                    }
                }
            }
        }
        if (probeKey === "" && !explicitNoAuth && !authChanged && endpointSameOrigin) {
            const existingEnvRef = existingEntries.get(apiKeyEnvName) ?? "";
            if (existingEnvRef !== ""
                && API_KEY_ENV_RE.test(existingEnvRef)
                && !isSecretLikeEnvName(existingEnvRef, env)
                && readEnv(env, existingEnvRef) !== "") {
                probeKey = readEnv(env, existingEnvRef);
            }
            else if ((existingEntries.get(apiKeyName) ?? "") !== "") {
                probeKey = existingEntries.get(apiKeyName);
            }
        }
        this.probeKey = probeKey;
        return null;
    }
    async selectModel() {
        const { parsed, existingEntries, linePrompt, stdout, stderr, env, probe } = this.context;
        const { targetConfig, updates, noProbe } = parsed;
        const { role, activePreset, endpoint, validatedEndpoint, probeKey, modelContexts } = this;
        const modelKey = roleKey(role, "MODEL");
        let selectedModel = updates.get(modelKey) ?? "";
        if (selectedModel === "") {
            const existingModel = existingEntries.get(modelKey) ?? "";
            const fallbackModel = activePreset?.defaultModel || existingModel || "local";
            const isFireworksPreset = activePreset?.id === "fireworks" || activePreset?.id === "fireworks-us";
            const quickModels = activePreset?.quickModels ?? [];
            const candidates = [];
            const seen = new Set();
            const pushUnique = (m) => {
                const clean = sanitizeForTty(m);
                if (clean.trim() !== "" && !seen.has(clean)) {
                    seen.add(clean);
                    candidates.push(clean);
                }
            };
            const mergeContextMap = (src, overwrite, transformKey) => {
                if (!src)
                    return;
                for (const [rawKey, v] of Object.entries(src)) {
                    const k = transformKey ? transformKey(rawKey) : rawKey;
                    if (k.trim() === "")
                        continue;
                    if (typeof v === "number" && Number.isSafeInteger(v) && v > 0) {
                        if (overwrite || !Object.hasOwn(modelContexts, k)) {
                            modelContexts[k] = v;
                        }
                    }
                }
            };
            let probeSource = null;
            if (!noProbe) {
                stdout.write(`Checking ${sanitizeForTty(describeV3Endpoint(validatedEndpoint))} /models ...\n`);
                const probeSnap = readConfigSnapshot(targetConfig);
                const redact = buildRedactor(collectSecretValues(probeSnap, env, probeKey === "" ? [] : [probeKey]));
                const cleanProbeText = (s) => redact(sanitizeForTty(redact(s)));
                const probeRes = await probe({
                    endpoint,
                    apiKey: probeKey,
                    timeoutMs: 5000,
                    includeDocsFallback: true,
                    redact,
                });
                if (probeRes.ok) {
                    mergeContextMap(probeRes.modelContexts, true, cleanProbeText);
                    if (isFireworksPreset) {
                        mergeContextMap(FIREWORKS_MODEL_CONTEXTS, false);
                    }
                    if (typeof probeRes.source === "string" && probeRes.source !== "") {
                        const safeSrc = cleanProbeText(probeRes.source);
                        probeSource = safeSrc !== "" ? safeSrc : null;
                    }
                    if (typeof probeRes.warning === "string" && probeRes.warning !== "") {
                        stderr.write(`ds-worker setup: note: ${cleanProbeText(probeRes.warning)}\n`);
                    }
                    if (isFireworksPreset && probeRes.models.length > 0) {
                        if (quickModels.includes("auto"))
                            pushUnique("auto");
                        for (const m of probeRes.models)
                            pushUnique(cleanProbeText(m));
                        for (const q of quickModels)
                            pushUnique(q);
                    }
                    else {
                        for (const q of quickModels)
                            pushUnique(q);
                        for (const m of probeRes.models)
                            pushUnique(cleanProbeText(m));
                    }
                }
                else {
                    for (const q of quickModels)
                        pushUnique(q);
                    if (isFireworksPreset) {
                        mergeContextMap(FIREWORKS_MODEL_CONTEXTS, false);
                    }
                    if (probeRes.error) {
                        stderr.write(`ds-worker setup: note: /models probe unavailable (${cleanProbeText(probeRes.error)}); enter model manually\n`);
                    }
                }
            }
            else {
                for (const q of quickModels)
                    pushUnique(q);
                if (isFireworksPreset) {
                    mergeContextMap(FIREWORKS_MODEL_CONTEXTS, false);
                }
            }
            if (candidates.length === 0) {
                const v = await linePrompt(modelKey, fallbackModel);
                if (v === null) {
                    stderr.write("ds-worker setup: cancelled\n");
                    return 130;
                }
                selectedModel = v.trim();
            }
            else if (candidates.length === 1) {
                const v = await linePrompt(modelKey, sanitizeForTty(candidates[0]));
                if (v === null) {
                    stderr.write("ds-worker setup: cancelled\n");
                    return 130;
                }
                selectedModel = v.trim();
            }
            else {
                let filtered = candidates;
                let showAll = false;
                const sourceTag = probeSource ? ` [${sanitizeForTty(probeSource)}]` : "";
                for (;;) {
                    const shown = showAll ? filtered : filtered.slice(0, 20);
                    stdout.write(`\nAvailable models (${filtered.length} total, showing ${shown.length})${sourceTag}:\n`);
                    shown.forEach((m, idx) => {
                        const safeModel = sanitizeForTty(m);
                        const ctx = Object.hasOwn(modelContexts, m) ? modelContexts[m] : undefined;
                        const ctxTag = typeof ctx === "number" && Number.isSafeInteger(ctx) && ctx > 0 ? ` (${ctx} ctx)` : "";
                        stdout.write(`  [${idx + 1}] ${safeModel}${ctxTag}\n`);
                    });
                    if (filtered.length > shown.length) {
                        stdout.write(`  ... ${filtered.length - shown.length} more (type /keyword to filter, or /all to show all)\n`);
                    }
                    const defaultChoice = shown.includes(activePreset?.defaultModel ?? "")
                        ? activePreset.defaultModel
                        : shown.includes(existingModel) ? existingModel : shown[0];
                    const ans = await linePrompt("Model (number, /filter, or ID)", sanitizeForTty(defaultChoice));
                    if (ans === null) {
                        stderr.write("ds-worker setup: cancelled\n");
                        return 130;
                    }
                    const trimmed = ans.trim();
                    if (trimmed.startsWith("/") && !candidates.includes(trimmed)) {
                        if (trimmed.toLowerCase() === "/all") {
                            if (filtered.length <= 20 && filtered !== candidates) {
                                filtered = candidates;
                            }
                            showAll = true;
                            continue;
                        }
                        const kw = trimmed.slice(1).toLowerCase();
                        showAll = false;
                        filtered = kw === "" ? candidates : candidates.filter((m) => m.toLowerCase().includes(kw));
                        if (filtered.length === 0) {
                            stdout.write(`No models matched '${sanitizeForTty(kw)}'. Showing all.\n`);
                            filtered = candidates;
                        }
                        continue;
                    }
                    const num = Number.parseInt(trimmed, 10);
                    if (Number.isInteger(num) && String(num) === trimmed && num >= 1 && num <= shown.length) {
                        selectedModel = shown[num - 1];
                    }
                    else {
                        selectedModel = trimmed;
                    }
                    break;
                }
            }
            updates.set(modelKey, selectedModel);
        }
        this.selectedModel = selectedModel;
        return null;
    }
    async promptRemainingFields() {
        const { parsed, existingEntries, linePrompt, stderr } = this.context;
        const { updates } = parsed;
        const { role, activePreset, selectedModel, modelContexts } = this;
        const effKey = roleKey(role, "EFFORT");
        const cwKey = roleKey(role, "CONTEXT_WINDOW");
        const wireKey = roleKey(role, "WIRE");
        if (!updates.has(effKey)) {
            const effDef = existingEntries.get(effKey) || activePreset?.defaultEffort || "max";
            const v = await linePrompt(`${effKey} (none|low|medium|high|max|off|minimal|xhigh)`, effDef);
            if (v === null) {
                stderr.write("ds-worker setup: cancelled\n");
                return 130;
            }
            updates.set(effKey, v.trim());
        }
        if (!updates.has(cwKey)) {
            const rawAutoCtx = Object.hasOwn(modelContexts, selectedModel) ? modelContexts[selectedModel] : undefined;
            const autoCtx = typeof rawAutoCtx === "number" && Number.isSafeInteger(rawAutoCtx) && rawAutoCtx > 0
                ? rawAutoCtx
                : undefined;
            const effectiveExistingCw = existingEntries.get(cwKey) || existingEntries.get("DS_CONTEXT_WINDOW") || "";
            const shouldPromptCw = role === null
                || effectiveExistingCw === ""
                || (autoCtx !== undefined && String(autoCtx) !== effectiveExistingCw);
            if (shouldPromptCw) {
                const cwDef = autoCtx !== undefined
                    ? String(autoCtx)
                    : (existingEntries.get(cwKey) || existingEntries.get("DS_CONTEXT_WINDOW") || String(activePreset?.defaultContextWindow ?? 131072));
                const v = await linePrompt(cwKey, cwDef);
                if (v === null) {
                    stderr.write("ds-worker setup: cancelled\n");
                    return 130;
                }
                const trimmedCw = v.trim();
                if (trimmedCw !== "" || role === null || existingEntries.has(cwKey)) {
                    updates.set(cwKey, trimmedCw);
                }
            }
        }
        if (!updates.has(wireKey) && (role === "critic" || role === "direct")) {
            const wireDef = existingEntries.get(wireKey) || "chat";
            const v = await linePrompt(`${wireKey} (chat|responses)`, wireDef);
            if (v === null) {
                stderr.write("ds-worker setup: cancelled\n");
                return 130;
            }
            updates.set(wireKey, v.trim());
        }
        return null;
    }
}
