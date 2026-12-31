import type { ResolvedRoleConfig } from "../config/config.mts";
import type { HandsContext } from "../hands/hands.mts";
import { HttpClientError } from "../http/http-client.mts";
import { stripThinkOutsideFences, type Verdict } from "../outcome/outcome.mts";
import type { AttachedFile } from "./prompts.mts";

export class RefusalError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 2) {
    super(message);
    this.name = "RefusalError";
    this.exitCode = exitCode;
  }
}

export function roleTurnCap(role: ResolvedRoleConfig["role"]): number {
  switch (role) {
    case "explorer": return 30;
    case "reviewer": return 30;
    case "worker": return 50;
    default: return 1;
  }
}

export function stripThinkBlocks(text: string): string {
  return stripThinkOutsideFences(text, { dropFencesAndBlockquotes: false });
}

export type AgentLoopOptions = {
  config: ResolvedRoleConfig;
  task: string;
  attachments?: AttachedFile[];
  hands?: HandsContext;
  maxTurns?: number;
  idleTimeoutMs?: number;
  deadlineMs?: number;
  totalReserveMs?: number;
  cancel: AbortSignal;
  redact: (text: string) => string;
};

export type AgentLoopResult = {
  outcome:
    | "CLEAN_RESULT"
    | "FINAL_ARTIFACT_MISSING"
    | "MODEL_PROTOCOL_ERROR"
    | "TOKEN_BUDGET_EXCEEDED"
    | "FAILED"
    | "IDLE_TIMEOUT"
    | "MAX_RUNTIME"
    | "SANDBOX_NOT_APPLIED"
    | "INTERRUPTED";
  execution: "completed" | "failed" | "timed_out" | "cancelled" | "refused";
  exitCode: number;
  verdict: Verdict;
  finalText: string;
  turns: number;
  toolCallsExecuted: number;
  toolsExecuted: string[];
  spentTokens: number;
  sweepOk: boolean;
  survivors: number[];
  errors: string[];
};

export type TurnContext = Pick<AgentLoopOptions, "config" | "cancel" | "redact"> & {
  opts: AgentLoopOptions;
  role: ResolvedRoleConfig["role"];
  systemPrompt: string;
  userMessage: string;
  sessionId: string;
};

export function mapRequestError(
  error: unknown,
  redact: (s: string) => string,
  turns: number,
  toolCallsExecuted: number,
  toolsExecuted: string[],
  spentTokens: number,
  sweepOk = true,
  survivors: number[] = [],
): AgentLoopResult {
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
