import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { isBuiltin } from "node:module";
import { trustedRunnerFiles } from "../../src/hands/hands-env.mts";
import {
  MAX_GREP_FILE_BYTES,
  MAX_GREP_LINE_CHARS,
  MAX_GREP_MATCH_BYTES,
  MAX_TOOL_OUTPUT_BYTES,
  executeFileTool,
  getToolDefinitions,
  globToRegex,
  isProjectSecretPath,
  resolveContainedPath,
  splitFileLines,
  truncateUtf8,
  validateToolCallArgs,
  walkFiles,
} from "../../src/tools/tools.mts";

test("tool definitions and role validation enforce 0/4/7 tool split", () => {
  assert.equal(getToolDefinitions("critic").length, 0);
  assert.equal(getToolDefinitions("direct").length, 0);
  assert.deepEqual(getToolDefinitions("explorer").map((t) => t.function.name), ["read", "grep", "glob", "list"]);
  assert.deepEqual(getToolDefinitions("reviewer").map((t) => t.function.name), ["read", "grep", "glob", "list"]);
  assert.deepEqual(getToolDefinitions("worker").map((t) => t.function.name), ["read", "grep", "glob", "list", "edit", "write", "bash"]);

  assert.equal(validateToolCallArgs("explorer", "edit", { path: "a", oldText: "x", newText: "y" }).ok, false);
  assert.equal(validateToolCallArgs("explorer", "bash", { command: "ls" }).ok, false);
  assert.equal(validateToolCallArgs("critic", "read", { path: "a" }).ok, false);
  assert.equal(validateToolCallArgs("worker", "edit", { path: "a", oldText: "", newText: "y" }).ok, false);
  assert.equal(validateToolCallArgs("worker", "read", { path: "a", offset: 1, limit: 10 }).ok, true);
});

test("truncateUtf8 never splits multibyte UTF-8 codepoints", () => {
  const repeated = "한글🚀".repeat(5000);
  const out = truncateUtf8(repeated, MAX_TOOL_OUTPUT_BYTES);
  const buf = Buffer.from(out, "utf8");
  assert.ok(buf.length <= MAX_TOOL_OUTPUT_BYTES);
  assert.equal(out.includes("\ufffd"), false);
  assert.ok(out.includes("truncated"));
});

test("file tools enforce containment, .git block, symlink refusal, nlink>1 reader refusal, overlapping edit, and atomic write", { skip: process.platform === "win32" }, () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-tools-")));
  const work = join(root, "work");
  const outside = join(root, "outside");
  mkdirSync(join(work, ".git"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  const secretFile = join(outside, "secret.txt");
  writeFileSync(secretFile, "OUTSIDE_SECRET\n");
  writeFileSync(join(work, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(work, "a.txt"), "line1\nline2\nline3\n");
  writeFileSync(join(work, "overlap.txt"), "aaa\n");
  writeFileSync(join(work, "crlf.txt"), "\ufeffone\r\ntwo\r\n");
  chmodSync(join(work, "crlf.txt"), 0o755);
  writeFileSync(join(work, "bin.dat"), Buffer.from([0x61, 0x00, 0x62]));
  symlinkSync(secretFile, join(work, "sym.txt"));

  const hlTarget = join(work, "hl1.txt");
  writeFileSync(hlTarget, "shared-data\n");
  linkSync(hlTarget, join(work, "hl2.txt"));

  try {
    const readerCtx = { role: "explorer" as const, rootDir: work, cwd: work, rejectHardlinks: true };
    const workerCtx = { role: "worker" as const, rootDir: work, cwd: work, rejectHardlinks: false };

    // read paging
    const r1 = executeFileTool(readerCtx, "read", { path: "a.txt", offset: 2, limit: 1 });
    assert.equal(r1.ok, true);
    assert.ok(r1.output.includes("2: line2"));
    assert.ok(!r1.output.includes("line3"));

    // security refusals
    assert.equal(executeFileTool(readerCtx, "read", { path: "../outside/secret.txt" }).ok, false);
    assert.equal(executeFileTool(readerCtx, "read", { path: "sym.txt" }).ok, false);
    assert.equal(executeFileTool(readerCtx, "read", { path: ".git/HEAD" }).ok, false);
    assert.equal(executeFileTool(readerCtx, "read", { path: ".Git/HEAD" }).ok, false);
    assert.equal(executeFileTool(readerCtx, "read", { path: "bin.dat" }).ok, false);
    assert.equal(executeFileTool(readerCtx, "read", { path: "hl1.txt" }).ok, false);

    // grep skips symlinks, .git, binary, and hardlinks in reader mode
    const g = executeFileTool(readerCtx, "grep", { pattern: "OUTSIDE_SECRET" });
    assert.equal(g.ok, true);
    assert.equal(g.output, "(no matches)");
    const g2 = executeFileTool(readerCtx, "grep", { pattern: "shared-data" });
    assert.equal(g2.output, "(no matches)");

    // glob & list
    const gl = executeFileTool(readerCtx, "glob", { pattern: "*.txt" });
    assert.equal(gl.ok, true);
    assert.ok(gl.output.includes("a.txt"));
    assert.ok(!gl.output.includes("sym.txt"));
    assert.ok(!gl.output.includes(".git"));

    const ls = executeFileTool(readerCtx, "list", { depth: 2 });
    assert.equal(ls.ok, true);
    assert.ok(ls.output.includes("[hidden]"));
    assert.ok(ls.output.includes("[symlink]"));

    // edit rejects overlapping ambiguous match ("aa" appears twice in "aaa")
    const badEdit = executeFileTool(workerCtx, "edit", { path: "overlap.txt", oldText: "aa", newText: "bb" });
    assert.equal(badEdit.ok, false);
    assert.match(badEdit.output, /matched 2 times/);

    // edit preserves BOM, CRLF, and executable mode
    const okEdit = executeFileTool(workerCtx, "edit", { path: "crlf.txt", oldText: "two", newText: "TWO\nTHREE" });
    assert.equal(okEdit.ok, true);
    const editedBytes = readFileSync(join(work, "crlf.txt"));
    assert.equal(editedBytes[0], 0xef);
    assert.ok(editedBytes.toString("utf8").includes("one\r\nTWO\r\nTHREE\r\n"));

    // write creates parent dirs atomically and preserves other hardlink bytes (no O_TRUNC)
    const wNew = executeFileTool(workerCtx, "write", { path: "nested/dir/new.txt", content: "hello\n" });
    assert.equal(wNew.ok, true);
    assert.equal(readFileSync(join(work, "nested/dir/new.txt"), "utf8"), "hello\n");

    const wHl = executeFileTool(workerCtx, "write", { path: "hl1.txt", content: "replaced\n" });
    assert.equal(wHl.ok, true);
    assert.equal(readFileSync(join(work, "hl1.txt"), "utf8"), "replaced\n");
    assert.equal(readFileSync(join(work, "hl2.txt"), "utf8"), "shared-data\n");

    // write refuses symlink target
    const wSym = executeFileTool(workerCtx, "write", { path: "sym.txt", content: "pwn" });
    assert.equal(wSym.ok, false);
    assert.equal(readFileSync(secretFile, "utf8"), "OUTSIDE_SECRET\n");
    assert.equal(existsSync(join(outside, "pwn")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveContainedPath and file tools work with symlinked root/cwd (e.g. macOS /tmp) and case variants", { skip: process.platform === "win32" }, () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-tools-symroot-")));
  const realWs = join(root, "real-ws");
  const linkWs = join(root, "link-ws");
  const outside = join(root, "outside");
  mkdirSync(join(realWs, "sub"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(realWs, "a.txt"), "alpha-line\n");
  writeFileSync(join(realWs, "sub", "b.txt"), "beta-line\n");
  writeFileSync(join(outside, "secret.txt"), "NOPE\n");
  symlinkSync(join(outside, "secret.txt"), join(realWs, "inner-sym.txt"));
  symlinkSync(realWs, linkWs);

  try {
    const resRel = resolveContainedPath(linkWs, linkWs, "a.txt");
    assert.equal(resRel.rel, "a.txt");
    assert.equal(resRel.abs, join(realWs, "a.txt"));

    const resSub = resolveContainedPath(linkWs, join(linkWs, "sub"), "b.txt");
    assert.equal(resSub.rel, "sub/b.txt");
    assert.equal(resSub.abs, join(realWs, "sub", "b.txt"));

    const resAbsAlias = resolveContainedPath(linkWs, linkWs, join(linkWs, "a.txt"));
    assert.equal(resAbsAlias.rel, "a.txt");
    assert.equal(resAbsAlias.abs, join(realWs, "a.txt"));

    const ctx = { role: "explorer" as const, rootDir: linkWs, cwd: linkWs, rejectHardlinks: true };
    const r = executeFileTool(ctx, "read", { path: "a.txt" });
    assert.equal(r.ok, true, r.output);
    assert.ok(r.output.includes("alpha-line"));

    const g = executeFileTool(ctx, "grep", { pattern: "beta-line" });
    assert.equal(g.ok, true, g.output);
    assert.ok(g.output.includes("sub/b.txt:1: beta-line"));

    const gl = executeFileTool(ctx, "glob", { pattern: "**/*.txt" });
    assert.equal(gl.ok, true, gl.output);
    assert.ok(gl.output.includes("a.txt"));
    assert.ok(gl.output.includes("sub/b.txt"));

    const ls = executeFileTool(ctx, "list", { depth: 2 });
    assert.equal(ls.ok, true, ls.output);
    assert.ok(ls.output.includes("a.txt"));
    assert.ok(ls.output.includes("sub/"));

    // Inner symlinks and escapes are still refused
    assert.equal(executeFileTool(ctx, "read", { path: "inner-sym.txt" }).ok, false);
    assert.equal(executeFileTool(ctx, "read", { path: "../outside/secret.txt" }).ok, false);

    // Direct /tmp/... symlink test on macOS
    if (process.platform === "darwin" && existsSync("/tmp") && realpathSync.native("/tmp") === "/private/tmp") {
      const tmpDir = mkdtempSync("/tmp/ds-tools-mac-");
      try {
        writeFileSync(join(tmpDir, "hello.txt"), "from-mac-tmp\n");
        const macCtx = { role: "explorer" as const, rootDir: tmpDir, cwd: tmpDir, rejectHardlinks: true };
        assert.equal(executeFileTool(macCtx, "read", { path: "hello.txt" }).ok, true);
        assert.equal(executeFileTool(macCtx, "grep", { pattern: "from-mac-tmp" }).output.includes("hello.txt:1"), true);
        assert.equal(executeFileTool(macCtx, "glob", { pattern: "*.txt" }).output.includes("hello.txt"), true);
        assert.equal(executeFileTool(macCtx, "list", {}).output.includes("hello.txt"), true);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function checkHandsImports(inject?: { file: string; source: string }): void {
  const allowed = new Set(trustedRunnerFiles("hands-runner"));
  const entry = [...allowed].find(file => basename(file) === "hands-runner.mjs");
  assert.ok(entry);
  // Pass paths instead of piping all module bodies through a synchronous child stdin.
  const parsed = execFileSync(process.execPath, ["--experimental-vm-modules", "--no-warnings", "-e", `
    const { SourceTextModule } = require("node:vm");
    const { files, inject } = JSON.parse(process.argv[1]);
    const sources = files.map(file => require("node:fs").readFileSync(file, "utf8")
      + (inject?.file === require("node:path").basename(file) ? inject.source : ""));
    process.stdout.write(JSON.stringify(sources.map(source => new SourceTextModule(source).dependencySpecifiers)));
  `, JSON.stringify({ files: [...allowed], inject })], { encoding: "utf8" });
  const imports: string[][] = JSON.parse(parsed);
  const graph = new Map([...allowed].map((file, index) => [file, imports[index]!]));
  const reached = new Set([entry]);
  for (const file of reached) {
    for (const specifier of graph.get(file)!) {
      if (isBuiltin(specifier)) continue;
      const target = resolve(dirname(file), specifier);
      assert.doesNotMatch(relative(dirname(entry), target), /^config[\\/]/i, file + " imports config via " + specifier);
      assert.ok(allowed.has(target), file + " imports untrusted " + specifier);
      reached.add(target);
    }
  }
}

test("hands-runner static imports stay within its trusted files", () => {
  checkHandsImports();
  assert.throws(() => checkHandsImports({ file: "tools-paths.mjs", source: '\nimport "../config/config.mjs";' }), /imports config/);
  assert.throws(() => checkHandsImports({ file: "io.mjs", source: '\nexport * from "../config/config-paths.mjs";' }), /imports config/);
});

test("Astra #8: splitFileLines, read, and grep do not synthesize a phantom trailing blank line", () => {
  assert.deepEqual(splitFileLines(""), []);
  assert.deepEqual(splitFileLines("\n"), [""]);
  assert.deepEqual(splitFileLines("\r\n"), [""]);
  assert.deepEqual(splitFileLines("a"), ["a"]);
  assert.deepEqual(splitFileLines("a\n"), ["a"]);
  assert.deepEqual(splitFileLines("a\r\n"), ["a"]);
  assert.deepEqual(splitFileLines("a\n\n"), ["a", ""]);
  assert.deepEqual(splitFileLines("a\r\n\r\n"), ["a", ""]);
  assert.deepEqual(splitFileLines("a\nb"), ["a", "b"]);
  assert.deepEqual(splitFileLines("a\r\nb"), ["a", "b"]);
  assert.deepEqual(splitFileLines("foo\rbar\n"), ["foo\rbar"]);

  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-tools-lines-")));
  try {
    const fourteenLines = Array.from({ length: 14 }, (_, i) => `line-${i + 1}`).join("\n") + "\n";
    writeFileSync(join(root, "fourteen.txt"), fourteenLines);
    writeFileSync(join(root, "trailing-blank.txt"), "alpha\n\n");
    writeFileSync(join(root, "empty.txt"), "");
    writeFileSync(join(root, "crlf-blank.txt"), "one\r\n\r\n");

    const ctx = { role: "explorer" as const, rootDir: root, cwd: root, rejectHardlinks: true };

    // 14-line file ending in \n has exactly 14 lines (no phantom line 15)
    const rAll = executeFileTool(ctx, "read", { path: "fourteen.txt", offset: 1, limit: 100 });
    assert.equal(rAll.ok, true);
    assert.ok(rAll.output.startsWith("[lines 1-14 of 14]\n"));
    assert.equal(rAll.output.includes("15:"), false);

    const r15 = executeFileTool(ctx, "read", { path: "fourteen.txt", offset: 15, limit: 1 });
    assert.equal(r15.ok, true);
    assert.equal(r15.output, "(EOF; total 14 lines)");

    const gEmpty = executeFileTool(ctx, "grep", { path: "fourteen.txt", regex: true, pattern: "^$" });
    assert.equal(gEmpty.ok, true);
    assert.equal(gEmpty.output, "(no matches)");

    // Real trailing blank line ("alpha\n\n") has 2 lines, and ^$ matches line 2 only
    const rBlank = executeFileTool(ctx, "read", { path: "trailing-blank.txt", offset: 1, limit: 10 });
    assert.equal(rBlank.ok, true);
    assert.equal(rBlank.output, "[lines 1-2 of 2]\n1: alpha\n2: ");

    const gBlank = executeFileTool(ctx, "grep", { path: "trailing-blank.txt", regex: true, pattern: "^$" });
    assert.equal(gBlank.ok, true);
    assert.equal(gBlank.output, "trailing-blank.txt:2: ");

    const gCrlfBlank = executeFileTool(ctx, "grep", { path: "crlf-blank.txt", regex: true, pattern: "^$" });
    assert.equal(gCrlfBlank.ok, true);
    assert.equal(gCrlfBlank.output, "crlf-blank.txt:2: ");

    // Empty file has 0 lines
    const rEmptyFile = executeFileTool(ctx, "read", { path: "empty.txt", offset: 1, limit: 10 });
    assert.equal(rEmptyFile.ok, true);
    assert.equal(rEmptyFile.output, "(EOF; total 0 lines)");

    const gEmptyFile = executeFileTool(ctx, "grep", { path: "empty.txt", regex: true, pattern: "^$" });
    assert.equal(gEmptyFile.ok, true);
    assert.equal(gEmptyFile.output, "(no matches)");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Astra #6: walkFiles, grep, and glob report truncation accurately even with 0 matches and never false-positive at exact limit", { skip: process.platform === "win32" }, () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-tools-trunc-")));
  try {
    mkdirSync(join(root, ".git"), { recursive: true });
    writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(root, "f1.ts"), "common-hit\n");
    writeFileSync(join(root, "f2.ts"), "plain\n");
    writeFileSync(join(root, "f3.ts"), "plain\n");
    writeFileSync(join(root, "f4.ts"), "plain\n");
    writeFileSync(join(root, "f5.ts"), "plain\n");
    symlinkSync(join(root, "f1.ts"), join(root, "sym-link.ts"));

    // Exact limit (5 files + .git + symlink): NOT truncated
    const exactWalk = walkFiles(root, root, 5, 100);
    assert.equal(exactWalk.files.length, 5);
    assert.equal(exactWalk.truncated, false);
    assert.equal(exactWalk.limit, 5);

    const exactCtx = { role: "explorer" as const, rootDir: root, cwd: root, rejectHardlinks: true, maxGrepFiles: 5, maxGlobFiles: 5 };
    const grepExact = executeFileTool(exactCtx, "grep", { pattern: "never-present" });
    assert.equal(grepExact.ok, true);
    assert.equal(grepExact.output, "(no matches)");
    const globExact = executeFileTool(exactCtx, "glob", { pattern: "f5.ts" });
    assert.equal(globExact.ok, true);
    assert.equal(globExact.output, "f5.ts");

    // Add 6th file sorted last: now 6 files > limit 5 -> truncated === true
    writeFileSync(join(root, "z.ts"), "ONLY_IN_LAST_FILE\n");

    const overWalk = walkFiles(root, root, 5, 100);
    assert.equal(overWalk.files.length, 5);
    assert.equal(overWalk.truncated, true);
    assert.equal(overWalk.limit, 5);

    // grep truncated with 0 matches must clearly warn instead of plain "(no matches)"
    const grepZero = executeFileTool(exactCtx, "grep", { pattern: "ONLY_IN_LAST_FILE" });
    assert.equal(grepZero.ok, true);
    assert.match(grepZero.output, /^no matches \(search truncated at 5 files;/);

    // grep truncated with partial matches must include matches AND truncation warning
    const grepPartial = executeFileTool(exactCtx, "grep", { pattern: "common-hit" });
    assert.equal(grepPartial.ok, true);
    assert.ok(grepPartial.output.includes("f1.ts:1: common-hit"));
    assert.ok(grepPartial.output.includes("[search truncated at 5 files;"));

    // glob truncated with 0 matches must clearly warn instead of plain "(no files matched)"
    const globZero = executeFileTool(exactCtx, "glob", { pattern: "z.ts" });
    assert.equal(globZero.ok, true);
    assert.match(globZero.output, /^no files matched \(search truncated at 5 files;/);

    // glob truncated with partial matches must include matches AND truncation warning
    const globPartial = executeFileTool(exactCtx, "glob", { pattern: "*.ts" });
    assert.equal(globPartial.ok, true);
    assert.ok(globPartial.output.includes("f1.ts"));
    assert.ok(!globPartial.output.includes("z.ts"));
    assert.ok(globPartial.output.includes("[search truncated at 5 files;"));

    // Exact 6-file limit control finds z.ts with no truncation notice
    const sixCtx = { role: "explorer" as const, rootDir: root, cwd: root, rejectHardlinks: true, maxGrepFiles: 6, maxGlobFiles: 6 };
    const grepSix = executeFileTool(sixCtx, "grep", { pattern: "ONLY_IN_LAST_FILE" });
    assert.equal(grepSix.output, "z.ts:1: ONLY_IN_LAST_FILE");
    const globSix = executeFileTool(sixCtx, "glob", { pattern: "z.ts" });
    assert.equal(globSix.output, "z.ts");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Astra #6: default grep 5000-file walk limit does not false-positive at 5000 and warns at 5001", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-tools-5000-")));
  try {
    for (let i = 0; i < 5000; i += 1) {
      const name = `f${String(i).padStart(4, "0")}.txt`;
      writeFileSync(join(root, name), "");
    }
    const ctx = { role: "explorer" as const, rootDir: root, cwd: root, rejectHardlinks: true };

    const atLimit = executeFileTool(ctx, "grep", { pattern: "ONLY_IN_Z" });
    assert.equal(atLimit.ok, true);
    assert.equal(atLimit.output, "(no matches)");

    writeFileSync(join(root, "z.ts"), "ONLY_IN_Z\n");
    const overLimit = executeFileTool(ctx, "grep", { pattern: "ONLY_IN_Z" });
    assert.equal(overLimit.ok, true);
    assert.match(overLimit.output, /no matches \(search truncated at 5000 files;/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Astra #9: list returns ok:false for regular files, missing paths, and unreadable root dirs, while keeping empty-dir ok:true", { skip: process.platform === "win32" }, () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-tools-list-")));
  const emptyDir = join(root, "empty-dir");
  const unreadableDir = join(root, "unreadable-dir");
  const parentWithUnreadable = join(root, "parent");
  const unreadableChild = join(parentWithUnreadable, "locked-child");
  try {
    writeFileSync(join(root, "package.json"), '{"name":"fixture"}\n');
    mkdirSync(emptyDir, { recursive: true });
    mkdirSync(unreadableDir, { recursive: true });
    mkdirSync(unreadableChild, { recursive: true });
    writeFileSync(join(parentWithUnreadable, "visible.txt"), "hi\n");

    const ctx = { role: "explorer" as const, rootDir: root, cwd: root, rejectHardlinks: true };

    // Regular file -> ok: false (never "(empty directory)")
    const listFile = executeFileTool(ctx, "list", { path: "package.json" });
    assert.equal(listFile.ok, false);
    assert.match(listFile.output, /not a directory/i);

    // Non-existent path -> ok: false
    const listMissing = executeFileTool(ctx, "list", { path: "does-not-exist" });
    assert.equal(listMissing.ok, false);

    // Truly empty directory -> ok: true, "(empty directory)"
    const listEmpty = executeFileTool(ctx, "list", { path: "empty-dir" });
    assert.equal(listEmpty.ok, true);
    assert.equal(listEmpty.output, "(empty directory)");

    // Unreadable root directory -> ok: false; unreadable nested subdir -> graceful ok: true
    if (process.getuid?.() !== 0) {
      chmodSync(unreadableDir, 0o000);
      chmodSync(unreadableChild, 0o000);
      const listDenied = executeFileTool(ctx, "list", { path: "unreadable-dir" });
      assert.equal(listDenied.ok, false);
      assert.match(listDenied.output, /cannot list directory/i);

      const listNested = executeFileTool(ctx, "list", { path: "parent", depth: 2 });
      assert.equal(listNested.ok, true);
      assert.ok(listNested.output.includes("parent/visible.txt"));
      assert.ok(listNested.output.includes("parent/locked-child/"));
    }
  } finally {
    try { chmodSync(unreadableDir, 0o700); } catch {}
    try { chmodSync(unreadableChild, 0o700); } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

test("Qwen B1 / Kimi F2 / F3 / Astra #18: grep caps line length, byte budget, deadline, and reports single-file errors & dir skips", { skip: process.platform === "win32" }, () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-tools-grep-hardening-")));
  const lockedFile = join(root, "locked.txt");
  try {
    const ctx = { role: "explorer" as const, rootDir: root, cwd: root, rejectHardlinks: true };

    // 1. Per-line length cap (MAX_GREP_LINE_CHARS = 8192) notes truncation cleanly
    const longPrefixHit = `NEEDLE_START_${"x".repeat(MAX_GREP_LINE_CHARS + 2000)}\n`;
    const longTailOnly = `${"y".repeat(MAX_GREP_LINE_CHARS + 500)}NEEDLE_LATE\n`;
    writeFileSync(join(root, "long-hit.txt"), longPrefixHit);
    writeFileSync(join(root, "long-tail.txt"), longTailOnly);

    const gLongHit = executeFileTool(ctx, "grep", { path: "long-hit.txt", pattern: "NEEDLE_START" });
    assert.equal(gLongHit.ok, true);
    assert.ok(gLongHit.output.includes("NEEDLE_START"));
    assert.ok(gLongHit.output.includes("...[line truncated]"));
    assert.ok(gLongHit.output.includes(`long line(s) truncated at ${MAX_GREP_LINE_CHARS} chars`));
    assert.ok(Buffer.byteLength(gLongHit.output, "utf8") <= MAX_TOOL_OUTPUT_BYTES);

    const gLongTail = executeFileTool(ctx, "grep", { path: "long-tail.txt", pattern: "NEEDLE_LATE" });
    assert.equal(gLongTail.ok, true);
    assert.match(gLongTail.output, /^no matches \(1 long line\(s\) truncated at 8192 chars\)$/);

    // 2. Kimi F2: match byte budget (MAX_GREP_MATCH_BYTES = 128 KiB) stops early on big matching lines
    const bigDir = join(root, "byte-budget");
    mkdirSync(bigDir, { recursive: true });
    const line6k = `function f_${"a".repeat(6000)}\n`;
    for (let i = 0; i < 40; i += 1) {
      writeFileSync(join(bigDir, `m${String(i).padStart(2, "0")}.js`), line6k);
    }
    const gBudget = executeFileTool(ctx, "grep", { path: "byte-budget", pattern: "function" });
    assert.equal(gBudget.ok, true);
    assert.ok(Buffer.byteLength(gBudget.output, "utf8") <= MAX_TOOL_OUTPUT_BYTES);
    assert.ok(gBudget.output.includes(`${Math.floor(MAX_GREP_MATCH_BYTES / 1024)} KiB match byte budget`));

    // 3. Periodic deadline check inside large multi-line file
    const manyLines = Array.from({ length: 1024 }, (_, i) => `row-${i}`).join("\n") + "\n";
    writeFileSync(join(root, "many.txt"), manyLines);
    const gDeadline = executeFileTool({ ...ctx, maxGrepMs: 0 }, "grep", { path: "many.txt", pattern: "row-999" });
    assert.equal(gDeadline.ok, true);
    assert.match(gDeadline.output, /grep stopped at cap:/);

    // 4. Astra #18: explicit single-file > 2 MiB returns ok:false (control at <= 2 MiB succeeds)
    const oversizeDir = join(root, "oversize-check");
    mkdirSync(oversizeDir, { recursive: true });
    writeFileSync(join(oversizeDir, "big.txt"), `target\n${"a".repeat(MAX_GREP_FILE_BYTES)}`);
    writeFileSync(join(oversizeDir, "just-ok.txt"), `target\n${"a".repeat(MAX_GREP_FILE_BYTES - 7)}`);
    writeFileSync(join(oversizeDir, "small.txt"), "other-match\n");
    writeFileSync(join(oversizeDir, "bin.dat"), Buffer.from([0x74, 0x00, 0x61]));

    const gSingleBig = executeFileTool(ctx, "grep", { path: "oversize-check/big.txt", pattern: "target" });
    assert.equal(gSingleBig.ok, false);
    assert.match(gSingleBig.output, /exceeds .* bytes limit/i);

    const gSingleOk = executeFileTool(ctx, "grep", { path: "oversize-check/just-ok.txt", pattern: "target" });
    assert.equal(gSingleOk.ok, true);
    assert.ok(gSingleOk.output.startsWith("oversize-check/just-ok.txt:1: target"));
    assert.ok(gSingleOk.output.includes(`1 long line(s) truncated at ${MAX_GREP_LINE_CHARS} chars`));

    // Multi-line <= 2 MiB file with normal lines has exact clean output (no truncation notice)
    const multiLineChunk = `${"b".repeat(1000)}\n`;
    const multiLineBody = `target\n${multiLineChunk.repeat(Math.floor((MAX_GREP_FILE_BYTES - 7) / multiLineChunk.length))}`;
    writeFileSync(join(oversizeDir, "just-ok-multiline.txt"), multiLineBody);
    const gSingleMulti = executeFileTool(ctx, "grep", { path: "oversize-check/just-ok-multiline.txt", pattern: "target" });
    assert.equal(gSingleMulti.ok, true);
    assert.equal(gSingleMulti.output, "oversize-check/just-ok-multiline.txt:1: target");

    const gSingleBin = executeFileTool(ctx, "grep", { path: "oversize-check/bin.dat", pattern: "a" });
    assert.equal(gSingleBin.ok, false);
    assert.match(gSingleBin.output, /binary file refused/i);

    // Directory grep with oversize file makes incompleteness explicit (both 0-match and >0-match cases)
    const gDirZero = executeFileTool(ctx, "grep", { path: "oversize-check", pattern: "never-found" });
    assert.equal(gDirZero.ok, true);
    assert.ok(gDirZero.output.includes("skipped 1 oversize file(s)"));

    const gDirHit = executeFileTool(ctx, "grep", { path: "oversize-check", pattern: "other-match" });
    assert.equal(gDirHit.ok, true);
    assert.ok(gDirHit.output.includes("oversize-check/small.txt:1: other-match"));
    assert.ok(gDirHit.output.includes("skipped 1 oversize file(s)"));

    // Unreadable file: single-file error + directory skipped notice (non-root)
    if (process.getuid?.() !== 0) {
      const unreadDir = join(root, "unread-check");
      mkdirSync(unreadDir, { recursive: true });
      const lockedInDir = join(unreadDir, "secret.txt");
      writeFileSync(lockedInDir, "hidden\n");
      chmodSync(lockedInDir, 0o000);
      writeFileSync(lockedFile, "hidden\n");
      chmodSync(lockedFile, 0o000);
      try {
        const gSingleUnread = executeFileTool(ctx, "grep", { path: "locked.txt", pattern: "hidden" });
        assert.equal(gSingleUnread.ok, false);
        assert.match(gSingleUnread.output, /^error:/);

        const gDirUnread = executeFileTool(ctx, "grep", { path: "unread-check", pattern: "hidden" });
        assert.equal(gDirUnread.ok, true);
        assert.ok(gDirUnread.output.includes("skipped 1 unreadable file(s)"));
      } finally {
        try { chmodSync(lockedInDir, 0o600); } catch {}
      }
    }
  } finally {
    try { chmodSync(lockedFile, 0o600); } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

test("Qwen B1: glob collapses consecutive ** to avoid backtracking and enforces wall-clock deadline", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-tools-glob-hardening-")));
  try {
    // 1. Consecutive ** collapse in globToRegex prevents exponential backtracking
    const collapsed = globToRegex("**/**/**/**/**/**/**/**/x");
    const deepNonMatch = `${"a/".repeat(40)}y`;
    const t0 = performance.now();
    assert.equal(collapsed.test(deepNonMatch), false);
    assert.equal(collapsed.test("a/b/c/x"), true);
    assert.equal(collapsed.test("x"), true);
    assert.ok(performance.now() - t0 < 200, "collapsed ** regex must complete in linear time");

    const trailingStars = globToRegex("a/**/**/**");
    assert.equal(trailingStars.test("a/b/c"), true);
    assert.equal(trailingStars.test("b/c"), false);

    // 2. execGlob with repeated ** finds matches cleanly and respects maxGlobMs deadline
    mkdirSync(join(root, "a", "b", "c"), { recursive: true });
    writeFileSync(join(root, "x"), "root-x\n");
    writeFileSync(join(root, "a", "b", "c", "x"), "deep-x\n");
    const ctx = { role: "explorer" as const, rootDir: root, cwd: root, rejectHardlinks: true };

    const gOk = executeFileTool(ctx, "glob", { pattern: "**/**/**/**/x" });
    assert.equal(gOk.ok, true);
    assert.deepEqual(gOk.output.split("\n"), ["a/b/c/x", "x"]);

    const gTimeout = executeFileTool({ ...ctx, maxGlobMs: 0 }, "glob", { pattern: "**/x" });
    assert.equal(gTimeout.ok, true);
    assert.match(gTimeout.output, /glob stopped at cap: 0ms/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Astra #3: glob/grep/list return cwd-relative paths matching read/edit/write when cwd is a subdirectory of rootDir", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-tools-cwd-rel-")));
  const repo = join(root, "repo");
  const outside = join(root, "outside");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, "src", "src"), { recursive: true });
  mkdirSync(join(repo, "sibling"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(repo, "src", "x"), "a\n");
  writeFileSync(join(repo, "src", "src", "x"), "a\n");
  writeFileSync(join(repo, "src", "tools.mts"), "export const ok = true;\n");
  writeFileSync(join(repo, "sibling", "s.txt"), "sibling-val\n");
  writeFileSync(join(outside, "escape.txt"), "NOPE\n");

  try {
    const subCtx = { role: "worker" as const, rootDir: repo, cwd: join(repo, "src"), rejectHardlinks: false };

    // Exact Astra #3 reproducer 1: glob("tools.mts") -> read(result) works
    const glTools = executeFileTool(subCtx, "glob", { pattern: "tools.mts" });
    assert.equal(glTools.ok, true);
    assert.equal(glTools.output, "tools.mts");
    const rdTools = executeFileTool(subCtx, "read", { path: glTools.output });
    assert.equal(rdTools.ok, true);
    assert.ok(rdTools.output.includes("export const ok = true;"));

    // Exact Astra #3 reproducer 2: nested /repo/src/x vs /repo/src/src/x
    const glX = executeFileTool(subCtx, "glob", { pattern: "x" });
    assert.equal(glX.ok, true);
    assert.equal(glX.output, "x");
    const edX = executeFileTool(subCtx, "edit", { path: glX.output, oldText: "a", newText: "A" });
    assert.equal(edX.ok, true);
    assert.match(edX.output, /^edited x \(/);
    assert.equal(readFileSync(join(repo, "src", "x"), "utf8"), "A\n");
    assert.equal(readFileSync(join(repo, "src", "src", "x"), "utf8"), "a\n");

    const glNestedX = executeFileTool(subCtx, "glob", { pattern: "src/x" });
    assert.equal(glNestedX.ok, true);
    assert.equal(glNestedX.output, "src/x");
    const edNestedX = executeFileTool(subCtx, "edit", { path: glNestedX.output, oldText: "a", newText: "B" });
    assert.equal(edNestedX.ok, true);
    assert.match(edNestedX.output, /^edited src\/x \(/);
    assert.equal(readFileSync(join(repo, "src", "x"), "utf8"), "A\n");
    assert.equal(readFileSync(join(repo, "src", "src", "x"), "utf8"), "B\n");

    // grep and list also return cwd-relative paths
    const gr = executeFileTool(subCtx, "grep", { pattern: "export const ok" });
    assert.equal(gr.ok, true);
    assert.equal(gr.output, "tools.mts:1: export const ok = true;");

    const ls = executeFileTool(subCtx, "list", { depth: 2 });
    assert.equal(ls.ok, true);
    assert.deepEqual(ls.output.split("\n"), ["src/", "src/x", "tools.mts", "x"]);

    // Targeting parent / sibling inside rootDir returns ../sibling/... and feeds directly into read/edit
    const glSib = executeFileTool(subCtx, "glob", { pattern: "*.txt", path: "../sibling" });
    assert.equal(glSib.ok, true);
    assert.equal(glSib.output, "../sibling/s.txt");
    const edSib = executeFileTool(subCtx, "edit", { path: glSib.output, oldText: "sibling-val", newText: "SIBLING_EDITED" });
    assert.equal(edSib.ok, true);
    assert.equal(readFileSync(join(repo, "sibling", "s.txt"), "utf8"), "SIBLING_EDITED\n");

    const grParent = executeFileTool(subCtx, "grep", { pattern: "SIBLING_EDITED", path: ".." });
    assert.equal(grParent.ok, true);
    assert.equal(grParent.output, "../sibling/s.txt:1: SIBLING_EDITED");

    const lsParent = executeFileTool(subCtx, "list", { path: "..", depth: 2 });
    assert.equal(lsParent.ok, true);
    assert.ok(lsParent.output.includes("../.git/ [hidden]"));
    assert.ok(lsParent.output.includes("../sibling/s.txt"));

    // Escaping rootDir is still refused
    assert.equal(executeFileTool(subCtx, "glob", { pattern: "*", path: "../.." }).ok, false);
    assert.equal(executeFileTool(subCtx, "read", { path: "../../outside/escape.txt" }).ok, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Astra #8 & #9: edit preserves CRLF without inserting extra CR and refuses invalid UTF-8 without modifying file", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-tools-edit-utf8-crlf-")));
  try {
    const workerCtx = { role: "worker" as const, rootDir: root, cwd: root, rejectHardlinks: false };

    // Astra #8 exact reproducer: "a\r\nb\r\n" with oldText "\nb" -> newText "\nc" yields "a\r\nc\r\n" (610d0a630d0a)
    const crlfPath = join(root, "crlf.txt");
    writeFileSync(crlfPath, Buffer.from("a\r\nb\r\n", "utf8"));
    const edCrlf = executeFileTool(workerCtx, "edit", { path: "crlf.txt", oldText: "\nb", newText: "\nc" });
    assert.equal(edCrlf.ok, true, edCrlf.output);
    assert.equal(readFileSync(crlfPath).toString("hex"), "610d0a630d0a");

    // CRLF + UTF-8 BOM preserved cleanly
    const bomCrlfPath = join(root, "bom-crlf.txt");
    writeFileSync(bomCrlfPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("a\r\nb\r\n", "utf8")]));
    const edBomCrlf = executeFileTool(workerCtx, "edit", { path: "bom-crlf.txt", oldText: "\nb", newText: "\nc" });
    assert.equal(edBomCrlf.ok, true, edBomCrlf.output);
    assert.equal(readFileSync(bomCrlfPath).toString("hex"), "efbbbf610d0a630d0a");

    // Mixed-EOL file preserves untouched CRLF lines and LF in LF-only edited span
    const mixedPath = join(root, "mixed.txt");
    writeFileSync(mixedPath, Buffer.from("win\r\nunix1\nunix2\n", "utf8"));
    const edMixed = executeFileTool(workerCtx, "edit", { path: "mixed.txt", oldText: "unix1\nunix2", newText: "u1\nu2" });
    assert.equal(edMixed.ok, true, edMixed.output);
    assert.equal(readFileSync(mixedPath, "utf8"), "win\r\nu1\nu2\n");

    // Overlapping match detection still works on CRLF files
    const overlapCrlf = join(root, "overlap-crlf.txt");
    writeFileSync(overlapCrlf, Buffer.from("a\r\na\r\na\r\n", "utf8"));
    const edOverlap = executeFileTool(workerCtx, "edit", { path: "overlap-crlf.txt", oldText: "a\na", newText: "x\nx" });
    assert.equal(edOverlap.ok, false);
    assert.match(edOverlap.output, /matched 2 times/);

    // Astra #9 exact reproducer: invalid UTF-8 bytes 61 20 e9 0a refused cleanly, file unmodified
    const badUtf8Path = join(root, "bad-utf8.txt");
    const badBytes = Buffer.from([0x61, 0x20, 0xe9, 0x0a]);
    writeFileSync(badUtf8Path, badBytes);
    const edBad = executeFileTool(workerCtx, "edit", { path: "bad-utf8.txt", oldText: "a", newText: "A" });
    assert.equal(edBad.ok, false);
    assert.match(edBad.output, /invalid UTF-8/i);
    assert.equal(readFileSync(badUtf8Path).toString("hex"), "6120e90a");

    // Invalid UTF-8 with BOM prefix also refused without modifying file
    const badBomPath = join(root, "bad-bom-utf8.txt");
    const badBomBytes = Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x20, 0xe9, 0x0a]);
    writeFileSync(badBomPath, badBomBytes);
    const edBadBom = executeFileTool(workerCtx, "edit", { path: "bad-bom-utf8.txt", oldText: "a", newText: "A" });
    assert.equal(edBadBom.ok, false);
    assert.match(edBadBom.output, /invalid UTF-8/i);
    assert.equal(readFileSync(badBomPath).toString("hex"), "efbbbf6120e90a");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("L9 (Astra #16): regex grep skips overlong lines (> MAX_GREP_LINE_CHARS) instead of synthesizing fake $ matches", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-tools-grep-regex-long-")));
  try {
    const ctx = { role: "explorer" as const, rootDir: root, cwd: root, rejectHardlinks: true };
    const overlong = `${"a".repeat(MAX_GREP_LINE_CHARS - 1)}Xmore\n`;
    writeFileSync(join(root, "fake-anchor.txt"), overlong);
    const res = executeFileTool(ctx, "grep", { path: "fake-anchor.txt", pattern: "X$", regex: true });
    assert.equal(res.ok, true, res.output);
    assert.ok(res.output.startsWith("no matches"), `must NOT synthesize fake X$ match, got: ${res.output}`);
    assert.ok(res.output.includes(`skipped 1 long line(s) (> ${MAX_GREP_LINE_CHARS} chars)`), res.output);

    // Mixed file: normal matching line still matches while overlong line is skipped with notice
    writeFileSync(join(root, "mixed.txt"), `goodX\n${overlong}`);
    const resMixed = executeFileTool(ctx, "grep", { path: "mixed.txt", pattern: "X$", regex: true });
    assert.equal(resMixed.ok, true, resMixed.output);
    assert.ok(resMixed.output.includes("mixed.txt:1: goodX"), resMixed.output);
    assert.equal(resMixed.output.includes("mixed.txt:2:"), false, "overlong line 2 must be skipped");
    assert.ok(resMixed.output.includes(`skipped 1 long line(s) (> ${MAX_GREP_LINE_CHARS} chars)`), resMixed.output);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("L10 (Astra #18): edit returns clean no-op error without writing when CRLF normalization produces identical bytes", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-tools-edit-noop-crlf-")));
  try {
    const workerCtx = { role: "worker" as const, rootDir: root, cwd: root, rejectHardlinks: false };
    const filePath = join(root, "crlf-noop.txt");
    writeFileSync(filePath, Buffer.from("a\r\nb\r\n", "utf8"));
    const beforeStat = readFileSync(filePath);
    const res = executeFileTool(workerCtx, "edit", { path: "crlf-noop.txt", oldText: "a\r\nb", newText: "a\nb" });
    assert.equal(res.ok, false, `byte-identical CRLF no-op must return ok:false, got: ${res.output}`);
    assert.match(res.output, /no changes/i);
    assert.equal(readFileSync(filePath).equals(beforeStat), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("isProjectSecretPath and file tools block secret files and symlinks when blockProjectSecrets is enabled", { skip: process.platform === "win32" }, () => {
  for (const blocked of [
    ".env",
    ".ENV",
    ".env.local",
    ".env.production",
    "config/.ENV.staging",
    "priv.pem",
    "certs/server.key",
    "cert.p12",
    "bundle.pfx",
    "trust.jks",
    "app.keystore",
    "vault.kdbx",
    "id_rsa",
    "keys/id_ed25519",
    "id_ecdsa",
    "id_dsa",
    ".netrc",
    ".npmrc",
    ".pypirc",
  ]) {
    assert.equal(isProjectSecretPath(blocked), true, `expected blocked: ${blocked}`);
  }
  for (const allowed of [
    ".env.example",
    ".ENV.EXAMPLE",
    ".env.sample",
    ".env.template",
    ".env.dist",
    ".env.defaults",
    "keys/id_rsa.pub",
    "keys/id_ed25519.pub",
    "src/app.ts",
    "src/key.ts",
    "README.md",
  ]) {
    assert.equal(isProjectSecretPath(allowed), false, `expected allowed: ${allowed}`);
  }

  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-tools-secrets-")));
  try {
    writeFileSync(join(root, ".env"), "DB_PASS=SENTINEL_SECRET_111\n");
    writeFileSync(join(root, ".env.local"), "LOCAL_TOK=SENTINEL_SECRET_222\n");
    writeFileSync(join(root, ".env.example"), "API_URL=https://example.invalid\n");
    writeFileSync(join(root, "priv.pem"), "SENTINEL_PEM_333\n");
    writeFileSync(join(root, "server.key"), "SENTINEL_KEY_444\n");
    writeFileSync(join(root, "cert.p12"), "SENTINEL_P12_555\n");
    writeFileSync(join(root, "id_rsa"), "SENTINEL_RSA_666\n");
    writeFileSync(join(root, "id_rsa.pub"), "ssh-rsa PUBLIC_KEY_OK\n");
    writeFileSync(join(root, ".npmrc"), "//registry/:_authToken=SENTINEL_NPM_777\n");
    writeFileSync(join(root, "app.txt"), "hello world\n");
    symlinkSync(join(root, ".env"), join(root, "env-link.txt"));

    const blockedCtx = {
      role: "worker" as const,
      rootDir: root,
      cwd: root,
      rejectHardlinks: false,
      blockProjectSecrets: true,
    };
    const allowedCtx = {
      role: "worker" as const,
      rootDir: root,
      cwd: root,
      rejectHardlinks: false,
      blockProjectSecrets: false,
    };

    for (const secretPath of [".env", ".env.local", "priv.pem", "server.key", "cert.p12", "id_rsa", ".npmrc", "env-link.txt"]) {
      const r = executeFileTool(blockedCtx, "read", { path: secretPath });
      assert.equal(r.ok, false, `read must block ${secretPath}`);
      assert.match(r.output, /access to project secret file .* is blocked.*--allow-dotenv/);
      assert.ok(!r.output.includes("SENTINEL_"), `must not leak content for ${secretPath}`);

      const e = executeFileTool(blockedCtx, "edit", { path: secretPath, oldText: "x", newText: "y" });
      assert.equal(e.ok, false, `edit must block ${secretPath}`);
      assert.match(e.output, /access to project secret file .* is blocked/);

      const w = executeFileTool(blockedCtx, "write", { path: secretPath, content: "overwrite\n" });
      assert.equal(w.ok, false, `write must block ${secretPath}`);
      assert.match(w.output, /access to project secret file .* is blocked/);
    }

    const rEx = executeFileTool(blockedCtx, "read", { path: ".env.example" });
    assert.equal(rEx.ok, true, rEx.output);
    assert.ok(rEx.output.includes("https://example.invalid"));
    const rPub = executeFileTool(blockedCtx, "read", { path: "id_rsa.pub" });
    assert.equal(rPub.ok, true, rPub.output);
    assert.ok(rPub.output.includes("PUBLIC_KEY_OK"));

    const grepRes = executeFileTool(blockedCtx, "grep", { pattern: "SENTINEL_" });
    assert.equal(grepRes.ok, true, grepRes.output);
    assert.equal(grepRes.output, "(no matches)");

    const globRes = executeFileTool(blockedCtx, "glob", { pattern: "**/*" });
    assert.equal(globRes.ok, true, globRes.output);
    assert.ok(globRes.output.includes("app.txt"));
    assert.ok(globRes.output.includes(".env.example"));
    assert.ok(globRes.output.includes("id_rsa.pub"));
    for (const hidden of ["priv.pem", "server.key", "cert.p12", "id_rsa\n", ".npmrc", ".env.local"]) {
      assert.ok(!globRes.output.includes(hidden), `glob must skip ${hidden}: ${globRes.output}`);
    }
    assert.ok(!globRes.output.split("\n").includes(".env"), `glob must skip .env: ${globRes.output}`);

    const listRes = executeFileTool(blockedCtx, "list", { depth: 2 });
    assert.equal(listRes.ok, true, listRes.output);
    assert.ok(listRes.output.includes("app.txt"));
    assert.ok(listRes.output.includes(".env.example"));
    assert.ok(listRes.output.includes("id_rsa.pub"));
    for (const hidden of [".env", ".env.local", "priv.pem", "server.key", "cert.p12", "id_rsa", ".npmrc", "env-link.txt [symlink]"]) {
      assert.ok(!listRes.output.split("\n").includes(hidden), `list must skip ${hidden}: ${listRes.output}`);
    }

    const rUnlocked = executeFileTool(allowedCtx, "read", { path: ".env" });
    assert.equal(rUnlocked.ok, true, rUnlocked.output);
    assert.ok(rUnlocked.output.includes("SENTINEL_SECRET_111"));
    const gUnlocked = executeFileTool(allowedCtx, "grep", { pattern: "SENTINEL_SECRET_111" });
    assert.equal(gUnlocked.ok, true, gUnlocked.output);
    assert.ok(gUnlocked.output.includes(".env:1:"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("win32 native: isProjectSecretPath and file tools block .env, .ENV, KEY.PEM, and sub\\.env.local on Windows", { skip: process.platform !== "win32" }, () => {
  for (const blocked of [".env", ".ENV", "KEY.PEM", "sub\\.env.local", "config\\.ENV.staging"]) {
    assert.equal(isProjectSecretPath(blocked), true, blocked);
  }
  assert.equal(isProjectSecretPath(".env.example"), false);
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-tools-win32-sec-")));
  try {
    mkdirSync(join(root, "sub"), { recursive: true });
    writeFileSync(join(root, ".env"), "SECRET=WIN_SENTINEL_1\n");
    writeFileSync(join(root, "KEY.PEM"), "SECRET=WIN_SENTINEL_2\n");
    writeFileSync(join(root, "sub", ".env.local"), "SECRET=WIN_SENTINEL_3\n");
    writeFileSync(join(root, ".env.example"), "PUBLIC=OK\n");
    const ctx = {
      role: "worker" as const,
      rootDir: root,
      cwd: root,
      rejectHardlinks: false,
      blockProjectSecrets: true,
    };
    for (const p of [".env", ".ENV", "KEY.PEM", "sub\\.env.local"]) {
      const r = executeFileTool(ctx, "read", { path: p });
      assert.equal(r.ok, false, p);
      assert.match(r.output, /access to project secret file .* is blocked/);
      assert.equal(r.output.includes("WIN_SENTINEL_"), false);
    }
    const okEx = executeFileTool(ctx, "read", { path: ".env.example" });
    assert.equal(okEx.ok, true, okEx.output);
    const grepRes = executeFileTool(ctx, "grep", { pattern: "WIN_SENTINEL_" });
    assert.equal(grepRes.ok, true, grepRes.output);
    assert.equal(grepRes.output, "(no matches)");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
