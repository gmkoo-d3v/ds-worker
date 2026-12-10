import { readFileSync } from "node:fs";
import { asObject, at, jqString, parseJson, readIfFile } from "./io.mjs";
import { opencode } from "./opencode-cli.mjs";
function baseUrlIn(doc, provider) {
    const settings = at(at(at(at(doc, "providers"), provider), "settings"), "baseURL");
    const options = at(at(at(at(doc, "provider"), provider), "options"), "baseURL");
    return typeof settings === "string" ? settings : typeof options === "string" ? options : null;
}
function fromSources(json, provider) {
    let sources;
    try {
        sources = parseJson(json);
    }
    catch {
        return null;
    }
    if (!Array.isArray(sources))
        return null;
    let chosen = "";
    for (const source of sources)
        chosen = baseUrlIn(at(source, "info"), provider) ?? chosen;
    return chosen;
}
function fromGlobalFile(provider) {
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
    return baseUrlIn(doc, provider) ?? "";
}
export function parseEndpoint(raw) {
    if (raw === "" || /[\r\n\0]/.test(raw))
        return null;
    let url;
    try {
        url = new URL(raw);
    }
    catch {
        return null;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:")
        return null;
    if (url.hostname === "" || url.port === "0")
        return null;
    const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
        return null;
    url.hash = "";
    const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
    return { url, scheme: url.protocol === "https:" ? "https" : "http", loopback, port };
}
export function endpointPath(parsed, suffix) {
    const target = new URL(parsed.url.href);
    target.hash = "";
    const base = target.pathname.replace(/\/+$/, "");
    target.pathname = `${base}/${suffix.replace(/^\/+/, "")}`;
    return target.href;
}
export function describeEndpoint(parsed) {
    return `${parsed.scheme} (${parsed.loopback ? "loopback" : "remote"}, port ${parsed.port})`;
}
export function providerBaseUrl(provider, cwd) {
    const config = opencode(["debug", "config", "--standalone"], cwd);
    const chosen = (config.ok ? fromSources(config.stdout, provider) : null) ?? fromGlobalFile(provider);
    return chosen.replace(/\{env:([^}]*)\}/g, (_, name) => process.env[name] ?? "");
}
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
function firstTruthy(...values) {
    for (const value of values) {
        if (value !== null && value !== undefined && value !== false)
            return value;
    }
    return values[values.length - 1];
}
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
