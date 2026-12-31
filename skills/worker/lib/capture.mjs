import { spawnSync } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { closeSync, constants, copyFileSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, readSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { DEV_NULL, IS_WIN32, absent, fold, openNoFollowSync } from "./io.mjs";
import { candidates, scanTree } from "./isolated-copy.mjs";
import { DeadlineExceeded } from "./process-watchdog.mjs";
export { fold };
const FLAGGED_NAMES = new Set([
    "opencode.json", "opencode.jsonc", ".pi", ".envrc", "package.json", ".mcp.json", ".pre-commit-config.yaml", ".npmrc",
    "claude.md", "claude.local.md", "agents.md", "agents.override.md", "gemini.md", ".cursorrules", ".devcontainer.json",
    ".yarnrc", ".yarnrc.yml", ".pnpmfile.cjs", ".pnpmfile.mjs", "pnpmfile.js", ".pnp.cjs", ".pnp.loader.mjs",
    "mise.toml", ".mise.toml", "mise.local.toml", ".mise.local.toml", "rust-toolchain", "rust-toolchain.toml",
    "bunfig.toml", "pnpm-workspace.yaml",
]);
const FLAGGED_DIRS = new Set([
    ".opencode", ".pi", ".vscode", ".idea", ".claude", ".husky", ".cursor", ".devcontainer",
    ".codex", ".gemini", ".agents", ".lefthook", ".lefthook-local", "mise-tasks", ".mise-tasks",
]);
const FLAGGED_NAME_PATTERNS = [
    /^\.?lefthook(-local)?\.(yml|yaml|toml|json|jsonc)$/,
    /^\.?mise\.[a-z0-9._-]+\.toml$/,
];
const FLAGGED_DIR_SEQS = [
    [".yarn", "plugins"], [".yarn", "releases"],
    [".mise", "tasks"], ["mise", "tasks"], [".config", "mise", "tasks"],
];
const FLAGGED_FILE_SEQS = [
    [".cargo", "config"], [".cargo", "config.toml"],
    [".mise", "config.toml"], [".mise", "config.local.toml"],
    ["mise", "config.toml"], ["mise", "config.local.toml"],
    [".config", "mise", "config.toml"], [".config", "mise", "config.local.toml"],
    [".config", "mise.toml"], [".config", "mise.local.toml"],
];
const FLAGGED_CONFD_SEQS = [
    [".mise", "conf.d"], ["mise", "conf.d"], [".config", "mise", "conf.d"],
];
const ARGS_PER_CALL = IS_WIN32 ? 16 * 1024 : 64 * 1024;
const COMPARE_CHUNK_BYTES = 64 * 1024;
function readFullChunk(fd, buf, expected) {
    let total = 0;
    while (total < expected) {
        const n = readSync(fd, buf, total, expected - total, null);
        if (n === 0)
            break;
        total += n;
    }
    return total;
}
function compareUnchangedSideBySide(workRoot, baseRoot, unchangedPaths, postScan, baseScan, deadlineMs) {
    const workBuf = Buffer.allocUnsafe(COMPARE_CHUNK_BYTES);
    const baseBuf = Buffer.allocUnsafe(COMPARE_CHUNK_BYTES);
    for (let i = 0; i < unchangedPaths.length; i += 1) {
        if ((i & 255) === 0)
            remainingMs(deadlineMs);
        const rel = unchangedPaths[i];
        const workMeta = postScan.get(rel);
        const baseMeta = baseScan.get(rel);
        if (workMeta === undefined || baseMeta === undefined) {
            throw new Error(`post-A manifest consistency check failed: unchanged path differs from base: ${rel}`);
        }
        const workKind = workMeta[0];
        const baseKind = baseMeta[0];
        if (workKind !== baseKind || (workKind !== "f" && workKind !== "l")) {
            throw new Error(`post-A manifest consistency check failed: unchanged path differs from base: ${rel}`);
        }
        const workAbs = join(workRoot, rel);
        const baseAbs = join(baseRoot, rel);
        if (workKind === "l") {
            const workTarget = readlinkSync(workAbs, { encoding: "buffer" });
            const baseTarget = readlinkSync(baseAbs, { encoding: "buffer" });
            if (!workTarget.equals(baseTarget)) {
                throw new Error(`post-A manifest consistency check failed: unchanged path differs from base: ${rel}`);
            }
            continue;
        }
        let workFd;
        let baseFd;
        try {
            workFd = openNoFollowSync(workAbs, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
            baseFd = openNoFollowSync(baseAbs, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
            const workStat = fstatSync(workFd);
            const baseStat = fstatSync(baseFd);
            if (!workStat.isFile() ||
                !baseStat.isFile() ||
                workStat.size !== baseStat.size ||
                (!IS_WIN32 && ((workStat.mode & 0o100) !== 0) !== ((baseStat.mode & 0o100) !== 0))) {
                throw new Error(`post-A manifest consistency check failed: unchanged path differs from base: ${rel}`);
            }
            let left = workStat.size;
            while (left > 0) {
                const want = Math.min(COMPARE_CHUNK_BYTES, left);
                const workRead = readFullChunk(workFd, workBuf, want);
                const baseRead = readFullChunk(baseFd, baseBuf, want);
                if (workRead !== want || baseRead !== want || workBuf.compare(baseBuf, 0, want, 0, want) !== 0) {
                    throw new Error(`post-A manifest consistency check failed: unchanged path differs from base: ${rel}`);
                }
                left -= want;
            }
            if (readSync(workFd, workBuf, 0, 1, null) !== 0 || readSync(baseFd, baseBuf, 0, 1, null) !== 0) {
                throw new Error(`post-A manifest consistency check failed: unchanged path differs from base: ${rel}`);
            }
        }
        finally {
            if (workFd !== undefined)
                closeSync(workFd);
            if (baseFd !== undefined)
                closeSync(baseFd);
        }
    }
}
export function cleanGitEnv() {
    const env = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (!key.startsWith("GIT_"))
            env[key] = value;
    }
    return {
        ...env,
        GIT_CONFIG_GLOBAL: DEV_NULL,
        ...(IS_WIN32 ? { GIT_CONFIG_SYSTEM: DEV_NULL } : {}),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_COUNT: "0",
        GIT_ATTR_NOSYSTEM: "1",
    };
}
function withWin32ShortCwd(cwd, mountParent, fn) {
    if (!IS_WIN32 || cwd.length < 248 || /^\\\\/.test(cwd))
        return fn(cwd);
    const targetDir = mountParent ? dirname(cwd) : cwd;
    let tmpDir = null;
    let juncPath = null;
    try {
        tmpDir = mkdtempSync(join(tmpdir(), "ds-cwd-"));
        juncPath = join(tmpDir, "d");
        symlinkSync(targetDir, juncPath, "junction");
    }
    catch {
        if (tmpDir !== null) {
            try {
                rmdirSync(tmpDir);
            }
            catch { }
        }
        return fn(cwd);
    }
    try {
        return fn(mountParent ? join(juncPath, basename(cwd)) : juncPath);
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
export function gitRaw(gitDir, args, opts = {}) {
    const dir = resolve(gitDir);
    const effectiveCwd = opts.cwd ?? dirname(dir);
    let gitDirArg = dir;
    if (IS_WIN32) {
        const relDir = relative(effectiveCwd, dir);
        if (relDir === "") {
            gitDirArg = ".";
        }
        else if (!isAbsolute(relDir) && relDir.length < dir.length) {
            gitDirArg = relDir;
        }
    }
    const timeout = opts.timeoutMs === undefined ? undefined : Math.max(1, Math.floor(opts.timeoutMs));
    const mountParent = IS_WIN32 && (gitDirArg.startsWith("..\\") || gitDirArg === "..");
    const r = withWin32ShortCwd(effectiveCwd, mountParent, (shortCwd) => {
        const mappedArgs = shortCwd === effectiveCwd
            ? args
            : args.map((a) => (a === `--work-tree=${effectiveCwd}` ? "--work-tree=." : a));
        return spawnSync("git", [`--git-dir=${gitDirArg}`, "-c", `core.hooksPath=${DEV_NULL}`, "-c", "core.fsmonitor=false", "-c", `core.attributesFile=${DEV_NULL}`, ...(IS_WIN32 ? ["-c", "core.longpaths=true"] : []), ...mappedArgs], {
            cwd: shortCwd,
            env: { ...cleanGitEnv(), ...opts.env },
            input: opts.input,
            maxBuffer: Infinity,
            windowsHide: true,
            ...(timeout === undefined ? {} : { timeout, killSignal: "SIGKILL" }),
        });
    });
    const timedOut = r.error?.code === "ETIMEDOUT";
    const stderr = `${r.stderr?.toString("utf8") ?? ""}${r.error ? r.error.message : ""}`;
    return { status: r.status ?? 1, stdout: r.stdout ?? Buffer.alloc(0), stderr, ...(timedOut ? { timedOut: true } : {}) };
}
export function git(gitDir, args, opts = {}) {
    const r = gitRaw(gitDir, args, opts);
    return { status: r.status, stdout: r.stdout.toString("utf8"), stderr: r.stderr };
}
function must(gitDir, args, opts = {}) {
    const r = gitRaw(gitDir, args, opts);
    if (r.timedOut)
        throw new DeadlineExceeded(`git ${args[0]} timed out`);
    if (r.status !== 0)
        throw new Error(`git ${args[0]} failed: ${r.stderr.trim()}`);
    return r.stdout;
}
function pathStatMeta(abs) {
    try {
        const stat = lstatSync(abs, { bigint: true });
        const kind = stat.isDirectory() ? "dir"
            : stat.isSymbolicLink() ? "link"
                : stat.isFile() ? "file"
                    : stat.isFIFO() ? "fifo"
                        : stat.isSocket() ? "socket"
                            : stat.isCharacterDevice() ? "chr"
                                : stat.isBlockDevice() ? "blk"
                                    : "other";
        return `${kind}\0${stat.ino}\0${kind === "dir" ? "" : stat.ctimeNs}`;
    }
    catch (error) {
        if (absent(error))
            return "absent";
        throw error;
    }
}
export function linkRisk(path, target) {
    const text = target.toString("utf8");
    const validUtf8 = Buffer.from(text, "utf8").equals(target);
    const rawParts = text.split(/[\\/]/);
    const normSeg = (part, idx) => (idx === 0 ? part.replace(/^[A-Za-z]:/, "") : part).split(":")[0].replace(/[. ]+$/, "");
    if (rawParts.some((part, idx) => fold(normSeg(part, idx)) === ".git"))
        return "refuse";
    if (!validUtf8
        || text.startsWith("/")
        || text.startsWith("//")
        || text.startsWith("\\\\")
        || text.startsWith("\\\\?\\")
        || /^[A-Za-z]:/.test(text)
        || text.includes("\\")
        || text.includes(":")) {
        return "flag";
    }
    if (rawParts.some((part, idx) => {
        const f = fold(normSeg(part, idx));
        return f.startsWith(".git") || FLAGGED_DIRS.has(f);
    }))
        return "flag";
    const stack = path.includes("/") ? path.split("/").slice(0, -1) : [];
    for (const part of rawParts) {
        const trimmedSpace = part.replace(/ +$/, "");
        if (part === "" || trimmedSpace === ".")
            continue;
        if (trimmedSpace === ".." || /^\.{2,}[. ]+$/.test(part)) {
            if (stack.length === 0)
                return "flag";
            stack.pop();
        }
        else {
            stack.push(part);
        }
    }
    return stack.some((part, idx) => {
        const f = fold(normSeg(part, idx));
        return f.startsWith(".git") || FLAGGED_DIRS.has(f);
    }) ? "flag" : "ok";
}
function hasSeq(parts, seq) {
    return parts.some((_, i) => i + seq.length <= parts.length && seq.every((s, j) => parts[i + j] === s));
}
function endsWithSeq(parts, seq) {
    return parts.length >= seq.length && seq.every((s, i) => parts[parts.length - seq.length + i] === s);
}
export function isFlagged(path) {
    const parts = path.split("/").map((seg) => fold(seg.replace(/[. ]+$/, "")));
    const last = parts[parts.length - 1] ?? "";
    if (FLAGGED_NAMES.has(last) || FLAGGED_NAME_PATTERNS.some((pattern) => pattern.test(last)))
        return true;
    if (parts.some((part) => part.startsWith(".git") || FLAGGED_DIRS.has(part)))
        return true;
    if (FLAGGED_DIR_SEQS.some((seq) => hasSeq(parts, seq)))
        return true;
    if (FLAGGED_FILE_SEQS.some((seq) => endsWithSeq(parts, seq)))
        return true;
    const parents = parts.slice(0, -1);
    return last.endsWith(".toml") && FLAGGED_CONFD_SEQS.some((seq) => endsWithSeq(parents, seq));
}
export function hasExactName(names, dir, name) {
    let listed = names.get(dir);
    if (listed === undefined) {
        listed = new Set(readdirSync(dir));
        names.set(dir, listed);
    }
    return listed.has(name);
}
function entryAt(root, rel, names) {
    const parts = rel.split("/");
    let abs = root;
    try {
        for (const [i, part] of parts.entries()) {
            if (!hasExactName(names, abs, part))
                return { kind: "none" };
            abs = join(abs, part);
            const stat = lstatSync(abs);
            if (i < parts.length - 1) {
                if (!stat.isDirectory())
                    return { kind: "none" };
            }
            else if (stat.isSymbolicLink()) {
                return { kind: "link", target: readlinkSync(abs, { encoding: "buffer" }) };
            }
            else if (stat.isFile()) {
                return { kind: "file", mode: IS_WIN32 ? "100644" : (stat.mode & 0o100 ? "100755" : "100644"), abs };
            }
        }
    }
    catch (error) {
        if (absent(error))
            return { kind: "none" };
        throw error;
    }
    return { kind: "none" };
}
function hashSide(gitDir, root, paths, timeoutMs, write = true) {
    const out = new Map();
    const files = [];
    const names = new Map();
    const writeFlag = write ? ["-w"] : [];
    for (const path of paths) {
        const entry = entryAt(root, path, names);
        if (entry.kind === "link") {
            const blob = must(gitDir, ["hash-object", ...writeFlag, "--no-filters", "--stdin"], { input: entry.target, timeoutMs: timeoutMs?.() }).toString("utf8").trim();
            out.set(path, `120000 ${blob}`);
        }
        else if (entry.kind === "file") {
            files.push([path, entry.mode, entry.abs]);
        }
    }
    for (let start = 0; start < files.length;) {
        let end = start;
        let size = 0;
        while (end < files.length && (end === start || size < ARGS_PER_CALL)) {
            size += (files[end]?.[2].length ?? 0) + 1;
            end += 1;
        }
        const chunk = files.slice(start, end);
        const blobs = must(gitDir, ["hash-object", ...writeFlag, "--no-filters", "--", ...chunk.map(([, , abs]) => abs)], { timeoutMs: timeoutMs?.() }).toString("utf8").split("\n");
        chunk.forEach(([path, mode], i) => out.set(path, `${mode} ${blobs[i] ?? ""}`));
        start = end;
    }
    return out;
}
function writeTree(gitDir, name, entries, indexPrefix = "capture", timeoutMs) {
    const index = join(gitDir, `${indexPrefix}-${name}.index`);
    rmSync(index, { force: true });
    try {
        const env = { GIT_INDEX_FILE: index };
        const lines = [...entries].map(([path, entry]) => Buffer.from(`${entry}\t${path}\0`, "utf8"));
        must(gitDir, ["update-index", "-z", "--index-info"], { input: Buffer.concat(lines), env, timeoutMs: timeoutMs?.() });
        const tree = must(gitDir, ["write-tree"], { env, timeoutMs: timeoutMs?.() }).toString("utf8").trim();
        const listed = must(gitDir, ["ls-tree", "-r", "-z", "--name-only", tree], { timeoutMs: timeoutMs?.() }).toString("utf8").split("\0");
        return { tree, stored: new Set(listed.filter((path) => path !== "")) };
    }
    finally {
        rmSync(index, { force: true });
    }
}
export function readBlobs(gitDir, oids, hash, timeoutMs) {
    const blobs = new Map();
    const wanted = [...new Set(oids)];
    if (wanted.length === 0)
        return blobs;
    const out = must(gitDir, ["cat-file", "--batch"], { input: `${wanted.join("\n")}\n`, timeoutMs });
    let at = 0;
    for (const oid of wanted) {
        const end = out.indexOf(10, at);
        const head = /^([0-9a-f]+) blob (\d+)$/.exec(out.subarray(at, end < 0 ? out.length : end).toString("utf8"));
        if (end < 0 || head === null || head[1] !== oid)
            throw new Error(`blob ${oid} is missing from the run's private.git`);
        const size = Number(head[2]);
        const stop = end + 1 + size;
        if (stop + 1 > out.length || out[stop] !== 10)
            throw new Error(`blob ${oid} came back cut short from the run's private.git`);
        const bytes = out.subarray(end + 1, stop);
        if (hash !== undefined && hash(bytes) !== oid)
            throw new Error(`blob ${oid} in the run's private.git does not hash to its id`);
        blobs.set(oid, bytes);
        at = stop + 1;
    }
    if (at !== out.length)
        throw new Error("the run's private.git answered more than was asked");
    return blobs;
}
export function unreadable(gitDir, baseTree, workTree, written, timeoutMs) {
    const fields = must(gitDir, ["diff", "--numstat", "-z", "--no-renames", baseTree, workTree], { timeoutMs }).toString("utf8").split("\0");
    const out = new Set(fields.filter((field) => field.startsWith("-\t-\t")).map((field) => field.slice(4)).filter((path) => path !== ""));
    for (const [path, bytes] of written) {
        if (bytes.includes(0))
            out.add(path);
    }
    return [...out];
}
function pastLinkOrFile(base, path) {
    let dir = base;
    for (const part of path.split("/").slice(0, -1)) {
        dir = join(dir, part);
        let stat;
        try {
            stat = lstatSync(dir);
        }
        catch (error) {
            if (absent(error))
                return false;
            throw error;
        }
        if (!stat.isDirectory())
            return true;
    }
    return false;
}
function ignoredBy(gitDir, base, paths, deadlineMs) {
    const asked = paths.filter((path) => !pastLinkOrFile(base, path));
    if (asked.length === 0)
        return [];
    remainingMs(deadlineMs);
    if (IS_WIN32 && (base.length >= 240 || gitDir.length >= 240)) {
        const tmpCheck = mkdtempSync(join(tmpdir(), "ds-ign-"));
        try {
            const tmpGit = join(tmpCheck, "g");
            const tmpWork = join(tmpCheck, "w");
            mkdirSync(tmpWork, { recursive: true });
            const initRes = gitRaw(tmpGit, ["init", "-q", "--bare"], { cwd: tmpCheck, timeoutMs: remainingMs(deadlineMs) });
            if (initRes.timedOut)
                throw new DeadlineExceeded("git check-ignore timed out");
            if (initRes.status !== 0)
                throw new Error(`git check-ignore init failed: ${initRes.stderr.trim()}`);
            remainingMs(deadlineMs);
            const excludeSrc = join(gitDir, "info", "exclude");
            const excludeSt = lstatSync(excludeSrc, { throwIfNoEntry: false });
            if (excludeSt?.isFile()) {
                mkdirSync(join(tmpGit, "info"), { recursive: true });
                copyFileSync(excludeSrc, join(tmpGit, "info", "exclude"));
            }
            const seenDirs = new Set([""]);
            for (const p of asked) {
                remainingMs(deadlineMs);
                if (lstatSync(join(base, ...p.split("/")), { throwIfNoEntry: false })?.isDirectory()) {
                    mkdirSync(join(tmpWork, ...p.split("/")), { recursive: true });
                }
                const segs = p.split("/");
                let cur = "";
                for (let i = 0; i < segs.length - 1; i += 1) {
                    cur = cur === "" ? segs[i] : `${cur}/${segs[i]}`;
                    seenDirs.add(cur);
                }
            }
            for (const relDir of seenDirs) {
                remainingMs(deadlineMs);
                if (relDir !== "" && lstatSync(join(base, ...relDir.split("/")), { throwIfNoEntry: false })?.isDirectory()) {
                    mkdirSync(join(tmpWork, ...relDir.split("/")), { recursive: true });
                }
                const srcIgnore = relDir === "" ? join(base, ".gitignore") : join(base, ...relDir.split("/"), ".gitignore");
                const st = lstatSync(srcIgnore, { throwIfNoEntry: false });
                if (st?.isFile()) {
                    const dstDir = relDir === "" ? tmpWork : join(tmpWork, ...relDir.split("/"));
                    mkdirSync(dstDir, { recursive: true });
                    copyFileSync(srcIgnore, join(dstDir, ".gitignore"));
                }
            }
            const r = gitRaw(tmpGit, [`--work-tree=${tmpWork}`, "-c", `core.excludesFile=${DEV_NULL}`, "check-ignore", "--no-index", "--stdin", "-z"], {
                input: Buffer.concat(asked.map((path) => Buffer.from(`./${path}\0`, "utf8"))),
                cwd: tmpWork,
                timeoutMs: remainingMs(deadlineMs),
            });
            if (r.timedOut)
                throw new DeadlineExceeded("git check-ignore timed out");
            if (r.status !== 0 && r.status !== 1)
                throw new Error(`git check-ignore failed: ${r.stderr.trim()}`);
            const matched = new Set(r.stdout.toString("utf8").split("\0").filter((path) => path.startsWith("./")).map((path) => path.slice(2)));
            return asked.filter((path) => matched.has(path));
        }
        finally {
            try {
                rmSync(tmpCheck, { recursive: true, force: true });
            }
            catch { }
        }
    }
    const r = gitRaw(gitDir, [`--work-tree=${base}`, "-c", `core.excludesFile=${DEV_NULL}`, "check-ignore", "--no-index", "--stdin", "-z"], {
        input: Buffer.concat(asked.map((path) => Buffer.from(`./${path}\0`, "utf8"))),
        cwd: base,
        timeoutMs: remainingMs(deadlineMs),
    });
    if (r.timedOut)
        throw new DeadlineExceeded("git check-ignore timed out");
    if (r.status !== 0 && r.status !== 1)
        throw new Error(`git check-ignore failed: ${r.stderr.trim()}`);
    const matched = new Set(r.stdout.toString("utf8").split("\0").filter((path) => path.startsWith("./")).map((path) => path.slice(2)));
    return asked.filter((path) => matched.has(path));
}
function within(path, excluded) {
    return excluded.some((e) => path === e.path || path.startsWith(`${e.path}/`));
}
// deadlineMs always belongs to this process's performance.now() clock.
function remainingMs(deadlineMs) {
    if (deadlineMs === undefined)
        return undefined;
    const left = deadlineMs - performance.now();
    if (left <= 0)
        throw new DeadlineExceeded("max-runtime exceeded during capture");
    return Math.max(1, Math.floor(left));
}
function sleepSyncMs(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function writeFileAtomic(dest, bytes, mode) {
    const dir = dirname(dest);
    const tmp = join(dir, `.${randomBytes(8).toString("hex")}.tmp`);
    const fd = openNoFollowSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
    try {
        writeFileSync(fd, bytes);
        fsyncSync(fd);
    }
    finally {
        closeSync(fd);
    }
    const maxAttempts = IS_WIN32 ? 3 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
            renameSync(tmp, dest);
            return;
        }
        catch (error) {
            const code = error?.code;
            if (IS_WIN32 && attempt + 1 < maxAttempts && (code === "EPERM" || code === "EBUSY")) {
                sleepSyncMs(20);
                continue;
            }
            rmSync(tmp, { force: true });
            throw error;
        }
    }
}
export function capture(run, before, excludedAtCopy, ignoreRules = false, deadlineMs) {
    remainingMs(deadlineMs);
    const root = resolve(run);
    const gitDir = join(root, "private.git");
    const base = join(root, "base");
    const work = join(root, "work");
    if (!existsSync(gitDir))
        must(gitDir, ["init", "-q", "--bare"], { timeoutMs: remainingMs(deadlineMs) });
    const after = scanTree(work, [], deadlineMs);
    const excluded = [...excludedAtCopy];
    for (const e of after.excluded) {
        if (!excluded.some((x) => x.path === e.path))
            excluded.push(e);
    }
    const paths = candidates(before, after.scan).filter((path) => !within(path, excluded));
    const baseEntries = hashSide(gitDir, base, paths, () => remainingMs(deadlineMs));
    const workEntries = hashSide(gitDir, work, paths, () => remainingMs(deadlineMs));
    const ignored = ignoreRules ? ignoredBy(gitDir, base, paths.filter((path) => baseEntries.get(path) !== workEntries.get(path)), deadlineMs) : [];
    for (const path of ignored) {
        baseEntries.delete(path);
        workEntries.delete(path);
    }
    let baseSide = writeTree(gitDir, "base", baseEntries, "capture", () => remainingMs(deadlineMs));
    let workSide = writeTree(gitDir, "work", workEntries, "capture", () => remainingMs(deadlineMs));
    const refused = paths.filter((path) => (baseEntries.has(path) && !baseSide.stored.has(path)) || (workEntries.has(path) && !workSide.stored.has(path)));
    if (refused.length > 0) {
        for (const path of refused) {
            baseEntries.delete(path);
            workEntries.delete(path);
            excluded.push({ path, reason: "repository metadata" });
        }
        baseSide = writeTree(gitDir, "base", baseEntries, "capture", () => remainingMs(deadlineMs));
        workSide = writeTree(gitDir, "work", workEntries, "capture", () => remainingMs(deadlineMs));
    }
    const changed = paths.filter((path) => baseEntries.get(path) !== workEntries.get(path));
    const oids = new Map(changed.flatMap((path) => {
        const entry = workEntries.get(path);
        return entry === undefined ? [] : [[path, entry.slice(entry.indexOf(" ") + 1)]];
    }));
    const blobs = readBlobs(gitDir, [...oids.values()], undefined, remainingMs(deadlineMs));
    const written = new Map([...oids].map(([path, oid]) => [path, blobs.get(oid) ?? Buffer.alloc(0)]));
    const hidden = new Set(unreadable(gitDir, baseSide.tree, workSide.tree, written, remainingMs(deadlineMs)));
    const riskyLink = (path) => {
        const entry = workEntries.get(path);
        if (entry === undefined || !entry.startsWith("120000 "))
            return false;
        const bytes = written.get(path);
        return bytes === undefined || linkRisk(path, bytes) !== "ok";
    };
    const patchBytes = must(gitDir, ["diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", baseSide.tree, workSide.tree], { timeoutMs: remainingMs(deadlineMs) });
    const patch = join(root, "change.patch");
    writeFileAtomic(patch, patchBytes, 0o600);
    // Post-A manifest verification (§4.6 step 2): confirm work/ matches frozen patch A and base/ (union)
    const postScan2 = scanTree(work, [], deadlineMs);
    const baseScan = scanTree(base, [], deadlineMs);
    const exclDiff = diffExcludedMeta(after.excludedMeta, postScan2.excludedMeta);
    if (exclDiff.length > 0) {
        throw new Error(`post-A manifest consistency check failed: excluded entries drifted (${exclDiff.join(", ")})`);
    }
    const drift = candidates(after.scan, postScan2.scan).filter((p) => !within(p, excluded));
    if (drift.length > 0) {
        throw new Error(`post-A manifest consistency check failed: work/ changed during capture (${drift.join(", ")})`);
    }
    if (changed.length > 0) {
        const rehashed = hashSide(gitDir, work, changed, () => remainingMs(deadlineMs), false);
        for (const p of changed) {
            if (workEntries.get(p) !== rehashed.get(p)) {
                throw new Error(`post-A manifest consistency check failed: content mismatch for ${p}`);
            }
        }
    }
    const changedSet = new Set(changed);
    const ignoredSet = new Set(ignored);
    const refusedSet = new Set(refused);
    const unchangedSet = new Set();
    for (const [p, meta] of postScan2.scan) {
        if (!meta.startsWith("d ") && !within(p, postScan2.excluded) && !refusedSet.has(p) && !changedSet.has(p) && !ignoredSet.has(p))
            unchangedSet.add(p);
    }
    for (const [p, meta] of baseScan.scan) {
        if (!meta.startsWith("d ") && !within(p, postScan2.excluded) && !refusedSet.has(p) && !changedSet.has(p) && !ignoredSet.has(p))
            unchangedSet.add(p);
    }
    for (const p of unchangedSet) {
        if (!postScan2.scan.has(p)) {
            throw new Error(`post-A manifest consistency check failed: path in base/ missing from work/: ${p}`);
        }
    }
    const unchangedPaths = [...unchangedSet];
    if (unchangedPaths.length > 0) {
        compareUnchangedSideBySide(work, base, unchangedPaths, postScan2.scan, baseScan.scan, deadlineMs);
    }
    const refusedMeta = new Map();
    for (const p of refused) {
        refusedMeta.set(p, pathStatMeta(join(work, p)));
    }
    remainingMs(deadlineMs);
    return {
        changed,
        excluded,
        postExcluded: postScan2.excluded,
        postExcludedMeta: postScan2.excludedMeta,
        refusedMeta,
        flagged: changed.filter((path) => isFlagged(path) || hidden.has(path) || riskyLink(path)),
        ignored,
        patch,
        sha256: createHash("sha256").update(patchBytes).digest("hex"),
        baseTree: baseSide.tree,
        workTree: workSide.tree,
        postScan: postScan2.scan,
    };
}
function diffExcludedMeta(before, after) {
    const diffs = [];
    for (const [path, val] of after) {
        if (!before.has(path))
            diffs.push(`+${path}`);
        else if (before.get(path) !== val)
            diffs.push(`~${path}`);
    }
    for (const path of before.keys()) {
        if (!after.has(path))
            diffs.push(`-${path}`);
    }
    return diffs.sort();
}
function lsTreeEntries(gitDir, tree, timeoutMs) {
    const out = must(gitDir, ["ls-tree", "-r", "-z", tree], { timeoutMs }).toString("utf8");
    const map = new Map();
    for (const rec of out.split("\0")) {
        if (rec === "")
            continue;
        const tab = rec.indexOf("\t");
        if (tab < 0)
            continue;
        const meta = rec.slice(0, tab);
        const path = rec.slice(tab + 1);
        const parts = meta.split(" ");
        if (parts.length === 3 && parts[1] === "blob") {
            map.set(path, `${parts[0]} ${parts[2]}`);
        }
    }
    return map;
}
export function captureVerifyChanges(run, postA, captureA, ignoreRules = false, deadlineMs, cancel) {
    const checkCancel = () => {
        if (cancel?.aborted)
            throw new Error("interrupted during verify_changes scan");
    };
    try {
        checkCancel();
        remainingMs(deadlineMs);
        const root = resolve(run);
        const gitDir = join(root, "private.git");
        const base = join(root, "base");
        const work = join(root, "work");
        const postVerify = scanTree(work, [], deadlineMs);
        checkCancel();
        remainingMs(deadlineMs);
        const exclDiff = diffExcludedMeta(captureA.postExcludedMeta, postVerify.excludedMeta);
        if (exclDiff.length > 0) {
            return {
                state: "failed",
                dirty: null,
                error: `verify changed excluded/unrepresentable entries: ${exclDiff.join(", ")}`,
            };
        }
        for (const [p, prevMeta] of captureA.refusedMeta) {
            if (pathStatMeta(join(work, p)) !== prevMeta) {
                return {
                    state: "failed",
                    dirty: null,
                    error: `verify modified refused metadata path: ${p}`,
                };
            }
        }
        const candPaths = candidates(postA, postVerify.scan).filter((path) => !within(path, postVerify.excluded));
        if (candPaths.length === 0) {
            checkCancel();
            remainingMs(deadlineMs);
            return { state: "ok", dirty: false, paths: [] };
        }
        const changedSet = new Set(captureA.changed);
        const workTreeEntries = candPaths.some((p) => changedSet.has(p))
            ? lsTreeEntries(gitDir, captureA.workTree, remainingMs(deadlineMs))
            : new Map();
        const fromBasePaths = candPaths.filter((p) => !changedSet.has(p));
        const baseHashed = fromBasePaths.length > 0 ? hashSide(gitDir, base, fromBasePaths, () => remainingMs(deadlineMs)) : new Map();
        const preEntries = new Map();
        for (const p of candPaths) {
            if (changedSet.has(p)) {
                const fromA = workTreeEntries.get(p);
                if (fromA !== undefined)
                    preEntries.set(p, fromA);
            }
            else {
                const fromBase = baseHashed.get(p);
                if (fromBase !== undefined)
                    preEntries.set(p, fromBase);
            }
        }
        const postEntries = hashSide(gitDir, work, candPaths, () => remainingMs(deadlineMs));
        const diffCandidates = candPaths.filter((p) => preEntries.get(p) !== postEntries.get(p));
        const ignored = ignoreRules && diffCandidates.length > 0
            ? ignoredBy(gitDir, base, diffCandidates, deadlineMs)
            : [];
        for (const p of ignored) {
            preEntries.delete(p);
            postEntries.delete(p);
        }
        const remainingPaths = candPaths.filter((p) => preEntries.get(p) !== postEntries.get(p));
        if (remainingPaths.length === 0) {
            checkCancel();
            remainingMs(deadlineMs);
            return { state: "ok", dirty: false, paths: [], ...(ignored.length > 0 ? { ignored } : {}) };
        }
        checkCancel();
        const preSide = writeTree(gitDir, "pre", preEntries, "verify", () => remainingMs(deadlineMs));
        const postSide = writeTree(gitDir, "post", postEntries, "verify", () => remainingMs(deadlineMs));
        const refused = remainingPaths.filter((p) => (preEntries.has(p) && !preSide.stored.has(p)) || (postEntries.has(p) && !postSide.stored.has(p)));
        if (refused.length > 0) {
            return {
                state: "failed",
                dirty: null,
                error: `verify modified repository metadata paths: ${refused.join(", ")}`,
            };
        }
        const dirtyPaths = candPaths.filter((p) => preEntries.get(p) !== postEntries.get(p));
        if (dirtyPaths.length === 0) {
            checkCancel();
            remainingMs(deadlineMs);
            return { state: "ok", dirty: false, paths: [], ...(ignored.length > 0 ? { ignored } : {}) };
        }
        const patchBytes = must(gitDir, ["diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", preSide.tree, postSide.tree], { timeoutMs: remainingMs(deadlineMs) });
        checkCancel();
        remainingMs(deadlineMs);
        const diffPath = join(root, "verify.patch");
        writeFileAtomic(diffPath, patchBytes, 0o600);
        if (deadlineMs !== undefined && performance.now() >= deadlineMs) {
            try {
                rmSync(diffPath, { force: true });
            }
            catch { }
            throw new DeadlineExceeded("max-runtime exceeded during verify_changes scan");
        }
        return {
            state: "ok",
            dirty: true,
            paths: dirtyPaths,
            diff_path: diffPath,
            ...(ignored.length > 0 ? { ignored } : {}),
        };
    }
    catch (error) {
        if (error instanceof DeadlineExceeded)
            throw error;
        return { state: "failed", dirty: null, error: error instanceof Error ? error.message : String(error) };
    }
}
