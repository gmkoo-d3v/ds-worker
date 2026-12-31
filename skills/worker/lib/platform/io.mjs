import { accessSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
const CHUNK = 64 * 1024;
const IGNORABLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
export const IS_WIN32 = process.platform === "win32";
export const DEV_NULL = IS_WIN32 ? "NUL" : "/dev/null";
export const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";
export function withoutWin32Stream(path) {
    if (!IS_WIN32)
        return path;
    const drive = /^(?:[\\/]{2}[?.][\\/])?[A-Za-z]:/.exec(path);
    const colon = path.indexOf(":", drive?.[0].length ?? 0);
    return colon < 0 ? path : path.slice(0, colon);
}
export function hasWin32Stream(path) {
    return withoutWin32Stream(path) !== path;
}
function* envEntries(env, key) {
    if (!IS_WIN32 && key !== undefined) {
        if (Object.hasOwn(env, key))
            yield [key, env[key]];
        return;
    }
    const upper = key?.toUpperCase();
    for (const name of Object.keys(env)) {
        if (upper === undefined || name.toUpperCase() === upper)
            yield [name, env[name]];
    }
}
function selectedEntries(sources, key) {
    const entries = new Map();
    for (const source of sources) {
        for (const entry of envEntries(source, key))
            entries.set(entry[0].toUpperCase(), entry);
    }
    return entries;
}
export function windowsEnv(sources) {
    return Object.fromEntries(selectedEntries(Array.isArray(sources) ? sources : [sources]).values());
}
export function envValues(env, key) {
    return Array.from(envEntries(env, key), entry => entry[1]).filter((v) => typeof v === "string");
}
export function envValue(env, key) {
    const value = selectedEntries([env], key).get(key.toUpperCase())?.[1];
    return typeof value === "string" ? value : undefined;
}
export function resolveHome(env = process.env) {
    const home = envValue(env, "HOME") || (IS_WIN32 && envValue(env, "USERPROFILE"));
    if (home)
        return home;
    try {
        return userInfo().homedir || "";
    }
    catch {
        return "";
    }
}
export function isInvalidWin32Segment(seg) {
    if (seg === "." || seg === "..")
        return false;
    if (/[\x00-\x1f<>:"|?*]/.test(seg))
        return true;
    if (/[. ]$/.test(seg))
        return true;
    if (/^(con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9\u00b9\u00b2\u00b3])(?:\..*)?$/i.test(seg))
        return true;
    return false;
}
export function isAbsCleanPath(p, maxLen) {
    if (typeof p !== "string" || p === "" || /[\x00-\x1f\x7f]/.test(p))
        return false;
    if (maxLen !== undefined && p.length > maxLen)
        return false;
    if (!IS_WIN32) {
        if (!p.startsWith("/"))
            return false;
        if (p === "/")
            return true;
        const parts = p.slice(1).split("/");
        return parts.length > 0 && parts.every((s) => s !== "" && s !== "." && s !== "..");
    }
    if (p.includes("/"))
        return false;
    if (p.startsWith("\\\\")) {
        if (p.startsWith("\\\\.\\") || p.startsWith("\\\\?\\"))
            return false;
        const parts = p.slice(2).split("\\");
        if (parts.length < 2)
            return false;
        return parts.every((seg) => seg !== "" && seg !== "." && seg !== ".." && !isInvalidWin32Segment(seg));
    }
    if (!/^[A-Za-z]:\\/.test(p))
        return false;
    const tail = p.slice(3);
    if (tail === "")
        return true;
    const parts = tail.split("\\");
    return parts.every((seg) => seg !== "" && seg !== "." && seg !== ".." && !isInvalidWin32Segment(seg));
}
export function openNoFollowSync(path, flags, mode) {
    if (!IS_WIN32) {
        const f = flags | (constants.O_NOFOLLOW ?? 0);
        return mode === undefined ? openSync(path, f) : openSync(path, f, mode);
    }
    let ls;
    try {
        ls = lstatSync(path, { throwIfNoEntry: false });
    }
    catch {
        ls = undefined;
    }
    if (ls?.isSymbolicLink()) {
        const err = new Error(`ELOOP: too many symbolic links encountered, open '${path}'`);
        err.code = "ELOOP";
        throw err;
    }
    return mode === undefined ? openSync(path, flags) : openSync(path, flags, mode);
}
export function fchmodDirSafeSync(fd, mode) {
    if (IS_WIN32)
        return;
    fchmodSync(fd, mode);
}
export function fold(name) {
    let current = name;
    for (let round = 0; round < 8; round += 1) {
        const next = current.normalize("NFKC").replace(IGNORABLE, "").toLowerCase().toUpperCase().toLowerCase();
        if (next === current)
            return current;
        current = next;
    }
    throw new Error(`a name does not settle under case folding: ${JSON.stringify(name)}`);
}
export function stripTrailingSep(path) {
    if (path === "")
        return "";
    const rootLen = parse(path).root.length;
    const minLen = rootLen > 0 ? rootLen : 1;
    let end = path.length;
    while (end > minLen && (path[end - 1] === sep || (IS_WIN32 && path[end - 1] === "/")))
        end -= 1;
    return path.slice(0, end);
}
export function foldPath(path) {
    const trimmed = stripTrailingSep(path);
    const root = parse(trimmed).root;
    if (!CASE_INSENSITIVE_FS || trimmed === "" || trimmed === sep)
        return trimmed;
    if (IS_WIN32 && trimmed === root) {
        const norm = trimmed.replace(/\//g, "\\").toLowerCase();
        return norm.startsWith("\\\\") && norm.endsWith("\\") ? norm.slice(0, -1) : norm;
    }
    return trimmed.split(IS_WIN32 ? /[\\/]/ : sep).map((seg) => {
        if (seg === "")
            return "";
        try {
            return fold(seg);
        }
        catch {
            return seg.toLowerCase();
        }
    }).join(sep);
}
export function absent(error) {
    const code = error?.code;
    return code === "ENOENT" || code === "ENOTDIR";
}
export function canonicalPath(p, baseDir) {
    let raw;
    if (IS_WIN32) {
        const base = resolve(baseDir ?? process.cwd());
        if (/^[A-Za-z]:(?![\\/])/.test(p)) {
            const drive = p.slice(0, 2);
            const restPart = p.slice(2);
            const baseRoot = parse(base).root;
            const driveBase = baseRoot.slice(0, 2).toLowerCase() === drive.toLowerCase() ? base : resolve(drive, ".");
            raw = `${driveBase}${sep}${restPart}`;
        }
        else if (/^[\\/](?![\\/])/.test(p)) {
            const baseRoot = parse(base).root || "C:\\";
            raw = `${baseRoot}${p.slice(1)}`;
        }
        else if (isAbsolute(p)) {
            raw = p;
        }
        else {
            raw = `${base}${sep}${p}`;
        }
    }
    else {
        raw = isAbsolute(p) ? p : `${baseDir ?? process.cwd()}${sep}${p}`;
    }
    try {
        return realpathSync.native(raw);
    }
    catch {
    }
    const parsed = parse(raw);
    const root = (IS_WIN32 ? parsed.root.replace(/\//g, "\\") : parsed.root) || sep;
    const rest = parsed.root ? raw.slice(parsed.root.length) : raw;
    let cur = root;
    for (const seg of rest.split(IS_WIN32 ? /[\\/]/ : sep)) {
        if (seg === "" || seg === ".")
            continue;
        if (seg === "..") {
            try {
                cur = realpathSync.native(cur);
            }
            catch {
            }
            cur = dirname(cur);
            continue;
        }
        const next = cur === root ? `${root}${seg}` : `${cur}${sep}${seg}`;
        try {
            cur = realpathSync.native(next);
        }
        catch {
            cur = next;
        }
    }
    return cur;
}
export function realPath(path) {
    try {
        return realpathSync.native(path);
    }
    catch (error) {
        if (absent(error))
            return null;
        throw error;
    }
}
export function insideFolder(path, folder) {
    const here = realPath(path);
    const there = realPath(folder);
    if (here === null || there === null)
        return false;
    const nh = foldPath(here);
    const nt = foldPath(there);
    return nh === nt || nh.startsWith(nt.endsWith(sep) ? nt : `${nt}${sep}`);
}
export function headLines(file, count) {
    if (count <= 0)
        return "";
    let fd;
    try {
        fd = openSync(file, "r");
    }
    catch {
        return "";
    }
    try {
        const parts = [];
        const buffer = Buffer.alloc(CHUNK);
        let lines = 0;
        while (lines < count) {
            let read;
            try {
                read = readSync(fd, buffer, 0, CHUNK, null);
            }
            catch {
                break;
            }
            if (read === 0)
                break;
            const chunk = buffer.subarray(0, read);
            let cut = chunk.length;
            for (let i = 0; i < chunk.length; i += 1) {
                if (chunk[i] === 0x0a) {
                    lines += 1;
                    if (lines === count) {
                        cut = i + 1;
                        break;
                    }
                }
            }
            parts.push(Buffer.from(chunk.subarray(0, cut)));
            if (lines >= count)
                break;
        }
        return Buffer.concat(parts).toString("utf8");
    }
    finally {
        closeSync(fd);
    }
}
export function tailLines(file, count) {
    if (count <= 0)
        return "";
    let fd;
    try {
        fd = openSync(file, "r");
    }
    catch {
        return "";
    }
    try {
        const size = fstatSync(fd).size;
        if (size === 0)
            return "";
        const buffer = Buffer.alloc(CHUNK);
        const chunks = [];
        let position = size;
        let newlines = 0;
        let endsWithNewline = false;
        let first = true;
        while (position > 0 && newlines < count + 1) {
            const length = Math.min(CHUNK, position);
            position -= length;
            let read;
            try {
                read = readSync(fd, buffer, 0, length, position);
            }
            catch {
                break;
            }
            if (read === 0)
                break;
            const chunk = Buffer.from(buffer.subarray(0, read));
            if (first) {
                endsWithNewline = chunk[chunk.length - 1] === 0x0a;
                first = false;
            }
            for (let i = 0; i < chunk.length; i += 1)
                if (chunk[i] === 0x0a)
                    newlines += 1;
            chunks.unshift(chunk);
        }
        const parts = Buffer.concat(chunks).toString("utf8").split("\n");
        if (parts.length > 0 && parts[parts.length - 1] === "")
            parts.pop();
        const selected = parts.slice(-count);
        let out = selected.join("\n");
        if (endsWithNewline && selected.length > 0)
            out += "\n";
        return out;
    }
    finally {
        closeSync(fd);
    }
}
function readOpen(path, limit) {
    let fd;
    try {
        fd = openNoFollowSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    }
    catch {
        return null;
    }
    try {
        if (!fstatSync(fd).isFile())
            return null;
        const parts = [];
        const buffer = Buffer.alloc(CHUNK);
        let total = 0;
        while (total < limit) {
            const read = readSync(fd, buffer, 0, Math.min(CHUNK, limit - total), null);
            if (read === 0)
                break;
            parts.push(Buffer.from(buffer.subarray(0, read)));
            total += read;
        }
        return Buffer.concat(parts);
    }
    catch {
        return null;
    }
    finally {
        closeSync(fd);
    }
}
export function readHead(path, max) {
    return readOpen(path, max)?.toString("utf8") ?? null;
}
export function readBytes(path, limit) {
    const bytes = readOpen(path, limit + 1);
    if (bytes === null)
        return null;
    return bytes.length > limit ? { bytes: Buffer.alloc(0), oversized: true } : { bytes, oversized: false };
}
export function readWhole(path, max) {
    const result = readBytes(path, max);
    if (result === null)
        return null;
    return result.oversized ? { text: "", oversized: true } : { text: result.bytes.toString("utf8"), oversized: false };
}
export function fileContains(path, needle) {
    let fd;
    try {
        fd = openNoFollowSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    }
    catch {
        return false;
    }
    try {
        if (!fstatSync(fd).isFile())
            return false;
        if (needle === "")
            return true;
        const bytes = Buffer.from(needle, "utf8");
        const step = Math.max(CHUNK, bytes.length);
        const buffer = Buffer.alloc(step + bytes.length - 1);
        let carry = 0;
        for (;;) {
            const read = readSync(fd, buffer, carry, step, null);
            if (read === 0)
                return false;
            const end = carry + read;
            if (buffer.subarray(0, end).includes(bytes))
                return true;
            carry = Math.min(end, bytes.length - 1);
            buffer.copy(buffer, 0, end - carry, end);
        }
    }
    catch {
        return false;
    }
    finally {
        closeSync(fd);
    }
}
export async function settle() {
    await new Promise((resolveTurn) => { setImmediate(() => { setImmediate(resolveTurn); }); });
}
export function readIfFile(path) {
    try {
        if (!statSync(path, { throwIfNoEntry: false })?.isFile())
            return null;
        return readFileSync(path);
    }
    catch {
        return null;
    }
}
export function at(value, key) {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? value[key]
        : null;
}
export function asObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
}
export function parseJson(text) {
    return JSON.parse(text.replace(/^\uFEFF/, ""));
}
export function jqString(value) {
    if (typeof value === "string")
        return value;
    return JSON.stringify(value) ?? "null";
}
const windowsPathEntries = (rawPath) => (rawPath.match(/(?<=^|;)(?:"[^"]*"?[^;]*|[^;]*)/g) ?? [])
    .map(entry => entry.replace(/^"([^"]*)"$/, "$1"))
    .filter(dir => dir !== "" && !dir.includes('"'));
export function findWindowsExecutable(tool, rawPath, cwd, extensions = [".com", ".exe"]) {
    if (!tool || /(?:^|[\\/:])\.\.?$|[\\/:]$/.test(tool))
        return null;
    const explicit = /[\\/:]/.test(tool);
    const bases = explicit ? [resolve(cwd, tool)] : windowsPathEntries(rawPath).map(dir => resolve(cwd, dir, tool));
    if (explicit && parse(tool).base.includes(".") && statSync(bases[0], { throwIfNoEntry: false })?.isFile())
        return bases[0];
    if (!extensions.some(ext => tool.toLowerCase().endsWith(ext.toLowerCase()))) {
        for (const base of bases) {
            for (const ext of extensions) {
                if (statSync(base + ext, { throwIfNoEntry: false })?.isFile())
                    return base + ext;
            }
        }
    }
    return bases.find(file => statSync(file, { throwIfNoEntry: false })?.isFile()) ?? null;
}
export function findOnPath(tool, pathEnv) {
    const rawPath = pathEnv ?? process.env.PATH ?? (IS_WIN32 ? "" : "/usr/bin:/bin");
    if (rawPath === "")
        return null;
    if (IS_WIN32) {
        const extensions = (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").map(e => e.trim()).filter(Boolean);
        return findWindowsExecutable(tool, rawPath, process.cwd(), extensions);
    }
    for (const folder of rawPath.split(delimiter)) {
        if (folder === "")
            continue;
        const file = join(folder, tool);
        if (!statSync(file, { throwIfNoEntry: false })?.isFile())
            continue;
        try {
            accessSync(file, constants.X_OK);
            return file;
        }
        catch { }
    }
    return null;
}
export function onPath(tool) {
    return findOnPath(tool) !== null;
}
function matchesWslBashString(p) {
    const norm = p.replace(/\//g, "\\").toLowerCase();
    if (norm.endsWith("\\windows\\system32\\bash.exe")
        || norm.endsWith("\\windows\\syswow64\\bash.exe")
        || norm.endsWith("\\windows\\sysnative\\bash.exe")
        || norm.includes("\\microsoft\\windowsapps\\bash.exe")) {
        return true;
    }
    const sysRoot = (process.env.SystemRoot || process.env.WINDIR || "").replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
    if (sysRoot !== "") {
        if (norm === `${sysRoot}\\system32\\bash.exe`
            || norm === `${sysRoot}\\syswow64\\bash.exe`
            || norm === `${sysRoot}\\sysnative\\bash.exe`) {
            return true;
        }
    }
    return false;
}
function isWslBashPath(p) {
    if (matchesWslBashString(p))
        return true;
    const resolved = resolve(p);
    if (matchesWslBashString(resolved))
        return true;
    try {
        const real = realpathSync.native(resolved);
        if (matchesWslBashString(real))
            return true;
    }
    catch { }
    return false;
}
export function resolveGitBashPath(envPath) {
    const candidates = [];
    const rawEnvBash = typeof process.env.DS_GIT_BASH === "string"
        ? process.env.DS_GIT_BASH.trim().replace(/^"+|"+$/g, "").trim()
        : "";
    if (rawEnvBash !== "") {
        candidates.push(rawEnvBash);
    }
    const gitBin = findOnPath("git", envPath);
    if (gitBin !== null) {
        const gitRoot = resolve(dirname(gitBin), "..");
        candidates.push(join(gitRoot, "usr", "bin", "bash.exe"), join(gitRoot, "bin", "bash.exe"));
    }
    const programFiles = [
        process.env.ProgramFiles || "C:\\Program Files",
        process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
        process.env.LocalAppData ? join(process.env.LocalAppData, "Programs") : "",
    ].filter(Boolean);
    for (const base of programFiles) {
        candidates.push(join(base, "Git", "usr", "bin", "bash.exe"), join(base, "Git", "bin", "bash.exe"));
    }
    for (const cand of candidates) {
        const abs = resolve(cand);
        if (isWslBashPath(abs))
            continue;
        if (statSync(abs, { throwIfNoEntry: false })?.isFile())
            return abs;
    }
    return null;
}
export function callerDir() {
    if (IS_WIN32)
        return process.cwd();
    const pwd = process.env.PWD;
    if (pwd !== undefined && pwd.startsWith("/")) {
        try {
            const named = statSync(pwd, { bigint: true });
            const current = statSync(process.cwd(), { bigint: true });
            if (named.dev === current.dev && named.ino === current.ino)
                return pwd;
        }
        catch { }
    }
    return process.cwd();
}
