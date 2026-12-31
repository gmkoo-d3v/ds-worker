import "./isolated-env.mts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { V3_ROLES } from "../../src/config/config.mts";
import { ROLE_SPECS, buildUserMessage, getRolePrompt } from "../../src/runtime/prompts.mts";
import { reportCompleteV2 } from "../../src/outcome/outcome.mts";

test("all 5 native prompts load without YAML frontmatter or OpenCode-specific text", () => {
  for (const role of V3_ROLES) {
    const spec = getRolePrompt(role);
    assert.ok(spec.systemPrompt.length > 50, role);
    assert.equal(spec.systemPrompt.startsWith("---"), false, `${role} must not start with YAML frontmatter`);
    assert.equal(/<env>/.test(spec.systemPrompt), false, `${role} must not reference OpenCode <env>`);
    assert.equal(/\blsp\b/i.test(spec.systemPrompt), false, `${role} must not reference OpenCode lsp`);
    assert.equal(/--auto/.test(spec.systemPrompt), false, `${role} must not reference OpenCode --auto`);
  }
});

test("worker prompt mandates single-token STATUS and matches outcome.mts parser", () => {
  const worker = ROLE_SPECS.worker;
  assert.match(worker.systemPrompt, /single token/i);
  assert.match(worker.systemPrompt, /full repository test suites/i);
  assert.equal(worker.allowedTools.includes("bash"), true);
  assert.equal(worker.maxTurns, 50);

  const validReport = "### STATUS\nDONE\nAll done.\n### CHANGES\nnone\n### VERIFICATION\nNOT VERIFIED\n### NOT DONE\nnone\n### RISKS\nnone\n";
  assert.equal(worker.parseVerdict(validReport), "DONE");
  assert.equal(reportCompleteV2("worker", worker.requiredHeadings, validReport), true);
  assert.equal(worker.parseVerdict("### STATUS\nDONE | PARTIAL | BLOCKED\n### CHANGES\n"), null);
});

test("critic and direct prompts are 0-tool and buildUserMessage includes attachment manifest", () => {
  assert.deepEqual(ROLE_SPECS.critic.allowedTools, []);
  assert.deepEqual(ROLE_SPECS.direct.allowedTools, []);
  assert.equal(ROLE_SPECS.critic.parseVerdict("VERDICT: PASS\nOK\n"), "PASS");
  assert.equal(ROLE_SPECS.critic.parseVerdict("Intro\nVERDICT: PASS\n"), null);
  assert.equal(ROLE_SPECS.critic.parseVerdict("VERDICT: FIX_NEEDED\nFix\n"), "FIX_NEEDED");

  const msg = buildUserMessage("critic", "Review doc", {
    files: [{ path: "/repo/a.md", content: "# Hello\n", bytes: 8 }],
  });
  assert.match(msg, /attachment manifest/);
  assert.match(msg, /\/repo\/a\.md \(8 bytes\)/);
  assert.match(msg, /# Hello/);
});
