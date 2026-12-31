import { buildRedactor, collectSecretValues } from "./config.mjs";
import { SAFE_ENV_NAME_RE } from "./detach-meta.mjs";
import { redactStatusPayloadJson } from "./detach-result-format.mjs";
import { DetachRefusalError } from "./detach-runs.mjs";
export function maskFlag(arg) {
    const eq = arg.indexOf("=");
    return eq >= 0 ? `${arg.slice(0, eq)}=...` : arg;
}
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
        const val = Object.hasOwn(env, meta.api_key_env) ? env[meta.api_key_env] : undefined;
        if (typeof val === "string" && val !== "")
            extra.push(val);
    }
    return buildRedactor(collectSecretValues(snapshot, env, extra));
}
export function formatJsonRedacted(value, redact) {
    return `${JSON.stringify(redactStatusPayloadJson(value, redact), null, 2)}\n`;
}
