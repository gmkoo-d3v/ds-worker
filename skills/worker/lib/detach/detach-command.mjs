import { envValues } from "../platform/io.mjs";
import { maskFlag } from "../platform/guards.mjs";
import { buildRedactor, collectSecretValues } from "../config/config.mjs";
import { SAFE_ENV_NAME_RE } from "./detach-meta.mjs";
import { redactStatusPayloadJson } from "./detach-result-format.mjs";
import { DetachRefusalError } from "./detach-runs.mjs";
export { maskFlag };
export function parseRunArgs(command, args, ctx) {
    let runArg = "";
    let json = false;
    for (const arg of args) {
        if (arg === "-h" || arg === "--help") {
            if (ctx.onHelp)
                ctx.onHelp();
            throw new DetachRefusalError("", 2);
        }
        else if (arg === "--json") {
            json = true;
        }
        else if (arg.startsWith("-")) {
            throw new DetachRefusalError(`${command}: unknown option '${maskFlag(arg)}'`, 2);
        }
        else if (runArg !== "") {
            throw new DetachRefusalError(`${command}: give one run`, 2);
        }
        else {
            runArg = arg;
        }
    }
    if (runArg === "") {
        throw new DetachRefusalError(`${command}: give the run ID or path`, 2);
    }
    return { runArg, json };
}
export function buildSubcommandRedactor(snapshot, env, meta) {
    const extra = [];
    if (meta?.api_key_env && SAFE_ENV_NAME_RE.test(meta.api_key_env)) {
        extra.push(...envValues(env, meta.api_key_env));
    }
    return buildRedactor(collectSecretValues(snapshot, env, extra));
}
export function formatJsonRedacted(value, redact) {
    return `${JSON.stringify(redactStatusPayloadJson(value, redact), null, 2)}\n`;
}
