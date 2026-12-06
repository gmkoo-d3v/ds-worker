import { spawnSync } from "node:child_process";
import { chmodSync, constants, copyFileSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { cleanGitEnv, git } from "./capture.mjs";
function hasGitEntry(dir) {
    try {
        lstatSync(join(dir, ".git"));
        return true;
    }
    catch {
        return false;
    }
}
function normalize(path) {
    try {
        return realpathSync(path);
    }
    catch {
        return resolve(path);
    }
}
function walk(root, skip, visit, excluded) {
    const skipped = new Set(skip.map(normalize));
    const descend = (rel, abs) => {
        for (const raw of readdirSync(abs, { encoding: "buffer" })) {
            const name = raw.toString("utf8");
            if (!Buffer.from(name, "utf8").equals(raw)) {
                excluded.push({ path: rel === "" ? name : `${rel}/${name}`, reason: "name is not valid UTF-8" });
                continue;
            }
            const childRel = rel === "" ? name : `${rel}/${name}`;
            const childAbs = join(abs, name);
            if (rel === "" && name === ".git") {
                excluded.push({ path: childRel, reason: "repository metadata" });
                continue;
            }
            if (skipped.has(childAbs)) {
                excluded.push({ path: childRel, reason: "ds-worker state" });
                continue;
            }
            const stat = lstatSync(childAbs, { bigint: true });
            if (stat.isDirectory()) {
                if (hasGitEntry(childAbs)) {
                    excluded.push({ path: childRel, reason: "a repository of its own" });
                    continue;
                }
                visit(childRel, childAbs, stat);
                descend(childRel, childAbs);
            }
            else if (stat.isFile() || stat.isSymbolicLink()) {
                visit(childRel, childAbs, stat);
            }
            else {
                excluded.push({ path: childRel, reason: "not a regular file" });
            }
        }
    };
    descend("", normalize(root));
}
export function copyTree(src, dst, skip) {
    const excluded = [];
    const top = lstatSync(normalize(src));
    mkdirSync(dst, { recursive: true });
    const dirs = [[dst, top.mode & 0o7777]];
    walk(src, skip, (rel, abs, stat) => {
        const target = join(dst, rel);
        const mode = Number(stat.mode & 4095n);
        if (stat.isDirectory()) {
            mkdirSync(target, { mode: 0o700 });
            dirs.push([target, mode]);
        }
        else if (stat.isSymbolicLink()) {
            symlinkSync(readlinkSync(abs), target);
        }
        else {
            copyFileSync(abs, target, constants.COPYFILE_FICLONE);
            chmodSync(target, mode);
        }
    }, excluded);
    for (const [dir, mode] of dirs.reverse())
        chmodSync(dir, mode);
    return excluded;
}
export function scanTree(root, skip) {
    const scan = new Map();
    const excluded = [];
    walk(root, skip, (rel, _abs, stat) => {
        const type = stat.isDirectory() ? "d" : stat.isSymbolicLink() ? "l" : "f";
        scan.set(rel, `${type} ${stat.ino} ${stat.ctimeNs} ${stat.size} ${stat.mode}`);
    }, excluded);
    return { scan, excluded };
}
export function candidates(before, after) {
    const same = (a, b) => {
        if (a === undefined || b === undefined)
            return a === b;
        if (a.startsWith("d ") || b.startsWith("d "))
            return a.startsWith("d ") && b.startsWith("d ");
        return a === b;
    };
    const out = [];
    for (const path of new Set([...before.keys(), ...after.keys()])) {
        if (!same(before.get(path), after.get(path)))
            out.push(path);
    }
    return out.sort((x, y) => Buffer.compare(Buffer.from(x, "utf8"), Buffer.from(y, "utf8")));
}
const NO_PUSH = "/dev/null/ds-worker-copy";
const pad2 = (value) => String(value).padStart(2, "0");
export function runStamp(now = new Date()) {
    return `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}-${process.pid}`;
}
function writerRefusal(path) {
    const here = normalize(path);
    let home = "";
    try {
        home = realpathSync(process.env.HOME ?? "");
    }
    catch { }
    return here === "/" || (home !== "" && (home === here || home.startsWith(`${here}/`)));
}
export function removeRun(path) {
    try {
        rmSync(path, { recursive: true, force: true });
        return;
    }
    catch { }
    const open = (dir) => {
        try {
            if (!lstatSync(dir).isDirectory())
                return;
            chmodSync(dir, 0o700);
            for (const name of readdirSync(dir))
                open(join(dir, name));
        }
        catch { }
    };
    open(path);
    rmSync(path, { recursive: true, force: true });
}
function sourceTop(dir) {
    const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"], {
        cwd: dir,
        env: cleanGitEnv(),
        encoding: "utf8",
        maxBuffer: Infinity,
    });
    const top = r.status === 0 ? (r.stdout ?? "").replace(/\n$/, "") : "";
    return top === "" ? null : realpathSync(top);
}
function mustGit(gitDir, args) {
    const r = git(gitDir, args);
    if (r.status !== 0)
        throw new Error(`git ${args.find((arg) => !arg.startsWith("-")) ?? ""} failed: ${r.stderr.trim()}`);
}
function workGit(source, run, work) {
    const clone = join(run, "clone");
    const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "clone", "--quiet", "--shared", "--no-checkout", "--", source, clone], {
        cwd: run,
        env: cleanGitEnv(),
        encoding: "utf8",
        maxBuffer: Infinity,
    });
    if (r.status !== 0)
        throw new Error(`git clone failed: ${`${r.stderr ?? ""}${r.error?.message ?? ""}`.trim()}`);
    const mode = statSync(work).mode & 0o7777;
    chmodSync(work, mode | 0o700);
    renameSync(join(clone, ".git"), join(work, ".git"));
    chmodSync(work, mode);
    rmdirSync(clone);
    const gitDir = join(work, ".git");
    const tree = `--work-tree=${work}`;
    mustGit(gitDir, [tree, "config", "remote.origin.pushurl", NO_PUSH]);
    if (git(gitDir, [tree, "rev-parse", "--verify", "-q", "HEAD^{commit}"]).status === 0)
        mustGit(gitDir, [tree, "read-tree", "HEAD"]);
}
export function prepareRun(stateDir, dir) {
    const source = realpathSync(dir);
    const top = sourceTop(source);
    const target = top ?? source;
    if (writerRefusal(target))
        throw new Error(`${target}, the folder it would copy, is the home folder or above it`);
    const prefix = relative(target, source);
    const runs = join(stateDir, "runs");
    mkdirSync(runs, { recursive: true, mode: 0o700 });
    chmodSync(runs, 0o700);
    const run = join(realpathSync(runs), `${runStamp()}-worker`);
    mkdirSync(run, { mode: 0o700 });
    try {
        chmodSync(run, 0o700);
        const base = join(run, "base");
        const work = join(run, "work");
        const excluded = copyTree(target, base, [realpathSync(stateDir)]);
        copyTree(base, work, []);
        for (const name of ["tmp", "opencode"])
            mkdirSync(join(run, name), { mode: 0o700 });
        mustGit(join(run, "private.git"), ["init", "-q", "--bare"]);
        if (top !== null)
            workGit(target, run, work);
        const cwd = join(work, prefix);
        if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory())
            throw new Error(`${prefix} was not copied`);
        return { run, work, cwd, base, before: scanTree(work, []).scan, excluded, target, prefix };
    }
    catch (error) {
        removeRun(run);
        throw error;
    }
}
