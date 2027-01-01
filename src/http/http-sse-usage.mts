import { isPlainObject } from "../platform/guards.mts";

export { isPlainObject };

export type ProtocolErrorCode = "EMPTY_OUTPUT" | "INCOMPLETE" | "REFUSAL" | "CONTEXT_WINDOW_EXCEEDED";

export type NegotiatedChatParams = {
  maxTokensCap?: number;
  useMaxCompletionTokens?: boolean;
  streamMode?: "true" | "false" | "omit";
  effort?: string;
  omitEffort?: boolean;
  omitStreamOptions?: boolean;
};

export class ProtocolError extends Error {
  usage: TokenUsage | null = null;
  appliedMaxTokens?: number;
  negotiated?: NegotiatedChatParams;
  readonly code?: ProtocolErrorCode;
  readonly incompleteReason?: string;
  readonly observedOutput?: string;
  readonly observedCompletion?: string;
  constructor(message: string, opts?: { code?: ProtocolErrorCode; incompleteReason?: string; observedOutput?: string; observedCompletion?: string }) {
    super(message);
    this.name = "ProtocolError";
    if (opts?.code !== undefined) this.code = opts.code;
    if (opts?.incompleteReason !== undefined) this.incompleteReason = opts.incompleteReason;
    if (opts?.observedOutput !== undefined) this.observedOutput = opts.observedOutput;
    if (opts?.observedCompletion !== undefined) this.observedCompletion = opts.observedCompletion;
  }
}

export type ToolDefinition = {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
};

export type AnthropicAssistantBlock = { type: string; [key: string]: unknown };

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: AssembledToolCall[];
      anthropicContent?: AnthropicAssistantBlock[];
      deepSeekReasoning?: string;
    }
  | { role: "tool"; tool_call_id: string; isError?: boolean; content: string };

export type AssembledToolCall = {
  index: number;
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
};

export type TokenUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  reasoning_tokens?: number;
  reasoning_tokens_separate?: boolean;
  total_tokens?: number;
};

export type ChatCompletionResult = {
  mode: "stream" | "json" | "fallback";
  content: string;
  reasoning: string;
  anthropicContent?: AnthropicAssistantBlock[];
  reasoningContent?: string;
  toolCalls: AssembledToolCall[];
  finishReason: string;
  usage: TokenUsage | null;
  sawDone: boolean;
  rawSse: string;
  usedStreamOptions: boolean;
  appliedMaxTokens?: number;
  negotiated?: NegotiatedChatParams;
};

export const MAX_LINE_BYTES = 4 * 1024 * 1024;
export const MAX_BODY_BYTES = 32 * 1024 * 1024;
export const MAX_EVENTS = 100_000;
export const MAX_ARGS_BYTES = 4 * 1024 * 1024;

function isTokenCount(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

export function normalizeUsage(raw: unknown): TokenUsage | null {
  if (!isPlainObject(raw)) return null;
  const out: TokenUsage = {};
  if (isTokenCount(raw.prompt_tokens)) out.prompt_tokens = raw.prompt_tokens;
  else if (isTokenCount(raw.input_tokens)) out.prompt_tokens = raw.input_tokens;

  if (isTokenCount(raw.completion_tokens)) out.completion_tokens = raw.completion_tokens;
  else if (isTokenCount(raw.output_tokens)) out.completion_tokens = raw.output_tokens;

  if (isTokenCount(raw.total_tokens)) {
    const minComp = (out.prompt_tokens ?? 0) + (out.completion_tokens ?? 0);
    const incompleteZero = raw.total_tokens === 0
      && (out.prompt_tokens === undefined || out.completion_tokens === undefined)
      && (out.prompt_tokens !== undefined || out.completion_tokens !== undefined);
    if (!incompleteZero && raw.total_tokens >= minComp) {
      out.total_tokens = raw.total_tokens;
    }
  }

  const compDetails = isPlainObject(raw.completion_tokens_details) ? raw.completion_tokens_details : null;
  const outDetails = isPlainObject(raw.output_tokens_details) ? raw.output_tokens_details : null;
  const nestedReasoning = isTokenCount(compDetails?.reasoning_tokens)
    ? compDetails.reasoning_tokens
    : isTokenCount(outDetails?.reasoning_tokens)
      ? outDetails.reasoning_tokens
      : undefined;

  if (isTokenCount(raw.reasoning_tokens)) {
    out.reasoning_tokens = raw.reasoning_tokens;
    const hasAllTotals = out.total_tokens !== undefined
      && out.prompt_tokens !== undefined
      && out.completion_tokens !== undefined;
    const totalMatchesComponents = hasAllTotals
      && out.prompt_tokens! + out.completion_tokens! === out.total_tokens!;
    const includedByTotal = totalMatchesComponents
      && raw.reasoning_tokens <= out.completion_tokens!;
    const mirroredNested = nestedReasoning !== undefined
      && nestedReasoning === raw.reasoning_tokens
      && (out.completion_tokens === undefined || raw.reasoning_tokens <= out.completion_tokens)
      && (!hasAllTotals || totalMatchesComponents);
    if (raw.reasoning_tokens > 0 && !includedByTotal && !mirroredNested) {
      out.reasoning_tokens_separate = true;
    }
  } else if (nestedReasoning !== undefined) {
    out.reasoning_tokens = nestedReasoning;
  }

  return Object.keys(out).length > 0 ? out : null;
}

export function usageCountersAdvanced(prev: TokenUsage | null, next: TokenUsage | null): boolean {
  if (next === null) return false;
  const grew = (before: number | undefined, after: number | undefined): boolean =>
    after !== undefined && after > (before ?? 0);
  return grew(prev?.prompt_tokens, next.prompt_tokens)
    || grew(prev?.completion_tokens, next.completion_tokens)
    || grew(prev?.reasoning_tokens, next.reasoning_tokens)
    || grew(prev?.total_tokens, next.total_tokens);
}

function mergeCounter(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

export function mergeUsage(prev: TokenUsage | null, next: TokenUsage | null): TokenUsage | null {
  if (prev === null) return next;
  if (next === null) return prev;
  const out: TokenUsage = {};
  const prompt = mergeCounter(prev.prompt_tokens, next.prompt_tokens);
  const completion = mergeCounter(prev.completion_tokens, next.completion_tokens);
  const reasoning = mergeCounter(prev.reasoning_tokens, next.reasoning_tokens);
  const total = mergeCounter(prev.total_tokens, next.total_tokens);
  if (prompt !== undefined) out.prompt_tokens = prompt;
  if (completion !== undefined) out.completion_tokens = completion;
  if (reasoning !== undefined) out.reasoning_tokens = reasoning;
  if (total !== undefined) out.total_tokens = total;

  const includedByMergedTotal = total !== undefined
    && prompt !== undefined
    && completion !== undefined
    && prompt + completion === total
    && (reasoning === undefined || reasoning <= completion);

  const nextHasAllTotals = next.prompt_tokens !== undefined
    && next.completion_tokens !== undefined
    && next.total_tokens !== undefined;
  const nextProvesInclusion = nextHasAllTotals
    && next.prompt_tokens! + next.completion_tokens! === next.total_tokens!
    && next.total_tokens! >= (prev.total_tokens ?? 0)
    && includedByMergedTotal;

  if (reasoning !== undefined && reasoning > 0) {
    const prevSep = prev.reasoning_tokens_separate === true;
    const nextSep = next.reasoning_tokens_separate === true;
    if (prevSep && nextSep) {
      out.reasoning_tokens_separate = true;
    } else if (prevSep) {
      const resolvedByNext =
        (next.reasoning_tokens !== undefined && !nextSep && includedByMergedTotal)
        || nextProvesInclusion
        || (prev.total_tokens === undefined && next.total_tokens !== undefined && next.total_tokens === total && includedByMergedTotal);
      if (!resolvedByNext) {
        out.reasoning_tokens_separate = true;
      }
    } else if (nextSep) {
      if (!includedByMergedTotal) {
        out.reasoning_tokens_separate = true;
      }
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function singleChoice(choices: unknown): Record<string, unknown> {
  if (!Array.isArray(choices) || choices.length !== 1 || !isPlainObject(choices[0])) {
    throw new ProtocolError("expected exactly one chat choice");
  }
  const choice = choices[0];
  if (choice.index !== undefined && choice.index !== 0) throw new ProtocolError("choice.index must be 0");
  return choice;
}

export function validateAssembledToolCalls(toolCalls: AssembledToolCall[], finishReason: string): void {
  const valid = toolCalls.length ? ["tool_calls", "function_call"] : ["stop", "end_turn"];
  if (!valid.includes(finishReason)) {
    throw new ProtocolError(`incompatible finish_reason='${finishReason}' for ${toolCalls.length} tool calls`);
  }
  const seenIds = new Set<string>();
  for (const tc of toolCalls) {
    if (tc.id === "") throw new ProtocolError(`tool_call at index ${tc.index} has empty id`);
    if (seenIds.has(tc.id)) throw new ProtocolError(`duplicate tool_call id '${tc.id}'`);
    seenIds.add(tc.id);
    if (tc.function.name === "") throw new ProtocolError(`tool_call '${tc.id}' has empty function name`);
    let parsedArgs: unknown;
    try {
      parsedArgs = JSON.parse(tc.function.arguments);
    } catch {
      throw new ProtocolError(`tool_call '${tc.id}' has invalid JSON arguments`);
    }
    if (!isPlainObject(parsedArgs)) {
      throw new ProtocolError(`tool_call '${tc.id}' arguments must be a JSON object`);
    }
  }
}
