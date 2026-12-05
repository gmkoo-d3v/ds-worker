// OpenCode v2 CLI adapter: what ds-worker, ds-doctor and install.sh need to know
// about its command line. tests/test_opencode_v2_contract.sh checks it against
// the real binary.
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jqString, parseJson } from "./io.mjs";
// OpenCode commands that answer at once, or have hung.
export function opencode(args, cwd) {
    let dir;
    try {
        dir = mkdtempSync(join(tmpdir(), "oc-"));
    }
    catch {
        return { ok: false, stdout: "" };
    }
    const file = join(dir, "stdout");
    try {
        const fd = openSync(file, "w");
        let status = null;
        try {
            status = spawnSync("opencode", args, {
                cwd,
                stdio: ["ignore", fd, "ignore"],
                timeout: 30000,
                killSignal: "SIGKILL",
                env: cwd ? { ...process.env, PWD: cwd } : process.env,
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
// The agents in `opencode debug agents` output, or null when it is not such a list.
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
// Prints `ok` when an agent may be used in a directory, else what is wrong.
// OpenCode can replace an unusable agent with the unrestricted default one, and a
// project can redefine an agent, so this reads the permissions in effect there:
// after the last deny-everything rule, only the role's own tools may be allowed.
export function checkAgent(agent, dir, access) {
    // Ask a private server first, like the one that will do the run. It starts cold,
    // and one that is still loading answers with a part of the list: on a busy
    // computer our agents were missing every time (2026-12-05). Then the background
    // service, which is warm but may be down, and which can be a second behind.
    let found = [];
    for (const server of ["--standalone", "", "--standalone", ""]) {
        const run = opencode(["debug", "agents", ...(server ? [server] : [])], dir);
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
// A field of an object, or null where jq's `.field?` would be empty.
function at(value, key) {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? value[key]
        : null;
}
// The events of a run, read as jq reads them: one line, one JSON value; lines
// that are not objects are skipped; a field of the wrong type is skipped.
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
// Ask the service to interrupt a session a run was given up on, and say what it did.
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
