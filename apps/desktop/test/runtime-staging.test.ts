import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  assertContained,
  auditRegularRuntimeTree,
  auditClaudeSessionRuntimeAssets,
  auditTerminalRuntimeAssets,
  auditPersonalDevelopmentRuntimeAssets,
  copyRegularTree,
  claudeSessionElectronSmokeSource,
  extensionLibraryElectronSmokeSource,
  normalizeRuntimeCommandShims,
  personalDevelopmentElectronSmokeSource,
  replaceDirectoryFromPrepared,
  rewriteRuntimePackageManifest,
  ORCHESTRATOR_BUNDLED_NPM_RUNTIME,
  ORCHESTRATOR_RUNTIME_CRITICAL_IMPORTS,
  ORCHESTRATOR_RUNTIME_PACKAGES,
  runtimeBuildEnvironment,
  runtimeExecutablePath,
  sqliteVecElectronBuilderArchitecture,
  sqliteVecElectronSmokeSource,
  sqliteVecRuntimeTarget,
  terminalElectronSmokeSource
} from "../src/runtime-staging.js";
import { mkdtempSync } from "./test-paths.js";

const cleanups: string[] = [];

afterEach(async () => {
  for (const path of cleanups.splice(0).reverse()) await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("isolated Orchestrator runtime staging", () => {
  it("stages every direct Orchestrator workspace runtime dependency and probes its external loader", () => {
    const orchestratorManifest = JSON.parse(readFileSync(
      new URL("../../orchestrator/package.json", import.meta.url),
      "utf8"
    )) as { readonly dependencies?: Readonly<Record<string, string>> };
    expect(orchestratorManifest.dependencies?.[ORCHESTRATOR_BUNDLED_NPM_RUNTIME.name])
      .toBe(ORCHESTRATOR_BUNDLED_NPM_RUNTIME.version);
    const directWorkspaceDependencies = Object.keys(orchestratorManifest.dependencies ?? {})
      .filter((name) => name.startsWith("@joko/"))
      .sort();
    const stagedWorkspacePackages = ORCHESTRATOR_RUNTIME_PACKAGES.map(({ name }) => name)
      .filter((name) => name !== "@joko/orchestrator")
      .sort();

    expect(stagedWorkspacePackages).toEqual(directWorkspaceDependencies);
    expect(ORCHESTRATOR_RUNTIME_CRITICAL_IMPORTS).toEqual(expect.arrayContaining([
      ...directWorkspaceDependencies,
      "@joko/contracts/managed-outbound-proxy",
      "extract-zip",
      "@xterm/addon-serialize",
      "@xterm/headless",
      "node-pty",
      "sharp",
      "undici",
      "zod"
    ]));
  });

  it("maps every published sqlite-vec Desktop target and fails closed for unsupported Windows arm64", () => {
    expect(sqliteVecElectronBuilderArchitecture(1)).toBe("x64");
    expect(sqliteVecElectronBuilderArchitecture(3)).toBe("arm64");
    expect(sqliteVecElectronBuilderArchitecture("x64")).toBe("x64");
    expect(sqliteVecElectronBuilderArchitecture("arm64")).toBe("arm64");
    expect(() => sqliteVecElectronBuilderArchitecture(4)).toThrow(/electron-builder target architecture/iu);
    expect(sqliteVecRuntimeTarget("win32", "x64")).toEqual({
      platform: "win32",
      arch: "x64",
      packageName: "sqlite-vec-windows-x64",
      binaryName: "vec0.dll",
      packageRelativePath: join("node_modules", "sqlite-vec-windows-x64"),
      binaryRelativePath: join("node_modules", "sqlite-vec-windows-x64", "vec0.dll")
    });
    expect(() => sqliteVecRuntimeTarget("win32", "arm64")).toThrow(/does not publish a Windows arm64/iu);
    expect(sqliteVecRuntimeTarget("darwin", "x64")).toMatchObject({
      packageName: "sqlite-vec-darwin-x64",
      binaryName: "vec0.dylib"
    });
    expect(sqliteVecRuntimeTarget("darwin", "arm64")).toMatchObject({
      packageName: "sqlite-vec-darwin-arm64",
      binaryName: "vec0.dylib"
    });
    expect(sqliteVecRuntimeTarget("linux", "x64")).toMatchObject({
      packageName: "sqlite-vec-linux-x64",
      binaryName: "vec0.so"
    });
    expect(sqliteVecRuntimeTarget("linux", "arm64")).toMatchObject({
      packageName: "sqlite-vec-linux-arm64",
      binaryName: "vec0.so"
    });
    expect(() => sqliteVecRuntimeTarget("freebsd", "x64")).toThrow(/target platform/iu);
    expect(() => sqliteVecRuntimeTarget("linux", "ia32")).toThrow(/target architecture/iu);
  });

  // Includes the pinned Electron binary's first-use installation before the bounded native probe.
  it("relocates the personal command host with its exact manifest and runs it under Electron-Node", async () => {
    const runtimeRoot = realpathSync(mkdtempSync(join(tmpdir(), "joko-personal-command-runtime-")));
    cleanups.push(runtimeRoot);
    const destination = resolve(runtimeRoot, "node_modules/@joko/personal-development");
    mkdirSync(destination, { recursive: true });
    const source = resolve(import.meta.dirname, "../../../packages/personal-development");
    await copyRegularTree(resolve(source, "dist"), resolve(destination, "dist"), { workspaceRuntime: true });
    writeFileSync(resolve(destination, "package.json"), JSON.stringify({ name: "@joko/personal-development", type: "module", exports: { ".": "./dist/index.js" } }));
    const inspected = await auditPersonalDevelopmentRuntimeAssets(runtimeRoot, process.platform, process.arch);
    expect(inspected.runnerEntry.startsWith(destination)).toBe(true);
    const smokePath = resolve(runtimeRoot, "personal-command-smoke.mjs");
    writeFileSync(smokePath, personalDevelopmentElectronSmokeSource(process.platform, process.arch));
    const result = runNativeProbe({ runtimeRoot, smokePath });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, commandRetired: true, runtimeRoot });
    const manifestPath = resolve(destination, "dist/native-command-host/manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { architecture: string };
    manifest.architecture = "ia32";
    writeFileSync(manifestPath, JSON.stringify(manifest));
    await expect(auditPersonalDevelopmentRuntimeAssets(runtimeRoot, process.platform, process.arch)).rejects.toThrow(/target identity/iu);
    if (process.platform === "win32") {
      manifest.architecture = process.arch; writeFileSync(manifestPath, JSON.stringify(manifest));
      writeFileSync(resolve(destination, "dist/native-command-host/joko-command-host.exe"), "invalid");
      await expect(auditPersonalDevelopmentRuntimeAssets(runtimeRoot, process.platform, process.arch)).rejects.toThrow(/content or Windows/iu);
    }
  }, 50_000);

  it("loads and exercises the current sqlite-vec binary under Electron-Node", async () => {
    const fixture = await sqliteVecRuntimeFixture("sqlite-vec-electron");
    const result = runSqliteVecProbe(fixture);
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      runtimeRoot: realpathSync(fixture.runtimeRoot),
      version: "v0.1.9",
      electronVersion: "43.6.0"
    });
  });

  it("fails closed when the target sqlite-vec binary is missing or ABI-invalid", async () => {
    const missing = await sqliteVecRuntimeFixture("sqlite-vec-missing");
    rmSync(missing.nativeBinary, { force: false });
    const missingResult = runSqliteVecProbe(missing);
    expect(missingResult.status).not.toBe(0);
    expect(missingResult.stderr).toMatch(/sqlite-vec|vec0|ENOENT/iu);

    const invalid = await sqliteVecRuntimeFixture("sqlite-vec-invalid");
    writeFileSync(invalid.nativeBinary, "not-a-loadable-sqlite-extension\n");
    const invalidResult = runSqliteVecProbe(invalid);
    expect(invalidResult.status).not.toBe(0);
    expect(invalidResult.stderr).toMatch(/extension|sqlite|vec0/iu);
  });

  it("runs the built Extension Library SQLite Worker under Electron-Node", () => {
    const runtimeRoot = realpathSync(resolve(import.meta.dirname, "../../orchestrator"));
    const smokeRoot = temporaryDirectory("extension-library-electron");
    const smokePath = resolve(smokeRoot, "extension-library-smoke.mjs");
    writeFileSync(smokePath, `${extensionLibraryElectronSmokeSource()}\n`);
    const result = runNativeProbe({ runtimeRoot, smokePath });
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      runtimeRoot,
      managerEntry: realpathSync(resolve(runtimeRoot, "dist", "extension-library-manager.js")),
      workerEntry: realpathSync(resolve(runtimeRoot, "dist", "extension-library-sql-worker.js")),
      surfaceEntry: realpathSync(resolve(runtimeRoot, "dist", "extension-main-view-manager.js")),
      version: "1",
      electronVersion: "43.6.0",
      sqlite: true,
      surfaceRegistered: true,
      surfaceClosed: true,
      changes: 1,
      selectedValue: "electron-worker"
    });
  }, 50_000);

  it("runs a relocated native terminal through TTY, resize, input and exit under Electron-Node", async () => {
    const fixture = await terminalRuntimeFixture("terminal-electron");
    const result = runNativeProbe(fixture);
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      runtimeRoot: realpathSync(fixture.runtimeRoot),
      nativeBinary: fixture.nativeBinary,
      version: "1.1.0",
      electronVersion: "43.6.0",
      tty: true,
      input: true,
      resized: true,
      exitCode: 0,
      hostCleanup: true
    });
  }, 50_000);

  it("rejects a missing terminal support asset and an invalid native addon", async () => {
    const fixture = await terminalRuntimeFixture("terminal-invalid");
    const inspected = await auditTerminalRuntimeAssets(fixture.runtimeRoot, process.platform, process.arch);
    const supportAsset = inspected.nativeAssets.at(-1)!;
    const original = readFileSync(supportAsset);
    rmSync(supportAsset);
    await expect(auditTerminalRuntimeAssets(fixture.runtimeRoot, process.platform, process.arch)).rejects.toThrow();
    writeFileSync(supportAsset, original, { mode: 0o755 });
    writeFileSync(fixture.nativeBinary, "not-a-loadable-terminal-addon\n");
    const result = runNativeProbe(fixture);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/node-pty|conpty|pty.node/iu);
  });

  it("runs the relocated published Session SDK Worker under Electron-Node and requires its exact built Owner bundle", async () => {
    const fixture = await claudeSessionRuntimeFixture();
    const inspected = await auditClaudeSessionRuntimeAssets(fixture.runtimeRoot);
    const result = runNativeProbe(fixture);
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      runtimeRoot: realpathSync(fixture.runtimeRoot),
      version: "0.3.321",
      electronVersion: "43.6.0",
      workerEntry: inspected.workerEntry,
      freshContextOwnerEntry: inspected.freshContextOwnerEntry,
      managerEntry: inspected.managerEntry,
      assets: expect.arrayContaining([
        {
          path: inspected.workerEntry,
          sha256: createHash("sha256").update(readFileSync(inspected.workerEntry)).digest("hex")
        },
        {
          path: inspected.managerEntry,
          sha256: createHash("sha256").update(readFileSync(inspected.managerEntry)).digest("hex")
        },
        {
          path: inspected.freshContextOwnerEntry,
          sha256: createHash("sha256").update(readFileSync(inspected.freshContextOwnerEntry)).digest("hex")
        }
      ]),
      missingSession: true,
      workerRetired: true,
      isolatedProfileUnchanged: true
    });
    const ownerSource = readFileSync(inspected.freshContextOwnerEntry);
    writeFileSync(inspected.freshContextOwnerEntry, Buffer.concat([ownerSource, Buffer.from("\n// Another Owner build.\n")]));
    await expect(auditClaudeSessionRuntimeAssets(fixture.runtimeRoot)).rejects.toThrow(
      "The Session SDK Device peer manager bundle is not from this adapter build."
    );
    writeFileSync(inspected.freshContextOwnerEntry, ownerSource);
    rmSync(inspected.freshContextOwnerEntry);
    await expect(auditClaudeSessionRuntimeAssets(fixture.runtimeRoot)).rejects.toThrow();
    writeFileSync(inspected.freshContextOwnerEntry, ownerSource);
    rmSync(inspected.workerEntry);
    await expect(auditClaudeSessionRuntimeAssets(fixture.runtimeRoot)).rejects.toThrow();
  }, 50_000);

  it("rewrites only candidate @joko exports from source TypeScript to built JavaScript", () => {
    expect(rewriteRuntimePackageManifest({
      name: "@joko/core",
      type: "module",
      exports: {
        ".": "./src/index.ts",
        "./policy": { types: "./dist/policy.d.ts", import: "./src/policy.ts" }
      },
      optionalDependencies: { optional: "1.0.0" }
    }, "@joko/core")).toEqual({
      name: "@joko/core",
      type: "module",
      exports: {
        ".": "./dist/index.js",
        "./policy": { types: "./dist/policy.d.ts", import: "./dist/policy.js" }
      },
      optionalDependencies: { optional: "1.0.0" }
    });
    expect(() => rewriteRuntimePackageManifest({ name: "external" }, "@joko/core"))
      .toThrow(/unexpected runtime workspace package/iu);
  });

  it("normalizes pnpm command-shim markers across different temporary source roots", async () => {
    const first = commandShimFixture("first");
    const second = commandShimFixture("second");

    await expect(normalizeRuntimeCommandShims(first.sourceRoot, first.candidateRoot)).resolves.toBe(1);
    await expect(normalizeRuntimeCommandShims(second.sourceRoot, second.candidateRoot)).resolves.toBe(1);
    const firstSource = readFileSync(first.shimPath, "utf8");
    const secondSource = readFileSync(second.shimPath, "utf8");
    expect(firstSource).toBe(secondSource);
    expect(firstSource).not.toContain(first.sourceRoot.replaceAll("\\", "/"));
    expect(secondSource).not.toContain(second.sourceRoot.replaceAll("\\", "/"));

    const marker = firstSource.match(/^# cmd-shim-target=([^\r\n]+)$/mu)?.[1];
    expect(marker).toBe("../fixture-cli/bin/cli.js");
    expect(resolve(dirname(first.shimPath), marker!)).toBe(first.targetPath);
    expect(resolve(dirname(second.shimPath), marker!)).toBe(second.targetPath);
  });

  it.each([
    ["ELF", [0x7f, 0x45, 0x4c, 0x46]],
    ["Mach-O", [0xcf, 0xfa, 0xed, 0xfe]]
  ] as const)("preserves large %s native command binaries while normalizing adjacent text shims", async (_format, magic) => {
    const fixture = commandShimFixture("native-command");
    const binaryPath = resolve(dirname(fixture.shimPath), "esbuild");
    const bytes = Buffer.alloc(256 * 1024 + 64);
    bytes.set(magic);
    // A native executable can also contain text resembling a shim marker.
    bytes.write(`# cmd-shim-target=${fixture.sourceRoot}`, 32);
    writeFileSync(binaryPath, bytes, { mode: 0o755 });
    const before = createHash("sha256").update(bytes).digest("hex");
    await expect(normalizeRuntimeCommandShims(fixture.sourceRoot, fixture.candidateRoot)).resolves.toBe(1);
    expect(createHash("sha256").update(readFileSync(binaryPath)).digest("hex")).toBe(before);
    expect(readFileSync(fixture.shimPath, "utf8")).toContain("# cmd-shim-target=../fixture-cli/bin/cli.js");
  });

  it("retains the normalization size bound for oversized text command shims", async () => {
    const fixture = commandShimFixture("oversized-text-command");
    writeFileSync(fixture.shimPath, `#!/bin/sh\n${"# padded text\n".repeat(24_000)}# cmd-shim-target=${fixture.targetPath}\n`);
    await expect(normalizeRuntimeCommandShims(fixture.sourceRoot, fixture.candidateRoot))
      .rejects.toThrow("exceeds the normalization limit");
  });

  it("passes only OS launch necessities and never inherited Node/npm/provider secrets", () => {
    const environment = runtimeBuildEnvironment({
      PATH: "bin",
      TEMP: "temp",
      NODE_OPTIONS: "--require attacker.cjs",
      NODE_PATH: "outside-node-modules",
      npm_config_userconfig: "secret-npmrc",
      NPM_TOKEN: "secret",
      OPENAI_API_KEY: "secret",
      ANTHROPIC_API_KEY: "secret",
      JOKO_PI_PROVIDERS_FILE: "secret-bearing-config"
    });
    expect(environment).toMatchObject({ PATH: "bin", TEMP: "temp", CI: "1" });
    expect(environment).not.toHaveProperty("NODE_OPTIONS");
    expect(environment).not.toHaveProperty("NODE_PATH");
    expect(environment).not.toHaveProperty("npm_config_userconfig");
    expect(environment).not.toHaveProperty("NPM_TOKEN");
    expect(environment).not.toHaveProperty("OPENAI_API_KEY");
    expect(environment).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(environment).not.toHaveProperty("JOKO_PI_PROVIDERS_FILE");
  });

  it("removes relative and repository executable paths from the isolated PATH", () => {
    const root = temporaryDirectory("path");
    const repository = resolve(root, "repository");
    const system = resolve(root, "system-bin");
    const external = resolve(root, "external-bin");
    expect(runtimeExecutablePath([
      "./node_modules/.bin",
      resolve(repository, "node_modules", ".bin"),
      system,
      external,
      system
    ].join(delimiter), [repository])).toBe(
      [system, external].join(delimiter)
    );
  });

  it("stages workspace runtime files without TypeScript declarations while enforcing the original copy and audit limits", async () => {
    const root = temporaryDirectory("compiler-output");
    const source = resolve(root, "dist"), staged = resolve(root, "runtime");
    mkdirSync(resolve(source, "nested"), { recursive: true });
    const retained = ["entry.js", "entry.js.map", "nested/tool.mjs", "nested/host.exe", "nested/prompt.md", "nested/rules.json"];
    const omitted = ["entry.d.ts", "entry.d.ts.map", "nested/tool.d.mts", "nested/tool.d.mts.map",
      "nested/loader.d.cts", "nested/loader.d.cts.map", ".tsbuildinfo"];
    for (const name of [...retained, ...omitted]) writeFileSync(resolve(source, name), name);
    const limits = { maximumFiles: retained.length };
    const copied = await copyRegularTree(source, staged, { workspaceRuntime: true, limits });
    expect(copied.files).toBe(retained.length);
    await expect(auditRegularRuntimeTree(staged, limits)).resolves.toEqual(copied);
    for (const name of retained) expect(readFileSync(resolve(staged, name), "utf8")).toBe(name);
    for (const name of omitted) expect(existsSync(resolve(staged, name))).toBe(false);
    await expect(copyRegularTree(source, resolve(root, "dependency"))).resolves.toMatchObject({ files: retained.length + omitted.length });
    writeFileSync(resolve(source, "overflow.js"), "export {};");
    await expect(copyRegularTree(source, resolve(root, "overflow"), { workspaceRuntime: true, limits })).rejects.toThrow(/file-count limit/u);
    await expect(auditRegularRuntimeTree(staged, { maximumFiles: retained.length - 1 })).rejects.toThrow(/file-count limit/u);
    symlinkSync(temporaryDirectory("outside-declarations"), resolve(source, "nested", "escape.d.ts"), "junction");
    await expect(copyRegularTree(source, resolve(root, "unsafe"), { workspaceRuntime: true })).rejects.toThrow(/symlink or junction/u);
  });

  it("audits regular bounded trees and rejects links and size overruns", async () => {
    const root = temporaryDirectory("audit");
    mkdirSync(resolve(root, "nested"));
    writeFileSync(resolve(root, "nested", "entry.js"), "export {};\n");
    await expect(auditRegularRuntimeTree(root)).resolves.toEqual({ files: 1, bytes: 11 });
    await expect(auditRegularRuntimeTree(root, { maximumBytes: 3 })).rejects.toThrow(/byte-size limit/u);

    const outside = temporaryDirectory("outside");
    writeFileSync(resolve(outside, "target.js"), "outside\n");
    symlinkSync(outside, resolve(root, "escape"), "junction");
    await expect(auditRegularRuntimeTree(root)).rejects.toThrow(/symlink or junction/u);
  });

  it("materializes contained dependency links but rejects links escaping the isolated closure", async () => {
    const source = temporaryDirectory("source");
    const target = resolve(source, "packages", "dependency");
    mkdirSync(target, { recursive: true });
    writeFileSync(resolve(target, "index.js"), "export const ok = true;\n");
    mkdirSync(resolve(source, "node_modules"));
    symlinkSync(target, resolve(source, "node_modules", "dependency"), "junction");
    const destination = resolve(temporaryDirectory("destination-parent"), "candidate");
    await expect(copyRegularTree(source, destination, { allowContainedLinks: true })).resolves.toMatchObject({ files: 2 });
    await expect(auditRegularRuntimeTree(destination)).resolves.toMatchObject({ files: 2 });

    const outside = temporaryDirectory("external-target");
    writeFileSync(resolve(outside, "index.js"), "outside\n");
    symlinkSync(outside, resolve(source, "node_modules", "escape"), "junction");
    const rejected = resolve(temporaryDirectory("rejected-parent"), "candidate");
    await expect(copyRegularTree(source, rejected, { allowContainedLinks: true })).rejects.toThrow(/escapes/u);
  });

  it("rejects lexical escape paths", () => {
    const root = resolve("C:/runtime-root");
    expect(() => assertContained(root, resolve(root, "node_modules", "package"))).not.toThrow();
    expect(() => assertContained(root, resolve(root, "..", "root-node_modules"))).toThrow(/escapes/u);
  });

  it("publishes only a verified fixed-name prepared sibling", async () => {
    const parent = temporaryDirectory("publish");
    const prepared = resolve(parent, ".orchestrator-runtime-stage-fixture");
    const destination = resolve(parent, "orchestrator-runtime");
    mkdirSync(prepared);
    mkdirSync(destination);
    writeFileSync(resolve(prepared, "current.txt"), "current\n");
    writeFileSync(resolve(destination, "old.txt"), "old\n");

    await replaceDirectoryFromPrepared(prepared, destination);
    expect(readFileSync(resolve(destination, "current.txt"), "utf8")).toBe("current\n");
    await expect(replaceDirectoryFromPrepared(resolve(parent, "candidate"), destination)).rejects.toThrow();
  });
});

function temporaryDirectory(label: string): string {
  const directory = mkdtempSync(join(tmpdir(), `joko-runtime-${label}-`));
  cleanups.push(directory);
  return directory;
}

function commandShimFixture(label: string): {
  readonly sourceRoot: string;
  readonly candidateRoot: string;
  readonly shimPath: string;
  readonly targetPath: string;
} {
  const root = temporaryDirectory(`command-shim-${label}`);
  const sourceRoot = resolve(root, "workspace");
  const candidateRoot = resolve(root, "candidate");
  const sourceTarget = resolve(sourceRoot, "node_modules", "fixture-cli", "bin", "cli.js");
  const targetPath = resolve(candidateRoot, "node_modules", "fixture-cli", "bin", "cli.js");
  const shimPath = resolve(candidateRoot, "node_modules", ".bin", "fixture-cli");
  mkdirSync(dirname(sourceTarget), { recursive: true });
  mkdirSync(dirname(targetPath), { recursive: true });
  mkdirSync(dirname(shimPath), { recursive: true });
  writeFileSync(sourceTarget, "#!/usr/bin/env node\n", { mode: 0o755 });
  writeFileSync(targetPath, "#!/usr/bin/env node\n", { mode: 0o755 });
  writeFileSync(
    shimPath,
    [
      "#!/bin/sh",
      'exec node "$basedir/../fixture-cli/bin/cli.js" "$@"',
      `# cmd-shim-target=${sourceTarget.replaceAll("\\", "/")}`,
      ""
    ].join("\n"),
    { mode: 0o755 }
  );
  return { sourceRoot, candidateRoot, shimPath, targetPath };
}

interface SqliteVecFixture {
  readonly runtimeRoot: string;
  readonly smokePath: string;
  readonly nativeBinary: string;
}

async function sqliteVecRuntimeFixture(label: string): Promise<SqliteVecFixture> {
  const target = sqliteVecRuntimeTarget(process.platform, process.arch);
  const runtimeRoot = temporaryDirectory(label);
  const nodeModules = resolve(runtimeRoot, "node_modules");
  mkdirSync(nodeModules);
  writeFileSync(resolve(runtimeRoot, "package.json"), '{"name":"sqlite-vec-electron-smoke","private":true,"type":"module"}\n');
  const storeRequire = createRequire(new URL("../../../packages/store/package.json", import.meta.url));
  const sqliteSourceRoot = dirname(storeRequire.resolve("sqlite-vec"));
  const sourceBinary = createRequire(storeRequire.resolve("sqlite-vec")).resolve(`${target.packageName}/${target.binaryName}`);
  await copyRegularTree(realpathSync(sqliteSourceRoot), resolve(nodeModules, "sqlite-vec"));
  await copyRegularTree(realpathSync(dirname(sourceBinary)), resolve(nodeModules, target.packageName));
  const smokePath = resolve(runtimeRoot, "sqlite-vec-smoke.mjs");
  writeFileSync(smokePath, `${sqliteVecElectronSmokeSource(process.platform, process.arch)}\n`);
  return {
    runtimeRoot,
    smokePath,
    nativeBinary: resolve(runtimeRoot, target.binaryRelativePath)
  };
}

function runSqliteVecProbe(fixture: SqliteVecFixture): SpawnSyncReturns<string> {
  return runNativeProbe(fixture);
}

async function terminalRuntimeFixture(label: string): Promise<SqliteVecFixture> {
  const runtimeRoot = temporaryDirectory(label);
  mkdirSync(resolve(runtimeRoot, "node_modules"));
  writeFileSync(resolve(runtimeRoot, "package.json"), '{"name":"terminal-electron-smoke","private":true,"type":"module"}\n');
  const terminalRequire = createRequire(new URL("../../../packages/tool-terminal/package.json", import.meta.url));
  const providerManifestPath = terminalRequire.resolve("./package.json");
  const providerSourceRoot = dirname(providerManifestPath);
  const providerRoot = resolve(runtimeRoot, "node_modules", "@joko", "tool-terminal");
  mkdirSync(providerRoot, { recursive: true });
  writeFileSync(resolve(providerRoot, "package.json"), JSON.stringify(rewriteRuntimePackageManifest(
    JSON.parse(readFileSync(providerManifestPath, "utf8")), "@joko/tool-terminal"
  )));
  await copyRegularTree(realpathSync(resolve(providerSourceRoot, "dist")), resolve(providerRoot, "dist"));
  const packageRoot = dirname(terminalRequire.resolve("node-pty/package.json"));
  await copyRegularTree(realpathSync(packageRoot), resolve(runtimeRoot, "node_modules", "node-pty"));
  mkdirSync(resolve(runtimeRoot, "node_modules", "@xterm"));
  for (const name of ["headless", "addon-serialize"]) {
    const source = dirname(terminalRequire.resolve(`@xterm/${name}/package.json`));
    await copyRegularTree(realpathSync(source), resolve(runtimeRoot, "node_modules", "@xterm", name));
  }
  const inspected = await auditTerminalRuntimeAssets(runtimeRoot, process.platform, process.arch);
  const smokePath = resolve(runtimeRoot, "terminal-smoke.mjs");
  writeFileSync(smokePath, terminalElectronSmokeSource(process.platform, process.arch));
  return { runtimeRoot, smokePath, nativeBinary: inspected.nativeBinary };
}

async function claudeSessionRuntimeFixture() {
  const runtimeRoot = temporaryDirectory("session-sdk-electron");
  writeFileSync(resolve(runtimeRoot, "package.json"), '{"name":"session-sdk-electron-smoke","private":true,"type":"module"}\n');
  const adapterRequire = createRequire(new URL("../../../packages/adapter-claude-code/package.json", import.meta.url));
  for (const name of ["adapter-claude-code", "runtime-governance", "core"]) {
    const manifestPath = resolve(import.meta.dirname, "../../../packages", name, "package.json");
    const packageRoot = resolve(runtimeRoot, "node_modules/@joko", name);
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(resolve(packageRoot, "package.json"), JSON.stringify(rewriteRuntimePackageManifest(
      JSON.parse(readFileSync(manifestPath, "utf8")), `@joko/${name}`
    )));
    await copyRegularTree(realpathSync(resolve(dirname(manifestPath), "dist")), resolve(packageRoot, "dist"));
  }
  const zodRoot = dirname(adapterRequire.resolve("zod/package.json"));
  await copyRegularTree(realpathSync(zodRoot), resolve(runtimeRoot, "node_modules/zod"));
  const mcpManifest = realpathSync(resolve(import.meta.dirname, "../../../packages/adapter-claude-code/node_modules/@modelcontextprotocol/sdk/package.json"));
  mkdirSync(resolve(runtimeRoot, "node_modules/@modelcontextprotocol"), { recursive: true });
  await copyRegularTree(dirname(mcpManifest), resolve(runtimeRoot, "node_modules/@modelcontextprotocol/sdk"));
  const mcpRequire = createRequire(mcpManifest);
  const ajvRoot = packageRoot(mcpRequire, "ajv");
  const ajvRequire = createRequire(resolve(ajvRoot, "package.json"));
  for (const name of ["ajv", "ajv-formats", "zod-to-json-schema", "fast-deep-equal", "fast-uri", "json-schema-traverse"]) {
    const source = packageRoot(name === "fast-deep-equal" || name === "fast-uri" || name === "json-schema-traverse" ? ajvRequire : mcpRequire, name);
    await copyRegularTree(source, resolve(runtimeRoot, "node_modules", name));
  }
  const sdkRoot = dirname(adapterRequire.resolve("@anthropic-ai/claude-agent-sdk"));
  mkdirSync(resolve(runtimeRoot, "node_modules/@anthropic-ai"));
  await copyRegularTree(realpathSync(sdkRoot), resolve(runtimeRoot, "node_modules/@anthropic-ai/claude-agent-sdk"));
  const smokePath = resolve(runtimeRoot, "session-sdk-smoke.mjs");
  writeFileSync(smokePath, claudeSessionElectronSmokeSource(process.platform, process.arch));
  return { runtimeRoot, smokePath };
}

function packageRoot(loader: NodeRequire, name: string): string {
  let directory = dirname(realpathSync(loader.resolve(name)));
  for (;;) {
    const manifest = resolve(directory, "package.json");
    if (existsSync(manifest) && (JSON.parse(readFileSync(manifest, "utf8")) as { name?: string }).name === name) return directory;
    const parent = dirname(directory);
    if (parent === directory) throw new Error(`Cannot locate the installed ${name} package root.`);
    directory = parent;
  }
}

function runNativeProbe(fixture: { readonly runtimeRoot: string; readonly smokePath: string }): SpawnSyncReturns<string> {
  const environment: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
  delete environment.NODE_OPTIONS;
  delete environment.NODE_PATH;
  return spawnSync(electronSmokeExecutable(), [fixture.smokePath, fixture.runtimeRoot], {
    cwd: fixture.runtimeRoot,
    env: environment,
    encoding: "utf8",
    timeout: 45_000,
    windowsHide: true
  });
}

function electronSmokeExecutable(): string {
  const resolved = createRequire(import.meta.url)("electron") as unknown;
  if (typeof resolved !== "string" || !canonicalRegularFileExists(resolved)) {
    throw new Error("The pinned Electron executable is missing or unsafe for the native ABI smoke.");
  }
  return resolved;
}

function canonicalRegularFileExists(path: string): boolean {
  if (!existsSync(path)) return false;
  const info = lstatSync(path);
  const canonical = realpathSync(path);
  return info.isFile() && !info.isSymbolicLink() && (process.platform === "win32"
    ? canonical.toLowerCase() === resolve(path).toLowerCase()
    : canonical === resolve(path));
}
