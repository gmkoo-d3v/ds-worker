// The worker sandbox on macOS: a worker run's `opencode run` and `--verify` start through
// sandbox-exec with skills/worker/sandbox/worker.sb, which says what they may write and reach.
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Key } from "./config.mts";
import { providerBaseUrl } from "./direct-call.mts";

export type SandboxPaths = { dir: string; opencode: string; tmp: string; userTmp: string; gitCommon: string | null; modelPort: number };

// The endpoint a run reaches, so the sandbox can allow its port.
export function workerEndpoint(config: Record<Key, string>, model: string): string {
  const provider = model.split("/")[0] ?? "";
  return config.DS_MODEL_ENDPOINT || providerBaseUrl(provider) || "https://provider.invalid";
}

const PROFILE = fileURLToPath(new URL("../sandbox/worker.sb", import.meta.url));

// Seatbelt compares real paths: a linked folder is allowed through what it points to.
export function sandboxPaths(dir: string, stateDir: string, endpoint: string): SandboxPaths {
  const opencode = join(stateDir, "opencode");
  mkdirSync(opencode, { recursive: true });
  const git = (what: string): string | null => {
    const run = spawnSync("git", ["-C", dir, "rev-parse", what], { encoding: "utf8", maxBuffer: Infinity });
    return run.status === 0 ? resolve(dir, run.stdout.trim()) : null;
  };
  const common = git("--git-common-dir");
  const url = new URL(endpoint);
  return {
    dir: realpathSync(dir),
    opencode: realpathSync(opencode),
    tmp: realpathSync(tmpdir()),
    // macOS tools such as mktemp write here whatever $TMPDIR says.
    userTmp: realpathSync(spawnSync("getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).stdout.trim() || tmpdir()),
    // A linked worktree has a .git of its own and keeps its objects in the main repository's.
    gitCommon: common !== null && common !== git("--git-dir") ? realpathSync(common) : null,
    modelPort: Number(url.port) || (url.protocol === "https:" ? 443 : 80),
  };
}

export function sandboxCommand(command: string[], paths: SandboxPaths): string[] {
  // Seatbelt refuses an empty parameter; /dev/null is already writable, so it allows nothing more.
  const params = { DIR: paths.dir, OPENCODE: paths.opencode, TMP: paths.tmp, USERTMP: paths.userTmp, GITCOMMON: paths.gitCommon ?? "/dev/null", PORT: String(paths.modelPort) };
  return ["sandbox-exec", ...Object.entries(params).flatMap(([key, value]) => ["-D", `${key}=${value}`]), "-f", PROFILE, ...command];
}

// null when sandbox-exec ran /usr/bin/true, else the reason.
export function sandboxProblem(paths: SandboxPaths): string | null {
  const probe = sandboxCommand(["/usr/bin/true"], paths);
  const check = spawnSync(probe[0] ?? "", probe.slice(1), { encoding: "utf8", maxBuffer: Infinity });
  if (check.status === 0) return null;
  const first = (check.stderr ?? "").split("\n")[0] ?? "";
  return first !== "" ? first : `exit ${check.status ?? 127}`;
}

// OpenCode installs npm plugins into its cache at start, and inside the sandbox the registry cannot
// be reached: it waited 70 s for each run, then ran without them (measured). Copy the user's installed
// plugins in first, from outside. Only sandboxed runs use this copy, so nothing written there reaches
// a run without the sandbox; --delete undoes what a run added.
export function seedPluginCache(paths: SandboxPaths): void {
  const from = join(process.env.XDG_CACHE_HOME || join(process.env.HOME ?? "", ".cache"), "opencode", "npm");
  const to = join(paths.opencode, "cache", "opencode", "npm");
  if (!statSync(from, { throwIfNoEntry: false })?.isDirectory()) return;
  mkdirSync(to, { recursive: true });
  spawnSync("rsync", ["-a", "--delete", `${from}/`, `${to}/`], { stdio: "ignore" });
}

// OpenCode's own folders, moved where the sandbox lets it write.
export function sandboxEnv(paths: SandboxPaths): Record<string, string> {
  return {
    XDG_DATA_HOME: join(paths.opencode, "data"),
    XDG_STATE_HOME: join(paths.opencode, "state"),
    XDG_CACHE_HOME: join(paths.opencode, "cache"),
  };
}
