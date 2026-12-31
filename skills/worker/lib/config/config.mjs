import { resolveConfigPath, realHome, trustedConfigPath, protectedPathsWithConfig, readConfigSnapshotFrom, } from "./config-paths.mjs";
import { sandboxPolicyFor, evaluateVerifyNetworkPolicy, } from "./config-policy.mjs";
export { canonicalPath } from "../platform/io.mjs";
export { V3_ROLES, EFFORT_LEVELS, VALID_EFFORT_VALUES, V3_ROLE_SUFFIXES, V3_BASE_KEYS, V3_ALL_KEYS, V3_LEGACY_KEY_MAP, ConfigError, parseConfigValue, serializeConfigValue, parseAllowDotenv, resolveAllowDotenv, shouldBlockProjectSecrets, findDummyOrShortApiKeyReason, } from "./config-schema.mjs";
export { isSecretLikeEnvName, maskApiKeyEnvName, isSensitiveEndpointQueryKey, normalizeEndpointForBinding, collectSecretValues, redactJsonValue, buildRedactor, } from "./config-secrets.mjs";
export { resolveConfigPath, realHome, trustedConfigPath, pathsOverlap, overlapsPi, validateConfigDirAncestors, resolveStateDirFromSnapshot, } from "./config-paths.mjs";
export { evaluateVerifyNetworkPolicy, } from "./config-policy.mjs";
export { detectLegacyV2Config, normalizeEffort, resolveRoleConfig, } from "./config-resolve.mjs";
export const configPath = resolveConfigPath(process.env);
export function protectedPaths(stateDir, baseDir) {
    return protectedPathsWithConfig(configPath, stateDir, baseDir);
}
export function readConfigSnapshot(file = configPath) {
    return readConfigSnapshotFrom(file);
}
export function sandboxPolicy(stateDir, activeSnapshot) {
    return sandboxPolicyFor(configPath, stateDir, activeSnapshot);
}
export function verifyNetworkPolicy(stateDir, activeSnapshot) {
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
