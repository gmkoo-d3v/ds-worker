import { MAX_PID, isPidAliveStrict as isPidAlive } from "../platform/process-probe.mjs";
import { readProcessInfo as readPlatformInfo } from "../platform/process-info.mjs";
import { classifyDetachedRunPsArgs, matchesDetachedRunArgs } from "./detach-process-parse.mjs";
export { isPidAlive };
export function classifyDetachedProcess(proc, run, expectedScriptPath) {
    return proc.kind === "tokens"
        ? (matchesDetachedRunArgs(proc.tokens, run, expectedScriptPath) ? "match" : "mismatch")
        : classifyDetachedRunPsArgs(proc.args, run, proc.comm, expectedScriptPath);
}
class ProcessIdentityReader {
    readProcessInfo;
    constructor(reader) {
        this.readProcessInfo = reader.readProcessInfo;
    }
    verify(meta, env) {
        const pid = meta.pid;
        if (!Number.isSafeInteger(pid) || pid <= 1 || pid > MAX_PID)
            return "mismatch";
        if (pid === process.pid)
            return "mismatch";
        if (!isPidAlive(pid))
            return "dead";
        const proc = this.readProcessInfo(pid, env);
        if (proc.ok) {
            return classifyDetachedProcess(proc, meta.run, meta.script_path ?? undefined);
        }
        if (proc.missing) {
            return "dead";
        }
        return "unverified";
    }
}
const identity = new ProcessIdentityReader({ readProcessInfo: readPlatformInfo });
export function readProcessInfo(pid, env = process.env, timeoutMs) {
    return identity.readProcessInfo(pid, env, timeoutMs);
}
export function verifyDetachedProcessIdentity(_stateDir, _runDir, meta, env = process.env) {
    return identity.verify(meta, env);
}
