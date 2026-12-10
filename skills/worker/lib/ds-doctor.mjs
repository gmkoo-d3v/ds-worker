import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { KEYS, configPath, loadConfig, setting } from "./config.mjs";
import { authConfig, describeEndpoint, endpointPath, parseEndpoint, providerBaseUrl } from "./direct-call.mjs";
import { callerDir, insideFolder, onPath, readIfFile, settle } from "./io.mjs";
import { Interrupted, checkAgent, opencode } from "./opencode-cli.mjs";
import { loadProfile, sandboxPaths, sandboxProblem, workerEndpoint } from "./sandbox.mjs";
const SKILL = fileURLToPath(new URL("..", import.meta.url));
const OFF = "DS_WORKER_SANDBOX=off removes every boundary of the worker; ask the user first";
const cancel = new AbortController();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(signal, () => cancel.abort());
async function stopped() {
    await settle();
    return cancel.signal.aborted;
}
async function doctor(args) {
    if (args.length > 1 || (args.length === 1 && args[0] !== "--config")) {
        console.error("usage: ds-doctor [--config]");
        return 2;
    }
    console.log(`config: ${configPath}`);
    for (const key of KEYS) {
        const { value, source } = setting(key);
        const shown = key === "DS_MODEL_ENDPOINT" ? (value === "" ? "(unset)" : "(set)") : value;
        console.log(`  ${key.padEnd(20)} ${shown.padEnd(32)} ${source}`);
    }
    const configText = readIfFile(configPath);
    if (configText !== null) {
        const found = configText.toString("utf8").split("\n")
            .map((line) => /^\s*(DS_[A-Z_]*)\s*=.*/.exec(line)?.[1])
            .filter((key) => key !== undefined);
        for (const key of [...new Set(found)].sort()) {
            if (!KEYS.includes(key))
                console.log(`unused: ${key} (no longer a setting; delete the line)`);
        }
    }
    if (args[0] === "--config")
        return 0;
    delete process.env.OPENCODE_CONFIG_CONTENT;
    delete process.env.CDPATH;
    const config = loadConfig();
    let failed = false;
    const report = (what, ok) => {
        console.log(`${ok ? "ok    " : "FAIL  "}${what}`);
        if (!ok)
            failed = true;
    };
    for (const tool of ["curl", "git", "opencode"])
        report(`${tool} is on PATH`, onPath(tool));
    report("DS_MODEL is set (install.sh --model)", config.DS_MODEL !== "");
    const stateDir = resolve(callerDir(), config.DS_STATE_DIR);
    const here = process.cwd();
    const inState = insideFolder(here, stateDir) || insideFolder(callerDir(), stateDir);
    if (inState) {
        report(`OpenCode checks skipped: this folder is inside DS_STATE_DIR (${stateDir}), whose files may come from a worker and would load into OpenCode; run ds-doctor in another folder`, false);
    }
    else {
        const models = opencode(["models", "--standalone"], here).stdout;
        for (const model of [config.DS_MODEL, config.DS_MODEL_CRITIC]) {
            if (model !== "")
                report(`opencode models lists ${model}`, models.split("\n").includes(model));
        }
    }
    const configHome = process.env.XDG_CONFIG_HOME || `${process.env.HOME ?? ""}/.config`;
    for (const agent of ["ds-explorer", "ds-reviewer", "doc-critic", "ds-worker"]) {
        const access = agent === "ds-worker" ? "write" : "read-only";
        if (!inState) {
            let answer;
            try {
                answer = await checkAgent(agent, here, access, cancel.signal);
            }
            catch (error) {
                if (error instanceof Interrupted)
                    return 130;
                throw error;
            }
            report(`agent ${agent}: ${answer}`, answer === "ok");
        }
        const file = join(configHome, "opencode", "agent", `${agent}.md`);
        const copy = join(SKILL, "agents", `${agent}.md`);
        const notLink = lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() !== true;
        const installed = notLink ? readIfFile(file) : null;
        const current = readIfFile(copy);
        const same = installed !== null && current !== null && installed.equals(current);
        report(`agent ${agent} is the current version, not a link (install.sh updates it)`, notLink && same);
    }
    const refs = readdirSync(join(SKILL, "references")).filter((name) => name.endsWith(".md") && !name.startsWith(".")).sort();
    const skillFiles = ["SKILL.md", ...refs.map((name) => join("references", name))];
    const skillOk = skillFiles.every((rel) => {
        const copy = join(configHome, "opencode", "skills", "worker", rel);
        const notLink = lstatSync(copy, { throwIfNoEntry: false })?.isSymbolicLink() !== true;
        const installed = notLink ? readIfFile(copy) : null;
        const current = readIfFile(join(SKILL, rel));
        return notLink && installed !== null && current !== null && installed.equals(current);
    });
    report("OpenCode skill worker is the current version, not a link (install.sh updates it)", skillOk);
    let endpoint = "";
    let run = "";
    let workerUrl = "";
    let paths = null;
    let broken = false;
    const sandboxStep = (step) => () => {
        if (broken)
            return;
        try {
            step();
        }
        catch (error) {
            broken = true;
            report(`the worker sandbox can be applied: ${error instanceof Error ? error.message : String(error)} (${OFF})`, false);
        }
    };
    const tail = [
        () => { endpoint = config.DS_MODEL_ENDPOINT || (inState ? "" : providerBaseUrl(config.DS_MODEL.split("/")[0] ?? "", callerDir())); },
        () => {
            if (endpoint === "") {
                console.log("--    direct: no endpoint configured");
                return;
            }
            const parsed = parseEndpoint(endpoint);
            if (parsed === null) {
                report("the model server endpoint is a valid http:// or https:// URL", false);
                return;
            }
            const auth = authConfig(config.DS_MODEL_API_KEY_ENV);
            if (auth === null) {
                report(`DS_MODEL_API_KEY_ENV names '${config.DS_MODEL_API_KEY_ENV}', which is unset or not a variable name`, false);
                return;
            }
            const ok = spawnSync("curl", ["-q", "--globoff", "-sSf", "-m", "5", "--proto", "=http,https", "--proto-redir", "=http,https", "-K", "-", "--url", endpointPath(parsed, "models")], {
                input: auth === "" ? "" : `${auth}\n`,
                stdio: ["pipe", "ignore", "ignore"],
            }).status === 0;
            report(`the model server answers (${describeEndpoint(parsed)})`, ok);
        },
    ];
    if (config.DS_WORKER_SANDBOX === "off") {
        tail.push(() => { console.log("--    worker sandbox: off"); });
    }
    else if (config.DS_WORKER_SANDBOX === "on" && !inState) {
        tail.push(sandboxStep(() => {
            run = mkdtempSync(join(tmpdir(), "ds-doctor-"));
            for (const name of ["work", "tmp", "opencode"])
                mkdirSync(join(run, name));
            workerUrl = workerEndpoint(config.DS_MODEL, callerDir());
        }), sandboxStep(() => { paths = sandboxPaths(run, workerUrl); }), sandboxStep(() => {
            if (paths === null)
                return;
            const problem = sandboxProblem(paths, loadProfile());
            report(`the worker sandbox can be applied${problem === null ? "" : `: ${problem} (${OFF})`}`, problem === null);
        }));
    }
    else if (config.DS_WORKER_SANDBOX !== "on") {
        tail.push(() => { report("DS_WORKER_SANDBOX must be on or off", false); });
    }
    try {
        for (const step of tail) {
            if (await stopped())
                return 130;
            step();
        }
    }
    finally {
        if (run !== "")
            rmSync(run, { recursive: true, force: true });
    }
    return failed ? 1 : 0;
}
const ignoreEpipe = (error) => {
    if (error.code !== "EPIPE")
        throw error;
};
process.stdout.on("error", ignoreEpipe);
process.stderr.on("error", ignoreEpipe);
doctor(process.argv.slice(2)).then(async (code) => {
    process.exitCode = (await stopped()) ? 130 : code;
}).catch((thrown) => {
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    console.error(`ds-doctor: ${message}`);
    process.exitCode = 1;
});
