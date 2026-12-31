import { basename, dirname, resolve } from "node:path";
import { isAbsCleanPath } from "../platform/io.mjs";
import { executionOf } from "./outcome-execution.mjs";
const FINALIZED_WORKER_OUTCOMES = new Set([
    "CLEAN_RESULT", "VERIFY_DIRTY", "VERIFY_FAILED", "FINAL_ARTIFACT_MISSING",
    "MODEL_PROTOCOL_ERROR", "TOKEN_BUDGET_EXCEEDED", "FAILED", "IDLE_TIMEOUT",
    "MAX_RUNTIME", "INTERRUPTED", "SANDBOX_NOT_APPLIED", "UNRESTRICTED_AGENT", "REFUSED",
]);
const REQUIRED_V2_FIELDS = [
    "schema_version", "role", "outcome", "execution", "verdict", "exit", "status",
    "sweep_ok", "survivors", "verify", "verify_changes", "changed_files", "patch",
    "patch_sha256", "target", "errors", "base_tree", "work_tree",
];
const GIT_OID_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const WORKER_VERDICTS = new Set(["DONE", "PARTIAL", "BLOCKED"]);
function isPlainRecord(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}
function isUniquePathList(v) {
    return Array.isArray(v)
        && v.every((p) => typeof p === "string" && p !== "" && !p.includes("\0"))
        && new Set(v).size === v.length;
}
function expectedExitForOutcome(outcome, verdict) {
    switch (outcome) {
        case "CLEAN_RESULT":
        case "VERIFY_DIRTY":
            return verdict === "DONE" ? [0] : [0, 6];
        case "VERIFY_FAILED": return [5];
        case "FINAL_ARTIFACT_MISSING": return [4];
        case "MODEL_PROTOCOL_ERROR":
        case "TOKEN_BUDGET_EXCEEDED":
        case "FAILED": return [1];
        case "IDLE_TIMEOUT":
        case "MAX_RUNTIME": return [124];
        case "INTERRUPTED": return [130];
        case "SANDBOX_NOT_APPLIED":
        case "UNRESTRICTED_AGENT": return [3];
        case "REFUSED": return [2];
        default: return [];
    }
}
function expectedLegacyStatus(outcome) {
    if (outcome === "CLEAN_RESULT" || outcome === "VERIFY_DIRTY")
        return "completed";
    if (outcome === "FINAL_ARTIFACT_MISSING")
        return "completed_missing_final_artifact";
    if (outcome === "IDLE_TIMEOUT" || outcome === "MAX_RUNTIME")
        return "timed_out_unknown";
    return "failed";
}
export function validateWorkerResultV2(raw) {
    if (!isPlainRecord(raw))
        return { ok: false, reason: "result is not a JSON object" };
    for (const field of REQUIRED_V2_FIELDS) {
        if (!Object.hasOwn(raw, field))
            return { ok: false, reason: `missing required v2 field '${field}'` };
    }
    if (raw.schema_version !== 2)
        return { ok: false, reason: "schema_version !== 2" };
    if (raw.role !== "worker")
        return { ok: false, reason: "role !== 'worker'" };
    if (!isAbsCleanPath(raw.target))
        return { ok: false, reason: "invalid target" };
    if (typeof raw.outcome !== "string" || !FINALIZED_WORKER_OUTCOMES.has(raw.outcome)) {
        return { ok: false, reason: `invalid finalized worker outcome '${String(raw.outcome)}'` };
    }
    const outcome = raw.outcome;
    if (raw.execution !== executionOf(outcome)) {
        return { ok: false, reason: `execution '${String(raw.execution)}' does not match outcome '${outcome}'` };
    }
    if (typeof raw.sweep_ok !== "boolean")
        return { ok: false, reason: "sweep_ok is not a boolean" };
    const sweepOk = raw.sweep_ok;
    if (!Array.isArray(raw.survivors) || !raw.survivors.every((s) => typeof s === "number" && Number.isInteger(s) && s > 0)) {
        return { ok: false, reason: "survivors must be an array of positive integers" };
    }
    if (sweepOk ? raw.survivors.length !== 0 : raw.survivors.length === 0) {
        return { ok: false, reason: "sweep_ok contradicts survivors" };
    }
    if ((outcome === "CLEAN_RESULT" || outcome === "VERIFY_DIRTY" || outcome === "VERIFY_FAILED" || outcome === "FINAL_ARTIFACT_MISSING") && !sweepOk) {
        return { ok: false, reason: `outcome '${outcome}' requires sweep_ok === true` };
    }
    const rawVerdict = raw.verdict;
    let verdict;
    if (rawVerdict === null) {
        verdict = null;
    }
    else if (typeof rawVerdict === "string" && WORKER_VERDICTS.has(rawVerdict)) {
        if (outcome !== "CLEAN_RESULT" && outcome !== "VERIFY_DIRTY" && outcome !== "VERIFY_FAILED") {
            return { ok: false, reason: `outcome '${outcome}' must have verdict === null` };
        }
        verdict = rawVerdict;
    }
    else {
        return { ok: false, reason: "invalid verdict" };
    }
    const allowedExits = expectedExitForOutcome(outcome, verdict);
    if (typeof raw.exit !== "number" || !Number.isInteger(raw.exit) || !allowedExits.includes(raw.exit)) {
        return { ok: false, reason: `exit '${String(raw.exit)}' does not match outcome '${outcome}' and verdict '${String(verdict)}'` };
    }
    if (raw.status !== expectedLegacyStatus(outcome)) {
        return { ok: false, reason: `status '${String(raw.status)}' does not match outcome '${outcome}'` };
    }
    if (!Array.isArray(raw.errors) || !raw.errors.every((e) => typeof e === "string")) {
        return { ok: false, reason: "errors must be a string array" };
    }
    const errors = raw.errors;
    const verify = raw.verify;
    if (verify !== null) {
        if (!isPlainRecord(verify)
            || typeof verify.command !== "string" || verify.command === ""
            || typeof verify.exit !== "number" || !Number.isInteger(verify.exit) || verify.exit < 0 || verify.exit > 255
            || !isAbsCleanPath(verify.log) || basename(verify.log) !== "worker.verify") {
            return { ok: false, reason: "malformed verify object" };
        }
        if (Object.hasOwn(verify, "timed_out") && verify.timed_out !== undefined) {
            if (verify.timed_out !== true || verify.exit !== 124) {
                return { ok: false, reason: "verify.timed_out requires exit === 124" };
            }
        }
    }
    const vc = raw.verify_changes;
    if (vc !== null) {
        if (!isPlainRecord(vc))
            return { ok: false, reason: "malformed verify_changes object" };
        if (vc.state === "ok") {
            if (Object.hasOwn(vc, "error") && vc.error !== undefined) {
                return { ok: false, reason: "verify_changes must not include error when state==='ok'" };
            }
            if (typeof vc.dirty !== "boolean")
                return { ok: false, reason: "verify_changes.dirty must be boolean when state==='ok'" };
            if (!isUniquePathList(vc.paths)) {
                return { ok: false, reason: "verify_changes.paths must be a unique array of non-empty strings" };
            }
            let ignoredSet = null;
            if (Object.hasOwn(vc, "ignored") && vc.ignored !== undefined) {
                if (!isUniquePathList(vc.ignored)) {
                    return { ok: false, reason: "verify_changes.ignored must be a unique array of non-empty strings" };
                }
                ignoredSet = new Set(vc.ignored);
            }
            if (ignoredSet !== null && vc.paths.some((p) => ignoredSet.has(p))) {
                return { ok: false, reason: "verify_changes.paths must be disjoint from ignored" };
            }
            if (vc.dirty === false && (vc.paths.length !== 0 || vc.diff_path !== undefined)) {
                return { ok: false, reason: "clean verify_changes must have empty paths and no diff_path" };
            }
            if (vc.dirty === true) {
                if (vc.paths.length === 0 || !isAbsCleanPath(vc.diff_path) || basename(vc.diff_path) !== "verify.patch") {
                    return { ok: false, reason: "dirty verify_changes must have non-empty paths and clean absolute verify.patch diff_path" };
                }
                if (typeof raw.patch !== "string" || dirname(vc.diff_path) !== dirname(raw.patch) || resolve(vc.diff_path) === resolve(raw.patch)) {
                    return { ok: false, reason: "verify_changes.diff_path must be verify.patch alongside change.patch" };
                }
            }
        }
        else if (vc.state === "failed") {
            if (vc.dirty !== null || typeof vc.error !== "string" || vc.error === "") {
                return { ok: false, reason: "failed verify_changes must have dirty===null and non-empty error" };
            }
            if ((Object.hasOwn(vc, "paths") && vc.paths !== undefined)
                || (Object.hasOwn(vc, "diff_path") && vc.diff_path !== undefined)
                || (Object.hasOwn(vc, "ignored") && vc.ignored !== undefined)) {
                return { ok: false, reason: "failed verify_changes must not include paths, diff_path, or ignored" };
            }
            if (!errors.includes(`verify_changes failed: ${vc.error}`)) {
                return { ok: false, reason: "failed verify_changes requires matching entry in errors" };
            }
        }
        else {
            return { ok: false, reason: "verify_changes.state must be 'ok' or 'failed'" };
        }
    }
    const vObj = isPlainRecord(verify) ? verify : null;
    const vcObj = isPlainRecord(vc) ? vc : null;
    const hasCapture = isUniquePathList(raw.changed_files)
        && isAbsCleanPath(raw.patch) && basename(raw.patch) === "change.patch"
        && typeof raw.patch_sha256 === "string" && SHA256_RE.test(raw.patch_sha256)
        && typeof raw.base_tree === "string" && GIT_OID_RE.test(raw.base_tree)
        && typeof raw.work_tree === "string" && GIT_OID_RE.test(raw.work_tree);
    const noCapture = raw.changed_files === null
        && raw.patch === null
        && raw.patch_sha256 === null
        && raw.base_tree === null
        && raw.work_tree === null;
    if (!hasCapture && !noCapture) {
        return { ok: false, reason: "capture metadata must be either all valid or all null" };
    }
    if (vObj !== null && !hasCapture) {
        return { ok: false, reason: "verify requires valid capture metadata" };
    }
    if (vc !== null && ((!sweepOk && vcObj?.state !== "failed") || vObj === null || vObj.exit !== 0 || vObj.timed_out === true || !hasCapture)) {
        return { ok: false, reason: "verify_changes requires verify.exit=0, non-timeout, valid capture metadata and a successful sweep for state=ok" };
    }
    if (outcome === "CLEAN_RESULT") {
        if (!hasCapture)
            return { ok: false, reason: "CLEAN_RESULT requires capture metadata" };
        if (errors.length !== 0)
            return { ok: false, reason: "CLEAN_RESULT must have empty errors" };
        const cleanVerify = (verify === null && vc === null)
            || (vObj !== null && vObj.exit === 0 && vObj.timed_out !== true && vcObj !== null && vcObj.state === "ok" && vcObj.dirty === false);
        if (!cleanVerify)
            return { ok: false, reason: "CLEAN_RESULT has inconsistent verify/verify_changes" };
    }
    else if (outcome === "VERIFY_DIRTY") {
        if (!hasCapture)
            return { ok: false, reason: "VERIFY_DIRTY requires capture metadata" };
        if (errors.length !== 0)
            return { ok: false, reason: "VERIFY_DIRTY must have empty errors" };
        const dirtyVerify = vObj !== null && vObj.exit === 0 && vObj.timed_out !== true && vcObj !== null && vcObj.state === "ok" && vcObj.dirty === true;
        if (!dirtyVerify)
            return { ok: false, reason: "VERIFY_DIRTY has inconsistent verify/verify_changes" };
    }
    else if (outcome === "VERIFY_FAILED") {
        if (!hasCapture)
            return { ok: false, reason: "VERIFY_FAILED requires capture metadata" };
        if (vObj === null || vObj.exit === 0 || vObj.timed_out === true || vc !== null) {
            return { ok: false, reason: "VERIFY_FAILED requires non-zero non-timeout verify and verify_changes===null" };
        }
    }
    else if (outcome === "FINAL_ARTIFACT_MISSING") {
        if (!hasCapture)
            return { ok: false, reason: "FINAL_ARTIFACT_MISSING requires capture metadata" };
        const okVerify = (verify === null && vc === null)
            || (vObj !== null && vObj.exit === 0 && vObj.timed_out !== true && vcObj !== null && vcObj.state === "ok");
        if (!okVerify)
            return { ok: false, reason: "FINAL_ARTIFACT_MISSING has inconsistent verify/verify_changes" };
    }
    else if (outcome === "FAILED") {
        if (sweepOk && vObj !== null && !(vObj.exit === 0 && vObj.timed_out !== true && vcObj !== null && vcObj.state === "failed")) {
            return { ok: false, reason: "FAILED with sweep_ok=true and verify requires verify.exit=0 and verify_changes.state==='failed'" };
        }
    }
    else if (outcome === "MAX_RUNTIME") {
        if (vcObj !== null && vcObj.state === "ok") {
            return { ok: false, reason: "MAX_RUNTIME cannot have verify_changes.state==='ok'" };
        }
        if (sweepOk && vObj !== null && vObj.exit === 0 && vObj.timed_out !== true && vc === null) {
            return { ok: false, reason: "MAX_RUNTIME with sweep_ok=true and verify.exit=0 requires non-null verify_changes" };
        }
    }
    else if (outcome === "INTERRUPTED") {
        if (vcObj !== null && vcObj.state === "ok") {
            return { ok: false, reason: "INTERRUPTED cannot have verify_changes.state==='ok'" };
        }
    }
    else if (outcome === "IDLE_TIMEOUT" || outcome === "UNRESTRICTED_AGENT" || outcome === "MODEL_PROTOCOL_ERROR" || outcome === "TOKEN_BUDGET_EXCEEDED") {
        if (verify !== null || vc !== null) {
            return { ok: false, reason: `outcome '${outcome}' cannot have verify or verify_changes` };
        }
    }
    else if (outcome === "SANDBOX_NOT_APPLIED") {
        if (vc !== null || (vObj !== null && vObj.exit === 0)) {
            return { ok: false, reason: "SANDBOX_NOT_APPLIED cannot have verify_changes or exit=0 verify" };
        }
    }
    else if (outcome === "REFUSED") {
        if (!noCapture || verify !== null || vc !== null) {
            return { ok: false, reason: "REFUSED cannot have capture metadata, verify, or verify_changes" };
        }
    }
    return { ok: true, record: raw, target: raw.target, outcome, verdict, sweepOk };
}
const NON_WORKER_ROLES = new Set(["explorer", "reviewer", "critic", "direct"]);
const FINALIZED_NON_WORKER_OUTCOMES = new Set([
    "CLEAN_RESULT", "FINAL_ARTIFACT_MISSING", "MODEL_PROTOCOL_ERROR",
    "TOKEN_BUDGET_EXCEEDED", "FAILED", "IDLE_TIMEOUT", "MAX_RUNTIME",
    "INTERRUPTED", "SANDBOX_NOT_APPLIED", "UNRESTRICTED_AGENT", "REFUSED",
]);
const REQUIRED_NON_WORKER_V2_FIELDS = [
    "schema_version", "role", "outcome", "execution", "verdict", "exit", "status",
    "sweep_ok", "survivors", "verify", "verify_changes", "changed_files", "patch",
    "patch_sha256", "errors",
];
const CRITIC_VERDICTS = new Set(["PASS", "FIX_NEEDED"]);
export function validateNonWorkerResultV2(raw) {
    if (!isPlainRecord(raw))
        return { ok: false, reason: "result is not a JSON object" };
    for (const field of REQUIRED_NON_WORKER_V2_FIELDS) {
        if (!Object.hasOwn(raw, field))
            return { ok: false, reason: `missing required v2 field '${field}'` };
    }
    if (raw.schema_version !== 2)
        return { ok: false, reason: "schema_version !== 2" };
    if (typeof raw.role !== "string" || !NON_WORKER_ROLES.has(raw.role)) {
        return { ok: false, reason: `invalid non-worker role '${String(raw.role)}'` };
    }
    const role = raw.role;
    if (typeof raw.outcome !== "string" || !FINALIZED_NON_WORKER_OUTCOMES.has(raw.outcome)) {
        return { ok: false, reason: `invalid finalized non-worker outcome '${String(raw.outcome)}'` };
    }
    const outcome = raw.outcome;
    if (raw.execution !== executionOf(outcome)) {
        return { ok: false, reason: `execution '${String(raw.execution)}' does not match outcome '${outcome}'` };
    }
    if (typeof raw.sweep_ok !== "boolean")
        return { ok: false, reason: "sweep_ok is not a boolean" };
    const sweepOk = raw.sweep_ok;
    if (!Array.isArray(raw.survivors) || !raw.survivors.every((s) => typeof s === "number" && Number.isInteger(s) && s > 0)) {
        return { ok: false, reason: "survivors must be an array of positive integers" };
    }
    if (sweepOk ? raw.survivors.length !== 0 : raw.survivors.length === 0) {
        return { ok: false, reason: "sweep_ok contradicts survivors" };
    }
    if ((outcome === "CLEAN_RESULT" || outcome === "FINAL_ARTIFACT_MISSING") && !sweepOk) {
        return { ok: false, reason: `outcome '${outcome}' requires sweep_ok === true` };
    }
    const rawVerdict = raw.verdict;
    let verdict;
    if (rawVerdict === null) {
        verdict = null;
    }
    else if (role === "critic" && outcome === "CLEAN_RESULT" && typeof rawVerdict === "string" && CRITIC_VERDICTS.has(rawVerdict)) {
        verdict = rawVerdict;
    }
    else {
        return { ok: false, reason: "invalid verdict" };
    }
    const allowedExits = outcome === "CLEAN_RESULT"
        ? (role === "critic" && verdict === "FIX_NEEDED" ? [0, 6] : [0])
        : expectedExitForOutcome(outcome, null);
    if (typeof raw.exit !== "number" || !Number.isInteger(raw.exit) || !allowedExits.includes(raw.exit)) {
        return { ok: false, reason: `exit '${String(raw.exit)}' does not match role '${role}', outcome '${outcome}', verdict '${String(verdict)}'` };
    }
    if (raw.status !== expectedLegacyStatus(outcome)) {
        return { ok: false, reason: `status '${String(raw.status)}' does not match outcome '${outcome}'` };
    }
    if (!Array.isArray(raw.errors) || !raw.errors.every((e) => typeof e === "string")) {
        return { ok: false, reason: "errors must be a string array" };
    }
    if (outcome === "CLEAN_RESULT" && raw.errors.length !== 0) {
        return { ok: false, reason: "CLEAN_RESULT must have empty errors" };
    }
    if (raw.changed_files !== null || raw.patch !== null || raw.patch_sha256 !== null || raw.verify !== null || raw.verify_changes !== null) {
        return { ok: false, reason: "non-worker result must not have capture or verify metadata" };
    }
    if (Object.hasOwn(raw, "target") && raw.target !== undefined && raw.target !== null) {
        return { ok: false, reason: "non-worker result must not have target" };
    }
    return { ok: true, record: raw, role, outcome, verdict, sweepOk };
}
