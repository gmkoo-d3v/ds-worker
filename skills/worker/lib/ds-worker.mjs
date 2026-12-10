import { appendFileSync, chmodSync, createReadStream, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { applyNamed } from "./apply.mjs";
import { capture, fold } from "./capture.mjs";
import { configPath, loadConfig } from "./config.mjs";
import { authConfig, describeEndpoint, directRequest, endpointPath, parseEndpoint, parseReply, providerBaseUrl } from "./direct-call.mjs";
import { callerDir, fileContains, headLines, insideFolder, onPath, readBytes, readIfFile, readWhole, settle, tailLines } from "./io.mjs";
import { prepareRun, removeRun, runStamp } from "./isolated-copy.mjs";
import { heading, outcomeOf, reportComplete } from "./outcome.mjs";
import { runWithWatchdog } from "./process-watchdog.mjs";
import { LaunchRefused, checkAgent, launchRefusal, parseEvents } from "./opencode-cli.mjs";
import { loadProfile, runEnv, sandboxCommand, sandboxEnv, sandboxPaths, sandboxProblem, workerEndpoint } from "./sandbox.mjs";
const USAGE = `ds-worker — hand one unit of work to the model you configured (ds = delegated
subagent). The caller is the supervisor: what this prints is a claim to verify.

  ds-worker <role> [options] "<prompt>"        ("-" reads the prompt from stdin)
  ds-worker apply <run> [--allow-flagged]      write a worker run's change into its folder

roles:
  explorer   read-only: map code, repeat a search, gather candidates
  reviewer   read-only: diagnose a log, a stack trace, a diff
  worker     make a tightly specified change (edits files, runs commands) in a copy
             of --dir, or of its repository, under DS_STATE_DIR/runs; --dir is not written
  critic     audit a document with DS_MODEL_CRITIC, a different model
  direct     one chat request: no OpenCode, no tools, only what --file gives it

options:
  --file <path>         attach a file (repeatable)
  --model <prov/model>  use this model for this call
  --max-runtime <sec>   give the run up after this long
  --json                print the result as one JSON object
  --quiet               suppress progress and summary on stderr (keep errors)
  --progress-interval <sec>  say that it is still running this often (default 300, 0 = never)
not for direct:
  --dir <path>          where the agent works (default: the current directory)
  --variant <name>      the provider's reasoning effort (high, max, ...)
  --session <id>        continue an earlier session (not for worker)
  --continue            continue the last session (not for worker)
  --raw                 print the raw event stream
  --idle-timeout <sec>  give the run up after this long without output
worker only:
  --verify <command>    run this in the copy afterwards and report its real result

apply: <run> is the result's run, or its folder under DS_STATE_DIR/runs. It writes the
  run's patch into the folder the run copied. It refuses (exit 2, nothing written) a
  run that is not complete or was applied already, a patch that changed since the run,
  a path the user changed since the run, flagged paths without --allow-flagged, names
  that differ only in case or Unicode form, target or patch outside DS_STATE_DIR,
  another running or interrupted apply, and unsafe or .git paths. Exit 0: applied.
  Exit 1: it failed part-way; it prints what it wrote and keeps the run.

exit: 0 done, 1 failed, 2 not started, 3 the unrestricted agent ran or the sandbox
  was not applied, 4 no final report, 5 --verify failed, 124 a time limit ended it,
  130 it was cancelled
`;
class Refusal extends Error {
    code;
    constructor(message, code = 2) { super(message); this.code = code; }
}
function usage() {
    process.stderr.write(USAGE);
    throw new Refusal("");
}
async function parseArgs(argv) {
    const config = loadConfig();
    if (argv.length === 0)
        usage();
    const roleArg = argv[0] ?? "";
    if (roleArg === "-h" || roleArg === "--help")
        usage();
    let agent;
    let access;
    let patterns;
    switch (roleArg) {
        case "explorer":
            agent = "ds-explorer";
            access = "read-only";
            patterns = [heading("### SUMMARY"), heading("### FINDINGS"), heading("### SEARCH COVERAGE"), heading("### GAPS")];
            break;
        case "reviewer":
            agent = "ds-reviewer";
            access = "read-only";
            patterns = [heading("### VERDICT"), heading("### LITERAL EVIDENCE"), heading("### ROOT CAUSE CANDIDATES"), heading("### INSUFFICIENT")];
            break;
        case "worker":
            agent = "ds-worker";
            access = "write";
            patterns = [heading("### STATUS"), heading("### CHANGES"), heading("### VERIFICATION"), heading("### NOT DONE"), heading("### RISKS")];
            break;
        case "critic":
            agent = "doc-critic";
            access = "read-only";
            patterns = ["VERDICT:[ \\t]*(PASS|FIX_NEEDED)[ \\t\\r]*(\\n|$)"];
            break;
        case "direct":
            agent = "";
            access = "read-only";
            patterns = [];
            break;
        default:
            throw new Refusal(`unknown role '${roleArg}' (expected: explorer | reviewer | worker | critic | direct)`);
    }
    const role = roleArg;
    let model = role === "critic" ? config.DS_MODEL_CRITIC : config.DS_MODEL;
    let dir = "";
    let variant = "";
    let session = "";
    let verify = "";
    let json = false;
    let raw = false;
    let cont = false;
    let quiet = false;
    let progress = "300";
    const files = [];
    let prompt = "";
    let idleTimeout = config.DS_IDLE_TIMEOUT;
    let maxRuntime = config.DS_MAX_RUNTIME;
    let stdinUsed = false;
    let index = 1;
    while (index < argv.length) {
        const arg = argv[index] ?? "";
        const value = argv[index + 1] ?? "";
        if (role === "direct" && ["--dir", "--variant", "--session", "--continue", "--raw", "--idle-timeout"].includes(arg)) {
            throw new Refusal(`direct: ${arg} does not apply: there is no OpenCode process and no session`);
        }
        if (arg === "--verify" && role !== "worker")
            throw new Refusal(`${arg} is for the worker role`);
        if (role === "worker" && (arg === "--session" || arg === "--continue")) {
            throw new Refusal(`worker: ${arg} does not apply: each run has its own copy and OpenCode state`);
        }
        if (value === "" && ["--file", "--model", "--max-runtime", "--dir", "--variant", "--session", "--idle-timeout", "--verify", "--progress-interval"].includes(arg)) {
            throw new Refusal(`${arg} needs a value`);
        }
        switch (arg) {
            case "--file": {
                const file = value.startsWith("/") ? value : `${callerDir()}/${value}`;
                let exists = false;
                try {
                    exists = statSync(file).isFile();
                }
                catch { }
                if (!exists)
                    throw new Refusal(`--file ${value} does not exist`);
                files.push(file);
                index += 1;
                break;
            }
            case "--model":
                model = value;
                index += 1;
                break;
            case "--max-runtime":
                maxRuntime = value;
                index += 1;
                break;
            case "--dir":
                dir = value;
                index += 1;
                break;
            case "--variant":
                variant = value;
                index += 1;
                break;
            case "--session":
                session = value;
                index += 1;
                break;
            case "--idle-timeout":
                idleTimeout = value;
                index += 1;
                break;
            case "--verify":
                verify = value;
                index += 1;
                break;
            case "--continue":
                cont = true;
                break;
            case "--raw":
                raw = true;
                json = false;
                break;
            case "--progress-interval":
                progress = value;
                index += 1;
                break;
            case "--json":
                json = true;
                raw = false;
                break;
            case "--quiet":
                quiet = true;
                break;
            case "-h":
            case "--help": usage();
            case "--": {
                const rest = argv.slice(index + 1).join(" ");
                prompt = prompt === "" ? rest : `${prompt} ${rest}`;
                index = argv.length;
                continue;
            }
            case "-": {
                if (stdinUsed)
                    throw new Refusal("no prompt given");
                stdinUsed = true;
                const fromStdin = await new Promise((resolveStdin, rejectStdin) => {
                    const chunks = [];
                    let settled = false;
                    const cleanup = () => {
                        cancel.signal.removeEventListener("abort", stop);
                        process.stdin.off("data", onData);
                        process.stdin.off("error", onError);
                        process.stdin.off("end", onEnd);
                    };
                    const stop = () => {
                        if (settled)
                            return;
                        settled = true;
                        cleanup();
                        process.stdin.destroy();
                        resolveStdin("");
                    };
                    const onData = (chunk) => { chunks.push(chunk); };
                    const onError = (err) => {
                        if (settled)
                            return;
                        settled = true;
                        cleanup();
                        rejectStdin(new Refusal(`could not read prompt from stdin: ${err.message}`));
                    };
                    const onEnd = () => {
                        if (settled)
                            return;
                        settled = true;
                        cleanup();
                        resolveStdin(Buffer.concat(chunks).toString("utf8").replace(/\0/g, "").replace(/\n+$/, ""));
                    };
                    cancel.signal.addEventListener("abort", stop, { once: true });
                    process.stdin.on("data", onData);
                    process.stdin.on("error", onError);
                    process.stdin.on("end", onEnd);
                });
                stopIfCancelled();
                if (fromStdin !== "")
                    prompt = prompt === "" ? fromStdin : `${prompt} ${fromStdin}`;
                break;
            }
            default:
                if (arg.startsWith("-"))
                    throw new Refusal(`unknown option '${arg}'`);
                prompt = prompt === "" ? arg : `${prompt} ${arg}`;
                break;
        }
        index += 1;
    }
    if (prompt === "")
        throw new Refusal("no prompt given");
    if (model === "" && role !== "critic") {
        throw new Refusal(`no model configured: set DS_MODEL=<provider/model> in ${configPath} (install.sh --model does it), or pass --model`);
    }
    if (!/^\d*$/.test(idleTimeout) || !/^\d*$/.test(maxRuntime) || !/^\d*$/.test(progress)) {
        throw new Refusal("time limits must be whole seconds");
    }
    const max = BigInt(maxRuntime);
    if (max <= 0n || max > 9223372036854775807n)
        throw new Refusal("--max-runtime must be greater than zero");
    const given = dir === "" ? "." : dir;
    dir = resolve(callerDir(), given);
    let named = "";
    let real = "";
    try {
        named = realpathSync.native(dir);
        real = realpathSync.native(given.startsWith("/") ? given : `${process.cwd()}/${given}`);
    }
    catch { }
    if (real === "" || !statSync(real).isDirectory())
        throw new Refusal("--dir does not exist");
    if (named !== real)
        throw new Refusal(`--dir ${given} names ${named} here, but ${real} through the links it passes: give the folder without ..`);
    if (real.split("/").some((part) => fold(part) === ".git")) {
        throw new Refusal(`${role === "direct" ? "the current folder" : `--dir ${given}`} is inside a repository's .git folder (${real}): give the project folder`);
    }
    for (const tool of ["curl", ...(agent ? ["opencode"] : [])]) {
        if (!onPath(tool))
            throw new Refusal(`${tool} not found on PATH`);
    }
    return {
        role, model, agent, access, report: patterns, dir, variant, session, verify,
        json, raw, continue: cont, quiet, progress: Number(progress), files, prompt,
        idleTimeout: Number(idleTimeout), maxRuntime: Number(maxRuntime), config,
    };
}
const DIRECT_FILE_MAX = 4 * 1024 * 1024;
const DIRECT_FILES_TOTAL_MAX = 8 * 1024 * 1024;
const LOG_MAX = 64 * 1024 * 1024;
async function runDirect(options, logs) {
    const model = options.model;
    if (!/^.+?\/.+$/.test(model))
        throw new Refusal(`direct: model '${model}' must be provider/model`);
    const slash = model.indexOf("/");
    const provider = model.slice(0, slash);
    const modelId = model.slice(slash + 1);
    const endpoint = options.config.DS_MODEL_ENDPOINT || providerBaseUrl(provider, options.dir);
    if (endpoint === "") {
        throw new Refusal(`direct: set DS_MODEL_ENDPOINT, or a baseURL for provider '${provider}' in opencode.jsonc`);
    }
    const parsedEndpoint = parseEndpoint(endpoint);
    if (parsedEndpoint === null) {
        throw new Refusal("direct: model endpoint must be an http:// or https:// URL with a valid host and port");
    }
    const auth = authConfig(options.config.DS_MODEL_API_KEY_ENV);
    if (auth === null) {
        throw new Refusal(`direct: DS_MODEL_API_KEY_ENV names '${options.config.DS_MODEL_API_KEY_ENV}', which is unset or not a variable name`);
    }
    const dir = mkdtempSync(join(tmpdir(), "ds-direct-"));
    try {
        const attached = [];
        let totalBytes = 0;
        for (const file of options.files) {
            const loaded = readBytes(file, DIRECT_FILE_MAX);
            if (loaded === null)
                throw new Refusal(`direct: cannot read --file ${file}`);
            if (loaded.oversized)
                throw new Refusal(`direct: --file ${file} exceeds ${DIRECT_FILE_MAX} bytes`);
            totalBytes += loaded.bytes.length;
            if (totalBytes > DIRECT_FILES_TOTAL_MAX) {
                throw new Refusal(`direct: attached files exceed ${DIRECT_FILES_TOTAL_MAX} bytes total`);
            }
            if (loaded.bytes.includes(0))
                throw new Refusal(`direct: --file ${file} looks binary`);
            attached.push({ path: file, content: loaded.bytes.toString("utf8") });
        }
        const request = join(dir, "request");
        writeFileSync(request, directRequest(modelId, options.prompt, attached), { mode: 0o600 });
        if (!options.quiet)
            process.stderr.write(`ds-worker: role=direct model=${model} endpoint=${describeEndpoint(parsedEndpoint)} raw_log=${logs.raw}\n`);
        writeFileSync(logs.raw, "", { flag: "wx", mode: 0o600 });
        const httpFile = `${logs.log}.http`;
        try {
            await start();
            const run = await runWithWatchdog(["curl", "-q", "--globoff", "-sS", "--proto", "=http,https", "--proto-redir", "=http,https", "-K", "-", "-o", logs.raw, "-w", "%{http_code}", "-H", "Content-Type: application/json", "--data-binary", `@${request}`, "--url", endpointPath(parsedEndpoint, "chat/completions")], { cwd: options.dir, stdout: httpFile, stderr: logs.err, input: auth === "" ? "" : `${auth}\n` }, { idle: 0, max: options.maxRuntime, progress: options.quiet ? 0 : options.progress }, cancel.signal);
            const http = (readWhole(httpFile, 1024)?.text ?? "").replace(/\n+$/, "");
            let code = run.code;
            if (code === 0 && !http.startsWith("2"))
                code = 1;
            const rawLog = readWhole(logs.raw, LOG_MAX);
            const errLog = readWhole(logs.err, LOG_MAX);
            const errText = errLog === null ? "" : errLog.oversized ? "(stderr exceeded 64 MiB limit)" : errLog.text;
            if (rawLog?.oversized && code === 0)
                code = 1;
            const parsed = rawLog?.oversized
                ? { session: null, tools: [], tokens: null, text: "", errors: [`direct output exceeded ${LOG_MAX} bytes (${logs.raw})`] }
                : parseReply(rawLog?.text ?? "", http === "" ? "000" : http, errText);
            return { code, givenUp: run.givenUp, verifyRc: null, parsed };
        }
        finally {
            rmSync(httpFile, { force: true });
        }
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
function sandboxRefusal(problem) {
    return new Refusal(`the worker sandbox could not be applied (${problem}). Run ds-worker outside your own sandbox. DS_WORKER_SANDBOX=off removes every boundary: the worker could then write the user's folder, private.git and result.json. Ask the user before you turn it off`, 3);
}
async function checkBeforeRun(options, cwd, sandbox) {
    try {
        return await checkAgent(options.agent, cwd, options.access, cancel.signal, sandbox?.wrap ?? undefined, sandbox?.env, lifecycle.run === "" ? undefined : lifecycle.run);
    }
    catch (error) {
        if (error instanceof LaunchRefused)
            throw sandboxRefusal(error.message);
        throw error;
    }
}
async function runOpenCode(options, cwd, logs, sandbox) {
    const check = await checkBeforeRun(options, cwd, sandbox);
    if (check !== "ok")
        throw new Refusal(`agent '${options.agent}' ${check}`);
    const args = ["run", "--agent", options.agent, "--format", "json", "--standalone", "--auto"];
    if (options.model !== "")
        args.push("--model", options.variant === "" ? options.model : `${options.model}#${options.variant}`);
    if (options.session !== "")
        args.push("--session", options.session);
    if (options.continue)
        args.push("--continue");
    for (const file of options.files)
        args.push("--file", file);
    args.push("--", `[supervisor task | role=${options.role} | cwd=${cwd}]\n\n${options.prompt}\n\nReport using your required output format. If you cannot establish something,\nsay so explicitly rather than filling the gap with a plausible guess.`);
    if (!options.quiet) {
        process.stderr.write(`ds-worker: role=${options.role} model=${options.model === "" ? "OpenCode default" : options.model} dir=${cwd} raw_log=${logs.raw}\n`);
    }
    const command = ["opencode", ...args];
    await start();
    const run = await runWithWatchdog(sandbox?.wrap ? sandbox.wrap(command) : command, { cwd, stdout: logs.raw, stderr: logs.err, ...(sandbox === null ? {} : { env: sandbox.env }) }, { idle: options.idleTimeout, max: options.maxRuntime, progress: options.quiet ? 0 : options.progress }, cancel.signal);
    let code = run.code;
    let givenUp = run.givenUp;
    if (fileContains(logs.err, "Falling back to default agent")) {
        process.stderr.write(`ds-worker: OpenCode ignored --agent ${options.agent} and ran the UNRESTRICTED default agent: discard the result and run install.sh (stderr: ${logs.err})\n`);
        givenUp = "unrestricted";
        code = 3;
    }
    else if (sandbox?.wrap && sandboxRefused(code, logs.err)) {
        givenUp = "sandbox";
        code = 3;
    }
    const raw = readWhole(logs.raw, LOG_MAX);
    if (raw?.oversized && code === 0)
        code = 1;
    const parsed = raw === null
        ? { session: null, tools: [], tokens: null, text: "", errors: [] }
        : raw.oversized
            ? { session: null, tools: [], tokens: null, text: "", errors: [`raw event log exceeded ${LOG_MAX} bytes (${logs.raw})`] }
            : parseEvents(raw.text);
    return { code, givenUp, verifyRc: null, parsed };
}
async function runVerify(options, cwd, logs, sandbox, run) {
    if (!options.quiet)
        process.stderr.write(`ds-worker: verify: ${options.verify}\n`);
    const command = ["bash", "-c", `exec 2>&1; ${options.verify}`];
    const launcherLog = `${logs.verify}.stderr`;
    const verify = await runWithWatchdog(sandbox?.wrap ? sandbox.wrap(command) : command, { cwd, stdout: logs.verify, stderr: launcherLog, ...(sandbox === null ? {} : { env: sandbox.env }) }, { idle: 0, max: options.maxRuntime, progress: options.quiet ? 0 : options.progress }, cancel.signal);
    const launcher = readIfFile(launcherLog);
    if (launcher !== null && launcher.length > 0)
        appendFileSync(logs.verify, launcher);
    const refused = Boolean(sandbox?.wrap) && sandboxRefused(verify.code, launcherLog);
    rmSync(launcherLog, { force: true });
    run.verifyRc = verify.code;
    run.givenUp = refused ? "sandbox" : verify.givenUp;
}
function sandboxRefused(code, stderrLog) {
    return launchRefusal(code, headLines(stderrLog, 5)) !== null;
}
function report(options, run, logs, sandboxed, copy) {
    const { parsed } = run;
    const { outcome, exit } = outcomeOf({
        givenUp: run.givenUp,
        code: run.code,
        captureFailed: copy?.captured === null,
        verifyRc: run.verifyRc,
        reportComplete: reportComplete(options.report, parsed.text),
        errors: parsed.errors.length,
    });
    const captured = copy?.captured ?? null;
    const status = { "0": "completed", "4": "completed_missing_final_artifact", "124": "timed_out_unknown" }[String(exit)] ?? "failed";
    return {
        role: options.role,
        outcome,
        exit,
        status,
        agent: options.agent === "" ? null : options.agent,
        model: options.model === "" ? null : options.model,
        dir: options.dir,
        work_dir: copy === null ? null : copy.cwd,
        run: copy === null ? null : copy.name,
        session: parsed.session,
        tools: parsed.tools,
        tokens: parsed.tokens,
        text: parsed.text,
        errors: copy === null || copy.failure === "" ? parsed.errors : [...parsed.errors, copy.failure],
        changed_files: captured === null ? null : captured.changed,
        excluded: captured === null ? null : captured.excluded,
        flagged: captured === null ? null : captured.flagged,
        ignored: captured === null ? null : captured.ignored,
        patch: captured === null ? null : captured.patch,
        patch_sha256: captured === null ? null : captured.sha256,
        raw_log: logs.raw,
        stderr_log: logs.err,
        verify: run.verifyRc === null ? null : { command: options.verify, exit: run.verifyRc, log: logs.verify },
        sandbox: sandboxed ? "seatbelt" : "none",
    };
}
const lifecycle = { run: "", started: false };
const cancel = new AbortController();
function stopIfCancelled() {
    if (cancel.signal.aborted && !lifecycle.started)
        throw new Refusal("cancelled before the run started", 130);
}
function onSignal() {
    cancel.abort();
}
async function start() {
    await settle();
    stopIfCancelled();
    lifecycle.started = true;
}
async function runWorker(options, stateDir, profile) {
    if (options.config.DS_WORKER_SANDBOX !== "on" && options.config.DS_WORKER_SANDBOX !== "off") {
        throw new Refusal("DS_WORKER_SANDBOX must be on or off");
    }
    if (options.config.DS_WORKER_SANDBOX === "on" && process.platform !== "darwin") {
        throw new Refusal("DS_WORKER_SANDBOX=on needs macOS (sandbox-exec)");
    }
    for (const key of Object.keys(process.env)) {
        if (key.startsWith("GIT_"))
            delete process.env[key];
    }
    const began = Date.now();
    let prepared;
    try {
        prepared = prepareRun(stateDir, options.dir);
    }
    catch (error) {
        throw new Refusal(`could not prepare the worker's copy: ${error instanceof Error ? error.message : String(error)}`);
    }
    lifecycle.run = prepared.run;
    if (!options.quiet) {
        process.stderr.write(`ds-worker: copied ${prepared.target} to ${prepared.work} in ${((Date.now() - began) / 1000).toFixed(1)}s\n`);
    }
    const logs = { raw: join(prepared.run, "worker.ndjson"), err: join(prepared.run, "worker.stderr"), verify: join(prepared.run, "worker.verify") };
    let sandbox = { wrap: null, env: runEnv(prepared.run) };
    let run;
    try {
        if (options.config.DS_WORKER_SANDBOX === "on") {
            let problem;
            try {
                const paths = sandboxPaths(prepared.run, workerEndpoint(options.model, options.dir));
                sandbox = { wrap: (command) => sandboxCommand(command, paths, profile), env: sandboxEnv(paths) };
                problem = sandboxProblem(paths, profile);
            }
            catch (error) {
                problem = error instanceof Error ? error.message : String(error);
            }
            if (problem !== null)
                throw sandboxRefusal(problem);
        }
        run = await runOpenCode(options, prepared.cwd, logs, sandbox);
    }
    catch (error) {
        if (!lifecycle.started) {
            const left = removeRun(prepared.run);
            if (left.length > 0)
                process.stderr.write(`ds-worker: could not remove ${left.join(", ")}\n`);
            lifecycle.run = "";
        }
        throw error;
    }
    if (options.verify !== "" && run.code === 0 && !cancel.signal.aborted)
        await runVerify(options, prepared.cwd, logs, sandbox, run);
    let captured = null;
    let failure = "";
    try {
        captured = capture(prepared.run, prepared.before, prepared.excluded, prepared.ignoreRules);
    }
    catch (error) {
        failure = `capture failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    await settle();
    if (cancel.signal.aborted && run.givenUp === "")
        run.givenUp = "interrupted";
    const result = report(options, run, logs, sandbox.wrap !== null, { name: basename(prepared.run), cwd: prepared.cwd, captured, failure });
    const record = { ...result, target: prepared.target, prefix: prepared.prefix, base_tree: captured?.baseTree ?? null, work_tree: captured?.workTree ?? null };
    writeFileSync(join(prepared.run, "result.json"), `${JSON.stringify(record, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    return { result, logs };
}
function readerTempDir() {
    let base = "";
    if (process.platform === "darwin") {
        try {
            const real = realpathSync.native(tmpdir());
            if (/^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/.test(real))
                base = real;
        }
        catch { }
    }
    else if (process.platform === "linux") {
        const runtime = process.env.XDG_RUNTIME_DIR ?? "";
        if (runtime !== "") {
            try {
                const real = realpathSync.native(runtime);
                if (/^\/run\/user\/\d+$/.test(real) && statSync(real).isDirectory())
                    base = real;
            }
            catch { }
        }
    }
    if (base === "")
        return null;
    const dir = mkdtempSync(join(base, "ds-worker-"));
    chmodSync(dir, 0o700);
    return dir;
}
async function runReader(options, stateDir) {
    const runs = join(stateDir, "runs");
    mkdirSync(runs, { recursive: true, mode: 0o700 });
    chmodSync(runs, 0o700);
    const log = join(runs, `${runStamp()}-${options.role}`);
    const logs = { raw: options.role === "direct" ? `${log}.json` : `${log}.ndjson`, err: `${log}.stderr`, verify: `${log}.verify` };
    let run;
    if (options.role === "direct") {
        run = await runDirect(options, { log, raw: logs.raw, err: logs.err });
    }
    else {
        const readerTmp = readerTempDir();
        try {
            const sandbox = readerTmp === null ? null : { wrap: null, env: { TMPDIR: readerTmp } };
            run = await runOpenCode(options, options.dir, logs, sandbox);
        }
        finally {
            if (readerTmp !== null) {
                const left = removeRun(readerTmp);
                if (left.length > 0)
                    process.stderr.write(`ds-worker: could not remove ${left.join(", ")}\n`);
            }
        }
    }
    await settle();
    if (cancel.signal.aborted && run.givenUp === "")
        run.givenUp = "interrupted";
    return { result: report(options, run, logs, false, null), logs };
}
function apply(args) {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
        process.on(signal, () => { });
    let run = "";
    let allowFlagged = false;
    for (const arg of args) {
        if (arg === "-h" || arg === "--help")
            usage();
        else if (arg === "--allow-flagged")
            allowFlagged = true;
        else if (arg.startsWith("-"))
            throw new Refusal(`apply: unknown option '${arg}'`);
        else if (run !== "")
            throw new Refusal("apply: give one run");
        else
            run = arg;
    }
    if (run === "")
        throw new Refusal("apply: give the run to apply: the result's run, or its folder");
    const applied = applyNamed(resolve(callerDir(), loadConfig().DS_STATE_DIR), run, callerDir(), allowFlagged);
    if (applied.code === 0)
        process.stdout.write(`${applied.message}\n`);
    else
        process.stderr.write(`ds-worker: apply: ${applied.message}\n`);
    process.exitCode = applied.code;
}
async function main() {
    if (process.argv[2] === "apply")
        return apply(process.argv.slice(3));
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    process.on("SIGHUP", onSignal);
    delete process.env.CDPATH;
    delete process.env.OPENCODE_CONFIG_CONTENT;
    const options = await parseArgs(process.argv.slice(2));
    const profile = options.role === "worker" ? loadProfile() : "";
    const stateDir = resolve(callerDir(), options.config.DS_STATE_DIR);
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    if (insideFolder(options.dir, stateDir)) {
        const where = options.role === "direct" ? "the current folder" : `--dir ${options.dir}`;
        throw new Refusal(`${where} is inside DS_STATE_DIR (${stateDir}): its files may come from a worker, and OpenCode would load them. Read a run's patch instead`);
    }
    const { result, logs } = options.role === "worker" ? await runWorker(options, stateDir, profile) : await runReader(options, stateDir);
    if (options.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }
    else if (options.raw) {
        await new Promise((resolveStream, rejectStream) => {
            const stream = createReadStream(logs.raw);
            stream.on("error", rejectStream);
            stream.on("end", resolveStream);
            stream.pipe(process.stdout, { end: false });
        });
    }
    else {
        const text = result.text.replace(/\n+$/, "");
        if (text !== "")
            process.stdout.write(`${text}\n`);
        else {
            process.stderr.write(`ds-worker: no text output\n${headLines(logs.err, 40)}`);
        }
        for (const error of result.errors)
            process.stderr.write(`${error}\n`);
        if (result.verify !== null && result.verify.exit !== 0)
            process.stderr.write(tailLines(result.verify.log, 20));
    }
    if (!options.quiet && !options.raw) {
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
        process.stderr.write(`${summary}\n`);
    }
    process.exitCode = result.exit;
}
const ignoreEpipe = (error) => {
    if (error.code !== "EPIPE")
        throw error;
};
process.stdout.on("error", ignoreEpipe);
process.stderr.on("error", ignoreEpipe);
main().catch(async (thrown) => {
    await settle();
    const error = cancel.signal.aborted && !lifecycle.started ? new Refusal("cancelled before the run started", 130) : thrown;
    if (error instanceof Refusal) {
        if (error.message !== "")
            process.stderr.write(`ds-worker: ${error.message}\n`);
        process.exitCode = error.code;
        if (error.code === 130)
            setTimeout(() => process.exit(), 2000).unref();
    }
    else {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`ds-worker: ${message}\n`);
        process.exitCode = 1;
    }
});
