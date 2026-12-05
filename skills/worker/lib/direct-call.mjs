// The direct role: one chat request to an OpenAI-compatible endpoint. Nothing
// here calls OpenCode, so it keeps working when that CLI changes.
import { readFileSync } from "node:fs";
import { jqString, parseJson, readIfFile } from "./io.mjs";
function at(value, key) {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? value[key]
        : null;
}
function asObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
}
// The provider's baseURL in opencode.jsonc, which allows comments and trailing
// commas; both are stripped outside string literals so "http://host" survives.
export function providerBaseUrl(provider) {
    const home = process.env.HOME ?? "";
    const cfg = `${process.env.XDG_CONFIG_HOME || `${home}/.config`}/opencode/opencode.jsonc`;
    const buffer = readIfFile(cfg);
    if (buffer === null)
        return "";
    const text = buffer.toString("utf8")
        .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, quoted) => quoted ?? "")
        .replace(/("(?:\\.|[^"\\])*")|,(\s*[\]}])/g, (_, quoted, close) => quoted ?? close ?? "");
    let doc;
    try {
        doc = parseJson(text);
    }
    catch {
        return "";
    }
    const first = at(at(at(at(doc, "providers"), provider), "settings"), "baseURL");
    const second = at(at(at(at(doc, "provider"), provider), "options"), "baseURL");
    const chosen = first === null || first === undefined || first === false ? second : first;
    return typeof chosen === "string" ? chosen : "";
}
// The endpoint's API key as a curl config line. It comes from the environment
// variable that DS_MODEL_API_KEY_ENV names and is fed to curl on stdin, so it
// reaches neither the config file nor the process list.
export function authConfig(keyEnv) {
    if (keyEnv === "")
        return "";
    if (/[^A-Za-z0-9_]/.test(keyEnv) || /^[0-9]/.test(keyEnv))
        return null;
    const key = (process.env[keyEnv] ?? "").replace(/\s/g, "");
    if (key === "")
        return null;
    const escaped = key.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `header = "Authorization: Bearer ${escaped}"`;
}
const SYSTEM = "You are a read-only analyst working for a supervisor. You have no tools: you cannot open files, run commands or browse. Everything you may rely on is in the user message, including any attached files. Quote file paths and lines exactly as given. If the material does not establish something, say so explicitly instead of guessing.";
export function directRequest(model, prompt, files) {
    let user = `[supervisor task | role=direct | no tools]\n\n${prompt}`;
    for (const file of files) {
        user += `\n\n--- attached file: ${file} ---\n\`\`\`\n${readFileSync(file, "utf8")}\n\`\`\``;
    }
    return JSON.stringify({
        model,
        stream: false,
        messages: [
            { role: "system", content: SYSTEM },
            { role: "user", content: user },
        ],
    });
}
// jq's //: the first value that is neither null nor false.
function firstTruthy(...values) {
    for (const value of values) {
        if (value !== null && value !== undefined && value !== false)
            return value;
    }
    return values[values.length - 1];
}
// The reply in the shape ds-worker builds from an OpenCode run; tolerates a body
// that is empty or not JSON.
export function parseReply(body, http, curlError) {
    let parsed;
    try {
        parsed = parseJson(body);
    }
    catch {
        parsed = null;
    }
    const $body = asObject(parsed) ?? {};
    const first = Array.isArray($body.choices) ? $body.choices[0] : null;
    const $choice = asObject(first) ?? {};
    const content = asObject($choice.message)?.content;
    const text = (typeof content === "string" ? content : "").replace(/^\s+/, "").replace(/\s+$/, "");
    const tokens = $body.usage ?? null;
    const finishReason = $choice.finish_reason;
    const error = $body.error;
    let errors;
    if (!http.startsWith("2")) {
        const reason = firstTruthy(asObject(error)?.message, $body.detail, body + curlError);
        errors = [`HTTP ${http}: ${[...jqString(reason)].slice(0, 500).join("")}`];
    }
    else if (error !== null && error !== undefined && error !== false) {
        errors = [jqString(firstTruthy(asObject(error)?.message, error))];
    }
    else if (text === "" || finishReason === "length" || finishReason === "content_filter") {
        const shown = finishReason === null || finishReason === undefined || finishReason === false ? "none" : jqString(finishReason);
        errors = [`no complete reply (finish_reason: ${shown})`];
    }
    else {
        errors = [];
    }
    return { session: null, tools: [], tokens, text, errors };
}
