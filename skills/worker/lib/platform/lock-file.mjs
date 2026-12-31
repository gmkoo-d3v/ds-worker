import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readdirSync, lstatSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { sleepSyncMs, WIN_RENAME_EACCES_POLICY } from "./fs-retry.mjs";
import { toWin32LongPath as long } from "./path-match.mjs";
import { IS_WIN32, openNoFollowSync, absent } from "./io.mjs";
import { readFdBounded, readSmallNoFollow } from "./ipc.mjs";
import { ProcessProbe } from "./process-probe.mjs";
function parseIdentity(value) {
    if (typeof value === "string" && /^[0-9]+$/.test(value))
        return BigInt(value);
    return typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value) : undefined;
}
export function parseLockMeta(raw) {
    const trimmed = raw.trim();
    if (trimmed === "")
        return null;
    if (trimmed.startsWith("{")) {
        try {
            const parsed = JSON.parse(trimmed);
            const pid = typeof parsed.pid === "number" ? parsed.pid : NaN;
            const createdAtMs = typeof parsed.createdAtMs === "number" ? parsed.createdAtMs : 0;
            const dev = parseIdentity(parsed.dev);
            const ino = parseIdentity(parsed.ino);
            if (Number.isSafeInteger(pid) && pid > 0) {
                return { pid, createdAtMs, dev, ino };
            }
        }
        catch {
            return null;
        }
        return null;
    }
    const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? "";
    if (/^\d+$/.test(firstLine)) {
        const pid = Number(firstLine);
        if (Number.isSafeInteger(pid) && pid > 0)
            return { pid, createdAtMs: 0 };
    }
    return null;
}
function readMeta(file, expected) {
    if (expected) {
        try {
            const current = readFile(file);
            return current && same(current.stat, expected) ? parseLockMeta(current.raw) : null;
        }
        catch {
            return null;
        }
    }
    const raw = readSmallNoFollow(file, 4096);
    return raw === null ? null : parseLockMeta(raw);
}
function matches(meta, stat) {
    return meta !== null && meta.dev === stat.dev && meta.ino === stat.ino;
}
const testedRoots = new Map();
const wrapper = /^([a-f0-9]{64})\.release-v2-([1-9]\d*)-[a-f0-9]{24}$/;
function winGatePath(path) {
    const name = basename(path);
    const key = /^([a-f0-9]{64})(?:\.break)?$/.exec(name)?.[1] ?? wrapper.exec(name)?.[1];
    return join(dirname(path), key ? `.wlk-k-${key}` : `.wlk-a-${createHash("sha256").update(name).digest("hex")}`);
}
function same(a, b) {
    return a.dev === b.dev && a.ino === b.ino;
}
function retry(run, attempts = 5, gate = false) {
    for (let i = 1;; i++) {
        try {
            return run();
        }
        catch (error) {
            const code = error?.code ?? "";
            if (i >= attempts || !(WIN_RENAME_EACCES_POLICY.codes.has(code) || (gate && code === "ENOENT")))
                throw error;
            const ms = Math.min(50, 4 * 2 ** (i - 1));
            sleepSyncMs(attempts === 25 ? ms + Math.floor(Math.random() * (ms / 2)) : 2 ** (i - 1));
        }
    }
}
function gateFd(path) {
    if (!IS_WIN32)
        throw new Error("Windows lock on a non-Windows platform");
    const win = constants;
    const flags = win.O_RDWR | win.O_CREAT | win.O_EXCL | (win.O_EXLOCK ?? 0x10000000) | (win.O_TEMPORARY ?? 0x40);
    return openSync(long(path), flags, 0o600);
}
function tryWinGate(path) {
    try {
        const fd = retry(() => gateFd(path), 5, true);
        return { acquired: true, close: () => closeSync(fd) };
    }
    catch (collision) {
        if (collision?.code === "EEXIST")
            return { acquired: false, collision };
        throw collision;
    }
}
function probe(root) {
    const resolved = resolve(root);
    const stat = lstatSync(long(resolved), { bigint: true });
    if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new Error("invalid lock directory: " + root);
    const cached = testedRoots.get(resolved);
    if (cached && same(stat, cached))
        return;
    const path = join(root, ".wlk-p-" + randomBytes(12).toString("hex"));
    const target = long(path);
    const expect = (op, code, run) => {
        try {
            run();
        }
        catch (error) {
            if (error.code === code)
                return;
            if (!["EEXIST", "ENOENT", "EBUSY", "EPERM", "EACCES"].includes(error.code ?? ""))
                throw error;
        }
        throw Object.assign(new Error(`unsupported Windows lock ${op} at ${path} (Node ${process.version}, libuv ${process.versions.uv})`), { code: "ENOTSUP" });
    };
    for (let pass = 0; pass < 2; pass++) {
        const fd = retry(() => gateFd(path), 5, true);
        let owned;
        try {
            owned = fstatSync(fd, { bigint: true });
            if (pass === 0) {
                expect("create", "EEXIST", () => closeSync(gateFd(path)));
                expect("read", "EBUSY", () => closeSync(openSync(target, "r")));
                expect("read/write", "EBUSY", () => closeSync(openSync(target, "r+")));
                expect("unlink", "EBUSY", () => unlinkSync(target));
            }
        }
        finally {
            closeSync(fd);
            expect("delete on close", "ENOENT", () => {
                const remaining = lstatSync(target, { bigint: true });
                if (owned && same(owned, remaining))
                    unlinkSync(target);
            });
        }
    }
    testedRoots.set(resolved, stat);
}
function reserve(prefix, kind, warn) {
    for (let attempt = 1;; attempt++) {
        const path = prefix + process.pid + "-" + randomBytes(12).toString("hex");
        const gate = kind === "stage" ? tryWinGate(winGatePath(path)) : undefined;
        if (gate && !gate.acquired) {
            if (attempt === 5)
                throw gate.collision;
            continue;
        }
        try {
            retry(() => mkdirSync(long(path), { mode: 0o700 }), kind === "wrapper" ? 5 : 1);
            return { path, close: gate?.close };
        }
        catch (error) {
            try {
                gate?.close();
            }
            catch (e) {
                warn?.(e);
            }
            if (attempt === 5 || error?.code !== "EEXIST")
                throw error;
        }
    }
}
function entries(path) {
    return readdirSync(long(path), { withFileTypes: true });
}
function lookup(path) {
    const name = basename(path);
    const found = entries(dirname(path)).filter(e => e.name.toLowerCase().replace(/[ .]+$/, "") === name);
    if (!found.length)
        return undefined;
    return found.length === 1 && found[0].name === name ? found[0] : null;
}
function readFile(path) {
    const target = long(path);
    const stat = lstatSync(target, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > 4096n)
        return null;
    const fd = openNoFollowSync(target, constants.O_RDONLY);
    try {
        const opened = fstatSync(fd, { bigint: true });
        if (!opened.isFile() || opened.nlink !== 1n || !same(stat, opened))
            return null;
        const data = readFdBounded(fd, 4096);
        const end = lstatSync(target, { bigint: true });
        if (!data || BigInt(data.length) !== stat.size || !same(stat, end) || end.nlink !== 1n || end.size !== stat.size)
            return null;
        return { stat, raw: data.toString("latin1") };
    }
    finally {
        closeSync(fd);
    }
}
function snapshot(path) {
    const stat = lstatSync(long(path), { bigint: true });
    if (!stat.isDirectory())
        return null;
    const inner = entries(path);
    if (inner.length === 0)
        return { stat };
    if (inner.length !== 1 || inner[0].name !== "pid" || !inner[0].isFile())
        return null;
    const file = readFile(join(path, "pid"));
    return file && same(stat, lstatSync(long(path), { bigint: true })) ? { stat, file } : null;
}
function verify(path, expected) {
    const cur = snapshot(path);
    if (!cur?.file || !expected.file || !same(cur.stat, expected.stat) ||
        !same(cur.file.stat, expected.file.stat) || cur.file.raw !== expected.file.raw) {
        throw new Error("lock identity or contents changed at " + path);
    }
}
function remove(path, directory, attempts) {
    try {
        retry(() => directory ? rmdirSync(long(path)) : unlinkSync(long(path)), attempts);
    }
    catch (error) {
        const op = directory ? "rmdir" : "unlink";
        throw Object.assign(new Error(`${op} ${path}: ${error}`, { cause: error }), { code: error.code, path });
    }
}
function clean(path, pid, attempts, allowMissingPid = false) {
    if (pid) {
        try {
            remove(join(path, "pid"), false, attempts);
        }
        catch (error) {
            if (!allowMissingPid || error.code !== "ENOENT")
                throw error;
        }
    }
    remove(path, true, attempts);
}
function detach(path, expected, gc = false) {
    verify(path, expected);
    const { path: outer } = reserve(path.replace(/\.break$/, "") + ".release-v2-", "wrapper");
    const item = join(outer, "item");
    if (entries(outer).length !== 0)
        throw new Error("unexpected entries in " + outer);
    try {
        retry(() => renameSync(long(path), long(item)), gc ? 5 : 25);
    }
    catch (error) {
        try {
            rmdirSync(long(outer));
        }
        catch { }
        throw error;
    }
    verify(item, expected);
    clean(item, true, gc ? 5 : 1);
    remove(outer, true, gc ? 5 : 1);
}
const record = /^(\d+) [a-zA-Z0-9]+ (worker|apply|reader|gc)(?:\r?\n)?$/;
export class StaleLockRecovery {
    static windows = {
        winGatePath, tryWinGate, probe, reserve, retry, entries, lookup, readFile, snapshot, remove, clean, detach, wrapper, record,
    };
    probe;
    now;
    constructor(probe = new ProcessProbe(), now = Date.now) {
        this.probe = probe;
        this.now = now;
    }
    tryRecover(lockPath, dir, policy) {
        let st;
        try {
            st = lstatSync(lockPath, { bigint: true, throwIfNoEntry: false });
        }
        catch {
            return false;
        }
        if (!st)
            return true;
        if (st.isSymbolicLink() || (!st.isFile() && !(policy.allowDirectory && st.isDirectory())))
            return false;
        const uid = process.getuid?.();
        if (uid !== undefined && st.uid !== BigInt(uid))
            return false;
        const owner = policy.innerOwnerName ?? "owner";
        const meta = st.isDirectory() && policy.metaPath ? readMeta(policy.metaPath) : null;
        const metaMatched = matches(meta, st);
        const dead = (pid) => this.probe.isDead(pid, { minPid: 1, maxPid: Number.MAX_SAFE_INTEGER, invalidReturns: "alive" });
        if (meta && (meta.ino === undefined || meta.dev === undefined) && !dead(meta.pid))
            return false;
        const info = metaMatched ? meta : st.isDirectory()
            ? readMeta(join(lockPath, owner))
            : readMeta(lockPath, policy.allowDirectory ? undefined : st);
        const stale = info
            ? dead(info.pid)
            : this.now() - Number(st.mtimeMs) >= policy.staleMs;
        if (!stale)
            return false;
        try {
            const cur = lstatSync(lockPath, { bigint: true, throwIfNoEntry: false });
            if (!cur)
                return true;
            if (cur.isSymbolicLink() || !same(cur, st))
                return false;
            if (!policy.allowDirectory && !cur.isFile())
                return false;
        }
        catch {
            return false;
        }
        const moved = join(dir, `${policy.staleAsidePrefix}${process.pid.toString(36)}-${randomBytes(6).toString("hex")}`);
        try {
            renameSync(lockPath, moved);
        }
        catch (error) {
            return absent(error);
        }
        try {
            if (policy.onCleanup) {
                policy.onCleanup(moved, lstatSync(moved, { bigint: true, throwIfNoEntry: false }), metaMatched, st);
                return true;
            }
            if (policy.allowDirectory) {
                const movedStat = lstatSync(moved, { bigint: true, throwIfNoEntry: false });
                if (movedStat?.isDirectory()) {
                    try {
                        unlinkSync(join(moved, owner));
                    }
                    catch { }
                    rmdirSync(moved);
                }
                else if (movedStat) {
                    unlinkSync(moved);
                }
            }
            else {
                unlinkSync(moved);
            }
        }
        catch { }
        if (metaMatched && policy.metaPath && !policy.onCleanup) {
            try {
                if (matches(readMeta(policy.metaPath), st))
                    unlinkSync(policy.metaPath);
            }
            catch { }
        }
        return true;
    }
}
