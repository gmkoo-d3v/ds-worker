import { realpathSync } from "node:fs";
import { parse, sep } from "node:path";
import { IS_WIN32, canonicalPath, fold, foldPath, isInvalidWin32Segment, stripTrailingSep, withoutWin32Stream } from "./io.mts";

export function toWin32LongPath(p: string): string {
  if (!IS_WIN32 || p.length < 240 || p.startsWith("\\\\?\\")) return p;
  if (p.startsWith("\\\\")) return `\\\\?\\UNC\\${p.slice(2)}`;
  if (p.length >= 3 && p[1] === ":" && p[2] === "\\") return `\\\\?\\${p}`;
  return p;
}

export function stripDataVolumePrefix(
  pathStr: string,
  opts: { caseSensitive?: boolean; requireTrailingSlash?: boolean } = {},
): string {
  const prefix = "/System/Volumes/Data";
  const start = pathStr.slice(0, prefix.length);
  const matches = opts.caseSensitive ? start === prefix : start.toLowerCase() === prefix.toLowerCase();
  if (matches && pathStr[prefix.length] === "/") return pathStr.slice(prefix.length);
  if (opts.requireTrailingSlash) return pathStr;
  return (matches && pathStr.length === prefix.length) || !pathStr ? "/" : pathStr;
}

export function overlapPath(path: string): string {
  if (!IS_WIN32) return foldPath(path);
  const plain = withoutWin32Stream(path)
    .replace(/^[\\/]{2}[?.][\\/]UNC[\\/]/i, "\\\\")
    .replace(/^[\\/]{2}[?.][\\/]/, "");
  return foldPath(plain.split(/[\\/]/).map(part => part === "." || part === ".." ? part : part.replace(/[. ]+$/, "")).join(sep));
}

export function isSameOrInsidePath(
  child: string,
  parent: string,
  opts: { stripTrailing?: boolean; checkWinRoot?: boolean; rejectEmpty?: boolean } = {},
): boolean {
  const c = overlapPath(opts.stripTrailing === false ? child : stripTrailingSep(child));
  const p = overlapPath(opts.stripTrailing === false ? parent : stripTrailingSep(parent));
  if (opts.rejectEmpty !== false && (c === "" || p === "")) return false;
  if (opts.checkWinRoot === false ? p === sep : parse(p).root === p && p.endsWith(sep)) return c.startsWith(p);
  return c === p || c.startsWith(`${p}${sep}`);
}

export function unsafeGitPathSegment(part: string): boolean {
  return !part || part === "." || part === ".." || part.includes("/") || part.includes("\0")
    || (IS_WIN32 && (part.includes("\\") || isInvalidWin32Segment(part)));
}

export interface GitSegmentOptions {
  readonly sep?: "platform" | "posix" | "both";
  readonly normalizeWin32?: boolean;
  readonly stripLeadingDrive?: boolean;
  readonly fallbackLowercase?: boolean;
}

export function hasGitSegment(pathStr: string, opts: GitSegmentOptions = {}): boolean {
  const both = opts.sep === "both" || (opts.sep !== "posix" && IS_WIN32);
  return pathStr.split(both ? /[\\/]/ : "/").some((part, index) => {
    if (!part) return false;
    let seg = (opts.stripLeadingDrive || opts.normalizeWin32) && index === 0 ? part.replace(/^[A-Za-z]:/, "") : part;
    if (opts.normalizeWin32) seg = seg.split(":")[0]!.replace(/[. ]+$/, "");
    try {
      return fold(seg) === ".git";
    } catch (error) {
      if (!opts.fallbackLowercase) throw error;
      return seg.toLowerCase() === ".git";
    }
  });
}

export function safeRealpathOrNull(p: string): string | null {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
}

export function safeRealpathOrCanonical(p: string): string {
  return safeRealpathOrNull(p) ?? canonicalPath(p);
}

type RealpathCheck = { status: "ok"; path: string } | { status: "missing" } | { status: "error"; error: unknown };

export function inspectRealpath(p: string): RealpathCheck {
  try {
    return { status: "ok", path: realpathSync.native(p) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return { status: "missing" };
    return { status: "error", error };
  }
}
