import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import nativeArtifacts from "./native-helper-artifacts.cjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(root, "native", "gamepad");
const defaultOutput = join(root, "dist", "native-gamepad");
const helpers = nativeArtifacts.SIMPLE_NATIVE_ARTIFACTS.gamepad.helpers;

export function nativeGamepadCompilerTarget(architecture) {
  const target = {
    x64: { compilerArchitecture: "x86_64", triple: "x86_64-apple-macos11.0" },
    arm64: { compilerArchitecture: "arm64", triple: "arm64-apple-macos11.0" }
  }[architecture];
  if (target === undefined) throw new Error("The native gamepad helper architecture is unsupported.");
  return Object.freeze(target);
}

export function buildNativeGamepad({
  platform = process.platform,
  architecture = process.arch,
  output = defaultOutput
} = {}) {
  const artifactOutput = resolve(output);
  const helper = helpers[platform];
  mkdirSync(artifactOutput, { recursive: true });
  for (const candidate of Object.values(helpers)) {
    rmSync(join(artifactOutput, candidate), { force: true });
    rmSync(join(artifactOutput, `${candidate}.staged`), { force: true });
  }
  rmSync(join(artifactOutput, "manifest.json"), { force: true });
  writeManifest(artifactOutput, platform, architecture, null, null);

  if (helper === undefined) return;
  if (process.platform !== platform || !["x64", "arm64"].includes(architecture)) {
    throw new Error("The native gamepad helper requires the matching build platform and a supported architecture.");
  }
  const tempRoot = realpathSync(tmpdir());
  const cache = mkdtempSync(join(tempRoot, "joko-native-gamepad-build-"));
  try {
    const binary = join(cache, helper);
    if (platform === "darwin") buildMacGamepad(architecture, cache, binary);
    else if (platform === "win32") buildWindowsGamepad(architecture, cache, binary);
    else buildLinuxGamepad(architecture, binary);
    const bytes = readFileSync(binary);
    if (platform === "darwin") assertMachOArchitecture(bytes, architecture);
    else assertPortableArchitecture(bytes, platform, architecture);
    const staged = join(artifactOutput, `${helper}.staged`);
    copyFileSync(binary, staged);
    chmodSync(staged, 0o755);
    renameSync(staged, join(artifactOutput, helper));
    writeManifest(artifactOutput, platform, architecture, helper,
      createHash("sha256").update(bytes).digest("hex"));
  } finally {
    if (/^joko-native-gamepad-build-[^\\/]+$/u.test(relative(tempRoot, realpathSync(cache)))) {
      rmSync(cache, { recursive: true, force: true });
    }
  }
}

function buildMacGamepad(architecture, cache, binary) {
  const target = nativeGamepadCompilerTarget(architecture);
  const object = join(cache, "switch2_usb.o");
  runCompiler("xcrun", ["--sdk", "macosx", "clang", "-c", join(source, "switch2_usb.c"), "-O2",
    "-arch", target.compilerArchitecture, "-mmacosx-version-min=11.0", "-o", object]);
  runCompiler("xcrun", ["--sdk", "macosx", "swiftc", join(source, "macos-gamepad-helper.swift"), object,
    "-O", "-target", target.triple, "-import-objc-header", join(source, "switch2_usb.h"),
    "-framework", "Foundation", "-framework", "GameController", "-framework", "IOKit", "-o", binary]);
}

function buildLinuxGamepad(architecture, binary) {
  const compiler = architecture === process.arch ? "cc" : architecture === "arm64" ? "aarch64-linux-gnu-gcc" : "x86_64-linux-gnu-gcc";
  runCompiler(compiler, ["-std=c17", "-O2", "-Wall", "-Wextra", "-Werror", join(source, "linux-gamepad-helper.c"), "-o", binary]);
}

function buildWindowsGamepad(architecture, cache, binary) {
  const installerRoot = join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Microsoft Visual Studio", "Installer");
  const vswhere = join(installerRoot, "vswhere.exe");
  const installation = readToolOutput(vswhere, ["-latest", "-products", "*", "-requires",
    "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath"]).trim();
  const variables = join(installation, "VC", "Auxiliary", "Build", "vcvarsall.bat");
  if (!installation || !existsSync(variables) || /[\r\n"%!]/u.test(variables)) throw new Error("The gamepad Visual Studio toolchain is unavailable.");
  const environmentScript = join(cache, "msvc-environment.cmd");
  writeFileSync(environmentScript, `@echo off\r\ncall "${variables}" ${architecture === "arm64" ? "x64_arm64" : "x64"} >nul\r\n` +
    "if errorlevel 1 exit /b %errorlevel%\r\nset\r\n");
  const processor = process.env.ComSpec ?? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
  const environment = Object.fromEntries(readToolOutput(processor, ["/d", "/c", environmentScript]).split(/\r?\n/u)
    .map(line => [line.indexOf("="), line]).filter(([separator]) => separator > 0)
    .map(([separator, line]) => [line.slice(0, separator), line.slice(separator + 1)]));
  runCompiler("cl.exe", ["/nologo", "/std:c++20", "/O2", "/MT", "/EHsc", "/utf-8",
    `/Fo${join(cache, "gamepad.obj")}`, `/Fe${binary}`, join(source, "windows-gamepad-helper.cpp"),
    "/link", "/BREPRO", `/MACHINE:${architecture === "arm64" ? "ARM64" : "X64"}`, "windowsapp.lib"], environment);
}

function assertPortableArchitecture(bytes, platform, architecture) {
  const target = architecture === "arm64" ? (platform === "win32" ? 0xaa64 : 183) : (platform === "win32" ? 0x8664 : 62);
  let valid = false;
  if (bytes.length >= 64 && bytes.length <= 16 * 1024 * 1024) {
    if (platform === "linux") valid = bytes.readUInt32LE(0) === 0x464c457f && bytes[4] === 2 && bytes[5] === 1
      && [2, 3].includes(bytes.readUInt16LE(16)) && bytes.readUInt16LE(18) === target;
    else {
      const offset = bytes.readUInt32LE(0x3c);
      valid = bytes.readUInt16LE(0) === 0x5a4d && offset >= 64 && offset <= bytes.length - 24
        && bytes.readUInt32LE(offset) === 0x4550 && bytes.readUInt16LE(offset + 4) === target;
    }
  }
  if (!valid) throw new Error("The native gamepad helper does not match the build target.");
}

function runCompiler(binary, arguments_, environment) {
  const result = spawnSync(binary, arguments_, {
    cwd: root,
    stdio: "inherit",
    windowsHide: true,
    ...(environment === undefined ? {} : { env: environment }),
    maxBuffer: 16 * 1024 * 1024
  });
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`The native gamepad helper could not be compiled with ${binary}.`, { cause: result.error });
  }
}

function readToolOutput(binary, arguments_) {
  const result = spawnSync(binary, arguments_, { cwd: root, encoding: "utf8", windowsHide: true });
  if (result.error || result.status !== 0) throw new Error("The native gamepad build toolchain could not be read.", { cause: result.error });
  return result.stdout;
}

function assertMachOArchitecture(bytes, architecture) {
  if (bytes.length < 32 || bytes.length > 16 * 1024 * 1024 ||
      bytes.readUInt32LE(0) !== 0xfeedfacf ||
      bytes.readUInt32LE(4) !== (architecture === "arm64" ? 0x0100000c : 0x01000007)) {
    throw new Error("The native gamepad helper does not match the build target.");
  }
}

function writeManifest(output, platform, architecture, name, sha256) {
  writeFileSync(join(output, "manifest.json"), `${JSON.stringify({
    protocolVersion: 1,
    platform,
    architecture,
    helper: name,
    sha256
  }, null, 2)}\n`);
}

function directArchitecture(arguments_) {
  if (arguments_.length === 0) return process.arch;
  const requested = arguments_.map((argument) => {
    if (argument === "--x64" || argument === "--arm64") return argument.slice(2);
    if (argument.startsWith("--target-arch=")) return argument.slice("--target-arch=".length);
    throw new Error("Usage: node scripts/build-native-gamepad.mjs [--x64|--arm64|--target-arch=x64|arm64]");
  });
  const architectures = [...new Set(requested)];
  if (architectures.length !== 1 || !["x64", "arm64"].includes(architectures[0])) {
    throw new Error("A direct native gamepad build requires exactly one x64 or arm64 target.");
  }
  return architectures[0];
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildNativeGamepad({ architecture: directArchitecture(process.argv.slice(2)) });
}
