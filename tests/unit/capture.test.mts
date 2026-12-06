import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanGitEnv, isFlagged } from "../../src/capture.mts";

const FLAGGED = ['.gitattributes', 'sub/.gitmodules', 'a/b/.gitignore', '.GitAttributes', '.git‌attributes',
  '.github/workflows/ci.yml', '.github/actions/x/action.yml', '.opencode/agent/a.md', 'x/.opencode/y', 'opencode.json', 'sub/opencode.jsonc',
  '.envrc', 'sub/.envrc', '.vscode/settings.json', '.idea/workspace.xml', 'package.json', 'pkg/package.json', 'Package.JSON',
  'package.j\u017fon', '.v\u017fcode/tasks.json', 'opencode.j\u017fon', 'opencode.j\u017fonc', '.hu\u017f\u212ay/pre-commit',
  '.claude/settings.json', 'sub/.claude/settings.local.json', '.CLAUDE/hooks/x.sh', '.mcp.json', 'sub/.mcp.json', '.husky/pre-commit', '.hus\u212ay/pre-push',
  '.pre-commit-config.yaml', 'sub/.Pre-Commit-Config.yaml', '.npmrc', 'pkg/.npmrc', '.NPMRC',
  'CLAUDE.md', 'sub/claude.md', 'CLAUDE.local.md', 'AGENTS.md', 'pkg/Agents.MD', '.cursor/rules/a.mdc', 'x/.Cursor/mcp.json',
  '.yarnrc.yml', 'pkg/.yarnrc.yml', '.pnpmfile.cjs', 'mise.toml', 'sub/.mise.toml', '.devcontainer/devcontainer.json', 'x/.devcontainer/Dockerfile'];

const ORDINARY = ['src/a.ts', 'README.md', 'docs/github.md', 'package-lock.json', 'opencode.md', 'gitx', 'a/.vscodex/b', 'x.envrc', 'my.git', 'claude/x', 'mcp.json', '.husky.md', 'npmrc', 'pre-commit-config.yaml', 'claude.mdx', 'agents/x.md', 'cursor/x', 'yarnrc.yml', 'mise.json', 'devcontainer/x'];

test("isFlagged: every D7 path, at any depth, in any case and Unicode form", () => {
  assert.deepEqual(FLAGGED.filter((p) => !isFlagged(p)), []);
});

test("isFlagged: ordinary paths are not flagged", () => {
  assert.deepEqual(ORDINARY.filter((p) => isFlagged(p)), []);
});

test("cleanGitEnv keeps only its own four GIT_ variables and the rest of the environment", () => {
  const saved = { ...process.env };
  Object.assign(process.env, { GIT_DIR: "/x", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "c",
    GIT_CONFIG_PARAMETERS: "'a.b'='c'", GIT_EXTERNAL_DIFF: "/x", DS_KEEP: "1" });
  try {
    const e = cleanGitEnv();
    assert.deepEqual(Object.keys(e).filter((k) => k.startsWith("GIT_")).sort().map((k) => `${k}=${e[k]}`),
      ["GIT_ATTR_NOSYSTEM=1", "GIT_CONFIG_COUNT=0", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1"]);
    assert.equal(e.DS_KEEP, "1");
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});
