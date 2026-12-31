import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { cleanGitEnv, git } from "./capture-git.mjs";
import { DEV_NULL, IS_WIN32, absent } from "./io.mjs";
import { DeadlineExceeded } from "./process-watchdog.mjs";
import { checkDeadline } from "./isolated-copy-tree.mjs";
export class RepoRefusalError extends Error {
    constructor(message) {
        super(message);
        this.name = "RepoRefusalError";
    }
}
const NO_PUSH = IS_WIN32 ? "file:////./NUL/ds-worker-copy" : "/dev/null/ds-worker-copy";
function remainingMs(deadlineMs) {
    if (deadlineMs === undefined)
        return undefined;
    const left = deadlineMs - performance.now();
    if (left <= 0)
        throw new DeadlineExceeded("max-runtime exceeded while preparing run");
    return Math.max(1, Math.floor(left));
}
function throwIfGitTimedOut(error, deadlineMs) {
    if (error instanceof DeadlineExceeded)
        throw error;
    if (error?.code === "ETIMEDOUT") {
        throw new DeadlineExceeded("max-runtime exceeded while preparing run");
    }
    checkDeadline(deadlineMs);
}
function resolveWin32GitDir(top) {
    const dotGit = join(top, ".git");
    const st = lstatSync(dotGit, { throwIfNoEntry: false });
    if (st === undefined)
        return null;
    if (st.isDirectory())
        return dotGit;
    if (st.isFile()) {
        const raw = readFileSync(dotGit, "utf8");
        const match = /^gitdir:\s*(.+?)\r?$/m.exec(raw);
        if (match !== null && match[1] !== undefined) {
            return resolve(top, match[1].trim());
        }
    }
    return null;
}
function findShortAncestor(dir) {
    let anchor = dirname(dir);
    while (anchor.length >= 248) {
        const parent = dirname(anchor);
        if (parent === anchor)
            break;
        anchor = parent;
    }
    return anchor;
}
function win32GitCwdArgs(dir, args) {
    if (IS_WIN32 && dir.length >= 248) {
        const gitDir = resolveWin32GitDir(dir);
        const anchor = findShortAncestor(dir);
        if (gitDir !== null) {
            const relGit = relative(anchor, gitDir) || ".";
            const relWork = relative(anchor, dir) || ".";
            return { cwd: anchor, args: [`--git-dir=${relGit}`, `--work-tree=${relWork}`, ...args] };
        }
        const root = parse(dir).root || "C:\\";
        return { cwd: root, args: ["-C", dir, ...args] };
    }
    return { cwd: dir, args };
}
function withWin32ShortSource(source, fn) {
    if (!IS_WIN32 || source.length < 248 || /^\\\\/.test(source)) {
        return fn(source);
    }
    let tmpDir = null;
    let juncPath = null;
    try {
        tmpDir = mkdtempSync(join(tmpdir(), "ds-src-"));
        juncPath = join(tmpDir, "r");
        symlinkSync(source, juncPath, "junction");
    }
    catch {
        if (tmpDir !== null) {
            try {
                rmdirSync(tmpDir);
            }
            catch { }
        }
        return fn(source);
    }
    try {
        return fn(juncPath);
    }
    finally {
        try {
            rmdirSync(juncPath);
        }
        catch { }
        try {
            rmdirSync(tmpDir);
        }
        catch { }
    }
}
export function moveDirCrossDevice(src, dst) {
    try {
        renameSync(src, dst);
    }
    catch (error) {
        const code = error?.code;
        if (code !== "EXDEV" && code !== "EPERM" && code !== "EACCES")
            throw error;
        cpSync(src, dst, { recursive: true });
        rmSync(src, { recursive: true, force: true });
    }
}
export function sourceTop(dir, deadlineMs) {
    const timeout = remainingMs(deadlineMs);
    let probe = dir;
    if (IS_WIN32 && dir.length >= 248) {
        while (probe.length >= 248) {
            if (lstatSync(join(probe, ".git"), { throwIfNoEntry: false }) !== undefined)
                break;
            const parent = dirname(probe);
            if (parent === probe)
                break;
            probe = parent;
        }
    }
    if (IS_WIN32 && probe.length >= 248) {
        if (/^\\\\/.test(probe)) {
            checkDeadline(deadlineMs);
            const dotGitStat = lstatSync(join(probe, ".git"), { throwIfNoEntry: false });
            if (dotGitStat === undefined)
                return null;
            const gitDir = resolveWin32GitDir(probe);
            if (gitDir === null) {
                throw new Error(`git cannot tell whether ${dir} is in a repository: fatal: invalid gitfile format: ${join(probe, ".git")}`);
            }
            if (dotGitStat.isDirectory() && lstatSync(join(gitDir, "HEAD"), { throwIfNoEntry: false }) === undefined) {
                return null;
            }
            throw new Error(`git cannot tell whether ${dir} is in a repository: fatal: detected dubious ownership in repository at '${probe.replace(/\\/g, "/")}'`);
        }
        return withWin32ShortSource(probe, (shortProbe) => {
            const r = spawnSync("git", ["-c", `core.hooksPath=${DEV_NULL}`, "-c", "core.fsmonitor=false", "-c", "core.longpaths=true", "rev-parse", "--show-toplevel"], {
                cwd: shortProbe,
                env: { ...cleanGitEnv(), LC_ALL: "C", LANGUAGE: "" },
                encoding: "utf8",
                maxBuffer: Infinity,
                windowsHide: true,
                ...(timeout === undefined ? {} : { timeout, killSignal: "SIGKILL" }),
            });
            const stderr = `${r.stderr ?? ""}${r.error?.message ?? ""}`.trim();
            if (r.error !== undefined)
                throwIfGitTimedOut(r.error, deadlineMs);
            if (r.status === 128 && /^fatal: not a git repository\b/m.test(stderr))
                return null;
            const top = r.status === 0 ? (r.stdout ?? "").replace(/\r?\n$/, "") : "";
            if (top === "") {
                checkDeadline(deadlineMs);
                throw new Error(`git cannot tell whether ${dir} is in a repository: ${stderr === "" ? `exit ${r.status ?? "?"}` : stderr}`);
            }
            return realpathSync.native(probe);
        });
    }
    const call = win32GitCwdArgs(probe, ["rev-parse", "--show-toplevel"]);
    const r = spawnSync("git", ["-c", `core.hooksPath=${DEV_NULL}`, "-c", "core.fsmonitor=false", ...(IS_WIN32 ? ["-c", "core.longpaths=true"] : []), ...call.args], {
        cwd: call.cwd,
        env: { ...cleanGitEnv(), LC_ALL: "C", LANGUAGE: "" },
        encoding: "utf8",
        maxBuffer: Infinity,
        windowsHide: true,
        ...(timeout === undefined ? {} : { timeout, killSignal: "SIGKILL" }),
    });
    const stderr = `${r.stderr ?? ""}${r.error?.message ?? ""}`.trim();
    if (r.error !== undefined)
        throwIfGitTimedOut(r.error, deadlineMs);
    if (r.status === 128 && /^fatal: not a git repository\b/m.test(stderr))
        return null;
    const top = r.status === 0 ? (r.stdout ?? "").replace(/\r?\n$/, "") : "";
    if (top === "") {
        checkDeadline(deadlineMs);
        throw new Error(`git cannot tell whether ${dir} is in a repository: ${stderr === "" ? `exit ${r.status ?? "?"}` : stderr}`);
    }
    return realpathSync.native(top);
}
export function userExclude(top, deadlineMs) {
    if (IS_WIN32 && top.length >= 248) {
        const gitDir = resolveWin32GitDir(top);
        if (gitDir !== null) {
            let commonDir = gitDir;
            try {
                const rawCommon = readFileSync(join(gitDir, "commondir"), "utf8").trim();
                if (rawCommon !== "")
                    commonDir = resolve(gitDir, rawCommon);
            }
            catch (error) {
                if (!absent(error))
                    throw error;
            }
            try {
                return readFileSync(join(commonDir, "info", "exclude"));
            }
            catch (error) {
                if (absent(error))
                    return Buffer.alloc(0);
                throw error;
            }
        }
    }
    const timeout = remainingMs(deadlineMs);
    const call = win32GitCwdArgs(top, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"]);
    const r = spawnSync("git", ["-c", `core.hooksPath=${DEV_NULL}`, "-c", "core.fsmonitor=false", ...(IS_WIN32 ? ["-c", "core.longpaths=true"] : []), ...call.args], {
        cwd: call.cwd,
        env: cleanGitEnv(),
        encoding: "utf8",
        maxBuffer: Infinity,
        windowsHide: true,
        ...(timeout === undefined ? {} : { timeout, killSignal: "SIGKILL" }),
    });
    if (r.error !== undefined)
        throwIfGitTimedOut(r.error, deadlineMs);
    const path = r.status === 0 ? (r.stdout ?? "").replace(/\r?\n$/, "") : "";
    if (path === "") {
        checkDeadline(deadlineMs);
        throw new Error(`git cannot name the repository's info/exclude: ${`${r.stderr ?? ""}${r.error?.message ?? ""}`.trim()}`);
    }
    try {
        return readFileSync(path);
    }
    catch (error) {
        if (absent(error))
            return Buffer.alloc(0);
        throw error;
    }
}
export function mustGit(gitDir, args, deadlineMs) {
    const r = git(gitDir, args, { timeoutMs: remainingMs(deadlineMs) });
    if (r.status !== 0) {
        checkDeadline(deadlineMs);
        throw new Error(`git ${args.find((arg) => !arg.startsWith("-")) ?? ""} failed: ${r.stderr.trim()}`);
    }
}
function gitAt(cwd, args, deadlineMs) {
    return withWin32ShortSource(cwd, (shortCwd) => {
        const timeout = remainingMs(deadlineMs);
        const call = win32GitCwdArgs(shortCwd, args);
        const r = spawnSync("git", ["-c", `core.hooksPath=${DEV_NULL}`, "-c", "core.fsmonitor=false", "-c", "core.autocrlf=false", ...(IS_WIN32 ? ["-c", "core.longpaths=true"] : []), ...call.args], {
            cwd: call.cwd,
            env: cleanGitEnv(),
            encoding: "utf8",
            maxBuffer: Infinity,
            windowsHide: true,
            ...(timeout === undefined ? {} : { timeout, killSignal: "SIGKILL" }),
        });
        if (r.error !== undefined)
            throwIfGitTimedOut(r.error, deadlineMs);
        return r;
    });
}
function initializeWin32Clone(clone, source, effSource, symRef, deadlineMs) {
    mkdirSync(clone, { recursive: true, mode: 0o700 });
    const fmtRes = gitAt(effSource, ["rev-parse", "--show-object-format"], deadlineMs);
    const objFmt = fmtRes.status === 0 ? (fmtRes.stdout ?? "").trim() : "";
    const initArgs = objFmt === "sha256" ? ["init", "-q", "--object-format=sha256"] : ["init", "-q"];
    const initRes = gitAt(clone, initArgs, deadlineMs);
    if (initRes.status !== 0) {
        throw new Error(`git init failed: ${`${initRes.stderr ?? ""}${initRes.error?.message ?? ""}`.trim()}`);
    }
    const remRes = gitAt(clone, ["remote", "add", "origin", source], deadlineMs);
    if (remRes.status !== 0) {
        throw new Error(`git remote add failed: ${`${remRes.stderr ?? ""}${remRes.error?.message ?? ""}`.trim()}`);
    }
    const fileUrl = pathToFileURL(effSource).href;
    const forEachRes = gitAt(effSource, ["for-each-ref", "--count=1", "refs/heads/"], deadlineMs);
    if (forEachRes.status !== 0) {
        throw new Error(`git for-each-ref failed: ${`${forEachRes.stderr ?? ""}${forEachRes.error?.message ?? ""}`.trim() || `exit ${forEachRes.status ?? "?"}`}`);
    }
    const hasBranches = (forEachRes.stdout ?? "").trim() !== "";
    const tagRes = gitAt(effSource, ["for-each-ref", "--count=1", "refs/tags/"], deadlineMs);
    if (tagRes.status !== 0) {
        throw new Error(`git for-each-ref tags failed: ${`${tagRes.stderr ?? ""}${tagRes.error?.message ?? ""}`.trim() || `exit ${tagRes.status ?? "?"}`}`);
    }
    const hasTags = (tagRes.stdout ?? "").trim() !== "";
    const refspecs = [];
    if (hasBranches)
        refspecs.push("+refs/heads/*:refs/remotes/origin/*");
    if (hasTags)
        refspecs.push("+refs/tags/*:refs/tags/*");
    if (refspecs.length > 0) {
        const fetchRes = gitAt(clone, ["fetch", "--quiet", "--update-shallow", fileUrl, ...refspecs], deadlineMs);
        if (fetchRes.status !== 0) {
            const errMsg = `${fetchRes.stderr ?? ""}${fetchRes.error?.message ?? ""}`.trim();
            if (/promisor|partial|missing|could not read|unable to access/i.test(errMsg)) {
                throw new RepoRefusalError(`git clone --no-local failed (missing offline objects?): ${errMsg}`);
            }
            throw new Error(`git fetch failed: ${errMsg}`);
        }
    }
    if (symRef !== "") {
        const branchName = symRef.replace(/^refs\/heads\//, "");
        const remoteRef = `refs/remotes/origin/${branchName}`;
        if (gitAt(clone, ["rev-parse", "--verify", "-q", remoteRef], deadlineMs).status === 0) {
            const u1 = gitAt(clone, ["update-ref", symRef, remoteRef], deadlineMs);
            if (u1.status !== 0)
                throw new Error(`git update-ref failed: ${(u1.stderr ?? "").trim()}`);
        }
        const u2 = gitAt(clone, ["symbolic-ref", "HEAD", symRef], deadlineMs);
        if (u2.status !== 0)
            throw new Error(`git symbolic-ref failed: ${(u2.stderr ?? "").trim()}`);
    }
}
function cloneWin32WorkTree(source, effSource, run, work, symRef, headSha, deadlineMs) {
    const useShortClone = join(run, "clone").length >= 200;
    const clone = useShortClone ? mkdtempSync(join(tmpdir(), "ds-cl-")) : join(run, "clone");
    try {
        initializeWin32Clone(clone, source, effSource, symRef, deadlineMs);
        const cloneGit = (args) => {
            const r = gitAt(clone, args, deadlineMs);
            return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: `${r.stderr ?? ""}${r.error ? r.error.message : ""}` };
        };
        const mustCloneGit = (args) => {
            const r = gitAt(clone, args, deadlineMs);
            if (r.status !== 0)
                throw new Error(`git ${args[0]} failed: ${`${r.stderr ?? ""}${r.error ? r.error.message : ""}`.trim()}`);
        };
        mustCloneGit(["config", "remote.origin.pushurl", NO_PUSH]);
        for (const key of ["remote.origin.promisor", "remote.origin.partialclonefilter", "extensions.partialclone"]) {
            cloneGit(["config", "--unset-all", key]);
        }
        const cloneAlternatesPath = join(clone, ".git", "objects", "info", "alternates");
        let cloneAlternates = "";
        try {
            cloneAlternates = readFileSync(cloneAlternatesPath, "utf8").trim();
        }
        catch (error) {
            if (!absent(error))
                throw error;
        }
        if (cloneAlternates !== "") {
            throw new RepoRefusalError("cloned work/.git unexpectedly retains external alternates");
        }
        if (headSha !== "") {
            if (cloneGit(["cat-file", "-e", `${headSha}^{commit}`]).status !== 0) {
                const f = gitAt(clone, ["fetch", "--quiet", "--update-shallow", pathToFileURL(effSource).href, headSha], deadlineMs);
                if (f.status !== 0)
                    throw new Error(`git fetch failed: ${(f.stderr ?? "").trim()}`);
            }
            mustCloneGit(["update-ref", "--no-deref", "HEAD", headSha]);
        }
        if (cloneGit(["rev-parse", "--verify", "-q", "HEAD^{commit}"]).status === 0) {
            const revCheck = cloneGit(["rev-list", "--objects", "--missing=print", "HEAD"]);
            if (revCheck.status !== 0 || revCheck.stdout.split("\n").some((line) => line.startsWith("?"))) {
                throw new RepoRefusalError("repository has missing offline/promisor objects; cannot run self-contained copy");
            }
            mustCloneGit(["read-tree", "HEAD"]);
        }
        const mode = statSync(work).mode & 0o7777;
        chmodSync(work, mode | 0o700);
        moveDirCrossDevice(join(clone, ".git"), join(work, ".git"));
        chmodSync(work, mode);
        if (!useShortClone)
            rmdirSync(clone);
    }
    finally {
        if (useShortClone) {
            try {
                rmSync(clone, { recursive: true, force: true });
            }
            catch { }
        }
    }
}
export function workGit(source, run, work, deadlineMs) {
    return withWin32ShortSource(source, (effSource) => {
        const symRes = gitAt(effSource, ["symbolic-ref", "-q", "HEAD"], deadlineMs);
        if (symRes.status !== 0 && symRes.status !== 1) {
            throw new Error(`git symbolic-ref failed: ${`${symRes.stderr ?? ""}${symRes.error?.message ?? ""}`.trim() || `exit ${symRes.status ?? "?"}`}`);
        }
        const detached = symRes.status !== 0;
        const symRef = detached ? "" : (symRes.stdout ?? "").trim();
        let headSha = "";
        if (detached) {
            const revRes = gitAt(effSource, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], deadlineMs);
            if (revRes.status !== 0 && revRes.status !== 1) {
                throw new Error(`git rev-parse HEAD failed: ${`${revRes.stderr ?? ""}${revRes.error?.message ?? ""}`.trim() || `exit ${revRes.status ?? "?"}`}`);
            }
            headSha = revRes.status === 0 ? (revRes.stdout ?? "").trim() : "";
        }
        const clone = join(run, "clone");
        if (IS_WIN32) {
            cloneWin32WorkTree(source, effSource, run, work, symRef, headSha, deadlineMs);
            return;
        }
        else {
            const r = gitAt(run, ["clone", "--quiet", "--no-local", "--no-checkout", "--", source, clone], deadlineMs);
            if (r.status !== 0) {
                const errMsg = `${r.stderr ?? ""}${r.error?.message ?? ""}`.trim();
                if (/promisor|partial|missing|could not read|unable to access/i.test(errMsg)) {
                    throw new RepoRefusalError(`git clone --no-local failed (missing offline objects?): ${errMsg}`);
                }
                throw new Error(`git clone failed: ${errMsg}`);
            }
        }
        const mode = statSync(work).mode & 0o7777;
        chmodSync(work, mode | 0o700);
        renameSync(join(clone, ".git"), join(work, ".git"));
        chmodSync(work, mode);
        rmdirSync(clone);
        const gitDir = join(work, ".git");
        const tree = `--work-tree=${work}`;
        const runWorkGit = (args) => {
            if (IS_WIN32) {
                const r = gitAt(work, args, deadlineMs);
                return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: `${r.stderr ?? ""}${r.error ? r.error.message : ""}` };
            }
            return git(gitDir, [tree, ...args], { timeoutMs: remainingMs(deadlineMs) });
        };
        const mustWorkGit = (args) => {
            if (IS_WIN32) {
                const r = gitAt(work, args, deadlineMs);
                if (r.status !== 0)
                    throw new Error(`git ${args[0]} failed: ${`${r.stderr ?? ""}${r.error ? r.error.message : ""}`.trim()}`);
                return;
            }
            mustGit(gitDir, [tree, ...args], deadlineMs);
        };
        mustWorkGit(["config", "remote.origin.pushurl", NO_PUSH]);
        for (const key of ["remote.origin.promisor", "remote.origin.partialclonefilter", "extensions.partialclone"]) {
            runWorkGit(["config", "--unset-all", key]);
        }
        const alternatesPath = join(gitDir, "objects", "info", "alternates");
        let alternates = "";
        try {
            alternates = readFileSync(alternatesPath, "utf8").trim();
        }
        catch (error) {
            if (!absent(error))
                throw error;
        }
        if (alternates !== "") {
            throw new RepoRefusalError("cloned work/.git unexpectedly retains external alternates");
        }
        if (headSha !== "") {
            if (runWorkGit(["cat-file", "-e", `${headSha}^{commit}`]).status !== 0) {
                if (IS_WIN32) {
                    const f = gitAt(work, ["fetch", "--quiet", "--update-shallow", pathToFileURL(effSource).href, headSha], deadlineMs);
                    if (f.status !== 0)
                        throw new Error(`git fetch failed: ${(f.stderr ?? "").trim()}`);
                }
                else {
                    mustGit(gitDir, ["fetch", "--quiet", source, headSha], deadlineMs);
                }
            }
            mustWorkGit(["update-ref", "--no-deref", "HEAD", headSha]);
        }
        if (runWorkGit(["rev-parse", "--verify", "-q", "HEAD^{commit}"]).status === 0) {
            const revCheck = runWorkGit(["rev-list", "--objects", "--missing=print", "HEAD"]);
            if (revCheck.status !== 0 || revCheck.stdout.split("\n").some((line) => line.startsWith("?"))) {
                throw new RepoRefusalError("repository has missing offline/promisor objects; cannot run self-contained copy");
            }
            mustWorkGit(["read-tree", "HEAD"]);
        }
    });
}
