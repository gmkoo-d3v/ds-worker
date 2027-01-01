import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sandboxPolicy, verifyNetworkPolicy } from "../config/config.mjs";
import { HttpClientError, ProtocolError, callAnthropicMessages, callChatCompletions, callResponses, describeV3Endpoint, probeModels, validateV3Endpoint, } from "../http/http-client.mjs";
import { IS_WIN32 } from "../platform/io.mjs";
import { ensureMktempShim, isOsSandboxSupportedPlatform, resolveBwrapPath, sandboxBackendForPlatform, v3SandboxProblem, } from "../sandbox/sandbox.mjs";
const OFF = "run ds-doctor outside any outer sandbox; disabling the sandbox is trusted-home-config only and removes every boundary";
const INITIAL_LIVE_PROBE_MAX_TOKENS = 512;
const RETRY_LIVE_PROBE_MAX_TOKENS = 2048;
function canRaiseCap(error) {
    return isOutputCapExhaustedError(error) && !(error instanceof ProtocolError && error.negotiated?.maxTokensCap);
}
function isOutputCapExhaustedError(error) {
    if (!(error instanceof ProtocolError))
        return false;
    if (error.code === "INCOMPLETE") {
        return error.incompleteReason === "max_output_tokens";
    }
    return /finish_reason='(?:length|max_tokens|max_output_tokens)'/i.test(error.message);
}
export function runSandboxProbes(snapshot, sbPolicy, netPolicy, { report, out }) {
    const sbBackend = sandboxBackendForPlatform(process.platform);
    if (sbPolicy.value === "on" && !isOsSandboxSupportedPlatform(process.platform) && sbPolicy.error === null) {
        report("DS_WORKER_SANDBOX=on needs macOS (sandbox-exec) or Linux (bwrap)", false);
    }
    else if (sbPolicy.value === "on" && isOsSandboxSupportedPlatform(process.platform) && sbPolicy.error === null) {
        let tempBase = null;
        try {
            tempBase = mkdtempSync(join(tmpdir(), "ds-doctor-v3-"));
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
            if (tempBase !== null)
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
}
export async function runModelAndLiveProbes(resolvedRoles, live, probeEffort, { report, out, redact, stopped, cancelSignal }) {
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
        const key = `${cfg.normalizedEndpoint}${validated.url.search}\0${cfg.apiKey}\0${cfg.wire}`;
        modelProbeKeyByRole.set(cfg.role, key);
        const existing = modelProbes.get(key);
        if (existing)
            existing.roles.push(cfg.role);
        else
            modelProbes.set(key, { endpoint: cfg.endpoint, apiKey: cfg.apiKey, wire: cfg.wire, roles: [cfg.role] });
    }
    const modelsByKey = new Map();
    for (const [key, entry] of modelProbes) {
        if (await stopped())
            return true;
        const desc = describeV3Endpoint(validateV3Endpoint(entry.endpoint, entry.apiKey !== ""));
        const res = await probeModels({
            endpoint: entry.endpoint,
            apiKey: entry.apiKey,
            wire: entry.wire,
            timeoutMs: 5000,
            signal: cancelSignal,
            redact,
        });
        if (res.ok) {
            if (res.incomplete)
                out("warn  incomplete /models listing");
            else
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
        return false;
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
            return true;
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
                    signal: cancelSignal,
                    redact,
                    sessionId: randomUUID(),
                });
                if (res.content.trim() === "") {
                    throw new ProtocolError("empty assistant content in responses live probe");
                }
            }
            else if (entry.wire === "anthropic") {
                const res = await callAnthropicMessages({
                    endpoint: entry.endpoint,
                    model: entry.model,
                    apiKey: entry.apiKey,
                    messages: [{ role: "user", content: "Reply with OK." }],
                    effort,
                    allowEffortFallback: !probeEffort,
                    maxOutputTokens,
                    deadlineMs,
                    idleTimeoutMs: 10_000,
                    signal: cancelSignal,
                    redact,
                    sessionId: randomUUID(),
                });
                if (res.toolCalls.length > 0) {
                    throw new ProtocolError(`unexpected tool_calls (${res.toolCalls.length}) in 0-tool anthropic live probe`);
                }
                if (res.content.trim() === "") {
                    throw new ProtocolError("empty assistant content in anthropic live probe");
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
                    signal: cancelSignal,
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
                if (canRaiseCap(firstError) && retryMaxTokens > initialMaxTokens) {
                    if (await stopped())
                        return true;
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
            const isEffortError = isHttp4xx && /effort|reasoning|output_config/i.test(msg);
            if (isOutputCapExhaustedError(error)) {
                if (error instanceof ProtocolError)
                    usedMaxTokens = error.appliedMaxTokens ?? usedMaxTokens;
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
                        if (canRaiseCap(noEffortFirstError) && retryMaxTokens > initialMaxTokens) {
                            if (await stopped())
                                return true;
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
    return false;
}
