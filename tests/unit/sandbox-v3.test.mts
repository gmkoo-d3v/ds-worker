import "./isolated-env.mts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { buildNonSandboxEnv, getCachedToolchains } from "../../src/hands/hands-env.mts";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
  FIXED_LINUX_SYSTEM_READ_ROOTS,
  ToolchainRefusalError,
  buildBwrapSandboxCommand,
  buildSanitizedPath,
  buildSeatbeltSandboxCommand,
  buildV3SandboxCommand,
  bwrapStatusHasChildPid,
  deriveToolchains,
  escapeSbplString,
  isOsSandboxSupportedPlatform,
  launchRefusal,
  loadV3Profile,
  sandboxBackendForPlatform,
  userSecretDenyPaths,
} from "../../src/sandbox/sandbox.mts";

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

type LocalHomeFixture = {
  root: string;
  localDir: string;
  localBin: string;
  localLib: string;
  localNode: string;
  evilNode: string;
  optNode: string;
  optNodeDir: string;
  optNodeBin: string;
};

async function withLocalHomeFixture(fn: (f: LocalHomeFixture) => void): Promise<void> {
  const { createRequire, syncBuiltinESMExports } = await import("node:module");
  const req = createRequire(import.meta.url);
  const osCjs = req("node:os") as typeof import("node:os");
  const realInfo = osCjs.userInfo();
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-unit-local-root-")));
  const fakeHome = join(root, "home");
  const localDir = join(fakeHome, ".local");
  const localBin = join(localDir, "bin");
  const localLib = join(localDir, "lib");
  const shareBin = join(localDir, "share", "evil", "bin");
  const optNodeDir = join(localDir, "opt", "node");
  const optNodeBin = join(optNodeDir, "bin");
  mkdirSync(localBin, { recursive: true });
  mkdirSync(localLib, { recursive: true });
  mkdirSync(shareBin, { recursive: true });
  mkdirSync(optNodeBin, { recursive: true });
  mkdirSync(join(optNodeDir, "lib"), { recursive: true });
  mkdirSync(join(localDir, "state", "ds-worker"), { recursive: true });
  writeFileSync(join(localDir, "share", "secret.txt"), "secret\n");
  const localNode = join(localBin, "node");
  const evilNode = join(shareBin, "node");
  const optNode = join(optNodeBin, "node");
  for (const p of [localNode, evilNode, optNode]) {
    writeFileSync(p, "#!/bin/sh\n");
    chmodSync(p, 0o755);
  }
  const origUserInfo = osCjs.userInfo;
  osCjs.userInfo = (() => ({ ...realInfo, homedir: fakeHome })) as typeof osCjs.userInfo;
  syncBuiltinESMExports();
  try {
    fn({ root, localDir, localBin, localLib, localNode, evilNode, optNode, optNodeDir, optNodeBin });
  } finally {
    osCjs.userInfo = origUserInfo;
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  }
}

test("deriveToolchains keeps ~/.local/bin narrow under default ~/.local/state stateDir", async () => {
  await withLocalHomeFixture(({ localDir, localBin, localNode }) => {
    const defaultState = join(localDir, "state", "ds-worker");
    const defaultTc = deriveToolchains({ stateDir: defaultState, execPath: localNode, envPath: "/usr/bin:/bin", platform: "linux" });
    assert.deepEqual(defaultTc.extraRoots, [localBin]);
  });
});

test("deriveToolchains keeps ~/.local/bin narrow under external stateDir without exposing ~/.local/share", async () => {
  await withLocalHomeFixture(({ root, localDir, localBin, localNode }) => {
    const externalState = join(root, "external-state");
    mkdirSync(externalState, { recursive: true });
    const externalTc = deriveToolchains({ stateDir: externalState, execPath: localNode, envPath: "/usr/bin:/bin", platform: "linux" });
    assert.deepEqual(externalTc.extraRoots, [localBin]);
    assert.equal(externalTc.extraRoots.some((r) => r.includes(join(localDir, "share"))), false);
  });
});

test("deriveToolchains follows symlinked ~/.local/bin/node to ~/.local/opt/node/bin/node", async () => {
  await withLocalHomeFixture(({ root, localBin, optNode, optNodeDir, optNodeBin }) => {
    const externalState = join(root, "external-state");
    mkdirSync(externalState, { recursive: true });
    const symlinkBin = join(localBin, "symnode");
    if (process.platform === "win32") {
      symlinkSync(optNodeBin, symlinkBin, "junction");
    } else {
      symlinkSync(optNode, symlinkBin);
    }
    const symlinkTc = deriveToolchains({ stateDir: externalState, execPath: symlinkBin, envPath: "/usr/bin:/bin", platform: "linux" });
    assert.deepEqual(symlinkTc.extraRoots, [optNodeDir]);
  });
});

test("deriveToolchains refuses a binary inside ~/.local/share/evil/bin/node", async () => {
  await withLocalHomeFixture(({ root, evilNode }) => {
    const externalState = join(root, "external-state");
    mkdirSync(externalState, { recursive: true });
    assert.throws(
      () => deriveToolchains({ stateDir: externalState, execPath: evilNode, envPath: "/usr/bin:/bin", platform: "linux" }),
      ToolchainRefusalError,
    );
  });
});

test("deriveToolchains narrows npm-global prefix under ~/.local for default and external stateDir", async () => {
  await withLocalHomeFixture(({ root, localDir, localBin, localLib, localNode }) => {
    const nmRoot = join(localLib, "node_modules");
    const tsBinDir = join(nmRoot, "typescript", "bin");
    const tsBin = join(tsBinDir, "tsc");
    const scopedPkg = join(nmRoot, "@typescript", "typescript-linux-x64");
    mkdirSync(tsBinDir, { recursive: true });
    mkdirSync(scopedPkg, { recursive: true });
    writeFileSync(tsBin, "#!/bin/sh\n");
    chmodSync(tsBin, 0o755);
    writeFileSync(join(scopedPkg, "package.json"), "{}\n");
    const tscLink = join(localBin, "tsc");
    if (process.platform === "win32") {
      symlinkSync(tsBinDir, tscLink, "junction");
    } else {
      symlinkSync("../lib/node_modules/typescript/bin/tsc", tscLink);
    }
    const defaultState = join(localDir, "state", "ds-worker");
    const externalState = join(root, "external-state");
    mkdirSync(externalState, { recursive: true });
    for (const stateDir of [defaultState, externalState]) {
      const tc = deriveToolchains({
        stateDir,
        execPath: process.platform === "win32" ? tscLink : localNode,
        envPath: `${localBin}:/usr/bin:/bin`,
        platform: "linux",
      });
      assert.ok(tc.extraRoots.includes(nmRoot), JSON.stringify(tc.extraRoots));
      assert.ok(tc.extraRoots.includes(localBin), JSON.stringify(tc.extraRoots));
      assert.equal(tc.extraRoots.includes(localDir), false);
      assert.equal(tc.extraRoots.includes(localLib), false);
      assert.equal(tc.extraRoots.includes(join(localDir, "share")), false);
      assert.equal(tc.resolvedBins.includes(tscLink), true);
    }
  });
});

test("deriveToolchains refuses ~/.local/lib/node_modules symlinked into ~/.local/share", async () => {
  await withLocalHomeFixture(({ root, localDir, localBin, localLib, localNode }) => {
    const shareTarget = join(localDir, "share", "evil-nm");
    const tsBinDir = join(shareTarget, "lib", "node_modules", "typescript", "bin");
    mkdirSync(tsBinDir, { recursive: true });
    const tsBin = join(tsBinDir, "tsc");
    writeFileSync(tsBin, "#!/bin/sh\n");
    chmodSync(tsBin, 0o755);
    if (process.platform === "win32") {
      symlinkSync(join(shareTarget, "lib", "node_modules"), join(localLib, "node_modules"), "junction");
    } else {
      symlinkSync(join(shareTarget, "lib", "node_modules"), join(localLib, "node_modules"));
    }
    const tscLink = join(localBin, "tsc");
    if (process.platform === "win32") {
      symlinkSync(tsBinDir, tscLink, "junction");
    } else {
      symlinkSync("../lib/node_modules/typescript/bin/tsc", tscLink);
    }
    const externalState = join(root, "external-state");
    mkdirSync(externalState, { recursive: true });
    assert.throws(
      () => deriveToolchains({ stateDir: externalState, execPath: process.platform === "win32" ? tscLink : localNode, envPath: `${localBin}:/usr/bin:/bin`, platform: "linux" }),
      ToolchainRefusalError,
    );
  });
});

test("deriveToolchains handles symlinked ~/.local -> ../pkg npm prefix and builds bwrap PATH with real bin dir", async () => {
  const { createRequire, syncBuiltinESMExports } = await import("node:module");
  const req = createRequire(import.meta.url);
  const osCjs = req("node:os") as typeof import("node:os");
  const realInfo = osCjs.userInfo();
  const origUserInfo = osCjs.userInfo;
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-unit-local-link-")));
  const caseHome = join(root, "home");
  const casePkg = join(root, "pkg");
  const realPkgBin = join(casePkg, "bin");
  const nmRoot = join(casePkg, "lib", "node_modules");
  const tsBinDir = join(nmRoot, "typescript", "bin");
  const tsTarget = join(tsBinDir, "tsc");
  const scopedPkg = join(nmRoot, "@typescript", "typescript-linux-x64");
  mkdirSync(caseHome, { recursive: true });
  mkdirSync(realPkgBin, { recursive: true });
  mkdirSync(tsBinDir, { recursive: true });
  mkdirSync(scopedPkg, { recursive: true });
  mkdirSync(join(casePkg, "share"), { recursive: true });
  writeFileSync(join(casePkg, "share", "secret.txt"), "secret\n");
  writeFileSync(tsTarget, "#!/bin/sh\n");
  chmodSync(tsTarget, 0o755);
  writeFileSync(join(scopedPkg, "package.json"), "{}\n");
  if (process.platform === "win32") {
    symlinkSync(casePkg, join(caseHome, ".local"), "junction");
    symlinkSync(tsBinDir, join(realPkgBin, "tsc"), "junction");
  } else {
    symlinkSync("../pkg", join(caseHome, ".local"));
    symlinkSync("../lib/node_modules/typescript/bin/tsc", join(realPkgBin, "tsc"));
  }
  const tscPath = join(caseHome, ".local", "bin", "tsc");
  const defaultState = join(caseHome, ".local", "state", "ds-worker");
  const externalState = join(root, "external-state");
  mkdirSync(defaultState, { recursive: true });
  mkdirSync(externalState, { recursive: true });
  osCjs.userInfo = (() => ({ ...realInfo, homedir: caseHome })) as typeof osCjs.userInfo;
  syncBuiltinESMExports();
  try {
    for (const stateDir of [defaultState, externalState]) {
      for (const pathVariant of [join(caseHome, ".local", "bin"), `${join(caseHome, ".local", "bin")}/`]) {
        const envPath = process.platform === "win32" ? pathVariant : `${pathVariant}:/usr/bin:/bin`;
        const tc = deriveToolchains({ stateDir, execPath: tscPath, envPath, platform: "linux" });
        assert.ok(tc.extraRoots.includes(realPkgBin), JSON.stringify(tc.extraRoots));
        assert.ok(tc.extraRoots.includes(nmRoot), JSON.stringify(tc.extraRoots));
        assert.equal(tc.extraRoots.includes(casePkg), false);
        assert.equal(tc.extraRoots.includes(join(caseHome, ".local")), false);
        assert.equal(tc.extraRoots.includes(join(casePkg, "share")), false);
        assert.equal(tc.extraRoots.includes(join(caseHome, ".local", "share")), false);
        assert.equal(tc.extraRoots.some((r) => r.endsWith(`${sep}bin${sep}bin`)), false);
        const sanitized = buildSanitizedPath({
          resolvedBins: tc.resolvedBins,
          extraRoots: tc.extraRoots,
          seatbeltActive: true,
          platform: "linux",
        });
        assert.ok(sanitized.includes(realPkgBin), sanitized);
        assert.equal(sanitized.includes(`${realPkgBin}${sep}bin`), false, sanitized);
        assert.equal(sanitized.includes(`${nmRoot}${sep}bin`), false, sanitized);
        if (process.platform !== "win32") {
          const runDir = join(stateDir, "runs", "r1");
          const workDir = join(runDir, "work");
          const tmpDir = join(runDir, "tmp");
          const fakeHome = join(runDir, "home");
          for (const d of [runDir, workDir, tmpDir, fakeHome]) mkdirSync(d, { recursive: true });
          const built = buildBwrapSandboxCommand(["/bin/bash", "-c", "tsc --version"], {
            kind: "worker",
            stateDir,
            runDir,
            workDir,
            tmpDir,
            fakeHome,
            cwd: workDir,
            bwrapPath: "/usr/bin/bwrap",
            extraRoots: tc.extraRoots,
            resolvedBins: tc.resolvedBins,
          });
          let pathVal = "";
          for (let i = 0; i < built.command.length; i += 1) {
            if (built.command[i] === "--setenv" && built.command[i + 1] === "PATH") {
              pathVal = built.command[i + 2] ?? "";
            }
          }
          assert.ok(pathVal.includes(realPkgBin), pathVal);
          assert.equal(pathVal.includes(`${realPkgBin}${sep}bin`), false, pathVal);
          assert.equal(pathVal.includes(`${nmRoot}${sep}bin`), false, pathVal);
          assert.ok((built.env.PATH ?? "").includes(realPkgBin));
          assert.equal((built.env.PATH ?? "").includes(`${realPkgBin}${sep}bin`), false);
        }
      }
    }
  } finally {
    osCjs.userInfo = origUserInfo;
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  }
});

test("deriveToolchains short-circuits fixed system roots and rejects broad/sensitive ancestors", { skip: process.platform === "win32" }, () => {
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

    const linuxTc = deriveToolchains({ stateDir, execPath: nvmNode, envPath: "/usr/bin:/bin", platform: "linux" });
    assert.ok(linuxTc.extraRoots.includes(nvmRoot));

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

    const builtNone = buildSeatbeltSandboxCommand(["/usr/bin/true"], {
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

    const builtLoop = buildSeatbeltSandboxCommand(["/usr/bin/true"], {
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

    const trickyRoot = join(root, "dir$&p$`q$'r");
    const builtTricky = buildSeatbeltSandboxCommand(["/usr/bin/true"], {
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

test("Linux bwrap backend: platform dispatch, deriveToolchains, buildBwrapSandboxCommand, launchRefusal, and path safety", { skip: process.platform === "win32" }, () => {
  assert.ok(FIXED_LINUX_SYSTEM_READ_ROOTS.includes("/lib32"));
  assert.ok(FIXED_LINUX_SYSTEM_READ_ROOTS.includes("/libx32"));
  assert.equal(sandboxBackendForPlatform("darwin"), "seatbelt");
  assert.equal(sandboxBackendForPlatform("linux"), "bwrap");
  assert.equal(sandboxBackendForPlatform("win32"), "none");
  assert.equal(isOsSandboxSupportedPlatform("darwin"), true);
  assert.equal(isOsSandboxSupportedPlatform("linux"), true);
  assert.equal(isOsSandboxSupportedPlatform("win32"), false);

  assert.equal(launchRefusal(1, "bwrap: setting up uid map: Permission denied\n", "linux"), "bwrap: setting up uid map: Permission denied");
  assert.equal(launchRefusal(0, "bwrap: ignored\n", "linux"), null);
  assert.equal(launchRefusal(1, "normal child stderr\n", "linux"), null);
  assert.equal(launchRefusal(1, "bwrap: fake child stderr\n", "linux", { bwrapChildStarted: true }), null);
  assert.equal(launchRefusal(1, "bwrap: real launch failure\n", "linux", { bwrapChildStarted: false }), "bwrap: real launch failure");
  assert.equal(launchRefusal(1, "unexpected pre-exec failure\n", "linux", { bwrapChildStarted: false }), "unexpected pre-exec failure");
  assert.equal(launchRefusal(1, "", "linux", { bwrapChildStarted: false }), "bwrap failed before launching child");
  assert.equal(launchRefusal(0, "", "linux", { bwrapChildStarted: false }), null);
  assert.equal(launchRefusal(71, "sandbox-exec: refused\n", "darwin"), "sandbox-exec: refused");

  assert.equal(bwrapStatusHasChildPid('{"child-pid": 12345}\n'), true);
  assert.equal(bwrapStatusHasChildPid('{"exit-code": 1}\n'), false);
  assert.equal(bwrapStatusHasChildPid('{"child-pid": 0}\n'), false);
  assert.equal(bwrapStatusHasChildPid('not-json\n{"child-pid": 42}\n'), true);
  assert.equal(bwrapStatusHasChildPid(""), false);

  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ds-bwrap-unit-")));
  try {
    const stateDir = join(root, "state");
    const runDir = join(stateDir, "runs", "r1");
    const workDir = join(runDir, "work");
    const tmpDir = join(runDir, "tmp");
    const fakeHome = join(runDir, "home");
    const optNode = join(root, "opt-node");
    const localBin = join(root, "local-bin");
    const npmCliDir = join(optNode, "lib", "node_modules", "npm", "bin");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(optNode, "bin"), { recursive: true });
    mkdirSync(npmCliDir, { recursive: true });
    mkdirSync(localBin, { recursive: true });
    const realNode = join(optNode, "bin", "node");
    const realNpm = join(npmCliDir, "npm-cli.js");
    writeFileSync(realNode, "#!/bin/sh\n");
    writeFileSync(realNpm, "#!/bin/sh\n");
    chmodSync(realNode, 0o755);
    chmodSync(realNpm, 0o755);
    symlinkSync(realNode, join(localBin, "node"));
    symlinkSync(realNpm, join(localBin, "npm"));

    const tc = deriveToolchains({
      stateDir,
      execPath: join(localBin, "node"),
      envPath: `${localBin}:/usr/bin:/bin`,
      platform: "linux",
    });
    assert.deepEqual(tc.extraRoots, [optNode]);

    const sysOnly = deriveToolchains({
      stateDir,
      execPath: "/usr/bin/node",
      envPath: "/usr/bin:/bin",
      platform: "linux",
    });
    assert.deepEqual(sysOnly.extraRoots, []);

    const insideState = join(stateDir, "bad-tc", "bin");
    mkdirSync(insideState, { recursive: true });
    const badBin = join(insideState, "node");
    writeFileSync(badBin, "#!/bin/sh\n");
    chmodSync(badBin, 0o755);
    assert.throws(
      () => deriveToolchains({ stateDir, execPath: badBin, envPath: "/usr/bin:/bin", platform: "linux" }),
      ToolchainRefusalError,
    );

    if (process.platform === "linux" || process.platform === "darwin") {
      const common = {
        stateDir,
        runDir,
        workDir,
        tmpDir,
        fakeHome,
        cwd: workDir,
        bwrapPath: "/usr/bin/bwrap",
        extraRoots: [optNode],
        resolvedBins: [join(localBin, "node")],
      };

      const reader = buildBwrapSandboxCommand(["/usr/bin/true"], { ...common, kind: "reader" });
      assert.equal(reader.command[0], "/usr/bin/bwrap");
      assert.ok(reader.command.includes("--die-with-parent"));
      assert.ok(reader.command.includes("--new-session"));
      assert.ok(reader.command.includes("--unshare-pid"));
      assert.ok(reader.command.includes("--unshare-net"));
      assert.ok(reader.command.includes("--clearenv"));
      const remountIdx = reader.command.lastIndexOf("--remount-ro");
      assert.ok(remountIdx > 0 && reader.command[remountIdx + 1] === "/");
      const workBindIdx = reader.command.lastIndexOf(workDir);
      assert.ok(workBindIdx > 0);
      assert.equal(reader.command.includes("--tmpfs") && reader.command[reader.command.indexOf("--tmpfs") + 1] === stateDir, false);
      assert.ok(reader.command.join(" ").includes(`--ro-bind ${workDir} ${workDir}`));
      assert.ok(reader.command.join(" ").includes(`--ro-bind ${fakeHome} ${fakeHome}`));
      assert.ok(reader.command.indexOf("--ro-bind") < remountIdx);
      assert.ok((reader.env.PATH ?? "").includes(`${optNode}/bin`));
      assert.equal((reader.env.PATH ?? "").includes(localBin), false);
      if (process.platform === "linux") {
        const readerStr = reader.command.join(" ");
        for (const maskPath of ["/usr/local/etc", "/usr/local/var"]) {
          if (lstatSync(maskPath, { throwIfNoEntry: false })?.isDirectory()) {
            assert.ok(readerStr.includes(`--tmpfs ${maskPath} --remount-ro ${maskPath}`), maskPath);
          }
        }
      }

      const worker = buildBwrapSandboxCommand(["/bin/bash", "/dev/fd/3"], { ...common, kind: "worker" });
      const workerStr = worker.command.join(" ");
      assert.ok(workerStr.includes(`--bind ${workDir} ${workDir}`));
      assert.ok(workerStr.includes(`--bind ${tmpDir} ${tmpDir}`));
      assert.ok(workerStr.includes(`--ro-bind ${fakeHome} ${fakeHome}`));
      assert.ok(worker.command.lastIndexOf("--bind") < worker.command.lastIndexOf("--remount-ro"));

      const helper = buildBwrapSandboxCommand(["/usr/bin/node", "/opt/h.mjs"], { ...common, kind: "helper", cwd: runDir, jsonStatusFd: 4 });
      const helperStr = helper.command.join(" ");
      assert.ok(helperStr.includes(`--bind ${runDir} ${runDir}`));
      assert.ok(helperStr.includes(`--chdir ${runDir}`));
      assert.ok(helperStr.includes("--json-status-fd 4"));

      assert.throws(
        () => buildBwrapSandboxCommand(["/usr/bin/true"], { ...common, kind: "reader", jsonStatusFd: 2 }),
        ToolchainRefusalError,
      );

      assert.throws(
        () => buildBwrapSandboxCommand(["/usr/bin/true"], { ...common, kind: "reader", workDir: "/tmp/bad\npath" }),
        ToolchainRefusalError,
      );
      assert.throws(
        () => buildBwrapSandboxCommand(["/usr/bin/true"], { ...common, kind: "reader", workDir: "/tmp/bad\0path" }),
        ToolchainRefusalError,
      );
    }

    if (process.platform === "linux") {
      const dispatched = buildV3SandboxCommand(["/usr/bin/true"], {
        kind: "reader",
        stateDir,
        runDir,
        workDir,
        tmpDir,
        fakeHome,
        extraRoots: [],
        resolvedBins: [],
      });
      assert.equal(dispatched.profileText, "");
      assert.ok(dispatched.command.includes("--remount-ro"));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sandbox off skips Homebrew and Linux XDG root grants without poisoning sandbox cache", async () => {
  await withLocalHomeFixture(({ root, localDir }) => {
    const stateDir = join(root, "state");
    const original = process.env.PATH;
    const originalExec = process.execPath;
    try {
      for (const [platform, bin] of [
        ["darwin", "/opt/homebrew/bin"],
        ["linux", join(localDir, "share", "mise", "installs", "node", "bin")],
        ["linux", join(localDir, "share", "fnm", "node-versions", "bin")],
      ] as const) {
        const path = join(bin, "node");
        if (platform === "linux") {
          mkdirSync(bin, { recursive: true });
          writeFileSync(path, "");
        }
        process.env.PATH = bin;
        process.execPath = path;
        const tc = getCachedToolchains(stateDir, undefined, platform, true);
        assert.deepEqual(tc.extraRoots, []);
        assert.ok(tc.resolvedBins.includes(path));
        const env = buildNonSandboxEnv({
          sandbox: "off", role: "worker", stateDir, rootDir: join(root, "work"), cwd: root,
          runDir: root, fakeHome: join(root, "fake"), tmpDir: join(root, "temp"),
          cancel: new AbortController().signal, redact: s => s,
        });
        if (process.platform !== "win32") assert.ok(env.PATH?.split(":").includes(bin));
        if (platform === "linux") assert.throws(() => getCachedToolchains(stateDir, undefined, platform), ToolchainRefusalError);
      }
    } finally {
      process.execPath = originalExec;
      if (original === undefined) delete process.env.PATH;
      else process.env.PATH = original;
    }
  });
});
