// Each node:test file runs in a separate process. Keep routing, auth and the
// trusted home independent of the invoking user's profile.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";

for (const key of Object.keys(process.env)) {
  if (key.startsWith("DS_") && key !== "DS_PROPERTY_RUNS") delete process.env[key];
}
const home = mkdtempSync(join(tmpdir(), "ds-test-home-"));
after(() => rmSync(home, { recursive: true, force: true }));
process.env.HOME = home;
if (process.platform === "win32") process.env.USERPROFILE = home;
delete process.env.XDG_CONFIG_HOME;
delete process.env.XDG_STATE_HOME;
const os = createRequire(import.meta.url)("node:os") as typeof import("node:os");
const userInfo = os.userInfo;
os.userInfo = (() => ({ ...userInfo(), homedir: process.env.HOME ?? home })) as typeof userInfo;
syncBuiltinESMExports();
