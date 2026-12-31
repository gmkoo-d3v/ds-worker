import { createHash } from "node:crypto";
import { FsRetry, WIN_RENAME_CHMOD_POLICY, WIN_UNLINK_THROW_POLICY, fsyncDir as syncDirectory } from "../platform/fs-retry.mjs";
export { readFdBounded } from "../platform/ipc.mjs";
export { sleepSyncMs } from "../platform/fs-retry.mjs";
const retry = new FsRetry();
export class Refused extends Error {
}
export function text(error) {
    return error instanceof Error ? error.message : String(error);
}
export function sha256(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
}
export const READ_CHUNK_BYTES = 64 * 1024;
export function renameWithWinRetry(src, dst) {
    retry.rename(src, dst, WIN_RENAME_CHMOD_POLICY);
}
export function unlinkWithWinRetry(target) {
    retry.unlink(target, WIN_UNLINK_THROW_POLICY);
}
export function fsyncDir(dir) {
    syncDirectory(dir, { noFollow: false, ignoreCloseError: true });
}
