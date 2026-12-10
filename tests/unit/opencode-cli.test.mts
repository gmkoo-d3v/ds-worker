import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ALLOWED_EXTERNAL_DIRS, launchRefusal, parseEvents, verdict } from "../../src/opencode-cli.mts";

const AGENTS_DIR = new URL("../../../../../skills/worker/agents/", import.meta.url);

const BASE_READ_PERMS = [
  { action: "*", resource: "*", effect: "deny" },
  { action: "read", resource: "*", effect: "allow" },
  { action: "glob", resource: "*", effect: "allow" },
  { action: "glob", resource: "/private/var/folders/**", effect: "deny" },
  { action: "grep", resource: "*", effect: "allow" },
  { action: "list", resource: "*", effect: "allow" },
  { action: "list", resource: "/private/var/folders/**", effect: "deny" },
  { action: "lsp", resource: "*", effect: "allow" },
];

const SCOPED_TEMP_DIRS = [
  { action: "external_directory", resource: "*", effect: "deny" },
  ...[...ALLOWED_EXTERNAL_DIRS].map((resource) => ({ action: "external_directory", resource, effect: "allow" })),
];

test("parseEvents skips malformed lines, extracts tools/tokens/errors, keeps numeric sessionID and skips empty string", () => {
  const ndjson = [
    "not json",
    "[]",
    JSON.stringify({ sessionID: 123, type: "tool_use", part: { tool: "read" } }),
    JSON.stringify({ sessionID: "", type: "tool", part: {} }),
    JSON.stringify({ type: "step_finish", part: { tokens: { input: 10, output: 5 } } }),
    JSON.stringify({ type: "text", part: { text: "line 1" } }),
    JSON.stringify({ type: "error", error: { message: "boom" } }),
    JSON.stringify({ type: "error", error: { message: "" } }),
    JSON.stringify({ type: "error", error: "string err" }),
    JSON.stringify({ type: "error" }),
  ].join("\n");
  const parsed = parseEvents(ndjson);
  assert.equal(parsed.session, 123);
  assert.deepEqual(parsed.tools, ["read", "unknown"]);
  assert.deepEqual(parsed.tokens, { input: 10, output: 5 });
  assert.equal(parsed.text, "line 1");
  assert.deepEqual(parsed.errors, ["boom", '{"message":""}', "string err", "error"]);
});

test("verdict accepts read-only with 0700 temp dirs and write only with strict deny", () => {
  assert.equal(verdict([{ name: "ds-explorer", mode: "all", permissions: [...BASE_READ_PERMS, ...SCOPED_TEMP_DIRS] }], "read-only"), "ok");
  assert.equal(
    verdict(
      [{
        name: "ds-worker",
        mode: "primary",
        permissions: [
          ...BASE_READ_PERMS,
          { action: "edit", resource: "*", effect: "allow" },
          { action: "shell", resource: "*", effect: "allow" },
          { action: "external_directory", resource: "*", effect: "deny" },
        ],
      }],
      "write",
    ),
    "ok",
  );
  assert.match(
    verdict(
      [{
        name: "ds-worker",
        mode: "all",
        permissions: [...BASE_READ_PERMS, { action: "edit", resource: "*", effect: "allow" }, { action: "shell", resource: "*", effect: "allow" }, ...SCOPED_TEMP_DIRS],
      }],
      "write",
    ),
    /has more permissions/,
  );
});

test("verdict rejects extra tools, broad or /tmp external_directory, missing deny-before-allow, bad modes, duplicates, missing and malformed permissions", () => {
  for (const extra of [
    { action: "webfetch", resource: "*", effect: "allow" },
    { action: "task", resource: "*", effect: "allow" },
    { action: "serena_execute_shell_command", resource: "*", effect: "allow" },
    { action: "shell", resource: "*", effect: "allow" },
    { action: "external_directory", resource: "*", effect: "allow" },
    { action: "external_directory", resource: "/tmp/opencode", effect: "allow" },
    { action: "external_directory", resource: "/tmp/opencode/**", effect: "allow" },
    { action: "external_directory", resource: "/tmp/**", effect: "allow" },
    { action: "external_directory", resource: "/Users/x/.ssh", effect: "allow" },
    { action: "external_directory", resource: "/private/var/folders/*/*/T/opencode", effect: "ask" },
  ]) {
    assert.match(verdict([{ mode: "all", permissions: [...BASE_READ_PERMS, { action: "external_directory", resource: "*", effect: "deny" }, extra] }], "read-only"), /has more permissions/);
  }
  assert.match(
    verdict([{ mode: "all", permissions: [...BASE_READ_PERMS, { action: "external_directory", resource: "/private/var/folders/*/*/T/opencode", effect: "allow" }] }], "read-only"),
    /has more permissions/,
  );
  assert.match(verdict([{ mode: "", permissions: BASE_READ_PERMS }], "read-only"), /unexpected mode=/);
  assert.match(verdict([{ mode: "subagent", permissions: BASE_READ_PERMS }], "read-only"), /mode=subagent/);
  assert.match(verdict([{ mode: "all", permissions: BASE_READ_PERMS }, { mode: "all", permissions: BASE_READ_PERMS }], "read-only"), /defined more than once/);
  assert.match(verdict([], "read-only"), /is not listed/);
  assert.match(verdict([{ mode: "all", permissions: null as never }], "read-only"), /malformed permissions/);
  assert.match(verdict([{ mode: "all", permissions: ["bad" as never] }], "read-only"), /malformed permissions/);
});

test("persona files and ALLOWED_EXTERNAL_DIRS share a single source of truth", () => {
  const section = (frontmatter: string, key: string): string[] => {
    const lines = frontmatter.split("\n");
    const out: string[] = [];
    let inside = false;
    for (const line of lines) {
      if (!inside) {
        if (line === `  ${key}:`) inside = true;
      } else if (/^    \S/.test(line)) {
        out.push(line.trim());
      } else {
        break;
      }
    }
    return out;
  };
  const frontmatterOf = (file: string): string => {
    const raw = readFileSync(new URL(file, AGENTS_DIR), "utf8");
    const parts = raw.split("\n---\n");
    return (parts[0] ?? "").split("\n").filter((line) => !/^ *#/.test(line)).join("\n");
  };

  const worker = frontmatterOf("ds-worker.md");
  assert.ok(worker.split("\n").includes("  external_directory: deny"));
  assert.deepEqual(section(worker, "external_directory"), []);

  for (const name of ["ds-explorer.md", "ds-reviewer.md", "doc-critic.md"]) {
    const fm = frontmatterOf(name);
    const ext = section(fm, "external_directory");
    assert.equal(ext[0], '"*": deny', `${name}: external_directory must start with *: deny`);
    const allowed = ext.slice(1).map((entry) => {
      const m = /^"([^"]+)":\s*allow$/.exec(entry);
      assert.ok(m, `${name}: unexpected external_directory entry '${entry}'`);
      return m[1]!;
    });
    assert.deepEqual([...allowed].sort(), [...ALLOWED_EXTERNAL_DIRS].sort(), `${name}: drift from ALLOWED_EXTERNAL_DIRS`);
    if (name !== "doc-critic.md") {
      for (const tool of ["list", "glob"]) {
        const rules = section(fm, tool);
        assert.ok(rules.includes('"/private/var/folders/**": deny'), `${name} ${tool}`);
        assert.ok(rules.includes('"/var/folders/**": deny'), `${name} ${tool}`);
        assert.ok(rules.includes('"/run/user/**": deny'), `${name} ${tool}`);
      }
    }
  }
});

test("launchRefusal matches sandbox exit 71 headers only", () => {
  assert.equal(launchRefusal(71, "info\nsandbox-exec: sandbox_apply: Operation not permitted\n"), "sandbox-exec: sandbox_apply: Operation not permitted");
  assert.equal(launchRefusal(71, "sandbox_apply: error"), "sandbox_apply: error");
  assert.equal(launchRefusal(1, "sandbox-exec: denied"), null);
  assert.equal(launchRefusal(71, "ordinary stderr"), null);
});
