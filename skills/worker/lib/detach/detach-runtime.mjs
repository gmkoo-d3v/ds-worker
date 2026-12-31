import { join } from "node:path";
import { inspectLock, readJsonResultFile } from "../apply/apply.mjs";
import { parseDetachedRoleFromRunId, readDetachedMeta } from "./detach-meta.mjs";
import { RESULT_MAX_BYTES, isValidDetachedResultV2 } from "./detach-result-format.mjs";
import { finalizeLifecycleUnderLock, readOrPromoteFinalizedResultDetailed, } from "./detach-result-lifecycle.mjs";
import { IS_WIN32 } from "../platform/io.mjs";
import { killProcessTreeWin32 } from "../platform/process-sweep.mjs";
export const MAX_PID = 2_147_483_647;
export function signalDetachedProcess(pid, sig) {
    if (IS_WIN32) {
        if (sig === "SIGTERM" || sig === "SIGKILL") {
            killProcessTreeWin32(pid);
            return;
        }
        try {
            process.kill(pid, sig);
        }
        catch (error) {
            if (error.code !== "ESRCH")
                throw error;
        }
        return;
    }
    try {
        process.kill(-pid, sig);
        return;
    }
    catch (error) {
        const code = error.code;
        if (code !== "ESRCH" && code !== "EPERM") {
            throw error;
        }
    }
    try {
        process.kill(pid, sig);
    }
    catch (error) {
        const code = error.code;
        if (code !== "ESRCH") {
            throw error;
        }
    }
}
export function hasLiveRunLock(stateDir, runDir, env) {
    const lockInfo = inspectLock(stateDir, runDir, env);
    return lockInfo.held && lockInfo.alive && (lockInfo.kind === "worker" || lockInfo.kind === "reader");
}
export function createRunResultReader(stateDir, runDir, run, env, resultPath) {
    return (allowUnfinalizedDead) => {
        if (hasLiveRunLock(stateDir, runDir, env)) {
            const direct = readJsonResultFile(resultPath ?? join(runDir, "result.json"), RESULT_MAX_BYTES, run, true);
            if (direct.readError !== undefined)
                return { status: "publish_error", error: direct.readError };
            if (direct.exists && direct.result === null)
                return { status: "publish_error", error: "result.json is invalid or mismatched" };
            if (direct.result === null)
                return { status: "absent" };
            const expectedRole = readDetachedMeta(runDir)?.role ?? parseDetachedRoleFromRunId(run);
            if (!isValidDetachedResultV2(direct.result.data, run, expectedRole))
                return { status: "publish_error", error: "result.json failed schema validation" };
            return { status: "ok", result: direct.result };
        }
        return readOrPromoteFinalizedResultDetailed(runDir, run, allowUnfinalizedDead);
    };
}
export function finalizeDeadActiveLifecycle(runDir) {
    try {
        finalizeLifecycleUnderLock(runDir, false, "crashed");
    }
    catch { }
}
