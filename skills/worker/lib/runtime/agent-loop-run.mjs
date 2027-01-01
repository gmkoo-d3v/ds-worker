import { convertToolsToAnthropic } from "../http/http-client-anthropic-codec.mjs";
import { targetsDeepSeek } from "../http/http-client-chat.mjs";
import { randomUUID } from "node:crypto";
import { ProtocolError, callAnthropicMessages, callChatCompletions } from "../http/http-client.mjs";
import { reportCompleteV2 } from "../outcome/outcome.mjs";
import { ROLE_SPECS, buildUserMessage, getRolePrompt } from "./prompts.mjs";
import { getToolDefinitions } from "../tools/tools.mjs";
import { estimateTokens, planTurn, reserveFormatRecovery, usageTotalTokens } from "./agent-loop-budget.mjs";
import { RefusalError, mapRequestError, roleTurnCap, stripThinkBlocks, } from "./agent-loop-runtime.mjs";
import { runSingleTurn } from "./agent-loop-single.mjs";
import { executeBatch, validateBatch } from "./agent-loop-tools.mjs";
const MAX_CONSECUTIVE_PROTOCOL_FAILURES = 3;
function isFinalReportComplete(role, finalText) {
    if (role === "direct")
        return finalText.trim() !== "";
    return reportCompleteV2(role, ROLE_SPECS[role].requiredHeadings, finalText);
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
    const context = { opts, config, role, systemPrompt, userMessage, sessionId, cancel, redact };
    if (role === "critic" || role === "direct")
        return runSingleTurn(context);
    return new AgentLoopRunner(context, roleSpec).run();
}
class AgentLoopRunner {
    context;
    roleSpec;
    messages;
    spentTokens = 0;
    turns = 0;
    toolCallsExecuted = 0;
    toolsExecuted = [];
    consecutiveProtocolFailures = 0;
    wrapUpUsed = false;
    formatRecoveryUsed = false;
    streamOptionsMode;
    negotiated;
    finalText = "";
    sweepOk = true;
    survivors = [];
    wrapUpMsg = {
        role: "user",
        content: "Wrap up now without calling any tools. Produce your final report with all required headings.",
    };
    constructor(context, roleSpec) {
        this.context = context;
        this.roleSpec = roleSpec;
        this.messages = [
            { role: "system", content: context.systemPrompt },
            { role: "user", content: context.userMessage },
        ];
        this.streamOptionsMode = context.config.streamOptionsUsage;
    }
    snapshot(finalText = this.finalText) {
        const { turns, toolCallsExecuted, toolsExecuted, spentTokens, sweepOk, survivors } = this;
        return { finalText, turns, toolCallsExecuted, toolsExecuted, spentTokens, sweepOk, survivors };
    }
    overBudget(text) {
        return {
            outcome: "TOKEN_BUDGET_EXCEEDED", execution: "failed", exitCode: 1, verdict: null,
            ...this.snapshot(text),
            errors: [`spent ${this.spentTokens} tokens > budget ${this.context.config.tokenBudget}`],
        };
    }
    protocolLimitReached(cap) {
        this.consecutiveProtocolFailures += 1;
        return this.consecutiveProtocolFailures >= MAX_CONSECUTIVE_PROTOCOL_FAILURES || this.turns >= cap + 1;
    }
    async run() {
        const { context, roleSpec, messages, wrapUpMsg, toolsExecuted, sweepOk, survivors } = this;
        const { opts, config, role, cancel, redact, sessionId } = context;
        if (!opts.hands) {
            throw new Error(`role '${role}' requires a HandsContext`);
        }
        const hands = opts.hands;
        const tools = getToolDefinitions(role);
        const toolsJson = JSON.stringify(config.wire === "anthropic"
            ? { tools: convertToolsToAnthropic(tools), tool_choice: { type: "none" } }
            : tools);
        const estTools = estimateTokens(toolsJson);
        const cap = opts.maxTurns ?? roleTurnCap(role);
        const contextWindow = config.contextWindow ?? 131_072;
        for (;;) {
            if (cancel.aborted) {
                return {
                    outcome: "INTERRUPTED",
                    execution: "cancelled",
                    exitCode: 130,
                    verdict: null,
                    ...this.snapshot(),
                    errors: ["interrupted"],
                };
            }
            if (opts.deadlineMs !== undefined && performance.now() >= opts.deadlineMs) {
                return {
                    outcome: "MAX_RUNTIME",
                    execution: "timed_out",
                    exitCode: 124,
                    verdict: null,
                    ...this.snapshot(),
                    errors: ["max-runtime exceeded"],
                };
            }
            const plan = planTurn(context, {
                turns: this.turns, cap, spentTokens: this.spentTokens, formatRecoveryUsed: this.formatRecoveryUsed,
                wrapUpUsed: this.wrapUpUsed, messages, wrapUpMsg, estTools, contextWindow,
            });
            if (!plan.ok) {
                return {
                    outcome: plan.outcome, execution: "failed", exitCode: 1, verdict: null,
                    ...this.snapshot(),
                    errors: [plan.error],
                };
            }
            if (plan.needWrapUp)
                this.wrapUpUsed = true;
            const { allowTools, estRequestInput, turnMaxOutputTokens } = plan;
            this.turns += 1;
            let res;
            try {
                const reqOpts = {
                    endpoint: config.endpoint,
                    model: config.model,
                    apiKey: config.apiKey,
                    messages,
                    tools: plan.sendTools ? tools : [],
                    ...(plan.sendTools && !allowTools ? { toolChoice: "none" } : {}),
                    effort: config.effort || undefined,
                    maxOutputTokens: turnMaxOutputTokens,
                    streamOptionsUsage: this.streamOptionsMode,
                    negotiated: this.negotiated,
                    deadlineMs: opts.deadlineMs,
                    idleTimeoutMs: opts.idleTimeoutMs,
                    signal: cancel,
                    redact,
                    sessionId,
                };
                res = config.wire === "anthropic"
                    ? await callAnthropicMessages(reqOpts)
                    : await callChatCompletions(reqOpts);
            }
            catch (error) {
                if (error instanceof ProtocolError) {
                    if (error.negotiated !== undefined)
                        this.negotiated = error.negotiated;
                    if (this.negotiated?.omitStreamOptions && this.streamOptionsMode === "auto") {
                        this.streamOptionsMode = "off";
                    }
                    this.spentTokens += usageTotalTokens(error.usage, estRequestInput, error.appliedMaxTokens ?? turnMaxOutputTokens);
                    if (this.spentTokens > config.tokenBudget)
                        return this.overBudget("");
                    if (error.code === "REFUSAL" || error.code === "CONTEXT_WINDOW_EXCEEDED") {
                        return mapRequestError(error, redact, this.turns, this.toolCallsExecuted, toolsExecuted, this.spentTokens, sweepOk, survivors);
                    }
                    if (this.protocolLimitReached(cap)) {
                        return {
                            outcome: "MODEL_PROTOCOL_ERROR",
                            execution: "failed",
                            exitCode: 1,
                            verdict: null,
                            ...this.snapshot(),
                            errors: [redact(error.message)],
                        };
                    }
                    messages.push({
                        role: "user",
                        content: `Protocol error on your last response (${redact(error.message)}). Please try again with valid formatting.`,
                    });
                    continue;
                }
                return mapRequestError(error, redact, this.turns, this.toolCallsExecuted, toolsExecuted, this.spentTokens, sweepOk, survivors);
            }
            if (res.negotiated !== undefined)
                this.negotiated = res.negotiated;
            if ((this.negotiated?.omitStreamOptions || (res.mode === "stream" && !res.usedStreamOptions)) && this.streamOptionsMode === "auto") {
                this.streamOptionsMode = "off";
            }
            const visibleTurnOut = `${res.content}${res.toolCalls.length > 0 ? JSON.stringify(res.toolCalls) : ""}`;
            const turnTokens = usageTotalTokens(res.usage, estRequestInput, estimateTokens(`${visibleTurnOut}${res.reasoning}`), estimateTokens(visibleTurnOut));
            this.spentTokens += turnTokens;
            const cleanContent = redact(stripThinkBlocks(res.content));
            if (this.spentTokens > config.tokenBudget)
                return this.overBudget(cleanContent);
            if (res.toolCalls.length > 0 && !allowTools) {
                if (this.protocolLimitReached(cap)) {
                    return {
                        outcome: "MODEL_PROTOCOL_ERROR",
                        execution: "failed",
                        exitCode: 1,
                        verdict: null,
                        ...this.snapshot(cleanContent),
                        errors: ["unexpected tool_calls during tool-less wrap-up/recovery turn"],
                    };
                }
                messages.push({
                    role: "user",
                    content: "Do not call any tools. Output your complete final report now using the required headings.",
                });
                continue;
            }
            const assistant = {
                role: "assistant", content: cleanContent || null,
                ...(res.anthropicContent ? { anthropicContent: res.anthropicContent } : {}),
                ...(res.toolCalls.length ? { tool_calls: res.toolCalls } : {}),
                ...(res.toolCalls.length && res.reasoningContent !== undefined && targetsDeepSeek(config.endpoint, config.model)
                    ? { deepSeekReasoning: res.reasoningContent } : {}),
            };
            if (res.toolCalls.length > 0 && allowTools) {
                const batch = validateBatch(role, res.toolCalls);
                if (!batch.ok) {
                    if (this.protocolLimitReached(cap)) {
                        return {
                            outcome: "MODEL_PROTOCOL_ERROR",
                            execution: "failed",
                            exitCode: 1,
                            verdict: null,
                            ...this.snapshot(),
                            errors: [redact(batch.error)],
                        };
                    }
                    messages.push(assistant);
                    for (const tc of res.toolCalls) {
                        messages.push({ role: "tool", tool_call_id: tc.id, isError: true, content: `error: batch rejected (0 tools executed): ${redact(batch.error)}` });
                    }
                    continue;
                }
                this.consecutiveProtocolFailures = 0;
                messages.push(assistant);
                const state = this.snapshot();
                const failure = await executeBatch(context, hands, messages, batch.parsed, state);
                if (failure !== null)
                    return failure;
                this.toolCallsExecuted = state.toolCallsExecuted;
                continue;
            }
            this.consecutiveProtocolFailures = 0;
            this.finalText = cleanContent;
            if (!isFinalReportComplete(role, this.finalText)) {
                if (reserveFormatRecovery(context, {
                    messages, estTools, formatRecoveryUsed: this.formatRecoveryUsed, turns: this.turns, cap, spentTokens: this.spentTokens,
                }, assistant)) {
                    this.formatRecoveryUsed = true;
                    continue;
                }
                return {
                    outcome: "FINAL_ARTIFACT_MISSING",
                    execution: "failed",
                    exitCode: 4,
                    verdict: null,
                    ...this.snapshot(),
                    errors: [`final report missing required heading(s) for role '${role}'`],
                };
            }
            const verdict = roleSpec.parseVerdict(this.finalText);
            return {
                outcome: "CLEAN_RESULT",
                execution: "completed",
                exitCode: 0,
                verdict,
                ...this.snapshot(),
                errors: [],
            };
        }
    }
}
