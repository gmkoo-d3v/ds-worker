import type { GivenUp } from "../platform/process-watchdog.mts";

export type Reason = GivenUp | "unrestricted" | "sandbox";
export type Verdict = "DONE" | "PARTIAL" | "BLOCKED" | "PASS" | "FIX_NEEDED" | null;
export type Execution = "completed" | "failed" | "timed_out" | "cancelled" | "refused";
export type FailureKind = "" | "protocol" | "budget";
export type VerifyChangesState = "ok" | "failed" | null;

export type RunState = {
  givenUp: Reason;
  code: number;
  captureFailed: boolean;
  sweepFailed?: boolean;
  verifyRc: number | null;
  verifyChangesState?: VerifyChangesState;
  verifyDirty?: boolean;
  reportComplete: boolean;
  errors: number;
  failureKind?: FailureKind;
};

export function exitWithFailOnVerdict(role: string, exit: number, outcome: string, verdict: Verdict, failOnVerdict: boolean): number {
  if (!failOnVerdict) return exit;
  if (outcome !== "CLEAN_RESULT" && outcome !== "VERIFY_DIRTY") return exit;
  if (role === "worker" && verdict !== "DONE") return 6;
  if (role === "critic" && verdict !== "PASS") return 6;
  return exit;
}

export function totalReserveMs(maxRuntimeSec: number, hasVerify: boolean): number {
  if (maxRuntimeSec < 10) return 0;
  const wrapUpReserveMs = Math.min(60_000, Math.floor(maxRuntimeSec * 1000 * 0.15));
  const captureAllowanceMs = Math.min(10_000, Math.floor(maxRuntimeSec * 1000 * 0.1));
  const verifyFloorMs = hasVerify ? Math.min(10_000, Math.floor(maxRuntimeSec * 1000 * 0.1)) : 0;
  return wrapUpReserveMs + captureAllowanceMs + verifyFloorMs;
}

export function executionOf(outcome: string): Execution {
  if (outcome === "CLEAN_RESULT" || outcome === "VERIFY_DIRTY") return "completed";
  if (outcome === "IDLE_TIMEOUT" || outcome === "MAX_RUNTIME") return "timed_out";
  if (outcome === "INTERRUPTED") return "cancelled";
  if (outcome === "SANDBOX_NOT_APPLIED" || outcome === "UNRESTRICTED_AGENT" || outcome === "REFUSED") return "refused";
  return "failed";
}
