import { chmodSync, constants, copyFileSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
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
