import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { writeLifecycle } from "../apply/apply.mjs";
import { canonicalPath, overlapsPi } from "../config/config.mjs";
import { SAFE_ENV_NAME_RE, writeDetachedMetaAtomic } from "./detach-meta.mjs";
import { isSafeRunId } from "./detach-process.mjs";
import { IS_WIN32, absent, foldPath } from "../platform/io.mjs";
import { runStamp, stateChild } from "../workspace/isolated-copy.mjs";
export class DetachRefusalError extends Error {
    code;
    constructor(message, code = 2) {
        super(message);
        this.name = "DetachRefusalError";
        this.code = code;
    }
}
class DetachedRunStore {
    stateDir;
    constructor(stateDir) {
        this.stateDir = stateDir;
    }
    resolve(arg, cwd) {
        if (arg === "")
            throw new DetachRefusalError("no run given", 2);
        if (arg.includes("\0"))
            throw new DetachRefusalError("invalid run identifier", 2);
        if (arg.split(IS_WIN32 ? /[\\/]/ : "/").some((seg) => seg === "..")) {
            throw new DetachRefusalError(`run '${arg}' must not contain '..'`, 2);
        }
        if (overlapsPi(arg, cwd)) {
            throw new DetachRefusalError(`run '${arg}' overlaps ~/.pi`, 2);
        }
        let runsDir;
        try {
            runsDir = stateChild(this.stateDir, "runs");
        }
        catch (error) {
            throw new DetachRefusalError(error instanceof Error ? error.message : String(error), 2);
        }
        if (overlapsPi(runsDir, cwd)) {
            throw new DetachRefusalError(`${runsDir} overlaps ~/.pi`, 2);
        }
        let realRuns;
        try {
            const st = lstatSync(runsDir);
            if (st.isSymbolicLink() || !st.isDirectory()) {
                throw new DetachRefusalError(`${runsDir} is not a real directory`, 2);
            }
            realRuns = realpathSync.native(runsDir);
        }
        catch (error) {
            if (error instanceof DetachRefusalError)
                throw error;
            throw new DetachRefusalError(`no run '${arg}'`, 2);
        }
        let given;
        const isPathArg = arg.includes("/") || (IS_WIN32 && (arg.includes("\\") || isAbsolute(arg)));
        if (!isPathArg) {
            if (!isSafeRunId(arg)) {
                throw new DetachRefusalError(`invalid run identifier '${arg}'`, 2);
            }
            given = join(realRuns, arg);
        }
        else {
            given = resolve(cwd, arg);
            if (overlapsPi(given, cwd)) {
                throw new DetachRefusalError(`run '${arg}' overlaps ~/.pi`, 2);
            }
            const candCan = canonicalPath(given, cwd);
            if (overlapsPi(candCan, cwd) || foldPath(dirname(candCan)) !== foldPath(realRuns)) {
                throw new DetachRefusalError(`${arg} is not a run folder inside ${runsDir}`, 2);
            }
        }
        let lst;
        try {
            lst = lstatSync(given);
        }
        catch (error) {
            if (absent(error))
                throw new DetachRefusalError(`no run '${arg}'`, 2);
            throw new DetachRefusalError(`cannot access run '${arg}': ${error instanceof Error ? error.message : String(error)}`, 2);
        }
        if (lst.isSymbolicLink()) {
            throw new DetachRefusalError(`run '${arg}' must not be a symlink`, 2);
        }
        if (!lst.isDirectory()) {
            throw new DetachRefusalError(`${arg} is not a run directory`, 2);
        }
        let real;
        try {
            real = realpathSync.native(given);
        }
        catch {
            throw new DetachRefusalError(`no run '${arg}'`, 2);
        }
        if (overlapsPi(real, cwd)) {
            throw new DetachRefusalError(`run '${arg}' overlaps ~/.pi`, 2);
        }
        if (foldPath(dirname(real)) !== foldPath(realRuns) || foldPath(real) === foldPath(realRuns)) {
            throw new DetachRefusalError(`${arg} escapes ${runsDir}`, 2);
        }
        const run = basename(real);
        if (!isSafeRunId(run)) {
            throw new DetachRefusalError(`invalid run directory name '${run}'`, 2);
        }
        return { run, runDir: real };
    }
    allocate(role, opts) {
        let runsDir;
        try {
            runsDir = stateChild(this.stateDir, "runs", true);
        }
        catch (error) {
            throw new DetachRefusalError(error instanceof Error ? error.message : String(error), 2);
        }
        const realRuns = realpathSync.native(runsDir);
        if (overlapsPi(realRuns)) {
            throw new DetachRefusalError(`${realRuns} overlaps ~/.pi`, 2);
        }
        const baseName = `${runStamp()}-${role}`;
        for (let attempt = 0; attempt < 8; attempt += 1) {
            const run = attempt === 0 ? baseName : `${baseName}-${randomBytes(3).toString("hex")}`;
            if (!isSafeRunId(run)) {
                throw new DetachRefusalError(`invalid run id '${run}'`, 2);
            }
            const runDir = join(realRuns, run);
            if (overlapsPi(runDir)) {
                throw new DetachRefusalError(`${runDir} overlaps ~/.pi`, 2);
            }
            try {
                mkdirSync(runDir, { mode: 0o700 });
            }
            catch (error) {
                if (error.code === "EEXIST")
                    continue;
                throw error;
            }
            if (IS_WIN32) {
                const st = lstatSync(runDir);
                if (st.isSymbolicLink() || !st.isDirectory()) {
                    throw new DetachRefusalError(`${runDir} is not a real directory`, 2);
                }
            }
            else {
                const fd = openSync(runDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
                try {
                    fchmodSync(fd, 0o700);
                }
                finally {
                    closeSync(fd);
                }
            }
            writeLifecycle(runDir, "active");
            writeDetachedMetaAtomic(runDir, {
                schema_version: 1,
                run,
                role,
                pid: 0,
                started_at: new Date().toISOString(),
                state: "starting",
                dir: opts?.dir ?? "",
                fail_on_verdict: opts?.failOnVerdict ?? false,
                json_mode: opts?.jsonMode ?? false,
                result_path: join(runDir, "result.json"),
                stdout_log: join(runDir, "detached.stdout.log"),
                stderr_log: join(runDir, "detached.stderr.log"),
                ...(opts?.scriptPath !== undefined && opts.scriptPath !== "" ? { script_path: opts.scriptPath } : {}),
                ...(opts?.apiKeyEnv !== undefined && SAFE_ENV_NAME_RE.test(opts.apiKeyEnv) ? { api_key_env: opts.apiKeyEnv } : {}),
                ...(typeof opts?.blockProjectSecrets === "boolean" ? { block_project_secrets: opts.blockProjectSecrets } : {}),
            });
            return { run, runDir };
        }
        throw new DetachRefusalError("could not allocate a unique run directory", 2);
    }
}
export function resolveDetachedRunDir(stateDir, arg, cwd) {
    return new DetachedRunStore(stateDir).resolve(arg, cwd);
}
export function allocateDetachedRunDir(stateDir, role, opts) {
    return new DetachedRunStore(stateDir).allocate(role, opts);
}
