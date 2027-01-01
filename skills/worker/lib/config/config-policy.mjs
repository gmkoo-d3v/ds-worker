import { lstatSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { IS_WIN32, canonicalPath, foldPath } from "../platform/io.mjs";
import { exactSnapshotStat, realHome, trustedConfigPath, pathsOverlap, overlapsPi, readConfigSnapshotFrom } from "./config-paths.mjs";
function checkTrustedAncestors(file, home, uid) {
    const stop = resolve(home);
    let dir = dirname(resolve(file));
    for (;;) {
        let st;
        try {
            st = lstatSync(dir);
        }
        catch {
            return false;
        }
        if (st.isSymbolicLink() || !st.isDirectory())
            return false;
        if (!IS_WIN32) {
            if (uid !== undefined && st.uid !== uid)
                return false;
            if ((st.mode & 0o022) !== 0)
                return false;
        }
        if (foldPath(dir) === foldPath(stop))
            return true;
        const parent = dirname(dir);
        if (parent === dir)
            return false;
        dir = parent;
    }
}
function trustedSnapshot(path, ls, active) {
    const stat = active && exactSnapshotStat(active);
    if (active && ls && stat && ls.dev === stat.dev && ls.ino === stat.ino && ls.uid === stat.uid
        && ls.mode === stat.mode && ls.size === stat.size && ls.mtimeNs === stat.mtimeNs
        && ls.ctimeNs === stat.ctimeNs)
        return active;
    return readConfigSnapshotFrom(path);
}
export function platformSandboxDefault(platform = process.platform) {
    return platform === "darwin" ? "on" : "off";
}
export function sandboxPolicyFor(activeConfigPath, stateDir, activeSnapshot) {
    const warnings = [];
    const trustedPath = trustedConfigPath();
    const def = platformSandboxDefault();
    if (process.env.DS_WORKER_SANDBOX) {
        warnings.push("DS_WORKER_SANDBOX in the environment is ignored; configure it in the trusted home config instead");
    }
    if (trustedPath !== "" && overlapsPi(trustedPath)) {
        return { value: "on", source: "default", error: "trusted home config overlaps ~/.pi", warnings, trustedPath };
    }
    const activeCan = canonicalPath(activeConfigPath);
    const trustedCan = trustedPath === "" ? "" : canonicalPath(trustedPath);
    if (stateDir !== undefined && stateDir !== "") {
        const stateCan = canonicalPath(stateDir);
        if (pathsOverlap(stateCan, activeCan) || (trustedCan !== "" && (pathsOverlap(stateCan, trustedCan) || pathsOverlap(stateCan, canonicalPath(dirname(trustedPath)))))) {
            return { value: "on", source: "default", error: "DS_STATE_DIR must not overlap config path", warnings, trustedPath };
        }
    }
    const isRedirected = trustedCan === "" || foldPath(activeCan) !== foldPath(trustedCan);
    let redirectedRequestedOn = false;
    if (isRedirected) {
        const active = activeSnapshot ?? readConfigSnapshotFrom(activeConfigPath);
        if (active.error !== null)
            return { value: def, source: "default", error: active.error, warnings, trustedPath };
        if (active.exists) {
            const val = active.entries.get("DS_WORKER_SANDBOX") ?? "";
            if (val === "off") {
                return { value: "on", source: "default", error: "DS_WORKER_SANDBOX=off is only allowed in the trusted home config, not a redirected config", warnings, trustedPath };
            }
            if (val !== "" && val !== "on") {
                return { value: "on", source: "default", error: "DS_WORKER_SANDBOX must be on or off", warnings, trustedPath };
            }
            if (val === "on")
                redirectedRequestedOn = true;
        }
    }
    if (trustedPath !== "") {
        let ls;
        try {
            ls = lstatSync(trustedPath, { bigint: true, throwIfNoEntry: false });
        }
        catch {
            ls = undefined;
        }
        if (ls?.isSymbolicLink()) {
            return { value: "on", source: "default", error: "trusted home config must not be a symlink", warnings, trustedPath };
        }
        const trusted = trustedSnapshot(trustedPath, ls, isRedirected ? undefined : activeSnapshot);
        if (trusted.error !== null) {
            const denied = isRedirected && /^cannot open config file .*?: (?:EPERM|EACCES)$/.test(trusted.error);
            if (denied && redirectedRequestedOn) {
                return { value: "on", source: "config file", error: null, warnings, trustedPath };
            }
            return { value: def, source: "default", error: denied ? null : trusted.error, warnings, trustedPath };
        }
        if (trusted.stat !== null) {
            const val = trusted.entries.get("DS_WORKER_SANDBOX") ?? "";
            if (val !== "") {
                if (val !== "on" && val !== "off") {
                    return { value: val, source: "config file", error: "DS_WORKER_SANDBOX must be on or off", warnings, trustedPath };
                }
                if (val === "off") {
                    const uid = process.getuid?.();
                    const fileOk = IS_WIN32
                        ? !trusted.stat.isSymbolicLink() && trusted.stat.isFile()
                        : (uid === undefined || trusted.stat.uid === uid) && (trusted.stat.mode & 0o022) === 0;
                    const dirsOk = checkTrustedAncestors(trustedPath, realHome(), uid);
                    if (!fileOk || !dirsOk) {
                        return { value: "on", source: "default", error: "trusted home config failed ownership/permission/symlink checks for DS_WORKER_SANDBOX=off", warnings, trustedPath };
                    }
                }
                if (redirectedRequestedOn && val === "off") {
                    return { value: "on", source: "config file", error: null, warnings, trustedPath };
                }
                return { value: val, source: "config file", error: null, warnings, trustedPath };
            }
        }
    }
    if (redirectedRequestedOn) {
        return { value: "on", source: "config file", error: null, warnings, trustedPath };
    }
    return { value: def, source: "default", error: null, warnings, trustedPath };
}
export function evaluateVerifyNetworkPolicy(opts) {
    const warnings = [];
    const { activePath, activeSnapshot, trustedPath, trustedHome, envValue, stateDir, uid } = opts;
    if (envValue) {
        warnings.push("DS_VERIFY_NETWORK in the environment is ignored; configure it in the trusted home config instead");
    }
    if (trustedPath !== "" && overlapsPi(trustedPath, undefined, trustedHome)) {
        return { value: "none", source: "default", error: "trusted home config overlaps ~/.pi", warnings, trustedPath };
    }
    const activeCan = canonicalPath(activePath);
    const trustedCan = trustedPath === "" ? "" : canonicalPath(trustedPath);
    if (stateDir !== undefined && stateDir !== "") {
        const stateCan = canonicalPath(stateDir);
        if (pathsOverlap(stateCan, activeCan) || (trustedCan !== "" && (pathsOverlap(stateCan, trustedCan) || pathsOverlap(stateCan, canonicalPath(dirname(trustedPath)))))) {
            return { value: "none", source: "default", error: "DS_STATE_DIR must not overlap config path", warnings, trustedPath };
        }
    }
    const isRedirected = trustedCan === "" || foldPath(activeCan) !== foldPath(trustedCan);
    if (isRedirected) {
        const active = activeSnapshot ?? readConfigSnapshotFrom(activePath);
        warnings.push(...active.warnings);
        if (active.error !== null) {
            return { value: "none", source: "default", error: active.error, warnings, trustedPath };
        }
        if (active.exists && active.presentKeys.has("DS_VERIFY_NETWORK")) {
            const val = active.entries.get("DS_VERIFY_NETWORK") ?? "";
            if (val === "loopback") {
                return { value: "none", source: "default", error: "DS_VERIFY_NETWORK=loopback is only allowed in the trusted home config, not a redirected config", warnings, trustedPath };
            }
            if (val !== "" && val !== "none") {
                return { value: "none", source: "default", error: "DS_VERIFY_NETWORK must be none or loopback", warnings, trustedPath };
            }
        }
    }
    if (trustedPath !== "") {
        let ls;
        try {
            ls = lstatSync(trustedPath, { bigint: true, throwIfNoEntry: false });
        }
        catch {
            ls = undefined;
        }
        if (ls?.isSymbolicLink()) {
            return { value: "none", source: "default", error: "trusted home config must not be a symlink", warnings, trustedPath };
        }
        const trusted = trustedSnapshot(trustedPath, ls, isRedirected ? undefined : activeSnapshot);
        if (isRedirected
            && trusted.error !== null
            && /^cannot open config file .*?: (?:EPERM|EACCES)$/.test(trusted.error)) {
            return { value: "none", source: "default", error: null, warnings, trustedPath };
        }
        warnings.push(...trusted.warnings);
        if (trusted.error !== null) {
            return { value: "none", source: "default", error: trusted.error, warnings, trustedPath };
        }
        if (trusted.exists && trusted.presentKeys.has("DS_VERIFY_NETWORK")) {
            const val = trusted.entries.get("DS_VERIFY_NETWORK") ?? "";
            if (val !== "") {
                if (val !== "none" && val !== "loopback") {
                    return { value: "none", source: "config file", error: "DS_VERIFY_NETWORK must be none or loopback", warnings, trustedPath };
                }
                if (val === "loopback") {
                    const st = trusted.stat;
                    const fileOk = IS_WIN32
                        ? st !== null && !st.isSymbolicLink() && st.isFile()
                        : st !== null && (uid === undefined || st.uid === uid) && (st.mode & 0o022) === 0;
                    const dirsOk = checkTrustedAncestors(trustedPath, trustedHome, uid);
                    if (!fileOk || !dirsOk) {
                        return { value: "none", source: "default", error: "trusted home config failed ownership/permission/symlink checks for DS_VERIFY_NETWORK=loopback", warnings, trustedPath };
                    }
                }
                return { value: val, source: "config file", error: null, warnings, trustedPath };
            }
        }
    }
    return { value: "none", source: "default", error: null, warnings, trustedPath };
}
