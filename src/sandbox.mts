import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { opencode as runOpencode } from "./opencode-cli.mts";
import { providerBaseUrl } from "./direct-call.mts";

export type SandboxPaths = { work: string; tmp: string; userTmp: string; opencode: string; run: string; target: string;
  modelPort: number; servicePort: number };

const LAUNCHER = "/usr/bin/sandbox-exec";
const MANAGED_SERVICE_PORT = 49374;
const PROFILE = fileURLToPath(new URL("../sandbox/worker.sb", import.meta.url));

export function workerEndpoint(model: string, cwd: string): string {
  return providerBaseUrl(model.split("/")[0] ?? "", cwd) || "https://provider.invalid";
}

export function loadProfile(): string {
  try {
    return readFileSync(PROFILE, "utf8");
  } catch {
    return "";
  }
}

function userTmp(fallback: string): string {
  const named = (spawnSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).stdout ?? "").trim();
  if (!named.startsWith("/")) return fallback;
  try {
    const real = realpathSync(named);
    return real === "/" ? fallback : real;
  } catch {
    return fallback;
  }
}

function servicePort(): number {
  const status = runOpencode(["service", "status"]);
  const port = Number(/^https?:\/\/[^/]+:(\d+)/.exec(status.stdout.split("\n")[0] ?? "")?.[1]);
  return status.ok && Number.isInteger(port) && port > 0 && port < 65536 ? port : MANAGED_SERVICE_PORT;
}

export function sandboxPaths(run: string, endpoint: string, target: string): SandboxPaths {
  const url = new URL(endpoint);
  const tmp = realpathSync(join(run, "tmp"));
  return {
    work: realpathSync(join(run, "work")),
    tmp,
    userTmp: userTmp(tmp),
    opencode: realpathSync(join(run, "opencode")),
    run: realpathSync(run),
    target: realpathSync(target),
    modelPort: Number(url.port) || (url.protocol === "https:" ? 443 : 80),
    servicePort: servicePort(),
  };
}

export function sandboxCommand(command: string[], paths: SandboxPaths, profile: string): string[] {
  const params = { WORK: paths.work, TMP: paths.tmp, USERTMP: paths.userTmp, OPENCODE: paths.opencode, RUNS: dirname(paths.run),
    TARGET: paths.target, PORT: String(paths.modelPort), SERVICEPORT: String(paths.servicePort) };
  return [LAUNCHER, ...Object.entries(params).flatMap(([key, value]) => ["-D", `${key}=${value}`]), "-p", profile, ...command];
}

export function sandboxProblem(paths: SandboxPaths, profile: string): string | null {
  if (profile === "") return `cannot read ${PROFILE}`;
  const probe = sandboxCommand(["/usr/bin/true"], paths, profile);
  const check = spawnSync(probe[0] ?? "", probe.slice(1), { encoding: "utf8", maxBuffer: Infinity });
  if (check.status === 0) return null;
  const first = (check.stderr ?? "").split("\n")[0] ?? "";
  return first !== "" ? first : `exit ${check.status ?? 127}`;
}

export function sandboxEnv(paths: SandboxPaths): Record<string, string> {
  return {
    TMPDIR: paths.tmp,
    XDG_DATA_HOME: join(paths.opencode, "data"),
    XDG_STATE_HOME: join(paths.opencode, "state"),
  };
}
