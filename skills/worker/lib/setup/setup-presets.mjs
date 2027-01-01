import { envValue } from "../platform/io.mjs";
import { normalizeEndpointForBinding } from "../config/config.mjs";
import { FIREWORKS_FALLBACK_MODELS, FIREWORKS_US_FALLBACK_MODELS, } from "../http/fireworks-catalog.mjs";
import { validateV3Endpoint } from "../http/http-client.mjs";
function makeQuickContextMap(entries) {
    const map = Object.create(null);
    for (const [k, v] of entries) {
        if (Number.isSafeInteger(v) && v > 0)
            map[k] = v;
    }
    return Object.freeze(map);
}
const ANTHROPIC_QUICK_MODELS = Object.freeze([
    "claude-opus-5-6",
    "claude-sonnet-5-6",
    "claude-haiku-5-5",
    "claude-fable-5-2",
]);
const ANTHROPIC_MODEL_CONTEXTS = makeQuickContextMap(ANTHROPIC_QUICK_MODELS.map((model) => [model, 1_000_000]));
const GOOGLE_QUICK_MODELS = Object.freeze([
    "gemini-4-carbon",
    "gemini-4-neon",
    "gemini-4-hydrogen",
    "gemini-helium",
    "gemini-3.8-flash",
    "gemini-3.5-flash-lite",
    "gemini-flash-latest",
    "gemini-pro-latest",
]);
const GOOGLE_MODEL_CONTEXTS = makeQuickContextMap(GOOGLE_QUICK_MODELS.map((m) => [m, 1_048_576]));
const OPENAI_QUICK_MODELS = Object.freeze([
    "gpt-6.3-astra",
    "gpt-6.2-sol",
    "gpt-6.2-astra",
    "gpt-6.1-terra",
    "gpt-6.1-sol",
    "gpt-6-luna",
    "gpt-5.6-sol",
    "gpt-5.4",
]);
const DEEPSEEK_QUICK_MODELS = Object.freeze([
    "deepseek-v4-pro",
    "deepseek-flash",
]);
export const SETUP_PRESETS = [
    {
        id: "local",
        label: "Local server (vLLM, llama.cpp, Ollama, LM Studio, etc.)",
        kind: "local",
        defaultEffort: "max",
        supportsResponses: false,
        defaultContextWindow: 131072,
    },
    {
        id: "fireworks",
        label: "Fireworks / Nexus (https://api.fireworks.ai/inference/v1)",
        kind: "hosted",
        endpoint: "https://api.fireworks.ai/inference/v1",
        envVars: ["FIREWORKS_API_KEY"],
        quickModels: FIREWORKS_FALLBACK_MODELS,
        defaultModel: "auto",
        defaultEffort: "high",
        supportsResponses: true,
        defaultContextWindow: 131072,
    },
    {
        id: "fireworks-us",
        label: "Fireworks / Nexus US (https://us.api.fireworks.ai/inference/v1)",
        kind: "hosted",
        endpoint: "https://us.api.fireworks.ai/inference/v1",
        envVars: ["FIREWORKS_API_KEY"],
        quickModels: FIREWORKS_US_FALLBACK_MODELS,
        defaultModel: "auto",
        defaultEffort: "high",
        supportsResponses: true,
        defaultContextWindow: 131072,
    },
    {
        id: "coralbricks",
        label: "CoralBricks (https://inference.coralbricks.ai/v1)",
        kind: "hosted",
        endpoint: "https://inference.coralbricks.ai/v1",
        envVars: ["CORALBRICKS_API_KEY"],
        defaultEffort: "high",
        supportsResponses: true,
        defaultContextWindow: 131072,
    },
    {
        id: "commandcode",
        label: "Command Code (https://api.commandcode.ai/provider/v1)",
        kind: "hosted",
        endpoint: "https://api.commandcode.ai/provider/v1",
        envVars: ["COMMAND_CODE_API_KEY", "COMMANDCODE_API_KEY"],
        defaultEffort: "high",
        supportsResponses: true,
        defaultContextWindow: 131072,
    },
    {
        id: "opencode-zen",
        label: "OpenCode Zen (https://opencode.ai/zen/v1)",
        kind: "hosted",
        endpoint: "https://opencode.ai/zen/v1",
        envVars: ["OPENCODE_API_KEY"],
        defaultEffort: "high",
        supportsResponses: true,
        defaultContextWindow: 131072,
    },
    {
        id: "opencode-go",
        label: "OpenCode Go (https://opencode.ai/zen/go/v1)",
        kind: "hosted",
        endpoint: "https://opencode.ai/zen/go/v1",
        envVars: ["OPENCODE_API_KEY"],
        defaultEffort: "high",
        supportsResponses: false,
        defaultContextWindow: 131072,
    },
    {
        id: "openai",
        label: "OpenAI (https://api.openai.com/v1)",
        kind: "hosted",
        endpoint: "https://api.openai.com/v1",
        envVars: ["OPENAI_API_KEY"],
        quickModels: OPENAI_QUICK_MODELS,
        defaultEffort: "high",
        supportsResponses: true,
        defaultContextWindow: 131072,
    },
    {
        id: "anthropic",
        label: "Anthropic Claude (https://api.anthropic.com/v1)",
        kind: "hosted",
        endpoint: "https://api.anthropic.com/v1",
        envVars: ["ANTHROPIC_API_KEY"],
        quickModels: ANTHROPIC_QUICK_MODELS,
        quickModelContexts: ANTHROPIC_MODEL_CONTEXTS,
        defaultWire: "anthropic",
        defaultEffort: "high",
        supportsResponses: false,
        defaultContextWindow: 1_000_000,
    },
    {
        id: "google",
        label: "Google Gemini (https://generativelanguage.googleapis.com/v1beta/openai)",
        kind: "hosted",
        endpoint: "https://generativelanguage.googleapis.com/v1beta/openai",
        envVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
        quickModels: GOOGLE_QUICK_MODELS,
        quickModelContexts: GOOGLE_MODEL_CONTEXTS,
        defaultWire: "chat",
        defaultEffort: "high",
        supportsResponses: false,
        defaultContextWindow: 1048576,
    },
    {
        id: "deepseek",
        label: "DeepSeek (https://api.deepseek.com/v1)",
        kind: "hosted",
        endpoint: "https://api.deepseek.com/v1",
        envVars: ["DEEPSEEK_API_KEY"],
        quickModels: DEEPSEEK_QUICK_MODELS,
        defaultEffort: "high",
        supportsResponses: false,
        defaultContextWindow: 131072,
    },
    {
        id: "openrouter",
        label: "OpenRouter (https://openrouter.ai/api/v1)",
        kind: "hosted",
        endpoint: "https://openrouter.ai/api/v1",
        envVars: ["OPENROUTER_API_KEY"],
        defaultEffort: "high",
        supportsResponses: false,
        defaultContextWindow: 131072,
    },
    {
        id: "custom",
        label: "Custom OpenAI-compatible URL",
        kind: "custom",
        defaultEffort: "high",
        supportsResponses: false,
        defaultContextWindow: 131072,
    },
    {
        id: "custom-anthropic",
        label: "Custom Anthropic-compatible URL",
        kind: "custom",
        defaultWire: "anthropic",
        defaultEffort: "high",
        supportsResponses: false,
        defaultContextWindow: 131072,
    },
];
export function sameEndpointOrigin(a, b) {
    if (a === "" || b === "")
        return false;
    if (a === b)
        return true;
    try {
        return normalizeEndpointForBinding(a) === normalizeEndpointForBinding(b);
    }
    catch {
        return false;
    }
}
export function detectPresetFromEndpoint(endpoint) {
    if (endpoint === "")
        return null;
    let norm;
    try {
        norm = normalizeEndpointForBinding(endpoint);
    }
    catch {
        return null;
    }
    for (const preset of SETUP_PRESETS) {
        if (!preset.endpoint)
            continue;
        try {
            if (normalizeEndpointForBinding(preset.endpoint) === norm)
                return preset;
        }
        catch { }
    }
    return null;
}
export function readEnv(env, name) {
    return name === "" ? "" : envValue(env, name) ?? "";
}
export function firstDetectedEnv(preset, env) {
    for (const name of preset?.envVars ?? []) {
        if (readEnv(env, name) !== "")
            return name;
    }
    return null;
}
const IPV4_127_RE = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const IPV4_10_RE = /^10(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const IPV4_192_168_RE = /^192\.168(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){2}$/;
const IPV4_172_16_31_RE = /^172\.(?:1[6-9]|2\d|3[01])(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){2}$/;
export function isLocalOrPrivateHost(hostname) {
    const lower = hostname.toLowerCase();
    if (lower === "localhost" || lower === "::1" || lower === "[::1]")
        return true;
    if (lower.endsWith(".local") && lower.length > ".local".length)
        return true;
    return (IPV4_127_RE.test(lower)
        || IPV4_10_RE.test(lower)
        || IPV4_192_168_RE.test(lower)
        || IPV4_172_16_31_RE.test(lower));
}
export function parseLocalEndpointDefaults(existingEndpoint) {
    const fallback = {
        raw: "",
        protocol: "http:",
        host: "127.0.0.1",
        port: "8000",
        implicitPort: false,
        pathAndQuery: "/v1",
    };
    if (existingEndpoint === "" || detectPresetFromEndpoint(existingEndpoint) !== null) {
        return fallback;
    }
    try {
        const u = new URL(existingEndpoint);
        if (u.protocol !== "http:" && u.protocol !== "https:")
            return fallback;
        if (u.username !== "" || u.password !== "")
            return fallback;
        if (!isLocalOrPrivateHost(u.hostname))
            return fallback;
        const defaultPort = u.protocol === "https:" ? "443" : "80";
        const implicitPort = u.port === "";
        const port = implicitPort ? defaultPort : u.port;
        return {
            raw: existingEndpoint,
            protocol: u.protocol,
            host: u.hostname || "127.0.0.1",
            port,
            implicitPort,
            pathAndQuery: `${u.pathname || "/v1"}${u.search}`,
        };
    }
    catch {
        return fallback;
    }
}
export function formatLocalHost(hostInput) {
    const trimmed = hostInput.trim();
    return trimmed.includes(":") && !trimmed.startsWith("[") ? `[${trimmed}]` : trimmed;
}
export function buildLocalEndpoint(hostInput, portInput, defaults) {
    const trimmed = hostInput.trim();
    if (/^https?:\/\//i.test(trimmed))
        return trimmed;
    const def = defaults ?? parseLocalEndpointDefaults("");
    const host = formatLocalHost(trimmed || def.host);
    const port = portInput.trim();
    const defaultPort = def.protocol === "https:" ? "443" : "80";
    if (def.raw !== ""
        && host.toLowerCase() === formatLocalHost(def.host).toLowerCase()
        && (port === def.port || (port === "" && def.implicitPort))) {
        return def.raw;
    }
    const omitPort = port === "" || (def.implicitPort && port === defaultPort);
    const authority = omitPort ? host : `${host}:${port}`;
    return `${def.protocol}//${authority}${def.pathAndQuery}`;
}
export function isValidLocalEndpoint(raw) {
    if (raw === "")
        return false;
    try {
        validateV3Endpoint(raw, false);
    }
    catch {
        return false;
    }
    return parseLocalEndpointDefaults(raw).raw !== "";
}
