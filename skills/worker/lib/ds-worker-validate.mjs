import { realpathSync } from "node:fs";
import { join, parse, resolve, sep } from "node:path";
import { RefusalError, estimateTokens, loadAttachmentsNoFollow } from "./agent-loop.mjs";
import { fold } from "./capture.mjs";
import { buildRedactor, canonicalPath, collectSecretValues, configPath, detectLegacyV2Config, overlapsPi, protectedPaths, readConfigSnapshot, realHome, resolveAllowDotenv, resolveRoleConfig, resolveStateDirFromSnapshot, sandboxPolicy, shouldBlockProjectSecrets, verifyNetworkPolicy, } from "./config.mjs";
import { validateV3Endpoint } from "./http-client.mjs";
import { IS_WIN32, callerDir, foldPath, resolveHome, stripTrailingSep } from "./io.mjs";
import { stateChild } from "./isolated-copy.mjs";
import { buildUserMessage, getRolePrompt } from "./prompts.mjs";
import { SYSTEM_DENY_ROOTS, USER_SECRET_SUBPATHS, isOsSandboxSupportedPlatform } from "./sandbox.mjs";
import { isProjectSecretPath, projectSecretBlockedMessage } from "./tools.mjs";
import { Refusal } from "./ds-worker-cli.mjs";
export function stripDataVolumePrefix(pathStr) {
    return pathStr.replace(/^\/System\/Volumes\/Data(?=\/|$)/i, "") || "/";
}
export function isSameOrInsidePath(child, parent) {
    const c = foldPath(stripTrailingSep(child));
    const p = foldPath(stripTrailingSep(parent));
    if (c === "" || p === "")
        return false;
    if (parse(p).root === p)
        return c.startsWith(p);
    return c === p || c.startsWith(`${p}${sep}`);
}
export function hasGitSegment(pathStr) {
    return pathStr.split(IS_WIN32 ? /[\\/]/ : "/").some((part) => part !== "" && fold(part) === ".git");
}
export function isInsidePi(pathStr, base) {
    const candidates = [resolve(base, pathStr), canonicalPath(pathStr, base)];
    const homes = new Set([realHome(), resolveHome(process.env), process.env.HOME]);
    for (const h of homes) {
        if (!h)
            continue;
        const piRaw = resolve(h, ".pi");
        const piCan = canonicalPath(piRaw);
        for (const c of candidates) {
            if (isSameOrInsidePath(c, piRaw) || isSameOrInsidePath(c, piCan))
                return true;
        }
    }
    return false;
}
export function collectCliFileDeniedRoots(stateDir, base) {
    const out = new Set();
    const add = (p) => {
        if (p === "")
            return;
        out.add(p);
        const can = canonicalPath(p, base);
        out.add(can);
        const stripped = stripDataVolumePrefix(can);
        if (stripped !== can)
            out.add(stripped);
    };
    for (const prot of protectedPaths(stateDir, base))
        add(prot);
    for (const sysRoot of SYSTEM_DENY_ROOTS)
        add(sysRoot);
    add("/etc");
    add("/private/etc");
    if (process.platform === "linux") {
        add("/proc");
        add("/sys");
    }
    const homes = new Set();
    const rh = realHome();
    if (rh !== "")
        homes.add(rh);
    const envHome = resolveHome(process.env);
    if (envHome !== "")
        homes.add(envHome);
    if (typeof process.env.HOME === "string" && process.env.HOME !== "")
        homes.add(process.env.HOME);
    for (const h of homes) {
        for (const sub of USER_SECRET_SUBPATHS) {
            add(join(h, sub));
        }
    }
    if (typeof process.env.XDG_CONFIG_HOME === "string" && process.env.XDG_CONFIG_HOME !== "") {
        add(join(process.env.XDG_CONFIG_HOME, "ds-worker"));
        add(join(process.env.XDG_CONFIG_HOME, "opencode"));
    }
    return [...out];
}
export function validateRunInputs(options, stateDir, snapshot, policy, activeRedact, onRedact, expectedBlockProjectSecrets) {
    if (snapshot.error !== null) {
        throw new Refusal(activeRedact(snapshot.error), 2);
    }
    const initialRedact = buildRedactor(collectSecretValues(snapshot, process.env));
    onRedact(initialRedact);
    const roleEpKey = `DS_${options.role.toUpperCase()}_ENDPOINT`;
    const hasRoleOrBaseEndpoint = options.endpoint !== ""
        || (process.env.DS_ENDPOINT ?? "") !== ""
        || (snapshot.entries.get("DS_ENDPOINT") ?? "") !== ""
        || (process.env[roleEpKey] ?? "") !== ""
        || (snapshot.entries.get(roleEpKey) ?? "") !== "";
    const legacy = detectLegacyV2Config(snapshot, process.env);
    if (legacy.isLegacy && !hasRoleOrBaseEndpoint) {
        throw new Refusal(initialRedact(legacy.guidance), 2);
    }
    let resolved;
    try {
        resolved = resolveRoleConfig(options.role, snapshot, {
            model: options.modelExplicit ? options.model : undefined,
            endpoint: options.endpoint || undefined,
            apiKeyEnv: options.apiKeyEnv,
            effort: options.effort || undefined,
            variant: options.variant || undefined,
            wire: options.wire || undefined,
        }, process.env);
    }
    catch (error) {
        throw new Refusal(initialRedact(error instanceof Error ? error.message : String(error)), 2);
    }
    const redact = buildRedactor(collectSecretValues(snapshot, process.env, resolved.apiKey ? [resolved.apiKey] : []));
    onRedact(redact);
    if (resolved.model === "") {
        throw new Refusal(`no model configured for role '${options.role}' (set DS_MODEL or DS_${options.role.toUpperCase()}_MODEL, or pass --model)`, 2);
    }
    if (resolved.endpoint === "") {
        throw new Refusal(`no endpoint configured for role '${options.role}' (set DS_ENDPOINT or DS_${options.role.toUpperCase()}_ENDPOINT, or pass --endpoint)`, 2);
    }
    let validatedEp;
    try {
        validatedEp = validateV3Endpoint(resolved.endpoint, resolved.apiKey !== "");
    }
    catch (error) {
        throw new Refusal(redact(error instanceof Error ? error.message : String(error)), 2);
    }
    let allowDotenvPolicy;
    try {
        allowDotenvPolicy = resolveAllowDotenv(snapshot, options.allowDotenv, process.env);
    }
    catch (error) {
        throw new Refusal(redact(error instanceof Error ? error.message : String(error)), 2);
    }
    const blockProjectSecrets = shouldBlockProjectSecrets(allowDotenvPolicy, validatedEp.loopback);
    if (expectedBlockProjectSecrets !== undefined && blockProjectSecrets !== expectedBlockProjectSecrets) {
        throw new Refusal(`DS_ALLOW_DOTENV secret-file policy drifted during detached launch (parent=${expectedBlockProjectSecrets ? "block" : "allow"}, child=${blockProjectSecrets ? "block" : "allow"}); re-run with stable configuration`, 2);
    }
    if (blockProjectSecrets) {
        for (const file of options.files) {
            let realFile = file;
            try {
                realFile = realpathSync.native(file);
            }
            catch { }
            if (isProjectSecretPath(file) || isProjectSecretPath(realFile)) {
                throw new Refusal(projectSecretBlockedMessage(file), 2);
            }
        }
    }
    const netPolicy = verifyNetworkPolicy(stateDir, snapshot);
    for (const w of netPolicy.warnings)
        process.stderr.write(`ds-worker: warning: ${redact(w)}\n`);
    if (netPolicy.error !== null) {
        throw new Refusal(redact(netPolicy.error), 2);
    }
    if (options.role === "critic" && options.files.length === 0) {
        throw new Refusal("critic role requires at least one --file attachment", 2);
    }
    let attachments;
    try {
        attachments = loadAttachmentsNoFollow(options.files);
    }
    catch (error) {
        if (error instanceof RefusalError)
            throw new Refusal(redact(error.message), error.exitCode);
        throw error;
    }
    if (options.role === "critic" || options.role === "direct") {
        if (resolved.contextWindow === null) {
            throw new Refusal(`${options.role} requires explicit DS_CONTEXT_WINDOW or DS_${options.role.toUpperCase()}_CONTEXT_WINDOW`, 2);
        }
        const roleSpec = getRolePrompt(options.role);
        const userMessage = buildUserMessage(options.role, options.prompt, { files: attachments });
        const estInput = estimateTokens(roleSpec.systemPrompt) + estimateTokens(userMessage);
        const totalEst = estInput + 256 + resolved.maxOutputTokens;
        if (totalEst > resolved.contextWindow) {
            throw new Refusal(`${options.role} input (${estInput} est tokens + ${resolved.maxOutputTokens} output) exceeds context window ${resolved.contextWindow}`, 2);
        }
    }
    if ((options.role === "worker" || options.role === "explorer" || options.role === "reviewer")
        && policy.value === "on" && !isOsSandboxSupportedPlatform(process.platform)) {
        throw new Refusal("DS_WORKER_SANDBOX=on needs macOS (sandbox-exec) or Linux (bwrap)", 2);
    }
    return { resolved, redact, netPolicy, attachments, blockProjectSecrets };
}
export function checkStatePolicy(stateDir, policy, redact) {
    if (policy.error !== null)
        throw new Refusal(redact(policy.error), 2);
    try {
        stateChild(stateDir, "runs");
        stateChild(stateDir, "locks");
    }
    catch (error) {
        throw new Refusal(redact(String(error)), 2);
    }
}
export function resolveSubcommandState(onRedact) {
    const base = callerDir();
    if (overlapsPi(configPath, base))
        throw new Refusal(`DS_CONFIG (${configPath}) overlaps ~/.pi`);
    if (process.env.DS_STATE_DIR && overlapsPi(process.env.DS_STATE_DIR, base))
        throw new Refusal(`DS_STATE_DIR (${process.env.DS_STATE_DIR}) overlaps ~/.pi`);
    const snapshot = readConfigSnapshot(configPath);
    const redact = buildRedactor(collectSecretValues(snapshot, process.env));
    onRedact(redact);
    if (snapshot.error !== null)
        throw new Refusal(redact(snapshot.error), 2);
    const rawState = resolveStateDirFromSnapshot(snapshot, process.env);
    if (overlapsPi(rawState, base))
        throw new Refusal(`DS_STATE_DIR (${rawState}) overlaps ~/.pi`);
    const stateDir = resolve(base, rawState);
    if (overlapsPi(stateDir, base))
        throw new Refusal(`DS_STATE_DIR (${stateDir}) overlaps ~/.pi`);
    const policy = sandboxPolicy(stateDir, snapshot);
    for (const warning of policy.warnings)
        process.stderr.write(`ds-worker: warning: ${redact(warning)}\n`);
    checkStatePolicy(stateDir, policy, redact);
    return { base, stateDir, snapshot };
}
