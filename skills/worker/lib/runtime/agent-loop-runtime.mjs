import { HttpClientError } from "../http/http-client.mjs";
import { stripThinkOutsideFences } from "../outcome/outcome.mjs";
export class RefusalError extends Error {
    exitCode;
    constructor(message, exitCode = 2) {
        super(message);
        this.name = "RefusalError";
        this.exitCode = exitCode;
    }
}
export function roleTurnCap(role) {
    switch (role) {
        case "explorer": return 30;
        case "reviewer": return 30;
        case "worker": return 50;
        default: return 1;
    }
}
export function stripThinkBlocks(text) {
    return stripThinkOutsideFences(text, { dropFencesAndBlockquotes: false });
}
export function mapRequestError(error, redact, turns, toolCallsExecuted, toolsExecuted, spentTokens, sweepOk = true, survivors = []) {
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
