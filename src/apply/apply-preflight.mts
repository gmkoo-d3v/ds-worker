import { hasGitSegment, unsafeGitPathSegment } from "../platform/path-match.mts";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, readlinkSync, readSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fold, gitRaw, hasExactName, isFlagged, linkRisk, readBlobs, unreadable } from "../workspace/capture.mts";
import { IS_WIN32, openNoFollowSync } from "../platform/io.mts";
import { hasGitEntry } from "../workspace/isolated-copy.mts";
import { validateWorkerResultV2 } from "../outcome/outcome.mts";
import { Refused, sha256, READ_CHUNK_BYTES } from "./apply-common.mts";
import { readLifecycleDetailed } from "./apply-lifecycle.mts";
import { readRecord } from "./apply-record.mts";

export type Side = { mode: string; oid: string } | null;
export type Change = { path: string; before: Side; after: Side };
type Current = { kind: "none" } | { kind: "blocked" } | { kind: "other" } | { kind: "blob"; mode: string; oid: string };
export type Plan = { writes: Change[]; deletes: Change[]; blobs: Map<string, Buffer>; hash: (bytes: Buffer) => string; verifyPatch?: string };

const MODES = new Set(["100644", "100755", "120000"]);
const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const DIFF = ["diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color"];

function must(gitDir: string, args: string[], input?: string): Buffer {
  const r = gitRaw(gitDir, args, input === undefined ? {} : { input });
  if (r.status !== 0) throw new Refused(`git ${args[0]} failed in the run's private.git: ${r.stderr.trim()}`);
  return r.stdout;
}

function changes(gitDir: string, base: string, work: string): Change[] {
  const fields = must(gitDir, ["diff-tree", "-r", "-z", "--no-renames", base, work]).toString("utf8").split("\0");
  const out: Change[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const head = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [AMDT]$/.exec(fields[i] ?? "");
    const path = fields[i + 1] ?? "";
    if (head === null) throw new Refused("the run's trees could not be read");
    const side = (mode: string, oid: string): Side => (mode === "000000" ? null : { mode, oid });
    out.push({ path, before: side(head[1] ?? "", head[3] ?? ""), after: side(head[2] ?? "", head[4] ?? "") });
  }
  return out;
}

function unsafe(path: string): boolean {
  return path.split("/").some(unsafeGitPathSegment);
}

function insideGit(path: string): boolean {
  return hasGitSegment(path, { normalizeWin32: IS_WIN32 });
}

function readNoFollow(abs: string): Buffer {
  const fd = openNoFollowSync(abs, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    if (!fstatSync(fd).isFile()) throw new Refused(`${abs} is no longer a regular file`);
    const parts: Buffer[] = [];
    const chunk = Buffer.alloc(READ_CHUNK_BYTES);
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      parts.push(Buffer.from(chunk.subarray(0, n)));
    }
    return Buffer.concat(parts);
  } finally {
    closeSync(fd);
  }
}

function current(target: string, path: string, hash: (bytes: Buffer) => string, names: Map<string, Set<string>>): Current {
  const parts = path.split("/");
  let abs = target;
  for (const [i, part] of parts.entries()) {
    const parent = abs;
    abs = join(abs, part);
    const stat = lstatSync(abs, { throwIfNoEntry: false });
    if (stat === undefined) return { kind: "none" };
    if (!hasExactName(names, parent, part)) return { kind: "other" };
    if (i < parts.length - 1) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) return { kind: "blocked" };
    } else if (stat.isSymbolicLink()) {
      return { kind: "blob", mode: "120000", oid: hash(readlinkSync(abs, { encoding: "buffer" })) };
    } else if (stat.isFile()) {
      return { kind: "blob", mode: IS_WIN32 ? "100644" : (stat.mode & 0o100 ? "100755" : "100644"), oid: hash(readNoFollow(abs)) };
    }
  }
  return { kind: "other" };
}

function inNewRepository(target: string, path: string): boolean {
  const parts = path.split("/").slice(0, -1);
  let dir = target;
  for (const part of parts) {
    dir = join(dir, part);
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat === undefined || !stat.isDirectory()) return false;
    if (hasGitEntry(dir)) return true;
  }
  return false;
}

function readVerifiedCapture(run: string, allowVerifyDirty: boolean) {
  const record = readRecord(run, { promoteStaged: true, allowUnfinalizedDead: true });
  if (record.schema_version !== 2) {
    throw new Refused(`${run} uses legacy result schema (schema_version !== 2); re-run worker with v3/P1b to apply`);
  }
  for (const required of ["role", "execution", "verdict", "sweep_ok", "outcome", "verify", "verify_changes"] as const) {
    if (!Object.hasOwn(record, required)) {
      throw new Refused(`${run}/result.json is missing required v2 field '${required}'`);
    }
  }
  const lcRes = readLifecycleDetailed(run);
  if (lcRes.status === "read_error") {
    throw new Refused(`${run}/lifecycle.json could not be read: ${lcRes.error}`);
  }
  const lc = lcRes.status === "ok" ? lcRes.record : null;
  if (lc !== null && lc.state === "applied") {
    throw new Refused(`${run} was applied already (lifecycle.json state is 'applied')`);
  }
  if (lc === null || lc.state !== "finalized") {
    throw new Refused(`${run} lifecycle state is '${lc?.state ?? "missing/corrupt"}' (expected 'finalized'); it is not applied`);
  }
  if (record.role !== "worker") {
    throw new Refused(`${run} is not a worker run (role=${String(record.role ?? "")})`);
  }
  if (record.execution !== "completed") {
    throw new Refused(`the run ended with execution=${String(record.execution ?? "unknown")} (${typeof record.outcome === "string" ? record.outcome : "unknown"}); it is not applied`);
  }
  if (record.verdict !== "DONE") {
    throw new Refused(`the worker verdict is ${String(record.verdict ?? "null")} (only DONE can be applied); it is not applied`);
  }
  if (record.sweep_ok !== true) {
    throw new Refused("the run's process sweep did not confirm clean termination (sweep_ok !== true); it is not applied");
  }
  const verifyField = record.verify;
  const verifyChanges = record.verify_changes;
  let verifyPatch: string | undefined;
  if (verifyField === null) {
    if (verifyChanges !== null || record.outcome !== "CLEAN_RESULT") {
      throw new Refused(`inconsistent verify state for outcome=${String(record.outcome ?? "")}; it is not applied`);
    }
  } else if (typeof verifyField === "object" && !Array.isArray(verifyField)) {
    const vExit = (verifyField as { exit?: unknown }).exit;
    if (vExit !== 0) {
      throw new Refused(`--verify failed (exit=${String(vExit ?? "")}); it is not applied`);
    }
    if (verifyChanges === null || typeof verifyChanges !== "object" || Array.isArray(verifyChanges)) {
      throw new Refused("verify_changes is missing for a verified run; it is not applied");
    }
    const vc = verifyChanges as { state?: unknown; dirty?: unknown; diff_path?: unknown; error?: unknown };
    if (vc.state !== "ok") {
      throw new Refused(`verify_changes failed (${typeof vc.error === "string" ? vc.error : String(vc.state ?? "unknown")}); it is not applied`);
    }
    if (vc.dirty === false) {
      if (record.outcome !== "CLEAN_RESULT") {
        throw new Refused(`inconsistent outcome=${String(record.outcome ?? "")} with clean verify_changes; it is not applied`);
      }
    } else if (vc.dirty === true) {
      if (record.outcome !== "VERIFY_DIRTY") {
        throw new Refused(`inconsistent outcome=${String(record.outcome ?? "")} with dirty verify_changes; it is not applied`);
      }
      if (!allowVerifyDirty) {
        const diffHint = typeof vc.diff_path === "string" ? ` (see ${vc.diff_path})` : "";
        throw new Refused(`--verify modified the copy (VERIFY_DIRTY)${diffHint}; inspect verify.patch or pass --allow-verify-dirty to apply patch A only`);
      }
      verifyPatch = typeof vc.diff_path === "string" ? vc.diff_path : undefined;
    } else {
      throw new Refused("verify_changes.dirty is invalid; it is not applied");
    }
  } else {
    throw new Refused("result.json has malformed verify field; it is not applied");
  }

  const valid = validateWorkerResultV2(record);
  if (!valid.ok) {
    throw new Refused(`${run}/result.json is inconsistent: ${valid.reason}; it is not applied`);
  }

  const canonicalRun = realpathSync.native(run);
  const patchFile = join(canonicalRun, "change.patch");
  if (valid.record.patch !== patchFile) {
    throw new Refused(`${run}/result.json patch path does not match ${patchFile}; it is not applied`);
  }
  const patchStat = lstatSync(patchFile, { bigint: true, throwIfNoEntry: false });
  if (patchStat === undefined || !patchStat.isFile()) {
    throw new Refused(`${patchFile} is missing or not a regular file`);
  }
  if (record.verify !== null && typeof record.verify === "object" && !Array.isArray(record.verify)) {
    const verifyLog = join(canonicalRun, "worker.verify");
    if ((record.verify as { log?: unknown }).log !== verifyLog) {
      throw new Refused(`${run}/result.json verify.log does not match ${verifyLog}; it is not applied`);
    }
  }
  if (verifyPatch !== undefined) {
    const verifyPatchFile = join(canonicalRun, "verify.patch");
    if (verifyPatch !== verifyPatchFile) {
      throw new Refused(`${run}/result.json verify_changes.diff_path does not match ${verifyPatchFile}; it is not applied`);
    }
    const vpStat = lstatSync(verifyPatchFile, { bigint: true, throwIfNoEntry: false });
    if (vpStat === undefined || !vpStat.isFile()) {
      throw new Refused(`${verifyPatchFile} is missing or not a regular file`);
    }
    if (vpStat.dev === patchStat.dev && vpStat.ino === patchStat.ino) {
      throw new Refused(`${run}/result.json verify_changes.diff_path aliases change.patch; it is not applied`);
    }
  }

  const { patch_sha256: recorded, base_tree: base, work_tree: work, changed_files: listed } = record;
  if (typeof recorded !== "string" || typeof base !== "string" || typeof work !== "string" || !OID.test(base) || !OID.test(work) || !Array.isArray(listed)) {
    throw new Refused(`${run} is not complete: its capture failed or was not recorded`);
  }
  for (const name of ["base", "work"]) {
    if (!lstatSync(join(run, name), { throwIfNoEntry: false })?.isDirectory()) throw new Refused(`${run} was applied already, or is not complete: ${name}/ is missing`);
  }
  if (sha256(readNoFollow(patchFile)) !== recorded) {
    throw new Refused(`${patchFile} does not match the sha256 recorded for the run`);
  }
  const gitDir = join(run, "private.git");
  if (sha256(must(gitDir, [...DIFF, base, work])) !== recorded) throw new Refused("the run's private.git does not hold the patch it recorded (sha256 differs)");
  const all = changes(gitDir, base, work);
  const paths = all.map((change) => change.path);
  if (JSON.stringify([...paths].sort()) !== JSON.stringify([...listed].sort())) throw new Refused("the run's changed_files do not match its patch");
  return { gitDir, base, work, all, paths, verifyPatch };
}

export function preflight(run: string, target: string, allowFlagged: boolean, allowVerifyDirty: boolean): Plan {
  const { gitDir, base, work, all, paths, verifyPatch } = readVerifiedCapture(run, allowVerifyDirty);
  const targetStat = lstatSync(target, { throwIfNoEntry: false });
  if (!targetStat?.isDirectory() || realpathSync.native(target) !== resolve(target)) throw new Refused(`${target}, the folder the run copied, is no longer a folder at that path`);

  const refuse = (what: string, found: string[]): void => {
    if (found.length > 0) throw new Refused(`${what}: ${found.join(", ")}`);
  };
  refuse("unsafe paths are never applied", paths.filter(unsafe));
  refuse("paths in .git are never applied", paths.filter(insideGit));
  refuse("not a file or a link", all.filter((c) => [c.before, c.after].some((side) => side !== null && (!MODES.has(side.mode) || !OID.test(side.oid)))).map((c) => c.path));
  const prefixes = (path: string): string[] => path.split("/").slice(0, -1).map((_, i, parts) => fold(parts.slice(0, i + 1).join("/")));
  const files = new Set(paths.map(fold));
  const folders = new Set(paths.flatMap(prefixes));
  const swapped = all.filter((c) => c.after !== null && (folders.has(fold(c.path)) || prefixes(c.path).some((prefix) => files.has(prefix))));
  refuse("a file and a folder swap places, apply these by hand", swapped.map((c) => c.path));
  const folded = new Map<string, string[]>();
  for (const path of paths) folded.set(fold(path), [...(folded.get(fold(path)) ?? []), path]);
  const dirSpellings = new Map<string, Set<string>>();
  for (const path of paths) {
    const parts = path.split("/").slice(0, -1);
    for (let i = 0; i < parts.length; i += 1) {
      const rawPrefix = parts.slice(0, i + 1).join("/");
      const key = fold(rawPrefix);
      const set = dirSpellings.get(key) ?? new Set<string>();
      set.add(rawPrefix);
      dirSpellings.set(key, set);
    }
  }
  const dirCollisions = [...dirSpellings.values()].filter((same) => same.size > 1).flatMap((same) => [...same]);
  refuse("names that differ only in case or Unicode form, apply these by hand", [
    ...[...folded.values()].filter((same) => same.length > 1).flat(),
    ...dirCollisions,
  ]);

  const format = must(gitDir, ["rev-parse", "--show-object-format"]).toString("utf8").trim() === "sha256" ? "sha256" : "sha1";
  const hash = (bytes: Buffer): string => createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  const changed: string[] = [];
  const blocked: string[] = [];
  const names = new Map<string, Set<string>>();
  for (const change of all) {
    const now = current(target, change.path, hash, names);
    if (now.kind === "blocked") blocked.push(change.path);
    else if (change.before === null ? now.kind !== "none" : now.kind !== "blob" || now.mode !== change.before.mode || now.oid !== change.before.oid) changed.push(change.path);
  }
  refuse("a folder on the way is now a link or a file", blocked);
  refuse("now inside a repository of its own", paths.filter((path) => inNewRepository(target, path)));
  refuse("changed since the run", changed);

  const writes = all.filter((change) => change.after !== null);
  const blobs = readBlobs(gitDir, writes.map((change) => change.after?.oid ?? ""), hash);
  const links = writes.filter((c) => c.after?.mode === "120000").map((c) => [c.path, blobs.get(c.after?.oid ?? "") ?? Buffer.alloc(0)] as const);
  refuse("links with an empty target or a NUL byte", links.filter(([, bytes]) => bytes.length === 0 || bytes.includes(0)).map(([path]) => path));
  const linkRisks = new Map(links.map(([path, bytes]) => [path, linkRisk(path, bytes)] as const));
  refuse("links targeting .git are never applied", [...linkRisks].filter(([, risk]) => risk === "refuse").map(([path]) => path));
  const hidden = new Set(unreadable(gitDir, base, work, new Map(writes.map((c) => [c.path, blobs.get(c.after?.oid ?? "") ?? Buffer.alloc(0)] as const))));
  if (!allowFlagged) refuse("flagged paths, applied only with --allow-flagged", paths.filter((path) => isFlagged(path) || hidden.has(path) || (linkRisks.get(path) ?? "ok") !== "ok"));
  return { writes, deletes: all.filter((change) => change.after === null), blobs, hash, verifyPatch };
}
