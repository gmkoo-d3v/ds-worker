import { hasGitSegment, stripDataVolumePrefix } from "../platform/path-match.mjs";
import { closeSync, constants, fstatSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { canonicalPath, configPath, overlapsPi, pathsOverlap, readConfigSnapshot, realHome, resolveStateDirFromSnapshot, } from "../config/config.mjs";
import { IS_WIN32, hasWin32Stream, openNoFollowSync, resolveHome } from "../platform/io.mjs";
import { SYSTEM_DENY_ROOTS, USER_SECRET_SUBPATHS } from "../sandbox/sandbox.mjs";
import { RefusalError } from "./agent-loop-runtime.mjs";
const MAX_ATTACHMENT_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENTS_BYTES = 8 * 1024 * 1024;
function collectAttachmentDenyRoots() {
    const roots = new Set();
    const add = (p) => {
        if (!p)
            return;
        const abs = resolve(p);
        roots.add(abs);
        roots.add(canonicalPath(abs));
    };
    for (const r of SYSTEM_DENY_ROOTS)
        add(r);
    add("/etc");
    add("/private/etc");
    if (process.platform === "linux") {
        add("/proc");
        add("/sys");
    }
    const homes = new Set([realHome(), resolveHome(process.env), process.env.HOME, IS_WIN32 ? process.env.USERPROFILE : undefined].filter((v) => Boolean(v)));
    for (const h of homes) {
        for (const sub of USER_SECRET_SUBPATHS) {
            add(resolve(h, sub));
        }
    }
    if (process.env.XDG_CONFIG_HOME) {
        add(resolve(process.env.XDG_CONFIG_HOME, "opencode"));
        add(resolve(process.env.XDG_CONFIG_HOME, "ds-worker"));
    }
    const activeConfig = process.env.DS_CONFIG || configPath;
    add(configPath);
    add(activeConfig);
    const snapshot = readConfigSnapshot(activeConfig);
    add(resolveStateDirFromSnapshot(snapshot, process.env));
    if (activeConfig !== configPath) {
        const defaultSnap = readConfigSnapshot(configPath);
        add(resolveStateDirFromSnapshot(defaultSnap, process.env));
    }
    return [...roots];
}
function attachmentPathVariants(filePath) {
    const out = new Set([filePath, resolve(filePath), canonicalPath(filePath)]);
    if ([...out].some(hasWin32Stream)) {
        throw new RefusalError(`attachment path must not contain a Windows stream: ${filePath}`, 2);
    }
    for (const candidate of [...out]) {
        out.add(stripDataVolumePrefix(candidate, { caseSensitive: true, requireTrailingSlash: true }));
    }
    return [...out];
}
export function loadAttachmentsNoFollow(paths) {
    const out = [];
    const deniedRoots = collectAttachmentDenyRoots();
    let totalBytes = 0;
    for (const filePath of paths) {
        if (filePath.includes("\0")) {
            throw new RefusalError(`attachment path must not contain NUL bytes: ${filePath}`, 2);
        }
        const variants = attachmentPathVariants(filePath);
        if (variants.some((path) => hasGitSegment(path, { fallbackLowercase: true, normalizeWin32: IS_WIN32 }))) {
            throw new RefusalError(`attachment path inside .git is forbidden: ${filePath}`, 2);
        }
        if (overlapsPi(filePath) || variants.some((v) => overlapsPi(v))) {
            throw new RefusalError(`attachment path overlaps ~/.pi: ${filePath}`, 2);
        }
        for (const root of deniedRoots) {
            if (variants.some((v) => pathsOverlap(v, root))) {
                throw new RefusalError(`attachment path overlaps denied path (${root}): ${filePath}`, 2);
            }
        }
        let fd;
        try {
            fd = openNoFollowSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
        }
        catch (error) {
            throw new RefusalError(`cannot open attachment ${filePath}: ${error instanceof Error ? error.message : String(error)}`, 2);
        }
        try {
            const st = fstatSync(fd);
            if (!st.isFile()) {
                throw new RefusalError(`attachment is not a regular file: ${filePath}`, 2);
            }
            if (st.nlink > 1) {
                throw new RefusalError(`hard-linked attachment (nlink > 1) refused: ${filePath}`, 2);
            }
            const parts = [];
            const chunk = Buffer.alloc(64 * 1024);
            let fileBytes = 0;
            const limit = MAX_ATTACHMENT_FILE_BYTES + 1;
            while (fileBytes < limit) {
                const n = readSync(fd, chunk, 0, Math.min(chunk.length, limit - fileBytes), null);
                if (n === 0)
                    break;
                parts.push(Buffer.from(chunk.subarray(0, n)));
                fileBytes += n;
            }
            if (fileBytes > MAX_ATTACHMENT_FILE_BYTES) {
                throw new RefusalError(`attachment exceeds 4 MiB limit: ${filePath}`, 2);
            }
            totalBytes += fileBytes;
            if (totalBytes > MAX_TOTAL_ATTACHMENTS_BYTES) {
                throw new RefusalError("total attachments exceed 8 MiB limit", 2);
            }
            out.push({ path: filePath, content: Buffer.concat(parts).toString("utf8"), bytes: fileBytes });
        }
        finally {
            closeSync(fd);
        }
    }
    return out;
}
