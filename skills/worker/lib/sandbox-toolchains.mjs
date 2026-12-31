import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { canonicalPath, pathsOverlap, realHome } from "./config.mjs";
import { findOnPath, foldPath, resolveGitBashPath, stripTrailingSep } from "./io.mjs";
export const FIXED_LINUX_SYSTEM_READ_ROOTS = [
    "/usr",
    "/bin",
    "/sbin",
    "/lib",
    "/lib64",
    "/lib32",
    "/libx32",
    "/etc",
];
export function sandboxBackendForPlatform(platform = process.platform) {
    if (platform === "darwin")
        return "seatbelt";
    if (platform === "linux")
        return "bwrap";
    return "none";
}
export function isOsSandboxSupportedPlatform(platform = process.platform) {
    return sandboxBackendForPlatform(platform) !== "none";
}
export function resolveBwrapPath(envPath) {
    return findBinaryOnPath("bwrap", envPath ?? process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin");
}
export function bwrapStatusHasChildPid(raw) {
    for (const line of raw.split("\n")) {
        const trimmed = line.replace(/\r$/, "").trim();
        if (trimmed === "")
            continue;
        try {
            const parsed = JSON.parse(trimmed);
            const pid = parsed["child-pid"];
            if (typeof pid === "number" && Number.isInteger(pid) && pid > 0)
                return true;
        }
        catch { }
    }
    return false;
}
export function launchRefusal(status, stderr, platform = process.platform, opts) {
    if (platform === "linux") {
        if (opts?.bwrapChildStarted === true)
            return null;
        if (status === 0 || status === null)
            return null;
        for (const raw of stderr.split("\n")) {
            const line = raw.replace(/\r$/, "").trim();
            if (/^bwrap:/.test(line))
                return line;
        }
        if (opts?.bwrapChildStarted === false) {
            for (const raw of stderr.split("\n")) {
                const line = raw.replace(/\r$/, "").trim();
                if (line !== "")
                    return line;
            }
            return "bwrap failed before launching child";
        }
        return null;
    }
    if (status !== 71)
        return null;
    for (const raw of stderr.split("\n")) {
        const line = raw.replace(/\r$/, "").trim();
        if (/^sandbox-exec:/.test(line))
            return line;
    }
    return null;
}
export class ToolchainRefusalError extends Error {
    constructor(message) {
        super(message);
        this.name = "ToolchainRefusalError";
    }
}
export const FIXED_SYSTEM_READ_ROOTS = [
    "/usr",
    "/bin",
    "/sbin",
    "/System",
    "/Library/Developer",
    "/Library/Frameworks",
    "/opt/homebrew/bin",
    "/opt/homebrew/opt",
    "/opt/homebrew/Cellar",
    "/opt/homebrew/lib",
];
export const SYSTEM_DENY_ROOTS = [
    "/usr/local/etc",
    "/usr/local/var",
    "/opt/homebrew/etc",
    "/opt/homebrew/var",
    "/Library/Keychains",
    "/Library/Application Support",
    "/Library/Preferences",
    "/private/var/db/dslocal",
];
export const USER_SECRET_SUBPATHS = [
    ".ssh",
    ".pi",
    ".codex",
    ".claude",
    ".config/ds-worker",
    ".config/opencode",
    ".aws",
    ".gnupg",
];
const SBPL_CTRL_RE = /[\x00-\x1f\x7f]/;
export function escapeSbplString(value) {
    if (SBPL_CTRL_RE.test(value)) {
        throw new ToolchainRefusalError("SBPL path contains forbidden control character");
    }
    return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}
export function isInsideOrEqual(target, root) {
    const t = foldPath(target);
    const r = foldPath(root);
    if (r === sep)
        return t.startsWith(sep);
    return t === r || t.startsWith(`${r}${sep}`);
}
function isStrictOrEqualAncestor(ancestor, descendant) {
    return isInsideOrEqual(descendant, ancestor);
}
export function safeRealpath(p) {
    try {
        return realpathSync.native(p);
    }
    catch {
        return canonicalPath(p);
    }
}
export function userSecretDenyPaths() {
    const out = new Set();
    const home = realHome();
    const homes = new Set();
    if (home !== "") {
        homes.add(home);
        homes.add(safeRealpath(home));
    }
    for (const h of homes) {
        for (const rel of USER_SECRET_SUBPATHS) {
            const joined = join(h, rel);
            out.add(joined);
            out.add(safeRealpath(joined));
        }
    }
    return [...out].filter((p) => p !== "" && p !== sep);
}
function findBinaryOnPath(name, pathEnv) {
    return findOnPath(name, pathEnv);
}
function isInsideFixedRoots(p, platform = process.platform) {
    const roots = platform === "linux" ? FIXED_LINUX_SYSTEM_READ_ROOTS : FIXED_SYSTEM_READ_ROOTS;
    return roots.some((root) => isInsideOrEqual(p, root));
}
function isForbiddenBroadOrSensitiveRoot(root, stateDir, activeConfigPath) {
    const home = realHome();
    const homeCan = home === "" ? "" : safeRealpath(home);
    const broadRaw = ["/", "/opt", "/opt/homebrew", "/usr/local", "/Library", "/Users", "/home", "/private", "/private/var", "/private/tmp", "/var", "/tmp", "/System/Volumes", "/System/Volumes/Data"];
    const broad = new Set();
    for (const b of broadRaw) {
        broad.add(b);
        broad.add(safeRealpath(b));
    }
    if (home !== "") {
        broad.add(home);
        broad.add(join(home, ".local"));
        broad.add(safeRealpath(join(home, ".local")));
    }
    if (homeCan !== "") {
        broad.add(homeCan);
        broad.add(join(homeCan, ".local"));
        broad.add(safeRealpath(join(homeCan, ".local")));
    }
    const normRoot = safeRealpath(root);
    for (const b of broad) {
        if (normRoot === b || isStrictOrEqualAncestor(normRoot, b))
            return true;
    }
    const sensitive = [...SYSTEM_DENY_ROOTS, ...userSecretDenyPaths()];
    if (home !== "") {
        sensitive.push(join(home, ".local", "share"));
        sensitive.push(safeRealpath(join(home, ".local", "share")));
    }
    if (homeCan !== "") {
        sensitive.push(join(homeCan, ".local", "share"));
        sensitive.push(safeRealpath(join(homeCan, ".local", "share")));
    }
    if (activeConfigPath && activeConfigPath !== "")
        sensitive.push(safeRealpath(activeConfigPath));
    if (stateDir !== "")
        sensitive.push(safeRealpath(stateDir));
    for (const s of sensitive) {
        if (isStrictOrEqualAncestor(normRoot, s) || isInsideOrEqual(normRoot, s))
            return true;
    }
    return false;
}
export function deriveToolchains(opts) {
    const platform = opts.platform ?? process.platform;
    const envPath = opts.envPath ?? process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin";
    const execBin = opts.execPath ?? process.execPath;
    const candidates = [];
    if (execBin && isAbsolute(execBin))
        candidates.push(execBin);
    for (const name of ["git", "npm", "tsc"]) {
        const found = findBinaryOnPath(name, envPath);
        if (found !== null)
            candidates.push(found);
    }
    const resolvedBins = [...new Set(candidates)];
    if (platform !== "darwin" && platform !== "linux") {
        return { extraRoots: [], resolvedBins };
    }
    const rawRoots = new Set();
    const nmMarker = `${sep}lib${sep}node_modules${sep}`;
    const localRoots = new Set();
    const home = realHome();
    const homeCan = home === "" ? "" : safeRealpath(home);
    if (home !== "") {
        localRoots.add(foldPath(join(home, ".local")));
        localRoots.add(foldPath(safeRealpath(join(home, ".local"))));
    }
    if (homeCan !== "") {
        localRoots.add(foldPath(join(homeCan, ".local")));
        localRoots.add(foldPath(safeRealpath(join(homeCan, ".local"))));
    }
    for (const bin of resolvedBins) {
        const realBin = safeRealpath(bin);
        const realBinDir = stripTrailingSep(safeRealpath(dirname(bin)));
        if (isInsideFixedRoots(bin, platform) && isInsideFixedRoots(realBin, platform)) {
            continue;
        }
        const nmIdx = realBin.indexOf(nmMarker);
        const rootsToAdd = [];
        if (nmIdx > 0) {
            const prefix = realBin.slice(0, nmIdx);
            const prefixReal = safeRealpath(prefix);
            const isUserLocalRoot = localRoots.has(foldPath(prefix)) || localRoots.has(foldPath(prefixReal));
            if (isUserLocalRoot) {
                rootsToAdd.push(safeRealpath(join(prefix, "lib", "node_modules")));
                if (!isInsideFixedRoots(realBinDir, platform))
                    rootsToAdd.push(realBinDir);
            }
            else {
                rootsToAdd.push(prefix);
            }
        }
        else {
            const startDir = dirname(realBin);
            let picked;
            if (existsSync(join(startDir, "lib"))) {
                picked = startDir;
            }
            else if (startDir.endsWith(`${sep}bin`)) {
                const parent = dirname(startDir);
                const parentReal = safeRealpath(parent);
                const isUserLocalRoot = localRoots.has(foldPath(parent)) || localRoots.has(foldPath(parentReal));
                if (!isUserLocalRoot && existsSync(join(parent, "lib")))
                    picked = parent;
                else
                    picked = startDir;
                if (isUserLocalRoot && !isInsideFixedRoots(realBinDir, platform))
                    rootsToAdd.push(realBinDir);
            }
            else {
                picked = startDir;
            }
            rootsToAdd.push(picked);
        }
        for (const root of rootsToAdd) {
            if (root === "" || isInsideFixedRoots(root, platform))
                continue;
            if (isForbiddenBroadOrSensitiveRoot(root, opts.stateDir, opts.activeConfigPath)) {
                throw new ToolchainRefusalError(`refusing derived TOOLCHAIN root '${root}' for '${bin}': overlaps broad or sensitive directory`);
            }
            rawRoots.add(root);
        }
    }
    const deduped = [...rawRoots].filter((root) => ![...rawRoots].some((other) => foldPath(other) !== foldPath(root) && isInsideOrEqual(root, other)));
    return { extraRoots: deduped, resolvedBins };
}
export function buildSanitizedPath(opts) {
    const platform = opts.platform ?? process.platform;
    const isWin = platform === "win32";
    const out = [];
    const seen = new Set();
    const home = realHome();
    const homeCan = home === "" ? "" : safeRealpath(home);
    const workCan = opts.workDir ? safeRealpath(opts.workDir) : "";
    const tmpCan = opts.tmpDir ? safeRealpath(opts.tmpDir) : "";
    const fakeHomeCan = opts.fakeHome ? safeRealpath(opts.fakeHome) : "";
    const shimsCan = opts.shimsDir ? safeRealpath(opts.shimsDir) : "";
    const extraRootsCan = opts.extraRoots.map((r) => stripTrailingSep(safeRealpath(r)));
    const keyOf = (dir) => (isWin ? foldPath(dir) : dir);
    const add = (dir, trustedShim = false) => {
        if (!dir || !isAbsolute(dir) || SBPL_CTRL_RE.test(dir))
            return;
        const key = keyOf(dir);
        if (seen.has(key))
            return;
        const can = safeRealpath(dir);
        if (!trustedShim) {
            if (workCan !== "" && pathsOverlap(can, workCan))
                return;
            if (tmpCan !== "" && pathsOverlap(can, tmpCan))
                return;
            if (fakeHomeCan !== "" && pathsOverlap(can, fakeHomeCan))
                return;
            if (home !== "" && keyOf(dir) === keyOf(home))
                return;
            if (homeCan !== "" && keyOf(can) === keyOf(homeCan))
                return;
            if (opts.seatbeltActive) {
                const okFixed = isInsideFixedRoots(dir, platform) && isInsideFixedRoots(can, platform);
                const okExtra = extraRootsCan.some((r) => isInsideOrEqual(can, r) && isInsideOrEqual(dir, r));
                if (!okFixed && !okExtra)
                    return;
            }
        }
        else if (shimsCan !== "" && keyOf(can) !== keyOf(shimsCan)) {
            return;
        }
        seen.add(key);
        out.push(dir);
    };
    if (opts.shimsDir)
        add(opts.shimsDir, true);
    for (const bin of opts.resolvedBins)
        add(stripTrailingSep(safeRealpath(dirname(bin))));
    if (isWin) {
        const gitBash = resolveGitBashPath();
        if (gitBash !== null) {
            const bashDir = dirname(gitBash);
            add(bashDir);
            const gitRoot = dirname(bashDir);
            const usrBin = join(gitRoot, "usr", "bin");
            if (existsSync(usrBin))
                add(usrBin);
            const binDir = join(gitRoot, "bin");
            if (existsSync(binDir))
                add(binDir);
        }
        const sysRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
        for (const sys of [
            join(sysRoot, "System32"),
            sysRoot,
            join(sysRoot, "System32", "WindowsPowerShell", "v1.0"),
        ]) {
            add(sys);
        }
        return out.join(";");
    }
    for (const root of opts.extraRoots) {
        const rootCan = stripTrailingSep(safeRealpath(root));
        if (basename(rootCan) === "bin") {
            add(rootCan);
        }
        else {
            const binDir = join(rootCan, "bin");
            let isDir = false;
            try {
                isDir = lstatSync(binDir).isDirectory();
            }
            catch {
                isDir = false;
            }
            if (isDir)
                add(binDir);
        }
    }
    for (const sys of ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]) {
        if (!seen.has(sys)) {
            seen.add(sys);
            out.push(sys);
        }
    }
    return out.join(":");
}
