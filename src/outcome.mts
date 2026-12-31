import type { RunState } from "./outcome-execution.mts";

export type { Execution, FailureKind, Reason, RunState, Verdict, VerifyChangesState } from "./outcome-execution.mts";
export { executionOf, exitWithFailOnVerdict, totalReserveMs } from "./outcome-execution.mts";
export { stripNonReportContent, stripThinkOutsideFences } from "./outcome-markdown.mts";
export {
  countHeading,
  heading,
  parseCriticVerdict,
  parseWorkerVerdict,
  reportComplete,
  reportCompleteV2,
} from "./outcome-report.mts";
export type { NonWorkerValidationResult, ValidationResult } from "./outcome-validation.mts";
export { validateNonWorkerResultV2, validateWorkerResultV2 } from "./outcome-validation.mts";

export function outcomeOf(run: RunState): { outcome: string; exit: number } {
  if (run.givenUp === "unrestricted") return { outcome: "UNRESTRICTED_AGENT", exit: 3 };
  if (run.givenUp === "sandbox") return { outcome: "SANDBOX_NOT_APPLIED", exit: 3 };
  if (run.givenUp === "interrupted") return { outcome: "INTERRUPTED", exit: 130 };
  if (run.givenUp === "idle") return { outcome: "IDLE_TIMEOUT", exit: 124 };
  if (run.givenUp === "max-runtime") return { outcome: "MAX_RUNTIME", exit: 124 };
  if (run.failureKind === "protocol") return { outcome: "MODEL_PROTOCOL_ERROR", exit: 1 };
  if (run.failureKind === "budget") return { outcome: "TOKEN_BUDGET_EXCEEDED", exit: 1 };
  if (run.code !== 0 || run.captureFailed || run.sweepFailed === true || run.verifyChangesState === "failed") {
    return { outcome: "FAILED", exit: 1 };
  }
  if (run.verifyRc !== null && run.verifyRc !== 0) return { outcome: "VERIFY_FAILED", exit: 5 };
  if (!run.reportComplete || run.errors !== 0) return { outcome: "FINAL_ARTIFACT_MISSING", exit: 4 };
  if (run.verifyDirty === true) return { outcome: "VERIFY_DIRTY", exit: 0 };
  return { outcome: "CLEAN_RESULT", exit: 0 };
}
