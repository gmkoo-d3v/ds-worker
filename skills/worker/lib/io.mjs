// Small file and process helpers shared by the modules.
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
// A regular file (links followed) that can be read; any error or any other kind
// of file gives null. Never throws, never blocks.
export function readIfFile(path) {
    try {
        if (!statSync(path, { throwIfNoEntry: false })?.isFile())
            return null;
        return readFileSync(path);
    }
    catch {
        return null;
    }
}
// JSON.parse after removing one leading U+FEFF; throws as JSON.parse.
export function parseJson(text) {
    return JSON.parse(text.replace(/^\uFEFF/, ""));
}
// jq's tostring: a string as it is, anything else its JSON.
export function jqString(value) {
    if (typeof value === "string")
        return value;
    return JSON.stringify(value) ?? "null";
}
export function onPath(tool) {
    return (process.env.PATH ?? "").split(delimiter).some((folder) => {
        const file = join(folder || ".", tool);
        if (!statSync(file, { throwIfNoEntry: false })?.isFile())
            return false;
        try {
            accessSync(file, constants.X_OK);
            return true;
        }
        catch {
            return false;
        }
    });
}
// The caller's directory: PWD when it is absolute and names the same folder as
// process.cwd() (same dev and ino), else process.cwd().
export function callerDir() {
    const pwd = process.env.PWD;
    if (pwd !== undefined && pwd.startsWith("/")) {
        try {
            const named = statSync(pwd);
            const current = statSync(process.cwd());
            if (named.dev === current.dev && named.ino === current.ino)
                return pwd;
        }
        catch {
            // not the same folder we can see: use the real one below
        }
    }
    return process.cwd();
}
