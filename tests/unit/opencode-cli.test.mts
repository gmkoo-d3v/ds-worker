import { test } from "node:test";
import assert from "node:assert/strict";
import { launchRefusal, parseEvents, verdict } from "../../src/opencode-cli.mts";

const BASE_READ_PERMS = [
  { action: "*", resource: "*", effect: "deny" },
  { action: "read", resource: "*", effect: "allow" },
  { action: "glob", resource: "*", effect: "allow" },
  { action: "grep", resource: "*", effect: "allow" },
  { action: "list", resource: "*", effect: "allow" },
  { action: "lsp", resource: "*", effect: "allow" },
];

const SCOPED_TEMP_DIRS = [
  { action: "external_directory", resource: "*", effect: "deny" },
  { action: "external_directory", resource: "/private/var/folders/*/*/T/opencode", effect: "allow" },
  { action: "external_directory", resource: "/private/var/folders/*/*/T/opencode/**", effect: "allow" },
  { action: "external_directory", resource: "/var/folders/*/*/T/opencode", effect: "allow" },
  { action: "external_directory", resource: "/var/folders/*/*/T/opencode/**", effect: "allow" },
  { action: "external_directory", resource: "/tmp/opencode", effect: "allow" },
  { action: "external_directory", resource: "/tmp/opencode/**", effect: "allow" },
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

test("verdict accepts read-only and write roles including scoped OpenCode temp dirs", () => {
  assert.equal(verdict([{ name: "ds-explorer", mode: "all", permissions: [...BASE_READ_PERMS, ...SCOPED_TEMP_DIRS] }], "read-only"), "ok");
  assert.equal(
    verdict(
      [{
        name: "ds-worker",
        mode: "primary",
        permissions: [...BASE_READ_PERMS, { action: "edit", resource: "*", effect: "allow" }, { action: "shell", resource: "*", effect: "allow" }, ...SCOPED_TEMP_DIRS],
      }],
      "write",
    ),
    "ok",
  );
});

test("verdict rejects extra tools, broad external_directory, bad modes, duplicates, missing and malformed permissions", () => {
  for (const extra of [
    { action: "webfetch", resource: "*", effect: "allow" },
    { action: "task", resource: "*", effect: "allow" },
    { action: "serena_execute_shell_command", resource: "*", effect: "allow" },
    { action: "shell", resource: "*", effect: "allow" },
    { action: "external_directory", resource: "*", effect: "allow" },
    { action: "external_directory", resource: "/tmp/**", effect: "allow" },
    { action: "external_directory", resource: "/Users/x/.ssh", effect: "allow" },
  ]) {
    assert.match(verdict([{ mode: "all", permissions: [...BASE_READ_PERMS, extra] }], "read-only"), /has more permissions/);
  }
  assert.match(verdict([{ mode: "", permissions: BASE_READ_PERMS }], "read-only"), /unexpected mode=/);
  assert.match(verdict([{ mode: "subagent", permissions: BASE_READ_PERMS }], "read-only"), /mode=subagent/);
  assert.match(verdict([{ mode: "all", permissions: BASE_READ_PERMS }, { mode: "all", permissions: BASE_READ_PERMS }], "read-only"), /defined more than once/);
  assert.match(verdict([], "read-only"), /is not listed/);
  assert.match(verdict([{ mode: "all", permissions: null as never }], "read-only"), /malformed permissions/);
  assert.match(verdict([{ mode: "all", permissions: ["bad" as never] }], "read-only"), /malformed permissions/);
});

test("launchRefusal matches sandbox exit 71 headers only", () => {
  assert.equal(launchRefusal(71, "info\nsandbox-exec: sandbox_apply: Operation not permitted\n"), "sandbox-exec: sandbox_apply: Operation not permitted");
  assert.equal(launchRefusal(71, "sandbox_apply: error"), "sandbox_apply: error");
  assert.equal(launchRefusal(1, "sandbox-exec: denied"), null);
  assert.equal(launchRefusal(71, "ordinary stderr"), null);
});
