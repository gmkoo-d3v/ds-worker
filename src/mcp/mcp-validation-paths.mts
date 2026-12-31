import { stripDataVolumePrefix, isSameOrInsidePath, hasGitSegment as matchGitSegment, type GitSegmentOptions } from "../platform/path-match.mts";
import { realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import {
  canonicalPath,
  overlapsPi,
  pathsOverlap,
  readConfigSnapshot,
  realHome,
  resolveStateDirFromSnapshot,
} from "../config/config.mts";
import { IS_WIN32, envValue, hasWin32Stream, fold, foldPath, insideFolder, resolveHome, stripTrailingSep } from "../platform/io.mts";
import { writerRefusal } from "../workspace/isolated-copy.mts";
import { SYSTEM_DENY_ROOTS, USER_SECRET_SUBPATHS } from "../sandbox/sandbox.mts";

export const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;

export function expandTildePath(raw: string, env: NodeJS.ProcessEnv): string {
  const home = resolveHome(env) || realHome();
  if (raw === "~") return home;
  if (raw.startsWith("~/") || (IS_WIN32 && raw.startsWith("~\\"))) return join(home, raw.slice(2));
  return raw;
}

function validationHomes(env: NodeJS.ProcessEnv): Set<string> {
  return new Set([
    realHome(), resolveHome(env), resolveHome(process.env), envValue(env, "HOME"), process.env.HOME,
    IS_WIN32 ? envValue(env, "USERPROFILE") : undefined, IS_WIN32 ? process.env.USERPROFILE : undefined,
  ].filter((home): home is string => Boolean(home)));
}

export function collectDeniedRoots(cfgPath: string, env: NodeJS.ProcessEnv, serverCwd: string): string[] {
  const roots = new Set<string>();
  const add = (p: string | undefined): void => {
    if (!p) return;
    const abs = resolve(serverCwd, p);
    roots.add(abs);
    roots.add(canonicalPath(abs, serverCwd));
  };

  for (const h of validationHomes(env)) {
    for (const sub of USER_SECRET_SUBPATHS) {
      add(join(h, sub));
    }
  }
  if (typeof env.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME !== "") {
    add(join(env.XDG_CONFIG_HOME, "ds-worker"));
    add(join(env.XDG_CONFIG_HOME, "opencode"));
  }

  add(cfgPath);
  const cfgDir = dirname(resolve(serverCwd, cfgPath));
  if (fold(basename(cfgDir)) === "ds-worker") add(cfgDir);
  const cfgCanDir = dirname(canonicalPath(cfgPath, serverCwd));
  if (fold(basename(cfgCanDir)) === "ds-worker") add(cfgCanDir);

  const state = envValue(env, "DS_STATE_DIR");
  if (state) add(expandTildePath(state, env));
  const snapshot = readConfigSnapshot(cfgPath);
  const cfgStateRaw = snapshot.entries.get("DS_STATE_DIR") ?? "";
  if (cfgStateRaw !== "") {
    add(expandTildePath(cfgStateRaw, env));
  }
  const resolvedState = resolveStateDirFromSnapshot(snapshot, env);
  if (resolvedState !== "") add(resolvedState);

  for (const sysRoot of SYSTEM_DENY_ROOTS) {
    add(sysRoot);
  }
  add("/etc");
  add("/private/etc");
  if (process.platform === 'linux') { add('/proc'); add('/sys'); }

  return [...roots];
}

export function isInsideDenied(
  rawPath: string,
  realPathStr: string,
  baseDir: string,
  env: NodeJS.ProcessEnv,
  deniedRoots: readonly string[],
): boolean {
  if (hasWin32Stream(rawPath) || hasWin32Stream(realPathStr)) return true;
  const resolvedRaw = resolve(baseDir, rawPath);
  const canRaw = canonicalPath(rawPath, baseDir);
  const canReal = canonicalPath(realPathStr, baseDir);
  const candidates = [
    resolvedRaw,
    canRaw,
    realPathStr,
    canReal,
    stripDataVolumePrefix(resolvedRaw),
    stripDataVolumePrefix(canRaw),
    stripDataVolumePrefix(realPathStr),
    stripDataVolumePrefix(canReal),
  ];
  for (const h of validationHomes(env)) {
    const piRaw = resolve(h, ".pi");
    const piCan = canonicalPath(piRaw);
    for (const c of candidates) {
      if (isSameOrInsidePath(c, piRaw) || isSameOrInsidePath(c, piCan)) return true;
    }
  }
  for (const c of candidates) {
    for (const d of deniedRoots) {
      if (isSameOrInsidePath(c, d)) return true;
    }
  }
  return false;
}

export function overlapsDenied(
  rawPath: string,
  realOrCanPath: string | null,
  baseDir: string,
  env: NodeJS.ProcessEnv,
  deniedRoots: readonly string[],
): boolean {
  if (hasWin32Stream(rawPath) || (realOrCanPath !== null && hasWin32Stream(realOrCanPath))) return true;
  if (overlapsPi(rawPath, baseDir, undefined, env)) return true;
  if (realOrCanPath !== null && overlapsPi(realOrCanPath, baseDir, undefined, env)) return true;
  const resolvedRaw = resolve(baseDir, rawPath);
  const canRaw = canonicalPath(rawPath, baseDir);
  const candidates = [
    resolvedRaw,
    canRaw,
    stripDataVolumePrefix(resolvedRaw),
    stripDataVolumePrefix(canRaw),
  ];
  if (realOrCanPath !== null) {
    const canReal = canonicalPath(realOrCanPath, baseDir);
    candidates.push(
      realOrCanPath,
      canReal,
      stripDataVolumePrefix(realOrCanPath),
      stripDataVolumePrefix(canReal),
    );
  }
  for (const c of candidates) {
    if (overlapsPi(c, baseDir, undefined, env)) return true;
    for (const d of deniedRoots) {
      if (pathsOverlap(c, d)) return true;
    }
  }
  return false;
}

export function isHomeOrAbove(realDir: string, env: NodeJS.ProcessEnv): boolean {
  if (writerRefusal(realDir)) return true;
  for (const envHomeRaw of validationHomes(env)) {
    const nh = foldPath(stripTrailingSep(canonicalPath(envHomeRaw)));
    const nr = foldPath(stripTrailingSep(realDir));
    if (nh !== "" && (nh === nr || (parse(nr).root === nr ? nh.startsWith(nr) : nh.startsWith(`${nr}${sep}`)))) {
      return true;
    }
  }
  return false;
}

function hasPathHygieneError(label: string, value: string): string | null {
  if (value === "") return `${label} must be a non-empty path`;
  if (CTRL_CHAR_RE.test(value)) return `${label} must not contain control characters or NUL`;
  if (hasWin32Stream(value)) return `${label} must not contain a Windows stream`;
  if (value.includes("~")) return `${label} must not contain '~'`;
  return null;
}

export function hasGitSegment(path: string, opts: GitSegmentOptions = {}): boolean {
  return matchGitSegment(path, { normalizeWin32: IS_WIN32, ...opts });
}

export function validateConfinementRoot(
  rawRoot: string,
  label: string,
  serverCwd: string,
  env: NodeJS.ProcessEnv,
  deniedRoots: readonly string[],
): { ok: true; realRoot: string } | { ok: false; error: string } {
  const hygiene = hasPathHygieneError(label, rawRoot);
  if (hygiene !== null) return { ok: false, error: hygiene };
  if (!isAbsolute(rawRoot)) return { ok: false, error: `${label} must be an absolute path` };
  if (hasGitSegment(rawRoot)) return { ok: false, error: `${label} must not be inside a .git directory` };
  if (overlapsDenied(rawRoot, null, serverCwd, env, deniedRoots)) {
    return { ok: false, error: `${label} overlaps a restricted path` };
  }
  let realRoot: string;
  try {
    realRoot = realpathSync.native(rawRoot);
  } catch {
    return { ok: false, error: `${label} does not exist` };
  }
  let isDir = false;
  try {
    isDir = statSync(realRoot).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) return { ok: false, error: `${label} is not a directory` };
  if (hasGitSegment(realRoot)) return { ok: false, error: `${label} resolves inside a .git directory` };
  if (isHomeOrAbove(realRoot, env)) {
    return { ok: false, error: `${label} must not be '/' or the home directory (or above it)` };
  }
  if (overlapsDenied(rawRoot, realRoot, serverCwd, env, deniedRoots)) {
    return { ok: false, error: `${label} overlaps a restricted path` };
  }
  return { ok: true, realRoot };
}

export function validateAttachedFile(
  rawFile: string,
  realRoot: string,
  env: NodeJS.ProcessEnv,
  deniedRoots: readonly string[],
): { ok: true; realFile: string } | { ok: false; error: string } {
  const hygiene = hasPathHygieneError("files entry", rawFile);
  if (hygiene !== null) return { ok: false, error: hygiene };
  const candidate = isAbsolute(rawFile) ? rawFile : resolve(realRoot, rawFile);
  if (hasGitSegment(rawFile) || hasGitSegment(candidate)) {
    return { ok: false, error: "file path must not be inside a .git directory" };
  }
  if (overlapsDenied(rawFile, candidate, realRoot, env, deniedRoots)) {
    return { ok: false, error: "file path overlaps a restricted path" };
  }
  let realFile: string;
  try {
    realFile = realpathSync.native(candidate);
  } catch {
    return { ok: false, error: `file does not exist: ${rawFile}` };
  }
  let isFile = false;
  try {
    isFile = statSync(realFile).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) return { ok: false, error: `file is not a regular file: ${rawFile}` };
  if (hasGitSegment(realFile)) {
    return { ok: false, error: "resolved file path must not be inside a .git directory" };
  }
  if (realFile === realRoot || !insideFolder(realFile, realRoot)) {
    return { ok: false, error: `file escapes workspace confinement root: ${rawFile}` };
  }
  if (overlapsDenied(rawFile, realFile, realRoot, env, deniedRoots)) {
    return { ok: false, error: "resolved file path overlaps a restricted path" };
  }
  return { ok: true, realFile };
}
