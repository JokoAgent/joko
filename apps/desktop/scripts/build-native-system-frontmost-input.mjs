import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import nativeArtifacts from "./native-helper-artifacts.cjs";
import { downloadPinnedInput } from "./native-build-input.mjs";

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputRoot = join(desktopRoot, "dist", "native-system-frontmost-input");
const helperNames = nativeArtifacts.SIMPLE_NATIVE_ARTIFACTS.frontmost.helpers;
const helperName = helperNames[process.platform];
const output = helperName === undefined ? undefined : join(outputRoot, helperName);
const manifestPath = join(outputRoot, "manifest.json");
const electronVersion = "43.6.0";
const officialBase = `https://artifacts.electronjs.org/headers/dist/v${electronVersion}/`;
const headerName = `node-v${electronVersion}-headers.tar.gz`;
const headerDigest = "c4381ce4fa6470ba561e796a55c8c10f74b124ab645284862e725a492af126d2";
const checksumDigest = "4849831200cd1c76b3153f172706e84dcd1fd30a3061288ab534400e63a0f109";
const architectures = Object.freeze({
  x64: { compiler: "x64", machine: "X64", library: "x64/node.lib",
    sha256: "12f84f12fd7336f9dd8f3ba900e58b68ba9125f1f506528072a26c415564c0e5" },
  arm64: { compiler: "x64_arm64", machine: "ARM64", library: "arm64/node.lib",
    sha256: "6cffb1169b2f081a0ae497e86c694f35a938db0dbfb0cc348e4d2cd48e0f73b7" },
  ia32: { compiler: "x86", machine: "X86", library: "node.lib",
    sha256: "ef800c7e6fefca0e8642ed97b10248034b00eee63c53bd2dbc732da5e3488762" }
});
const headerNames = new Set([
  "node_api.h", "node_api_types.h", "js_native_api.h", "js_native_api_types.h"
]);
const trackpadArtifact = nativeArtifacts.SIMPLE_NATIVE_ARTIFACTS.trackpad;

mkdirSync(outputRoot, { recursive: true });
for (const name of Object.values(helperNames)) {
  const candidate = join(outputRoot, name);
  if (existsSync(candidate)) rmSync(candidate);
}
writeManifest(null, null);

if (process.platform === "win32" || process.platform === "darwin" || process.platform === "linux") {
  const architecture = process.platform === "win32" ? architectures[process.arch] :
    process.platform === "darwin" ?
      process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "arm64" : undefined :
      process.arch === "x64" || process.arch === "arm64" ? process.arch : undefined;
  if (architecture === undefined) throw new Error("The system frontmost native build architecture is unsupported.");
  const cacheBase = process.platform === "win32"
    ? process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local")
    : process.platform === "darwin" ? join(homedir(), "Library", "Caches")
      : process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache");
  if (!isAbsolute(cacheBase)) throw new Error("The system frontmost build cache must use an absolute location.");
  const cacheRoot = join(cacheBase,
    process.platform === "linux" ? "joko" : "Joko",
    process.platform === "linux" ? "build-cache" : "BuildCache",
    "system-frontmost-input", `electron-${electronVersion}`, process.arch);
  createCacheDirectory(cacheRoot);
  const checksums = await cachedInput(cacheRoot, "SHASUMS256.txt", "SHASUMS256.txt", checksumDigest, 16_384);
  const identities = new Map(checksums.toString("utf8").trim().split(/\r?\n/u).map(line => {
    const parsed = /^([a-f0-9]{64}) {2}(\S+)$/u.exec(line);
    if (parsed === null) throw new Error("The official Electron native checksums are invalid.");
    return [parsed[2], parsed[1]];
  }));
  if (identities.get(headerName) !== headerDigest || (process.platform === "win32" &&
      identities.get(architecture.library) !== architecture.sha256)) {
    throw new Error("The official Electron native checksums do not match the pinned build inputs.");
  }
  const headerArchive = await cachedInput(cacheRoot, headerName, headerName, headerDigest, 4 * 1024 * 1024);
  if (process.platform === "win32") {
    await cachedInput(cacheRoot, "node.lib", architecture.library, architecture.sha256, 8 * 1024 * 1024);
  }
  const includeRoot = join(cacheRoot, "include");
  createCacheDirectory(includeRoot);
  for (const [name, bytes] of unpackHeaders(headerArchive)) {
    cacheVerifiedBytes(join(includeRoot, name), bytes, digest(bytes));
  }
  if (process.platform === "win32") buildWindows(architecture, includeRoot, join(cacheRoot, "node.lib"));
  else if (process.platform === "darwin") {
    buildMac(architecture, includeRoot);
    buildMacTrackpad(process.arch, includeRoot, join(desktopRoot, "dist", trackpadArtifact.directory));
    if (process.argv[2] === "--check-trackpad-architectures") {
      const checkRoot = process.argv[3];
      if (!checkRoot || !isAbsolute(checkRoot)) throw new Error("The trackpad check output must use an absolute directory.");
      for (const target of ["x64", "arm64"]) buildMacTrackpad(target, includeRoot, join(checkRoot, target));
    }
  }
  else buildLinux(architecture, includeRoot);
  writeManifest(helperName, digest(readFileSync(output)));
}

function writeManifest(helper, sha256) {
  writeFileSync(manifestPath, `${JSON.stringify({
    architecture: process.arch, helper, platform: process.platform, protocolVersion: 1, sha256
  }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function createCacheDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (process.platform !== "linux") return;
  const metadata = lstatSync(path);
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || realpathSync(path) !== path ||
      metadata.uid !== process.getuid() || (metadata.mode & 0o022) !== 0) {
    throw new Error("The Linux system frontmost build cache must be a canonical directory owned by the current user.");
  }
}

async function cachedInput(directory, cacheName, officialName, expectedDigest, maximumBytes) {
  const path = join(directory, cacheName);
  if (existsSync(path)) return verifiedCache(path, expectedDigest, maximumBytes);
  const bytes = await downloadPinnedInput(new URL(officialName, officialBase), expectedDigest, maximumBytes);
  cacheVerifiedBytes(path, bytes, expectedDigest);
  return verifiedCache(path, expectedDigest, maximumBytes);
}

function cacheVerifiedBytes(path, bytes, expectedDigest) {
  if (digest(bytes) !== expectedDigest) throw new Error("An Electron native build input failed its pinned integrity check.");
  try {
    writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  verifiedCache(path, expectedDigest, bytes.length);
}

function verifiedCache(path, expectedDigest, maximumBytes) {
  const metadata = lstatSync(path);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size === 0 || metadata.size > maximumBytes ||
      (process.platform === "linux" && (metadata.uid !== process.getuid() || (metadata.mode & 0o022) !== 0))) {
    throw new Error("The cached Electron native build input is not a bounded regular file.");
  }
  const bytes = readFileSync(path);
  if (digest(bytes) !== expectedDigest) {
    throw new Error("The cached Electron native build input has changed; rebuild its cache explicitly.");
  }
  return bytes;
}

function unpackHeaders(archive) {
  const tar = gunzipSync(archive, { maxOutputLength: 16 * 1024 * 1024 });
  const headers = new Map();
  for (let offset = 0; offset + 512 <= tar.length;) {
    const entry = tar.subarray(offset, offset + 512);
    if (entry.every(byte => byte === 0)) break;
    const name = entry.subarray(0, 100).toString("utf8").split("\0", 1)[0];
    const sizeField = entry.subarray(124, 136).toString("ascii").split("\0", 1)[0].trim();
    if (!/^[0-7]+$/u.test(sizeField)) throw new Error("The pinned Electron headers archive size is invalid.");
    const size = Number.parseInt(sizeField, 8);
    const start = offset + 512;
    if (!Number.isSafeInteger(size) || start + size > tar.length) {
      throw new Error("The pinned Electron headers archive is truncated.");
    }
    for (const header of headerNames) {
      if (name !== `node_headers/include/node/${header}`) continue;
      if ((entry[156] !== 0 && entry[156] !== 48) || size === 0 || size > 512 * 1024 || headers.has(header)) {
        throw new Error("The pinned Electron headers archive contains an invalid Node-API header.");
      }
      headers.set(header, tar.subarray(start, start + size));
    }
    offset = start + Math.ceil(size / 512) * 512;
  }
  if (headers.size !== headerNames.size) throw new Error("The pinned Electron archive is missing a required Node-API header.");
  return headers;
}

function buildWindows(architecture, includeRoot, nodeLibrary) {
  const installerRoot = join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
    "Microsoft Visual Studio", "Installer");
  const vswhere = join(installerRoot, "vswhere.exe");
  if (!existsSync(vswhere)) throw new Error("Visual Studio C++ Build Tools are required for the system frontmost sampler.");
  const installation = run(vswhere, ["-latest", "-products", "*", "-requires",
    "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath"]).trim();
  const variables = join(installation, "VC", "Auxiliary", "Build", "vcvarsall.bat");
  if (installation === "" || !existsSync(variables) || /[\r\n"%!]/u.test(variables)) {
    throw new Error("The Visual Studio C++ toolchain could not be resolved safely.");
  }
  const environmentScript = join(outputRoot, "joko-frontmost-build-environment.cmd");
  const temporary = join(outputRoot, "joko-windows-frontmost-input.build.node");
  const object = join(outputRoot, "joko-windows-frontmost-input.build.obj");
  const library = join(outputRoot, "joko-windows-frontmost-input.build.lib");
  const exports = join(outputRoot, "joko-windows-frontmost-input.build.exp");
  const temporaryFiles = [environmentScript, temporary, object, library, exports];
  try {
    for (const file of temporaryFiles) { if (existsSync(file)) rmSync(file); }
    writeFileSync(environmentScript, `@echo off\r\ncall "${variables}" ${architecture.compiler} >nul\r\n` +
      "if errorlevel 1 exit /b %errorlevel%\r\nset\r\n", { encoding: "utf8", mode: 0o600 });
    const environment = {};
    const commandProcessor = process.env.ComSpec ?? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
    for (const line of run(commandProcessor, ["/d", "/c", environmentScript]).split(/\r?\n/u)) {
      const separator = line.indexOf("=");
      if (separator > 0) environment[line.slice(0, separator)] = line.slice(separator + 1);
    }
    run("cl.exe", ["/nologo", "/std:c++17", "/O2", "/MT", "/EHsc", "/LD",
      "/DBUILDING_NODE_EXTENSION", "/DNAPI_VERSION=8", `/I${includeRoot}`, `/Fo${object}`,
      `/Fe${temporary}`, join(desktopRoot, "native", "system-frontmost-input", "windows-frontmost-input.cc"),
      "/link", "/BREPRO", `/MACHINE:${architecture.machine}`, `/IMPLIB:${library}`,
      "/DELAYLOAD:node.exe", nodeLibrary, "user32.lib", "dwmapi.lib", "ole32.lib", "delayimp.lib"], environment);
    if (!existsSync(temporary)) throw new Error("The system frontmost native build produced no sampler.");
    renameSync(temporary, output);
    buildWindowsFilePreview(architecture, environment);
  } finally {
    for (const file of temporaryFiles) { if (existsSync(file)) rmSync(file); }
  }
}

function buildWindowsFilePreview(architecture, environment) {
  const artifact = nativeArtifacts.SIMPLE_NATIVE_ARTIFACTS.filePreview;
  const directory = join(desktopRoot, "dist", artifact.directory);
  const helper = artifact.helpers.win32;
  const destination = join(directory, helper);
  const binary = join(directory, "joko-file-preview.build.exe");
  const object = join(directory, "joko-file-preview.build.obj");
  mkdirSync(directory, { recursive: true });
  try {
    run("cl.exe", ["/nologo", "/std:c++17", "/O2", "/MT", "/EHsc", "/DUNICODE", "/D_UNICODE", "/DNOMINMAX",
      `/Fo${object}`, `/Fe${binary}`, join(desktopRoot, "native", "file-preview", "windows-file-preview.cc"),
      "/link", "/BREPRO", `/MACHINE:${architecture.machine}`, "user32.lib", "gdi32.lib", "ole32.lib", "shell32.lib",
      "shlwapi.lib", "urlmon.lib", "uuid.lib"], environment);
    renameSync(binary, destination);
    writeFileSync(join(directory, "manifest.json"), `${JSON.stringify({ platform: "win32", architecture: process.arch, helper,
      protocolVersion: 1, sha256: digest(readFileSync(destination)) }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  } finally {
    for (const file of [binary, object]) if (existsSync(file)) rmSync(file);
  }
}

function buildMac(architecture, includeRoot) {
  const sdkRoot = run("xcrun", ["--sdk", "macosx", "--show-sdk-path"], undefined, 10_000).trim();
  if (sdkRoot === "" || /[\r\n]/u.test(sdkRoot) || !existsSync(join(sdkRoot, "usr", "lib", "libproc.tbd"))) {
    throw new Error("The macOS SDK must provide the public process identity library.");
  }
  const temporary = join(outputRoot, "joko-macos-frontmost-input.build.node");
  try {
    if (existsSync(temporary)) rmSync(temporary);
    run("xcrun", ["--sdk", "macosx", "clang++", "-std=c++17", "-O2", "-fobjc-arc",
      "-bundle", "-undefined", "dynamic_lookup", "-arch", architecture, "-isysroot", sdkRoot,
      "-DNAPI_VERSION=8", `-I${includeRoot}`,
      join(desktopRoot, "native", "system-frontmost-input", "macos-frontmost-input.mm"),
      "-framework", "AppKit", "-framework", "ApplicationServices", "-framework", "CoreGraphics",
      "-lproc", "-o", temporary], undefined, 60_000);
    if (!existsSync(temporary)) throw new Error("The macOS system frontmost native build produced no helper.");
    renameSync(temporary, output);
  } finally {
    if (existsSync(temporary)) rmSync(temporary);
  }
}

function buildMacTrackpad(architecture, includeRoot, directory) {
  const helper = trackpadArtifact.helpers.darwin;
  const destination = join(directory, helper);
  const temporary = join(directory, "joko-macos-trackpad.build.node");
  mkdirSync(directory, { recursive: true });
  try {
    run("xcrun", ["--sdk", "macosx", "clang++", "-std=c++17", "-O2", "-fobjc-arc",
      "-bundle", "-undefined", "dynamic_lookup", "-arch", architecture === "x64" ? "x86_64" : architecture,
      "-DNAPI_VERSION=8", `-I${includeRoot}`, join(desktopRoot, "native", "trackpad", "macos-trackpad.mm"),
      "-framework", "AppKit", "-o", temporary], undefined, 60_000);
    renameSync(temporary, destination);
    writeFileSync(join(directory, "manifest.json"), `${JSON.stringify({
      architecture, helper, platform: "darwin", protocolVersion: 1, sha256: digest(readFileSync(destination))
    }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  } finally {
    if (existsSync(temporary)) rmSync(temporary);
  }
}

function buildLinux(architecture, includeRoot) {
  const dependencies = ["xcb", "xcb-res", "xcb-xkb", "xcb-shape"];
  const compilerFlags = pkgConfigFlags(run("pkg-config", ["--cflags", ...dependencies], undefined, 10_000));
  const linkerFlags = pkgConfigFlags(run("pkg-config", ["--libs", ...dependencies], undefined, 10_000));
  const temporary = join(outputRoot, "joko-linux-frontmost-input.build.node");
  try {
    if (existsSync(temporary)) rmSync(temporary);
    run("c++", ["-std=c++17", "-O2", "-fPIC", "-shared", "-pthread",
      "-DBUILDING_NODE_EXTENSION", "-DNAPI_VERSION=8", `-I${includeRoot}`, ...compilerFlags,
      join(desktopRoot, "native", "system-frontmost-input", "linux-frontmost-input.cc"),
      ...linkerFlags, "-o", temporary], undefined, 60_000);
    if (!existsSync(temporary)) throw new Error("The Linux system frontmost native build produced no helper.");
    const bytes = readFileSync(temporary);
    const machine = architecture === "x64" ? 62 : 183;
    if (bytes.length < 20 || bytes[0] !== 0x7f || bytes.subarray(1, 4).toString("ascii") !== "ELF" ||
        bytes[4] !== 2 || bytes[5] !== 1 || bytes.readUInt16LE(18) !== machine) {
      throw new Error("The Linux system frontmost native build produced a different artifact architecture.");
    }
    renameSync(temporary, output);
  } finally {
    if (existsSync(temporary)) rmSync(temporary);
  }
}

// pkg-config quotes paths containing spaces. Decode its arguments without a shell.
function pkgConfigFlags(value) {
  const argumentsList = [];
  let argument = "";
  let quote = null;
  let escaped = false;
  let started = false;
  for (const character of value.trim()) {
    if (escaped) {
      argument += character;
      escaped = false;
      started = true;
    } else if (character === "\\" && quote !== "'") {
      escaped = true;
      started = true;
    } else if (quote !== null) {
      if (character === quote) quote = null;
      else argument += character;
    } else if (character === "'" || character === '"') {
      quote = character;
      started = true;
    } else if (/\s/u.test(character)) {
      if (started) argumentsList.push(argument);
      argument = "";
      started = false;
    } else {
      argument += character;
      started = true;
    }
  }
  if (escaped || quote !== null) throw new Error("The Linux native dependencies returned incomplete build arguments.");
  if (started) argumentsList.push(argument);
  return argumentsList;
}

function run(command, args, environment, timeoutMs) {
  const result = spawnSync(command, args, { cwd: desktopRoot, env: environment ?? process.env,
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, maxBuffer: 1024 * 1024,
    ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }) });
  if (result.error !== undefined || result.status !== 0) {
    throw new Error((result.stderr || result.stdout || result.error?.message || "The system frontmost native build failed.").trim());
  }
  return result.stdout;
}
