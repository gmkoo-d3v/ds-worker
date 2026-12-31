import { ignoreEpipe } from "./platform/guards.mjs";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeLifecycle } from "./apply/apply.mjs";
import { buildRedactor, canonicalPath, collectSecretValues, configPath, overlapsPi, pathsOverlap, readConfigSnapshot, resolveStateDirFromSnapshot, sandboxPolicy, } from "./config/config.mjs";
import { DetachRefusalError, STAGED_RESULT_FILENAME, allocateDetachedRunDir, readDetachedMetaDetailed, resolveDetachedRunDir, spawnDetachedRun, } from "./detach/detach.mjs";
import { IS_WIN32, hasWin32Stream, callerDir, headLines, insideFolder, settle, tailLines } from "./platform/io.mjs";
import { stateChild, writerRefusal } from "./workspace/isolated-copy.mjs";
import { executionOf } from "./outcome/outcome.mjs";
import { runConnect } from "./connect/connect.mjs";
import { runMcp } from "./mcp/mcp.mjs";
import { runSetup } from "./setup/setup.mjs";
import { runUi } from "./ui/ui.mjs";
import { Refusal, isOptionLikeValue, parseArgs, buildDetachedChildArgs } from "./cli/ds-worker-cli.mjs";
import { safeJson, recordDetachedFailure } from "./cli/ds-worker-result.mjs";
import { stripDataVolumePrefix, isSameOrInsidePath, hasGitSegment, isInsidePi, collectCliFileDeniedRoots, validateRunInputs, checkStatePolicy, } from "./cli/ds-worker-validate.mjs";
import { applyCmd, gcCmd, statusCmd, waitCmd, cancelCmd } from "./cli/ds-worker-subcommands.mjs";
import { runWorkerV3 } from "./cli/ds-worker-worker.mjs";
import { runReaderV3 } from "./cli/ds-worker-reader.mjs";
const PROCESS_START_MS = performance.now();
const DS_WORKER_ENTRY = fileURLToPath(import.meta.url);
class WorkerCliSession {
    activeRedact = buildRedactor([]);
    lifecycle = { run: "", started: false };
    cancel = new AbortController();
    outputJson = false;
    activeDetachedContext = null;
    onRedact = (redact) => { this.activeRedact = redact; };
    onSignal = () => this.cancel.abort();
    commands = new Map([
        ["setup", async (args) => { process.exitCode = await runSetup(args); }],
        ["connect", async (args) => { process.exitCode = await runConnect(args); }],
        ["ui", async (args) => { process.exitCode = await runUi(args); }],
        ["mcp", async (args) => { process.exitCode = await runMcp(args, { cwd: callerDir() }); }],
        ["apply", args => applyCmd(args, this.onRedact)],
        ["gc", args => gcCmd(args, this.onRedact)],
        ["status", args => statusCmd(args, this.onRedact)],
        ["wait", args => waitCmd(args, this.onRedact)],
        ["cancel", args => cancelCmd(args, this.onRedact)],
    ]);
    async main() {
        const valueFlags = new Set([
            "--file", "--model", "--endpoint", "--api-key-env", "--effort", "--wire",
            "--max-runtime", "--dir", "--variant", "--idle-timeout", "--verify", "--progress-interval", "--older-than",
            "--internal-detached-run", "--timeout", "--poll-ms", "--config",
        ]);
        const rawArgv = process.argv.slice(2);
        for (let i = 0; i < rawArgv.length; i += 1) {
            const a = rawArgv[i] ?? "";
            if (a === "--")
                break;
            if (a === "--json")
                this.outputJson = true;
            else if (valueFlags.has(a)) {
                const next = rawArgv[i + 1] ?? "";
                if (i + 1 < rawArgv.length && next !== "" && !isOptionLikeValue(next))
                    i += 1;
            }
        }
        const command = this.commands.get(process.argv[2] ?? "");
        if (command)
            return command(process.argv.slice(3));
        process.on("SIGINT", this.onSignal);
        process.on("SIGTERM", this.onSignal);
        process.on("SIGHUP", this.onSignal);
        delete process.env.CDPATH;
        const base = callerDir();
        if (overlapsPi(configPath, base))
            throw new Refusal(`DS_CONFIG (${configPath}) overlaps ~/.pi`);
        if (process.env.DS_STATE_DIR && overlapsPi(process.env.DS_STATE_DIR, base))
            throw new Refusal(`DS_STATE_DIR (${process.env.DS_STATE_DIR}) overlaps ~/.pi`);
        const snapshot = readConfigSnapshot(configPath);
        this.activeRedact = buildRedactor(collectSecretValues(snapshot, process.env));
        const options = await parseArgs(process.argv.slice(2), snapshot, this.lifecycle, this.cancel.signal, PROCESS_START_MS, (value) => {
            this.outputJson = value;
        });
        const rawState = resolveStateDirFromSnapshot(snapshot, process.env);
        if (overlapsPi(rawState, base))
            throw new Refusal(`DS_STATE_DIR (${rawState}) overlaps ~/.pi`);
        const stateDir = resolve(base, rawState);
        if (overlapsPi(stateDir, base))
            throw new Refusal(`DS_STATE_DIR (${stateDir}) overlaps ~/.pi`);
        const policy = sandboxPolicy(stateDir, snapshot);
        for (const warning of policy.warnings)
            process.stderr.write(`ds-worker: warning: ${this.activeRedact(warning)}\n`);
        checkStatePolicy(stateDir, policy, this.activeRedact);
        const isDirectNoFiles = options.role === "direct" && options.files.length === 0;
        if (isDirectNoFiles
            ? (isInsidePi(options.dir, base) || isInsidePi(options.realDir, base))
            : (overlapsPi(options.dir, base) || overlapsPi(options.realDir, base))) {
            const where = options.role === "direct" ? "the current folder" : `--dir ${options.dir}`;
            throw new Refusal(`${where} overlaps ~/.pi`);
        }
        if (!isDirectNoFiles && (writerRefusal(options.dir) || writerRefusal(options.realDir))) {
            const where = options.role === "direct" ? "the current folder" : `--dir ${options.dir}`;
            throw new Refusal(`${where} is the home folder or above it`);
        }
        const fileDeniedRoots = collectCliFileDeniedRoots(stateDir, base);
        for (const file of options.files) {
            let realFile = file;
            try {
                realFile = realpathSync.native(file);
            }
            catch { }
            const fileCan = canonicalPath(file, base);
            const realCan = canonicalPath(realFile, base);
            const fileCandidates = [
                file,
                realFile,
                fileCan,
                realCan,
                stripDataVolumePrefix(fileCan),
                stripDataVolumePrefix(realCan),
            ];
            if (fileCandidates.some(hasWin32Stream))
                throw new Refusal("--file must not contain a Windows stream");
            if (fileCandidates.some((c) => hasGitSegment(c, { normalizeWin32: IS_WIN32 }))) {
                throw new Refusal(`--file ${file} must not be inside a .git directory`);
            }
            if (fileCandidates.some((c) => overlapsPi(c, base)))
                throw new Refusal(`--file ${file} overlaps ~/.pi`);
            for (const denied of fileDeniedRoots) {
                if (fileCandidates.some((c) => pathsOverlap(c, denied))) {
                    throw new Refusal(`--file ${file} overlaps protected path (${denied})`);
                }
            }
        }
        const dirCan = canonicalPath(options.realDir, base);
        const stateCan = canonicalPath(stateDir, base);
        if (insideFolder(options.realDir, stateDir) || isSameOrInsidePath(dirCan, stateCan)) {
            const where = options.role === "direct" ? "the current folder" : `--dir ${options.dir}`;
            throw new Refusal(`${where} is inside DS_STATE_DIR (${stateDir}): its files may come from a worker. Read a run's patch instead`);
        }
        const rawDirCan = canonicalPath(options.dir, base);
        const dirCandidates = [
            options.dir,
            options.realDir,
            dirCan,
            rawDirCan,
            stripDataVolumePrefix(options.dir),
            stripDataVolumePrefix(options.realDir),
            stripDataVolumePrefix(dirCan),
            stripDataVolumePrefix(rawDirCan),
        ];
        for (const denied of fileDeniedRoots) {
            const overlapsProtected = isDirectNoFiles
                ? dirCandidates.some((c) => isSameOrInsidePath(c, denied))
                : dirCandidates.some((c) => pathsOverlap(c, denied));
            if (overlapsProtected) {
                const where = options.role === "direct" ? "the current folder" : `--dir ${options.dir}`;
                throw new Refusal(`${where} overlaps protected path (${denied})`);
            }
        }
        let detachedRunDir = null;
        let expectedBlockProjectSecrets;
        if (options.internalDetachedRun !== null) {
            const resolvedDetached = resolveDetachedRunDir(stateDir, options.internalDetachedRun, base);
            if (existsSync(join(resolvedDetached.runDir, "result.json"))
                || existsSync(join(resolvedDetached.runDir, STAGED_RESULT_FILENAME))
                || existsSync(join(resolvedDetached.runDir, "work"))) {
                throw new Refusal(`detached run directory '${resolvedDetached.run}' is already populated`, 2);
            }
            detachedRunDir = resolvedDetached.runDir;
            this.activeDetachedContext = {
                runDir: detachedRunDir,
                run: resolvedDetached.run,
                role: options.role,
                dir: options.dir,
                failOnVerdict: options.failOnVerdict,
                jsonMode: options.json,
            };
            const metaRes = readDetachedMetaDetailed(detachedRunDir, resolvedDetached.run);
            if (metaRes.status !== "ok") {
                const detail = metaRes.status === "absent" ? "detached.json is missing" : metaRes.error;
                throw new Refusal(`detached run metadata validation failed (${metaRes.status}): ${detail}`, 2);
            }
            if (typeof metaRes.meta.block_project_secrets === "boolean") {
                expectedBlockProjectSecrets = metaRes.meta.block_project_secrets;
            }
            writeLifecycle(detachedRunDir, "active");
        }
        const validated = validateRunInputs(options, stateDir, snapshot, policy, this.activeRedact, this.onRedact, expectedBlockProjectSecrets);
        mkdirSync(stateDir, { recursive: true, mode: 0o700 });
        if (options.detach) {
            const apiKeyEnvMeta = options.apiKeyEnv || validated.resolved.apiKeyEnv || undefined;
            const { run, runDir } = allocateDetachedRunDir(stateDir, options.role, {
                dir: options.dir,
                failOnVerdict: options.failOnVerdict,
                jsonMode: options.json,
                scriptPath: DS_WORKER_ENTRY,
                apiKeyEnv: apiKeyEnvMeta,
                blockProjectSecrets: validated.blockProjectSecrets,
            });
            const safeArgs = buildDetachedChildArgs(options, run);
            const meta = await spawnDetachedRun({
                entryScript: DS_WORKER_ENTRY,
                safeArgs,
                prompt: options.prompt,
                run,
                runDir,
                role: options.role,
                dir: options.dir,
                failOnVerdict: options.failOnVerdict,
                jsonMode: options.json,
                apiKeyEnv: apiKeyEnvMeta,
                blockProjectSecrets: validated.blockProjectSecrets,
                cwd: process.cwd(),
                env: process.env,
            });
            if (options.json) {
                process.stdout.write(`${safeJson(this.activeRedact, {
                    schema_version: 2,
                    detached: true,
                    run: meta.run,
                    role: meta.role,
                    pid: meta.pid,
                    state: "running",
                    run_dir: runDir,
                    result_path: meta.result_path,
                    stderr_log: meta.stderr_log,
                })}\n`);
            }
            else {
                process.stdout.write(this.activeRedact(`detached run=${meta.run} role=${meta.role} pid=${meta.pid} state=running\n`
                    + `run_dir=${runDir}\n`
                    + `next:\n`
                    + `  ds-worker status ${meta.run}\n`
                    + `  ds-worker wait ${meta.run}\n`
                    + `  ds-worker cancel ${meta.run}\n`));
            }
            process.exitCode = 0;
            return;
        }
        if (policy.value === "off") {
            process.stderr.write("ds-worker: warning: running unsandboxed. Filesystem and network restrictions are not enforced.\n");
        }
        this.activeRedact = validated.redact;
        const runsDir = stateChild(stateDir, "runs", true);
        const context = {
            options, stateDir, snapshot, policy, validated, detachedRunDir, lifecycle: this.lifecycle,
            cancelSignal: this.cancel.signal, processStartMs: PROCESS_START_MS,
        };
        const { result, logs } = options.role === "worker"
            ? await runWorkerV3(context)
            : await runReaderV3(context, runsDir);
        if (options.json) {
            process.stdout.write(`${safeJson(this.activeRedact, result)}\n`);
        }
        else {
            const text = result.text.replace(/\n+$/, "");
            if (text !== "")
                process.stdout.write(`${this.activeRedact(text)}\n`);
            else {
                process.stderr.write(`ds-worker: no text output\n${this.activeRedact(headLines(logs.err, 40))}`);
            }
            for (const error of result.errors)
                process.stderr.write(`${this.activeRedact(error)}\n`);
            if (result.verify !== null && result.verify.exit !== 0)
                process.stderr.write(this.activeRedact(tailLines(result.verify.log, 20)));
        }
        if (!options.quiet) {
            let summary = `--\nrole=${result.role} outcome=${result.outcome} exit=${result.exit} model=${result.model} session=${result.session} tools=${result.tools.length} raw_log=${result.raw_log}`;
            if (result.role === "worker") {
                summary += `\nchanged_files=${(result.changed_files ?? []).join(", ")} run=${result.run} work_dir=${result.work_dir} sandbox=${result.sandbox}`;
                if ((result.excluded?.length ?? 0) > 0)
                    summary += `\nexcluded=${result.excluded.length}`;
                if ((result.flagged ?? []).length > 0)
                    summary += `\nflagged=${(result.flagged ?? []).join(", ")}`;
                if ((result.ignored ?? []).length > 0)
                    summary += `\nignored (not in the patch, not applied)=${(result.ignored ?? []).join(", ")}`;
                summary += `\npatch=${result.patch}`;
            }
            if (result.verify !== null)
                summary += `\nverify exit=${result.verify.exit} log=${result.verify.log}`;
            process.stderr.write(`${this.activeRedact(summary)}\n`);
        }
        process.exitCode = result.exit;
    }
    async fail(thrown) {
        await settle();
        const normalized = thrown instanceof DetachRefusalError ? new Refusal(thrown.message, thrown.code) : thrown;
        const keepHigher = normalized instanceof Refusal && normalized.code === 3;
        const error = !keepHigher && this.cancel.signal.aborted && !this.lifecycle.started ? new Refusal("cancelled before the run started", 130) : normalized;
        if (error instanceof Refusal) {
            const safeMsg = this.activeRedact(error.message);
            const outcome = error.code === 3 ? "SANDBOX_NOT_APPLIED" : error.code === 124 ? "MAX_RUNTIME" : error.code === 130 ? "INTERRUPTED" : "REFUSED";
            recordDetachedFailure(this.activeDetachedContext, this.activeRedact, error.code, outcome, safeMsg, error.sweepOk, error.survivors);
            if (this.outputJson && safeMsg !== "") {
                const refusedObj = {
                    schema_version: 2,
                    outcome,
                    execution: executionOf(outcome),
                    verdict: null,
                    exit: error.code,
                    status: outcome === "MAX_RUNTIME" ? "timed_out_unknown" : "failed",
                    sweep_ok: error.sweepOk,
                    survivors: error.survivors,
                    errors: [safeMsg],
                };
                process.stdout.write(`${safeJson(this.activeRedact, refusedObj)}\n`);
            }
            if (safeMsg !== "")
                process.stderr.write(`ds-worker: ${safeMsg}\n`);
            process.exitCode = error.code;
            if (error.code === 130)
                setTimeout(() => process.exit(), 2000).unref();
        }
        else {
            const message = this.activeRedact(error instanceof Error ? error.message : String(error));
            recordDetachedFailure(this.activeDetachedContext, this.activeRedact, 1, "FAILED", message, true, []);
            if (this.outputJson) {
                const failedObj = {
                    schema_version: 2,
                    outcome: "FAILED",
                    execution: "failed",
                    verdict: null,
                    exit: 1,
                    status: "failed",
                    sweep_ok: true,
                    survivors: [],
                    errors: [message],
                };
                process.stdout.write(`${safeJson(this.activeRedact, failedObj)}\n`);
            }
            process.stderr.write(`ds-worker: ${message}\n`);
            process.exitCode = 1;
        }
    }
}
process.stdout.on("error", ignoreEpipe);
process.stderr.on("error", ignoreEpipe);
const session = new WorkerCliSession();
session.main().catch(error => session.fail(error));
