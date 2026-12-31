import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, readSync, renameSync, rmdirSync, unlinkSync, writeSync, } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ConfigError, overlapsPi, serializeConfigValue } from "./config.mjs";
import { IS_WIN32, absent, callerDir, openNoFollowSync } from "./io.mjs";
import { SetupError, isDirectKeyName, validateMergedWireConfig, validateMergedAuthAndTransport, validateSetupEntry, checkParentDirSafe, parseExistingEntries, clearStaleAuth, } from "./setup-storage-validate.mjs";
import { ensureConfigDir, hardenWindowsDirectKeyAcl, renameWithWinRetry, fsyncDirectory, toConfigWriteError, writeLockMeta, tryRecoverStaleConfigLock, } from "./setup-storage-lock.mjs";
export { SetupError, isDirectKeyName, validateMergedWireConfig, validateMergedAuthAndTransport, validateSetupEntry, checkParentDirSafe, parseExistingEntries, clearStaleAuth, } from "./setup-storage-validate.mjs";
const MAX_CONFIG_BYTES = 1024 * 1024;
export function readExistingForUpdate(file) {
    let fd;
    try {
        fd = openNoFollowSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    }
    catch (error) {
        if (absent(error))
            return { text: "", stat: null, sha256: "" };
        const code = error?.code;
        if (code === "ELOOP") {
            throw new SetupError(`config file must not be a symlink: ${file}`, 2);
        }
        throw new SetupError(`cannot open config file ${file}: ${error instanceof Error ? error.message : String(error)}`, 2);
    }
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) {
            throw new SetupError(`config path is not a regular file: ${file}`, 2);
        }
        if (!IS_WIN32) {
            const uid = process.getuid?.();
            if (uid !== undefined && stat.uid !== uid) {
                throw new SetupError(`config file is not owned by current user: ${file}`, 2);
            }
            if ((stat.mode & 0o022) !== 0) {
                throw new SetupError(`existing config file must not be group- or world-writable: ${file}`, 2);
            }
        }
        const parts = [];
        const chunk = Buffer.alloc(64 * 1024);
        let total = 0;
        const limit = MAX_CONFIG_BYTES + 1;
        while (total < limit) {
            const n = readSync(fd, chunk, 0, Math.min(chunk.length, limit - total), null);
            if (n === 0)
                break;
            parts.push(Buffer.from(chunk.subarray(0, n)));
            total += n;
        }
        if (total > MAX_CONFIG_BYTES) {
            throw new SetupError("config file exceeds 1 MiB limit", 2);
        }
        const buf = Buffer.concat(parts);
        return { text: buf.toString("utf8"), stat, sha256: createHash("sha256").update(buf).digest("hex") };
    }
    finally {
        closeSync(fd);
    }
}
function sameSnapshot(a, b) {
    if (a.stat === null && b.stat === null)
        return true;
    if (a.stat === null || b.stat === null)
        return false;
    return a.stat.dev === b.stat.dev
        && a.stat.ino === b.stat.ino
        && a.stat.size === b.stat.size
        && a.stat.mtimeMs === b.stat.mtimeMs
        && a.stat.ctimeMs === b.stat.ctimeMs
        && a.sha256 === b.sha256;
}
function sameStat(a, b) {
    if (a === null && b === null)
        return true;
    if (a === null || b === null)
        return false;
    return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function mergeConfigLines(existingText, updates, targetConfig, deletes, env) {
    const formatted = new Map();
    for (const [k, v] of updates) {
        if (deletes?.has(k))
            continue;
        validateSetupEntry(k, v, targetConfig, env);
        try {
            formatted.set(k, serializeConfigValue(v));
        }
        catch (error) {
            throw new SetupError(error instanceof ConfigError ? error.message : String(error), 2);
        }
    }
    const hadContent = existingText.length > 0;
    const rawLines = hadContent ? existingText.replace(/\r\n/g, "\n").split("\n") : [];
    if (hadContent && rawLines.at(-1) === "")
        rawLines.pop();
    const lastIndexByKey = new Map();
    for (let i = 0; i < rawLines.length; i += 1) {
        const line = rawLines[i];
        const trimmed = line.trim();
        if (trimmed === "" || trimmed.startsWith("#"))
            continue;
        const eq = line.indexOf("=");
        if (eq < 0)
            continue;
        const key = line.slice(0, eq).trim();
        if (formatted.has(key))
            lastIndexByKey.set(key, i);
    }
    const out = [];
    const written = new Set();
    for (let i = 0; i < rawLines.length; i += 1) {
        const line = rawLines[i];
        const trimmed = line.trim();
        if (trimmed !== "" && !trimmed.startsWith("#")) {
            const eq = line.indexOf("=");
            if (eq >= 0) {
                const key = line.slice(0, eq).trim();
                if (deletes?.has(key))
                    continue;
                if (formatted.has(key)) {
                    if (lastIndexByKey.get(key) === i) {
                        out.push(`${key}=${formatted.get(key)}`);
                        written.add(key);
                    }
                    continue;
                }
            }
        }
        out.push(line);
    }
    for (const [k, fv] of formatted) {
        if (!written.has(k))
            out.push(`${k}=${fv}`);
    }
    return out.length === 0 ? "" : `${out.join("\n")}\n`;
}
function prepareConfigUpdateText(absFile, existingText, updates, opts = {}) {
    const existingEntries = parseExistingEntries(existingText);
    const { cleared, deletes } = clearStaleAuth(existingEntries, updates, opts.deletes);
    if (opts.deletes !== undefined) {
        for (const k of opts.deletes)
            deletes.add(k);
    }
    const nextText = mergeConfigLines(existingText, updates, absFile, deletes, opts.env);
    const nextEntries = parseExistingEntries(nextText, { strict: true });
    validateMergedWireConfig(nextEntries);
    validateMergedAuthAndTransport(nextEntries);
    let hasDirectApiKey = false;
    for (const [k, v] of nextEntries) {
        if (isDirectKeyName(k) && v !== "") {
            hasDirectApiKey = true;
            break;
        }
    }
    const data = Buffer.from(nextText, "utf8");
    if (data.length > MAX_CONFIG_BYTES) {
        throw new SetupError("resulting config file exceeds 1 MiB limit", 2);
    }
    return { cleared, nextText, data, hasDirectApiKey };
}
export function validateConfigUpdate(file, updates, opts = {}) {
    const env = opts.env ?? process.env;
    const absFile = resolve(callerDir(), file);
    if (overlapsPi(absFile, callerDir(), env.HOME)) {
        throw new SetupError(`config path (${absFile}) overlaps ~/.pi`, 2);
    }
    checkParentDirSafe(dirname(absFile), opts.allowMissingDir !== false);
    const existing = readExistingForUpdate(absFile);
    const baseText = existing.stat === null ? (opts.baseTextIfAbsent ?? "") : existing.text;
    prepareConfigUpdateText(absFile, baseText, updates, { deletes: opts.deletes, env });
}
export function updateConfigFileAtomic(file, updates, opts = {}) {
    const env = opts.env ?? process.env;
    const absFile = resolve(callerDir(), file);
    if (overlapsPi(absFile, callerDir(), env.HOME)) {
        throw new SetupError(`config path (${absFile}) overlaps ~/.pi`, 2);
    }
    const dir = dirname(absFile);
    try {
        checkParentDirSafe(dir, opts.createDir !== false);
    }
    catch (error) {
        throw toConfigWriteError(error, absFile);
    }
    const existing = readExistingForUpdate(absFile);
    if (opts.expectedStat !== undefined && !sameStat(existing.stat, opts.expectedStat)) {
        throw new SetupError(`config file ${absFile} was modified concurrently; aborting write`, 2);
    }
    if (opts.expectedSha256 !== undefined && existing.sha256 !== opts.expectedSha256) {
        throw new SetupError(`config file ${absFile} was modified concurrently; aborting write`, 2);
    }
    const { cleared, data, hasDirectApiKey } = prepareConfigUpdateText(absFile, existing.text, updates, {
        deletes: opts.deletes,
        env,
    });
    try {
        if (opts.createDir !== false)
            ensureConfigDir(dir);
        else
            checkParentDirSafe(dir, false);
    }
    catch (error) {
        throw toConfigWriteError(error, absFile);
    }
    let tmpPath = "";
    let fd = -1;
    for (let attempt = 0; attempt < 16; attempt += 1) {
        tmpPath = join(dir, `.config.tmp-${process.pid.toString(36)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
        try {
            fd = openNoFollowSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
            break;
        }
        catch (error) {
            if (error?.code !== "EEXIST") {
                tmpPath = "";
                throw toConfigWriteError(error, absFile);
            }
        }
    }
    if (fd < 0)
        throw new SetupError("failed to create unique temporary config file", 2);
    try {
        let off = 0;
        while (off < data.length) {
            off += writeSync(fd, data, off, data.length - off);
        }
        fsyncSync(fd);
        if (IS_WIN32 && hasDirectApiKey) {
            hardenWindowsDirectKeyAcl(tmpPath);
        }
        const lock = `${absFile}.lock`;
        const lockMeta = `${absFile}.lock.meta`;
        let acquired = false;
        for (let lockAttempt = 0; lockAttempt < 2; lockAttempt += 1) {
            try {
                mkdirSync(lock, { mode: 0o700 });
                acquired = true;
                break;
            }
            catch (error) {
                if (error.code !== "EEXIST") {
                    throw toConfigWriteError(error, absFile);
                }
                if (lockAttempt === 0 && tryRecoverStaleConfigLock(lock, lockMeta, dir)) {
                    continue;
                }
                throw new SetupError(`concurrent config update or leftover lock at ${lock}; aborting write`, 2);
            }
        }
        if (!acquired) {
            throw new SetupError(`concurrent config update or leftover lock at ${lock}; aborting write`, 2);
        }
        let metaIno = null;
        try {
            const lockSt = lstatSync(lock, { throwIfNoEntry: false });
            if (lockSt !== undefined && lockSt.isDirectory() && !lockSt.isSymbolicLink()) {
                metaIno = writeLockMeta(lockMeta, lockSt);
            }
        }
        catch { }
        let writtenStat;
        try {
            const latest = readExistingForUpdate(absFile);
            if (!sameSnapshot(latest, existing)) {
                throw new SetupError(`config file ${absFile} was modified concurrently; aborting write`, 2);
            }
            if (IS_WIN32) {
                closeSync(fd);
                fd = -1;
                try {
                    renameWithWinRetry(tmpPath, absFile);
                }
                catch (error) {
                    throw toConfigWriteError(error, absFile);
                }
                tmpPath = "";
                writtenStat = lstatSync(absFile);
            }
            else {
                try {
                    renameSync(tmpPath, absFile);
                }
                catch (error) {
                    throw toConfigWriteError(error, absFile);
                }
                tmpPath = "";
                writtenStat = fstatSync(fd);
                closeSync(fd);
                fd = -1;
                fsyncDirectory(dir);
            }
        }
        finally {
            if (metaIno !== null) {
                try {
                    const curMeta = lstatSync(lockMeta, { throwIfNoEntry: false });
                    if (curMeta !== undefined && curMeta.isFile() && curMeta.ino === metaIno) {
                        unlinkSync(lockMeta);
                    }
                }
                catch { }
            }
            try {
                rmdirSync(lock);
            }
            catch { }
        }
        for (const note of cleared) {
            if (opts.onClear)
                opts.onClear(note);
            else
                process.stderr.write(`ds-worker: ${note}\n`);
        }
        return writtenStat;
    }
    catch (error) {
        throw toConfigWriteError(error, absFile);
    }
    finally {
        if (fd >= 0)
            closeSync(fd);
        if (tmpPath !== "") {
            try {
                unlinkSync(tmpPath);
            }
            catch { }
        }
    }
}
