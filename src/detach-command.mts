import { buildRedactor, collectSecretValues } from "./config.mts";
import type { ConfigSnapshot } from "./config.mts";
import { SAFE_ENV_NAME_RE } from "./detach-meta.mts";
import type { DetachedMetadata } from "./detach-meta.mts";
import { redactStatusPayloadJson } from "./detach-result-format.mts";
import { DetachRefusalError } from "./detach-runs.mts";

export type SubcommandContext = {
  cwd: string;
  snapshot: ConfigSnapshot;
  env?: NodeJS.ProcessEnv;
  stdout?: Pick<NodeJS.WritableStream, "write">;
  stderr?: Pick<NodeJS.WritableStream, "write">;
  onHelp?: () => never;
};

export function maskFlag(arg: string): string {
  const eq = arg.indexOf("=");
  return eq >= 0 ? `${arg.slice(0, eq)}=...` : arg;
}

export function parseRunArgs(command: "status" | "cancel", args: string[], ctx: SubcommandContext) {
  let runArg = "";
  let json = false;
  for (const arg of args) {
    if (arg === "-h" || arg === "--help") {
      if (ctx.onHelp) ctx.onHelp();
      throw new DetachRefusalError("", 2);
    } else if (arg === "--json") {
      json = true;
    } else if (arg.startsWith("-")) {
      throw new DetachRefusalError(`${command}: unknown option '${maskFlag(arg)}'`, 2);
    } else if (runArg !== "") {
      throw new DetachRefusalError(`${command}: give one run`, 2);
    } else {
      runArg = arg;
    }
  }
  if (runArg === "") {
    throw new DetachRefusalError(`${command}: give the run ID or path`, 2);
  }
  return { runArg, json };
}

export function buildSubcommandRedactor(
  snapshot: ConfigSnapshot,
  env: NodeJS.ProcessEnv,
  meta: DetachedMetadata | null,
): (s: string) => string {
  const extra: string[] = [];
  if (meta?.api_key_env && SAFE_ENV_NAME_RE.test(meta.api_key_env)) {
    const val = Object.hasOwn(env, meta.api_key_env) ? env[meta.api_key_env] : undefined;
    if (typeof val === "string" && val !== "") extra.push(val);
  }
  return buildRedactor(collectSecretValues(snapshot, env, extra));
}

export function formatJsonRedacted(value: unknown, redact: (s: string) => string): string {
  return `${JSON.stringify(redactStatusPayloadJson(value, redact), null, 2)}\n`;
}
