import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";
const SAFE = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
export function baseCommit(top) {
    const head = spawnSync("git", [...SAFE, "-C", top, "rev-parse", "-q", "--verify", "HEAD"], { encoding: "utf8", maxBuffer: Infinity });
    if (head.status === 0)
        return head.stdout.replace(/\n$/, "");
    const empty = spawnSync("git", [...SAFE, "-C", top, "hash-object", "-t", "tree", "--stdin"], { encoding: "utf8", input: "", maxBuffer: Infinity });
    return empty.stdout.replace(/\n$/, "");
}
export function snapshot(top, base) {
    const diff = spawnSync("git", [...SAFE, "-C", top, "diff", "--no-ext-diff", "--no-textconv", "--name-only", "--no-renames", "-z", base], { maxBuffer: Infinity });
    const untracked = spawnSync("git", [...SAFE, "-C", top, "ls-files", "-z", "-o", "--exclude-standard"], { maxBuffer: Infinity });
    const out = Buffer.concat([diff.stdout, untracked.stdout]);
    const files = new Map();
    let start = 0;
    for (let i = 0; i <= out.length; i += 1) {
        if (i < out.length && out[i] !== 0)
            continue;
        if (i > start) {
            const path = out.subarray(start, i).toString("utf8");
            let entry = "deleted";
            try {
                const stat = lstatSync(join(top, path), { bigint: true });
                entry = `${stat.size} ${stat.ctimeNs}`;
            }
            catch {
            }
            files.set(path, entry);
        }
        start = i + 1;
    }
    const head = spawnSync("git", [...SAFE, "-C", top, "rev-parse", "-q", "--verify", "HEAD"], { encoding: "utf8", maxBuffer: Infinity });
    return { head: head.status === 0 ? head.stdout.replace(/\n$/, "") : "", files };
}
export function changedFiles(before, after) {
    const changed = new Set();
    for (const [path, entry] of before.files) {
        if (after.files.get(path) !== entry)
            changed.add(path);
    }
    for (const path of after.files.keys()) {
        if (!before.files.has(path))
            changed.add(path);
    }
    if (before.head !== after.head)
        changed.add("(the worker made a commit)");
    return [...changed].sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
}
