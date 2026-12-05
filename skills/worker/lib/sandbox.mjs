// The worker sandbox on macOS: a worker run's `opencode run` and `--verify` start through
// sandbox-exec with skills/worker/sandbox/worker.sb, which says what they may write and reach.
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { opencode as runOpencode } from "./opencode-cli.mjs";
import { providerBaseUrl } from "./direct-call.mjs";
// The endpoint OpenCode reaches for the model, so the sandbox can allow its port: the provider's baseURL, or a hosted
// provider over https. DS_MODEL_ENDPOINT is for direct only and says nothing about OpenCode.
export function workerEndpoint(model) {
    return providerBaseUrl(model.split("/")[0] ?? "") || "https://provider.invalid";
}
const NONE = "/var/empty/.ds-worker-none";
const PROFILE = fileURLToPath(new URL("../sandbox/worker.sb", import.meta.url));
// Seatbelt compares real paths: a linked folder is allowed through what it points to.
export function sandboxPaths(dir, stateDir, endpoint) {
    const opencode = join(stateDir, "opencode");
    mkdirSync(opencode, { recursive: true });
    const git = (what) => {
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
        // macOS tools such as mktemp write here whatever $TMPDIR says.
        userTmp: realpathSync(spawnSync("getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).stdout.trim() || tmpdir()),
        // A linked worktree has a .git of its own and keeps its objects in the main repository's.
        dotGit: top === null ? null : join(realpathSync(top), ".git"),
        gitDir: gitDir === null ? null : realpathSync(gitDir),
        gitCommon: common !== null && gitDir !== null && realpathSync(common) !== realpathSync(gitDir) ? realpathSync(common) : null,
        modelPort: Number(url.port) || (url.protocol === "https:" ? 443 : 80),
        servicePort: Number(/^https?:\/\/[^/]+:(\d+)/.exec(runOpencode(["service", "status"]).stdout.split("\n")[0] ?? "")?.[1]) || null,
    };
}
export function sandboxCommand(command, paths) {
    // Seatbelt refuses an empty parameter. NONE stands for "no such folder": nothing is there to allow or deny.
    // (Not /dev/null: a deny rule with it would close /dev/null itself.)
    const params = { DIR: paths.dir, OPENCODE: paths.opencode, TMP: paths.tmp, USERTMP: paths.userTmp, DOTGIT: paths.dotGit ?? NONE,
        GITDIR: paths.gitDir ?? NONE, GITCOMMON: paths.gitCommon ?? NONE, PORT: String(paths.modelPort),
        SERVICEPORT: String(paths.servicePort ?? 1) };
    return ["sandbox-exec", ...Object.entries(params).flatMap(([key, value]) => ["-D", `${key}=${value}`]), "-f", PROFILE, ...command];
}
// null when sandbox-exec ran /usr/bin/true, else the reason.
export function sandboxProblem(paths) {
    const probe = sandboxCommand(["/usr/bin/true"], paths);
    const check = spawnSync(probe[0] ?? "", probe.slice(1), { encoding: "utf8", maxBuffer: Infinity });
    if (check.status === 0)
        return null;
    const first = (check.stderr ?? "").split("\n")[0] ?? "";
    return first !== "" ? first : `exit ${check.status ?? 127}`;
}
// OpenCode's own folders, moved where the sandbox lets it write.
export function sandboxEnv(paths) {
    return {
        XDG_DATA_HOME: join(paths.opencode, "data"),
        XDG_STATE_HOME: join(paths.opencode, "state"),
    };
}
