// install.sh — install or update ds-worker for Claude Code, Codex and OpenCode.
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { configPath, fileValue } from "./config.mjs";
import { onPath } from "./io.mjs";
// The checkout under the name install.sh was started by, which may be a link: the links
// it makes point there, so that moving the link moves the installation.
const ROOT = process.env.DS_INSTALL_ROOT || fileURLToPath(new URL("../../..", import.meta.url));
const SKILL = join(ROOT, "skills/worker");
const HOME = process.env.HOME ?? "";
const OPENCODE = `${process.env.XDG_CONFIG_HOME || `${HOME}/.config`}/opencode`;
const HELP = [
    "install.sh — install or update ds-worker for Claude Code, Codex and OpenCode.",
    "",
    "  ./install.sh [--model <provider/model>] [--critic-model <provider/model>]",
    "",
    "The commands and the Claude Code and Codex skills are links into this",
    "checkout. OpenCode ignores linked agents, so it gets copies: run this again",
    "after editing them. A file this repository never contained is backed up first.",
    "Afterwards `ds-doctor` checks the result.",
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
// Is this a version of ours, from any commit? Then nothing is lost with it.
function shipped(file) {
    const hash = spawnSync("git", ["hash-object", "--no-filters", file], { encoding: "utf8", maxBuffer: Infinity });
    const found = spawnSync("git", ["-C", ROOT, "log", "--all", "-n", "1", "--format=%h", `--find-object=${hash.stdout.trim()}`, "--", "skills/worker"], { encoding: "utf8", maxBuffer: Infinity });
    return found.stdout.trim() !== "";
}
// A new, empty file `<base>.<6 random characters>` with mode 600, as mktemp makes it.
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
function backup(file) {
    let copy = "";
    try {
        const stat = statSync(file);
        copy = mktemp(`${file}.bak`);
        copyFileSync(file, copy);
        chmodSync(copy, stat.mode);
        utimesSync(copy, stat.atime, stat.mtime);
    }
    catch {
        die(`could not back up ${file}; nothing was replaced`);
    }
    console.log(`backed up ${file} -> ${copy}`);
}
function link(source, dest) {
    mkdirSync(dirname(dest), { recursive: true });
    const existing = lstatSync(dest, { throwIfNoEntry: false });
    if (existing?.isDirectory()) {
        console.log(`KEPT ${dest}: it is a real directory; remove it to use this checkout`);
        return;
    }
    if (existing?.isFile() && !shipped(dest))
        backup(dest);
    if (existing)
        unlinkSync(dest);
    symlinkSync(source, dest);
}
// Complete or not at all, readable only by you; a link is replaced, not followed.
function put(dest, content) {
    const temp = mktemp(`${dest}.new`);
    writeFileSync(temp, content);
    renameSync(temp, dest);
}
function copy(source, dest) {
    mkdirSync(dirname(dest), { recursive: true });
    if (statSync(dest, { throwIfNoEntry: false })?.isDirectory())
        die(`${dest} is a directory`);
    const existing = lstatSync(dest, { throwIfNoEntry: false });
    if (existing?.isFile()) {
        let same = false;
        try {
            same = readFileSync(source).equals(readFileSync(dest));
        }
        catch {
            same = false;
        }
        if (same)
            return;
        if (!shipped(dest))
            backup(dest);
    }
    put(dest, readFileSync(source));
    console.log(`installed ${dest}`);
}
try {
    let MODEL = "";
    let CRITIC = "";
    const args = process.argv.slice(2);
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === "--model" || arg === "--critic-model") {
            const value = args[index + 1] ?? "";
            if (!/^[A-Za-z0-9._-]+\/\S+$/.test(value))
                die(`${arg} needs provider/model, as \`opencode models\` prints it`);
            if (arg === "--model")
                MODEL = value;
            else
                CRITIC = value;
            index++;
        }
        else if (arg === "-h" || arg === "--help") {
            console.log(HELP);
            throw new Stop(0);
        }
        else {
            die(`unknown option ${arg}`);
        }
    }
    for (const tool of ["curl", "git"]) {
        if (!onPath(tool))
            die(`${tool} not found on PATH`);
    }
    if (!onPath("opencode"))
        console.log("note: opencode is not on PATH; only `ds-worker direct` works without it");
    for (const name of readdirSync(join(SKILL, "bin")).filter((name) => !name.startsWith(".")).sort()) {
        link(join(SKILL, "bin", name), join(HOME, ".local/bin", name));
    }
    for (const tool of [".claude", ".codex"])
        link(SKILL, join(HOME, tool, "skills", "worker"));
    for (const name of readdirSync(join(SKILL, "agents")).filter((name) => name.endsWith(".md") && !name.startsWith(".")).sort()) {
        copy(join(SKILL, "agents", name), join(OPENCODE, "agent", name));
    }
    const references = readdirSync(join(SKILL, "references")).filter((name) => name.endsWith(".md") && !name.startsWith(".")).sort()
        .map((name) => join(SKILL, "references", name));
    for (const source of [join(SKILL, "SKILL.md"), ...references]) {
        copy(source, join(OPENCODE, "skill", "worker", relative(SKILL, source)));
    }
    // What earlier versions installed and this one no longer has.
    for (const name of ["ds-serve", "ds-worker-rr", "sync-agents"]) {
        const old = join(HOME, ".local/bin", name);
        let target = "";
        try {
            target = readlinkSync(old);
        }
        catch {
            target = "";
        }
        if (target === join(SKILL, "bin", name)) {
            unlinkSync(old);
            console.log(`removed ${old}`);
        }
    }
    for (const old of [join(OPENCODE, "command", "doc-review.md"), join(OPENCODE, "skill", "worker", "references", "delegation-playbook.md"), join(OPENCODE, "skill", "worker", "references", "portability.md")]) {
        if (!statSync(old, { throwIfNoEntry: false })?.isFile())
            continue;
        if (shipped(old)) {
            unlinkSync(old);
            console.log(`removed ${old}`);
        }
        else
            console.log(`KEPT ${old}: retired, but edited since it was installed`);
    }
    if (!existsSync(configPath)) {
        mkdirSync(dirname(configPath), { recursive: true });
        copyFileSync(join(SKILL, "config.example"), configPath);
        console.log(`created ${configPath}`);
    }
    for (const key of ["DS_MODEL", "DS_MODEL_CRITIC"]) {
        const value = key === "DS_MODEL" ? MODEL : CRITIC;
        if (value === "")
            continue;
        // Drop the key's old lines, then append: the rest of the file stays as it is.
        const drop = new RegExp(`^\\s*${key}\\s*=`);
        // latin1 maps each byte to one character and back, so the other lines keep their bytes.
        const rest = readFileSync(configPath, "latin1").split("\n").filter((line) => !drop.test(line)).join("\n").replace(/\n+$/, "");
        put(realpathSync(configPath), Buffer.from(`${rest}\n${key}=${value}\n`, "latin1"));
    }
    if (fileValue("DS_MODEL") === "")
        console.log("next: ./install.sh --model <provider/model>   (`opencode models` lists them)");
    if (!`:${process.env.PATH ?? ""}:`.includes(`:${HOME}/.local/bin:`))
        console.log(`next: add ${HOME}/.local/bin to your PATH`);
    console.log("done; check it with: ds-doctor");
}
catch (error) {
    if (error instanceof Stop)
        process.exitCode = error.code;
    else {
        // An error of the file system, say: one line, as a shell command would print it.
        console.error(`install.sh: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
    }
}
