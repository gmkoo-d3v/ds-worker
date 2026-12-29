import "./isolated-env.mts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ToolchainRefusalError,
  buildSanitizedPath,
  buildV3SandboxCommand,
  deriveToolchains,
  escapeSbplString,
  loadV3Profile,
  userSecretDenyPaths,
} from "../../src/sandbox.mts";

test("escapeSbplString escapes quotes and backslashes and rejects control chars", () => {
  assert.equal(escapeSbplString('/a/b"c\\d'), '/a/b\\"c\\\\d');
  assert.throws(() => escapeSbplString("/a\nb"), ToolchainRefusalError);
  assert.throws(() => escapeSbplString("/a\0b"), ToolchainRefusalError);
  assert.throws(() => escapeSbplString("/a\tb"), ToolchainRefusalError);
});

test("all 3 v3 Seatbelt profiles load with 6-stage order and no blanket file-read* or sysctl-read", () => {
  for (const kind of ["reader", "worker", "helper"] as const) {
    const text = loadV3Profile(kind);
    assert.ok(text.length > 100, kind);
    const lines = text.split("\n").filter(Boolean);
    assert.equal(lines[0], "(version 1)", kind);
    assert.equal(lines[1], '(deny default (with message "ds-worker"))', kind);
    assert.equal(lines.includes("(allow file-read*)"), false, `${kind} must not have blanket file-read*`);
    assert.equal(lines.includes("(allow sysctl-read)"), false, `${kind} must not have blanket sysctl-read`);
    const denyStateIdx = text.indexOf('(deny file-read* (subpath (param "STATE_DIR"))');
    const stage4Idx = text.indexOf("; @STAGE4_DYNAMIC");
    const stage6Idx = text.indexOf('(deny file-read* (subpath "/usr/local/etc")');
    assert.ok(denyStateIdx > 0 && stage4Idx > denyStateIdx && stage6Idx > stage4Idx, `${kind} stage ordering`);
  }
});

test("deriveToolchains short-circuits fixed system roots and rejects broad/sensitive ancestors", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-sb-tc-")));
  const stateDir = join(root, "state");
  const badHomeLike = join(root, "bad-home");
  const badBin = join(badHomeLike, "bin");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(badBin, { recursive: true });
  const fakeBin = join(badBin, "node");
  writeFileSync(fakeBin, "#!/bin/sh\n");
  chmodSync(fakeBin, 0o755);

  try {
    // Fixed system roots short-circuit to empty extraRoots
    if (process.platform === "darwin") {
      const sysTc = deriveToolchains({
        stateDir,
        execPath: "/opt/homebrew/bin/node",
        envPath: "/opt/homebrew/bin:/usr/bin:/bin",
        platform: "darwin",
      });
      assert.deepEqual(sysTc.extraRoots, []);
    }

    // Derived root overlapping stateDir MUST throw
    const insideState = join(stateDir, "tools", "bin");
    mkdirSync(insideState, { recursive: true });
    const stateBin = join(insideState, "node");
    writeFileSync(stateBin, "#!/bin/sh\n");
    chmodSync(stateBin, 0o755);
    assert.throws(
      () => deriveToolchains({ stateDir, execPath: stateBin, envPath: "/usr/bin:/bin", platform: "darwin" }),
      (err: unknown) => err instanceof ToolchainRefusalError || err === undefined,
    );

    // Non-overlapping external toolchain with bin/ + lib/ derives version root cleanly
    const nvmRoot = join(root, "nvm-v22");
    mkdirSync(join(nvmRoot, "bin"), { recursive: true });
    mkdirSync(join(nvmRoot, "lib"), { recursive: true });
    const nvmNode = join(nvmRoot, "bin", "node");
    writeFileSync(nvmNode, "#!/bin/sh\n");
    chmodSync(nvmNode, 0o755);
    const nvmTc = deriveToolchains({ stateDir, execPath: nvmNode, envPath: "/usr/bin:/bin", platform: "darwin" });
    assert.ok(nvmTc.extraRoots.includes(nvmRoot));

    // Linux never emits Seatbelt extra roots
    const linuxTc = deriveToolchains({ stateDir, execPath: nvmNode, envPath: "/usr/bin:/bin", platform: "linux" });
    assert.deepEqual(linuxTc.extraRoots, []);

    // buildSanitizedPath excludes work/tmp/fakeHome and preserves fixed/extra bins
    const workDir = join(root, "work");
    const tmpDir = join(root, "tmp");
    const fakeHome = join(root, "home");
    const p = buildSanitizedPath({
      resolvedBins: ["/opt/homebrew/bin/node", join(workDir, "evil")],
      extraRoots: [nvmRoot],
      workDir,
      tmpDir,
      fakeHome,
      seatbeltActive: true,
    });
    assert.ok(p.includes(`${nvmRoot}/bin`));
    assert.ok(!p.includes(workDir));
    assert.ok(p.endsWith("/usr/bin:/bin:/usr/sbin:/sbin"));

    // buildV3SandboxCommand emits loopback rules ONLY when worker + verifyNetwork=loopback
    const builtNone = buildV3SandboxCommand(["/usr/bin/true"], {
      kind: "worker",
      stateDir,
      runDir: join(stateDir, "runs", "r1"),
      workDir,
      tmpDir,
      fakeHome,
      extraRoots: [],
      resolvedBins: [],
    });
    assert.ok(!builtNone.profileText.includes("network-outbound"));
    assert.ok(userSecretDenyPaths().some((d) => d.endsWith("/.ssh")));

    const builtLoop = buildV3SandboxCommand(["/usr/bin/true"], {
      kind: "worker",
      stateDir,
      runDir: join(stateDir, "runs", "r1"),
      workDir,
      tmpDir,
      fakeHome,
      extraRoots: [],
      resolvedBins: [],
      verifyNetwork: "loopback",
    });
    assert.ok(builtLoop.profileText.includes('(allow network-outbound (remote tcp "localhost:*"))'));

    // r02 regressions:
    // 1. '$' replacement patterns in extraRoots must NOT duplicate SBPL rules or leak markers
    const trickyRoot = join(root, "dir$&p$`q$'r");
    const builtTricky = buildV3SandboxCommand(["/usr/bin/true"], {
      kind: "worker",
      stateDir,
      runDir: join(stateDir, "runs", "r1"),
      workDir,
      tmpDir,
      fakeHome,
      extraRoots: [trickyRoot],
      resolvedBins: [],
    });
    assert.equal((builtTricky.profileText.match(/\(deny default/g) ?? []).length, 1);
    assert.equal(builtTricky.profileText.includes("@STAGE"), false);

    // 2. /tmp/node -> /private/tmp MUST be refused on macOS
    if (process.platform === "darwin") {
      assert.throws(
        () => deriveToolchains({ stateDir, execPath: "/tmp/nonexistent-node-r02", envPath: "/usr/bin:/bin", platform: "darwin" }),
        ToolchainRefusalError,
      );
    }

    // 3. Directory named 'tsc' on PATH must be ignored by findBinaryOnPath
    const dirBin = join(root, "dirbin");
    mkdirSync(join(dirBin, "tsc"), { recursive: true });
    const dirTc = deriveToolchains({ stateDir, execPath: "/opt/homebrew/bin/node", envPath: `${dirBin}:/usr/bin:/bin`, platform: "darwin" });
    assert.equal(dirTc.resolvedBins.some((b) => b.includes("dirbin")), false);
    assert.equal(dirTc.extraRoots.some((r) => r.includes("dirbin")), false);

    // 4. Symlink <extraRoot>/bin -> <untrusted> must be excluded by buildSanitizedPath
    const symExtra = join(root, "sym-extra");
    const untrustedDir = join(root, "untrusted-bin");
    mkdirSync(symExtra, { recursive: true });
    mkdirSync(untrustedDir, { recursive: true });
    symlinkSync(untrustedDir, join(symExtra, "bin"));
    const symPath = buildSanitizedPath({
      resolvedBins: [],
      extraRoots: [symExtra],
      seatbeltActive: true,
    });
    assert.equal(symPath.includes(symExtra), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
