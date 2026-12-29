import { dirname } from "node:path";

export const LAUNCHER = "/usr/bin/sandbox-exec";

export function ancestors(p) {
  const out = [];
  let cur = dirname(p);
  while (cur !== "/" && cur !== ".") {
    out.push(cur);
    cur = dirname(cur);
  }
  return out;
}

export function buildProfile(base, work, tmp, toolchain) {
  const meta = [...new Set([...ancestors(work), ...ancestors(tmp), ...ancestors(toolchain)])];
  const extra = meta.map((p) => `(allow file-read-metadata (literal ${JSON.stringify(p)}))`).join("\n");
  return `${base}\n${extra}\n`;
}

export function filterEnv(parentEnv, tmp, pathValue) {
  void parentEnv; // strict allowlist: never spread caller env
  return {
    PATH: pathValue,
    HOME: `${tmp}/home`,
    XDG_CONFIG_HOME: `${tmp}/xdg`,
    LANG: "C.UTF-8",
    TMPDIR: tmp,
    GIT_CONFIG_NOSYSTEM: "1",
    OPENSSL_CONF: "/dev/null",
  };
}
