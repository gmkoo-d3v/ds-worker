import { realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { canonicalPath, overlapsPi, pathsOverlap, readConfigSnapshot, realHome, resolveStateDirFromSnapshot, } from "./config.mjs";
import { IS_WIN32, fold, foldPath, insideFolder, resolveHome, stripTrailingSep } from "./io.mjs";
import { writerRefusal } from "./isolated-copy.mjs";
import { SYSTEM_DENY_ROOTS, USER_SECRET_SUBPATHS } from "./sandbox.mjs";
export const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
export function expandTildePath(raw, env) {
    const home = resolveHome(env) || realHome();
    if (raw === "~")
        return home;
    if (raw.startsWith("~/") || (IS_WIN32 && raw.startsWith("~\\")))
        return join(home, raw.slice(2));
    return raw;
}
function isSameOrInsidePath(child, parent) {
    const c = foldPath(stripTrailingSep(child));
    const p = foldPath(stripTrailingSep(parent));
    if (c === "" || p === "")
        return false;
    if (parse(p).root === p)
        return c.startsWith(p);
    return c === p || c.startsWith(`${p}${sep}`);
}
export function collectDeniedRoots(cfgPath, env, serverCwd) {
    const roots = new Set();
    const add = (p) => {
        if (!p)
            return;
        const abs = resolve(serverCwd, p);
        roots.add(abs);
        roots.add(canonicalPath(abs, serverCwd));
    };
    const homes = new Set();
    const rh = realHome();
    if (rh)
        homes.add(rh);
    const envHome = resolveHome(env);
    if (envHome !== "")
        homes.add(envHome);
    const procHome = resolveHome(process.env);
    if (procHome !== "")
        homes.add(procHome);
    if (typeof env.HOME === "string" && env.HOME !== "")
        homes.add(env.HOME);
    if (typeof process.env.HOME === "string" && process.env.HOME !== "")
        homes.add(process.env.HOME);
    for (const h of homes) {
        for (const sub of USER_SECRET_SUBPATHS) {
            add(join(h, sub));
        }
    }
    if (typeof env.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME !== "") {
        add(join(env.XDG_CONFIG_HOME, "ds-worker"));
        add(join(env.XDG_CONFIG_HOME, "opencode"));
    }
    add(cfgPath);
    const cfgDir = dirname(resolve(serverCwd, cfgPath));
    if (fold(basename(cfgDir)) === "ds-worker")
        add(cfgDir);
    const cfgCanDir = dirname(canonicalPath(cfgPath, serverCwd));
    if (fold(basename(cfgCanDir)) === "ds-worker")
        add(cfgCanDir);
    if (typeof env.DS_STATE_DIR === "string" && env.DS_STATE_DIR !== "") {
        add(expandTildePath(env.DS_STATE_DIR, env));
    }
    const snapshot = readConfigSnapshot(cfgPath);
    const cfgStateRaw = snapshot.entries.get("DS_STATE_DIR") ?? "";
    if (cfgStateRaw !== "") {
        add(expandTildePath(cfgStateRaw, env));
    }
    const resolvedState = resolveStateDirFromSnapshot(snapshot, env);
    if (resolvedState !== "")
        add(resolvedState);
    for (const sysRoot of SYSTEM_DENY_ROOTS) {
        add(sysRoot);
    }
    add("/etc");
    add("/private/etc");
    if (process.platform === 'linux') {
        add('/proc');
        add('/sys');
    }
    return [...roots];
}
export function isInsideDenied(rawPath, realPathStr, baseDir, env, deniedRoots) {
    const resolvedRaw = resolve(baseDir, rawPath);
    const canRaw = canonicalPath(rawPath, baseDir);
    const canReal = canonicalPath(realPathStr, baseDir);
    const candidates = [
        resolvedRaw,
        canRaw,
        realPathStr,
        canReal,
        stripDataVolumePrefix(resolvedRaw),
        stripDataVolumePrefix(canRaw),
        stripDataVolumePrefix(realPathStr),
        stripDataVolumePrefix(canReal),
    ];
    const homes = new Set();
    const rh = realHome();
    if (rh)
        homes.add(rh);
    const envHome = resolveHome(env);
    if (envHome !== "")
        homes.add(envHome);
    const procHome = resolveHome(process.env);
    if (procHome !== "")
        homes.add(procHome);
    if (typeof env.HOME === "string" && env.HOME !== "")
        homes.add(env.HOME);
    if (typeof process.env.HOME === "string" && process.env.HOME !== "")
        homes.add(process.env.HOME);
    for (const h of homes) {
        const piRaw = resolve(h, ".pi");
        const piCan = canonicalPath(piRaw);
        for (const c of candidates) {
            if (isSameOrInsidePath(c, piRaw) || isSameOrInsidePath(c, piCan))
                return true;
        }
    }
    for (const c of candidates) {
        for (const d of deniedRoots) {
            if (isSameOrInsidePath(c, d))
                return true;
        }
    }
    return false;
}
function stripDataVolumePrefix(pathStr) {
    return pathStr.replace(/^\/System\/Volumes\/Data(?=\/|$)/i, "") || "/";
}
export function overlapsDenied(rawPath, realOrCanPath, baseDir, env, deniedRoots) {
    if (overlapsPi(rawPath, baseDir, env.HOME))
        return true;
    if (realOrCanPath !== null && overlapsPi(realOrCanPath, baseDir, env.HOME))
        return true;
    const resolvedRaw = resolve(baseDir, rawPath);
    const canRaw = canonicalPath(rawPath, baseDir);
    const candidates = [
        resolvedRaw,
        canRaw,
        stripDataVolumePrefix(resolvedRaw),
        stripDataVolumePrefix(canRaw),
    ];
    if (realOrCanPath !== null) {
        const canReal = canonicalPath(realOrCanPath, baseDir);
        candidates.push(realOrCanPath, canReal, stripDataVolumePrefix(realOrCanPath), stripDataVolumePrefix(canReal));
    }
    for (const c of candidates) {
        if (overlapsPi(c, baseDir, env.HOME))
            return true;
        for (const d of deniedRoots) {
            if (pathsOverlap(c, d))
                return true;
        }
    }
    return false;
}
export function isHomeOrAbove(realDir, env) {
    if (writerRefusal(realDir))
        return true;
    const envHomeRaw = resolveHome(env);
    if (envHomeRaw !== "") {
        const nh = foldPath(stripTrailingSep(canonicalPath(envHomeRaw)));
        const nr = foldPath(stripTrailingSep(realDir));
        if (nh !== "" && (nh === nr || (parse(nr).root === nr ? nh.startsWith(nr) : nh.startsWith(`${nr}${sep}`)))) {
            return true;
        }
    }
    return false;
}
function hasPathHygieneError(label, value) {
    if (value === "")
        return `${label} must be a non-empty path`;
    if (CTRL_CHAR_RE.test(value))
        return `${label} must not contain control characters or NUL`;
    if (value.includes("~"))
        return `${label} must not contain '~'`;
    return null;
}
export function hasGitSegment(pathStr) {
    return pathStr.split(IS_WIN32 ? /[\\/]/ : "/").some((part) => part !== "" && fold(part) === ".git");
}
export function validateConfinementRoot(rawRoot, label, serverCwd, env, deniedRoots) {
    const hygiene = hasPathHygieneError(label, rawRoot);
    if (hygiene !== null)
        return { ok: false, error: hygiene };
    if (!isAbsolute(rawRoot))
        return { ok: false, error: `${label} must be an absolute path` };
    if (hasGitSegment(rawRoot))
        return { ok: false, error: `${label} must not be inside a .git directory` };
    if (overlapsDenied(rawRoot, null, serverCwd, env, deniedRoots)) {
        return { ok: false, error: `${label} overlaps a restricted path` };
    }
    let realRoot;
    try {
        realRoot = realpathSync.native(rawRoot);
    }
    catch {
        return { ok: false, error: `${label} does not exist` };
    }
    let isDir = false;
    try {
        isDir = statSync(realRoot).isDirectory();
    }
    catch {
        isDir = false;
    }
    if (!isDir)
        return { ok: false, error: `${label} is not a directory` };
    if (hasGitSegment(realRoot))
        return { ok: false, error: `${label} resolves inside a .git directory` };
    if (isHomeOrAbove(realRoot, env)) {
        return { ok: false, error: `${label} must not be '/' or the home directory (or above it)` };
    }
    if (overlapsDenied(rawRoot, realRoot, serverCwd, env, deniedRoots)) {
        return { ok: false, error: `${label} overlaps a restricted path` };
    }
    return { ok: true, realRoot };
}
export function validateAttachedFile(rawFile, realRoot, env, deniedRoots) {
    const hygiene = hasPathHygieneError("files entry", rawFile);
    if (hygiene !== null)
        return { ok: false, error: hygiene };
    const candidate = isAbsolute(rawFile) ? rawFile : resolve(realRoot, rawFile);
    if (hasGitSegment(rawFile) || hasGitSegment(candidate)) {
        return { ok: false, error: "file path must not be inside a .git directory" };
    }
    if (overlapsDenied(rawFile, candidate, realRoot, env, deniedRoots)) {
        return { ok: false, error: "file path overlaps a restricted path" };
    }
    let realFile;
    try {
        realFile = realpathSync.native(candidate);
    }
    catch {
        return { ok: false, error: `file does not exist: ${rawFile}` };
    }
    let isFile = false;
    try {
        isFile = statSync(realFile).isFile();
    }
    catch {
        isFile = false;
    }
    if (!isFile)
        return { ok: false, error: `file is not a regular file: ${rawFile}` };
    if (hasGitSegment(realFile)) {
        return { ok: false, error: "resolved file path must not be inside a .git directory" };
    }
    if (realFile === realRoot || !insideFolder(realFile, realRoot)) {
        return { ok: false, error: `file escapes workspace confinement root: ${rawFile}` };
    }
    if (overlapsDenied(rawFile, realFile, realRoot, env, deniedRoots)) {
        return { ok: false, error: "resolved file path overlaps a restricted path" };
    }
    return { ok: true, realFile };
}
