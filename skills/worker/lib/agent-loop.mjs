import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { canonicalPath, configPath, overlapsPi, pathsOverlap, readConfigSnapshot, realHome, resolveStateDirFromSnapshot, } from "./config.mjs";
import { IS_WIN32, fold, openNoFollowSync, resolveHome } from "./io.mjs";
import { SYSTEM_DENY_ROOTS, USER_SECRET_SUBPATHS } from "./sandbox.mjs";
import { runBashInHands, runFileToolInHands } from "./hands.mjs";
import { HttpClientError, ProtocolError, callChatCompletions, callResponses, } from "./http-client.mjs";
import { parseCriticVerdict, reportCompleteV2, stripThinkOutsideFences } from "./outcome.mjs";
import { ROLE_SPECS, buildUserMessage, getRolePrompt } from "./prompts.mjs";
import { getToolDefinitions, validateToolCallArgs } from "./tools.mjs";
const MAX_ATTACHMENT_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENTS_BYTES = 8 * 1024 * 1024;
const MAX_TOOL_CALLS_PER_TURN = 8;
const MAX_CONSECUTIVE_PROTOCOL_FAILURES = 3;
export class RefusalError extends Error {
    exitCode;
    constructor(message, exitCode = 2) {
        super(message);
        this.name = "RefusalError";
        this.exitCode = exitCode;
    }
}
export function roleTurnCap(role) {
    switch (role) {
        case "explorer": return 30;
        case "reviewer": return 30;
        case "worker": return 50;
        default: return 1;
    }
}
export function estimateTokens(text) {
    return Math.ceil((Buffer.byteLength(text, "utf8") / 3) * 1.15);
}
function hasGitSegment(path) {
    return path.split(IS_WIN32 ? /[\\/]/ : "/").some((seg) => {
        if (seg === "")
            return false;
        try {
            return fold(seg) === ".git";
        }
        catch {
            return seg.toLowerCase() === ".git";
        }
    });
}
function collectAttachmentDenyRoots() {
    const roots = new Set();
    const add = (p) => {
        if (!p)
            return;
        const abs = resolve(p);
        roots.add(abs);
        roots.add(canonicalPath(abs));
    };
    for (const r of SYSTEM_DENY_ROOTS)
        add(r);
    add("/etc");
    add("/private/etc");
    if (process.platform === "linux") {
        add("/proc");
        add("/sys");
    }
    const homes = new Set([realHome(), resolveHome(process.env), process.env.HOME].filter((v) => Boolean(v)));
    for (const h of homes) {
        for (const sub of USER_SECRET_SUBPATHS) {
            add(resolve(h, sub));
        }
    }
    if (process.env.XDG_CONFIG_HOME) {
        add(resolve(process.env.XDG_CONFIG_HOME, "opencode"));
        add(resolve(process.env.XDG_CONFIG_HOME, "ds-worker"));
    }
    const activeConfig = process.env.DS_CONFIG || configPath;
    add(configPath);
    add(activeConfig);
    const snapshot = readConfigSnapshot(activeConfig);
    add(resolveStateDirFromSnapshot(snapshot, process.env));
    if (activeConfig !== configPath) {
        const defaultSnap = readConfigSnapshot(configPath);
        add(resolveStateDirFromSnapshot(defaultSnap, process.env));
    }
    return [...roots];
}
function attachmentPathVariants(filePath) {
    const out = new Set([filePath, resolve(filePath), canonicalPath(filePath)]);
    for (const candidate of [...out]) {
        if (candidate.startsWith("/System/Volumes/Data/")) {
            out.add(candidate.slice("/System/Volumes/Data".length));
        }
    }
    return [...out];
}
export function loadAttachmentsNoFollow(paths) {
    const out = [];
    const deniedRoots = collectAttachmentDenyRoots();
    let totalBytes = 0;
    for (const filePath of paths) {
        if (filePath.includes("\0")) {
            throw new RefusalError(`attachment path must not contain NUL bytes: ${filePath}`, 2);
        }
        const variants = attachmentPathVariants(filePath);
        if (variants.some(hasGitSegment)) {
            throw new RefusalError(`attachment path inside .git is forbidden: ${filePath}`, 2);
        }
        if (overlapsPi(filePath) || variants.some((v) => overlapsPi(v))) {
            throw new RefusalError(`attachment path overlaps ~/.pi: ${filePath}`, 2);
        }
        for (const root of deniedRoots) {
            if (variants.some((v) => pathsOverlap(v, root))) {
                throw new RefusalError(`attachment path overlaps denied path (${root}): ${filePath}`, 2);
            }
        }
        let fd;
        try {
            fd = openNoFollowSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
        }
        catch (error) {
            throw new RefusalError(`cannot open attachment ${filePath}: ${error instanceof Error ? error.message : String(error)}`, 2);
        }
        try {
            const st = fstatSync(fd);
            if (!st.isFile()) {
                throw new RefusalError(`attachment is not a regular file: ${filePath}`, 2);
            }
            if (st.nlink > 1) {
                throw new RefusalError(`hard-linked attachment (nlink > 1) refused: ${filePath}`, 2);
            }
            const parts = [];
            const chunk = Buffer.alloc(64 * 1024);
            let fileBytes = 0;
            const limit = MAX_ATTACHMENT_FILE_BYTES + 1;
            while (fileBytes < limit) {
                const n = readSync(fd, chunk, 0, Math.min(chunk.length, limit - fileBytes), null);
                if (n === 0)
                    break;
                parts.push(Buffer.from(chunk.subarray(0, n)));
                fileBytes += n;
            }
            if (fileBytes > MAX_ATTACHMENT_FILE_BYTES) {
                throw new RefusalError(`attachment exceeds 4 MiB limit: ${filePath}`, 2);
            }
            totalBytes += fileBytes;
            if (totalBytes > MAX_TOTAL_ATTACHMENTS_BYTES) {
                throw new RefusalError("total attachments exceed 8 MiB limit", 2);
            }
            out.push({ path: filePath, content: Buffer.concat(parts).toString("utf8"), bytes: fileBytes });
        }
        finally {
            closeSync(fd);
        }
    }
    return out;
}
export function stripThinkBlocks(text) {
    // Keep code fences & blockquotes in assistant history; only strip balanced
    // <think>...</think> outside fenced code blocks and inline code spans while
    // preserving line-1 indentation (stripping only leading/trailing blank lines).
    return stripThinkOutsideFences(text, { dropFencesAndBlockquotes: false });
}
function usageTotalTokens(usage, reqPromptEst, outputEst, completionOnlyEst = outputEst) {
    if (usage !== null) {
        const hasPrompt = usage.prompt_tokens !== undefined;
        const hasCompletion = usage.completion_tokens !== undefined;
        const reasoning = usage.reasoning_tokens ?? 0;
        const reportedComponents = (hasPrompt ? usage.prompt_tokens : 0)
            + (hasCompletion ? usage.completion_tokens : 0)
            + (usage.reasoning_tokens_separate ? reasoning : 0);
        const rawTotal = usage.total_tokens;
        const validTotal = rawTotal !== undefined
            && rawTotal > 0
            && rawTotal >= reportedComponents
            && rawTotal >= reasoning
            ? rawTotal
            : undefined;
        const extraInTotal = validTotal !== undefined ? Math.max(0, validTotal - reportedComponents) : 0;
        const prompt = hasPrompt ? (usage.prompt_tokens === 0 && reqPromptEst > 0 ? reqPromptEst : usage.prompt_tokens) : (validTotal === undefined || extraInTotal === 0 ? reqPromptEst : 0);
        const fallbackCompletionEst = usage.reasoning_tokens_separate ? completionOnlyEst : outputEst;
        const completion = hasCompletion ? (usage.completion_tokens === 0 && fallbackCompletionEst > 0 ? fallbackCompletionEst : usage.completion_tokens) : (validTotal === undefined || extraInTotal === 0 ? fallbackCompletionEst : 0);
        const output = usage.reasoning_tokens_separate
            ? completion + reasoning
            : Math.max(completion, reasoning);
        const sum = prompt + output;
        const total = Math.max(sum, validTotal ?? 0);
        // Finite fields may overflow when added. Keep the charge serializable
        // and above every valid budget, even for an overflowing provider total.
        if (total > 0)
            return Math.min(total, Number.MAX_VALUE);
    }
    return Math.min(reqPromptEst + outputEst, Number.MAX_VALUE);
}
function isFinalReportComplete(role, finalText) {
    if (role === "direct")
        return finalText.trim() !== "";
    return reportCompleteV2(role, ROLE_SPECS[role].requiredHeadings, finalText);
}
function validateBatch(role, toolCalls) {
    if (toolCalls.length > MAX_TOOL_CALLS_PER_TURN) {
        return { ok: false, error: `too many tool_calls in one turn (${toolCalls.length} > ${MAX_TOOL_CALLS_PER_TURN})` };
    }
    const seenIds = new Set();
    const sorted = [...toolCalls].sort((a, b) => a.index - b.index);
    const parsed = [];
    for (const tc of sorted) {
        if (tc.id === "" || seenIds.has(tc.id)) {
            return { ok: false, error: `invalid or duplicate tool_call id '${tc.id}'` };
        }
        seenIds.add(tc.id);
        let rawArgs;
        try {
            rawArgs = JSON.parse(tc.function.arguments);
        }
        catch {
            return { ok: false, error: `tool_call '${tc.id}' has invalid JSON arguments` };
        }
        const check = validateToolCallArgs(role, tc.function.name, rawArgs);
        if (!check.ok)
            return { ok: false, error: check.error };
        parsed.push({ tc, args: check.args });
    }
    return { ok: true, parsed };
}
export async function runAgentLoop(opts) {
    const { config, task, cancel, redact } = opts;
    const role = config.role;
    const attachments = opts.attachments ?? [];
    if (role === "critic" && attachments.length === 0) {
        throw new RefusalError("critic role requires at least one --file attachment", 2);
    }
    const roleSpec = getRolePrompt(role);
    const systemPrompt = roleSpec.systemPrompt;
    const userMessage = buildUserMessage(role, task, { cwd: opts.hands?.cwd, files: attachments });
    const sessionId = randomUUID();
    const isZeroTool = role === "critic" || role === "direct";
    if (isZeroTool) {
        if (config.contextWindow === null) {
            throw new RefusalError(`${role} requires explicit DS_CONTEXT_WINDOW or DS_${role.toUpperCase()}_CONTEXT_WINDOW`, 2);
        }
        const estInput = estimateTokens(systemPrompt) + estimateTokens(userMessage);
        const totalEst = estInput + 256 + config.maxOutputTokens;
        if (totalEst > config.contextWindow) {
            throw new RefusalError(`${role} input (${estInput} est tokens + ${config.maxOutputTokens} output) exceeds context window ${config.contextWindow}`, 2);
        }
        if (totalEst > config.tokenBudget) {
            return {
                outcome: "TOKEN_BUDGET_EXCEEDED",
                execution: "failed",
                exitCode: 1,
                verdict: null,
                finalText: "",
                turns: 0,
                toolCallsExecuted: 0,
                toolsExecuted: [],
                spentTokens: 0,
                sweepOk: true,
                survivors: [],
                errors: [`${role} estimated reserve (${totalEst}) exceeds DS_TOKEN_BUDGET (${config.tokenBudget})`],
            };
        }
        const overBudget = (spentTokens, finalText = "") => ({
            outcome: "TOKEN_BUDGET_EXCEEDED", execution: "failed", exitCode: 1, verdict: null,
            finalText, turns: 1, toolCallsExecuted: 0, toolsExecuted: [], spentTokens, sweepOk: true, survivors: [],
            errors: [`spent ${spentTokens} tokens > budget ${config.tokenBudget}`],
        });
        try {
            if (config.wire === "responses") {
                const res = await callResponses({
                    endpoint: config.endpoint,
                    model: config.model,
                    apiKey: config.apiKey,
                    input: [
                        { role: "system", content: systemPrompt },
                        { role: "user", content: userMessage },
                    ],
                    effort: config.effort || undefined,
                    maxOutputTokens: config.maxOutputTokens,
                    deadlineMs: opts.deadlineMs,
                    idleTimeoutMs: opts.idleTimeoutMs,
                    signal: cancel,
                    redact,
                    sessionId,
                });
                const finalText = redact(stripThinkBlocks(res.content));
                const spent = usageTotalTokens(res.usage, estInput, estimateTokens(`${res.content}${res.reasoning}`), estimateTokens(res.content));
                if (spent > config.tokenBudget)
                    return overBudget(spent, finalText);
                if (role === "direct" && finalText.trim() === "") {
                    return {
                        outcome: "FINAL_ARTIFACT_MISSING",
                        execution: "failed",
                        exitCode: 4,
                        verdict: null,
                        finalText,
                        turns: 1,
                        toolCallsExecuted: 0,
                        toolsExecuted: [],
                        spentTokens: spent,
                        sweepOk: true,
                        survivors: [],
                        errors: ["direct response was empty after stripping think blocks"],
                    };
                }
                if (role === "critic") {
                    const v = parseCriticVerdict(finalText);
                    if (v === null) {
                        return {
                            outcome: "FINAL_ARTIFACT_MISSING",
                            execution: "failed",
                            exitCode: 4,
                            verdict: null,
                            finalText,
                            turns: 1,
                            toolCallsExecuted: 0,
                            toolsExecuted: [],
                            spentTokens: spent,
                            sweepOk: true,
                            survivors: [],
                            errors: ["critic response did not begin with VERDICT: PASS or VERDICT: FIX_NEEDED"],
                        };
                    }
                    return {
                        outcome: "CLEAN_RESULT",
                        execution: "completed",
                        exitCode: 0,
                        verdict: v,
                        finalText,
                        turns: 1,
                        toolCallsExecuted: 0,
                        toolsExecuted: [],
                        spentTokens: spent,
                        sweepOk: true,
                        survivors: [],
                        errors: [],
                    };
                }
                return {
                    outcome: "CLEAN_RESULT",
                    execution: "completed",
                    exitCode: 0,
                    verdict: null,
                    finalText,
                    turns: 1,
                    toolCallsExecuted: 0,
                    toolsExecuted: [],
                    spentTokens: spent,
                    sweepOk: true,
                    survivors: [],
                    errors: [],
                };
            }
            const res = await callChatCompletions({
                endpoint: config.endpoint,
                model: config.model,
                apiKey: config.apiKey,
                messages: [
                    { role: "system", content: systemPrompt },
                    { role: "user", content: userMessage },
                ],
                effort: config.effort || undefined,
                maxOutputTokens: config.maxOutputTokens,
                streamOptionsUsage: config.streamOptionsUsage,
                deadlineMs: opts.deadlineMs,
                idleTimeoutMs: opts.idleTimeoutMs,
                signal: cancel,
                redact,
                sessionId,
            });
            const finalText = redact(stripThinkBlocks(res.content));
            const visibleChatOut = `${res.content}${res.toolCalls.length > 0 ? JSON.stringify(res.toolCalls) : ""}`;
            const spent = usageTotalTokens(res.usage, estInput, estimateTokens(`${visibleChatOut}${res.reasoning}`), estimateTokens(visibleChatOut));
            if (spent > config.tokenBudget)
                return overBudget(spent, finalText);
            if (res.toolCalls.length > 0) {
                return {
                    outcome: "MODEL_PROTOCOL_ERROR",
                    execution: "failed",
                    exitCode: 1,
                    verdict: null,
                    finalText,
                    turns: 1,
                    toolCallsExecuted: 0,
                    toolsExecuted: [],
                    spentTokens: spent,
                    sweepOk: true,
                    survivors: [],
                    errors: [`0-tool role '${role}' received unexpected tool_calls`],
                };
            }
            if (role === "direct" && finalText.trim() === "") {
                return {
                    outcome: "FINAL_ARTIFACT_MISSING",
                    execution: "failed",
                    exitCode: 4,
                    verdict: null,
                    finalText,
                    turns: 1,
                    toolCallsExecuted: 0,
                    toolsExecuted: [],
                    spentTokens: spent,
                    sweepOk: true,
                    survivors: [],
                    errors: ["direct response was empty after stripping think blocks"],
                };
            }
            if (role === "critic") {
                const v = parseCriticVerdict(finalText);
                if (v === null) {
                    return {
                        outcome: "FINAL_ARTIFACT_MISSING",
                        execution: "failed",
                        exitCode: 4,
                        verdict: null,
                        finalText,
                        turns: 1,
                        toolCallsExecuted: 0,
                        toolsExecuted: [],
                        spentTokens: spent,
                        sweepOk: true,
                        survivors: [],
                        errors: ["critic response did not begin with VERDICT: PASS or VERDICT: FIX_NEEDED"],
                    };
                }
                return {
                    outcome: "CLEAN_RESULT",
                    execution: "completed",
                    exitCode: 0,
                    verdict: v,
                    finalText,
                    turns: 1,
                    toolCallsExecuted: 0,
                    toolsExecuted: [],
                    spentTokens: spent,
                    sweepOk: true,
                    survivors: [],
                    errors: [],
                };
            }
            return {
                outcome: "CLEAN_RESULT",
                execution: "completed",
                exitCode: 0,
                verdict: null,
                finalText,
                turns: 1,
                toolCallsExecuted: 0,
                toolsExecuted: [],
                spentTokens: spent,
                sweepOk: true,
                survivors: [],
                errors: [],
            };
        }
        catch (error) {
            const isEmptyOutput = error instanceof ProtocolError && error.code === "EMPTY_OUTPUT";
            const estErrOut = isEmptyOutput
                ? (error.observedOutput ? estimateTokens(error.observedOutput) : 0)
                : config.maxOutputTokens;
            const estErrCompletion = isEmptyOutput
                ? (error.observedCompletion ? estimateTokens(error.observedCompletion) : 0)
                : config.maxOutputTokens;
            const spent = error instanceof ProtocolError
                ? usageTotalTokens(error.usage ?? null, estInput, estErrOut, estErrCompletion)
                : 0;
            if (spent > config.tokenBudget)
                return overBudget(spent);
            if (error instanceof ProtocolError && error.code === "EMPTY_OUTPUT") {
                return {
                    outcome: "FINAL_ARTIFACT_MISSING",
                    execution: "failed",
                    exitCode: 4,
                    verdict: null,
                    finalText: "",
                    turns: 1,
                    toolCallsExecuted: 0,
                    toolsExecuted: [],
                    spentTokens: spent,
                    sweepOk: true,
                    survivors: [],
                    errors: [redact(error.message)],
                };
            }
            return mapRequestError(error, redact, 1, 0, [], spent);
        }
    }
    // Multi-turn loop (explorer, reviewer, worker)
    if (!opts.hands) {
        throw new Error(`role '${role}' requires a HandsContext`);
    }
    const hands = opts.hands;
    const tools = getToolDefinitions(role);
    const toolsJson = JSON.stringify(tools);
    const estTools = estimateTokens(toolsJson);
    const cap = opts.maxTurns ?? roleTurnCap(role);
    const contextWindow = config.contextWindow ?? 131_072;
    const messages = [
        { role: "system", content: systemPrompt },
        { role: "user", content: userMessage },
    ];
    let spentTokens = 0;
    let turns = 0;
    let toolCallsExecuted = 0;
    const toolsExecuted = [];
    let consecutiveProtocolFailures = 0;
    let wrapUpUsed = false;
    let formatRecoveryUsed = false;
    let streamOptionsMode = config.streamOptionsUsage;
    let negotiated;
    let finalText = "";
    let sweepOk = true;
    let survivors = [];
    const wrapUpMsg = {
        role: "user",
        content: "Wrap up now without calling any tools. Produce your final report with all required headings.",
    };
    const overBudget = (text) => ({
        outcome: "TOKEN_BUDGET_EXCEEDED", execution: "failed", exitCode: 1, verdict: null,
        finalText: text, turns, toolCallsExecuted, toolsExecuted, spentTokens, sweepOk, survivors,
        errors: [`spent ${spentTokens} tokens > budget ${config.tokenBudget}`],
    });
    for (;;) {
        if (cancel.aborted) {
            return {
                outcome: "INTERRUPTED",
                execution: "cancelled",
                exitCode: 130,
                verdict: null,
                finalText,
                turns,
                toolCallsExecuted,
                toolsExecuted,
                spentTokens,
                sweepOk,
                survivors,
                errors: ["interrupted"],
            };
        }
        if (opts.deadlineMs !== undefined && performance.now() >= opts.deadlineMs) {
            return {
                outcome: "MAX_RUNTIME",
                execution: "timed_out",
                exitCode: 124,
                verdict: null,
                finalText,
                turns,
                toolCallsExecuted,
                toolsExecuted,
                spentTokens,
                sweepOk,
                survivors,
                errors: ["max-runtime exceeded"],
            };
        }
        const promptJson = JSON.stringify(messages);
        const estPrompt = estimateTokens(promptJson);
        const estToolsInput = estPrompt + estTools;
        if (turns === 0 && config.contextWindow !== null && cap > 1 && estToolsInput >= config.contextWindow) {
            throw new RefusalError(`${role} input (${estPrompt} est tokens + ${estTools} tools) exceeds context window ${config.contextWindow}`, 2);
        }
        const estWrapUpInput = (!wrapUpUsed && !formatRecoveryUsed)
            ? estimateTokens(JSON.stringify([...messages, wrapUpMsg]))
            : estPrompt;
        const clampedToolsOutput = config.contextWindow !== null
            ? Math.min(config.maxOutputTokens, Math.max(0, config.contextWindow - estToolsInput))
            : config.maxOutputTokens;
        const clampedWrapUpOutput = config.contextWindow !== null
            ? Math.min(config.maxOutputTokens, Math.max(0, config.contextWindow - estWrapUpInput))
            : config.maxOutputTokens;
        const reserveWithTools = estToolsInput + clampedToolsOutput;
        const reserveWrapUp = estWrapUpInput + clampedWrapUpOutput;
        const lowTime = opts.deadlineMs !== undefined
            && opts.totalReserveMs !== undefined
            && opts.deadlineMs - performance.now() <= opts.totalReserveMs;
        const nearContext = estToolsInput >= contextWindow * 0.85;
        const toolsExceedContext = config.contextWindow !== null && estToolsInput >= config.contextWindow;
        if (spentTokens + reserveWrapUp > config.tokenBudget) {
            return {
                outcome: "TOKEN_BUDGET_EXCEEDED",
                execution: "failed",
                exitCode: 1,
                verdict: null,
                finalText,
                turns,
                toolCallsExecuted,
                toolsExecuted,
                spentTokens,
                sweepOk,
                survivors,
                errors: [`next request reserve exceeds DS_TOKEN_BUDGET (${config.tokenBudget})`],
            };
        }
        const nearBudget = spentTokens + reserveWithTools > config.tokenBudget;
        const needWrapUp = !wrapUpUsed && !formatRecoveryUsed
            && (turns >= cap - 1 || nearContext || toolsExceedContext || lowTime || nearBudget);
        const allowTools = !wrapUpUsed && !needWrapUp && !formatRecoveryUsed && turns < cap;
        if (needWrapUp) {
            wrapUpUsed = true;
            messages.push(wrapUpMsg);
        }
        const requestJson = needWrapUp ? JSON.stringify(messages) : promptJson;
        const estRequestInput = estimateTokens(requestJson) + (allowTools ? estTools : 0);
        let turnMaxOutputTokens = config.maxOutputTokens;
        if (config.contextWindow !== null) {
            const headroom = config.contextWindow - estRequestInput;
            if (headroom <= 0) {
                const msg = `${role} input (${estRequestInput} est tokens) exceeds context window ${config.contextWindow}`;
                if (turns === 0) {
                    throw new RefusalError(msg, 2);
                }
                return {
                    outcome: "FAILED",
                    execution: "failed",
                    exitCode: 1,
                    verdict: null,
                    finalText,
                    turns,
                    toolCallsExecuted,
                    toolsExecuted,
                    spentTokens,
                    sweepOk,
                    survivors,
                    errors: [msg],
                };
            }
            turnMaxOutputTokens = Math.min(config.maxOutputTokens, headroom);
        }
        turns += 1;
        let res;
        try {
            res = await callChatCompletions({
                endpoint: config.endpoint,
                model: config.model,
                apiKey: config.apiKey,
                messages,
                tools: allowTools ? tools : [],
                effort: config.effort || undefined,
                maxOutputTokens: turnMaxOutputTokens,
                streamOptionsUsage: streamOptionsMode,
                negotiated,
                deadlineMs: opts.deadlineMs,
                idleTimeoutMs: opts.idleTimeoutMs,
                signal: cancel,
                redact,
                sessionId,
            });
        }
        catch (error) {
            if (error instanceof ProtocolError) {
                if (error.negotiated !== undefined)
                    negotiated = error.negotiated;
                if (negotiated?.omitStreamOptions && streamOptionsMode === "auto") {
                    streamOptionsMode = "off";
                }
                // Malformed replies may have no trustworthy usage. Charge the request
                // and the reserved completion in that case, including on retry turns.
                spentTokens += usageTotalTokens(error.usage, estRequestInput, turnMaxOutputTokens);
                if (spentTokens > config.tokenBudget)
                    return overBudget("");
                consecutiveProtocolFailures += 1;
                if (consecutiveProtocolFailures >= MAX_CONSECUTIVE_PROTOCOL_FAILURES || turns >= cap + 1) {
                    return {
                        outcome: "MODEL_PROTOCOL_ERROR",
                        execution: "failed",
                        exitCode: 1,
                        verdict: null,
                        finalText,
                        turns,
                        toolCallsExecuted,
                        toolsExecuted,
                        spentTokens,
                        sweepOk,
                        survivors,
                        errors: [redact(error.message)],
                    };
                }
                messages.push({
                    role: "user",
                    content: `Protocol error on your last response (${redact(error.message)}). Please try again with valid formatting.`,
                });
                continue;
            }
            return mapRequestError(error, redact, turns, toolCallsExecuted, toolsExecuted, spentTokens, sweepOk, survivors);
        }
        if (res.negotiated !== undefined)
            negotiated = res.negotiated;
        if ((negotiated?.omitStreamOptions || (res.mode === "stream" && !res.usedStreamOptions)) && streamOptionsMode === "auto") {
            streamOptionsMode = "off";
        }
        const visibleTurnOut = `${res.content}${res.toolCalls.length > 0 ? JSON.stringify(res.toolCalls) : ""}`;
        const turnTokens = usageTotalTokens(res.usage, estRequestInput, estimateTokens(`${visibleTurnOut}${res.reasoning}`), estimateTokens(visibleTurnOut));
        spentTokens += turnTokens;
        const cleanContent = redact(stripThinkBlocks(res.content));
        if (spentTokens > config.tokenBudget)
            return overBudget(cleanContent);
        if (res.toolCalls.length > 0 && !allowTools) {
            consecutiveProtocolFailures += 1;
            if (consecutiveProtocolFailures >= MAX_CONSECUTIVE_PROTOCOL_FAILURES || turns >= cap + 1) {
                return {
                    outcome: "MODEL_PROTOCOL_ERROR",
                    execution: "failed",
                    exitCode: 1,
                    verdict: null,
                    finalText: cleanContent,
                    turns,
                    toolCallsExecuted,
                    toolsExecuted,
                    spentTokens,
                    sweepOk,
                    survivors,
                    errors: ["unexpected tool_calls during tool-less wrap-up/recovery turn"],
                };
            }
            messages.push({
                role: "user",
                content: "Do not call any tools. Output your complete final report now using the required headings.",
            });
            continue;
        }
        if (res.toolCalls.length > 0 && allowTools) {
            const batch = validateBatch(role, res.toolCalls);
            if (!batch.ok) {
                consecutiveProtocolFailures += 1;
                if (consecutiveProtocolFailures >= MAX_CONSECUTIVE_PROTOCOL_FAILURES || turns >= cap + 1) {
                    return {
                        outcome: "MODEL_PROTOCOL_ERROR",
                        execution: "failed",
                        exitCode: 1,
                        verdict: null,
                        finalText,
                        turns,
                        toolCallsExecuted,
                        toolsExecuted,
                        spentTokens,
                        sweepOk,
                        survivors,
                        errors: [redact(batch.error)],
                    };
                }
                messages.push({ role: "assistant", content: cleanContent || null, tool_calls: res.toolCalls });
                for (const tc of res.toolCalls) {
                    messages.push({ role: "tool", tool_call_id: tc.id, content: `error: batch rejected (0 tools executed): ${redact(batch.error)}` });
                }
                continue;
            }
            consecutiveProtocolFailures = 0;
            messages.push({ role: "assistant", content: cleanContent || null, tool_calls: batch.parsed.map((p) => p.tc) });
            let abortBatch = false;
            let batchInterrupted = false;
            let batchTimedOut = false;
            let batchAbortMsg = "";
            for (const { tc, args } of batch.parsed) {
                if (abortBatch || cancel.aborted || (opts.deadlineMs !== undefined && performance.now() >= opts.deadlineMs)) {
                    if (!abortBatch) {
                        if (cancel.aborted) {
                            batchInterrupted = true;
                            batchAbortMsg = "interrupted";
                        }
                        else {
                            batchTimedOut = true;
                            batchAbortMsg = "max-runtime exceeded";
                        }
                        abortBatch = true;
                    }
                    messages.push({ role: "tool", tool_call_id: tc.id, content: "SKIPPED" });
                    continue;
                }
                toolCallsExecuted += 1;
                toolsExecuted.push(tc.function.name);
                const name = tc.function.name;
                const result = name === "bash"
                    ? await runBashInHands(hands, args.command, {
                        timeoutSec: typeof args.timeoutSec === "number" ? args.timeoutSec : undefined,
                    })
                    : await runFileToolInHands(hands, name, args);
                if (result.sandboxRefused) {
                    return {
                        outcome: "SANDBOX_NOT_APPLIED", execution: "refused", exitCode: 3,
                        verdict: null, finalText: "", turns, toolCallsExecuted, toolsExecuted, spentTokens,
                        sweepOk: result.sweepOk, survivors: result.survivors,
                        errors: [redact(result.output || "sandbox not applied")],
                    };
                }
                messages.push({ role: "tool", tool_call_id: tc.id, content: result.output });
                if (!result.sweepOk) {
                    sweepOk = false;
                    survivors = result.survivors;
                    abortBatch = true;
                }
                else if (result.interrupted || result.timedOut) {
                    if (result.interrupted || cancel.aborted) {
                        batchInterrupted = true;
                        batchAbortMsg = result.interrupted ? result.output : "interrupted";
                    }
                    else if (opts.deadlineMs !== undefined && performance.now() >= opts.deadlineMs) {
                        batchTimedOut = true;
                        batchAbortMsg = "max-runtime exceeded";
                    }
                    abortBatch = true;
                }
                else if (!result.ok && (name === "bash" || name === "edit" || name === "write")) {
                    abortBatch = true;
                }
            }
            if (batchInterrupted) {
                return {
                    outcome: "INTERRUPTED",
                    execution: "cancelled",
                    exitCode: 130,
                    verdict: null,
                    finalText,
                    turns,
                    toolCallsExecuted,
                    toolsExecuted,
                    spentTokens,
                    sweepOk,
                    survivors,
                    errors: [redact(batchAbortMsg || "interrupted")],
                };
            }
            if (batchTimedOut) {
                return {
                    outcome: "MAX_RUNTIME",
                    execution: "timed_out",
                    exitCode: 124,
                    verdict: null,
                    finalText,
                    turns,
                    toolCallsExecuted,
                    toolsExecuted,
                    spentTokens,
                    sweepOk,
                    survivors,
                    errors: [redact(batchAbortMsg || "max-runtime exceeded")],
                };
            }
            if (!sweepOk) {
                return {
                    outcome: "FAILED",
                    execution: "failed",
                    exitCode: 1,
                    verdict: null,
                    finalText,
                    turns,
                    toolCallsExecuted,
                    toolsExecuted,
                    spentTokens,
                    sweepOk: false,
                    survivors,
                    errors: [`process sweep failed; surviving PIDs: ${survivors.join(", ")}`],
                };
            }
            continue;
        }
        // Final assistant message (no tool calls executed)
        consecutiveProtocolFailures = 0;
        finalText = cleanContent;
        if (!isFinalReportComplete(role, finalText)) {
            const recoveryMsg = {
                role: "user",
                content: `Your final report is missing required heading(s) for role '${role}'. Re-emit the complete final report with exact required headings and NO tool calls.`,
            };
            const postAppendPrompt = estimateTokens(JSON.stringify([
                ...messages,
                { role: "assistant", content: finalText },
                recoveryMsg,
            ]));
            const nextHeadroom = config.contextWindow !== null
                ? config.contextWindow - postAppendPrompt
                : Number.POSITIVE_INFINITY;
            const nextMaxOutput = config.contextWindow !== null
                ? Math.min(config.maxOutputTokens, Math.max(0, nextHeadroom))
                : config.maxOutputTokens;
            const nextReserve = postAppendPrompt + nextMaxOutput;
            if (!formatRecoveryUsed
                && turns < cap + 1
                && nextHeadroom > 0
                && spentTokens + nextReserve <= config.tokenBudget) {
                formatRecoveryUsed = true;
                messages.push({ role: "assistant", content: finalText });
                messages.push(recoveryMsg);
                continue;
            }
            return {
                outcome: "FINAL_ARTIFACT_MISSING",
                execution: "failed",
                exitCode: 4,
                verdict: null,
                finalText,
                turns,
                toolCallsExecuted,
                toolsExecuted,
                spentTokens,
                sweepOk,
                survivors,
                errors: [`final report missing required heading(s) for role '${role}'`],
            };
        }
        const verdict = roleSpec.parseVerdict(finalText);
        return {
            outcome: "CLEAN_RESULT",
            execution: "completed",
            exitCode: 0,
            verdict,
            finalText,
            turns,
            toolCallsExecuted,
            toolsExecuted,
            spentTokens,
            sweepOk,
            survivors,
            errors: [],
        };
    }
}
function mapRequestError(error, redact, turns, toolCallsExecuted, toolsExecuted, spentTokens, sweepOk = true, survivors = []) {
    const msg = redact(error instanceof Error ? error.message : String(error));
    if (error instanceof HttpClientError) {
        if (error.abortReason === "interrupted") {
            return { outcome: "INTERRUPTED", execution: "cancelled", exitCode: 130, verdict: null, finalText: "", turns, toolCallsExecuted, toolsExecuted, spentTokens, sweepOk, survivors, errors: [msg] };
        }
        if (error.abortReason === "idle") {
            return { outcome: "IDLE_TIMEOUT", execution: "timed_out", exitCode: 124, verdict: null, finalText: "", turns, toolCallsExecuted, toolsExecuted, spentTokens, sweepOk, survivors, errors: [msg] };
        }
        if (error.abortReason === "max-runtime") {
            return { outcome: "MAX_RUNTIME", execution: "timed_out", exitCode: 124, verdict: null, finalText: "", turns, toolCallsExecuted, toolsExecuted, spentTokens, sweepOk, survivors, errors: [msg] };
        }
    }
    return { outcome: "FAILED", execution: "failed", exitCode: 1, verdict: null, finalText: "", turns, toolCallsExecuted, toolsExecuted, spentTokens, sweepOk, survivors, errors: [msg] };
}
