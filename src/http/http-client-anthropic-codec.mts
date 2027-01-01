import {
  MAX_ARGS_BYTES,
  ProtocolError,
  validateAssembledToolCalls,
  type AnthropicAssistantBlock,
  type AssembledToolCall,
  type ChatCompletionResult,
  type ChatMessage,
  type TokenUsage,
  type ToolDefinition,
} from "./http-sse-usage.mts";
import { isPlainObject } from "./http-client-parameters.mts";
import { HttpClientError } from "./http-client-transport.mts";

export const ANTHROPIC_API_VERSION = "2023-06-01";
const CTRL_RE = /[\r\n\0]/;

export type AnthropicContentBlock =
  | AnthropicAssistantBlock
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

export type AnthropicMessage = {
  role: "user" | "assistant";
  content: AnthropicContentBlock[];
};

export function buildAnthropicHeaders(apiKey: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "anthropic-version": ANTHROPIC_API_VERSION,
  };
  if (apiKey !== "") {
    if (CTRL_RE.test(apiKey)) {
      throw new HttpClientError("API key must not contain CR, LF, or NUL");
    }
    headers["x-api-key"] = apiKey;
  }
  return headers;
}

export function mapAnthropicEffort(effort: string | undefined): "low" | "medium" | "high" | "xhigh" | "max" | undefined {
  if (effort === undefined) return undefined;
  const trimmed = effort.trim().toLowerCase();
  if (trimmed === "" || trimmed === "none" || trimmed === "off") return undefined;
  if (trimmed === "minimal" || trimmed === "low") return "low";
  if (trimmed === "medium") return "medium";
  if (trimmed === "high") return "high";
  if (trimmed === "xhigh" || trimmed === "max") return trimmed;
  return undefined;
}

function isTokenCount(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

export function normalizeAnthropicUsage(raw: unknown): TokenUsage | null {
  if (!isPlainObject(raw)) return null;
  let hasPrompt = false;
  let promptSum = 0;
  for (const key of ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"] as const) {
    if (isTokenCount(raw[key])) {
      hasPrompt = true;
      promptSum += raw[key]!;
    }
  }
  const hasCompletion = isTokenCount(raw.output_tokens);
  if (!hasPrompt && !hasCompletion) return null;
  const out: TokenUsage = {};
  if (hasPrompt) out.prompt_tokens = promptSum;
  if (isTokenCount(raw.output_tokens)) out.completion_tokens = raw.output_tokens;
  out.total_tokens = (out.prompt_tokens ?? 0) + (out.completion_tokens ?? 0);
  return out;
}

export function mapAnthropicStopReason(stopReason: unknown): string {
  if (stopReason === "end_turn" || stopReason === "stop_sequence") return "stop";
  if (stopReason === "tool_use") return "tool_calls";
  if (stopReason === "max_tokens") return "length";
  if (stopReason === "refusal") throw new ProtocolError("Anthropic refusal", { code: "REFUSAL" });
  if (stopReason === "model_context_window_exceeded") {
    throw new ProtocolError("Anthropic model_context_window_exceeded", { code: "CONTEXT_WINDOW_EXCEEDED" });
  }
  return typeof stopReason === "string" ? stopReason : "";
}

function parseToolInputObject(rawArgs: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArgs);
  } catch {
    throw new ProtocolError("anthropic outbound tool_use arguments must be a JSON object");
  }
  if (!isPlainObject(parsed)) {
    throw new ProtocolError("anthropic outbound tool_use arguments must be a JSON object");
  }
  return parsed;
}

export function convertMessagesToAnthropic(messages: ChatMessage[]): { system?: string; messages: AnthropicMessage[] } {
  const systemParts: string[] = [];
  const out: AnthropicMessage[] = [];

  const push = (role: "user" | "assistant", blocks: AnthropicContentBlock[]): void => {
    if (blocks.length === 0) return;
    const prev = out[out.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      out.push({ role, content: [...blocks] });
    }
  };

  for (const msg of messages) {
    if (msg.role === "system") {
      if (msg.content !== "") systemParts.push(msg.content);
      continue;
    }
    if (msg.role === "user") {
      if (msg.content !== "") {
        push("user", [{ type: "text", text: msg.content }]);
      }
      continue;
    }
    if (msg.role === "tool") {
      push("user", [{ type: "tool_result", tool_use_id: msg.tool_call_id, content: msg.content, ...(msg.isError ? { is_error: true } : {}) }]);
      continue;
    }
    if (msg.role === "assistant" && msg.anthropicContent) {
      push("assistant", msg.anthropicContent);
      continue;
    }
    const blocks: AnthropicContentBlock[] = [];
    if (msg.content !== null && msg.content !== "") {
      blocks.push({ type: "text", text: msg.content });
    }
    if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        blocks.push({
          type: "tool_use",
          id: tc.id,
          name: tc.function.name,
          input: parseToolInputObject(tc.function.arguments),
        });
      }
    }
    push("assistant", blocks);
  }

  return systemParts.length > 0
    ? { system: systemParts.join("\n\n"), messages: out }
    : { messages: out };
}

export function convertToolsToAnthropic(tools: ToolDefinition[]): Array<{
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}> {
  return tools.map((t) => ({
    name: t.function.name,
    description: t.function.description,
    input_schema: t.function.parameters,
  }));
}

export function parseAnthropicMessageJson(
  body: unknown,
  redact: (text: string) => string = (s) => s,
  maxArgsBytes: number = MAX_ARGS_BYTES,
): ChatCompletionResult {
  if (!isPlainObject(body)) {
    throw new ProtocolError("anthropic response body must be a JSON object");
  }
  if (body.type === "error" || (body.error !== undefined && body.error !== null && body.error !== false)) {
    const errObj = isPlainObject(body.error) ? body.error : null;
    const msg = errObj && typeof errObj.message === "string"
      ? errObj.message
      : JSON.stringify(body.error ?? body);
    throw new ProtocolError(`anthropic API error: ${redact(msg).slice(0, 500)}`);
  }
  if (body.role !== "assistant") {
    throw new ProtocolError("anthropic response role must be assistant");
  }
  if (!Array.isArray(body.content)) {
    throw new ProtocolError("anthropic response content must be an array");
  }

  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const toolCalls: AssembledToolCall[] = [];
  let totalArgsBytes = 0;

  for (const block of body.content) {
    if (!isPlainObject(block) || typeof block.type !== "string") {
      throw new ProtocolError("anthropic content block must be an object with type");
    }
    if (block.type === "text") {
      if (typeof block.text === "string") textParts.push(block.text);
      continue;
    }
    if (block.type === "thinking") {
      if (typeof block.thinking === "string") reasoningParts.push(block.thinking);
      continue;
    }
    if (block.type === "redacted_thinking") continue;
    if (block.type === "tool_use") {
      const id = typeof block.id === "string" ? block.id : "";
      const name = typeof block.name === "string" ? block.name : "";
      if (id === "") throw new ProtocolError("anthropic tool_use block has empty id");
      if (name === "") throw new ProtocolError(`anthropic tool_use '${id}' has empty name`);
      if (!isPlainObject(block.input)) {
        throw new ProtocolError("anthropic tool_use input must be a JSON object");
      }
      const argsJson = JSON.stringify(block.input);
      totalArgsBytes += Buffer.byteLength(argsJson, "utf8");
      if (totalArgsBytes > maxArgsBytes) {
        throw new ProtocolError(`anthropic tool_use arguments exceeded ${maxArgsBytes} bytes`);
      }
      toolCalls.push({
        index: toolCalls.length,
        id,
        type: "function",
        function: { name, arguments: argsJson },
      });
    }
  }

  const usage = normalizeAnthropicUsage(body.usage);
  let finishReason: string;
  try {
    finishReason = mapAnthropicStopReason(body.stop_reason);
    validateAssembledToolCalls(toolCalls, finishReason);
  } catch (error) {
    if (error instanceof ProtocolError) error.usage = usage;
    throw error;
  }

  return {
    mode: "json",
    anthropicContent: body.content,
    content: textParts.join(""),
    reasoning: reasoningParts.join(""),
    toolCalls,
    finishReason,
    usage,
    sawDone: true,
    rawSse: "",
    usedStreamOptions: false,
  };
}
