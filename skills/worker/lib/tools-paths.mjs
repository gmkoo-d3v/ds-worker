import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { IS_WIN32, absent, canonicalPath, fold, foldPath, isInvalidWin32Segment } from "./io.mjs";
function normalizeWin32Seg(seg) {
    return IS_WIN32 ? seg.split(":")[0].replace(/[. ]+$/, "") : seg;
}
export function hasGitComponent(relPath) {
    return relPath.split(IS_WIN32 ? /[\\/]/ : "/").some((seg) => seg !== "" && fold(normalizeWin32Seg(seg)) === ".git");
}
const ALLOWED_DOTENV_TEMPLATES = new Set([
    ".env.example",
    ".env.sample",
    ".env.template",
    ".env.dist",
    ".env.defaults",
]);
const SECRET_EXACT_NAMES = new Set([
    "id_rsa",
    "id_ed25519",
    "id_ecdsa",
    "id_dsa",
    ".netrc",
    ".npmrc",
    ".pypirc",
]);
const SECRET_EXTENSIONS = [
    ".pem",
    ".key",
    ".p12",
    ".pfx",
    ".jks",
    ".keystore",
    ".kdbx",
];
export function isProjectSecretSegment(seg) {
    const lowered = fold(normalizeWin32Seg(seg));
    if (lowered === "")
        return false;
    if (lowered === ".env")
        return true;
    if (lowered.startsWith(".env.")) {
        return !ALLOWED_DOTENV_TEMPLATES.has(lowered);
    }
    if (SECRET_EXACT_NAMES.has(lowered))
        return true;
    for (const ext of SECRET_EXTENSIONS) {
        if (lowered.endsWith(ext))
            return true;
    }
    return false;
}
export function isProjectSecretPath(relPath) {
    return relPath.split(IS_WIN32 ? /[\\/]/ : "/").some((seg) => seg !== "" && isProjectSecretSegment(seg));
}
export function projectSecretBlockedMessage(displayPath) {
    return `access to project secret file '${displayPath}' is blocked (pass --allow-dotenv or set DS_ALLOW_DOTENV=1 to opt in)`;
}
export function safeRealpath(path) {
    try {
        return realpathSync.native(path);
    }
    catch {
        return canonicalPath(path);
    }
}
export function relativeWithinRoot(target, root) {
    const tRoot = parse(target).root;
    const rRoot = parse(root).root;
    const t = target.length > Math.max(1, tRoot.length) && target.endsWith(sep) ? target.slice(0, -1) : target;
    const r = root.length > Math.max(1, rRoot.length) && root.endsWith(sep) ? root.slice(0, -1) : root;
    const ft = foldPath(t);
    const fr = foldPath(r);
    if (IS_WIN32 && tRoot !== "" && rRoot !== "" && foldPath(tRoot) !== foldPath(rRoot)) {
        return null;
    }
    const fRoot = foldPath(rRoot);
    if (fr === sep || (IS_WIN32 && fRoot !== "" && fr === fRoot)) {
        if (!ft.startsWith(fr))
            return null;
        return t.slice(r.length).split(IS_WIN32 ? /[\\/]/ : sep).filter(Boolean).join("/");
    }
    if (ft === fr)
        return "";
    if (!ft.startsWith(`${fr}${sep}`))
        return null;
    const rSegs = r.slice(rRoot.length).split(IS_WIN32 ? /[\\/]/ : sep).filter(Boolean);
    const tSegs = t.slice(tRoot.length).split(IS_WIN32 ? /[\\/]/ : sep).filter(Boolean);
    return tSegs.slice(rSegs.length).join("/");
}
export function resolveContainedPath(rootDir, cwd, rawPath, opts = {}) {
    if (rawPath === "" || rawPath.includes("\0")) {
        throw new Error("path must be non-empty and must not contain NUL bytes");
    }
    if (IS_WIN32) {
        let checkRaw = rawPath.startsWith("\\\\?\\") ? rawPath.slice(4) : rawPath;
        if (/^[A-Za-z]:/.test(checkRaw))
            checkRaw = checkRaw.slice(2);
        if (checkRaw.includes(":")) {
            throw new Error(`path must not contain ':' on Windows: ${rawPath}`);
        }
        const rawSegs = checkRaw.split(/[\\/]/).filter(Boolean);
        for (const seg of rawSegs) {
            if (isInvalidWin32Segment(seg)) {
                throw new Error(`invalid Windows path segment: ${rawPath}`);
            }
        }
    }
    const rootReal = safeRealpath(rootDir);
    const cwdReal = safeRealpath(cwd);
    if (relativeWithinRoot(cwdReal, rootReal) === null) {
        throw new Error(`working directory escapes workspace root: ${cwd}`);
    }
    let rel;
    if (isAbsolute(rawPath)) {
        const absCandidate = resolve(rawPath);
        rel = relativeWithinRoot(absCandidate, rootReal);
        if (rel === null) {
            rel = relativeWithinRoot(absCandidate, resolve(rootDir));
        }
        if (rel === null) {
            const relFromRawCwd = relativeWithinRoot(absCandidate, resolve(cwd));
            if (relFromRawCwd !== null) {
                const rebased = resolve(cwdReal, relFromRawCwd);
                rel = relativeWithinRoot(rebased, rootReal);
            }
        }
    }
    else {
        const absCandidate = resolve(cwdReal, rawPath);
        rel = relativeWithinRoot(absCandidate, rootReal);
    }
    if (rel === null || rel.split("/").some((seg) => seg === "..")) {
        throw new Error(`path escapes workspace root: ${rawPath}`);
    }
    if (IS_WIN32 && rel.split("/").some((seg) => seg.includes(":"))) {
        throw new Error(`path must not contain ':' on Windows: ${rawPath}`);
    }
    if (hasGitComponent(rel)) {
        throw new Error(`access to .git path is forbidden: ${rawPath}`);
    }
    if (opts.blockProjectSecrets && isProjectSecretPath(rel)) {
        throw new Error(projectSecretBlockedMessage(rawPath));
    }
    const segs = rel === "" ? [] : rel.split("/").filter(Boolean);
    let cur = rootReal;
    for (let i = 0; i < segs.length; i += 1) {
        const seg = segs[i];
        const isLeaf = i === segs.length - 1;
        const next = join(cur, seg);
        let st;
        try {
            st = lstatSync(next);
        }
        catch (error) {
            if (absent(error)) {
                if (isLeaf && opts.allowMissingLeaf) {
                    cur = next;
                    break;
                }
                if (!isLeaf && opts.createParents) {
                    mkdirSync(next, { mode: 0o755 });
                    cur = next;
                    continue;
                }
                if (opts.allowMissingLeaf && opts.createParents) {
                    cur = next;
                    continue;
                }
            }
            throw new Error(`path not accessible: ${rawPath}`);
        }
        if (st.isSymbolicLink()) {
            if (opts.blockProjectSecrets) {
                const targetReal = safeRealpath(next);
                const targetRel = relativeWithinRoot(targetReal, rootReal);
                if (isProjectSecretPath(targetRel ?? targetReal)) {
                    throw new Error(projectSecretBlockedMessage(rawPath));
                }
            }
            throw new Error(`symlink traversal refused: ${rawPath}`);
        }
        if (!isLeaf && !st.isDirectory()) {
            throw new Error(`non-directory parent component: ${rawPath}`);
        }
        cur = next;
    }
    const parentToCheck = segs.length === 0 ? rootReal : dirname(cur);
    const parentReal = safeRealpath(parentToCheck);
    if (relativeWithinRoot(parentReal, rootReal) === null) {
        throw new Error(`resolved parent escapes workspace root: ${rawPath}`);
    }
    const finalReal = safeRealpath(cur);
    const finalRel = relativeWithinRoot(finalReal, rootReal);
    if (finalRel !== null && hasGitComponent(finalRel)) {
        throw new Error(`access to .git path is forbidden: ${rawPath}`);
    }
    if (opts.blockProjectSecrets && finalRel !== null && isProjectSecretPath(finalRel)) {
        throw new Error(projectSecretBlockedMessage(rawPath));
    }
    return { abs: cur, rel };
}
export function displayRelativePath(cwdReal, abs) {
    const rel = relative(cwdReal, abs).split(sep).join("/");
    return rel === "" ? "." : rel;
}
