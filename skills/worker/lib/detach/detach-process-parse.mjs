import { IS_WIN32, foldPath } from "../platform/io.mjs";
import { escapeRegExp } from "../platform/guards.mjs";
export { parsePsStatAndField, splitWin32CommandLine } from "../platform/process-info.mjs";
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
function isNodeExecutable(token) {
    const base = token.split(/[\\/]/).pop()?.toLowerCase() ?? "";
    return base === "node" || base === "node.exe" || /^node\d+(?:\.\d+)*$/.test(base);
}
function isDsWorkerScript(token) {
    const base = token.split(/[\\/]/).pop() ?? "";
    return base === "ds-worker" || base === "ds-worker.mjs" || base === "ds-worker.mts";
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
