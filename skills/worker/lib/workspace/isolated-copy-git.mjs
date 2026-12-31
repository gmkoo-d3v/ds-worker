import { remainingMs as timeRemaining } from "../platform/guards.mjs";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { cleanGitEnv, git } from "./capture-git.mjs";
import { DEV_NULL, IS_WIN32, absent } from "../platform/io.mjs";
import { DeadlineExceeded } from "../platform/process-watchdog.mjs";
import { checkDeadline } from "./isolated-copy-tree.mjs";
export class RepoRefusalError extends Error {
    constructor(message) {
        super(message);
        this.name = "RepoRefusalError";
    }
}
const NO_PUSH = IS_WIN32 ? "file:////./NUL/ds-worker-copy" : "/dev/null/ds-worker-copy";
function remainingMs(deadlineMs) {
    return timeRemaining(deadlineMs, "max-runtime exceeded while preparing run", (message) => new DeadlineExceeded(message));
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
const reservedHead = (ref) => /^refs\/heads\/head(?:\/|$)/i.test(ref);
function branchFetches(refs) {
    const ordinary = ["+refs/heads/*:refs/remotes/origin/*"];
    const reserved = [];
    if (refs.some(reservedHead)) {
        let roots = [""];
        for (const letter of "HEAD")
            roots = roots.flatMap(prefix => [prefix + letter, prefix + letter.toLowerCase()]);
        for (const root of roots) {
            ordinary.push(`^refs/heads/${root}`, `^refs/heads/${root}/*`);
            const ref = `refs/heads/${root}`;
            if (refs.includes(ref))
                reserved.push(`+${ref}:refs/dswork/origin/${root}`);
            if (refs.some(name => name.startsWith(ref + "/")))
                reserved.push(`+${ref}/*:refs/dswork/origin/${root}/*`);
        }
    }
    return { ordinary, reserved };
}
function initializeWin32Clone(clone, run, source, effSource, symRef, headSha, deadlineMs) {
    const format = gitAt(effSource, ["rev-parse", "--show-object-format"], deadlineMs);
    run(format.stdout?.trim() === "sha256" ? ["init", "-q", "--object-format=sha256"] : ["init", "-q"]);
    const fileUrl = pathToFileURL(effSource).href;
    const advertised = run(["ls-remote", fileUrl, "HEAD", "refs/heads/*"]);
    const refs = new Map();
    for (const line of advertised.split(/\r?\n/)) {
        const [oid, ref] = line.split("\t");
        if (ref && oid)
            refs.set(ref, oid);
    }
    const branch = symRef.replace(/^refs\/heads\//, "");
    const attached = refs.has(symRef);
    const tip = refs.get(symRef) ?? refs.get("HEAD") ?? "";
    if (tip !== headSha || (!tip && !symRef)) {
        throw new RepoRefusalError("source HEAD is unavailable or changed while preparing the copy");
    }
    const { ordinary, reserved } = branchFetches([...refs.keys()]);
    const conflict = attached && reservedHead(symRef);
    const remote = (name, specs) => {
        run(["config", `remote.${name}.url`, source]);
        run(["config", `remote.${name}.pushurl`, NO_PUSH]);
        const fetches = specs.map(spec => `\tfetch = ${spec}\n`).join("");
        appendFileSync(join(clone, ".git", "config"), `[remote "${name}"]\n${fetches}`);
    };
    const fetch = ["fetch", "--quiet", "--update-shallow", fileUrl];
    remote("origin", ordinary);
    run([...fetch, ...ordinary, "+refs/tags/*:refs/tags/*", ...(tip && !attached ? ["HEAD"] : [])]);
    if (reserved.length) {
        remote("dswork-head", reserved);
        run([...fetch, ...reserved]);
    }
    if (attached) {
        const trackingRef = (conflict ? "refs/dswork/origin/" : "refs/remotes/origin/") + branch;
        run(["update-ref", symRef, trackingRef]);
        run(["symbolic-ref", "refs/remotes/origin/HEAD", trackingRef]);
        run(["config", `branch.${branch}.remote`, conflict ? "dswork-head" : "origin"]);
        run(["config", `branch.${branch}.merge`, symRef]);
    }
    if (tip && !attached)
        run(["update-ref", "--no-deref", "HEAD", tip]);
    else
        run(["symbolic-ref", "HEAD", symRef]);
}
function cloneWin32WorkTree(source, effSource, run, work, symRef, headSha, deadlineMs) {
    const useShortClone = join(run, "clone").length >= 200;
    const clone = useShortClone ? mkdtempSync(join(tmpdir(), "ds-cl-")) : join(run, "clone");
    try {
        mkdirSync(clone, { recursive: true, mode: 0o700 });
        const cloneGit = (args) => {
            const r = gitAt(clone, args, deadlineMs);
            if (r.status === 0)
                return r.stdout;
            const message = `${r.stderr ?? ""}${r.error?.message ?? ""}`.trim();
            if (args[0] === "fetch" && /promisor|partial|missing|could not read|unable to access/i.test(message)) {
                throw new RepoRefusalError(`git clone --no-local failed (missing offline objects?): ${message}`);
            }
            throw new Error(`git ${args[0]} failed: ${message}`);
        };
        initializeWin32Clone(clone, cloneGit, source, effSource, symRef, headSha, deadlineMs);
        for (const key of ["remote.origin.promisor", "remote.origin.partialclonefilter", "extensions.partialclone"]) {
            gitAt(clone, ["config", "--unset-all", key], deadlineMs);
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
            const current = gitAt(clone, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], deadlineMs);
            if (current.status !== 0 || current.stdout.trim() !== headSha) {
                throw new RepoRefusalError("copy failed to preserve the source HEAD");
            }
            const revCheck = gitAt(clone, ["rev-list", "--objects", "--missing=print", "HEAD"], deadlineMs);
            if (revCheck.status !== 0 || revCheck.stdout.split("\n").some((line) => line.startsWith("?"))) {
                throw new RepoRefusalError("repository has missing offline/promisor objects; cannot run self-contained copy");
            }
            cloneGit(["read-tree", "HEAD"]);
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
        if (detached || IS_WIN32) {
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
            return git(gitDir, [tree, ...args], { timeoutMs: remainingMs(deadlineMs) });
        };
        const mustWorkGit = (args) => {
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
                mustGit(gitDir, ["fetch", "--quiet", source, headSha], deadlineMs);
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
