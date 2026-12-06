import type { GivenUp } from "./process-watchdog.mts";

export type Reason = GivenUp | "unrestricted" | "sandbox";

export type RunState = {
  givenUp: Reason;
  code: number;
  captureFailed: boolean;
  verifyRc: number | null;
  reportComplete: boolean;
  errors: number;
};

export function heading(text: string): string {
  return `${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t\\r]*(\\n|$)`;
}

export function reportComplete(patterns: string[], text: string): boolean {
  return patterns.every((part) => new RegExp(`(^|\\n)[ \\t]*${part}`).test(text));
}

export function outcomeOf(run: RunState): { outcome: string; exit: number } {
  if (run.givenUp === "unrestricted") return { outcome: "UNRESTRICTED_AGENT", exit: 3 };
  if (run.givenUp === "sandbox") return { outcome: "SANDBOX_NOT_APPLIED", exit: 3 };
  if (run.givenUp === "idle") return { outcome: "IDLE_TIMEOUT", exit: 124 };
  if (run.givenUp === "max-runtime") return { outcome: "MAX_RUNTIME", exit: 124 };
  if (run.givenUp === "interrupted") return { outcome: "INTERRUPTED", exit: 130 };
  if (run.code !== 0 || run.captureFailed) return { outcome: "FAILED", exit: 1 };
  if (run.verifyRc !== null && run.verifyRc !== 0) return { outcome: "VERIFY_FAILED", exit: 5 };
  if (!run.reportComplete || run.errors !== 0) return { outcome: "FINAL_ARTIFACT_MISSING", exit: 4 };
  return { outcome: "CLEAN_RESULT", exit: 0 };
}
