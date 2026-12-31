import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { fold, isFlagged } from "../../../src/workspace/capture.mts";

const RUNS = { numRuns: 20000 };
const anyText = fc.string({ unit: "binary", maxLength: 12 });
const segment = fc.string({ unit: "binary", minLength: 1, maxLength: 8 }).filter((s) => !s.includes("/") && !fold(s).includes("/"));
const path = fc.array(segment, { minLength: 1, maxLength: 4 }).map((parts) => parts.join("/"));

test("fold is idempotent: fold(fold(x)) == fold(x)", () => {
  fc.assert(fc.property(anyText, (s) => fold(fold(s)) === fold(s)), RUNS);
});

test("isFlagged depends only on the folded parts", () => {
  fc.assert(fc.property(path, (p) => isFlagged(p) === isFlagged(p.split("/").map(fold).join("/"))), RUNS);
});

test("a name that folds to a flagged name is flagged", () => {
  const names = [
    "package.json", ".envrc", "claude.md", "agents.md", "agents.override.md", "gemini.md",
    ".npmrc", "opencode.json", "opencode.jsonc", ".pi", ".cursorrules", ".devcontainer.json",
    ".yarnrc", ".yarnrc.yml", ".pnpmfile.cjs", ".pnpmfile.mjs", "pnpmfile.js",
    ".pnp.cjs", ".pnp.loader.mjs", "mise.toml", ".mise.toml", "mise.local.toml", ".mise.local.toml",
    "rust-toolchain", "rust-toolchain.toml", "bunfig.toml", "pnpm-workspace.yaml",
    "lefthook.yml", ".lefthook-local.jsonc", "mise.prod.toml",
  ];
  const variant = fc.tuple(fc.constantFrom(...names), fc.array(fc.boolean(), { maxLength: 16 }), fc.nat(16), fc.constantFrom("", "​", "‌", "﻿", "⁠"))
    .map(([n, upper, at, junk]) => {
      const cased = [...n].map((c, i) => (upper[i] ? c.toUpperCase() : c)).join("");
      const k = at % (cased.length + 1);
      return cased.slice(0, k) + junk + cased.slice(k);
    });
  fc.assert(fc.property(variant, (v) => isFlagged(v) && isFlagged(`dir/${v}`)), RUNS);
});

test("fold is idempotent on every Unicode code point (exhaustive)", () => {
  const bad: string[] = [];
  for (let cp = 0; cp <= 0x10ffff; cp += 1) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const once = fold(String.fromCodePoint(cp));
    if (fold(once) !== once) bad.push(`U+${cp.toString(16).toUpperCase()}`);
  }
  assert.deepEqual(bad, []);
});

test("sharp s in every form folds like ss, as APFS treats them", () => {
  assert.equal(fold("ẞ.txt"), fold("ss.txt"));
  assert.equal(fold("ß.txt"), fold("ss.txt"));
});

test("fold is idempotent on a letter whose case mapping expands, followed by any combining mark", () => {
  const S: string[] = [];
  const M: string[] = [];
  for (let cp = 0; cp <= 0x10ffff; cp += 1) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const c = String.fromCodePoint(cp);
    if (c.toUpperCase().length !== c.length || c.toLowerCase().length !== c.length || fold(c) !== c.toLowerCase()) S.push(c);
    if (/\p{M}/u.test(c) && (process.env.DS_FOLD_FULL || (cp >= 0x300 && cp <= 0x36f))) M.push(c);
  }
  const bad: string[] = [];
  for (const a of S) for (const b of M) for (const x of [a + b, a + "​" + b]) {
    const once = fold(x);
    if (fold(once) !== once) bad.push([...x].map((c) => `U+${c.codePointAt(0)?.toString(16).toUpperCase()}`).join(" "));
  }
  assert.deepEqual(bad.slice(0, 10), []);
});

test("sharp s with an accent: the case Astra found", () => {
  const once = fold("ẞ́");
  assert.equal(fold(once), once);
});

test("expanded flagged directories, multi-segment tool configs, and negative exclusions", () => {
  const positive = [
    ".pi/settings.json", "sub/.PI/x",
    ".codex/config.toml", "sub/.Codex/hooks.json",
    ".gemini/settings.json", "nested/.GEMINI/x.md",
    ".agents/hooks.json", "a/.Agents/rules/r.md",
    ".lefthook/pre-commit/run.sh", ".lefthook-local/post-merge/x",
    "mise-tasks/build", ".mise-tasks/deploy",
    ".yarn/plugins/p.cjs", "web/.Yarn/Releases/yarn.cjs",
    ".cargo/config", ".cargo/config.toml", "crates/.CARGO/config.toml",
    ".mise/config.toml", ".mise/config.local.toml",
    "mise/config.toml", "mise/config.local.toml",
    ".config/mise/config.toml", ".config/mise/config.local.toml",
    ".config/mise.toml", ".config/mise.local.toml",
    "mise/tasks/deploy", ".mise/tasks/test/run.sh", ".config/mise/tasks/lint",
    ".mise/conf.d/dev.toml", "sub/mise/conf.d/ci.toml", ".config/mise/conf.d/prod.toml",
    "lefthook.yaml", ".lefthook.toml", "lefthook-local.json", ".mise.staging.toml",
  ];
  for (const p of positive) assert.equal(isFlagged(p), true, `expected flagged: ${p}`);

  const negative = [
    ".pip/x",
    ".yarn/cache/pkg.zip",
    ".yarn/install-state.gz",
    ".cargo/registry/index",
    "docs/plugins/example",
    "config.toml",
    "src/tasks/run.ts",
    ".mise/readme.md",
    ".mise/conf.d/readme.md",
  ];
  for (const p of negative) assert.equal(isFlagged(p), false, `expected NOT flagged: ${p}`);
});
