import { hasGitSegment } from "../platform/path-match.mjs";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEV_NULL, IS_WIN32, absent, fold } from "../platform/io.mjs";
import { DeadlineExceeded } from "../platform/process-watchdog.mjs";
import { gitRaw, remainingMs } from "./capture-git.mjs";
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
export function linkRisk(path, target) {
    const text = target.toString("utf8");
    const validUtf8 = Buffer.from(text, "utf8").equals(target);
    const rawParts = text.split(/[\\/]/);
    const normSeg = (part, idx) => (idx === 0 ? part.replace(/^[A-Za-z]:/, "") : part).split(":")[0].replace(/[. ]+$/, "");
    if (hasGitSegment(text, { sep: "both", normalizeWin32: true, stripLeadingDrive: true }))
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
    const parts = path.split(IS_WIN32 ? /[\\/]/ : "/").map((seg) => fold(seg.replace(/[. ]+$/, "")));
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
export function ignoredBy(gitDir, base, paths, deadlineMs) {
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
export function within(path, excluded) {
    return excluded.some((e) => path === e.path || path.startsWith(`${e.path}/`));
}
