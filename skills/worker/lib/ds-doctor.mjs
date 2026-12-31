import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { join } from "node:path";
import { V3_ALL_KEYS, V3_LEGACY_KEY_MAP, V3_ROLES, buildRedactor, collectSecretValues, configPath, detectLegacyV2Config, findDummyOrShortApiKeyReason, isSecretLikeEnvName, maskApiKeyEnvName, normalizeEffort, overlapsPi, parseAllowDotenv, readConfigSnapshot, realHome, resolveRoleConfig, resolveStateDirFromSnapshot, sandboxPolicy, verifyNetworkPolicy, } from "./config.mjs";
import { HttpClientError, ProtocolError, callChatCompletions, callResponses, describeV3Endpoint, probeModels, validateV3Endpoint, } from "./http-client.mjs";
import { IS_WIN32, callerDir, onPath, resolveGitBashPath, resolveHome, settle } from "./io.mjs";
import { ensureMktempShim, isOsSandboxSupportedPlatform, resolveBwrapPath, sandboxBackendForPlatform, v3SandboxProblem } from "./sandbox.mjs";
const OFF = "run ds-doctor outside any outer sandbox; disabling the sandbox is trusted-home-config only and removes every boundary";
const INITIAL_LIVE_PROBE_MAX_TOKENS = 512;
const RETRY_LIVE_PROBE_MAX_TOKENS = 2048;
function isOutputCapExhaustedError(error) {
    if (!(error instanceof ProtocolError))
        return false;
    if (error.code === "INCOMPLETE") {
        return error.incompleteReason === "max_output_tokens";
    }
    return /finish_reason='(?:length|max_tokens|max_output_tokens)'/i.test(error.message);
}
function isValidNonNegSafeInt(raw) {
    if (!/^\d+$/.test(raw))
        return false;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n >= 0;
}
function isValidPosSafeInt(raw) {
    if (!/^\d+$/.test(raw))
        return false;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n > 0;
}
const cancel = new AbortController();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(signal, () => cancel.abort());
let activeRedact = (s) => s;
async function stopped() {
    await settle();
    return cancel.signal.aborted;
}
function checkRealDirCopies(out) {
    const home = realHome() || resolveHome(process.env);
    if (home === "")
        return;
    for (const rel of [
        ".claude/skills/worker",
        ".codex/skills/worker",
        ".gemini/config/skills/worker",
        ".gemini/skills/worker",
    ]) {
        const full = join(home, rel);
        let st;
        try {
            st = lstatSync(full, { throwIfNoEntry: false });
        }
        catch {
            continue;
        }
        if (st && st.isDirectory() && !st.isSymbolicLink()) {
            out(`warn  ${full} is a real directory copy (consider symlinking so updates stay in sync)`);
        }
    }
}
async function doctorV3(args, snapshot) {
    let configOnly = false;
    let offline = false;
    let live = false;
    let probeEffort = false;
    for (const arg of args) {
        if (arg === "--config") {
            configOnly = true;
            offline = true;
            continue;
        }
        if (arg === "--offline") {
            offline = true;
            continue;
        }
        if (arg === "--live") {
            live = true;
            continue;
        }
        if (arg === "--probe-effort") {
            probeEffort = true;
            live = true;
            continue;
        }
        console.error("usage: ds-doctor [--config|--offline|--live|--probe-effort]");
        return 2;
    }
    if (offline && live) {
        console.error("ds-doctor: --offline/--config cannot be combined with --live/--probe-effort");
        return 2;
    }
    const redact = activeRedact;
    const out = (line) => console.log(redact(line));
    const err = (line) => console.error(redact(line));
    const rawState = resolveStateDirFromSnapshot(snapshot, process.env);
    if (overlapsPi(rawState, callerDir())) {
        err(`ds-doctor: DS_STATE_DIR (${rawState}) overlaps ~/.pi`);
        return 2;
    }
    const stateDir = resolve(callerDir(), rawState);
    out(`config: ${snapshot.path} (engine: v3)`);
    for (const warning of snapshot.warnings)
        out(`warn  ${warning}`);
    if (snapshot.error !== null) {
        out(`FAIL  ${snapshot.error}`);
        return 1;
    }
    const legacy = detectLegacyV2Config(snapshot, process.env);
    if (legacy.isLegacy) {
        out(`warn  ${legacy.guidance}`);
    }
    for (const [legacyKey, v3Key] of Object.entries(V3_LEGACY_KEY_MAP)) {
        if (snapshot.presentKeys.has(legacyKey)) {
            out(`warn  legacy v2 key '${legacyKey}' is ignored in v3 (use '${v3Key}')`);
        }
    }
    const knownKeys = new Set([...V3_ALL_KEYS, ...Object.keys(V3_LEGACY_KEY_MAP)]);
    for (const key of [...snapshot.presentKeys].sort()) {
        if (key.startsWith("DS_") && !knownKeys.has(key)) {
            out(`warn  unknown config key '${key}'`);
        }
    }
    const sbPolicy = sandboxPolicy(stateDir, snapshot);
    const netPolicy = verifyNetworkPolicy(stateDir, snapshot);
    for (const warning of sbPolicy.warnings)
        out(`warn  ${warning}`);
    for (const warning of netPolicy.warnings)
        out(`warn  ${warning}`);
    let failed = false;
    const report = (what, ok) => {
        out(`${ok ? "ok    " : "FAIL  "}${what}`);
        if (!ok)
            failed = true;
    };
    if (sbPolicy.error !== null)
        report(`sandbox policy: ${sbPolicy.error}`, false);
    else
        out(`ok    DS_WORKER_SANDBOX=${sbPolicy.value} (${sbPolicy.source})`);
    if (netPolicy.error !== null)
        report(`verify network policy: ${netPolicy.error}`, false);
    else
        out(`ok    DS_VERIFY_NETWORK=${netPolicy.value} (${netPolicy.source})`);
    if (sandboxBackendForPlatform(process.platform) === "bwrap"
        && sbPolicy.value === "on"
        && netPolicy.value === "loopback"
        && sbPolicy.error === null
        && netPolicy.error === null) {
        out("warn  DS_VERIFY_NETWORK=loopback under Linux bwrap isolates loopback to the sandbox namespace (host 127.0.0.1 remains unreachable)");
    }
    const idleVal = process.env.DS_IDLE_TIMEOUT || snapshot.entries.get("DS_IDLE_TIMEOUT") || "1200";
    const maxVal = process.env.DS_MAX_RUNTIME || snapshot.entries.get("DS_MAX_RUNTIME") || "3600";
    const allowDotenvRaw = (Object.hasOwn(process.env, "DS_ALLOW_DOTENV") && process.env.DS_ALLOW_DOTENV !== undefined && process.env.DS_ALLOW_DOTENV !== "")
        ? process.env.DS_ALLOW_DOTENV
        : (snapshot.entries.get("DS_ALLOW_DOTENV") ?? "");
    out(`  DS_STATE_DIR         ${stateDir}`);
    out(`  DS_IDLE_TIMEOUT      ${idleVal}`);
    out(`  DS_MAX_RUNTIME       ${maxVal}`);
    out(`  DS_ALLOW_DOTENV      ${allowDotenvRaw || "(default: block remote, allow loopback)"}`);
    if (!isValidNonNegSafeInt(idleVal)) {
        report(`DS_IDLE_TIMEOUT invalid: must be an integer between 0 and ${Number.MAX_SAFE_INTEGER}`, false);
    }
    if (!isValidPosSafeInt(maxVal)) {
        report(`DS_MAX_RUNTIME invalid: must be an integer between 1 and ${Number.MAX_SAFE_INTEGER}`, false);
    }
    if (allowDotenvRaw !== "") {
        try {
            parseAllowDotenv(allowDotenvRaw, "DS_ALLOW_DOTENV");
        }
        catch {
            report("DS_ALLOW_DOTENV invalid: expected 1|true|yes|on|0|false|no|off", false);
        }
    }
    const effortKeys = ["DS_EFFORT", ...V3_ROLES.map((r) => `DS_${r.toUpperCase()}_EFFORT`)];
    for (const key of effortKeys) {
        const val = process.env[key] || snapshot.entries.get(key) || "";
        if (val !== "") {
            try {
                normalizeEffort(key, val);
            }
            catch {
                report(`${key} invalid: expected none|low|medium|high|max|off|minimal|xhigh`, false);
            }
        }
    }
    checkRealDirCopies(out);
    const resolvedRoles = [];
    for (const role of V3_ROLES) {
        try {
            const cfg = resolveRoleConfig(role, snapshot, {}, process.env);
            resolvedRoles.push(cfg);
            let epDesc = "(unset)";
            if (cfg.endpoint !== "") {
                try {
                    epDesc = describeV3Endpoint(validateV3Endpoint(cfg.endpoint, cfg.apiKey !== ""));
                }
                catch (error) {
                    if (!configOnly) {
                        report(`role ${role} endpoint invalid: ${error instanceof Error ? error.message : String(error)}`, false);
                    }
                    else {
                        out(`warn  role ${role} endpoint invalid: ${error instanceof Error ? error.message : String(error)}`);
                    }
                    epDesc = "(invalid)";
                }
            }
            const suspiciousEnv = cfg.apiKeyEnv !== "" && isSecretLikeEnvName(cfg.apiKeyEnv, process.env);
            const authDesc = cfg.apiKeyEnv !== ""
                ? (suspiciousEnv ? `env:${maskApiKeyEnvName(cfg.apiKeyEnv, process.env)}` : `env:${cfg.apiKeyEnv}`)
                : (cfg.apiKey !== "" ? "direct:[set]" : "none");
            if (suspiciousEnv) {
                out(`warn  role ${role} API_KEY_ENV name looks secret-like (masked)`);
            }
            const dummyKeyReason = findDummyOrShortApiKeyReason(cfg.apiKey);
            if (dummyKeyReason !== null) {
                out(`warn  role ${role} API key ${dummyKeyReason}; leave DS_API_KEY unset for keyless local endpoints to avoid stdout JSON path over-redaction`);
            }
            const effDesc = cfg.effort !== "" ? cfg.effort : "(default)";
            const ctxDesc = cfg.contextWindow !== null ? String(cfg.contextWindow) : "(unset)";
            out(`role  ${role.padEnd(9)} model=${(cfg.model || "(unset)").padEnd(22)} wire=${cfg.wire.padEnd(9)} effort=${effDesc.padEnd(8)} ctx=${ctxDesc.padEnd(7)} auth=${authDesc.padEnd(16)} ep=${epDesc}`);
            if (!configOnly) {
                if (cfg.model === "")
                    report(`role ${role} model is unset`, false);
                if (cfg.endpoint === "")
                    report(`role ${role} endpoint is unset`, false);
                if ((role === "critic" || role === "direct") && cfg.contextWindow === null) {
                    report(`role ${role} context window is unset (required for 0-tool roles)`, false);
                }
            }
        }
        catch (error) {
            if (!configOnly) {
                report(`role ${role} config: ${error instanceof Error ? error.message : String(error)}`, false);
            }
            else {
                out(`warn  role ${role} config: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }
    if (configOnly)
        return failed ? 1 : 0;
    report("git is on PATH", onPath("git"));
    if (IS_WIN32) {
        const gitBash = resolveGitBashPath();
        report(gitBash !== null ? `git bash: ${gitBash}` : "git bash not found (install Git for Windows or set DS_GIT_BASH)", gitBash !== null);
    }
    const sbBackend = sandboxBackendForPlatform(process.platform);
    if (sbPolicy.value === "on" && !isOsSandboxSupportedPlatform(process.platform) && sbPolicy.error === null) {
        report("DS_WORKER_SANDBOX=on needs macOS (sandbox-exec) or Linux (bwrap)", false);
    }
    else if (sbPolicy.value === "on" && isOsSandboxSupportedPlatform(process.platform) && sbPolicy.error === null) {
        const tempBase = mkdtempSync(join(tmpdir(), "ds-doctor-v3-"));
        try {
            if (sbBackend === "bwrap") {
                const bwrapBin = resolveBwrapPath();
                if (bwrapBin !== null) {
                    out(`ok    bwrap binary: ${bwrapBin}`);
                }
                else {
                    report("bwrap binary not found on PATH (install bubblewrap or set DS_WORKER_SANDBOX=off in trusted home config)", false);
                }
            }
            const fakeState = join(tempBase, "state");
            const runDir = join(fakeState, "run");
            const workDir = join(runDir, "work");
            const tmpDir = join(runDir, "tmp");
            const fakeHome = join(runDir, "home");
            for (const d of [fakeState, runDir, workDir, tmpDir, fakeHome]) {
                mkdirSync(d, { recursive: true, mode: 0o700 });
            }
            const labelFor = (kind) => sbBackend === "bwrap" ? `${kind} (bwrap)` : `${kind}.sb`;
            const readerProb = v3SandboxProblem({
                kind: "reader",
                stateDir: fakeState,
                runDir,
                workDir,
                fakeHome,
                cwd: workDir,
                activeConfigPath: snapshot.path,
            });
            report(`${labelFor("reader")} sandbox probe${readerProb === null ? "" : `: ${readerProb} (${OFF})`}`, readerProb === null);
            const mktempShim = sbBackend === "seatbelt" ? ensureMktempShim(runDir) : undefined;
            const workerProb = v3SandboxProblem({
                kind: "worker",
                stateDir: fakeState,
                runDir,
                workDir,
                tmpDir,
                fakeHome,
                cwd: workDir,
                mktempShim,
                verifyNetwork: netPolicy.value,
                activeConfigPath: snapshot.path,
            });
            report(`${labelFor("worker")} sandbox probe${workerProb === null ? "" : `: ${workerProb} (${OFF})`}`, workerProb === null);
            const helperProb = v3SandboxProblem({
                kind: "helper",
                stateDir: fakeState,
                runDir,
                fakeHome,
                cwd: runDir,
                activeConfigPath: snapshot.path,
            });
            report(`${labelFor("helper")} sandbox probe${helperProb === null ? "" : `: ${helperProb} (${OFF})`}`, helperProb === null);
        }
        catch (error) {
            report(`v3 sandbox probe error: ${error instanceof Error ? error.message : String(error)}`, false);
        }
        finally {
            rmSync(tempBase, { recursive: true, force: true });
        }
    }
    else if (sbPolicy.value === "off") {
        if (IS_WIN32) {
            out("--    v3 sandbox: off (native Windows; OS sandbox requires macOS or Linux)");
        }
        else {
            out("--    v3 sandbox: off");
            if (sbBackend === "bwrap" && resolveBwrapPath() !== null) {
                out("      bwrap available; set DS_WORKER_SANDBOX=on in trusted home config to enable");
            }
        }
    }
    if (offline)
        return failed ? 1 : 0;
    // Deduplicated GET /models probe
    const modelProbes = new Map();
    const modelProbeKeyByRole = new Map();
    for (const cfg of resolvedRoles) {
        if (cfg.endpoint === "")
            continue;
        let validated;
        try {
            validated = validateV3Endpoint(cfg.endpoint, cfg.apiKey !== "");
        }
        catch {
            continue;
        }
        const key = `${cfg.normalizedEndpoint}${validated.url.search}\0${cfg.apiKey}`;
        modelProbeKeyByRole.set(cfg.role, key);
        const existing = modelProbes.get(key);
        if (existing)
            existing.roles.push(cfg.role);
        else
            modelProbes.set(key, { endpoint: cfg.endpoint, apiKey: cfg.apiKey, roles: [cfg.role] });
    }
    const modelsByKey = new Map();
    for (const [key, entry] of modelProbes) {
        if (await stopped())
            return 130;
        const desc = describeV3Endpoint(validateV3Endpoint(entry.endpoint, entry.apiKey !== ""));
        const res = await probeModels({
            endpoint: entry.endpoint,
            apiKey: entry.apiKey,
            timeoutMs: 5000,
            signal: cancel.signal,
            redact,
        });
        if (res.ok) {
            modelsByKey.set(key, res.models);
            report(`GET /models ${desc} [${entry.roles.join(",")}] (${res.models.length} model(s))`, true);
        }
        else {
            report(`GET /models ${desc} [${entry.roles.join(",")}]: ${res.error ?? `HTTP ${res.status}`}`, false);
        }
    }
    for (const cfg of resolvedRoles) {
        if (cfg.endpoint === "" || cfg.model === "")
            continue;
        const probeKey = modelProbeKeyByRole.get(cfg.role);
        const list = probeKey !== undefined ? modelsByKey.get(probeKey) : undefined;
        if (list && list.length > 0 && !list.includes(cfg.model)) {
            out(`warn  role ${cfg.role} model '${cfg.model}' not listed by /models`);
        }
    }
    if (!live)
        return failed ? 1 : 0;
    // Deduplicated bounded inference probe (0 tools, reasoning-friendly token budget, 10s timeout)
    const liveProbes = new Map();
    for (const cfg of resolvedRoles) {
        if (cfg.endpoint === "" || cfg.model === "")
            continue;
        let validated;
        try {
            validated = validateV3Endpoint(cfg.endpoint, cfg.apiKey !== "");
        }
        catch {
            continue;
        }
        const key = `${cfg.normalizedEndpoint}${validated.url.search}\0${cfg.model}\0${cfg.apiKey}\0${cfg.wire}\0${cfg.effort}\0${cfg.streamOptionsUsage}\0${cfg.maxOutputTokens}`;
        const existing = liveProbes.get(key);
        if (existing)
            existing.roles.push(cfg.role);
        else
            liveProbes.set(key, { ...cfg, roles: [cfg.role] });
    }
    for (const entry of liveProbes.values()) {
        if (await stopped())
            return 130;
        const desc = describeV3Endpoint(validateV3Endpoint(entry.endpoint, entry.apiKey !== ""));
        const label = `live probe ${desc} model=${entry.model} wire=${entry.wire} effort=${entry.effort || "(default)"} [${entry.roles.join(",")}]`;
        const initialMaxTokens = Math.min(entry.maxOutputTokens || INITIAL_LIVE_PROBE_MAX_TOKENS, INITIAL_LIVE_PROBE_MAX_TOKENS);
        const retryMaxTokens = Math.min(entry.maxOutputTokens || RETRY_LIVE_PROBE_MAX_TOKENS, RETRY_LIVE_PROBE_MAX_TOKENS);
        const runProbe = async (effort, maxOutputTokens) => {
            const deadlineMs = performance.now() + 10_000;
            if (entry.wire === "responses") {
                const res = await callResponses({
                    endpoint: entry.endpoint,
                    model: entry.model,
                    apiKey: entry.apiKey,
                    input: [{ role: "user", content: "Reply with OK." }],
                    effort,
                    allowEffortFallback: !probeEffort,
                    maxOutputTokens,
                    deadlineMs,
                    idleTimeoutMs: 10_000,
                    signal: cancel.signal,
                    redact,
                    sessionId: randomUUID(),
                });
                if (res.content.trim() === "") {
                    throw new ProtocolError("empty assistant content in responses live probe");
                }
            }
            else {
                const res = await callChatCompletions({
                    endpoint: entry.endpoint,
                    model: entry.model,
                    apiKey: entry.apiKey,
                    messages: [{ role: "user", content: "Reply with OK." }],
                    effort,
                    allowEffortFallback: !probeEffort,
                    maxOutputTokens,
                    streamOptionsUsage: entry.streamOptionsUsage,
                    deadlineMs,
                    idleTimeoutMs: 10_000,
                    signal: cancel.signal,
                    redact,
                    sessionId: randomUUID(),
                });
                if (res.toolCalls.length > 0) {
                    throw new ProtocolError(`unexpected tool_calls (${res.toolCalls.length}) in 0-tool chat live probe`);
                }
                if (res.content.trim() === "") {
                    throw new ProtocolError("empty assistant content in chat live probe");
                }
            }
        };
        let usedMaxTokens = initialMaxTokens;
        try {
            try {
                await runProbe(entry.effort || undefined, initialMaxTokens);
            }
            catch (firstError) {
                if (isOutputCapExhaustedError(firstError) && retryMaxTokens > initialMaxTokens) {
                    if (await stopped())
                        return 130;
                    usedMaxTokens = retryMaxTokens;
                    await runProbe(entry.effort || undefined, retryMaxTokens);
                }
                else {
                    throw firstError;
                }
            }
            report(label, true);
        }
        catch (error) {
            const msg = redact(error instanceof Error ? error.message : String(error));
            const isHttp4xx = error instanceof HttpClientError && (error.status === 400 || error.status === 422);
            const isTokenParamError = isHttp4xx && /max_tokens|max_completion_tokens/i.test(msg);
            const isEffortError = isHttp4xx && /effort|reasoning/i.test(msg);
            if (isOutputCapExhaustedError(error)) {
                report(`${label}: output-token cap exhausted at ${usedMaxTokens} tokens (${msg})`, false);
            }
            else if (probeEffort && entry.effort !== "" && isTokenParamError) {
                report(`${label}: token-parameter mismatch (${msg})`, false);
            }
            else if (probeEffort && entry.effort !== "" && isEffortError) {
                try {
                    try {
                        await runProbe(undefined, initialMaxTokens);
                    }
                    catch (noEffortFirstError) {
                        if (isOutputCapExhaustedError(noEffortFirstError) && retryMaxTokens > initialMaxTokens) {
                            if (await stopped())
                                return 130;
                            await runProbe(undefined, retryMaxTokens);
                        }
                        else {
                            throw noEffortFirstError;
                        }
                    }
                    report(`${label}: failed with effort='${entry.effort}' (${msg}), succeeded without effort`, false);
                }
                catch (retryError) {
                    const retryMsg = redact(retryError instanceof Error ? retryError.message : String(retryError));
                    report(`${label}: failed both with effort (${msg}) and without effort (${retryMsg})`, false);
                }
            }
            else {
                report(`${label}: ${msg}`, false);
            }
        }
    }
    return failed ? 1 : 0;
}
async function doctor(args) {
    if (overlapsPi(configPath, callerDir())) {
        console.error("ds-doctor: DS_CONFIG overlaps ~/.pi");
        return 2;
    }
    if (process.env.DS_STATE_DIR && overlapsPi(process.env.DS_STATE_DIR, callerDir())) {
        console.error("ds-doctor: DS_STATE_DIR overlaps ~/.pi");
        return 2;
    }
    const snapshot = readConfigSnapshot(configPath);
    activeRedact = buildRedactor(collectSecretValues(snapshot, process.env));
    return doctorV3(args, snapshot);
}
const ignoreEpipe = (error) => {
    if (error.code !== "EPIPE")
        throw error;
};
process.stdout.on("error", ignoreEpipe);
process.stderr.on("error", ignoreEpipe);
doctor(process.argv.slice(2)).then(async (code) => {
    process.exitCode = (await stopped()) ? 130 : code;
}).catch((thrown) => {
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    console.error(activeRedact(`ds-doctor: ${message}`));
    process.exitCode = 1;
});
