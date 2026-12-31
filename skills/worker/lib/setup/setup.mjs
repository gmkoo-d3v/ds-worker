import { lstatSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalPath, findDummyOrShortApiKeyReason, overlapsPi, trustedConfigPath, validateConfigDirAncestors } from "../config/config.mjs";
import { SETUP_PRESETS } from "./setup-presets.mjs";
import { probeModels, validateV3Endpoint } from "../http/http-client.mjs";
import { SetupError, checkParentDirSafe, clearStaleAuth, isDirectKeyName, parseExistingEntries, readExistingForUpdate, updateConfigFileAtomic, validateConfigUpdate, validateMergedAuthAndTransport, validateMergedWireConfig, validateSetupEntry, } from "./setup-storage.mjs";
import { callerDir, foldPath } from "../platform/io.mjs";
import { API_KEY_ENV_RE, roleKey, effectiveRuntimeContextWindow, applyNonInteractivePreset, parseSetupArgs } from "./setup-args.mjs";
import { runInteractiveSetup } from "./setup-interactive.mjs";
export { SETUP_PRESETS };
export { SetupError, clearStaleAuth, updateConfigFileAtomic, validateConfigUpdate, validateMergedAuthAndTransport, validateMergedWireConfig, validateSetupEntry, };
export { sanitizeForTty } from "./setup-args.mjs";
function defaultRunDoctor(targetConfig, env = process.env) {
    const doctorScript = fileURLToPath(new URL("../ds-doctor.mjs", import.meta.url));
    const res = spawnSync(process.execPath, [doctorScript, "--offline"], {
        env: { ...env, DS_CONFIG: targetConfig },
        stdio: "inherit",
        windowsHide: true,
    });
    return res.status ?? 1;
}
export async function runSetup(argv, opts = {}) {
    const stdout = opts.stdout ?? process.stdout;
    const stderr = opts.stderr ?? process.stderr;
    const stdin = opts.stdin ?? process.stdin;
    const env = opts.env ?? process.env;
    const probe = opts.probeModels ?? probeModels;
    const isTTY = opts.isTTY ?? Boolean(stdin.isTTY);
    const parsed = parseSetupArgs(argv, stdout, stderr, env);
    if (parsed.kind === "exit")
        return parsed.code;
    const { nonInteractive, noDoctor, gui, guiPort, portExplicit, guiNoOpen, promptApiKey, targetConfig, role, presetArg, updates, pendingRoleFlags, nonGuiFlags, } = parsed;
    if (gui) {
        if (nonGuiFlags.length > 0) {
            stderr.write(`ds-worker setup: --gui cannot be combined with ${nonGuiFlags.join(", ")}\n`);
            return 2;
        }
        const { runUi } = await import("../ui/ui.mjs");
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
    if (overlapsPi(targetConfig, callerDir(), undefined, env)) {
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
        const exit = await runInteractiveSetup(parsed, existingEntries, opts, stdin, stdout, stderr, env, probe);
        if (exit !== null)
            return exit;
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
