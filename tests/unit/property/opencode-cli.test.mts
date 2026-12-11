import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { lstatSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { ALLOWED_EXTERNAL_DIRS, readerTempBase, readerTempDir, verdict } from "../../../src/opencode-cli.mts";

const RUNS_3000 = { numRuns: 3000 };
const RUNS_2000 = { numRuns: 2000 };
const RUNS_1000 = { numRuns: 1000 };

type Rule = { action?: unknown; resource?: unknown; effect?: unknown } | null;

const accessArb = fc.constantFrom("read-only" as const, "write" as const);
const modeArb = fc.constantFrom("all", "primary", "subagent", "", "other");

const extResources = [
  "*",
  ...ALLOWED_EXTERNAL_DIRS,
  "/private/var/folders/*/*/T/opencode",
  "/private/var/folders/*/*/T/opencode/**",
  "/run/user/*/opencode",
  "/run/user/*/tmp/opencode",
  "/tmp/opencode",
  "/tmp/opencode/**",
  "/tmp/**",
  "/Users/x/.ssh",
  "/private/var/folders/**",
  "/run/user/**",
];

const ruleArb: fc.Arbitrary<Rule> = fc.oneof(
  fc.constant(null),
  fc.constant({ action: "*", resource: "*", effect: "deny" }),
  fc.constant({ action: "external_directory", resource: "*", effect: "deny" }),
  fc.record({
    action: fc.constantFrom("read", "glob", "grep", "list", "lsp", "edit", "shell", "webfetch", "task", "bash", "serena_execute_shell_command", "unknown"),
    resource: fc.constantFrom("*", "/private/var/folders/**", "/run/user/**"),
    effect: fc.constantFrom("allow", "deny", "ask", "", null),
  }),
  fc.record({
    action: fc.constant("external_directory"),
    resource: fc.constantFrom(...extResources),
    effect: fc.constantFrom("allow", "deny", "ask", "", null),
  }),
);

function expectedVerdictOk(mode: string, rules: Rule[], access: "read-only" | "write"): boolean {
  if (mode !== "all" && mode !== "primary") return false;
  const tools = new Set(["read", "glob", "grep", "list", "lsp", ...(access === "write" ? ["edit", "shell"] : [])]);
  let denyIdx = -1;
  for (let i = 0; i < rules.length; i += 1) {
    const r = rules[i];
    if (r !== undefined && r !== null && r.action === "*" && r.resource === "*" && r.effect === "deny") denyIdx = i;
  }
  if (denyIdx < 0) return false;
  let extDenied = false;
  for (const r of rules.slice(denyIdx + 1)) {
    if (r === null) return false;
    if (r.effect === "deny") {
      if (r.action === "external_directory" && r.resource === "*") extDenied = true;
      continue;
    }
    if (typeof r.action === "string" && tools.has(r.action)) continue;
    if (
      access === "read-only" &&
      extDenied &&
      r.action === "external_directory" &&
      r.effect === "allow" &&
      typeof r.resource === "string" &&
      ALLOWED_EXTERNAL_DIRS.has(r.resource)
    ) {
      continue;
    }
    return false;
  }
  return true;
}

test("property: verdict matches the strict role-split permission specification", () => {
  fc.assert(
    fc.property(modeArb, fc.array(ruleArb, { maxLength: 16 }), accessArb, (mode, rules, access) => {
      const actual = verdict([{ mode, permissions: rules }], access) === "ok";
      const expected = expectedVerdictOk(mode, rules, access);
      assert.equal(actual, expected);
    }),
    RUNS_3000,
  );
});

test("property: write role always rejects any non-deny external_directory rule after deny-all", () => {
  const nonDenyExtArb = fc.record({
    action: fc.constant("external_directory"),
    resource: fc.constantFrom(...extResources),
    effect: fc.constantFrom("allow", "ask", ""),
  });
  fc.assert(
    fc.property(
      fc.constantFrom("all", "primary"),
      fc.array(ruleArb, { maxLength: 8 }),
      nonDenyExtArb,
      fc.array(
        ruleArb.filter((r) => !(r !== null && r.action === "*" && r.resource === "*" && r.effect === "deny")),
        { maxLength: 4 },
      ),
      (mode, mid, badExt, tail) => {
        const rules: Rule[] = [
          { action: "*", resource: "*", effect: "deny" },
          ...mid,
          badExt,
          ...tail,
        ];
        assert.notEqual(verdict([{ mode, permissions: rules }], "write"), "ok");
      },
    ),
    RUNS_1000,
  );
});

function globMatches(pattern: string, candidate: string): boolean {
  const placeholder = "\u0000DOUBLESTAR\u0000";
  const escaped = pattern
    .replace(/\*\*/g, placeholder)
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, "[^/]+")
    .replace(new RegExp(placeholder, "g"), ".*");
  return new RegExp(`^${escaped}$`).test(candidate);
}

test("property: readerTempBase accepts only per-user 0700 roots and derived opencode path matches ALLOWED_EXTERNAL_DIRS", () => {
  const platformArb = fc.constantFrom<NodeJS.Platform>("darwin", "linux", "win32", "freebsd");
  const pathCandidateArb = fc.constantFrom(
    "/private/var/folders/gk/zyt47ps52l929j8phxg_qnqc0000gn/T",
    "/private/var/folders/ab/cd/T",
    "/var/folders/gk/xyz/T",
    "/private/var/folders/gk/xyz/T/sub",
    "/private/var/folders/gk/xyz/T/",
    "/tmp",
    "/private/tmp",
    "/run/user/501",
    "/run/user/0",
    "/run/user/abc",
    "/run/user/501/sub",
    "",
  );
  fc.assert(
    fc.property(platformArb, pathCandidateArb, pathCandidateArb, fc.boolean(), fc.boolean(), (platform, tmp, xdg, realThrows, isDirVal) => {
      const realpath = (p: string): string => {
        if (realThrows) throw new Error("ENOENT");
        if (p.startsWith("/var/folders/")) return `/private${p}`;
        return p;
      };
      const isDir = (): boolean => isDirVal;
      const actual = readerTempBase(platform, tmp, xdg, realpath, isDir);

      let expected: string | null = null;
      if (!realThrows) {
        if (platform === "darwin") {
          const r = realpath(tmp);
          if (/^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/.test(r)) expected = r;
        } else if (platform === "linux" && xdg !== "") {
          const r = realpath(xdg);
          if (/^\/run\/user\/\d+$/.test(r) && isDirVal) expected = r;
        }
      }
      assert.equal(actual, expected);

      if (actual !== null) {
        const derived = `${actual}/ds-worker-test/opencode`;
        assert.ok(
          [...ALLOWED_EXTERNAL_DIRS].some((pat) => globMatches(pat, derived)),
          `${derived} must match ALLOWED_EXTERNAL_DIRS`,
        );
      }
    }),
    RUNS_2000,
  );
});

test("readerTempDir returns null for /tmp and creates a 0700 directory on macOS user temp root", () => {
  const savedTmp = process.env.TMPDIR;
  const savedXdg = process.env.XDG_RUNTIME_DIR;
  try {
    process.env.TMPDIR = "/tmp";
    delete process.env.XDG_RUNTIME_DIR;
    assert.equal(readerTempDir(), null);
  } finally {
    if (savedTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmp;
    if (savedXdg === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = savedXdg;
  }

  if (process.platform === "darwin") {
    const realBase = realpathSync.native(tmpdir());
    if (/^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/.test(realBase)) {
      const dir = readerTempDir();
      assert.notEqual(dir, null);
      try {
        assert.ok(dir!.startsWith(`${realBase}/ds-worker-`));
        assert.equal(lstatSync(dir!).mode & 0o777, 0o700);
      } finally {
        rmSync(dir!, { recursive: true, force: true });
      }
    }
  }
});
