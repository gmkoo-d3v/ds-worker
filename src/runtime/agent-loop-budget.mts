import type { ChatMessage, TokenUsage } from "../http/http-client.mts";
import { RefusalError, type TurnContext } from "./agent-loop-runtime.mts";

export function estimateTokens(text: string): number {
  return Math.ceil((Buffer.byteLength(text, "utf8") / 3) * 1.15);
}

export function usageTotalTokens(
  usage: TokenUsage | null,
  reqPromptEst: number,
  outputEst: number,
  completionOnlyEst = outputEst,
): number {
  if (usage !== null) {
    const hasPrompt = usage.prompt_tokens !== undefined;
    const hasCompletion = usage.completion_tokens !== undefined;
    const reasoning = usage.reasoning_tokens ?? 0;
    const reportedComponents = (hasPrompt ? usage.prompt_tokens! : 0)
      + (hasCompletion ? usage.completion_tokens! : 0)
      + (usage.reasoning_tokens_separate ? reasoning : 0);
    const rawTotal = usage.total_tokens;
    const validTotal = rawTotal !== undefined
      && rawTotal > 0
      && rawTotal >= reportedComponents
      && rawTotal >= reasoning
      ? rawTotal
      : undefined;
    const extraInTotal = validTotal !== undefined ? Math.max(0, validTotal - reportedComponents) : 0;
    const prompt = hasPrompt ? (usage.prompt_tokens! === 0 && reqPromptEst > 0 ? reqPromptEst : usage.prompt_tokens!) : (validTotal === undefined || extraInTotal === 0 ? reqPromptEst : 0);
    const fallbackCompletionEst = usage.reasoning_tokens_separate ? completionOnlyEst : outputEst;
    const completion = hasCompletion ? (usage.completion_tokens! === 0 && fallbackCompletionEst > 0 ? fallbackCompletionEst : usage.completion_tokens!) : (validTotal === undefined || extraInTotal === 0 ? fallbackCompletionEst : 0);
    const output = usage.reasoning_tokens_separate
      ? completion + reasoning
      : Math.max(completion, reasoning);
    const sum = prompt + output;
    const total = Math.max(sum, validTotal ?? 0);
    if (total > 0) return Math.min(total, Number.MAX_VALUE);
  }
  return Math.min(reqPromptEst + outputEst, Number.MAX_VALUE);
}

type TurnBudget = {
  turns: number;
  cap: number;
  spentTokens: number;
  formatRecoveryUsed: boolean;
  wrapUpUsed: boolean;
  messages: ChatMessage[];
  wrapUpMsg: ChatMessage;
  estTools: number;
  contextWindow: number;
};

export function planTurn(
  context: TurnContext,
  budget: TurnBudget,
): { ok: true; needWrapUp: boolean; allowTools: boolean; estRequestInput: number; turnMaxOutputTokens: number }
  | { ok: false; outcome: "TOKEN_BUDGET_EXCEEDED" | "FAILED"; error: string } {
  const { opts, config, role } = context;
  const { turns, cap, spentTokens, formatRecoveryUsed, wrapUpUsed, messages, wrapUpMsg, estTools, contextWindow } = budget;
  const promptJson = JSON.stringify(messages);
  const estPrompt = estimateTokens(promptJson);
  const estToolsInput = estPrompt + estTools;

  if (turns === 0 && config.contextWindow !== null && cap > 1 && estToolsInput >= config.contextWindow) {
    throw new RefusalError(
      `${role} input (${estPrompt} est tokens + ${estTools} tools) exceeds context window ${config.contextWindow}`,
      2,
    );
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
      ok: false,
      outcome: "TOKEN_BUDGET_EXCEEDED",
      error: `next request reserve exceeds DS_TOKEN_BUDGET (${config.tokenBudget})`,
    };
  }

  const nearBudget = spentTokens + reserveWithTools > config.tokenBudget;
  const needWrapUp = !wrapUpUsed && !formatRecoveryUsed
    && (turns >= cap - 1 || nearContext || toolsExceedContext || lowTime || nearBudget);

  const allowTools = !wrapUpUsed && !needWrapUp && !formatRecoveryUsed && turns < cap;
  if (needWrapUp) {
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
      return { ok: false, outcome: "FAILED", error: msg };
    }
    turnMaxOutputTokens = Math.min(config.maxOutputTokens, headroom);
  }
  return { ok: true, needWrapUp, allowTools, estRequestInput, turnMaxOutputTokens };
}

export function reserveFormatRecovery(
  context: TurnContext,
  state: Pick<TurnBudget, "messages" | "formatRecoveryUsed" | "turns" | "cap" | "spentTokens">,
  finalText: string,
): boolean {
  const { role, config } = context;
  const { messages, formatRecoveryUsed, turns, cap, spentTokens } = state;
  const recoveryMsg: ChatMessage = {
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
  if (
    !formatRecoveryUsed
    && turns < cap + 1
    && nextHeadroom > 0
    && spentTokens + nextReserve <= config.tokenBudget
  ) {
    messages.push({ role: "assistant", content: finalText });
    messages.push(recoveryMsg);
    return true;
  }
  return false;
}
