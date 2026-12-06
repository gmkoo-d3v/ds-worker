import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jqString, parseJson } from "./io.mjs";
export function opencode(args, cwd, wrap, env) {
    let dir;
    try {
        dir = mkdtempSync(join(env?.TMPDIR ?? tmpdir(), "oc-"));
    }
    catch {
        return { ok: false, stdout: "" };
    }
    const file = join(dir, "stdout");
    const command = wrap === undefined ? ["opencode", ...args] : wrap(["opencode", ...args]);
    try {
        const fd = openSync(file, "w");
        let status = null;
        try {
            status = spawnSync(command[0] ?? "", command.slice(1), {
                cwd,
                stdio: ["ignore", fd, "ignore"],
                timeout: 30000,
                killSignal: "SIGKILL",
                env: { ...process.env, ...env, ...(cwd ? { PWD: cwd } : {}) },
            }).status;
        }
        finally {
            closeSync(fd);
        }
        return { ok: status === 0, stdout: readFileSync(file, "utf8") };
    }
    catch {
        return { ok: false, stdout: "" };
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
function agents(json) {
    try {
        const list = parseJson(json);
        const items = Array.isArray(list) ? list : typeof list === "object" && list !== null ? Object.values(list) : [];
        return items.every((item) => typeof item === "object") ? items : null;
    }
    catch {
        return null;
    }
}
export function checkAgent(agent, dir, access, wrap, env) {
    let found = [];
    for (let attempt = 0; attempt < 4; attempt += 1) {
        const run = opencode(["debug", "agents", "--standalone"], dir, wrap, env);
        found = (run.ok && agents(run.stdout)?.filter((item) => item?.name === agent)) || [];
        if (found.length > 0)
            break;
    }
    const tools = ["read", "glob", "grep", "list", "lsp", ...(access === "write" ? ["edit", "shell"] : [])];
    const [current] = found;
    if (found.length > 1)
        return "is defined more than once";
    if (current?.mode === "subagent")
        return "is mode=subagent, which `opencode run` cannot use (run install.sh)";
    const rules = current?.permissions;
    if (!Array.isArray(rules) || !rules.every((rule) => rule === null || typeof rule === "object")) {
        return "is not listed by `opencode debug agents` (run install.sh; in a sandbox or on a busy computer that command can fail)";
    }
    const deny = rules.map((rule) => at(rule, "action") === "*" && at(rule, "resource") === "*" && at(rule, "effect") === "deny").lastIndexOf(true);
    const extra = rules.slice(deny + 1).filter((rule) => at(rule, "effect") !== "deny" && !tools.includes(at(rule, "action")));
    return current?.mode != null && deny >= 0 && extra.length === 0
        ? "ok"
        : "has more permissions here than its role allows (run install.sh, or look for an agent of the same name in this project)";
}
function asObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
}
function at(value, key) {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? value[key]
        : null;
}
export function parseEvents(ndjson) {
    const events = [];
    for (const line of ndjson.split("\n")) {
        let value;
        try {
            value = parseJson(line);
        }
        catch {
            continue;
        }
        const event = asObject(value);
        if (event !== null)
            events.push(event);
    }
    let session = null;
    const tools = [];
    let tokens = null;
    const texts = [];
    const errors = [];
    for (const event of events) {
        if (event.sessionID !== null && event.sessionID !== undefined && event.sessionID !== false)
            session = event.sessionID;
        if (event.type === "tool_use" || event.type === "tool") {
            const tool = asObject(event.part)?.tool;
            tools.push(tool === null || tool === undefined || tool === false ? "unknown" : tool);
        }
        if (event.type === "step_finish") {
            const value = asObject(event.part)?.tokens;
            if (value !== null && value !== undefined && value !== false)
                tokens = value;
        }
        if (event.type === "text") {
            const text = asObject(event.part)?.text;
            if (text === null || text === undefined || text === false)
                texts.push("");
            else if (typeof text === "string")
                texts.push(text);
        }
        if (event.type === "error") {
            const error = event.error;
            const message = asObject(error)?.message;
            const chosen = message !== null && message !== undefined && message !== false ? message
                : error !== null && error !== undefined && error !== false ? error : "error";
            errors.push(jqString(chosen));
        }
    }
    return { session, tools, tokens, text: texts.join("\n"), errors };
}
export function stopSession(id) {
    if (id === null || id === "")
        return "no_session";
    const status = opencode(["service", "status"]).stdout.split("\n")[0] ?? "";
    if (!status.startsWith("http"))
        return "no_service";
    const reply = opencode(["api", "session.interrupt", "--param", `sessionID=${id}`]);
    if (!reply.ok)
        return "failed";
    const active = opencode(["api", "session.active"]);
    if (!active.ok)
        return "failed";
    if (active.stdout.includes(`"${id}"`))
        return "still_running";
    let parsed;
    try {
        parsed = parseJson(reply.stdout);
    }
    catch {
        parsed = null;
    }
    return at(parsed, "interrupted") === true ? "interrupted" : "not_running";
}
