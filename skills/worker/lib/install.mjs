import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, symlinkSync, unlinkSync, writeFileSync, } from "node:fs";
import { delimiter, dirname, join, parse, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { configPath, overlapsPi, readConfigSnapshot, validateConfigDirAncestors } from "./config.mjs";
import { IS_WIN32, foldPath, onPath, resolveHome } from "./io.mjs";
import { SetupError, updateConfigFileAtomic, validateConfigUpdate } from "./setup.mjs";
const ROOT = process.env.DS_INSTALL_ROOT || fileURLToPath(new URL("../../..", import.meta.url));
const SKILL = join(ROOT, "skills", "worker");
const HOME = IS_WIN32 ? resolveHome(process.env) : (process.env.HOME ?? "");
const LEGACY_OPENCODE_DIR = join(process.env.XDG_CONFIG_HOME || join(HOME, ".config"), "opencode");
const HELP = [
    "install.sh — install or update standalone ds-worker v3 for the Big-3 coding tools",
    "             (Claude Code, Codex, and Antigravity agy / Gemini CLI).",
    "",
    "  ./install.sh [--model <model>] [--endpoint <url>] [--critic-model <model>]",
    "               [--critic-endpoint <url>] [--effort <level>]",
    "",
    "The commands and the Big-3 skills (~/.claude/skills/worker, ~/.codex/skills/worker,",
    "~/.gemini/config/skills/worker, ~/.gemini/skills/worker) are symlinks into this",
    "checkout. Any foreign regular file at those paths is backed up first.",
    "Optional tools (opencode, omp, hermes) can be linked later via 'ds-worker connect'.",
    "Requires Node.js >=22 and git (no OpenCode, no curl).",
    "Afterwards run 'ds-worker setup' (optional) and 'ds-doctor' to verify.",
].join("\n");
class Stop extends Error {
    code;
    constructor(code) {
        super();
        this.code = code;
    }
}
function die(message) {
    console.error(`install.sh: ${message}`);
    throw new Stop(2);
}
function mktemp(base) {
    for (;;) {
        const name = `${base}.${randomBytes(6).toString("base64url").slice(0, 6)}`;
        try {
            writeFileSync(name, "", { flag: "wx", mode: 0o600 });
            return name;
        }
        catch (error) {
            if (error.code !== "EEXIST")
                throw error;
        }
    }
}
function createLink(source, dest, asJunction) {
    if (IS_WIN32 && asJunction) {
        symlinkSync(source, dest, "junction");
    }
    else {
        symlinkSync(source, dest);
    }
}
function restoreMovedEntryBestEffort(savedPath, dest, wasSymlink, asJunction = false) {
    try {
        if (wasSymlink) {
            createLink(readlinkSync(savedPath, { encoding: "buffer" }), dest, asJunction);
            unlinkSync(savedPath);
        }
        else {
            linkSync(savedPath, dest);
            unlinkSync(savedPath);
        }
    }
    catch {
    }
}
function link(source, dest, asJunction = false) {
    const parent = dirname(dest);
    for (let pass = 0; pass < 4; pass += 1) {
        let existing = lstatSync(dest, { throwIfNoEntry: false });
        if (existing === undefined) {
            mkdirSync(parent, { recursive: true });
            try {
                createLink(source, dest, asJunction);
                return;
            }
            catch (error) {
                if (error?.code !== "EEXIST")
                    throw error;
                existing = lstatSync(dest, { throwIfNoEntry: false });
                if (existing === undefined)
                    continue;
            }
        }
        if (existing.isDirectory() && !existing.isSymbolicLink()) {
            console.log(`KEPT ${dest}: it is a real directory; remove it to use this checkout`);
            return;
        }
        if (existing.isSymbolicLink()) {
            try {
                if (foldPath(readlinkSync(dest)) === foldPath(source))
                    return;
            }
            catch { }
        }
        mkdirSync(parent, { recursive: true });
        let asidePath = mktemp(join(parent, `.link.aside-${process.pid.toString(36)}`));
        if (IS_WIN32 && existing.isSymbolicLink()) {
            try {
                unlinkSync(asidePath);
            }
            catch { }
        }
        try {
            renameSync(dest, asidePath);
        }
        catch (error) {
            try {
                unlinkSync(asidePath);
            }
            catch { }
            const code = error?.code;
            if (code === "ENOENT")
                continue;
            if (code === "ENOTDIR" || code === "EISDIR" || code === "ENOTEMPTY" || code === "EEXIST") {
                const after = lstatSync(dest, { throwIfNoEntry: false });
                if (after?.isDirectory() && !after.isSymbolicLink()) {
                    console.log(`KEPT ${dest}: it is a real directory; remove it to use this checkout`);
                    return;
                }
            }
            throw error;
        }
        let movedIsSymlink = false;
        let backupPath = "";
        try {
            const moved = lstatSync(asidePath, { throwIfNoEntry: false });
            movedIsSymlink = moved?.isSymbolicLink() === true;
            if (moved !== undefined && moved.isFile()) {
                const savedAside = asidePath;
                asidePath = "";
                let candidate = "";
                try {
                    candidate = mktemp(`${dest}.bak`);
                    renameSync(savedAside, candidate);
                    backupPath = candidate;
                }
                catch (bakErr) {
                    if (candidate !== "") {
                        try {
                            unlinkSync(candidate);
                        }
                        catch { }
                    }
                    restoreMovedEntryBestEffort(savedAside, dest, false);
                    throw bakErr;
                }
                console.log(`backed up ${dest} -> ${backupPath}`);
            }
        }
        catch (error) {
            if (asidePath !== "") {
                restoreMovedEntryBestEffort(asidePath, dest, movedIsSymlink, asJunction);
            }
            throw error;
        }
        try {
            createLink(source, dest, asJunction);
            if (asidePath !== "") {
                try {
                    unlinkSync(asidePath);
                }
                catch { }
                asidePath = "";
            }
            return;
        }
        catch (error) {
            const code = error?.code;
            if (code === "EEXIST") {
                if (asidePath !== "") {
                    try {
                        unlinkSync(asidePath);
                    }
                    catch { }
                    asidePath = "";
                }
                const after = lstatSync(dest, { throwIfNoEntry: false });
                if (after?.isDirectory() && !after.isSymbolicLink()) {
                    console.log(`KEPT ${dest}: it is a real directory; remove it to use this checkout`);
                    return;
                }
                if (after?.isSymbolicLink()) {
                    try {
                        if (foldPath(readlinkSync(dest)) === foldPath(source))
                            return;
                    }
                    catch { }
                }
                die(`could not link ${dest}: concurrent modification detected; existing entry preserved`);
            }
            if (backupPath !== "") {
                restoreMovedEntryBestEffort(backupPath, dest, false);
            }
            else if (asidePath !== "") {
                restoreMovedEntryBestEffort(asidePath, dest, movedIsSymlink, asJunction);
                asidePath = "";
            }
            throw error;
        }
        finally {
            if (asidePath !== "") {
                try {
                    unlinkSync(asidePath);
                }
                catch { }
            }
        }
    }
    die(`could not link ${dest}: concurrent destination changes`);
}
function renameWithWinRetry(src, dst) {
    const maxAttempts = IS_WIN32 ? 3 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
            renameSync(src, dst);
            return;
        }
        catch (error) {
            const code = error?.code;
            if (IS_WIN32 && attempt + 1 < maxAttempts && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
                continue;
            }
            throw error;
        }
    }
}
function installWinCmdShim(sourceCmd, destCmd) {
    const writeFileWithBackup = (dest, content, encoding) => {
        const st = lstatSync(dest, { throwIfNoEntry: false });
        if (st !== undefined) {
            if (st.isSymbolicLink() || st.isDirectory() || !st.isFile()) {
                die(`cannot install shim at ${dest}: existing entry is not a regular file`);
            }
            if (readFileSync(dest, "utf8") === content)
                return;
            const backup = `${dest}.bak.${randomBytes(4).toString("hex")}`;
            renameWithWinRetry(dest, backup);
            console.log(`backed up ${dest} -> ${backup}`);
        }
        const tmp = `${dest}.tmp.${randomBytes(6).toString("hex")}`;
        try {
            writeFileSync(tmp, content, { encoding, flag: "wx" });
            renameWithWinRetry(tmp, dest);
        }
        catch (error) {
            try {
                unlinkSync(tmp);
            }
            catch { }
            throw error;
        }
    };
    mkdirSync(dirname(destCmd), { recursive: true });
    const isDoctor = destCmd.endsWith("ds-doctor.cmd");
    const shimBase = isDoctor ? "ds-doctor" : "ds-worker";
    const targetLib = join(SKILL, "lib", `${shimBase}.mjs`);
    if (existsSync(sourceCmd) && !existsSync(targetLib)) {
        writeFileWithBackup(destCmd, readFileSync(sourceCmd, "utf8"), "utf8");
        return;
    }
    const shimMjs = join(dirname(destCmd), `${shimBase}.shim.mjs`);
    const shimMjsContent = [
        `import { spawnSync } from "node:child_process";`,
        `const target = ${JSON.stringify(targetLib)};`,
        `const r = spawnSync(process.execPath, [target, ...process.argv.slice(2)], { stdio: "inherit" });`,
        `if (r.error) throw r.error;`,
        `if (r.signal) process.kill(process.pid, r.signal);`,
        `process.exit(r.status ?? 1);`,
        "",
    ].join("\n");
    writeFileWithBackup(shimMjs, shimMjsContent, "utf8");
    writeFileWithBackup(destCmd, `@echo off\r\n@setlocal DisableDelayedExpansion\r\nnode "%~dp0${shimBase}.shim.mjs" %*\r\n`, "ascii");
}
function checkLegacyOpenCodeArtifacts() {
    if (HOME === "")
        return;
    const legacyPaths = [];
    for (const agent of ["ds-explorer.md", "ds-reviewer.md", "doc-critic.md", "ds-worker.md"]) {
        const p = join(LEGACY_OPENCODE_DIR, "agent", agent);
        if (existsSync(p))
            legacyPaths.push(p);
    }
    const legacySkill = join(LEGACY_OPENCODE_DIR, "skills", "worker");
    if (existsSync(legacySkill))
        legacyPaths.push(legacySkill);
    if (legacyPaths.length > 0) {
        console.log(`note: legacy OpenCode ds-worker files remain (you may remove them manually): ${legacyPaths.join(", ")}`);
    }
}
try {
    const updates = new Map();
    const args = process.argv.slice(2);
    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index] ?? "";
        if (arg === "-h" || arg === "--help") {
            console.log(HELP);
            throw new Stop(0);
        }
        if (arg === "--api-key" || arg.startsWith("--api-key=")) {
            die("--api-key is forbidden on argv (use 'ds-worker setup' or *_API_KEY_ENV)");
        }
        const next = () => {
            const value = args[index + 1] ?? "";
            if (value === "" || value.startsWith("-"))
                die(`${arg} needs a value`);
            index += 1;
            return value;
        };
        if (arg === "--model") {
            updates.set("DS_MODEL", next());
            continue;
        }
        if (arg === "--endpoint") {
            updates.set("DS_ENDPOINT", next());
            continue;
        }
        if (arg === "--critic-model") {
            updates.set("DS_CRITIC_MODEL", next());
            continue;
        }
        if (arg === "--critic-endpoint") {
            updates.set("DS_CRITIC_ENDPOINT", next());
            continue;
        }
        if (arg === "--effort") {
            updates.set("DS_EFFORT", next());
            continue;
        }
        const safeArg = arg.includes("=") ? `${arg.slice(0, arg.indexOf("="))}=...` : arg;
        die(`unknown option ${safeArg}`);
    }
    if (HOME === "")
        die("HOME is not set");
    if (!onPath("git"))
        die("git not found on PATH");
    if (overlapsPi(configPath))
        die(`DS_CONFIG (${configPath}) overlaps ~/.pi`);
    const binLinks = readdirSync(join(SKILL, "bin"))
        .filter((name) => !name.startsWith(".") && (IS_WIN32 ? name.endsWith(".cmd") : !name.endsWith(".cmd")))
        .sort()
        .map((name) => ({ source: join(SKILL, "bin", name), dest: join(HOME, ".local", "bin", name) }));
    const defaultSkillDests = [
        join(HOME, ".claude", "skills", "worker"),
        join(HOME, ".codex", "skills", "worker"),
        join(HOME, ".gemini", "config", "skills", "worker"),
        join(HOME, ".gemini", "skills", "worker"),
    ];
    for (const { dest } of binLinks) {
        if (overlapsPi(dest, undefined, HOME))
            die(`install path (${dest}) overlaps ~/.pi`);
    }
    for (const dest of defaultSkillDests) {
        if (overlapsPi(dest, undefined, HOME))
            die(`skill path (${dest}) overlaps ~/.pi`);
    }
    // Validate target config path, ancestor directories, and all requested CLI config flags
    // BEFORE creating any symlinks, config directories, or config templates.
    const configLstat = lstatSync(configPath, { throwIfNoEntry: false });
    if (configLstat !== undefined) {
        if (configLstat.isSymbolicLink()) {
            die(`${configPath} is a symlink, not a regular file`);
        }
        if (!configLstat.isFile()) {
            die(`${configPath} is not a regular file`);
        }
    }
    else {
        const ancestorErr = validateConfigDirAncestors(dirname(resolve(configPath)), { allowMissing: true });
        if (ancestorErr !== null)
            die(`${ancestorErr}: ${dirname(resolve(configPath))}`);
    }
    const template = configLstat === undefined ? readFileSync(join(SKILL, "config.example"), "utf8") : "";
    if (updates.size > 0) {
        try {
            validateConfigUpdate(configPath, updates, { baseTextIfAbsent: template, env: process.env });
        }
        catch (error) {
            if (error instanceof SetupError)
                die(error.message);
            throw error;
        }
    }
    for (const { source, dest } of binLinks) {
        if (IS_WIN32)
            installWinCmdShim(source, dest);
        else
            link(source, dest, false);
    }
    for (const dest of defaultSkillDests) {
        link(SKILL, dest, true);
    }
    if (configLstat === undefined) {
        const dir = dirname(resolve(configPath));
        const root = parse(dir).root || sep;
        const rest = dir.slice(root.length);
        const segs = rest.split(IS_WIN32 ? /[\\/]/ : "/").filter(Boolean);
        let cur = root;
        for (const seg of segs) {
            const next = cur === root ? `${root}${seg}` : `${cur}${sep}${seg}`;
            const st = lstatSync(next, { throwIfNoEntry: false });
            if (!st) {
                try {
                    mkdirSync(next, { mode: 0o700 });
                }
                catch (error) {
                    if (error?.code !== "EEXIST")
                        throw error;
                }
                if (!IS_WIN32) {
                    try {
                        const cst = lstatSync(next);
                        if (!cst.isSymbolicLink() && cst.isDirectory())
                            chmodSync(next, 0o700);
                    }
                    catch { }
                }
            }
            cur = next;
        }
        try {
            writeFileSync(configPath, template, { flag: "wx", mode: 0o600 });
            console.log(`created ${configPath}`);
        }
        catch (error) {
            if (error?.code !== "EEXIST")
                throw error;
            const raceStat = lstatSync(configPath, { throwIfNoEntry: false });
            if (raceStat?.isSymbolicLink()) {
                die(`${configPath} is a symlink, not a regular file`);
            }
            if (!raceStat?.isFile()) {
                die(`${configPath} is not a regular file`);
            }
        }
    }
    if (updates.size > 0) {
        try {
            updateConfigFileAtomic(configPath, updates);
        }
        catch (error) {
            if (error instanceof SetupError)
                die(error.message);
            throw error;
        }
    }
    checkLegacyOpenCodeArtifacts();
    const snap = readConfigSnapshot(configPath);
    if (snap.error !== null && /(?:must not be a symlink|must be a regular file)/.test(snap.error)) {
        die(snap.error);
    }
    const modelSet = (snap.entries.get("DS_MODEL") ?? "") !== "";
    const epSet = (snap.entries.get("DS_ENDPOINT") ?? "") !== "";
    if (!modelSet || !epSet) {
        console.log("next: run 'ds-worker setup' to configure your model and endpoint");
    }
    const localBinDir = join(HOME, ".local", "bin");
    const pathEntries = (process.env.PATH ?? "").split(delimiter).map((p) => foldPath(p.trim().replace(/^"+|"+$/g, "")));
    if (!pathEntries.includes(foldPath(localBinDir))) {
        console.log(`next: add ${localBinDir} to your PATH`);
    }
    console.log("done; check it with: ds-doctor");
}
catch (error) {
    if (error instanceof Stop)
        process.exitCode = error.code;
    else {
        console.error(`install.sh: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
    }
}
