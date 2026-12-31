import { randomUUID } from "node:crypto";
import type { ResolvedRoleConfig } from "./config.mts";
import { ProtocolError, callChatCompletions, type ChatMessage, type NegotiatedChatParams } from "./http-client.mts";
import { reportCompleteV2, type Verdict } from "./outcome.mts";
import { ROLE_SPECS, buildUserMessage, getRolePrompt } from "./prompts.mts";
import { getToolDefinitions } from "./tools.mts";
import { estimateTokens, planTurn, reserveFormatRecovery, usageTotalTokens } from "./agent-loop-budget.mts";
import {
  RefusalError,
  mapRequestError,
  roleTurnCap,
  stripThinkBlocks,
  type AgentLoopOptions,
  type AgentLoopResult,
  type TurnContext,
} from "./agent-loop-runtime.mts";
import { runSingleTurn } from "./agent-loop-single.mts";
import { executeBatch, validateBatch } from "./agent-loop-tools.mts";

const MAX_CONSECUTIVE_PROTOCOL_FAILURES = 3;

function isFinalReportComplete(role: ResolvedRoleConfig["role"], finalText: string): boolean {
  if (role === "direct") return finalText.trim() !== "";
  return reportCompleteV2(role, ROLE_SPECS[role].requiredHeadings, finalText);
}

export async function runAgentLoop(opts: AgentLoopOptions): Promise<AgentLoopResult> {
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
  const context: TurnContext = { opts, config, role, systemPrompt, userMessage, sessionId, cancel, redact };
  if (role === "critic" || role === "direct") return runSingleTurn(context);

  if (!opts.hands) {
    throw new Error(`role '${role}' requires a HandsContext`);
  }
  const hands = opts.hands;
  const tools = getToolDefinitions(role);
  const toolsJson = JSON.stringify(tools);
  const estTools = estimateTokens(toolsJson);
  const cap = opts.maxTurns ?? roleTurnCap(role);
  const contextWindow = config.contextWindow ?? 131_072;
  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userMessage },
  ];

  let spentTokens = 0;
  let turns = 0;
  let toolCallsExecuted = 0;
  const toolsExecuted: string[] = [];
  let consecutiveProtocolFailures = 0;
  let wrapUpUsed = false;
  let formatRecoveryUsed = false;
  let streamOptionsMode = config.streamOptionsUsage;
  let negotiated: NegotiatedChatParams | undefined;
  let finalText = "";
  const sweepOk = true;
  const survivors: number[] = [];
  const wrapUpMsg: ChatMessage = {
    role: "user",
    content: "Wrap up now without calling any tools. Produce your final report with all required headings.",
  };
  const overBudget = (text: string): AgentLoopResult => ({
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

    const plan = planTurn(context, {
      turns, cap, spentTokens, formatRecoveryUsed, wrapUpUsed, messages, wrapUpMsg, estTools, contextWindow,
    });
    if (!plan.ok) {
      return {
        outcome: plan.outcome, execution: "failed", exitCode: 1, verdict: null,
        finalText, turns, toolCallsExecuted, toolsExecuted, spentTokens, sweepOk, survivors,
        errors: [plan.error],
      };
    }
    if (plan.needWrapUp) wrapUpUsed = true;
    const { allowTools, estRequestInput, turnMaxOutputTokens } = plan;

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
    } catch (error) {
      if (error instanceof ProtocolError) {
        if (error.negotiated !== undefined) negotiated = error.negotiated;
        if (negotiated?.omitStreamOptions && streamOptionsMode === "auto") {
          streamOptionsMode = "off";
        }
        spentTokens += usageTotalTokens(error.usage, estRequestInput, turnMaxOutputTokens);
        if (spentTokens > config.tokenBudget) return overBudget("");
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

    if (res.negotiated !== undefined) negotiated = res.negotiated;
    if ((negotiated?.omitStreamOptions || (res.mode === "stream" && !res.usedStreamOptions)) && streamOptionsMode === "auto") {
      streamOptionsMode = "off";
    }
    const visibleTurnOut = `${res.content}${res.toolCalls.length > 0 ? JSON.stringify(res.toolCalls) : ""}`;
    const turnTokens = usageTotalTokens(
      res.usage,
      estRequestInput,
      estimateTokens(`${visibleTurnOut}${res.reasoning}`),
      estimateTokens(visibleTurnOut),
    );
    spentTokens += turnTokens;

    const cleanContent = redact(stripThinkBlocks(res.content));

    if (spentTokens > config.tokenBudget) return overBudget(cleanContent);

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

      const state = { turns, toolCallsExecuted, toolsExecuted, spentTokens, sweepOk, survivors, finalText };
      const failure = await executeBatch(context, hands, messages, batch.parsed, state);
      if (failure !== null) return failure;
      toolCallsExecuted = state.toolCallsExecuted;
      continue;
    }

    consecutiveProtocolFailures = 0;
    finalText = cleanContent;

    if (!isFinalReportComplete(role, finalText)) {
      if (reserveFormatRecovery(context, { messages, formatRecoveryUsed, turns, cap, spentTokens }, finalText)) {
        formatRecoveryUsed = true;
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

    const verdict: Verdict = roleSpec.parseVerdict(finalText);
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
