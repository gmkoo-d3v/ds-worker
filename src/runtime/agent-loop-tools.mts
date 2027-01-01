import type { ResolvedRoleConfig } from "../config/config.mts";
import { runBashInHands, runFileToolInHands, type HandsContext } from "../hands/hands.mts";
import type { AssembledToolCall, ChatMessage } from "../http/http-client.mts";
import { validateToolCallArgs, type FileToolName } from "../tools/tools.mts";
import type { AgentLoopResult, TurnContext } from "./agent-loop-runtime.mts";

const MAX_TOOL_CALLS_PER_TURN = 8;

type ParsedCall = { tc: AssembledToolCall; args: Record<string, unknown> };

export function validateBatch(
  role: ResolvedRoleConfig["role"],
  toolCalls: AssembledToolCall[],
): { ok: true; parsed: ParsedCall[] } | { ok: false; error: string } {
  if (toolCalls.length > MAX_TOOL_CALLS_PER_TURN) {
    return { ok: false, error: `too many tool_calls in one turn (${toolCalls.length} > ${MAX_TOOL_CALLS_PER_TURN})` };
  }
  const seenIds = new Set<string>();
  const sorted = [...toolCalls].sort((a, b) => a.index - b.index);
  const parsed: ParsedCall[] = [];
  for (const tc of sorted) {
    if (tc.id === "" || seenIds.has(tc.id)) {
      return { ok: false, error: `invalid or duplicate tool_call id '${tc.id}'` };
    }
    seenIds.add(tc.id);
    let rawArgs: unknown;
    try {
      rawArgs = JSON.parse(tc.function.arguments);
    } catch {
      return { ok: false, error: `tool_call '${tc.id}' has invalid JSON arguments` };
    }
    const check = validateToolCallArgs(role, tc.function.name, rawArgs);
    if (!check.ok) return { ok: false, error: check.error };
    parsed.push({ tc, args: check.args });
  }
  return { ok: true, parsed };
}

type BatchState = Pick<AgentLoopResult,
  "turns" | "toolCallsExecuted" | "toolsExecuted" | "spentTokens" | "sweepOk" | "survivors" | "finalText"
>;

export async function executeBatch(
  context: TurnContext,
  hands: HandsContext,
  messages: ChatMessage[],
  calls: ParsedCall[],
  state: BatchState,
): Promise<AgentLoopResult | null> {
  const { opts, cancel, redact } = context;
  const { turns, toolsExecuted, spentTokens, finalText } = state;
  let { toolCallsExecuted, sweepOk, survivors } = state;
  let abortBatch = false;
  let batchInterrupted = false;
  let batchTimedOut = false;
  let batchAbortMsg = "";
  for (const { tc, args } of calls) {
    if (abortBatch || cancel.aborted || (opts.deadlineMs !== undefined && performance.now() >= opts.deadlineMs)) {
      if (!abortBatch) {
        if (cancel.aborted) {
          batchInterrupted = true;
          batchAbortMsg = "interrupted";
        } else {
          batchTimedOut = true;
          batchAbortMsg = "max-runtime exceeded";
        }
        abortBatch = true;
      }
      messages.push({ role: "tool", tool_call_id: tc.id, isError: true, content: "SKIPPED" });
      continue;
    }
    toolCallsExecuted += 1;
    toolsExecuted.push(tc.function.name);
    const name = tc.function.name;
    const result = name === "bash"
      ? await runBashInHands(hands, args.command as string, {
          timeoutSec: typeof args.timeoutSec === "number" ? args.timeoutSec : undefined,
        })
      : await runFileToolInHands(hands, name as FileToolName, args);
    if (result.sandboxRefused) {
      return {
        outcome: "SANDBOX_NOT_APPLIED", execution: "refused", exitCode: 3,
        verdict: null, finalText: "", turns, toolCallsExecuted, toolsExecuted, spentTokens,
        sweepOk: result.sweepOk, survivors: result.survivors,
        errors: [redact(result.output || "sandbox not applied")],
      };
    }
    messages.push({ role: "tool", tool_call_id: tc.id, ...(!result.ok || result.timedOut || result.interrupted ? { isError: true } : {}), content: result.output });
    if (!result.sweepOk) {
      sweepOk = false;
      survivors = result.survivors;
      abortBatch = true;
    } else if (result.interrupted || result.timedOut) {
      if (result.interrupted || cancel.aborted) {
        batchInterrupted = true;
        batchAbortMsg = result.interrupted ? result.output : "interrupted";
      } else if (opts.deadlineMs !== undefined && performance.now() >= opts.deadlineMs) {
        batchTimedOut = true;
        batchAbortMsg = "max-runtime exceeded";
      }
      abortBatch = true;
    } else if (!result.ok && (name === "bash" || name === "edit" || name === "write")) {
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
  state.toolCallsExecuted = toolCallsExecuted;
  return null;
}
