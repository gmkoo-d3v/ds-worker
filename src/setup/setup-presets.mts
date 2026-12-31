import { normalizeEndpointForBinding } from "../config/config.mts";
import {
  FIREWORKS_FALLBACK_MODELS,
  FIREWORKS_US_FALLBACK_MODELS,
} from "../http/fireworks-catalog.mts";
import { validateV3Endpoint } from "../http/http-client.mts";

export type SetupPresetId =
  | "local"
  | "fireworks"
  | "fireworks-us"
  | "coralbricks"
  | "commandcode"
  | "opencode-zen"
  | "opencode-go"
  | "openai"
  | "deepseek"
  | "openrouter"
  | "custom";

export type SetupPreset = {
  id: SetupPresetId;
  label: string;
  kind: "local" | "hosted" | "custom";
  endpoint?: string;
  envVars?: readonly string[];
  quickModels?: readonly string[];
  defaultModel?: string;
  defaultEffort: string;
  supportsResponses: boolean;
  defaultContextWindow: number;
};

export const SETUP_PRESETS: readonly SetupPreset[] = [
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
    defaultEffort: "high",
    supportsResponses: true,
    defaultContextWindow: 131072,
  },
  {
    id: "deepseek",
    label: "DeepSeek (https://api.deepseek.com/v1)",
    kind: "hosted",
    endpoint: "https://api.deepseek.com/v1",
    envVars: ["DEEPSEEK_API_KEY"],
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
];


export function detectPresetFromEndpoint(endpoint: string): SetupPreset | null {
  if (endpoint === "") return null;
  let norm: string;
  try {
    norm = normalizeEndpointForBinding(endpoint);
  } catch {
    return null;
  }
  for (const preset of SETUP_PRESETS) {
    if (!preset.endpoint) continue;
    try {
      if (normalizeEndpointForBinding(preset.endpoint) === norm) return preset;
    } catch {}
  }
  return null;
}

export function readEnv(env: NodeJS.ProcessEnv, name: string): string {
  if (name === "" || !Object.hasOwn(env, name)) return "";
  const val = env[name];
  return typeof val === "string" ? val : "";
}

export function firstDetectedEnv(preset: SetupPreset | null, env: NodeJS.ProcessEnv): string | null {
  for (const name of preset?.envVars ?? []) {
    if (readEnv(env, name) !== "") return name;
  }
  return null;
}

export type LocalEndpointDefaults = {
  raw: string;
  protocol: "http:" | "https:";
  host: string;
  port: string;
  implicitPort: boolean;
  pathAndQuery: string;
};

const IPV4_127_RE = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const IPV4_10_RE = /^10(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const IPV4_192_168_RE = /^192\.168(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){2}$/;
const IPV4_172_16_31_RE = /^172\.(?:1[6-9]|2\d|3[01])(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){2}$/;

export function isLocalOrPrivateHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower === "::1" || lower === "[::1]") return true;
  if (lower.endsWith(".local") && lower.length > ".local".length) return true;
  return (
    IPV4_127_RE.test(lower)
    || IPV4_10_RE.test(lower)
    || IPV4_192_168_RE.test(lower)
    || IPV4_172_16_31_RE.test(lower)
  );
}

export function parseLocalEndpointDefaults(existingEndpoint: string): LocalEndpointDefaults {
  const fallback: LocalEndpointDefaults = {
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
    if (u.protocol !== "http:" && u.protocol !== "https:") return fallback;
    if (u.username !== "" || u.password !== "") return fallback;
    if (!isLocalOrPrivateHost(u.hostname)) return fallback;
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
  } catch {
    return fallback;
  }
}

export function formatLocalHost(hostInput: string): string {
  const trimmed = hostInput.trim();
  return trimmed.includes(":") && !trimmed.startsWith("[") ? `[${trimmed}]` : trimmed;
}

export function buildLocalEndpoint(
  hostInput: string,
  portInput: string,
  defaults?: LocalEndpointDefaults,
): string {
  const trimmed = hostInput.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const def = defaults ?? parseLocalEndpointDefaults("");
  const host = formatLocalHost(trimmed || def.host);
  const port = portInput.trim();
  const defaultPort = def.protocol === "https:" ? "443" : "80";
  if (
    def.raw !== ""
    && host.toLowerCase() === formatLocalHost(def.host).toLowerCase()
    && (port === def.port || (port === "" && def.implicitPort))
  ) {
    return def.raw;
  }
  const omitPort = port === "" || (def.implicitPort && port === defaultPort);
  const authority = omitPort ? host : `${host}:${port}`;
  return `${def.protocol}//${authority}${def.pathAndQuery}`;
}

export function isValidLocalEndpoint(raw: string): boolean {
  if (raw === "") return false;
  try {
    validateV3Endpoint(raw, false);
  } catch {
    return false;
  }
  return parseLocalEndpointDefaults(raw).raw !== "";
}

