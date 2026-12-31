import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fchmodSync, openSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync, } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, parse, relative, sep } from "node:path";
import { canonicalPath, overlapsPi, pathsOverlap, realHome } from "./config.mjs";
import { IS_WIN32, foldPath } from "./io.mjs";
import { checkDeadline, copyTree, scanTree, removeRun } from "./isolated-copy-tree.mjs";
import { moveDirCrossDevice, sourceTop, userExclude, mustGit, workGit } from "./isolated-copy-git.mjs";
const pad2 = (value) => String(value).padStart(2, "0");
export function runStamp(now = new Date()) {
    return `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}-${process.pid}-${randomBytes(2).toString("hex")}`;
}
export function writerRefusal(path) {
    const here = foldPath(canonicalPath(path));
    const hereRoot = foldPath(parse(here).root);
    if (here === "/" || (hereRoot !== "" && here === hereRoot))
        return true;
    const homes = [process.env.HOME || "", IS_WIN32 ? (process.env.USERPROFILE || "") : "", homedir(), realHome()].filter(Boolean);
    const herePrefix = here.endsWith(sep) ? here : `${here}${sep}`;
    return homes.some((raw) => {
        const home = foldPath(canonicalPath(raw));
        return home !== "" && (home === here || home.startsWith(herePrefix));
    });
}
export function stateChild(stateDir, name, create = false) {
    const path = join(stateDir, name);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error(`${path} must not be a symlink`);
    if (overlapsPi(path))
        throw new Error(`${path} overlaps ~/.pi`);
    if (!create)
        return path;
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (IS_WIN32) {
        const st = lstatSync(path);
        if (st.isSymbolicLink() || !st.isDirectory())
            throw new Error(`${path} must be a real directory`);
        return path;
    }
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
        fchmodSync(fd, 0o700);
    }
    finally {
        closeSync(fd);
    }
    return path;
}
export function allocateRunPath(stateDir) {
    return join(realpathSync.native(stateChild(stateDir, "runs", true)), `${runStamp()}-worker`);
}
export function prepareRunInto(run, stateDir, dir, protectedExtra = [], deadlineMs) {
    checkDeadline(deadlineMs);
    const source = realpathSync.native(dir);
    const top = sourceTop(source, deadlineMs);
    const target = top ?? source;
    if (writerRefusal(target))
        throw new Error(`${target}, the folder it would copy, is the home folder or above it`);
    if (overlapsPi(target))
        throw new Error(`${target}, the folder it would copy, overlaps ~/.pi`);
    const targetCan = canonicalPath(target);
    if (pathsOverlap(targetCan, canonicalPath(stateDir)))
        throw new Error(`${target}, the folder it would copy, overlaps DS_STATE_DIR (${stateDir})`);
    for (const prot of protectedExtra) {
        if (pathsOverlap(targetCan, canonicalPath(prot)))
            throw new Error(`${target}, the folder it would copy, overlaps protected path (${prot})`);
    }
    const prefix = relative(target, source);
    mkdirSync(run, { mode: 0o700 });
    try {
        chmodSync(run, 0o700);
        const base = join(run, "base");
        const work = join(run, "work");
        const excluded = copyTree(target, base, [realpathSync.native(stateDir)], deadlineMs);
        copyTree(base, work, [], deadlineMs);
        for (const name of ["tmp", "home"])
            mkdirSync(join(run, name), { mode: 0o700 });
        const privGit = join(run, "private.git");
        if (IS_WIN32 && privGit.length >= 200) {
            const tmpPriv = mkdtempSync(join(tmpdir(), "ds-priv-"));
            try {
                const stagedPriv = join(tmpPriv, "private.git");
                mustGit(stagedPriv, ["init", "-q", "--bare"], deadlineMs);
                moveDirCrossDevice(stagedPriv, privGit);
            }
            finally {
                try {
                    rmSync(tmpPriv, { recursive: true, force: true });
                }
                catch { }
            }
        }
        else {
            mustGit(privGit, ["init", "-q", "--bare"], deadlineMs);
        }
        if (top !== null) {
            mkdirSync(join(run, "private.git", "info"), { recursive: true });
            writeFileSync(join(run, "private.git", "info", "exclude"), userExclude(target, deadlineMs), { mode: 0o600 });
            workGit(target, run, work, deadlineMs);
        }
        const cwd = join(work, prefix);
        if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory())
            throw new Error(`${prefix} was not copied`);
        return { run, work, cwd, base, before: scanTree(work, [], deadlineMs).scan, excluded, target, prefix, ignoreRules: top !== null };
    }
    catch (error) {
        removeRun(run);
        throw error;
    }
}
export function prepareRun(stateDir, dir, protectedExtra = [], deadlineMs) {
    const run = allocateRunPath(stateDir);
    return prepareRunInto(run, stateDir, dir, protectedExtra, deadlineMs);
}
