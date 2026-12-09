import { randomUUID, createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { constants as fsConstants, createReadStream, createWriteStream, existsSync } from "node:fs";
import { access, chmod, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import https from "node:https";
import type { IncomingMessage } from "node:http";
import { dirname, join, posix, relative, resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createZstdDecompress } from "node:zlib";

import { LocalRuntimeError } from "./errors.js";
import { runtimeAbortReason } from "./runtime-wait.js";
import { assertArchiveEntrySafe, assertPathWithin } from "./security.js";
import type { RuntimeInstallProgress, RuntimePreflight } from "./types.js";

export const OFFICIAL_RELEASE_API = "https://api.github.com/repos/ollama/ollama/releases/latest";
export const DOWNLOAD_TIMEOUT_MS = 60_000;
export const EXTRACT_TIMEOUT_MS = 60_000;
export const LARGE_ARCHIVE_EXTRACT_TIMEOUT_MS = 15 * 60_000;
export const MIN_RUNTIME_INSTALL_FREE_BYTES = 1536 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const MAX_ARCHIVE_ENTRIES = 8_192;
const MAX_TAR_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_TAR_STDERR_BYTES = 2_048;
const MAX_DECOMPRESSED_ARCHIVE_BYTES = 16 * 1024 * 1024 * 1024;
const LINUX_TAR_CANDIDATES = ["/usr/bin/tar", "/bin/tar"] as const;

const ASSETS_BY_TARGET = new Map<string, readonly string[]>([
  ["darwin-arm64", ["ollama-darwin.tgz"]],
  ["darwin-x64", ["ollama-darwin.tgz"]],
  ["win32-arm64", ["ollama-windows-arm64.zip"]],
  ["win32-x64", ["ollama-windows-amd64.zip"]],
  ["linux-arm64", ["ollama-linux-arm64.tar.zst", "ollama-linux-arm64.tgz"]],
  ["linux-x64", ["ollama-linux-amd64.tar.zst", "ollama-linux-amd64.tgz"]]
]);
const ALLOWED_ASSET_NAMES = new Set([...ASSETS_BY_TARGET.values()].flat());
const DOWNLOAD_HOSTS = new Set([
  "github.com",
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com",
  "github-releases.githubusercontent.com"
]);
const VERSION_RE = /^v?(\d+\.\d+\.\d+)$/u;
const DIGEST_RE = /^sha256:([a-f0-9]{64})$/iu;

export interface OfficialRuntimeAsset {
  readonly version: string;
  readonly assetName: string;
  readonly url: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface ManagedRuntimeManifest {
  readonly format: 1;
  readonly version: string;
  readonly binaryRelativePath: string;
  readonly archiveSha256: string;
}

export function runtimeAssetCandidates(platform: NodeJS.Platform, arch: NodeJS.Architecture): readonly string[] {
  return ASSETS_BY_TARGET.get(`${platform}-${arch}`) ?? [];
}

export function runtimeAssetName(platform: NodeJS.Platform, arch: NodeJS.Architecture): string | undefined {
  return runtimeAssetCandidates(platform, arch)[0];
}

export function supportsManagedRuntimeInstall(platform: NodeJS.Platform, arch: NodeJS.Architecture): boolean {
  return runtimeAssetName(platform, arch) !== undefined;
}

export function runtimeInstallPreflight(input: {
  readonly platform: NodeJS.Platform;
  readonly arch: NodeJS.Architecture;
  readonly freeDiskBytes?: number;
  readonly archiveSizeBytes?: number;
}): RuntimePreflight {
  const supported = supportsManagedRuntimeInstall(input.platform, input.arch);
  if (input.archiveSizeBytes !== undefined && !validAssetSize(input.archiveSizeBytes)) {
    throw new LocalRuntimeError("DOWNLOAD_REJECTED", "The official runtime asset size is invalid.");
  }
  const requiredDiskBytes = MIN_RUNTIME_INSTALL_FREE_BYTES + (input.archiveSizeBytes ?? 0);
  const disk = input.freeDiskBytes === undefined
    ? "unknown" as const
    : input.freeDiskBytes >= requiredDiskBytes
      ? "sufficient" as const
      : "insufficient" as const;
  return {
    allowed: supported && disk !== "insufficient",
    memory: "unknown",
    disk,
    requiredDiskBytes,
    ...(!supported
      ? { publicErrorCode: "UNSUPPORTED_PLATFORM" as const }
      : disk === "insufficient"
        ? { publicErrorCode: "DISK_SPACE_LOW" as const }
        : {})
  };
}

export function isAllowedDownloadUrl(value: string, expectedAssetName?: string, expectedVersion?: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password || !DOWNLOAD_HOSTS.has(url.hostname.toLowerCase())) return false;
  if (url.hostname.toLowerCase() !== "github.com") return true;
  const asset = /^\/ollama\/ollama\/releases\/download\/v(\d+\.\d+\.\d+)\/([A-Za-z0-9._-]+)$/u.exec(url.pathname);
  return asset?.[2] !== undefined && ALLOWED_ASSET_NAMES.has(asset[2])
    && (expectedAssetName === undefined || asset[2] === expectedAssetName)
    && (expectedVersion === undefined || asset[1] === expectedVersion);
}

export function selectOfficialAsset(
  release: unknown,
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture
): OfficialRuntimeAsset | undefined {
  const candidates = runtimeAssetCandidates(platform, arch);
  if (candidates.length === 0 || release === null || typeof release !== "object") return undefined;
  const root = release as Record<string, unknown>;
  const match = typeof root["tag_name"] === "string" ? VERSION_RE.exec(root["tag_name"].trim()) : null;
  if (match?.[1] === undefined || !Array.isArray(root["assets"])) return undefined;
  let assetName: string | undefined;
  let found: unknown;
  for (const candidate of candidates) {
    const matched = root["assets"].find(
      (value) => value !== null && typeof value === "object" && (value as Record<string, unknown>)["name"] === candidate
    );
    if (matched !== undefined) {
      assetName = candidate;
      found = matched;
      break;
    }
  }
  if (assetName === undefined || found === undefined || found === null || typeof found !== "object") return undefined;
  const item = found as Record<string, unknown>;
  const digest = typeof item["digest"] === "string" ? DIGEST_RE.exec(item["digest"].trim()) : null;
  const sizeBytes = item["size"];
  const url = item["browser_download_url"];
  if (digest?.[1] === undefined || !validAssetSize(sizeBytes)) return undefined;
  if (typeof url !== "string" || !isAllowedDownloadUrl(url, assetName, match[1])) return undefined;
  return { version: match[1], assetName, url, sha256: digest[1].toLowerCase(), sizeBytes };
}

function validAssetSize(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    && value <= Number.MAX_SAFE_INTEGER - MIN_RUNTIME_INSTALL_FREE_BYTES;
}

async function boundedReleaseJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > 2 * 1024 * 1024) throw new LocalRuntimeError("DOWNLOAD_REJECTED", "The official release response is too large.");
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > 2 * 1024 * 1024) throw new LocalRuntimeError("DOWNLOAD_REJECTED", "The official release response is too large.");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new LocalRuntimeError("DOWNLOAD_REJECTED", "The official release response is invalid.");
  }
}

export async function resolveOfficialAsset(input: {
  readonly platform: NodeJS.Platform;
  readonly arch: NodeJS.Architecture;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}): Promise<OfficialRuntimeAsset> {
  if (input.signal?.aborted) throw runtimeAbortReason(input.signal);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  const onAbort = () => controller.abort();
  input.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await (input.fetchImpl ?? fetch)(OFFICIAL_RELEASE_API, {
      method: "GET",
      redirect: "error",
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "Joko-Orchestrator",
        "x-github-api-version": "2022-11-28"
      },
      signal: controller.signal
    });
    if (!response.ok) throw new LocalRuntimeError("DOWNLOAD_REJECTED", "The official release could not be resolved.");
    const asset = selectOfficialAsset(await boundedReleaseJson(response), input.platform, input.arch);
    if (input.signal?.aborted) throw runtimeAbortReason(input.signal);
    if (controller.signal.aborted) throw new LocalRuntimeError("DOWNLOAD_TIMEOUT", "The official release lookup timed out.");
    if (asset === undefined) throw new LocalRuntimeError(runtimeAssetName(input.platform, input.arch) === undefined ? "UNSUPPORTED_PLATFORM" : "DOWNLOAD_REJECTED", "No verified runtime asset is available for this platform.");
    return asset;
  } catch (error) {
    if (input.signal?.aborted) throw new LocalRuntimeError("OPERATION_CANCELLED", "The operation was cancelled.");
    if (controller.signal.aborted) throw new LocalRuntimeError("DOWNLOAD_TIMEOUT", "The official release lookup timed out.");
    if (error instanceof LocalRuntimeError) throw error;
    throw new LocalRuntimeError("DOWNLOAD_REJECTED", "The official release could not be resolved.");
  } finally {
    clearTimeout(timeout);
    input.signal?.removeEventListener("abort", onAbort);
  }
}

export async function downloadOfficialAsset(input: {
  readonly asset: OfficialRuntimeAsset;
  readonly destination: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (completedBytes: number, totalBytes: number) => void;
  readonly get?: typeof https.get;
}): Promise<void> {
  if (input.signal?.aborted) throw runtimeAbortReason(input.signal);
  if (!isAllowedDownloadUrl(input.asset.url, input.asset.assetName, input.asset.version) || !validAssetSize(input.asset.sizeBytes)
    || !/^[a-f0-9]{64}$/iu.test(input.asset.sha256)) {
    throw new LocalRuntimeError("DOWNLOAD_REJECTED", "The runtime asset is not allowlisted.");
  }
  await mkdir(dirname(input.destination), { recursive: true });
  const temporary = `${input.destination}.${randomUUID()}.part`;
  const digest = createHash("sha256");
  let completed = 0;
  const get = input.get ?? https.get;
  const stalled = new AbortController();
  const signal = input.signal === undefined ? stalled.signal : AbortSignal.any([input.signal, stalled.signal]);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const resetTimeout = (): void => {
    clearTimeout(timeout);
    timeout = setTimeout(() => stalled.abort(new LocalRuntimeError("DOWNLOAD_TIMEOUT", "The runtime download stalled.")), DOWNLOAD_TIMEOUT_MS);
  };
  try {
    let url = input.asset.url;
    let response: IncomingMessage;
    for (let redirects = 0; ; redirects++) {
      if (redirects > MAX_REDIRECTS || !isAllowedDownloadUrl(url, input.asset.assetName, input.asset.version)) {
        throw new LocalRuntimeError("DOWNLOAD_REJECTED", "The runtime download redirected to a blocked location.");
      }
      resetTimeout();
      response = await openDownloadResponse(url, get, signal);
      if (signal.aborted) { response.destroy(); throw runtimeAbortReason(signal); }
      const status = response.statusCode ?? 0;
      if (status < 300 || status >= 400 || response.headers.location === undefined) break;
      response.destroy();
      try { url = new URL(response.headers.location, url).toString(); }
      catch { throw new LocalRuntimeError("DOWNLOAD_REJECTED", "The runtime returned an invalid redirect location."); }
    }
    const declared = Number(response.headers["content-length"] ?? input.asset.sizeBytes);
    if (response.statusCode !== 200 || !Number.isSafeInteger(declared) || declared !== input.asset.sizeBytes) {
      response.destroy();
      throw new LocalRuntimeError(declared > input.asset.sizeBytes ? "DOWNLOAD_TOO_LARGE" : "DOWNLOAD_REJECTED", "The runtime download size differs from its verified release.");
    }
    resetTimeout();
    const verify = new Transform({ transform(chunk: Buffer, _encoding, done) {
      if (signal.aborted) { done(runtimeAbortReason(signal)); return; }
      resetTimeout();
      completed += chunk.byteLength;
      if (completed > input.asset.sizeBytes) { done(new LocalRuntimeError("DOWNLOAD_TOO_LARGE", "The runtime download exceeded its verified size.")); return; }
      digest.update(chunk);
      try { input.onProgress?.(completed, input.asset.sizeBytes); }
      catch { done(new LocalRuntimeError("DOWNLOAD_REJECTED", "The runtime download progress could not be saved.")); return; }
      done(null, chunk);
    } });
    await pipeline(response, verify, createWriteStream(temporary, { flags: "wx", mode: 0o600 }), { signal });
    clearTimeout(timeout);
    if (signal.aborted) throw runtimeAbortReason(signal);
    if (completed !== input.asset.sizeBytes || digest.digest("hex") !== input.asset.sha256.toLowerCase()) {
      throw new LocalRuntimeError("CHECKSUM_MISMATCH", "The runtime download did not match the official checksum.");
    }
    await rename(temporary, input.destination);
  } catch (error) {
    if (signal.aborted) throw runtimeAbortReason(signal);
    if (error instanceof LocalRuntimeError) throw error;
    throw new LocalRuntimeError("DOWNLOAD_REJECTED", "The runtime download failed.");
  } finally {
    clearTimeout(timeout);
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

function openDownloadResponse(url: string, get: typeof https.get, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolveResponse, reject) => {
    let request: ReturnType<typeof https.get> | undefined;
    const cleanup = () => signal.removeEventListener("abort", abort);
    const abort = () => { cleanup(); request?.destroy(); reject(runtimeAbortReason(signal)); };
    if (signal.aborted) { abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
    try {
      request = get(url, { headers: { "user-agent": "Joko-Orchestrator" } }, response => {
        cleanup();
        if (signal.aborted) response.destroy();
        else resolveResponse(response);
      });
      request.on("error", error => { cleanup(); reject(error); });
      if (signal.aborted) abort();
    } catch (error) { cleanup(); reject(error); }
  });
}

async function isExecutableRegularFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolveLinuxTarBinary(
  canExecute: (filePath: string) => Promise<boolean> = isExecutableRegularFile
): Promise<string> {
  for (const candidate of LINUX_TAR_CANDIDATES) {
    if (await canExecute(candidate)) return candidate;
  }
  throw new LocalRuntimeError("ARCHIVE_REJECTED", "The system tar executable is not available.");
}

async function resolveTarBinary(
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
  canExecute?: (filePath: string) => Promise<boolean>
): Promise<string> {
  if (platform === "win32") {
    return join(environment["SystemRoot"] ?? environment["windir"] ?? "C:\\Windows", "System32", "tar.exe");
  }
  if (platform === "linux") {
    return resolveLinuxTarBinary(canExecute);
  }
  return "/usr/bin/tar";
}

function execFileText(binary: string, arguments_: readonly string[], timeoutMs: number, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return Promise.reject(runtimeAbortReason(signal));
  return new Promise((resolvePromise, reject) => {
    let closed = false;
    let result: { readonly error: Error | null; readonly stdout: string } | undefined;
    const finish = () => {
      if (!closed || result === undefined) return;
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) reject(runtimeAbortReason(signal));
      else if (result.error !== null) reject(new LocalRuntimeError("ARCHIVE_REJECTED", "The runtime archive could not be inspected or extracted."));
      else resolvePromise(result.stdout);
    };
    const child = execFile(binary, [...arguments_], { timeout: timeoutMs, killSignal: "SIGKILL", encoding: "utf8", maxBuffer: MAX_TAR_STDOUT_BYTES },
      (error, stdout) => { result = { error, stdout }; finish(); });
    child.once("close", () => { closed = true; finish(); });
    const abort = () => {
      try { child.kill("SIGKILL"); } catch { /* The child close receipt still owns staging cleanup. */ }
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
}

async function runZstdTarText(input: {
  readonly binary: string;
  readonly archivePath: string;
  readonly arguments_: readonly string[];
  readonly timeoutMs: number;
  readonly maxDecompressedBytes: number;
  readonly signal?: AbortSignal;
}): Promise<string> {
  if (input.signal?.aborted) throw runtimeAbortReason(input.signal);
  const controller = new AbortController();
  let timedOut = false;
  let stdoutOverflow = false;
  let decompressedOverflow = false;
  const onExternalAbort = () => controller.abort(runtimeAbortReason(input.signal!));
  input.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, input.timeoutMs);

  const child = spawn(input.binary, [...input.arguments_], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });

  const killChild = () => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch { /* The child close receipt still owns staging cleanup. */ }
    }
  };
  controller.signal.addEventListener("abort", killChild, { once: true });

  const stdoutChunks: Buffer[] = [];
  let stdoutBytes = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    stdoutBytes += chunk.byteLength;
    if (stdoutBytes > MAX_TAR_STDOUT_BYTES) {
      stdoutOverflow = true;
      controller.abort();
      return;
    }
    stdoutChunks.push(chunk);
  });

  let stderrBytes = 0;
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderrBytes < MAX_TAR_STDERR_BYTES) {
      stderrBytes += chunk.byteLength;
    }
  });

  let pipelineDone = false;
  const childClosed = new Promise<void>((resolvePromise, reject) => {
    let settled = false;
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (error !== undefined) {
        if (!pipelineDone) controller.abort();
        reject(error);
      } else {
        resolvePromise();
      }
    };
    child.on("error", (error) => {
      if (child.pid === undefined) settle(error);
    });
    child.once("close", (code, termSignal) => {
      if (code === 0 && termSignal === null) {
        settle();
      } else {
        settle(new LocalRuntimeError("ARCHIVE_REJECTED", "The runtime archive could not be inspected or extracted."));
      }
    });
  });

  let decompressedBytes = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (controller.signal.aborted) {
        callback(new LocalRuntimeError("OPERATION_CANCELLED", "The archive stream was aborted."));
        return;
      }
      decompressedBytes += chunk.byteLength;
      if (decompressedBytes > input.maxDecompressedBytes) {
        decompressedOverflow = true;
        callback(new LocalRuntimeError("ARCHIVE_REJECTED", "The runtime archive exceeded the maximum decompressed size."));
        return;
      }
      callback(null, chunk);
    }
  });

  const pipePromise = pipeline(
    createReadStream(input.archivePath),
    createZstdDecompress(),
    meter,
    child.stdin,
    { signal: controller.signal }
  ).then(() => {
    pipelineDone = true;
  }).catch((error: unknown) => {
    pipelineDone = true;
    killChild();
    throw error;
  });

  try {
    const [pipeResult, childResult] = await Promise.allSettled([pipePromise, childClosed]);
    if (input.signal?.aborted) throw runtimeAbortReason(input.signal);
    if (decompressedOverflow) {
      throw new LocalRuntimeError("ARCHIVE_REJECTED", "The runtime archive exceeded the maximum decompressed size.");
    }
    if (stdoutOverflow) {
      throw new LocalRuntimeError("ARCHIVE_REJECTED", "The runtime archive listing is too large.");
    }
    if (timedOut) {
      throw new LocalRuntimeError("ARCHIVE_REJECTED", "The runtime archive could not be inspected or extracted.");
    }
    if (pipeResult.status === "rejected" || childResult.status === "rejected") {
      throw new LocalRuntimeError("ARCHIVE_REJECTED", "The runtime archive could not be inspected or extracted.");
    }
    return Buffer.concat(stdoutChunks).toString("utf8");
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onExternalAbort);
    controller.signal.removeEventListener("abort", killChild);
    killChild();
  }
}

function canonicalArchivePath(name: string, platform: NodeJS.Platform): string {
  const normalized = posix.normalize(name.replaceAll("\\", "/")).replace(/\/$/u, "");
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

function validateRuntimeArchiveEntries(entries: readonly string[], listing: string, platform: NodeJS.Platform): void {
  const names = new Set<string>();
  const directories = new Set<string>();
  for (const entry of entries) {
    assertArchiveEntrySafe(entry);
    if (/[\u0000-\u001f\u007f:]/u.test(entry)) {
      throw new LocalRuntimeError("ARCHIVE_REJECTED", "The runtime archive contains an invalid entry.");
    }
    const name = canonicalArchivePath(entry, platform);
    if (name === "." && (entry === "./" || entry === ".")) {
      directories.add(".");
      continue;
    }
    if (names.has(name)) {
      throw new LocalRuntimeError("ARCHIVE_REJECTED", "The runtime archive contains duplicate paths.");
    }
    names.add(name);
    if (entry.replaceAll("\\", "/").endsWith("/")) {
      directories.add(name);
    }
  }
  const links = new Map<string, string>();
  for (const line of listing.split(/\r?\n/u).filter(Boolean)) {
    if (/^[-d]/u.test(line)) continue;
    const symbolic = line.startsWith("l");
    const hard = line.startsWith("h");
    const match = (
      symbolic
        ? /\s([A-Za-z0-9_./+-]+) -> ([A-Za-z0-9_./+-]+)$/u
        : hard
          ? /\s([A-Za-z0-9_./+-]+) link to ([A-Za-z0-9_./+-]+)$/u
          : undefined
    )?.exec(line);
    if (!match) {
      throw new LocalRuntimeError("ARCHIVE_REJECTED", "The runtime archive contains an unsupported entry or link.");
    }
    const name = canonicalArchivePath(match[1]!, platform);
    const rawTarget = match[2]!;
    if (posix.isAbsolute(rawTarget) || /[\u0000-\u001f\u007f:]/u.test(rawTarget)) {
      throw new LocalRuntimeError("ARCHIVE_REJECTED", "The runtime archive link escapes its destination.");
    }
    const baseName = posix.basename(name);
    if (baseName === "ollama" || baseName === "ollama.exe") {
      throw new LocalRuntimeError("ARCHIVE_REJECTED", "The runtime executable must not be a link.");
    }
    const destination = canonicalArchivePath(
      symbolic ? posix.join(posix.dirname(name), rawTarget) : rawTarget,
      platform
    );
    if (
      !names.has(name) ||
      links.has(name) ||
      directories.has(name) ||
      destination === "." ||
      destination === ".." ||
      destination.startsWith("../") ||
      !names.has(destination) ||
      directories.has(destination)
    ) {
      throw new LocalRuntimeError("ARCHIVE_REJECTED", "The runtime archive link escapes its owned files.");
    }
    links.set(name, destination);
  }
  for (const [name, target] of links) {
    if ([...names].some((candidate) => candidate.startsWith(`${name}/`))) {
      throw new LocalRuntimeError("ARCHIVE_REJECTED", "The runtime archive traverses a linked directory.");
    }
    const seen = new Set([name]);
    let current = target;
    while (links.has(current)) {
      if (seen.has(current)) {
        throw new LocalRuntimeError("ARCHIVE_REJECTED", "The runtime archive contains a link cycle.");
      }
      seen.add(current);
      current = links.get(current)!;
    }
    if (directories.has(current)) {
      throw new LocalRuntimeError("ARCHIVE_REJECTED", "The runtime archive contains a directory link.");
    }
  }
}

async function validateExtractedTree(currentDir: string, realRoot: string, depth = 0): Promise<string[]> {
  if (depth > 8) throw new LocalRuntimeError("ARCHIVE_REJECTED", "The runtime archive is nested too deeply.");
  const binaries: string[] = [];
  for (const entry of await readdir(currentDir, { withFileTypes: true })) {
    const candidate = join(currentDir, entry.name);
    assertPathWithin(realRoot, candidate);
    const entryStat = await lstat(candidate);
    if (entryStat.isSymbolicLink()) {
      if (entry.name === "ollama" || entry.name === "ollama.exe") {
        throw new LocalRuntimeError("ARCHIVE_REJECTED", "The runtime executable must not be a symbolic link.");
      }
      const target = await realpath(candidate);
      assertPathWithin(realRoot, target);
      const targetStat = await lstat(target);
      if (!targetStat.isFile()) {
        throw new LocalRuntimeError("ARCHIVE_REJECTED", "The runtime archive contains an invalid symbolic link.");
      }
      continue;
    }
    if (entryStat.isDirectory()) {
      binaries.push(...await validateExtractedTree(candidate, realRoot, depth + 1));
    } else if (entryStat.isFile()) {
      if (entry.name === "ollama" || entry.name === "ollama.exe") binaries.push(candidate);
    } else {
      throw new LocalRuntimeError("ARCHIVE_REJECTED", "The runtime archive contains an unsupported entry.");
    }
  }
  return binaries;
}

export async function extractOfficialArchive(input: {
  readonly archivePath: string;
  readonly destination: string;
  readonly platform: NodeJS.Platform;
  readonly environment?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly maxDecompressedBytes?: number;
  readonly canExecuteTar?: (filePath: string) => Promise<boolean>;
}): Promise<string> {
  if (input.signal?.aborted) throw runtimeAbortReason(input.signal);
  const tar = await resolveTarBinary(input.platform, input.environment ?? process.env, input.canExecuteTar);
  if (input.signal?.aborted) throw runtimeAbortReason(input.signal);
  const isZstd = input.archivePath.toLowerCase().endsWith(".tar.zst");
  const timeoutMs = isZstd || input.platform === "linux" || input.platform === "win32"
    ? LARGE_ARCHIVE_EXTRACT_TIMEOUT_MS
    : EXTRACT_TIMEOUT_MS;
  const maxDecompressedBytes = input.maxDecompressedBytes ?? MAX_DECOMPRESSED_ARCHIVE_BYTES;
  const runTar = (zstdArguments: readonly string[], fileArguments: readonly string[]) =>
    isZstd
      ? runZstdTarText({
          binary: tar,
          archivePath: input.archivePath,
          arguments_: zstdArguments,
          timeoutMs,
          maxDecompressedBytes,
          ...(input.signal === undefined ? {} : { signal: input.signal })
        })
      : execFileText(tar, fileArguments, timeoutMs, input.signal);

  const entries = (await runTar(["-tf", "-"], ["-tf", input.archivePath])).split(/\r?\n/u).filter(Boolean);
  if (entries.length === 0 || entries.length > MAX_ARCHIVE_ENTRIES) {
    throw new LocalRuntimeError("ARCHIVE_REJECTED", "The runtime archive has an invalid entry count.");
  }
  for (const entry of entries) assertArchiveEntrySafe(entry);
  const verbose = await runTar(["-tvf", "-"], ["-tvf", input.archivePath]);
  validateRuntimeArchiveEntries(entries, verbose, input.platform);

  let createdDestination = false;
  try {
    await mkdir(input.destination, { recursive: true, mode: 0o700 });
    createdDestination = true;
    await runTar(
      ["-xf", "-", "-C", input.destination, "--no-same-owner", "--no-same-permissions"],
      ["-xf", input.archivePath, "-C", input.destination, "--no-same-owner", "--no-same-permissions"]
    );
    if (input.signal?.aborted) throw runtimeAbortReason(input.signal);
    const realDestination = await realpath(input.destination);
    const binaries = await validateExtractedTree(realDestination, realDestination);
    if (binaries.length !== 1) {
      throw new LocalRuntimeError("ARCHIVE_REJECTED", "The runtime archive must contain exactly one executable.");
    }
    const binary = binaries[0]!;
    assertPathWithin(realDestination, await realpath(binary));
    if (input.platform !== "win32") await chmod(binary, 0o755);
    return binary;
  } catch (error) {
    if (createdDestination) {
      await rm(input.destination, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  }
}

export function runtimeRoot(dataRoot: string): string {
  return join(dataRoot, "local-model-runtime", "ollama");
}

export function runtimeManifestPath(dataRoot: string): string {
  return join(runtimeRoot(dataRoot), "current.json");
}

export async function readManagedRuntimeManifest(dataRoot: string): Promise<ManagedRuntimeManifest | undefined> {
  try {
    const root = runtimeRoot(dataRoot);
    const parsed = JSON.parse(await readFile(runtimeManifestPath(dataRoot), "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object") return undefined;
    const value = parsed as Record<string, unknown>;
    if (value["format"] !== 1 || typeof value["version"] !== "string" || typeof value["binaryRelativePath"] !== "string" || typeof value["archiveSha256"] !== "string") return undefined;
    assertArchiveEntrySafe(value["binaryRelativePath"]);
    const binary = resolve(root, value["binaryRelativePath"]);
    assertPathWithin(root, binary);
    if (!existsSync(binary)) return undefined;
    return value as unknown as ManagedRuntimeManifest;
  } catch {
    return undefined;
  }
}

export async function managedRuntimeBinary(dataRoot: string): Promise<string | undefined> {
  const manifest = await readManagedRuntimeManifest(dataRoot);
  if (manifest === undefined) return undefined;
  const root = runtimeRoot(dataRoot);
  const binary = resolve(root, manifest.binaryRelativePath);
  try {
    const stat = await lstat(binary);
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
    assertPathWithin(await realpath(root), await realpath(binary));
    return binary;
  } catch {
    return undefined;
  }
}

export async function installManagedRuntime(input: {
  readonly dataRoot: string;
  readonly platform: NodeJS.Platform;
  readonly arch: NodeJS.Architecture;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: RuntimeInstallProgress) => void;
  readonly resolveAsset?: typeof resolveOfficialAsset;
  readonly downloadAsset?: typeof downloadOfficialAsset;
  readonly extractArchive?: typeof extractOfficialArchive;
  readonly readFreeDiskBytes?: (directory: string) => Promise<number>;
}): Promise<{ readonly version: string; readonly binary: string; readonly archiveSha256: string }> {
  const checkCancelled = () => {
    if (input.signal?.aborted) throw runtimeAbortReason(input.signal);
  };
  checkCancelled();
  const emit = (progress: RuntimeInstallProgress) => input.onProgress?.(progress);
  emit({ phase: "resolving", done: false });
  const asset = await (input.resolveAsset ?? resolveOfficialAsset)({ platform: input.platform, arch: input.arch, signal: input.signal });
  checkCancelled();
  if (!runtimeAssetCandidates(input.platform, input.arch).includes(asset.assetName) || VERSION_RE.exec(asset.version)?.[1] !== asset.version) {
    throw new LocalRuntimeError("DOWNLOAD_REJECTED", "The verified runtime asset does not match the installation target.");
  }
  const root = runtimeRoot(input.dataRoot);
  const downloads = join(root, "downloads");
  const archive = join(downloads, `${asset.version}-${asset.assetName}`);
  const stage = join(root, `.stage-${randomUUID()}`);
  const versionDirectory = join(root, `v${asset.version}`);
  const previousDirectory = join(root, `.previous-${randomUUID()}`);
  const manifestPath = runtimeManifestPath(input.dataRoot);
  const temporaryManifest = `${manifestPath}.${randomUUID()}.tmp`;
  let displaced = false, promoted = false, committed = false, ownsStage = true;
  try {
    await mkdir(downloads, { recursive: true, mode: 0o700 });
    const freeDiskBytes = input.readFreeDiskBytes === undefined
      ? await statfs(downloads).then((value) => Number(value.bavail) * Number(value.bsize))
      : await input.readFreeDiskBytes(downloads);
    const preflight = runtimeInstallPreflight({ platform: input.platform, arch: input.arch,
      archiveSizeBytes: asset.sizeBytes, freeDiskBytes });
    if (!preflight.allowed || !Number.isFinite(freeDiskBytes)) {
      throw new LocalRuntimeError(preflight.publicErrorCode ?? "DISK_SPACE_LOW", "There is not enough free disk space for the runtime archive and installation.");
    }
    checkCancelled();
    emit({ phase: "downloading", version: asset.version, completedBytes: 0, totalBytes: asset.sizeBytes, percent: 0, done: false });
    await (input.downloadAsset ?? downloadOfficialAsset)({
      asset,
      destination: archive,
      signal: input.signal,
      onProgress: (completedBytes, totalBytes) => emit({
        phase: "downloading",
        version: asset.version,
        completedBytes,
        totalBytes,
        percent: Math.min(100, Math.round(completedBytes / totalBytes * 100)),
        done: false
      })
    });
    emit({ phase: "verifying", version: asset.version, percent: 100, done: false });
    emit({ phase: "extracting", version: asset.version, done: false });
    const stagedBinary = await (input.extractArchive ?? extractOfficialArchive)({ archivePath: archive, destination: stage, platform: input.platform, signal: input.signal });
    checkCancelled();
    const binaryRelativeToStage = relative(await realpath(stage), await realpath(stagedBinary));
    assertArchiveEntrySafe(binaryRelativeToStage);
    emit({ phase: "promoting", version: asset.version, done: false });
    const binary = join(versionDirectory, binaryRelativeToStage);
    assertPathWithin(versionDirectory, binary);
    const current = await readManagedRuntimeManifest(input.dataRoot);
    const reuse = current?.version === asset.version && current.archiveSha256 === asset.sha256
      && resolve(root, current.binaryRelativePath) === resolve(binary);
    checkCancelled();
    if (!reuse) {
      if (existsSync(versionDirectory)) {
        await rename(versionDirectory, previousDirectory);
        displaced = true;
      }
      await rename(stage, versionDirectory);
      promoted = true;
      ownsStage = false;
    }
    const promotedStat = await lstat(binary);
    if (!promotedStat.isFile() || promotedStat.isSymbolicLink()) {
      throw new LocalRuntimeError("ARCHIVE_REJECTED", "The promoted runtime executable is invalid.");
    }
    assertPathWithin(await realpath(versionDirectory), await realpath(binary));
    const manifest: ManagedRuntimeManifest = {
      format: 1,
      version: asset.version,
      binaryRelativePath: relative(root, binary),
      archiveSha256: asset.sha256
    };
    await writeFile(temporaryManifest, `${JSON.stringify(manifest)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
    checkCancelled();
    await rename(temporaryManifest, manifestPath);
    committed = true;
    return { version: asset.version, binary, archiveSha256: asset.sha256 };
  } catch (error) {
    // current.json still selects the original installation until its atomic rename.
    const rollback: unknown[] = [];
    if (promoted) {
      try { await rename(versionDirectory, stage); ownsStage = true; } catch (failure) { rollback.push(failure); }
    }
    if (displaced) {
      try { await rename(previousDirectory, versionDirectory); } catch (failure) { rollback.push(failure); }
    }
    if (rollback.length > 0) {
      const cause = new AggregateError(rollback, "The original runtime was retained but its directory could not be restored.", { cause: error });
      if (error instanceof LocalRuntimeError) throw new LocalRuntimeError(error.code, error.message, { cause });
      throw new AggregateError(rollback, error instanceof Error ? error.message : "Runtime installation failed.", { cause: error });
    }
    throw error;
  } finally {
    if (committed && displaced) await rm(previousDirectory, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    await rm(temporaryManifest, { force: true }).catch(() => undefined);
    if (ownsStage) await rm(stage, { recursive: true, force: true }).catch(() => undefined);
    await rm(archive, { force: true }).catch(() => undefined);
  }
}
