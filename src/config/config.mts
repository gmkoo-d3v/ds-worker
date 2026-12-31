import type { ConfigSnapshot } from "./config-schema.mts";
import {
  resolveConfigPath,
  realHome,
  trustedConfigPath,
  protectedPathsWithConfig,
  readConfigSnapshotFrom,
} from "./config-paths.mts";
import {
  type SandboxPolicy,
  sandboxPolicyFor,
  type VerifyNetworkPolicy,
  evaluateVerifyNetworkPolicy,
} from "./config-policy.mts";

export { canonicalPath } from "../platform/io.mts";
export {
  V3_ROLES,
  type V3Role,
  type WireMode,
  type StreamUsageMode,
  type VerifyNetworkMode,
  EFFORT_LEVELS,
  type EffortLevel,
  VALID_EFFORT_VALUES,
  V3_ROLE_SUFFIXES,
  V3_BASE_KEYS,
  V3_ALL_KEYS,
  V3_LEGACY_KEY_MAP,
  ConfigError,
  parseConfigValue,
  serializeConfigValue,
  type ConfigSnapshot,
  type AllowDotenvPolicy,
  parseAllowDotenv,
  resolveAllowDotenv,
  shouldBlockProjectSecrets,
  findDummyOrShortApiKeyReason,
} from "./config-schema.mts";
export {
  isSecretLikeEnvName,
  maskApiKeyEnvName,
  isSensitiveEndpointQueryKey,
  normalizeEndpointForBinding,
  collectSecretValues,
  redactJsonValue,
  buildRedactor,
} from "./config-secrets.mts";
export {
  resolveConfigPath,
  realHome,
  trustedConfigPath,
  pathsOverlap,
  overlapsPi,
  validateConfigDirAncestors,
  resolveStateDirFromSnapshot,
} from "./config-paths.mts";
export {
  type SandboxPolicy,
  type VerifyNetworkPolicy,
  type VerifyNetworkPolicyOptions,
  evaluateVerifyNetworkPolicy,
} from "./config-policy.mts";
export {
  detectLegacyV2Config,
  type CliRoleOverrides,
  type ResolvedRoleConfig,
  normalizeEffort,
  resolveRoleConfig,
} from "./config-resolve.mts";

export const configPath = resolveConfigPath(process.env);

export function protectedPaths(stateDir: string, baseDir?: string): string[] {
  return protectedPathsWithConfig(configPath, stateDir, baseDir);
}

export function readConfigSnapshot(file = configPath): ConfigSnapshot {
  return readConfigSnapshotFrom(file);
}

export function sandboxPolicy(stateDir?: string, activeSnapshot?: ConfigSnapshot): SandboxPolicy {
  return sandboxPolicyFor(configPath, stateDir, activeSnapshot);
}

export function verifyNetworkPolicy(stateDir?: string, activeSnapshot?: ConfigSnapshot): VerifyNetworkPolicy {
  return evaluateVerifyNetworkPolicy({
    activePath: activeSnapshot?.path ?? configPath,
    activeSnapshot,
    trustedPath: trustedConfigPath(),
    trustedHome: realHome(),
    envValue: process.env.DS_VERIFY_NETWORK,
    stateDir,
    uid: process.getuid?.(),
  });
}
