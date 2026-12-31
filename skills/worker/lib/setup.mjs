import { lstatSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { V3_ROLES, buildRedactor, canonicalPath, collectSecretValues, configPath, findDummyOrShortApiKeyReason, isSecretLikeEnvName, normalizeEndpointForBinding, overlapsPi, readConfigSnapshot, resolveConfigPath, trustedConfigPath, validateConfigDirAncestors, } from "./config.mjs";
import { FIREWORKS_MODEL_CONTEXTS } from "./fireworks-catalog.mjs";
import { SETUP_PRESETS, buildLocalEndpoint, detectPresetFromEndpoint, firstDetectedEnv, isValidLocalEndpoint, parseLocalEndpointDefaults, readEnv, } from "./setup-presets.mjs";
export { SETUP_PRESETS };
import { describeV3Endpoint, probeModels, validateV3Endpoint } from "./http-client.mjs";
import { SetupError, checkParentDirSafe, clearStaleAuth, isDirectKeyName, parseExistingEntries, readExistingForUpdate, updateConfigFileAtomic, validateConfigUpdate, validateMergedAuthAndTransport, validateMergedWireConfig, validateSetupEntry, } from "./setup-storage.mjs";
export { SetupError, clearStaleAuth, updateConfigFileAtomic, validateConfigUpdate, validateMergedAuthAndTransport, validateMergedWireConfig, validateSetupEntry, };
import { callerDir, foldPath } from "./io.mjs";
const API_KEY_ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_OTHER_ESC_RE = /\x1b(?:[@-Z\\-_]|\[[0-?]*[ -/]*)/g;
const ASCII_CTRL_RE = /[\x00-\x1f\x7f]/g;
export function sanitizeForTty(value) {
    return value
        .replace(ANSI_OSC_RE, "")
        .replace(ANSI_CSI_RE, "")
        .replace(ANSI_OTHER_ESC_RE, "")
        .replace(ASCII_CTRL_RE, "");
}
const PRESET_BY_ID = new Map(SETUP_PRESETS.map((p) => [p.id, p]));
const PRESET_IDS = SETUP_PRESETS.map((p) => p.id).join("|");
const SETUP_USAGE = `usage: ds-worker setup [options]
  --gui                          open local web UI (127.0.0.1 only, alias for 'ds-worker ui')
  --preset <id>                  provider preset (${PRESET_IDS})
  --non-interactive              run without interactive prompts
  --no-doctor                    skip 'ds-doctor --offline' after saving
  --no-probe                     skip interactive GET /models discovery
  --config <path>                target config file (default: ${configPath})
  --role <role>                  scope flags to DS_<ROLE>_* (explorer|reviewer|worker|critic|direct)
  --model <model>                model identifier
  --endpoint <url>               OpenAI-compatible base URL (e.g. http://127.0.0.1:8000/v1)
  --api-key-env <VAR>            env var name holding the API key
  --effort <level>               reasoning effort (none|low|medium|high|max|off|minimal|xhigh)
  --wire <chat|responses>        wire protocol (responses only for critic/direct)
  --context-window <n>           context window in tokens
  --max-output-tokens <n>        max output tokens per call
  --token-budget <n>             total token budget per run
  --stream-options-usage <mode>  auto | on | off
  --set KEY=VALUE                set any allowed v3 config key (no direct *_API_KEY on argv)
  --prompt-api-key               read direct API key from TTY with no echo (interactive only)`;
async function readTtyLine(label, stdin, stdout, secret) {
    return await new Promise((resolvePromise) => {
        const rawCapable = stdin;
        const prevRaw = rawCapable.isTTY ? Boolean(rawCapable.isRaw) : false;
        let buf = "";
        let done = false;
        const onSigint = () => finish(null);
        const cleanup = () => {
            stdin.off("data", onData);
            stdin.off("end", onEnd);
            process.off("SIGINT", onSigint);
            if (secret && rawCapable.isTTY && typeof rawCapable.setRawMode === "function") {
                try {
                    rawCapable.setRawMode(prevRaw);
                }
                catch { }
            }
            if (typeof rawCapable.pause === "function")
                rawCapable.pause();
        };
        const finish = (value) => {
            if (done)
                return;
            done = true;
            cleanup();
            if (secret)
                stdout.write("\n");
            resolvePromise(value);
        };
        const onEnd = () => finish(null);
        const onData = (chunk) => {
            const raw = typeof chunk === "string" ? chunk : chunk.toString("utf8");
            // Strip bracketed paste markers and ANSI/CSI escape sequences.
            const text = raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
            for (const ch of text) {
                if (ch === "\u0003" || ch === "\u0004") {
                    finish(null);
                    return;
                }
                if (ch === "\r" || ch === "\n") {
                    finish(buf);
                    return;
                }
                if (ch === "\u007f" || ch === "\b") {
                    buf = buf.slice(0, -1);
                    continue;
                }
                buf += ch;
            }
        };
        stdout.write(label);
        if (secret && rawCapable.isTTY && typeof rawCapable.setRawMode === "function") {
            rawCapable.setRawMode(true);
        }
        if (typeof rawCapable.resume === "function")
            rawCapable.resume();
        process.once("SIGINT", onSigint);
        stdin.on("data", onData);
        stdin.on("end", onEnd);
    });
}
function defaultRunDoctor(targetConfig, env = process.env) {
    const doctorScript = fileURLToPath(new URL("./ds-doctor.mjs", import.meta.url));
    const res = spawnSync(process.execPath, [doctorScript, "--offline"], {
        env: { ...env, DS_CONFIG: targetConfig },
        stdio: "inherit",
        windowsHide: true,
    });
    return res.status ?? 1;
}
function roleKey(role, suffix) {
    return role === null ? `DS_${suffix}` : `DS_${role.toUpperCase()}_${suffix}`;
}
function effectiveRuntimeContextWindow(targetRole, existingEntries, updates, env) {
    const baseFileCw = updates.has("DS_CONTEXT_WINDOW")
        ? updates.get("DS_CONTEXT_WINDOW")
        : (existingEntries.get("DS_CONTEXT_WINDOW") ?? "");
    const baseEnvCw = typeof env.DS_CONTEXT_WINDOW === "string" ? env.DS_CONTEXT_WINDOW : "";
    if (targetRole === null) {
        return baseEnvCw || baseFileCw;
    }
    const roleCwKey = roleKey(targetRole, "CONTEXT_WINDOW");
    const roleFileCw = updates.has(roleCwKey)
        ? updates.get(roleCwKey)
        : (existingEntries.get(roleCwKey) ?? "");
    const roleEnvCw = typeof env[roleCwKey] === "string" ? env[roleCwKey] : "";
    return roleEnvCw || roleFileCw || baseEnvCw || baseFileCw;
}
function applyNonInteractivePreset(preset, role, existingEntries, updates, env) {
    const epKey = roleKey(role, "ENDPOINT");
    const modelKey = roleKey(role, "MODEL");
    const envKey = roleKey(role, "API_KEY_ENV");
    const directKey = roleKey(role, "API_KEY");
    const effortKey = roleKey(role, "EFFORT");
    const cwKey = roleKey(role, "CONTEXT_WINDOW");
    if (preset.id === "custom" && (updates.get(epKey) ?? "").trim() === "") {
        throw new SetupError("--non-interactive --preset custom requires --endpoint", 2);
    }
    if (!updates.has(epKey)) {
        if (preset.endpoint) {
            updates.set(epKey, preset.endpoint);
        }
        else if (preset.id === "local") {
            const existingOwnEp = existingEntries.get(epKey) ?? "";
            const existingEffectiveEp = existingOwnEp || (existingEntries.get("DS_ENDPOINT") ?? "");
            if (isValidLocalEndpoint(existingOwnEp) || (role !== null && isValidLocalEndpoint(existingEffectiveEp))) {
                // Preserve an existing valid local endpoint rather than resetting to :8000.
            }
            else {
                updates.set(epKey, "http://127.0.0.1:8000/v1");
            }
        }
    }
    if (!updates.has(modelKey) && preset.defaultModel) {
        updates.set(modelKey, preset.defaultModel);
    }
    if (!updates.has(effortKey)) {
        updates.set(effortKey, preset.defaultEffort);
    }
    if (preset.kind === "local") {
        if (role !== null && !updates.has(envKey) && !updates.has(directKey)) {
            const roleHasAuth = (existingEntries.get(directKey) ?? "") !== ""
                || (existingEntries.get(envKey) ?? "") !== "";
            const prevEffectiveEp = existingEntries.get(epKey) || existingEntries.get("DS_ENDPOINT") || "";
            const nextEffectiveEp = updates.get(epKey) ?? prevEffectiveEp;
            let endpointSameOrigin = prevEffectiveEp === nextEffectiveEp;
            if (!endpointSameOrigin && prevEffectiveEp !== "" && nextEffectiveEp !== "") {
                try {
                    endpointSameOrigin = normalizeEndpointForBinding(prevEffectiveEp) === normalizeEndpointForBinding(nextEffectiveEp);
                }
                catch {
                    endpointSameOrigin = false;
                }
            }
            const baseHasAuth = (existingEntries.get("DS_API_KEY") ?? "") !== ""
                || (existingEntries.get("DS_API_KEY_ENV") ?? "") !== ""
                || (env.DS_API_KEY ?? "") !== ""
                || (env.DS_API_KEY_ENV ?? "") !== "";
            if (!(endpointSameOrigin && roleHasAuth) && baseHasAuth) {
                updates.set(envKey, "");
                updates.set(directKey, "");
            }
        }
    }
    else if (preset.envVars && preset.envVars.length > 0 && !updates.has(envKey) && !updates.has(directKey)) {
        const detected = firstDetectedEnv(preset, env);
        updates.set(envKey, detected ?? preset.envVars[0]);
    }
    const effectiveCw = effectiveRuntimeContextWindow(role, existingEntries, updates, env);
    if (!updates.has(cwKey) && effectiveCw === "") {
        updates.set(cwKey, String(preset.defaultContextWindow));
    }
}
export async function runSetup(argv, opts = {}) {
    const stdout = opts.stdout ?? process.stdout;
    const stderr = opts.stderr ?? process.stderr;
    const stdin = opts.stdin ?? process.stdin;
    const env = opts.env ?? process.env;
    const probe = opts.probeModels ?? probeModels;
    const isTTY = opts.isTTY ?? Boolean(stdin.isTTY);
    let nonInteractive = false;
    let noDoctor = false;
    let noProbe = false;
    let gui = false;
    let guiPort = 0;
    let portExplicit = false;
    let guiNoOpen = false;
    let promptApiKey = false;
    let targetConfig = resolveConfigPath(env);
    let role = null;
    let roleExplicit = false;
    let presetArg = null;
    const updates = new Map();
    const pendingRoleFlags = [];
    const nonGuiFlags = [];
    const recordNonGui = (flag) => {
        if (!nonGuiFlags.includes(flag))
            nonGuiFlags.push(flag);
    };
    try {
        for (let i = 0; i < argv.length; i += 1) {
            const arg = argv[i];
            if (arg === "--help" || arg === "-h") {
                stdout.write(`${SETUP_USAGE}\n`);
                return 0;
            }
            if (arg === "--non-interactive") {
                nonInteractive = true;
                recordNonGui(arg);
                continue;
            }
            if (arg === "--gui") {
                gui = true;
                continue;
            }
            if (arg === "--no-open") {
                guiNoOpen = true;
                continue;
            }
            if (arg === "--no-doctor") {
                noDoctor = true;
                recordNonGui(arg);
                continue;
            }
            if (arg === "--no-probe") {
                noProbe = true;
                recordNonGui(arg);
                continue;
            }
            if (arg === "--prompt-api-key") {
                promptApiKey = true;
                recordNonGui(arg);
                continue;
            }
            if (arg === "--api-key" || arg.startsWith("--api-key=")) {
                stderr.write("ds-worker setup: --api-key is forbidden on argv (use --api-key-env or interactive --prompt-api-key)\n");
                return 2;
            }
            const takeValue = () => {
                const next = argv[i + 1];
                if (next === undefined || next === "" || next.startsWith("--") || next === "-h")
                    throw new SetupError(`missing value for ${arg}`, 2);
                i += 1;
                return next;
            };
            if (arg === "--port") {
                const raw = takeValue();
                const n = Number(raw);
                if (!/^\d+$/.test(raw) || !Number.isInteger(n) || n < 0 || n > 65535) {
                    stderr.write("ds-worker setup: --port must be an integer between 0 and 65535\n");
                    return 2;
                }
                guiPort = n;
                portExplicit = true;
                continue;
            }
            if (arg === "--preset") {
                const id = takeValue();
                const found = PRESET_BY_ID.get(id);
                if (!found) {
                    stderr.write(`ds-worker setup: unknown preset (expected ${PRESET_IDS})\n`);
                    return 2;
                }
                presetArg = found;
                recordNonGui(arg);
                continue;
            }
            if (arg === "--config") {
                targetConfig = resolve(callerDir(), takeValue());
                continue;
            }
            if (arg === "--role") {
                const r = takeValue();
                if (!V3_ROLES.includes(r)) {
                    stderr.write(`ds-worker setup: unknown role '${r}' (expected ${V3_ROLES.join("|")})\n`);
                    return 2;
                }
                role = r;
                roleExplicit = true;
                recordNonGui(arg);
                continue;
            }
            if (arg === "--model") {
                pendingRoleFlags.push(["MODEL", takeValue()]);
                recordNonGui(arg);
                continue;
            }
            if (arg === "--endpoint") {
                pendingRoleFlags.push(["ENDPOINT", takeValue()]);
                recordNonGui(arg);
                continue;
            }
            if (arg === "--api-key-env") {
                pendingRoleFlags.push(["API_KEY_ENV", takeValue()]);
                recordNonGui(arg);
                continue;
            }
            if (arg === "--effort") {
                pendingRoleFlags.push(["EFFORT", takeValue()]);
                recordNonGui(arg);
                continue;
            }
            if (arg === "--wire") {
                pendingRoleFlags.push(["WIRE", takeValue()]);
                recordNonGui(arg);
                continue;
            }
            if (arg === "--context-window") {
                pendingRoleFlags.push(["CONTEXT_WINDOW", takeValue()]);
                recordNonGui(arg);
                continue;
            }
            if (arg === "--max-output-tokens") {
                pendingRoleFlags.push(["MAX_OUTPUT_TOKENS", takeValue()]);
                recordNonGui(arg);
                continue;
            }
            if (arg === "--token-budget") {
                pendingRoleFlags.push(["TOKEN_BUDGET", takeValue()]);
                recordNonGui(arg);
                continue;
            }
            if (arg === "--stream-options-usage") {
                pendingRoleFlags.push(["STREAM_OPTIONS_USAGE", takeValue()]);
                recordNonGui(arg);
                continue;
            }
            if (arg === "--set") {
                const pair = takeValue();
                const eq = pair.indexOf("=");
                if (eq <= 0) {
                    stderr.write("ds-worker setup: --set expects KEY=VALUE\n");
                    return 2;
                }
                const key = pair.slice(0, eq).trim();
                const value = pair.slice(eq + 1);
                if (isDirectKeyName(key) && value !== "") {
                    stderr.write(`ds-worker setup: direct API key '${key}' is forbidden on argv (use ${key}_ENV or interactive --prompt-api-key)\n`);
                    return 2;
                }
                updates.set(key, value);
                recordNonGui(arg);
                continue;
            }
            if (!arg.startsWith("-")) {
                stderr.write("ds-worker setup: unexpected positional argument\n");
                return 2;
            }
            const safeArg = arg.includes("=") ? `${arg.slice(0, arg.indexOf("="))}=...` : arg;
            stderr.write(`ds-worker setup: unknown option '${safeArg}'\n`);
            return 2;
        }
    }
    catch (err) {
        if (err instanceof SetupError) {
            stderr.write(`ds-worker setup: ${err.message}\n`);
            return err.exitCode;
        }
        throw err;
    }
    if (gui) {
        if (nonGuiFlags.length > 0) {
            stderr.write(`ds-worker setup: --gui cannot be combined with ${nonGuiFlags.join(", ")}\n`);
            return 2;
        }
        const { runUi } = await import("./ui.mjs");
        const uiArgs = ["--config", targetConfig];
        if (guiPort > 0)
            uiArgs.push("--port", String(guiPort));
        if (guiNoOpen)
            uiArgs.push("--no-open");
        return runUi(uiArgs, { stdout, stderr, env: opts.env, probeModels: opts.probeModels });
    }
    if (portExplicit || guiNoOpen) {
        const guiOnly = [];
        if (portExplicit)
            guiOnly.push("--port");
        if (guiNoOpen)
            guiOnly.push("--no-open");
        stderr.write(`ds-worker setup: ${guiOnly.join(" and ")} ${guiOnly.length === 1 ? "requires" : "require"} --gui\n`);
        return 2;
    }
    if (nonInteractive && promptApiKey) {
        stderr.write("ds-worker setup: --non-interactive cannot be combined with --prompt-api-key\n");
        return 2;
    }
    for (const [suffix, value] of pendingRoleFlags) {
        updates.set(roleKey(role, suffix), value);
    }
    for (const [k, v] of updates) {
        if ((k === "DS_ENDPOINT" || k.endsWith("_ENDPOINT")) && v !== "") {
            try {
                validateV3Endpoint(v, false);
            }
            catch (error) {
                stderr.write(`ds-worker setup: ${k}: ${error instanceof Error ? error.message : String(error)}\n`);
                return 2;
            }
        }
    }
    if (promptApiKey && (updates.get(roleKey(role, "API_KEY_ENV")) ?? "") !== "") {
        stderr.write(`ds-worker setup: --prompt-api-key cannot be combined with ${roleKey(role, "API_KEY_ENV")}\n`);
        return 2;
    }
    const trusted = trustedConfigPath();
    let trustedIsSymlink = false;
    let trustedAncestorsBad = false;
    if (trusted !== "") {
        try {
            trustedIsSymlink = lstatSync(trusted, { throwIfNoEntry: false })?.isSymbolicLink() === true;
        }
        catch {
            trustedIsSymlink = true;
        }
        trustedAncestorsBad = validateConfigDirAncestors(dirname(trusted), { allowMissing: true }) !== null;
    }
    const isRedirected = trusted === "" || trustedIsSymlink || trustedAncestorsBad
        || foldPath(canonicalPath(targetConfig, callerDir())) !== foldPath(canonicalPath(trusted));
    if (isRedirected) {
        if (updates.get("DS_WORKER_SANDBOX") === "off") {
            stderr.write("ds-worker setup: DS_WORKER_SANDBOX=off is only allowed in the trusted home config\n");
            return 2;
        }
        if (updates.get("DS_VERIFY_NETWORK") === "loopback") {
            stderr.write("ds-worker setup: DS_VERIFY_NETWORK=loopback is only allowed in the trusted home config\n");
            return 2;
        }
    }
    if (overlapsPi(targetConfig, callerDir(), env.HOME)) {
        stderr.write(`ds-worker setup: config path (${targetConfig}) overlaps ~/.pi\n`);
        return 2;
    }
    if (!nonInteractive && !isTTY) {
        stderr.write("ds-worker setup: non-TTY stdin requires --non-interactive\n");
        return 2;
    }
    if (promptApiKey && !isTTY) {
        stderr.write("ds-worker setup: --prompt-api-key requires an interactive TTY\n");
        return 2;
    }
    let existing;
    try {
        checkParentDirSafe(dirname(resolve(callerDir(), targetConfig)), true);
        existing = readExistingForUpdate(targetConfig);
    }
    catch (error) {
        stderr.write(`ds-worker setup: ${error instanceof Error ? error.message : String(error)}\n`);
        return error instanceof SetupError ? error.exitCode : 2;
    }
    const existingEntries = parseExistingEntries(existing.text);
    if (!nonInteractive) {
        const linePrompt = opts.promptLine ?? (async (label, def) => {
            const ans = await readTtyLine(def ? `${label} [${def}]: ` : `${label}: `, stdin, stdout, false);
            if (ans === null)
                return null;
            return ans === "" ? def : ans;
        });
        const secretPrompt = opts.promptSecret ?? ((label) => readTtyLine(label, stdin, stdout, true));
        // 1. Choose target (default profile vs role override) unless --role was passed.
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
        const modelKey = roleKey(role, "MODEL");
        const epKey = roleKey(role, "ENDPOINT");
        const apiKeyName = roleKey(role, "API_KEY");
        const apiKeyEnvName = roleKey(role, "API_KEY_ENV");
        const effKey = roleKey(role, "EFFORT");
        const cwKey = roleKey(role, "CONTEXT_WINDOW");
        const wireKey = roleKey(role, "WIRE");
        // 2. Choose provider preset unless --endpoint or --preset was already passed.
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
        // 3. Resolve endpoint (for local, ask host/IP and port — or accept a full URL).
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
        // 4. Resolve authentication before GET /models discovery.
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
                    || (env.DS_API_KEY ?? "") !== ""
                    || (env.DS_API_KEY_ENV ?? "") !== "");
                if (endpointSameOrigin && roleHasAuth) {
                    // Preserve existing same-origin local credentials (for both config and /models probe).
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
                    // Preserve existing saved direct API key for the same endpoint origin.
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
        // Never reuse an existing credential for /models if endpoint origin changed,
        // auth mode/selection changed, or user explicitly chose no auth.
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
        // 5. Discover models via GET /models and let the user pick or filter.
        let selectedModel = updates.get(modelKey) ?? "";
        const modelContexts = Object.create(null);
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
        // 6. Effort, context window (auto-suggested), and wire (for critic/direct).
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
    }
    else {
        if (presetArg !== null) {
            try {
                applyNonInteractivePreset(presetArg, role, existingEntries, updates, env);
            }
            catch (error) {
                stderr.write(`ds-worker setup: ${error instanceof Error ? error.message : String(error)}\n`);
                return error instanceof SetupError ? error.exitCode : 2;
            }
        }
        if (updates.size === 0) {
            stderr.write("ds-worker setup: --non-interactive requires at least one setting flag (e.g. --preset, --model, --endpoint, --set)\n");
            return 2;
        }
        const rolesToCheck = [role];
        for (const r of ["direct", "critic"]) {
            if (r !== role)
                rolesToCheck.push(r);
        }
        for (const targetRole of rolesToCheck) {
            const modelKey = roleKey(targetRole, "MODEL");
            const epKey = roleKey(targetRole, "ENDPOINT");
            const cwKey = roleKey(targetRole, "CONTEXT_WINDOW");
            const effectiveCw = effectiveRuntimeContextWindow(targetRole, existingEntries, updates, env);
            if (((updates.get(modelKey) ?? "") !== "" || (updates.get(epKey) ?? "") !== "")
                && !updates.has(cwKey)
                && effectiveCw === "") {
                updates.set(cwKey, String(presetArg?.defaultContextWindow ?? 131072));
            }
        }
    }
    // Mutual-exclusion cleanup only when the paired key is actually present and non-empty.
    for (const [k, v] of [...updates]) {
        if (v === "")
            continue;
        if (k === "DS_API_KEY_ENV" || k.endsWith("_API_KEY_ENV")) {
            const pairedKey = k.slice(0, -"_ENV".length);
            if (!updates.has(pairedKey) && (existingEntries.get(pairedKey) ?? "") !== "") {
                updates.set(pairedKey, "");
            }
        }
        else if (isDirectKeyName(k)) {
            const pairedEnv = `${k}_ENV`;
            if (!updates.has(pairedEnv) && (existingEntries.get(pairedEnv) ?? "") !== "") {
                updates.set(pairedEnv, "");
            }
        }
    }
    try {
        updateConfigFileAtomic(targetConfig, updates, {
            expectedStat: existing.stat,
            expectedSha256: existing.sha256,
            env,
            onClear: (note) => stderr.write(`ds-worker setup: ${note}\n`),
        });
    }
    catch (error) {
        stderr.write(`ds-worker setup: ${error instanceof Error ? error.message : String(error)}\n`);
        return error instanceof SetupError ? error.exitCode : 2;
    }
    stdout.write(`ds-worker setup: saved ${updates.size} setting(s) to ${targetConfig}\n`);
    for (const [k, v] of updates) {
        if (v === "")
            continue;
        let candidate = "";
        if (isDirectKeyName(k)) {
            candidate = v;
        }
        else if ((k === "DS_API_KEY_ENV" || k.endsWith("_API_KEY_ENV")) && API_KEY_ENV_RE.test(v)) {
            candidate = typeof env[v] === "string" ? env[v] : "";
        }
        const reason = findDummyOrShortApiKeyReason(candidate);
        if (reason !== null) {
            stderr.write(`ds-worker setup: warning: ${k} ${reason}; leave DS_API_KEY unset for keyless local endpoints to avoid stdout JSON path over-redaction\n`);
        }
    }
    if (!noDoctor) {
        const rc = opts.runDoctor ? opts.runDoctor(targetConfig) : defaultRunDoctor(targetConfig, env);
        if (rc !== 0) {
            stderr.write(`ds-worker setup: config saved, but ds-doctor reported issues (exit ${rc})\n`);
        }
        return rc;
    }
    return 0;
}
