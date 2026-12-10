import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { opencode as runOpencode } from "./opencode-cli.mts";
import { parseEndpoint, providerBaseUrl } from "./direct-call.mts";

export type SandboxPaths = { work: string; tmp: string; opencode: string; shims: string; run: string; modelPort: number;
  remote: string; servicePort: number };

const LAUNCHER = "/usr/bin/sandbox-exec";
const PROBE_TIMEOUT = 10000;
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

const MKTEMP = `#!/bin/sh
dir="\${TMPDIR:-/tmp}"
dir="\${dir%/}"
bare=1
d=
q=
p=
t=
for arg in "$@"; do
  case "$arg" in
    --) bare=; break ;;
    -d) d=-d ;;
    -q) q=-q ;;
    -dq|-qd) d=-d; q=-q ;;
    *) bare= ;;
  esac
  case "$arg" in
    --tmpdir*|-p*|-[dqu]p*|-[dqu][dqu]p*|-[dqu][dqu][dqu]p*) p=1 ;;
    -t*|-[dqu]t*|-[dqu][dqu]t*|-[dqu][dqu][dqu]t*) t=1 ;;
  esac
done
[ -z "$bare" ] || exec /usr/bin/mktemp $d $q "$dir/tmp.XXXXXXXXXX"
[ -z "$t" ] || [ -n "$p" ] || exec /usr/bin/mktemp -p "$dir" "$@"
exec /usr/bin/mktemp "$@"
`;

function shims(run: string): string {
  const dir = join(run, "bin");
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const mktemp = join(dir, "mktemp");
  writeFileSync(mktemp, MKTEMP, { mode: 0o755 });
  chmodSync(mktemp, 0o755);
  return realpathSync.native(dir);
}

function servicePort(): number {
  const status = runOpencode(["service", "status"]);
  const port = Number(/^https?:\/\/[^/]+:(\d+)/.exec(status.stdout.split("\n")[0] ?? "")?.[1]);
  return status.ok && Number.isInteger(port) && port > 0 && port < 65536 ? port : MANAGED_SERVICE_PORT;
}

export function sandboxPaths(run: string, endpoint: string): SandboxPaths {
  const parsed = parseEndpoint(endpoint);
  if (parsed === null) throw new Error("model endpoint must be an http:// or https:// URL with a valid host and port");
  return {
    work: realpathSync.native(join(run, "work")),
    tmp: realpathSync.native(join(run, "tmp")),
    opencode: realpathSync.native(join(run, "opencode")),
    shims: shims(run),
    run: realpathSync.native(run),
    modelPort: parsed.port,
    remote: `${parsed.loopback ? "localhost" : "*"}:${parsed.port}`,
    servicePort: servicePort(),
  };
}

export function sandboxCommand(command: string[], paths: SandboxPaths, profile: string): string[] {
  const params = { WORK: paths.work, TMP: paths.tmp, OPENCODE: paths.opencode, REMOTE: paths.remote,
    SERVICEPORT: String(paths.servicePort) };
  return [LAUNCHER, ...Object.entries(params).flatMap(([key, value]) => ["-D", `${key}=${value}`]), "-p", profile, ...command];
}

export function sandboxProblem(paths: SandboxPaths, profile: string): string | null {
  if (profile === "") return `cannot read ${PROFILE}`;
  const probe = sandboxCommand(["/usr/bin/true"], paths, profile);
  const check = spawnSync(probe[0] ?? "", probe.slice(1), { ...{ detached: true }, encoding: "utf8", maxBuffer: Infinity, timeout: PROBE_TIMEOUT, killSignal: "SIGKILL" });
  if (check.status === 0) return null;
  const code = (check.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ETIMEDOUT") return `the sandbox probe did not finish in ${PROBE_TIMEOUT / 1000} s`;
  if (code === "ENOENT" && process.platform !== "darwin") return "DS_WORKER_SANDBOX=on needs macOS (sandbox-exec)";
  const first = (check.stderr ?? "").split("\n")[0] ?? "";
  return first !== "" ? first : `exit ${check.status ?? 127}`;
}

export function runEnv(run: string): Record<string, string> {
  const real = realpathSync.native(run);
  return {
    TMPDIR: join(real, "tmp"),
    XDG_DATA_HOME: join(real, "opencode", "data"),
    XDG_STATE_HOME: join(real, "opencode", "state"),
  };
}

export function sandboxEnv(paths: SandboxPaths): Record<string, string> {
  return {
    ...runEnv(paths.run),
    PATH: `${paths.shims}:${process.env.PATH ?? "/usr/bin:/bin"}`,
  };
}
