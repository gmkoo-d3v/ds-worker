// ds-doctor — show the settings in effect and check that delegation can work.
//
//   ds-doctor [--config]        (--config: only the settings)
import { accessSync, constants, lstatSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { KEYS, configPath, loadConfig, setting } from "./config.mjs";
import { authConfig, providerBaseUrl } from "./direct-call.mjs";
import { checkAgent, opencode } from "./opencode-cli.mjs";
const SKILL = fileURLToPath(new URL("..", import.meta.url));
function onPath(tool) {
    return (process.env.PATH ?? "").split(delimiter).some((folder) => {
        const file = join(folder || ".", tool);
        if (!statSync(file, { throwIfNoEntry: false })?.isFile())
            return false;
        try {
            accessSync(file, constants.X_OK);
            return true;
        }
        catch {
            return false;
        }
    });
}
const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== "--config")) {
    console.error("usage: ds-doctor [--config]");
    process.exitCode = 2;
}
else {
    console.log(`config: ${configPath}`);
    for (const key of KEYS) {
        const { value, source } = setting(key);
        console.log(`  ${key.padEnd(20)} ${value.padEnd(32)} ${source}`);
    }
    if (statSync(configPath, { throwIfNoEntry: false })?.isFile()) {
        const found = readFileSync(configPath, "utf8").split("\n")
            .map((line) => /^\s*(DS_[A-Z_]*)\s*=.*/.exec(line)?.[1])
            .filter((key) => key !== undefined);
        for (const key of [...new Set(found)].sort()) {
            if (!KEYS.includes(key))
                console.log(`unused: ${key} (no longer a setting; delete the line)`);
        }
    }
    if (args[0] !== "--config") {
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
        const models = opencode(["models", "--standalone"]).stdout;
        for (const model of [config.DS_MODEL, config.DS_MODEL_CRITIC]) {
            if (model !== "")
                report(`opencode models lists ${model}`, models.split("\n").includes(model));
        }
        const configHome = process.env.XDG_CONFIG_HOME || `${process.env.HOME ?? ""}/.config`;
        for (const agent of ["ds-explorer", "ds-reviewer", "doc-critic", "ds-worker"]) {
            const access = agent === "ds-worker" ? "write" : "read-only";
            const answer = checkAgent(agent, process.cwd(), access);
            report(`agent ${agent}: ${answer}`, answer === "ok");
            const file = join(configHome, "opencode", "agent", `${agent}.md`);
            const copy = join(SKILL, "agents", `${agent}.md`);
            const notLink = lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() !== true;
            let same = false;
            try {
                same = readFileSync(file).equals(readFileSync(copy));
            }
            catch {
                same = false;
            }
            report(`agent ${agent} is the current version, not a link (install.sh updates it)`, notLink && same);
        }
        const endpoint = config.DS_MODEL_ENDPOINT || providerBaseUrl(config.DS_MODEL.split("/")[0] ?? "");
        if (endpoint === "")
            console.log("--    direct: no endpoint configured");
        else {
            const auth = authConfig(config.DS_MODEL_API_KEY_ENV);
            const ok = auth !== null && spawnSync("curl", ["-q", "-sSf", "-m", "5", "-K", "-", `${endpoint.replace(/\/$/, "")}/models`], {
                input: auth === "" ? "" : `${auth}\n`,
                stdio: ["pipe", "ignore", "ignore"],
            }).status === 0;
            report(`the model server answers at ${endpoint}`, ok);
        }
        process.exitCode = failed ? 1 : 0;
    }
}
