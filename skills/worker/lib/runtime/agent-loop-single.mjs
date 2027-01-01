import { callAnthropicMessages, callChatCompletions, callResponses, ProtocolError } from "../http/http-client.mjs";
import { parseCriticVerdict } from "../outcome/outcome.mjs";
import { estimateTokens, usageTotalTokens } from "./agent-loop-budget.mjs";
import { RefusalError, mapRequestError, stripThinkBlocks } from "./agent-loop-runtime.mjs";
function finishSingleTurn(role, finalText, spent) {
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
export async function runSingleTurn(context) {
    const { opts, config, role, systemPrompt, userMessage, sessionId, cancel, redact } = context;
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
            return finishSingleTurn(role, finalText, spent);
        }
        const reqOpts = {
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
        };
        const res = config.wire === "anthropic"
            ? await callAnthropicMessages(reqOpts)
            : await callChatCompletions(reqOpts);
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
        return finishSingleTurn(role, finalText, spent);
    }
    catch (error) {
        if (!(error instanceof ProtocolError))
            return mapRequestError(error, redact, 1, 0, [], 0);
        const errorCap = error.appliedMaxTokens ?? config.maxOutputTokens;
        const isEmptyOutput = error.code === "EMPTY_OUTPUT";
        const estErrOut = isEmptyOutput
            ? (error.observedOutput ? estimateTokens(error.observedOutput) : 0)
            : errorCap;
        const estErrCompletion = isEmptyOutput
            ? (error.observedCompletion ? estimateTokens(error.observedCompletion) : 0)
            : errorCap;
        const spent = usageTotalTokens(error.usage ?? null, estInput, estErrOut, estErrCompletion);
        if (spent > config.tokenBudget)
            return overBudget(spent);
        if (isEmptyOutput) {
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
