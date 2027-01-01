import { envValue } from "../platform/io.mts";
import {
  type V3Role,
  type WireMode,
  type StreamUsageMode,
  VALID_EFFORT_VALUES,
  V3_LEGACY_KEY_MAP,
  API_KEY_ENV_NAME_RE,
  POSITIVE_INT_RE,
  ConfigError,
  type ConfigSnapshot,
  checkNoCtrl,
} from "./config-schema.mts";
import { isSecretLikeEnvName, maskApiKeyEnvName, normalizeEndpointForBinding } from "./config-secrets.mts";

export function detectLegacyV2Config(
  snapshot: ConfigSnapshot,
  env: NodeJS.ProcessEnv = process.env,
): { isLegacy: boolean; legacyKeys: string[]; guidance: string } {
  const hasV3Endpoint = (snapshot.entries.get("DS_ENDPOINT") ?? "") !== "" || (envValue(env, "DS_ENDPOINT") ?? "") !== "";
  if (hasV3Endpoint) return { isLegacy: false, legacyKeys: [], guidance: "" };
  const legacyKeys: string[] = [];
  for (const key of Object.keys(V3_LEGACY_KEY_MAP)) {
    if ((snapshot.entries.get(key) ?? "") !== "" || (envValue(env, key) ?? "") !== "") {
      legacyKeys.push(key);
    }
  }
  if (legacyKeys.length === 0) return { isLegacy: false, legacyKeys: [], guidance: "" };
  const mappings = legacyKeys.map((k) => `${k} -> ${V3_LEGACY_KEY_MAP[k]}`).join(", ");
  return {
    isLegacy: true,
    legacyKeys,
    guidance: `Legacy v2 config key(s) detected (${mappings}). Run 'ds-worker setup' or rename them to v3 keys (with DS_ENDPOINT separate from DS_MODEL).`,
  };
}

export type CliRoleOverrides = {
  model?: string;
  endpoint?: string;
  apiKeyEnv?: string;
  effort?: string;
  variant?: string;
  wire?: string;
};

export type ResolvedRoleConfig = {
  role: V3Role;
  model: string;
  endpoint: string;
  normalizedEndpoint: string;
  apiKey: string;
  apiKeyEnv: string;
  effort: string;
  wire: WireMode;
  contextWindow: number | null;
  contextWindowExplicit: boolean;
  maxOutputTokens: number;
  tokenBudget: number;
  streamOptionsUsage: StreamUsageMode;
};

type LayerInput = {
  name: string;
  model?: string;
  endpoint?: string;
  endpointLabel?: string;
  hasApiKey: boolean;
  apiKey: string;
  hasApiKeyEnv: boolean;
  apiKeyEnv: string;
  effort?: string;
  wire?: string;
  contextWindow?: string;
  maxOutputTokens?: string;
  tokenBudget?: string;
  streamOptionsUsage?: string;
};

export function normalizeEffort(label: string, raw: string): string {
  checkNoCtrl(label, raw);
  if (raw === "") return "";
  const trimmed = raw.trim().toLowerCase();
  if (!VALID_EFFORT_VALUES.has(trimmed)) {
    throw new ConfigError(`invalid ${label} '${raw}' (expected none|low|medium|high|max|off|minimal|xhigh)`);
  }
  return trimmed;
}

function parsePositiveInt(label: string, raw: string): number {
  if (!POSITIVE_INT_RE.test(raw)) {
    throw new ConfigError(`${label} must be a positive integer`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new ConfigError(`${label} must be a positive integer`);
  }
  return n;
}

function layerFromMap(name: string, prefix: string, getter: (key: string) => { present: boolean; value: string }): LayerInput {
  const get = (suffix: string) => {
    const res = getter(`${prefix}${suffix}`);
    if (res.present) checkNoCtrl(`${prefix}${suffix}`, res.value);
    return res;
  };
  const model = get("MODEL");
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

function safeNormalize(endpoint: string | undefined): string {
  try {
    return endpoint === undefined ? "" : normalizeEndpointForBinding(endpoint);
  } catch (error) {
    if (error instanceof ConfigError) return "";
    throw error;
  }
}

export function resolveRoleConfig(
  role: V3Role,
  snapshot: ConfigSnapshot,
  cli: CliRoleOverrides = {},
  env: NodeJS.ProcessEnv = process.env,
): ResolvedRoleConfig {
  if (snapshot.error !== null) throw new ConfigError(snapshot.error);
  if (cli.effort !== undefined && cli.variant !== undefined && cli.effort !== "" && cli.variant !== "" && cli.effort !== cli.variant) {
    throw new ConfigError("conflicting --effort and --variant flags");
  }
  const rolePrefix = `DS_${role.toUpperCase()}_`;
  const fromSnapshot = (key: string) => ({
    present: snapshot.presentKeys.has(key),
    value: snapshot.entries.get(key) ?? "",
  });
  const fromEnv = (key: string) => {
    const value = envValue(env, key);
    return { present: value !== undefined, value: value ?? "" };
  };

  const cliEffort = cli.effort || cli.variant || undefined;
  if (cli.model !== undefined) checkNoCtrl("--model", cli.model);
  if (cli.apiKeyEnv !== undefined) checkNoCtrl("--api-key-env", cli.apiKeyEnv);
  if (cliEffort !== undefined) checkNoCtrl("--effort", cliEffort);
  if (cli.wire !== undefined) checkNoCtrl("--wire", cli.wire);

  const cliLayer: LayerInput = {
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
  const layers: LayerInput[] = [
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
  let contextWindow: number | null = null;
  let contextWindowExplicit = false;
  let maxOutputTokens = 65_536;
  let maxOutputTokensExplicit = false;
  let tokenBudget = 1_000_000;
  let streamOptionsUsageRaw = "auto";

  for (let idx = 0; idx < layers.length; idx += 1) {
    const layer = layers[idx]!;
    if (layer.model !== undefined) model = layer.model;
    if (layer.effort !== undefined) effort = layer.effort;
    if (layer.wire !== undefined) wireRaw = layer.wire;
    if (layer.contextWindow !== undefined) {
      contextWindow = parsePositiveInt(`${layer.name} CONTEXT_WINDOW`, layer.contextWindow);
      contextWindowExplicit = true;
    }
    if (layer.maxOutputTokens !== undefined) {
      maxOutputTokens = parsePositiveInt(`${layer.name} MAX_OUTPUT_TOKENS`, layer.maxOutputTokens);
      maxOutputTokensExplicit = true;
    }
    if (layer.tokenBudget !== undefined) {
      tokenBudget = parsePositiveInt(`${layer.name} TOKEN_BUDGET`, layer.tokenBudget);
    }
    if (layer.streamOptionsUsage !== undefined) {
      streamOptionsUsageRaw = layer.streamOptionsUsage;
    }

    if (layer.endpoint !== undefined) {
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
      } else if (layer.hasApiKeyEnv && layer.apiKeyEnv !== "") {
        if (!API_KEY_ENV_NAME_RE.test(layer.apiKeyEnv) || isSecretLikeEnvName(layer.apiKeyEnv, env)) {
          throw new ConfigError(`${layer.name}: invalid API_KEY_ENV variable name '${maskApiKeyEnvName(layer.apiKeyEnv, env)}'`);
        }
        apiKey = "";
        apiKeyEnv = layer.apiKeyEnv;
      } else {
        apiKey = "";
        apiKeyEnv = "";
      }
    }
  }

  if (apiKeyEnv !== "") {
    const resolved = envValue(env, apiKeyEnv);
    if (resolved === undefined || resolved === "") {
      throw new ConfigError(`API_KEY_ENV variable '${maskApiKeyEnvName(apiKeyEnv, env)}' is unset or empty`);
    }
    checkNoCtrl(apiKeyEnv, resolved);
    apiKey = resolved;
  }

  if (effort !== "") {
    effort = normalizeEffort("EFFORT", effort);
  }
  if (wireRaw !== "chat" && wireRaw !== "responses" && wireRaw !== "anthropic") {
    throw new ConfigError(`invalid WIRE mode '${wireRaw}' (expected 'chat', 'responses', or 'anthropic')`);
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
  if (!maxOutputTokensExplicit && wireRaw === "anthropic") {
    maxOutputTokens = 32_000;
  }
  if (!maxOutputTokensExplicit && contextWindow !== null && contextWindow < 131_072) {
    maxOutputTokens = Math.min(maxOutputTokens, Math.max(1024, Math.floor(contextWindow / 2)));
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
