import { safeRealpathOrNull as safeRealpath, inspectRealpath } from "../platform/path-match.mjs";
import { restoreMovedEntryBestEffort } from "../platform/fs-retry.mjs";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync, } from "node:fs";
import { dirname, join } from "node:path";
import { overlapsPi } from "../config/config.mjs";
import { IS_WIN32, foldPath } from "../platform/io.mjs";
export { safeRealpath };
export function inspectStatus(dest, skillReal) {
    let st;
    try {
        st = lstatSync(dest, { throwIfNoEntry: false });
    }
    catch {
        return "not linked";
    }
    if (!st)
        return "not linked";
    if (st.isSymbolicLink()) {
        const destReal = safeRealpath(dest);
        return destReal !== null && foldPath(destReal) === foldPath(skillReal) ? "linked" : "other symlink";
    }
    if (st.isDirectory())
        return "real directory";
    return "regular file";
}
function formatLinkFsError(error) {
    const code = error?.code;
    if (code === "EACCES" || code === "EPERM")
        return `permission denied (${code})`;
    if (code === "EROFS")
        return `read-only filesystem (${code})`;
    if (code)
        return code;
    return error instanceof Error ? error.message : String(error);
}
function reserveSiblingPlaceholder(prefix) {
    for (let attempt = 0; attempt < 32; attempt += 1) {
        const candidate = `${prefix}.${randomBytes(6).toString("base64url").slice(0, 6)}`;
        try {
            writeFileSync(candidate, "", { flag: "wx", mode: 0o600 });
            return candidate;
        }
        catch (error) {
            if (error?.code !== "EEXIST")
                throw error;
        }
    }
    throw new Error(`could not reserve temporary path for ${prefix}`);
}
function createSkillLink(target, dest) {
    if (IS_WIN32) {
        symlinkSync(target, dest, "junction");
    }
    else {
        symlinkSync(target, dest);
    }
}
export function linkTool(tool, dest, skillDir, skillReal, home, stdout, stderr, env) {
    return new SkillLinkTransaction(dest, env).link(tool, skillDir, skillReal, home, stdout, stderr);
}
export function unlinkTool(tool, dest, skillReal, home, stdout, stderr, env) {
    return new SkillLinkTransaction(dest, env).unlink(tool, skillReal, home, stdout, stderr);
}
class SkillLinkTransaction {
    dest;
    asidePath = "";
    savedSlot = "";
    env;
    constructor(dest, env) {
        this.env = env;
        this.dest = dest;
    }
    restore(saved, symlink) {
        return restoreMovedEntryBestEffort(saved, this.dest, symlink, true);
    }
    link(tool, skillDir, skillReal, home, stdout, stderr) {
        const { dest } = this;
        if (overlapsPi(dest, undefined, home, this.env)) {
            stderr.write(`ds-worker connect: refused ${tool.id}: path (${dest}) overlaps ~/.pi\n`);
            return false;
        }
        try {
            const parent = dirname(dest);
            for (let pass = 0; pass < 4; pass += 1) {
                let existing = lstatSync(dest, { throwIfNoEntry: false });
                if (existing === undefined) {
                    mkdirSync(parent, { recursive: true });
                    try {
                        createSkillLink(skillDir, dest);
                        stdout.write(`linked ${tool.id.padEnd(9)} ${dest} -> ${skillDir}\n`);
                        return true;
                    }
                    catch (error) {
                        if (error?.code !== "EEXIST")
                            throw error;
                        existing = lstatSync(dest, { throwIfNoEntry: false });
                        if (existing === undefined)
                            continue;
                    }
                }
                if (existing.isSymbolicLink()) {
                    const destReal = safeRealpath(dest);
                    if (destReal !== null && foldPath(destReal) === foldPath(skillReal)) {
                        stdout.write(`ok     ${tool.id.padEnd(9)} already linked -> ${dest}\n`);
                        return true;
                    }
                }
                else if (existing.isDirectory()) {
                    stdout.write(`KEPT   ${tool.id.padEnd(9)} ${dest} is a real directory; remove it manually to link\n`);
                    return true;
                }
                mkdirSync(parent, { recursive: true });
                const wasInitiallySymlink = existing.isSymbolicLink();
                const targetSlot = wasInitiallySymlink
                    ? reserveSiblingPlaceholder(join(parent, `.link.aside-${process.pid.toString(36)}`))
                    : reserveSiblingPlaceholder(`${dest}.bak`);
                this.asidePath = targetSlot;
                try {
                    renameSync(dest, targetSlot);
                }
                catch (error) {
                    try {
                        unlinkSync(targetSlot);
                    }
                    catch { }
                    this.asidePath = "";
                    const code = error?.code;
                    if (code === "ENOENT")
                        continue;
                    if (code === "ENOTDIR" || code === "EISDIR" || code === "ENOTEMPTY" || code === "EEXIST") {
                        const after = lstatSync(dest, { throwIfNoEntry: false });
                        if (after?.isDirectory() && !after.isSymbolicLink()) {
                            stdout.write(`KEPT   ${tool.id.padEnd(9)} ${dest} is a real directory; remove it manually to link\n`);
                            return true;
                        }
                    }
                    throw error;
                }
                this.asidePath = "";
                this.savedSlot = targetSlot;
                let movedIsSymlink = wasInitiallySymlink;
                let backupPath = "";
                try {
                    const moved = lstatSync(targetSlot, { throwIfNoEntry: false });
                    movedIsSymlink = moved?.isSymbolicLink() === true;
                    if (!wasInitiallySymlink) {
                        backupPath = targetSlot;
                        this.savedSlot = "";
                        stdout.write(`backed up ${dest} -> ${backupPath}\n`);
                    }
                    else if (!movedIsSymlink && moved !== undefined) {
                        this.savedSlot = "";
                        let candidate = "";
                        try {
                            candidate = reserveSiblingPlaceholder(`${dest}.bak`);
                            renameSync(targetSlot, candidate);
                            backupPath = candidate;
                        }
                        catch (bakErr) {
                            if (candidate !== "") {
                                try {
                                    unlinkSync(candidate);
                                }
                                catch { }
                            }
                            this.restore(targetSlot, false);
                            throw bakErr;
                        }
                        stdout.write(`backed up ${dest} -> ${backupPath}\n`);
                    }
                }
                catch (postMoveError) {
                    if (this.savedSlot !== "") {
                        this.restore(this.savedSlot, wasInitiallySymlink);
                    }
                    throw postMoveError;
                }
                try {
                    createSkillLink(skillDir, dest);
                }
                catch (error) {
                    const code = error?.code;
                    if (code === "EEXIST") {
                        if (this.savedSlot !== "") {
                            try {
                                unlinkSync(this.savedSlot);
                            }
                            catch { }
                            this.savedSlot = "";
                        }
                        const after = lstatSync(dest, { throwIfNoEntry: false });
                        if (after?.isDirectory() && !after.isSymbolicLink()) {
                            stdout.write(`KEPT   ${tool.id.padEnd(9)} ${dest} is a real directory; remove it manually to link\n`);
                            return true;
                        }
                        if (after?.isSymbolicLink() && safeRealpath(dest) !== null && foldPath(safeRealpath(dest)) === foldPath(skillReal)) {
                            stdout.write(`ok     ${tool.id.padEnd(9)} already linked -> ${dest}\n`);
                            return true;
                        }
                        stderr.write(`ds-worker connect: failed to link ${tool.id} (${dest}): concurrent modification detected; existing entry preserved\n`);
                        return false;
                    }
                    if (backupPath !== "") {
                        this.restore(backupPath, movedIsSymlink);
                    }
                    else if (this.savedSlot !== "") {
                        this.restore(this.savedSlot, true);
                        this.savedSlot = "";
                    }
                    throw error;
                }
                if (this.savedSlot !== "") {
                    try {
                        unlinkSync(this.savedSlot);
                    }
                    catch { }
                    this.savedSlot = "";
                }
                stdout.write(`linked ${tool.id.padEnd(9)} ${dest} -> ${skillDir}\n`);
                return true;
            }
            stderr.write(`ds-worker connect: failed to link ${tool.id} (${dest}): concurrent destination changes\n`);
            return false;
        }
        catch (error) {
            stderr.write(`ds-worker connect: failed to link ${tool.id} (${dest}): ${formatLinkFsError(error)}\n`);
            return false;
        }
        finally {
            if (this.asidePath !== "") {
                try {
                    unlinkSync(this.asidePath);
                }
                catch { }
            }
        }
    }
    unlink(tool, skillReal, home, stdout, stderr) {
        const { dest } = this;
        if (overlapsPi(dest, undefined, home, this.env)) {
            stderr.write(`ds-worker connect: refused ${tool.id}: path (${dest}) overlaps ~/.pi\n`);
            return false;
        }
        try {
            const existing = lstatSync(dest, { throwIfNoEntry: false });
            if (existing === undefined) {
                stdout.write(`skip   ${tool.id.padEnd(9)} not linked\n`);
                return true;
            }
            if (existing.isSymbolicLink()) {
                const preReal = inspectRealpath(dest);
                if (preReal.status === 'error') {
                    stderr.write(`ds-worker connect: failed to unlink ${tool.id} (${dest}): ${formatLinkFsError(preReal.error)}\n`);
                    return false;
                }
                if (preReal.status !== 'ok' || foldPath(preReal.path) !== foldPath(skillReal)) {
                    stderr.write(`ds-worker connect: kept ${tool.id} (${dest} is a other symlink, not a ds-worker symlink)\n`);
                    return true;
                }
                const parent = dirname(dest);
                const aside = reserveSiblingPlaceholder(join(parent, `.link.aside-${process.pid.toString(36)}`));
                if (IS_WIN32) {
                    try {
                        unlinkSync(aside);
                    }
                    catch { }
                }
                try {
                    renameSync(dest, aside);
                }
                catch (error) {
                    try {
                        unlinkSync(aside);
                    }
                    catch { }
                    throw error;
                }
                let movedIsSymlink = false;
                let movedKind = "regular file";
                let asideIsSkill = false;
                try {
                    const moved = lstatSync(aside, { throwIfNoEntry: false });
                    movedIsSymlink = moved?.isSymbolicLink() === true;
                    movedKind = moved?.isDirectory() === true ? "real directory" : "regular file";
                    if (movedIsSymlink) {
                        const asideReal = inspectRealpath(aside);
                        if (asideReal.status === 'error')
                            throw asideReal.error;
                        asideIsSkill = asideReal.status === 'ok' && foldPath(asideReal.path) === foldPath(skillReal);
                    }
                }
                catch (err) {
                    const restored = this.restore(aside, true) || this.restore(aside, false);
                    if (!restored) {
                        stderr.write(`ds-worker connect: failed to unlink ${tool.id} (${dest}): ${formatLinkFsError(err)}; original preserved at ${aside}\n`);
                    }
                    else {
                        stderr.write(`ds-worker connect: failed to unlink ${tool.id} (${dest}): ${formatLinkFsError(err)}\n`);
                    }
                    return false;
                }
                if (asideIsSkill) {
                    try {
                        unlinkSync(aside);
                    }
                    catch (err) {
                        const restored = this.restore(aside, true);
                        if (!restored) {
                            stderr.write(`ds-worker connect: failed to unlink ${tool.id} (${dest}): ${formatLinkFsError(err)}; original preserved at ${aside}\n`);
                        }
                        else {
                            stderr.write(`ds-worker connect: failed to unlink ${tool.id} (${dest}): ${formatLinkFsError(err)}\n`);
                        }
                        return false;
                    }
                    stdout.write(`unlinked ${tool.id.padEnd(7)} ${dest}\n`);
                    return true;
                }
                const isSym = movedIsSymlink;
                const restored = this.restore(aside, isSym);
                if (restored) {
                    if (isSym) {
                        stderr.write(`ds-worker connect: kept ${tool.id} (${dest} is a other symlink, not a ds-worker symlink)\n`);
                    }
                    else {
                        stderr.write(`ds-worker connect: kept ${tool.id} (${dest} is a ${movedKind}, not a ds-worker symlink)\n`);
                    }
                    return true;
                }
                let preserved = aside;
                if (!isSym) {
                    let reserved = "";
                    try {
                        reserved = reserveSiblingPlaceholder(`${dest}.bak`);
                        renameSync(aside, reserved);
                        preserved = reserved;
                    }
                    catch {
                        if (reserved !== "") {
                            try {
                                unlinkSync(reserved);
                            }
                            catch { }
                        }
                        preserved = aside;
                    }
                }
                stderr.write(`ds-worker connect: failed to restore ${tool.id} (${dest}); original preserved at ${preserved}\n`);
                return false;
            }
            const kind = existing.isDirectory() ? "real directory" : "regular file";
            stderr.write(`ds-worker connect: kept ${tool.id} (${dest} is a ${kind}, not a ds-worker symlink)\n`);
            return true;
        }
        catch (error) {
            stderr.write(`ds-worker connect: failed to unlink ${tool.id} (${dest}): ${formatLinkFsError(error)}\n`);
            return false;
        }
    }
}
