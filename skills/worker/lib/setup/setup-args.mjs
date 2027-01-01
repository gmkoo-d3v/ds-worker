import { resolve } from "node:path";
import { V3_ROLES, configPath, normalizeEndpointForBinding, resolveConfigPath } from "../config/config.mjs";
import { SETUP_PRESETS, firstDetectedEnv, isValidLocalEndpoint } from "./setup-presets.mjs";
import { probeModels } from "../http/http-client.mjs";
import { SetupError, isDirectKeyName } from "./setup-storage.mjs";
import { callerDir, envValue } from "../platform/io.mjs";
export const API_KEY_ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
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
export const PRESET_BY_ID = new Map(SETUP_PRESETS.map((p) => [p.id, p]));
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
  --wire <chat|responses|anthropic>  wire protocol (responses only for critic/direct)
  --context-window <n>           context window in tokens
  --max-output-tokens <n>        max output tokens per call
  --token-budget <n>             total token budget per run
  --stream-options-usage <mode>  auto | on | off
  --set KEY=VALUE                set any allowed v3 config key (no direct *_API_KEY on argv)
  --prompt-api-key               read direct API key from TTY with no echo (interactive only)`;
export async function readTtyLine(label, stdin, stdout, secret) {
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
export function roleKey(role, suffix) {
    return role === null ? `DS_${suffix}` : `DS_${role.toUpperCase()}_${suffix}`;
}
export function effectiveRuntimeContextWindow(targetRole, existingEntries, updates, env) {
    const baseFileCw = updates.has("DS_CONTEXT_WINDOW")
        ? updates.get("DS_CONTEXT_WINDOW")
        : (existingEntries.get("DS_CONTEXT_WINDOW") ?? "");
    const baseEnvCw = envValue(env, "DS_CONTEXT_WINDOW") ?? "";
    if (targetRole === null) {
        return baseEnvCw || baseFileCw;
    }
    const roleCwKey = roleKey(targetRole, "CONTEXT_WINDOW");
    const roleFileCw = updates.has(roleCwKey)
        ? updates.get(roleCwKey)
        : (existingEntries.get(roleCwKey) ?? "");
    const roleEnvCw = envValue(env, roleCwKey) ?? "";
    return roleEnvCw || roleFileCw || baseEnvCw || baseFileCw;
}
export function effectiveWire(role, entries, updates, env) {
    const layer = (key) => envValue(env, key) || (updates.get(key) ?? entries.get(key));
    const wire = layer(roleKey(role, "WIRE")) || layer("DS_WIRE");
    return wire === "anthropic" || wire === "responses" ? wire : "chat";
}
export function applyNonInteractivePreset(preset, role, existingEntries, updates, env) {
    const epKey = roleKey(role, "ENDPOINT");
    const modelKey = roleKey(role, "MODEL");
    const envKey = roleKey(role, "API_KEY_ENV");
    const directKey = roleKey(role, "API_KEY");
    const effortKey = roleKey(role, "EFFORT");
    const wireKey = roleKey(role, "WIRE");
    const cwKey = roleKey(role, "CONTEXT_WINDOW");
    if (preset.kind === "custom" && (updates.get(epKey) ?? "").trim() === "") {
        throw new SetupError(`--non-interactive --preset ${preset.id} requires --endpoint`, 2);
    }
    if (!updates.has(epKey)) {
        if (preset.endpoint) {
            updates.set(epKey, preset.endpoint);
        }
        else if (preset.id === "local") {
            const existingOwnEp = existingEntries.get(epKey) ?? "";
            const existingEffectiveEp = existingOwnEp || (existingEntries.get("DS_ENDPOINT") ?? "");
            if (isValidLocalEndpoint(existingOwnEp) || (role !== null && isValidLocalEndpoint(existingEffectiveEp))) {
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
    if (!updates.has(wireKey)) {
        const effective = effectiveWire(role, existingEntries, updates, env);
        const desired = preset.defaultWire ?? "chat";
        const supportsResponses = preset.supportsResponses && (role === null || role === "direct" || role === "critic");
        if (desired === "anthropic" || (effective !== desired && !(effective === "responses" && supportsResponses))) {
            updates.set(wireKey, desired);
        }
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
                || (envValue(env, "DS_API_KEY") ?? "") !== ""
                || (envValue(env, "DS_API_KEY_ENV") ?? "") !== "";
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
export function parseSetupArgs(argv, stdout, stderr, env) {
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
                return { kind: "exit", code: 0 };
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
                return { kind: "exit", code: 2 };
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
                    return { kind: "exit", code: 2 };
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
                    return { kind: "exit", code: 2 };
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
                    return { kind: "exit", code: 2 };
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
                    return { kind: "exit", code: 2 };
                }
                const key = pair.slice(0, eq).trim();
                const value = pair.slice(eq + 1);
                if (isDirectKeyName(key) && value !== "") {
                    stderr.write(`ds-worker setup: direct API key '${key}' is forbidden on argv (use ${key}_ENV or interactive --prompt-api-key)\n`);
                    return { kind: "exit", code: 2 };
                }
                updates.set(key, value);
                recordNonGui(arg);
                continue;
            }
            if (!arg.startsWith("-")) {
                stderr.write("ds-worker setup: unexpected positional argument\n");
                return { kind: "exit", code: 2 };
            }
            const safeArg = arg.includes("=") ? `${arg.slice(0, arg.indexOf("="))}=...` : arg;
            stderr.write(`ds-worker setup: unknown option '${safeArg}'\n`);
            return { kind: "exit", code: 2 };
        }
    }
    catch (err) {
        if (err instanceof SetupError) {
            stderr.write(`ds-worker setup: ${err.message}\n`);
            return { kind: "exit", code: err.exitCode };
        }
        throw err;
    }
    return {
        kind: "parsed", nonInteractive, noDoctor, noProbe, gui, guiPort, portExplicit, guiNoOpen,
        promptApiKey, targetConfig, role, roleExplicit, presetArg, updates, pendingRoleFlags, nonGuiFlags,
    };
}
