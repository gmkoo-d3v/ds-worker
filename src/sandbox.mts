import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { opencode as runOpencode } from "./opencode-cli.mts";
import { providerBaseUrl } from "./direct-call.mts";

export type SandboxPaths = { dir: string; opencode: string; tmp: string; userTmp: string; dotGit: string | null; gitDir: string | null;
  gitCommon: string | null; modelPort: number; servicePort: number | null };

export function workerEndpoint(model: string): string {
  return providerBaseUrl(model.split("/")[0] ?? "") || "https://provider.invalid";
}

const NONE = "/var/empty/.ds-worker-none";
const PROFILE = fileURLToPath(new URL("../sandbox/worker.sb", import.meta.url));

export function sandboxPaths(dir: string, stateDir: string, endpoint: string): SandboxPaths {
  const opencode = join(stateDir, "opencode");
  mkdirSync(opencode, { recursive: true });
  const git = (what: string): string | null => {
    const run = spawnSync("git", ["-C", dir, "rev-parse", what], { encoding: "utf8", maxBuffer: Infinity });
    return run.status === 0 ? resolve(dir, run.stdout.trim()) : null;
  };
  const common = git("--git-common-dir");
  const gitDir = git("--absolute-git-dir");
  const top = git("--show-toplevel");
  const url = new URL(endpoint);
  return {
    dir: realpathSync(dir),
    opencode: realpathSync(opencode),
    tmp: realpathSync(tmpdir()),
    userTmp: realpathSync(spawnSync("getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).stdout.trim() || tmpdir()),
    dotGit: top === null ? null : join(realpathSync(top), ".git"),
    gitDir: gitDir === null ? null : realpathSync(gitDir),
    gitCommon: common !== null && gitDir !== null && realpathSync(common) !== realpathSync(gitDir) ? realpathSync(common) : null,
    modelPort: Number(url.port) || (url.protocol === "https:" ? 443 : 80),
    servicePort: Number(/^https?:\/\/[^/]+:(\d+)/.exec(runOpencode(["service", "status"]).stdout.split("\n")[0] ?? "")?.[1]) || null,
  };
}

export function sandboxCommand(command: string[], paths: SandboxPaths): string[] {
  const params = { DIR: paths.dir, OPENCODE: paths.opencode, TMP: paths.tmp, USERTMP: paths.userTmp, DOTGIT: paths.dotGit ?? NONE,
    GITDIR: paths.gitDir ?? NONE, GITCOMMON: paths.gitCommon ?? NONE, PORT: String(paths.modelPort),
    SERVICEPORT: String(paths.servicePort ?? 1) };
  return ["sandbox-exec", ...Object.entries(params).flatMap(([key, value]) => ["-D", `${key}=${value}`]), "-f", PROFILE, ...command];
}

export function sandboxProblem(paths: SandboxPaths): string | null {
  const probe = sandboxCommand(["/usr/bin/true"], paths);
  const check = spawnSync(probe[0] ?? "", probe.slice(1), { encoding: "utf8", maxBuffer: Infinity });
  if (check.status === 0) return null;
  const first = (check.stderr ?? "").split("\n")[0] ?? "";
  return first !== "" ? first : `exit ${check.status ?? 127}`;
}

export function sandboxEnv(paths: SandboxPaths): Record<string, string> {
  return {
    XDG_DATA_HOME: join(paths.opencode, "data"),
    XDG_STATE_HOME: join(paths.opencode, "state"),
  };
}
