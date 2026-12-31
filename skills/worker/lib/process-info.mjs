import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { IS_WIN32, absent } from "./io.mjs";
import { MAX_PID, isPidAliveStrict as isPidAlive } from "./platform/process-probe.mjs";
function isNodeExecutable(token) {
    const base = token.split(/[\\/]/).pop()?.toLowerCase() ?? "";
    return base === "node" || base === "node.exe" || /^node\d+(?:\.\d+)*$/.test(base);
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
