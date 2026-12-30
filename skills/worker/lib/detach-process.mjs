import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { IS_WIN32, absent, foldPath } from "./io.mjs";
const MAX_PID = 2_147_483_647;
const SAFE_RUN_ID_RE = /^[A-Za-z0-9._-]+$/;
export const DETACHED_ROLES = new Set(["explorer", "reviewer", "worker", "critic", "direct"]);
const NODE_EVAL_FLAGS = new Set(["-e", "--eval", "-p", "--print", "-i", "--interactive", "-c", "--check"]);
const NODE_VALUE_FLAGS = new Set([
    "-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions",
    "--env-file", "--env-file-if-exists", "--input-type", "--title", "--redirect-warnings",
    "--diagnostic-dir", "--openssl-config", "--icu-data-dir", "--unhandled-rejections",
    "--dns-result-order", "--disable-proto", "--max-old-space-size", "--report-directory",
    "--report-filename", "--report-signal", "--cpu-prof-dir", "--heap-prof-dir",
    "--heapsnapshot-signal", "--trace-event-categories", "--trace-event-file-pattern",
    "--experimental-policy", "--policy-integrity", "--secure-heap", "--secure-heap-min",
    "--watch-path", "--network-family-autoselection-attempt-timeout",
    "--es-module-specifier-resolution",
]);
const DS_WORKER_VALUE_FLAGS = new Set([
    "--file", "--model", "--endpoint", "--api-key-env", "--effort", "--wire",
    "--max-runtime", "--dir", "--variant", "--idle-timeout", "--verify", "--progress-interval",
]);
const DS_WORKER_BOOL_FLAGS = new Set(["--json", "--fail-on-verdict", "--quiet", "--allow-dotenv"]);
const PS_SCRIPT_SUFFIX_RE = /[\\/](?:ds-worker(?:\.mjs|\.mts)?)(?=\s|$)/g;
const PS_PATH_BOUNDARY_RE = /\s(?:[\\/]|--?[A-Za-z]|[A-Za-z]:\\|\.\.?[\\/])/;
const PS_SECOND_PATH_RE = /\s(?:[\\/]|\.\.?[\\/]|[A-Za-z]:\\)/;
const PS_PREFIX_SCRIPT_EXT_RE = /\.(?:m?js|cjs|m?ts|cts|sh|py|rb|pl|exe)\s/i;
const PS_DASH_SEGMENT_RE = /\s--?[A-Za-z]/;
export function isSafeRunId(id) {
    if (id === "" || id.length > 200)
        return false;
    if (id === "." || id === ".." || id.includes(".."))
        return false;
    return SAFE_RUN_ID_RE.test(id);
}
export function isPidAlive(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid > MAX_PID)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        return error.code !== "ESRCH";
    }
}
function isNodeExecutable(token) {
    const base = token.split(/[\\/]/).pop()?.toLowerCase() ?? "";
    return base === "node" || base === "node.exe" || /^node\d+(?:\.\d+)*$/.test(base);
}
function isDsWorkerScript(token) {
    const base = token.split(/[\\/]/).pop() ?? "";
    return base === "ds-worker" || base === "ds-worker.mjs" || base === "ds-worker.mts";
}
function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function readNextWsToken(text, start) {
    let i = start;
    while (i < text.length && /\s/.test(text[i]))
        i += 1;
    if (i >= text.length)
        return null;
    let j = i;
    while (j < text.length && !/\s/.test(text[j]))
        j += 1;
    return { token: text.slice(i, j), next: j };
}
export function parsePsStatAndField(stdout) {
    const trimmed = stdout.trim();
    if (trimmed === "")
        return null;
    const match = /^(\S+)(?:\s+([\s\S]+))?$/.exec(trimmed);
    if (match === null)
        return null;
    return { stat: match[1], field: (match[2] ?? "").trim() };
}
function isPathPrefixToken(token) {
    return token.startsWith("/")
        || token.startsWith("./")
        || token.startsWith("../")
        || /^[A-Za-z]:\\/.test(token);
}
function stripNodeExecutableFromPsArgs(argsText, comm) {
    const trimmedArgs = argsText.trim();
    if (trimmedArgs === "")
        return null;
    if (comm !== undefined) {
        const trimmedComm = comm.trim();
        if (trimmedComm === "" || !isNodeExecutable(trimmedComm))
            return null;
        if (trimmedArgs.startsWith(trimmedComm)
            && trimmedArgs.length > trimmedComm.length
            && /\s/.test(trimmedArgs[trimmedComm.length])) {
            return trimmedArgs.slice(trimmedComm.length).trimStart();
        }
        // Fallback when ps `comm` is basename-only (e.g. Linux "node") while `args` has the full path.
        if (!trimmedComm.includes("/") && !trimmedComm.includes("\\")) {
            const re = new RegExp(`^([^\\0]+?[\\\\/]${escapeRegExp(trimmedComm)})(?=\\s)`);
            const m = re.exec(trimmedArgs);
            if (m !== null && !PS_PATH_BOUNDARY_RE.test(m[1])) {
                return trimmedArgs.slice(m[1].length).trimStart();
            }
        }
        return null;
    }
    const first = readNextWsToken(trimmedArgs, 0);
    if (first !== null && isNodeExecutable(first.token)) {
        return trimmedArgs.slice(first.next).trimStart();
    }
    const exeRe = /^((?:\/|\.\.?\/|[A-Za-z]:\\)[^\0]*?[\\/](?:node(?:\.exe|\d+(?:\.\d+)*)?))(?=\s)/i;
    const exeMatch = exeRe.exec(trimmedArgs);
    if (exeMatch !== null && !PS_PATH_BOUNDARY_RE.test(exeMatch[1])) {
        return trimmedArgs.slice(exeMatch[1].length).trimStart();
    }
    return null;
}
function consumePathFlagContinuation(text, start) {
    let pos = start;
    for (;;) {
        const peek = readNextWsToken(text, pos);
        if (peek === null)
            break;
        if (peek.token.startsWith("-")
            || isPathPrefixToken(peek.token)
            || isDsWorkerScript(peek.token)
            || (!peek.token.includes("/") && !peek.token.includes("\\"))) {
            break;
        }
        pos = peek.next;
    }
    return pos;
}
function skipNodeFlagsInPsArgs(afterExe) {
    let pos = 0;
    for (;;) {
        const next = readNextWsToken(afterExe, pos);
        if (next === null)
            return null;
        const tok = next.token;
        if (tok === "--") {
            pos = next.next;
            break;
        }
        if (!tok.startsWith("-")) {
            break;
        }
        if (NODE_EVAL_FLAGS.has(tok) || tok.startsWith("--eval=") || tok.startsWith("--print=")) {
            return null;
        }
        if (NODE_VALUE_FLAGS.has(tok)) {
            const val = readNextWsToken(afterExe, next.next);
            if (val === null)
                return null;
            pos = isPathPrefixToken(val.token)
                ? consumePathFlagContinuation(afterExe, val.next)
                : val.next;
            continue;
        }
        if (tok.startsWith("--")) {
            const eq = tok.indexOf("=");
            if (eq > 2 && isPathPrefixToken(tok.slice(eq + 1))) {
                pos = consumePathFlagContinuation(afterExe, next.next);
                continue;
            }
            pos = next.next;
            continue;
        }
        return null;
    }
    return afterExe.slice(pos).trimStart();
}
function isAbsoluteScriptPath(p) {
    if (p.startsWith("/") || /^[A-Za-z]:\\/.test(p))
        return true;
    if (p.startsWith("\\\\") && !p.startsWith("\\\\.\\") && !p.startsWith("\\\\?\\")) {
        const parts = p.slice(2).split("\\");
        return parts.length >= 3 && parts.every((seg) => seg !== "" && seg !== "." && seg !== "..");
    }
    return false;
}
function matchesDsWorkerFlagsAndRun(afterScript, run) {
    const roleTok = readNextWsToken(afterScript, 0);
    if (roleTok === null || !DETACHED_ROLES.has(roleTok.token))
        return false;
    const flagTok = readNextWsToken(afterScript, roleTok.next);
    if (flagTok === null || flagTok.token !== "--internal-detached-run")
        return false;
    const runTok = readNextWsToken(afterScript, flagTok.next);
    return runTok !== null && runTok.token === run;
}
export function classifyDetachedRunPsArgs(argsText, run, comm, expectedScriptPath) {
    if (!isSafeRunId(run))
        return "mismatch";
    const afterExe = stripNodeExecutableFromPsArgs(argsText, comm);
    if (afterExe === null)
        return "mismatch";
    const fromScript = skipNodeFlagsInPsArgs(afterExe);
    if (fromScript === null || fromScript === "")
        return "mismatch";
    if (expectedScriptPath !== undefined && expectedScriptPath !== "") {
        if (!isAbsoluteScriptPath(expectedScriptPath) || !isDsWorkerScript(expectedScriptPath)) {
            return "mismatch";
        }
        if (fromScript.length > expectedScriptPath.length
            && /\s/.test(fromScript[expectedScriptPath.length])
            && (IS_WIN32
                ? foldPath(fromScript.slice(0, expectedScriptPath.length)) === foldPath(expectedScriptPath)
                : fromScript.startsWith(expectedScriptPath))) {
            return matchesDsWorkerFlagsAndRun(fromScript.slice(expectedScriptPath.length), run)
                ? "match"
                : "mismatch";
        }
        return "mismatch";
    }
    // Without meta.script_path, require an absolute script path (blocks relative/bare
    // script spoofing like `./ds-worker.mjs` or `other.mjs skills/.../ds-worker.mjs`).
    if (!isAbsoluteScriptPath(fromScript)) {
        return "mismatch";
    }
    let sawAmbiguous = false;
    PS_SCRIPT_SUFFIX_RE.lastIndex = 0;
    let match;
    while ((match = PS_SCRIPT_SUFFIX_RE.exec(fromScript)) !== null) {
        const endIdx = match.index + match[0].length;
        const candidateScript = fromScript.slice(0, endIdx);
        if (PS_SECOND_PATH_RE.test(candidateScript) || PS_PREFIX_SCRIPT_EXT_RE.test(candidateScript)) {
            break;
        }
        if (!isDsWorkerScript(candidateScript)) {
            continue;
        }
        if (!matchesDsWorkerFlagsAndRun(fromScript.slice(endIdx), run)) {
            continue;
        }
        if (PS_DASH_SEGMENT_RE.test(candidateScript)) {
            // Space+dash install dirs like `/opt/Work -Copy/lib/ds-worker.mjs` cannot be
            // disambiguated in space-joined `ps` args without `meta.script_path`: return
            // "unverified" rather than "mismatch".
            sawAmbiguous = true;
            continue;
        }
        return "match";
    }
    return sawAmbiguous ? "unverified" : "mismatch";
}
export function matchesDetachedRunPsArgs(argsText, run, comm, expectedScriptPath) {
    return classifyDetachedRunPsArgs(argsText, run, comm, expectedScriptPath) === "match";
}
export function matchesDetachedRunArgs(tokens, run, expectedScriptPath) {
    if (!isSafeRunId(run))
        return false;
    if (tokens.length < 4)
        return false;
    const exe = tokens[0];
    if (exe === undefined || !isNodeExecutable(exe))
        return false;
    let idx = 1;
    while (idx < tokens.length) {
        const tok = tokens[idx];
        if (tok === "--") {
            idx += 1;
            break;
        }
        if (!tok.startsWith("-"))
            break;
        if (NODE_EVAL_FLAGS.has(tok) || tok.startsWith("--eval=") || tok.startsWith("--print=")) {
            return false;
        }
        if (NODE_VALUE_FLAGS.has(tok)) {
            idx += 2;
            continue;
        }
        if (tok.startsWith("--")) {
            idx += 1;
            continue;
        }
        return false;
    }
    const script = tokens[idx];
    if (script === undefined || !isDsWorkerScript(script))
        return false;
    if (expectedScriptPath !== undefined && expectedScriptPath !== "") {
        if (!isAbsoluteScriptPath(expectedScriptPath) || !isDsWorkerScript(expectedScriptPath)) {
            return false;
        }
        if (IS_WIN32 ? foldPath(script) !== foldPath(expectedScriptPath) : script !== expectedScriptPath)
            return false;
    }
    idx += 1;
    if (idx < tokens.length && DETACHED_ROLES.has(tokens[idx])) {
        idx += 1;
    }
    while (idx < tokens.length) {
        const tok = tokens[idx];
        if (tok === "--internal-detached-run") {
            return idx + 1 < tokens.length && tokens[idx + 1] === run;
        }
        if (DS_WORKER_VALUE_FLAGS.has(tok)) {
            idx += 2;
            continue;
        }
        if (DS_WORKER_BOOL_FLAGS.has(tok)) {
            idx += 1;
            continue;
        }
        break;
    }
    return false;
}
function queryPsColumn(pid, columnSpec, env, procPermissionDenied) {
    const res = spawnSync("ps", ["-ww", "-p", String(pid), "-o", columnSpec], {
        encoding: "utf8",
        timeout: 3000,
        env: { ...env, LC_ALL: "C" },
    });
    if (res.error !== undefined) {
        const code = res.error.code;
        if (code === "EPERM" || code === "EACCES" || procPermissionDenied) {
            return { ok: false, missing: false, reason: "eperm" };
        }
        return { ok: false, missing: false, reason: "unavailable" };
    }
    if (res.status !== 0 || typeof res.stdout !== "string") {
        const errText = (res.stderr ?? "").trim();
        if (res.status === 1 && errText === "" && !isPidAlive(pid)) {
            return { ok: false, missing: true, reason: "dead" };
        }
        if (/operation not permitted|permission denied|eperm|eacces|not permitted/i.test(errText)
            || (res.status === 1 && errText === "" && isPidAlive(pid))
            || procPermissionDenied) {
            return { ok: false, missing: false, reason: "eperm" };
        }
        return { ok: false, missing: false, reason: "unavailable" };
    }
    const trimmed = res.stdout.trim();
    if (trimmed === "") {
        if (!isPidAlive(pid)) {
            return { ok: false, missing: true, reason: "dead" };
        }
        return { ok: false, missing: false, reason: "eperm" };
    }
    const row = parsePsStatAndField(trimmed);
    if (row === null) {
        return { ok: false, missing: false, reason: procPermissionDenied ? "eperm" : "unavailable" };
    }
    if (row.stat.startsWith("Z")) {
        return { ok: false, missing: true, reason: "dead" };
    }
    if (row.field === "") {
        if (!isPidAlive(pid)) {
            return { ok: false, missing: true, reason: "dead" };
        }
        return { ok: false, missing: false, reason: procPermissionDenied ? "eperm" : "unavailable" };
    }
    return { ok: true, stat: row.stat, field: row.field };
}
export function splitWin32CommandLine(cmdLine) {
    const tokens = [];
    let cur = "";
    let inQuotes = false;
    let hasToken = false;
    for (let i = 0; i < cmdLine.length; i += 1) {
        const ch = cmdLine[i];
        if (ch === "\\") {
            let slashes = 0;
            while (i < cmdLine.length && cmdLine[i] === "\\") {
                slashes += 1;
                i += 1;
            }
            if (i < cmdLine.length && cmdLine[i] === '"') {
                cur += "\\".repeat(Math.floor(slashes / 2));
                if (slashes % 2 === 1) {
                    cur += '"';
                    hasToken = true;
                }
                else if (inQuotes && i + 1 < cmdLine.length && cmdLine[i + 1] === '"') {
                    cur += '"';
                    i += 1;
                    hasToken = true;
                }
                else {
                    inQuotes = !inQuotes;
                    hasToken = true;
                }
            }
            else {
                cur += "\\".repeat(slashes);
                hasToken = true;
                i -= 1;
            }
            continue;
        }
        if (ch === '"') {
            if (inQuotes && i + 1 < cmdLine.length && cmdLine[i + 1] === '"') {
                cur += '"';
                i += 1;
            }
            else {
                inQuotes = !inQuotes;
            }
            hasToken = true;
            continue;
        }
        if (!inQuotes && (ch === " " || ch === "\t")) {
            if (hasToken) {
                tokens.push(cur);
                cur = "";
                hasToken = false;
            }
            continue;
        }
        cur += ch;
        hasToken = true;
    }
    if (hasToken)
        tokens.push(cur);
    return tokens;
}
function readWin32ProcessInfo(pid, timeoutMs = 3000) {
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_PID) {
        return { ok: false, missing: true, reason: "dead" };
    }
    const psCmd = `try { $c=([wmi]"Win32_Process.Handle='${pid}'").CommandLine; if($null -ne $c){[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($c))} } catch {}`;
    const encoded = Buffer.from(psCmd, "utf16le").toString("base64");
    const psTimeout = Math.max(1, Math.min(3000, Math.floor(timeoutMs)));
    const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { encoding: "utf8", timeout: psTimeout, windowsHide: true });
    if (res.error !== undefined || res.status !== 0 || typeof res.stdout !== "string") {
        if (!isPidAlive(pid))
            return { ok: false, missing: true, reason: "dead" };
        return { ok: false, missing: false, reason: "unavailable" };
    }
    const b64 = res.stdout.trim();
    if (b64 === "") {
        if (!isPidAlive(pid))
            return { ok: false, missing: true, reason: "dead" };
        return { ok: false, missing: false, reason: "unavailable" };
    }
    const cmdLine = Buffer.from(b64, "base64").toString("utf8").trim();
    if (cmdLine === "") {
        if (!isPidAlive(pid))
            return { ok: false, missing: true, reason: "dead" };
        return { ok: false, missing: false, reason: "unavailable" };
    }
    const tokens = splitWin32CommandLine(cmdLine);
    if (tokens.length === 0) {
        if (!isPidAlive(pid))
            return { ok: false, missing: true, reason: "dead" };
        return { ok: false, missing: false, reason: "unavailable" };
    }
    return { ok: true, kind: "tokens", tokens };
}
export function readProcessInfo(pid, env = process.env, timeoutMs) {
    if (IS_WIN32)
        return readWin32ProcessInfo(pid, timeoutMs);
    let procPermissionDenied = false;
    if (process.platform === "linux") {
        const isProcZombie = () => {
            try {
                const statText = readFileSync(`/proc/${pid}/stat`, "utf8");
                const closeParen = statText.lastIndexOf(")");
                if (closeParen >= 0 && statText.slice(closeParen + 1).trimStart().startsWith("Z")) {
                    return true;
                }
                return false;
            }
            catch (error) {
                if (absent(error))
                    return isPidAlive(pid) ? "unreadable" : "missing";
                const code = error.code;
                if (code === "EPERM" || code === "EACCES")
                    procPermissionDenied = true;
                return "unreadable";
            }
        };
        const zState = isProcZombie();
        if (zState === true || zState === "missing") {
            return { ok: false, missing: true, reason: "dead" };
        }
        if (zState !== "unreadable") {
            try {
                const buf = readFileSync(`/proc/${pid}/cmdline`);
                const tokens = buf.length === 0 ? [] : buf.toString("utf8").split("\0").filter((t) => t.length > 0);
                if (tokens.length > 0) {
                    return { ok: true, kind: "tokens", tokens };
                }
                if (!isPidAlive(pid))
                    return { ok: false, missing: true, reason: "dead" };
                const recheckZ = isProcZombie();
                if (recheckZ === true || recheckZ === "missing") {
                    return { ok: false, missing: true, reason: "dead" };
                }
            }
            catch (error) {
                if (absent(error) && !isPidAlive(pid))
                    return { ok: false, missing: true, reason: "dead" };
                const code = error.code;
                if (code === "EPERM" || code === "EACCES")
                    procPermissionDenied = true;
            }
        }
    }
    const commRes = queryPsColumn(pid, "stat=,comm=", env, procPermissionDenied);
    if (!commRes.ok)
        return commRes;
    if (!isNodeExecutable(commRes.field)) {
        return { ok: true, kind: "ps", comm: commRes.field, args: "" };
    }
    const argsRes = queryPsColumn(pid, "stat=,args=", env, procPermissionDenied);
    if (!argsRes.ok)
        return argsRes;
    return { ok: true, kind: "ps", comm: commRes.field, args: argsRes.field };
}
export function classifyDetachedProcess(proc, run, expectedScriptPath) {
    return proc.kind === "tokens"
        ? (matchesDetachedRunArgs(proc.tokens, run, expectedScriptPath) ? "match" : "mismatch")
        : classifyDetachedRunPsArgs(proc.args, run, proc.comm, expectedScriptPath);
}
export function verifyDetachedProcessIdentity(_stateDir, _runDir, meta, env = process.env) {
    const pid = meta.pid;
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid > MAX_PID)
        return "mismatch";
    if (pid === process.pid)
        return "mismatch";
    if (!isPidAlive(pid))
        return "dead";
    const proc = readProcessInfo(pid, env);
    if (proc.ok) {
        return classifyDetachedProcess(proc, meta.run, meta.script_path ?? undefined);
    }
    if (proc.missing) {
        return "dead";
    }
    // Never fall back to a numeric-only lock file when ps / /proc fails or is missing:
    // an unverified PID must never be signalled or killed.
    return "unverified";
}
