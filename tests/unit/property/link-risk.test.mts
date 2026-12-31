import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { linkRisk } from "../../../src/workspace/capture.mts";

const RUNS_2000 = { numRuns: 2000 };
const RUNS_1000 = { numRuns: 1000 };

const benignSegArb = fc.constantFrom("a", "b", "sub", "file.txt", "docs", "dir");
const repoPathArb = fc.array(benignSegArb, { minLength: 1, maxLength: 5 }).map((parts) => parts.join("/"));
const gitVariantArb = fc
  .tuple(
    fc.constantFrom(".", "\u200b.", ".\u200c"),
    fc.constantFrom("g", "G", "g\ufeff"),
    fc.constantFrom("i", "I", "\u200bi"),
    fc.constantFrom("t", "T", "t\u200b"),
  )
  .map((parts) => parts.join(""));

test("property: any symlink target containing a .git component (with case/zero-width variants) is refused", () => {
  fc.assert(
    fc.property(
      repoPathArb,
      fc.constantFrom("", "/", "../", "../../", "sub/"),
      gitVariantArb,
      fc.constantFrom("", "/hooks/pre-commit", "/config", "/HEAD"),
      (repoPath, prefix, gitSeg, suffix) => {
        const target = `${prefix}${gitSeg}${suffix}`;
        assert.equal(linkRisk(repoPath, Buffer.from(target, "utf8")), "refuse");
      },
    ),
    RUNS_2000,
  );
});

test("property: absolute targets and non-UTF-8 targets without .git component are flagged", () => {
  fc.assert(
    fc.property(repoPathArb, fc.array(benignSegArb, { minLength: 1, maxLength: 4 }), (repoPath, segs) => {
      const absTarget = `/${segs.join("/")}`;
      assert.equal(linkRisk(repoPath, Buffer.from(absTarget, "utf8")), "flag");

      const nonUtf8 = Buffer.concat([Buffer.from(segs.join("/"), "utf8"), Buffer.from([0xff, 0xfe])]);
      assert.equal(linkRisk(repoPath, nonUtf8), "flag");
    }),
    RUNS_2000,
  );
});

test("property: relative targets are flagged iff any step escapes the repo root", () => {
  const stepArb = fc.constantFrom("..", ".", "a", "b", "sub");
  fc.assert(
    fc.property(
      fc.integer({ min: 0, max: 4 }),
      fc.array(stepArb, { minLength: 1, maxLength: 8 }),
      (depth, steps) => {
        const repoPath = Array.from({ length: depth + 1 }, (_, i) => `d${i}`).join("/");
        let cur = depth;
        let escaped = false;
        for (const step of steps) {
          if (step === ".") continue;
          if (step === "..") {
            if (cur === 0) {
              escaped = true;
              break;
            }
            cur -= 1;
          } else {
            cur += 1;
          }
        }
        const target = steps.join("/");
        assert.equal(linkRisk(repoPath, Buffer.from(target, "utf8")), escaped ? "flag" : "ok");
      },
    ),
    RUNS_2000,
  );
});

test("property: targets resolving to .git* entries (such as .github, .gitignore, .gitmodules) are flagged", () => {
  const dotGitLikeArb = fc.constantFrom(".github", ".gitignore", ".gitmodules", ".gitattributes", ".GITHOOKS");
  fc.assert(
    fc.property(fc.array(benignSegArb, { minLength: 1, maxLength: 3 }), dotGitLikeArb, (segs, dotGitLike) => {
      const repoPath = `${segs.join("/")}/link`;
      const up = Array.from({ length: segs.length }, () => "..").join("/");
      const target = `${up}/sub/../${dotGitLike}/x`;
      assert.equal(linkRisk(repoPath, Buffer.from(target, "utf8")), "flag");
    }),
    RUNS_1000,
  );
});

test("property: symlink targets traversing FLAGGED_DIRS (raw or resolved) are flagged while .pip is ok and .git refuses", () => {
  const flaggedDirArb = fc.constantFrom(".pi", ".PI", ".\u200bpi", ".opencode", ".claude", ".codex");
  fc.assert(
    fc.property(fc.array(benignSegArb, { minLength: 1, maxLength: 3 }), flaggedDirArb, (segs, dir) => {
      const repoPath = `${segs.join("/")}/link`;
      assert.equal(linkRisk(repoPath, Buffer.from(`sub/${dir}/x`, "utf8")), "flag");
      const up = Array.from({ length: segs.length }, () => "..").join("/");
      assert.equal(linkRisk(repoPath, Buffer.from(`${up}/${dir}/config`, "utf8")), "flag");
    }),
    RUNS_1000,
  );
  assert.equal(linkRisk("a/link", Buffer.from("../.pip/x", "utf8")), "ok");
  assert.equal(linkRisk("a/link", Buffer.from("../.pi/../.git/HEAD", "utf8")), "refuse");
  assert.equal(linkRisk(".pi/sub/link", Buffer.from("../x", "utf8")), "flag");
  assert.equal(linkRisk(".claude/sub/link", Buffer.from("../hooks", "utf8")), "flag");
});
