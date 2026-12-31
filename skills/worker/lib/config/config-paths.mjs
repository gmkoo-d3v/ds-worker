import { overlapPath } from "../platform/path-match.mjs";
import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, readSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { IS_WIN32, absent, canonicalPath, envValue, envValues, openNoFollowSync, resolveHome } from "../platform/io.mjs";
import { MAX_CONFIG_BYTES, parseConfigValue, isDirectApiKeyName } from "./config-schema.mjs";
export function resolveConfigPath(env = process.env, opts = {}) {
    const config = envValue(env, "DS_CONFIG");
    if (config)
        return config;
    const xdg = opts.xdgConfigHome ?? envValue(env, "XDG_CONFIG_HOME") ?? "";
    if (xdg !== "")
        return join(xdg, "ds-worker", "config");
    const home = opts.home ?? resolveHome(env);
    return join(home, ".config", "ds-worker", "config");
}
export function realHome() {
    try {
        return userInfo().homedir || "";
    }
    catch {
        return "";
    }
}
export function trustedConfigPath() {
    const home = realHome();
    return home === "" ? "" : join(home, ".config", "ds-worker", "config");
}
export function pathsOverlap(a, b) {
    const na = overlapPath(a);
    const nb = overlapPath(b);
    if (na === "" || nb === "")
        return false;
    if (!IS_WIN32) {
        if (na === sep || nb === sep)
            return true;
        return na === nb || na.startsWith(`${nb}${sep}`) || nb.startsWith(`${na}${sep}`);
    }
    const normRoot = (r) => (r.startsWith("\\\\") && r.endsWith("\\") ? r.slice(0, -1) : r);
    const ra = normRoot(parse(na).root);
    const rb = normRoot(parse(nb).root);
    if (ra !== "" && rb !== "" && ra !== rb)
        return false;
    if (na === nb)
        return true;
    const aPrefix = na.endsWith(sep) ? na : `${na}${sep}`;
    const bPrefix = nb.endsWith(sep) ? nb : `${nb}${sep}`;
    return na.startsWith(bPrefix) || nb.startsWith(aPrefix);
}
export function overlapsPi(p, baseDir, trustedHome, env = process.env) {
    const candidates = [resolve(baseDir ?? process.cwd(), p), canonicalPath(p, baseDir)];
    const homes = new Set([realHome(), process.env.HOME, IS_WIN32 ? process.env.USERPROFILE : undefined,
        trustedHome, ...envValues(env, "HOME"), ...(IS_WIN32 ? envValues(env, "USERPROFILE") : [])]);
    for (const h of homes) {
        if (!h)
            continue;
        const piRaw = resolve(h, ".pi");
        const piCan = canonicalPath(piRaw);
        for (const c of candidates) {
            if (pathsOverlap(c, piRaw) || pathsOverlap(c, piCan))
                return true;
        }
    }
    return false;
}
export function protectedPathsWithConfig(activeConfigPath, stateDir, baseDir) {
    const out = [];
    const add = (p) => {
        if (p !== "")
            out.push(canonicalPath(p, baseDir));
    };
    add(activeConfigPath);
    const rh = realHome();
    if (rh !== "")
        add(join(rh, ".config", "ds-worker"));
    if (process.env.XDG_CONFIG_HOME)
        add(join(process.env.XDG_CONFIG_HOME, "ds-worker"));
    add(stateDir);
    return [...new Set(out)];
}
export function validateConfigDirAncestors(dirPath, opts = {}) {
    const errMsg = "config directory must be owner-owned, non-symlink, and free of unsafe group/world-writable ancestors";
    if (IS_WIN32) {
        const absDir = isAbsolute(dirPath) ? dirPath : resolve(process.cwd(), dirPath);
        const root = parse(absDir).root;
        if (root === "")
            return errMsg;
        const rest = absDir.slice(root.length);
        let cur = root;
        let sawMissing = false;
        for (const seg of rest.split(/[\\/]/).filter((s) => s !== "")) {
            if (seg === ".")
                continue;
            if (seg === "..") {
                if (sawMissing)
                    return errMsg;
                cur = dirname(cur);
                try {
                    const st = lstatSync(cur);
                    if (st.isSymbolicLink() || !st.isDirectory())
                        return errMsg;
                }
                catch {
                    return errMsg;
                }
                continue;
            }
            const next = cur === root ? `${root}${seg}` : `${cur}${sep}${seg}`;
            if (sawMissing) {
                cur = next;
                continue;
            }
            let st;
            try {
                st = lstatSync(next);
            }
            catch (error) {
                if (opts.allowMissing && absent(error)) {
                    sawMissing = true;
                    cur = next;
                    continue;
                }
                return errMsg;
            }
            if (st.isSymbolicLink() || !st.isDirectory())
                return errMsg;
            cur = next;
        }
        if (!sawMissing) {
            try {
                const finalSt = lstatSync(cur);
                if (finalSt.isSymbolicLink() || !finalSt.isDirectory())
                    return errMsg;
            }
            catch {
                return errMsg;
            }
        }
        return null;
    }
    const uid = process.getuid?.();
    const isSafeOwnerDir = (st) => !st.isSymbolicLink() && st.isDirectory() && (uid === undefined || st.uid === uid) && (st.mode & 0o022) === 0;
    const isSafeRootPrefixDir = (st) => !st.isSymbolicLink() && st.isDirectory() && st.uid === 0 && ((st.mode & 0o022) === 0 || (st.mode & 0o1000) !== 0);
    const rawAbs = isAbsolute(dirPath) ? dirPath : `${process.cwd()}/${dirPath}`;
    const segs = rawAbs.split(sep).filter((s) => s !== "");
    try {
        const rootSt = lstatSync(sep);
        if (!isSafeOwnerDir(rootSt) && !isSafeRootPrefixDir(rootSt))
            return errMsg;
    }
    catch {
        return errMsg;
    }
    let cur = sep;
    let sawMissing = false;
    for (const seg of segs) {
        if (seg === ".")
            continue;
        if (seg === "..") {
            if (sawMissing)
                return errMsg;
            cur = dirname(cur);
            try {
                const st = lstatSync(cur);
                if (!isSafeOwnerDir(st) && !isSafeRootPrefixDir(st))
                    return errMsg;
            }
            catch {
                return errMsg;
            }
            continue;
        }
        const next = cur === sep ? `${sep}${seg}` : `${cur}${sep}${seg}`;
        if (sawMissing) {
            cur = next;
            continue;
        }
        let st;
        try {
            st = lstatSync(next);
        }
        catch (error) {
            if (opts.allowMissing && absent(error)) {
                sawMissing = true;
                cur = next;
                continue;
            }
            return errMsg;
        }
        if (st.isSymbolicLink()) {
            const allowedSysLink = cur === sep && st.uid === 0 && (seg === "var" || seg === "tmp" || seg === "home" || seg === "etc");
            if (!allowedSysLink)
                return errMsg;
            let resolved;
            try {
                resolved = realpathSync.native(next);
            }
            catch {
                return errMsg;
            }
            const resSegs = resolved.split(sep).filter((s) => s !== "");
            let checkDir = sep;
            for (const rseg of resSegs) {
                checkDir = checkDir === sep ? `${sep}${rseg}` : `${checkDir}${sep}${rseg}`;
                try {
                    const rst = lstatSync(checkDir);
                    if (!isSafeRootPrefixDir(rst))
                        return errMsg;
                }
                catch {
                    return errMsg;
                }
            }
            cur = resolved;
            continue;
        }
        if (!isSafeOwnerDir(st) && !isSafeRootPrefixDir(st))
            return errMsg;
        cur = next;
    }
    if (!sawMissing) {
        try {
            const finalSt = lstatSync(cur);
            if (!isSafeOwnerDir(finalSt))
                return errMsg;
        }
        catch {
            return errMsg;
        }
    }
    return null;
}
export function expandTildePath(raw, env) {
    if (raw === "~")
        return resolveHome(env);
    if (raw.startsWith("~/") || (IS_WIN32 && raw.startsWith("~\\")))
        return join(resolveHome(env), raw.slice(2));
    return raw;
}
export function resolveStateDirFromSnapshot(snapshot, env = process.env) {
    const home = resolveHome(env);
    const rawEnv = envValue(env, "DS_STATE_DIR") ?? "";
    const rawFile = snapshot.entries.get("DS_STATE_DIR") ?? "";
    const defaultBase = envValue(env, "XDG_STATE_HOME") || join(home, ".local", "state");
    if (rawEnv || rawFile)
        return expandTildePath(rawEnv || rawFile, env);
    return join(expandTildePath(defaultBase, env), "ds-worker");
}
const WIN_ACL_CHECK_SCRIPT = [
    "$ErrorActionPreference='Stop'",
    "$cur=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    "$acl=[System.IO.File]::GetAccessControl($env:DS_ACL_PATH)",
    "$owner=$acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value",
    "$allows=@($acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | Where-Object { $_.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow } | ForEach-Object { $_.IdentityReference.Value })",
    "[PSCustomObject]@{cur=$cur;owner=$owner;allows=$allows} | ConvertTo-Json -Compress",
].join(";");
function checkWindowsDirectKeyAcl(file) {
    const errMsg = "config file with direct API key has overly broad NTFS permissions; run 'ds-worker setup' to restrict ACL to current user or use DS_API_KEY_ENV";
    const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WIN_ACL_CHECK_SCRIPT], {
        env: { ...process.env, DS_ACL_PATH: file },
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
    });
    if (res.error !== undefined || res.status !== 0 || typeof res.stdout !== "string") {
        return errMsg;
    }
    let parsed;
    try {
        parsed = JSON.parse(res.stdout.trim());
    }
    catch {
        return errMsg;
    }
    if (typeof parsed.cur !== "string" || parsed.cur === "" || typeof parsed.owner !== "string" || parsed.owner === "") {
        return errMsg;
    }
    const allowedSids = new Set([parsed.cur, "S-1-5-18", "S-1-5-32-544"]);
    if (!allowedSids.has(parsed.owner))
        return errMsg;
    const allowsRaw = Array.isArray(parsed.allows)
        ? parsed.allows
        : (typeof parsed.allows === "string" ? [parsed.allows] : []);
    if (allowsRaw.length === 0)
        return errMsg;
    for (const sid of allowsRaw) {
        if (typeof sid !== "string" || !allowedSids.has(sid))
            return errMsg;
    }
    return null;
}
function checkDirectKeySecurity(file, stat) {
    if (IS_WIN32) {
        const absFile = isAbsolute(file) ? file : resolve(process.cwd(), file);
        if (validateConfigDirAncestors(dirname(absFile)) !== null) {
            return "config file with direct API key must be non-symlink in a safe non-symlink directory";
        }
        return checkWindowsDirectKeyAcl(absFile);
    }
    const errMsg = "config file with direct API key must be owner-only mode 0600, non-symlink, in a non-group/world-writable directory";
    const uid = process.getuid?.();
    if (uid !== undefined && stat.uid !== uid) {
        return "config file with direct API key must be owned by the current user";
    }
    if ((stat.mode & 0o777) !== 0o600) {
        return errMsg;
    }
    return validateConfigDirAncestors(dirname(isAbsolute(file) ? file : `${process.cwd()}/${file}`)) === null ? null : errMsg;
}
const identityFields = ["dev", "ino", "uid", "mode", "size", "mtimeMs", "ctimeMs"];
const snapshotStats = new WeakMap();
export function exactSnapshotStat(snapshot) {
    const stat = "stat" in snapshot ? snapshot.stat : snapshot;
    if (!stat)
        return undefined;
    const saved = snapshotStats.get(stat);
    return saved && identityFields.every(key => stat[key] === saved.original[key]) ? saved.exact : undefined;
}
export function readConfigSnapshotFrom(file) {
    const entries = new Map();
    const presentKeys = new Set();
    const warnings = [];
    let fd;
    try {
        fd = openNoFollowSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    }
    catch (error) {
        const code = error?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
            return { path: file, exists: false, entries, presentKeys, warnings, stat: null, hasDirectApiKey: false, error: null };
        }
        if (code === "ELOOP") {
            return { path: file, exists: true, entries, presentKeys, warnings, stat: null, hasDirectApiKey: false, error: `config file must not be a symlink: ${file}` };
        }
        return { path: file, exists: true, entries, presentKeys, warnings, stat: null, hasDirectApiKey: false, error: `cannot open config file ${file}: ${code ?? String(error)}` };
    }
    let stat;
    let text;
    try {
        stat = fstatSync(fd);
        snapshotStats.set(stat, { exact: fstatSync(fd, { bigint: true }), original: { ...stat } });
        if (!stat.isFile()) {
            return { path: file, exists: true, entries, presentKeys, warnings, stat, hasDirectApiKey: false, error: `config file must be a regular file: ${file}` };
        }
        const parts = [];
        const buf = Buffer.alloc(64 * 1024);
        let total = 0;
        const limit = MAX_CONFIG_BYTES + 1;
        while (total < limit) {
            const n = readSync(fd, buf, 0, Math.min(buf.length, limit - total), null);
            if (n === 0)
                break;
            parts.push(Buffer.from(buf.subarray(0, n)));
            total += n;
        }
        if (total > MAX_CONFIG_BYTES) {
            return { path: file, exists: true, entries, presentKeys, warnings, stat, hasDirectApiKey: false, error: "config file exceeds 1 MiB limit" };
        }
        text = Buffer.concat(parts).toString("utf8");
    }
    catch (error) {
        return { path: file, exists: true, entries, presentKeys, warnings, stat: null, hasDirectApiKey: false, error: `cannot read config file ${file}: ${error instanceof Error ? error.message : String(error)}` };
    }
    finally {
        closeSync(fd);
    }
    let hasDirectApiKey = false;
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
        const rawLine = lines[i].replace(/\r$/, "");
        const trimmed = rawLine.trim();
        if (trimmed === "" || trimmed.startsWith("#"))
            continue;
        const eq = rawLine.indexOf("=");
        if (eq < 0)
            continue;
        const key = rawLine.slice(0, eq).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
            continue;
        const parsed = parseConfigValue(rawLine.slice(eq + 1));
        if (parsed.error !== undefined) {
            entries.clear();
            presentKeys.clear();
            return { path: file, exists: true, entries, presentKeys, warnings, stat, hasDirectApiKey: false, error: `line ${i + 1} (${key}): ${parsed.error}` };
        }
        if (presentKeys.has(key)) {
            warnings.push(`duplicate key '${key}' in ${file}; using last value`);
        }
        presentKeys.add(key);
        entries.set(key, parsed.value);
        if (isDirectApiKeyName(key) && parsed.value !== "") {
            hasDirectApiKey = true;
        }
    }
    let securityError = null;
    if (hasDirectApiKey) {
        securityError = checkDirectKeySecurity(file, stat);
    }
    return { path: file, exists: true, entries, presentKeys, warnings, stat, hasDirectApiKey, error: securityError };
}
