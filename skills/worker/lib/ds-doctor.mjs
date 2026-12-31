import { ignoreEpipe } from "./platform/guards.mjs";
import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { join } from "node:path";
import { V3_ALL_KEYS, V3_LEGACY_KEY_MAP, V3_ROLES, buildRedactor, collectSecretValues, configPath, detectLegacyV2Config, findDummyOrShortApiKeyReason, isSecretLikeEnvName, maskApiKeyEnvName, normalizeEffort, overlapsPi, parseAllowDotenv, readConfigSnapshot, realHome, resolveRoleConfig, resolveStateDirFromSnapshot, sandboxPolicy, verifyNetworkPolicy, } from "./config/config.mjs";
import { describeV3Endpoint, validateV3Endpoint } from "./http/http-client.mjs";
import { IS_WIN32, callerDir, onPath, resolveGitBashPath, resolveHome, settle } from "./platform/io.mjs";
import { sandboxBackendForPlatform } from "./sandbox/sandbox.mjs";
import { runSandboxProbes, runModelAndLiveProbes } from "./cli/ds-doctor-probes.mjs";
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
class DoctorSession {
    cancel = new AbortController();
    failed = false;
    activeRedact = (s) => s;
    constructor() {
        for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
            process.on(signal, () => this.cancel.abort());
    }
    stopped = async () => {
        await settle();
        return this.cancel.signal.aborted;
    };
    async doctorV3(args, snapshot) {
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
        const redact = this.activeRedact;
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
        const report = (what, ok) => {
            out(`${ok ? "ok    " : "FAIL  "}${what}`);
            if (!ok)
                this.failed = true;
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
            return this.failed ? 1 : 0;
        report("git is on PATH", onPath("git"));
        if (IS_WIN32) {
            const gitBash = resolveGitBashPath();
            report(gitBash !== null ? `git bash: ${gitBash}` : "git bash not found (install Git for Windows or set DS_GIT_BASH)", gitBash !== null);
        }
        const context = { report, out, redact, stopped: this.stopped, cancelSignal: this.cancel.signal };
        runSandboxProbes(snapshot, sbPolicy, netPolicy, context);
        if (offline)
            return this.failed ? 1 : 0;
        const cancelled = await runModelAndLiveProbes(resolvedRoles, live, probeEffort, context);
        if (cancelled)
            return 130;
        return this.failed ? 1 : 0;
    }
    async doctor(args) {
        if (overlapsPi(configPath, callerDir())) {
            console.error("ds-doctor: DS_CONFIG overlaps ~/.pi");
            return 2;
        }
        if (process.env.DS_STATE_DIR && overlapsPi(process.env.DS_STATE_DIR, callerDir())) {
            console.error("ds-doctor: DS_STATE_DIR overlaps ~/.pi");
            return 2;
        }
        const snapshot = readConfigSnapshot(configPath);
        this.activeRedact = buildRedactor(collectSecretValues(snapshot, process.env));
        return this.doctorV3(args, snapshot);
    }
}
const session = new DoctorSession();
process.stdout.on("error", ignoreEpipe);
process.stderr.on("error", ignoreEpipe);
session.doctor(process.argv.slice(2)).then(async (code) => {
    process.exitCode = (await session.stopped()) ? 130 : code;
}).catch((thrown) => {
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    console.error(session.activeRedact(`ds-doctor: ${message}`));
    process.exitCode = 1;
});
