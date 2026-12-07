import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asObject, at, headLines, jqString, parseJson, readRegular, settle } from "./io.mjs";
import { runWithWatchdog } from "./process-watchdog.mjs";
export class LaunchRefused extends Error {
}
export class Interrupted extends Error {
}
export function launchRefusal(code, stderrHead) {
    if (code !== 71)
        return null;
    return /^sandbox(_apply|-exec):.*$/m.exec(stderrHead)?.[0] ?? null;
}
export function opencode(args, cwd) {
    let dir;
    try {
        dir = mkdtempSync(join(tmpdir(), "oc-"));
    }
    catch {
        return { ok: false, status: null, stdout: "", stderr: "" };
    }
    const file = join(dir, "stdout");
    const errFile = join(dir, "stderr");
    const where = cwd ?? dir;
    try {
        const fd = openSync(file, "w");
        const errFd = openSync(errFile, "w");
        let status = null;
        try {
            status = spawnSync("opencode", args, {
                cwd: where,
                stdio: ["ignore", fd, errFd],
                timeout: 30000,
                killSignal: "SIGKILL",
                env: { ...process.env, PWD: where },
            }).status;
        }
        finally {
            closeSync(fd);
            closeSync(errFd);
        }
        return { ok: status === 0, status, stdout: readFileSync(file, "utf8"), stderr: headLines(errFile, 5) };
    }
    catch {
        return { ok: false, status: null, stdout: "", stderr: "" };
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
const OUTPUT_MAX = 16 * 1024 * 1024;
async function listAgents(dir, wrap, env, scratch) {
    const failed = { status: null, givenUp: "", stdout: "", stderr: "" };
    let tmp;
    try {
        tmp = mkdtempSync(join(scratch ?? tmpdir(), "oc-"));
    }
    catch {
        return failed;
    }
    let givenUp = "";
    try {
        const stdout = join(tmp, "stdout");
        const stderr = join(tmp, "stderr");
        const command = ["opencode", "debug", "agents", "--standalone"];
        const run = await runWithWatchdog(wrap === undefined ? command : wrap(command), { cwd: dir, stdout, stderr, ...(env === undefined ? {} : { env }) }, { idle: 0, max: 30, progress: 0 });
        givenUp = run.givenUp;
        if (givenUp !== "")
            return { ...failed, status: run.code, givenUp };
        const head = (readRegular(stderr, 64 * 1024) ?? "").split("\n").slice(0, 5).join("\n");
        return { status: run.code, givenUp, stdout: readRegular(stdout, OUTPUT_MAX) ?? "", stderr: head };
    }
    catch {
        return { ...failed, givenUp };
    }
    finally {
        try {
            rmSync(tmp, { recursive: true, force: true });
        }
        catch {
            process.stderr.write(`ds-worker: could not remove ${tmp}\n`);
        }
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
export async function checkAgent(agent, dir, access, wrap, env, scratch) {
    let interrupted = false;
    const interrupt = () => { interrupted = true; };
    for (const signal of SIGNALS)
        process.on(signal, interrupt);
    try {
        let found = [];
        for (let attempt = 0; attempt < 4; attempt += 1) {
            await settle();
            if (interrupted)
                throw new Interrupted("the agent check was interrupted");
            const run = await listAgents(dir, wrap, env, scratch);
            if (run.givenUp === "interrupted")
                throw new Interrupted("the agent check was interrupted");
            const refused = wrap === undefined ? null : launchRefusal(run.status, run.stderr);
            if (refused !== null)
                throw new LaunchRefused(refused);
            found = (run.status === 0 && agents(run.stdout)?.filter((item) => item?.name === agent)) || [];
            if (found.length > 0)
                break;
        }
        await settle();
        if (interrupted)
            throw new Interrupted("the agent check was interrupted");
        return verdict(found, access);
    }
    finally {
        for (const signal of SIGNALS)
            process.off(signal, interrupt);
    }
}
function verdict(found, access) {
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
