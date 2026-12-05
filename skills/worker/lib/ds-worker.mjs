// ds-worker: hand one unit of work to the model you configured. USAGE below says what it takes.
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { baseCommit, changedFiles, snapshot } from "./changes.mjs";
import { configPath, loadConfig } from "./config.mjs";
import { authConfig, directRequest, parseReply, providerBaseUrl } from "./direct-call.mjs";
import { callerDir, headLines, onPath, readIfFile, tailLines } from "./io.mjs";
import { runWithWatchdog } from "./process-watchdog.mjs";
import { checkAgent, parseEvents, stopSession } from "./opencode-cli.mjs";
import { sandboxCommand, sandboxEnv, sandboxPaths, sandboxProblem, workerEndpoint } from "./sandbox.mjs";
const USAGE = `ds-worker — hand one unit of work to the model you configured (ds = delegated
subagent). The caller is the supervisor: what this prints is a claim to verify.

  ds-worker <role> [options] "<prompt>"        ("-" reads the prompt from stdin)

roles:
  explorer   read-only: map code, repeat a search, gather candidates
  reviewer   read-only: diagnose a log, a stack trace, a diff
  worker     make a tightly specified change (edits files, runs commands)
  critic     audit a document with DS_MODEL_CRITIC, a different model
  direct     one chat request: no OpenCode, no tools, only what --file gives it

options:
  --file <path>         attach a file (repeatable)
  --model <prov/model>  use this model for this call
  --max-runtime <sec>   give the run up after this long (--timeout is the same)
  --json                print the result as one JSON object
  --quiet               no notices on stderr, only errors
  --progress-interval <sec>  say that it is still running this often (default 300, 0 = never)
not for direct:
  --dir <path>          where the agent works (default: the current directory)
  --variant <name>      the provider's reasoning effort (high, max, ...)
  --session <id>        continue an earlier session
  --continue            continue the last session
  --raw                 print the raw event stream
  --idle-timeout <sec>  give the run up after this long without output
worker only:
  --verify <command>    run this in --dir afterwards and report its real result
  --worktree            work in a new git worktree of --dir's last commit

exit: 0 done, 1 failed, 2 not started, 3 sandbox not applied, 4 no final
  report, 5 --verify failed, 124 a time limit ended it, 130 it was cancelled
`;
class Refusal extends Error {
    code;
    constructor(message, code = 2) { super(message); this.code = code; }
}
function usage() {
    process.stderr.write(USAGE);
    throw new Refusal("");
}
const pad2 = (value) => String(value).padStart(2, "0");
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
            patterns = ["### SUMMARY", "### FINDINGS", "### SEARCH COVERAGE", "### GAPS"];
            break;
        case "reviewer":
            agent = "ds-reviewer";
            access = "read-only";
            patterns = ["### VERDICT", "### LITERAL EVIDENCE", "### ROOT CAUSE CANDIDATES", "### INSUFFICIENT"];
            break;
        case "worker":
            agent = "ds-worker";
            access = "write";
            patterns = ["### STATUS", "### CHANGES", "### VERIFICATION", "### NOT DONE", "### RISKS"];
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
    let worktree = false;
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
        if ((arg === "--verify" || arg === "--worktree") && role !== "worker") {
            throw new Refusal(`${arg} is for the worker role`);
        }
        if (value === "" && ["--file", "--model", "--max-runtime", "--timeout", "--dir", "--variant", "--session", "--idle-timeout", "--verify", "--progress-interval"].includes(arg)) {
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
            case "--timeout":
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
            case "--worktree":
                worktree = true;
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
            case "--no-serve":
            case "--recover-readonly":
            case "--no-recover-readonly": break;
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
            case "-":
                // A second - reads nothing more, so the prompt becomes empty, as `cat` at
                // end of input gives "".
                if (stdinUsed) {
                    prompt = "";
                    break;
                }
                stdinUsed = true;
                prompt = await new Promise((resolveStdin) => {
                    const chunks = [];
                    process.stdin.on("data", (chunk) => { chunks.push(chunk); });
                    process.stdin.on("end", () => resolveStdin(Buffer.concat(chunks).toString("utf8").replace(/\0/g, "").replace(/\n+$/, "")));
                });
                break;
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
    // The caller's folder: check the path as given against the operating system
    // before normalizing "..", so "missing/.." is refused; the result keeps the
    // names the caller used (no realpath).
    const given = dir === "" ? "." : dir;
    const target = given.startsWith("/") ? given : `${process.cwd()}/${given}`;
    let enterable = false;
    try {
        enterable = statSync(target).isDirectory();
    }
    catch { }
    if (!enterable)
        throw new Refusal("--dir does not exist");
    dir = resolve(callerDir(), given);
    for (const tool of ["curl", ...(agent ? ["opencode"] : [])]) {
        if (!onPath(tool))
            throw new Refusal(`${tool} not found on PATH`);
    }
    return {
        role, model, agent, access, report: patterns, dir, variant, session, verify,
        worktree, json, raw, continue: cont, quiet, progress: Number(progress), files, prompt,
        idleTimeout: Number(idleTimeout), maxRuntime: Number(maxRuntime), config,
    };
}
async function runDirect(options, logs) {
    const model = options.model;
    if (!/^.+?\/.+$/.test(model))
        throw new Refusal(`direct: model '${model}' must be provider/model`);
    const slash = model.indexOf("/");
    const provider = model.slice(0, slash);
    const modelId = model.slice(slash + 1);
    const endpoint = options.config.DS_MODEL_ENDPOINT || providerBaseUrl(provider);
    if (endpoint === "") {
        throw new Refusal(`direct: set DS_MODEL_ENDPOINT, or a baseURL for provider '${provider}' in opencode.jsonc`);
    }
    const auth = authConfig(options.config.DS_MODEL_API_KEY_ENV);
    if (auth === null) {
        throw new Refusal(`direct: DS_MODEL_API_KEY_ENV names '${options.config.DS_MODEL_API_KEY_ENV}', which is unset or not a variable name`);
    }
    const dir = mkdtempSync(join(tmpdir(), "ds-direct-"));
    try {
        for (const file of options.files) {
            if (readFileSync(file).includes(0))
                throw new Refusal(`direct: --file ${file} looks binary`);
        }
        const request = join(dir, "request");
        writeFileSync(request, directRequest(modelId, options.prompt, options.files), { mode: 0o600 });
        if (!options.quiet)
            process.stderr.write(`ds-worker: role=direct model=${model} endpoint=${endpoint} raw_log=${logs.raw}\n`);
        writeFileSync(logs.raw, "");
        const httpFile = `${logs.log}.http`;
        const run = await runWithWatchdog(["curl", "-q", "-gsS", "-K", "-", "-o", logs.raw, "-w", "%{http_code}", "-H", "Content-Type: application/json", "--data-binary", `@${request}`, `${endpoint.replace(/\/$/, "")}/chat/completions`], { cwd: options.dir, stdout: httpFile, stderr: logs.err, input: auth === "" ? "" : `${auth}\n` }, { idle: 0, max: options.maxRuntime, progress: options.quiet ? 0 : options.progress });
        const http = readFileSync(httpFile, "utf8").replace(/\n+$/, "");
        rmSync(httpFile, { force: true });
        let code = run.code;
        if (code === 0 && !http.startsWith("2"))
            code = 1;
        const parsed = parseReply(readFileSync(logs.raw, "utf8"), http === "" ? "000" : http, readFileSync(logs.err, "utf8"));
        return { code, givenUp: run.givenUp, stopped: "", changed: null, verifyRc: null, parsed };
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
async function runOpenCode(options, logs, sandbox) {
    const check = checkAgent(options.agent, options.dir, options.access);
    if (check !== "ok")
        throw new Refusal(`agent '${options.agent}' ${check}`);
    // --standalone: a private server per call. The shared background service may
    // not reach a model server on the LAN.
    const args = ["run", "--agent", options.agent, "--format", "json", "--standalone", "--auto"];
    if (options.model !== "")
        args.push("--model", options.variant === "" ? options.model : `${options.model}#${options.variant}`);
    if (options.session !== "")
        args.push("--session", options.session);
    if (options.continue)
        args.push("--continue");
    for (const file of options.files)
        args.push("--file", file);
    args.push("--", `[supervisor task | role=${options.role} | cwd=${options.dir}]\n\n${options.prompt}\n\nReport using your required output format. If you cannot establish something,\nsay so explicitly rather than filling the gap with a plausible guess.`);
    if (!options.quiet) {
        process.stderr.write(`ds-worker: role=${options.role} model=${options.model === "" ? "OpenCode default" : options.model} dir=${options.dir} raw_log=${logs.raw}\n`);
    }
    const command = ["opencode", ...args];
    const run = await runWithWatchdog(sandbox === null ? command : sandboxCommand(command, sandbox), { cwd: options.dir, stdout: logs.raw, stderr: logs.err, ...(sandbox === null ? {} : { env: sandboxEnv(sandbox) }) }, { idle: options.idleTimeout, max: options.maxRuntime, progress: options.quiet ? 0 : options.progress });
    let code = run.code;
    let givenUp = run.givenUp;
    if (sandbox !== null && sandboxRefused(code, logs.err)) {
        givenUp = "sandbox";
        code = 3;
    }
    else if (readFileSync(logs.err, "utf8").includes("Falling back to default agent")) {
        process.stderr.write(`ds-worker: OpenCode ignored --agent ${options.agent} and ran the UNRESTRICTED default agent: discard the result and run install.sh (stderr: ${logs.err})\n`);
        givenUp = "unrestricted";
        code = 3;
    }
    const parsed = parseEvents(readFileSync(logs.raw, "utf8"));
    const stopped = givenUp === "" ? "" : stopSession(parsed.session);
    return { code, givenUp, stopped, changed: null, verifyRc: null, parsed };
}
// sandbox-exec exits 71 with "sandbox_apply: ..." when it cannot apply the profile, before the command starts.
function sandboxRefused(code, stderrLog) {
    return code === 71 && /^sandbox(_apply|-exec):/m.test(headLines(stderrLog, 5));
}
function report(options, run, logs, sandboxed) {
    const { parsed } = run;
    let outcome;
    let exit;
    if (run.givenUp === "unrestricted") {
        outcome = "UNRESTRICTED_AGENT";
        exit = 3;
    }
    else if (run.givenUp === "sandbox") {
        outcome = "SANDBOX_NOT_APPLIED";
        exit = 3;
    }
    else if (run.givenUp === "idle") {
        outcome = "IDLE_TIMEOUT";
        exit = 124;
    }
    else if (run.givenUp === "max-runtime") {
        outcome = "MAX_RUNTIME";
        exit = 124;
    }
    else if (run.givenUp === "interrupted") {
        outcome = "INTERRUPTED";
        exit = 130;
    }
    else if (run.code !== 0) {
        outcome = "FAILED";
        exit = 1;
    }
    else if (!options.report.every((part) => new RegExp(`(^|\\n)[ \\t]*${part}`).test(parsed.text)) || (options.role === "direct" && parsed.errors.length !== 0)) {
        outcome = "FINAL_ARTIFACT_MISSING";
        exit = 4;
    }
    else if (run.verifyRc !== null && run.verifyRc !== 0) {
        outcome = "VERIFY_FAILED";
        exit = 5;
    }
    else {
        outcome = "CLEAN_RESULT";
        exit = 0;
    }
    const status = { "0": "completed", "4": "completed_missing_final_artifact", "124": "timed_out_unknown" }[String(exit)] ?? "failed";
    return {
        role: options.role,
        outcome,
        exit,
        wrapper_exit: exit,
        status,
        agent: options.agent === "" ? null : options.agent,
        model: options.model === "" ? null : options.model,
        dir: options.dir,
        session: parsed.session,
        tools: parsed.tools,
        tokens: parsed.tokens,
        text: parsed.text,
        errors: parsed.errors,
        changed_files: run.changed,
        session_stop: run.stopped === "" ? null : run.stopped,
        raw_log: logs.raw,
        stderr_log: logs.err,
        verify: run.verifyRc === null ? null : { command: options.verify, exit: run.verifyRc, log: logs.verify },
        sandbox: sandboxed ? "seatbelt" : "none",
    };
}
async function main() {
    delete process.env.CDPATH;
    delete process.env.OPENCODE_CONFIG_CONTENT;
    const options = await parseArgs(process.argv.slice(2));
    const stateDir = resolve(callerDir(), options.config.DS_STATE_DIR);
    const runs = join(stateDir, "runs");
    mkdirSync(runs, { recursive: true, mode: 0o700 });
    chmodSync(runs, 0o700);
    const now = new Date();
    const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}-${process.pid}`;
    const log = join(runs, `${stamp}-${options.role}`);
    const raw = options.role === "direct" ? `${log}.json` : `${log}.ndjson`;
    const err = `${log}.stderr`;
    let top = "";
    let base = "";
    let before = null;
    let checkout = "";
    let worktreeDir = "";
    let sandbox = null;
    let run;
    let started = false;
    try {
        if (options.role === "worker") {
            if (options.config.DS_WORKER_SANDBOX !== "on" && options.config.DS_WORKER_SANDBOX !== "off") {
                throw new Refusal("DS_WORKER_SANDBOX must be on or off");
            }
            if (options.config.DS_WORKER_SANDBOX === "on" && process.platform !== "darwin") {
                throw new Refusal("DS_WORKER_SANDBOX=on needs macOS (sandbox-exec)");
            }
        }
        if (options.role === "worker") {
            if (options.worktree) {
                const prefixRun = spawnSync("git", ["-C", options.dir, "rev-parse", "--show-prefix"], { encoding: "utf8", maxBuffer: Infinity });
                if (prefixRun.status !== 0)
                    throw new Refusal("--worktree needs a git repository");
                const prefix = prefixRun.stdout.replace(/\n$/, "");
                const status = spawnSync("git", ["-C", options.dir, "status", "--porcelain"], { encoding: "utf8", maxBuffer: Infinity });
                if (status.stdout !== "" && !options.quiet) {
                    process.stderr.write(`ds-worker: uncommitted changes in ${options.dir} are not part of the worktree\n`);
                }
                checkout = options.dir;
                worktreeDir = join(stateDir, "worktrees", stamp);
                const added = spawnSync("git", ["-C", options.dir, "worktree", "add", "--quiet", "--detach", worktreeDir, "HEAD"], { stdio: ["ignore", "pipe", "inherit"], maxBuffer: Infinity });
                if (added.stdout.length > 0)
                    process.stderr.write(added.stdout);
                if (added.status !== 0)
                    throw new Refusal("could not create the worktree");
                let dir;
                try {
                    dir = realpathSync(join(worktreeDir, prefix));
                }
                catch {
                    throw new Refusal(`${prefix} is not in the last commit`);
                }
                if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory())
                    throw new Refusal(`${prefix} is not in the last commit`);
                options.dir = dir;
            }
            const here = realpathSync(options.dir);
            let home = "";
            try {
                home = realpathSync(process.env.HOME ?? "");
            }
            catch { }
            if (here === "/" || (home !== "" && here === home)) {
                throw new Refusal(`refusing to run a writing worker with --dir ${options.dir}`);
            }
            const toplevel = spawnSync("git", ["-C", options.dir, "rev-parse", "--show-toplevel"], { encoding: "utf8", maxBuffer: Infinity });
            if (toplevel.status === 0) {
                top = toplevel.stdout.replace(/\n$/, "");
                base = baseCommit(top);
                before = snapshot(top, base);
            }
        }
        if (options.role === "worker" && options.config.DS_WORKER_SANDBOX === "on") {
            try {
                sandbox = sandboxPaths(options.dir, stateDir, workerEndpoint(options.model));
            }
            catch (error) {
                throw new Refusal(`the worker sandbox could not be applied (${error instanceof Error ? error.message : String(error)}); set DS_WORKER_SANDBOX=off to run without it`, 3);
            }
            const problem = sandboxProblem(sandbox);
            if (problem !== null) {
                throw new Refusal(`the worker sandbox could not be applied (${problem}); set DS_WORKER_SANDBOX=off to run without it`, 3);
            }
        }
        run = options.role === "direct" ? await runDirect(options, { log, raw, err }) : await runOpenCode(options, { raw, err }, sandbox);
        started = true;
        if (options.role === "worker") {
            if (top !== "" && before !== null)
                run.changed = changedFiles(before, snapshot(top, base));
            if (options.verify !== "" && run.code === 0) {
                if (!options.quiet)
                    process.stderr.write(`ds-worker: verify: ${options.verify}\n`);
                const command = ["bash", "-c", `exec 2>&1; ${options.verify}`];
                const verify = await runWithWatchdog(sandbox === null ? command : sandboxCommand(command, sandbox), { cwd: options.dir, stdout: `${log}.verify`, stderr: `${log}.verify.stderr`, ...(sandbox === null ? {} : { env: sandboxEnv(sandbox) }) }, { idle: 0, max: options.maxRuntime, progress: options.quiet ? 0 : options.progress });
                // The command's own output is in the log (2>&1); what is left here came from sandbox-exec: keep it there.
                const launcher = readIfFile(`${log}.verify.stderr`);
                if (launcher !== null && launcher.length > 0)
                    appendFileSync(`${log}.verify`, launcher);
                const refused = sandbox !== null && sandboxRefused(verify.code, `${log}.verify.stderr`);
                rmSync(`${log}.verify.stderr`, { force: true });
                run.verifyRc = verify.code;
                run.givenUp = refused ? "sandbox" : verify.givenUp;
            }
        }
    }
    catch (error) {
        // Before the run starts, any error leaves nothing behind.
        if (!started && worktreeDir !== "") {
            spawnSync("git", ["-C", checkout, "worktree", "remove", "--force", worktreeDir], { stdio: "ignore" });
        }
        throw error;
    }
    const result = report(options, run, { raw, err, verify: `${log}.verify` }, sandbox !== null);
    if (options.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }
    else if (options.raw) {
        process.stdout.write(readFileSync(raw));
    }
    else {
        // Bash's $(...): all trailing newlines go, then one is printed.
        const text = result.text.replace(/\n+$/, "");
        if (text !== "")
            process.stdout.write(`${text}\n`);
        else {
            process.stderr.write(`ds-worker: no text output\n${headLines(err, 40)}`);
        }
        for (const error of result.errors)
            process.stderr.write(`${error}\n`);
        if (result.verify !== null && result.verify.exit !== 0)
            process.stderr.write(tailLines(result.verify.log, 20));
    }
    if (!options.quiet && !options.raw) {
        let summary = `--\nrole=${result.role} outcome=${result.outcome} exit=${result.exit} model=${result.model} session=${result.session} tools=${result.tools.length} raw_log=${result.raw_log}`;
        if (result.role === "worker") {
            const changed = result.changed_files === null ? "unknown (not a git repository)" : result.changed_files.join(", ");
            summary += `\nchanged_files=${changed} dir=${result.dir} sandbox=${result.sandbox}`;
        }
        if (result.verify !== null)
            summary += `\nverify exit=${result.verify.exit} log=${result.verify.log}`;
        if (result.session_stop !== null)
            summary += `\nsession_stop=${result.session_stop}`;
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
main().catch((error) => {
    if (error instanceof Refusal) {
        if (error.message !== "")
            process.stderr.write(`ds-worker: ${error.message}\n`);
        process.exitCode = error.code;
    }
    else {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`ds-worker: ${message}\n`);
        process.exitCode = 1;
    }
});
