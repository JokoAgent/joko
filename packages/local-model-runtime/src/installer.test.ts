import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import https from "node:https";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";

import { LocalRuntimeError } from "./errors.js";
import {
  downloadOfficialAsset,
  extractOfficialArchive,
  installManagedRuntime,
  isAllowedDownloadUrl,
  DOWNLOAD_TIMEOUT_MS,
  MIN_RUNTIME_INSTALL_FREE_BYTES,
  managedRuntimeBinary,
  readManagedRuntimeManifest,
  resolveLinuxTarBinary,
  runtimeAssetCandidates,
  runtimeAssetName,
  runtimeInstallPreflight,
  runtimeRoot,
  selectOfficialAsset
} from "./installer.js";

function release(assetName: string, size = 12, version = "0.32.14") {
  return {
    tag_name: `v${version}`,
    assets: [{
      name: assetName,
      browser_download_url: `https://github.com/ollama/ollama/releases/download/v${version}/${assetName}`,
      digest: `sha256:${"ab".repeat(32)}`,
      size
    }]
  };
}

interface TarFixtureEntry {
  readonly name: string;
  readonly type?: "0" | "1" | "2" | "5";
  readonly target?: string;
  readonly content?: string | Buffer;
}

function buildTarZstArchive(entries: readonly TarFixtureEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const bytes = typeof entry.content === "string"
      ? Buffer.from(entry.content, "utf8")
      : (entry.content ?? Buffer.alloc(0));
    const header = Buffer.alloc(512);
    const text = (value: string, offset: number, size: number) => header.write(value, offset, size, "utf8");
    const octal = (value: number, offset: number, size: number) =>
      text(value.toString(8).padStart(size - 1, "0") + "\0", offset, size);
    text(entry.name, 0, 100);
    octal(0o755, 100, 8);
    octal(0, 108, 8);
    octal(0, 116, 8);
    octal(bytes.byteLength, 124, 12);
    octal(0, 136, 12);
    header.fill(32, 148, 156);
    text(entry.type ?? "0", 156, 1);
    text(entry.target ?? "", 157, 100);
    text("ustar\0", 257, 6);
    text("00", 263, 2);
    const sum = header.reduce((total, byte) => total + byte, 0);
    text(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
    blocks.push(header, bytes, Buffer.alloc((512 - (bytes.byteLength % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return zstdCompressSync(Buffer.concat(blocks));
}

describe("official runtime installer", () => {
  it("maps supported platforms, prefers Linux .tar.zst assets, and retains .tgz fallback", () => {
    expect(runtimeAssetName("darwin", "arm64")).toBe("ollama-darwin.tgz");
    expect(runtimeAssetName("win32", "x64")).toBe("ollama-windows-amd64.zip");
    expect(runtimeAssetName("linux", "x64")).toBe("ollama-linux-amd64.tar.zst");
    expect(runtimeAssetName("linux", "arm64")).toBe("ollama-linux-arm64.tar.zst");
    expect(runtimeAssetName("freebsd", "x64")).toBeUndefined();
    expect(runtimeAssetCandidates("linux", "x64")).toEqual(["ollama-linux-amd64.tar.zst", "ollama-linux-amd64.tgz"]);
    expect(runtimeAssetCandidates("linux", "arm64")).toEqual(["ollama-linux-arm64.tar.zst", "ollama-linux-arm64.tgz"]);
    expect(runtimeAssetCandidates("freebsd", "x64")).toEqual([]);

    const dualRelease = {
      tag_name: "v0.40.19",
      assets: [
        {
          name: "ollama-linux-amd64-rocm.tar.zst",
          browser_download_url: "https://github.com/ollama/ollama/releases/download/v0.40.19/ollama-linux-amd64-rocm.tar.zst",
          digest: `sha256:${"cd".repeat(32)}`,
          size: 2_100_000_000
        },
        {
          name: "ollama-linux-amd64.tgz",
          browser_download_url: "https://github.com/ollama/ollama/releases/download/v0.40.19/ollama-linux-amd64.tgz",
          digest: `sha256:${"ef".repeat(32)}`,
          size: 1_500_000_000
        },
        {
          name: "ollama-linux-amd64.tar.zst",
          browser_download_url: "https://github.com/ollama/ollama/releases/download/v0.40.19/ollama-linux-amd64.tar.zst",
          digest: `sha256:${"ab".repeat(32)}`,
          size: 1_650_000_000
        }
      ]
    };
    expect(selectOfficialAsset(dualRelease, "linux", "x64")).toEqual({
      version: "0.40.19",
      assetName: "ollama-linux-amd64.tar.zst",
      url: "https://github.com/ollama/ollama/releases/download/v0.40.19/ollama-linux-amd64.tar.zst",
      sha256: "ab".repeat(32),
      sizeBytes: 1_650_000_000
    });
    expect(selectOfficialAsset(release("ollama-linux-arm64.tar.zst", 1_710_000_000, "0.40.19"), "linux", "arm64")).toMatchObject({
      version: "0.40.19",
      assetName: "ollama-linux-arm64.tar.zst",
      sizeBytes: 1_710_000_000
    });
    expect(selectOfficialAsset(release("ollama-linux-amd64.tgz"), "linux", "x64")).toMatchObject({ version: "0.32.14", assetName: "ollama-linux-amd64.tgz" });
    expect(selectOfficialAsset({ ...release("ollama-linux-amd64.tar.zst"), tag_name: "nightly" }, "linux", "x64")).toBeUndefined();
  });

  it("accepts the verified Windows x64 release size and rejects unsafe numeric download budgets", () => {
    expect(selectOfficialAsset(release("ollama-windows-amd64.zip", 1_586_229_413, "0.40.10"), "win32", "x64"))
      .toMatchObject({ version: "0.40.10", assetName: "ollama-windows-amd64.zip", sizeBytes: 1_586_229_413 });
    for (const size of [0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER]) {
      expect(selectOfficialAsset(release("ollama-windows-amd64.zip", size), "win32", "x64")).toBeUndefined();
    }
  });

  it("blocks unofficial or ambiguous download URLs", () => {
    expect(isAllowedDownloadUrl("https://github.com/ollama/ollama/releases/download/v0.32.14/ollama-darwin.tgz", "ollama-darwin.tgz")).toBe(true);
    expect(isAllowedDownloadUrl("https://github.com/ollama/ollama/releases/download/v0.40.19/ollama-linux-amd64.tar.zst", "ollama-linux-amd64.tar.zst", "0.40.19")).toBe(true);
    expect(isAllowedDownloadUrl("https://github.com/ollama/ollama/releases/download/v0.40.19/ollama-linux-arm64.tar.zst", "ollama-linux-arm64.tar.zst", "0.40.19")).toBe(true);
    expect(isAllowedDownloadUrl("https://github.com/ollama/ollama/releases/download/v0.40.19/ollama-linux-amd64-rocm.tar.zst")).toBe(false);
    expect(isAllowedDownloadUrl("https://github.com/other/repository/releases/download/v1.0.0/ollama-darwin.tgz", "ollama-darwin.tgz")).toBe(false);
    expect(isAllowedDownloadUrl("http://github.com/ollama/ollama/releases/download/v0.32.14/ollama-darwin.tgz", "ollama-darwin.tgz")).toBe(false);
    expect(isAllowedDownloadUrl("https://example.invalid/ollama-darwin.tgz", "ollama-darwin.tgz")).toBe(false);
    expect(isAllowedDownloadUrl("https://github.com/ollama/ollama/releases/download/v0.32.14/ollama-darwin.tgz", "ollama-darwin.tgz", "0.32.15")).toBe(false);
  });

  it("preflights platform support and installation disk headroom", () => {
    expect(runtimeInstallPreflight({ platform: "linux", arch: "x64", freeDiskBytes: MIN_RUNTIME_INSTALL_FREE_BYTES })).toMatchObject({ allowed: true, disk: "sufficient" });
    expect(runtimeInstallPreflight({ platform: "linux", arch: "x64", freeDiskBytes: MIN_RUNTIME_INSTALL_FREE_BYTES - 1 })).toMatchObject({ allowed: false, publicErrorCode: "DISK_SPACE_LOW" });
    expect(runtimeInstallPreflight({ platform: "freebsd", arch: "x64" })).toMatchObject({ allowed: false, publicErrorCode: "UNSUPPORTED_PLATFORM" });
    const archiveSizeBytes = 1_586_229_413;
    const requiredDiskBytes = archiveSizeBytes + MIN_RUNTIME_INSTALL_FREE_BYTES;
    expect(runtimeInstallPreflight({ platform: "win32", arch: "x64", archiveSizeBytes, freeDiskBytes: requiredDiskBytes - 1 }))
      .toMatchObject({ allowed: false, requiredDiskBytes, publicErrorCode: "DISK_SPACE_LOW" });
    expect(runtimeInstallPreflight({ platform: "win32", arch: "x64", archiveSizeBytes, freeDiskBytes: requiredDiskBytes }))
      .toMatchObject({ allowed: true, requiredDiskBytes });
  });

  it("rechecks the resolved archive disk budget before downloading", async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "joko-runtime-install-space-"));
    const asset = selectOfficialAsset(release("ollama-windows-amd64.zip", 1_586_229_413), "win32", "x64")!;
    const downloadAsset = vi.fn(async () => undefined);
    await expect(installManagedRuntime({ dataRoot, platform: "win32", arch: "x64", resolveAsset: async () => asset,
      readFreeDiskBytes: async () => asset.sizeBytes + MIN_RUNTIME_INSTALL_FREE_BYTES - 1, downloadAsset }))
      .rejects.toMatchObject({ code: "DISK_SPACE_LOW" });
    expect(downloadAsset).not.toHaveBeenCalled();
    await expect(readManagedRuntimeManifest(dataRoot)).resolves.toBeUndefined();
  });

  it("keeps a progressing download alive beyond a single inactivity window", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const data = Buffer.from("verified-runtime");
      const digest = (await import("node:crypto")).createHash("sha256").update(data).digest("hex");
      const directory = await mkdtemp(join(tmpdir(), "joko-runtime-slow-download-"));
      const destination = join(directory, "runtime.tgz");
      let publishResponse!: (response: PassThrough) => void;
      const started = new Promise<PassThrough>((resolve) => { publishResponse = resolve; });
      const get = ((_url: unknown, _options: unknown, callback: (response: PassThrough & { statusCode: number; headers: object }) => void) => {
        const request = new EventEmitter() as EventEmitter & { destroy: () => void };
        request.destroy = vi.fn();
        queueMicrotask(() => {
          const response = Object.assign(new PassThrough(), { statusCode: 200, headers: { "content-length": String(data.length) } });
          callback(response);
          publishResponse(response);
        });
        return request;
      }) as unknown as typeof https.get;
      const download = downloadOfficialAsset({ asset: { version: "0.32.14", assetName: "ollama-darwin.tgz",
        url: "https://github.com/ollama/ollama/releases/download/v0.32.14/ollama-darwin.tgz", sha256: digest, sizeBytes: data.length },
        destination, get });
      const response = await started;
      response.write(data.subarray(0, 5));
      await vi.advanceTimersByTimeAsync(DOWNLOAD_TIMEOUT_MS - 1_000);
      response.write(data.subarray(5, 10));
      await vi.advanceTimersByTimeAsync(DOWNLOAD_TIMEOUT_MS - 1_000);
      response.end(data.subarray(10));
      await download;
      await expect(readFile(destination)).resolves.toEqual(data);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["declared", "streamed"] as const)("rejects %s bytes beyond the exact verified asset size", async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), "joko-runtime-download-size-"));
    const destination = join(directory, "runtime.tgz");
    const get = ((_url: unknown, _options: unknown, callback: (response: PassThrough & { statusCode: number; headers: object }) => void) => {
      const request = new EventEmitter() as EventEmitter & { destroy: () => void };
      request.destroy = vi.fn();
      queueMicrotask(() => {
        const response = Object.assign(new PassThrough(), { statusCode: 200,
          headers: { "content-length": mode === "declared" ? "5" : "4" } });
        callback(response);
        response.end("12345");
      });
      return request;
    }) as unknown as typeof https.get;
    await expect(downloadOfficialAsset({ asset: { version: "0.32.14", assetName: "ollama-darwin.tgz",
      url: "https://github.com/ollama/ollama/releases/download/v0.32.14/ollama-darwin.tgz", sha256: "ab".repeat(32), sizeBytes: 4 },
      destination, get })).rejects.toMatchObject({ code: "DOWNLOAD_TOO_LARGE" });
    await expect(access(destination)).rejects.toThrow();
  });

  it("streams a bounded asset and verifies SHA-256 before promotion", async () => {
    const data = Buffer.from("verified-runtime");
    const digest = (await import("node:crypto")).createHash("sha256").update(data).digest("hex");
    const directory = await mkdtemp(join(tmpdir(), "joko-runtime-download-"));
    const destination = join(directory, "runtime.tgz");
    const get = ((_url: string | URL, _options: unknown, callback: (response: PassThrough & { statusCode: number; headers: Record<string, string> }) => void) => {
      const request = new EventEmitter() as EventEmitter & { destroy: () => void };
      request.destroy = vi.fn();
      queueMicrotask(() => {
        const response = new PassThrough() as PassThrough & { statusCode: number; headers: Record<string, string> };
        response.statusCode = 200;
        response.headers = { "content-length": String(data.byteLength) };
        callback(response);
        response.end(data);
      });
      return request;
    }) as unknown as typeof https.get;
    await downloadOfficialAsset({
      asset: {
        version: "0.32.14",
        assetName: "ollama-darwin.tgz",
        url: "https://github.com/ollama/ollama/releases/download/v0.32.14/ollama-darwin.tgz",
        sha256: digest,
        sizeBytes: data.byteLength
      },
      destination,
      get
    });
    await expect(readFile(destination)).resolves.toEqual(data);
  });

  it("closes a cancelled download before removing its incomplete temporary file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-runtime-cancel-download-"));
    const destination = join(directory, "runtime.tgz"), abort = new AbortController();
    const response = Object.assign(new PassThrough(), { statusCode: 200, headers: { "content-length": "12" } });
    const get = ((_url: unknown, _options: unknown, callback: (response: PassThrough) => void) => {
      queueMicrotask(() => { callback(response); response.write("part"); });
      return Object.assign(new EventEmitter(), { destroy: vi.fn() });
    }) as unknown as typeof https.get;
    try {
      const stopped = expect(downloadOfficialAsset({ asset: { version: "0.32.14", assetName: "ollama-darwin.tgz",
        url: "https://github.com/ollama/ollama/releases/download/v0.32.14/ollama-darwin.tgz", sha256: "ab".repeat(32), sizeBytes: 12 },
        destination, signal: abort.signal, get })).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
      await vi.waitFor(async () => expect(await readdir(directory)).toEqual([expect.stringMatching(/\.part$/u)]));
      abort.abort();
      await stopped;
      expect(response.destroyed).toBe(true);
      expect(await readdir(directory)).toEqual([]);
    } finally { abort.abort(); await rm(directory, { recursive: true, force: true }); }
  });

  it("skips archive inspection when extraction is already cancelled", async () => {
    await expect(extractOfficialArchive({ archivePath: "unused.tgz", destination: "unused-extraction", platform: "linux",
      signal: AbortSignal.abort() })).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
  });

  it("removes an unverified partial instead of promoting it", async () => {
    const data = Buffer.from("wrong-runtime");
    const directory = await mkdtemp(join(tmpdir(), "joko-runtime-checksum-"));
    const destination = join(directory, "runtime.tgz");
    const get = ((_url: string | URL, _options: unknown, callback: (response: PassThrough & { statusCode: number; headers: Record<string, string> }) => void) => {
      const request = new EventEmitter() as EventEmitter & { destroy: () => void };
      request.destroy = vi.fn();
      queueMicrotask(() => {
        const response = new PassThrough() as PassThrough & { statusCode: number; headers: Record<string, string> };
        response.statusCode = 200;
        response.headers = { "content-length": String(data.byteLength) };
        callback(response);
        response.end(data);
      });
      return request;
    }) as unknown as typeof https.get;
    await expect(downloadOfficialAsset({
      asset: {
        version: "0.32.14",
        assetName: "ollama-darwin.tgz",
        url: "https://github.com/ollama/ollama/releases/download/v0.32.14/ollama-darwin.tgz",
        sha256: "00".repeat(32),
        sizeBytes: data.byteLength
      },
      destination,
      get
    })).rejects.toMatchObject({ code: "CHECKSUM_MISMATCH" });
    await expect(access(destination)).rejects.toThrow();
  });

  it("extracts into staging and atomically promotes a relative manifest", async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "joko-runtime-install-"));
    const installed = await installManagedRuntime({
      dataRoot,
      platform: "linux",
      arch: "x64",
      resolveAsset: async () => ({
        version: "0.32.14",
        assetName: "ollama-linux-amd64.tgz",
        url: "https://github.com/ollama/ollama/releases/download/v0.32.14/ollama-linux-amd64.tgz",
        sha256: "ab".repeat(32),
        sizeBytes: 12
      }),
      downloadAsset: async ({ destination }) => {
        await mkdir(join(destination, ".."), { recursive: true });
        await writeFile(destination, "archive");
      },
      extractArchive: async ({ destination }) => {
        const executable = join(destination, "bin", "ollama");
        await mkdir(join(destination, "bin"), { recursive: true });
        await writeFile(executable, "binary");
        return executable;
      }
    });
    const manifest = await readManagedRuntimeManifest(dataRoot);
    expect(manifest).toMatchObject({ format: 1, version: "0.32.14", archiveSha256: "ab".repeat(32) });
    expect(manifest?.binaryRelativePath.startsWith("v0.32.14")).toBe(true);
    expect(installed.archiveSha256).toBe("ab".repeat(32));
    expect(relative(runtimeRoot(dataRoot), installed.binary).startsWith("v0.32.14")).toBe(true);
    await expect(readFile(installed.binary, "utf8")).resolves.toBe("binary");
  });

  it("repairs a missing same-version executable after cancellation and a failed promotion", async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "joko-runtime-repair-"));
    const root = runtimeRoot(dataRoot), version = "0.32.14";
    const asset = selectOfficialAsset(release(runtimeAssetName(process.platform, "x64")!), process.platform, "x64")!;
    const install = (mode: "initial" | "cancel" | "invalid" | "repair") => {
      const abort = new AbortController();
      return installManagedRuntime({
        dataRoot, platform: process.platform, arch: "x64", signal: abort.signal, resolveAsset: async () => asset,
        readFreeDiskBytes: async () => MIN_RUNTIME_INSTALL_FREE_BYTES + asset.sizeBytes,
        downloadAsset: async ({ destination }) => writeFile(destination, "archive"),
        extractArchive: async ({ destination }) => {
          const bin = join(destination, "bin"), executable = join(bin, process.platform === "win32" ? "ollama.exe" : "ollama");
          await mkdir(bin, { recursive: true });
          await writeFile(join(destination, "library"), mode);
          if (mode === "invalid") await mkdir(executable);
          else await writeFile(executable, mode);
          return executable;
        },
        onProgress: event => { if (mode === "cancel" && event.phase === "promoting") abort.abort(); }
      });
    };
    try {
      const installed = await install("initial");
      const manifest = await readFile(join(root, "current.json"), "utf8");
      await rm(installed.binary);
      for (const [mode, code] of [["cancel", "OPERATION_CANCELLED"], ["invalid", "ARCHIVE_REJECTED"]] as const) {
        await expect(install(mode)).rejects.toMatchObject({ code });
        await expect(managedRuntimeBinary(dataRoot)).resolves.toBeUndefined();
        await expect(readFile(join(root, "current.json"), "utf8")).resolves.toBe(manifest);
        await expect(readFile(join(root, `v${version}`, "library"), "utf8")).resolves.toBe("initial");
        expect((await readdir(root)).sort()).toEqual(["current.json", "downloads", `v${version}`]);
      }
      const repaired = await install("repair");
      expect(repaired).toEqual(installed);
      await expect(managedRuntimeBinary(dataRoot)).resolves.toBe(repaired.binary);
      await expect(readFile(repaired.binary, "utf8")).resolves.toBe("repair");
      await expect(readFile(join(root, `v${version}`, "library"), "utf8")).resolves.toBe("repair");
      await expect(readManagedRuntimeManifest(dataRoot)).resolves.toMatchObject({
        version, archiveSha256: asset.sha256, binaryRelativePath: relative(root, repaired.binary)
      });
      expect((await readdir(root)).sort()).toEqual(["current.json", "downloads", `v${version}`]);
      expect(await readdir(join(root, "downloads"))).toEqual([]);
    } finally {
      await rm(dataRoot, { recursive: true, force: true });
    }
  });

  it("never promotes an aborted or failed extraction", async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "joko-runtime-failed-install-"));
    await expect(installManagedRuntime({
      dataRoot,
      platform: "linux",
      arch: "x64",
      resolveAsset: async () => ({
        version: "0.32.14",
        assetName: "ollama-linux-amd64.tgz",
        url: "https://github.com/ollama/ollama/releases/download/v0.32.14/ollama-linux-amd64.tgz",
        sha256: "ab".repeat(32),
        sizeBytes: 12
      }),
      downloadAsset: async ({ destination }) => writeFile(destination, "archive"),
      extractArchive: async ({ destination }) => {
        await mkdir(destination, { recursive: true });
        await writeFile(join(destination, "partial"), "partial");
        throw new LocalRuntimeError("OPERATION_CANCELLED", "The operation was cancelled.");
      }
    })).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
    await expect(readManagedRuntimeManifest(dataRoot)).resolves.toBeUndefined();
    await expect(access(join(runtimeRoot(dataRoot), "v0.32.14"))).rejects.toThrow();
  });

  it("resolves only fixed-path Linux system tar binaries and never falls back to PATH", async () => {
    const probed: string[] = [];
    await expect(resolveLinuxTarBinary(async (candidate) => {
      probed.push(candidate);
      return candidate === "/bin/tar";
    })).resolves.toBe("/bin/tar");
    expect(probed).toEqual(["/usr/bin/tar", "/bin/tar"]);
    await expect(resolveLinuxTarBinary(async () => false)).rejects.toMatchObject({ code: "ARCHIVE_REJECTED" });
  });

  it("inspects and extracts a real Zstandard .tar.zst archive end-to-end", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-runtime-zst-extract-"));
    try {
      const archiveBytes = buildTarZstArchive([
        { name: "bin/", type: "5" },
        { name: "bin/ollama", content: "#!/bin/sh\necho joko-ollama\n" },
        { name: "lib/", type: "5" },
        { name: "lib/ollama/", type: "5" },
        { name: "lib/ollama/libggml-base.so", content: "ggml-shared-lib" }
      ]);
      const sha256 = (await import("node:crypto")).createHash("sha256").update(archiveBytes).digest("hex");
      const dataRoot = join(root, "data");
      const installed = await installManagedRuntime({
        dataRoot,
        platform: "linux",
        arch: "x64",
        resolveAsset: async () => ({
          version: "0.40.19",
          assetName: "ollama-linux-amd64.tar.zst",
          url: "https://github.com/ollama/ollama/releases/download/v0.40.19/ollama-linux-amd64.tar.zst",
          sha256,
          sizeBytes: archiveBytes.byteLength
        }),
        readFreeDiskBytes: async () => MIN_RUNTIME_INSTALL_FREE_BYTES + archiveBytes.byteLength,
        downloadAsset: async ({ destination }) => {
          await mkdir(join(destination, ".."), { recursive: true });
          await writeFile(destination, archiveBytes);
        },
        extractArchive: ({ archivePath, destination, signal }) =>
          extractOfficialArchive({ archivePath, destination, platform: process.platform, ...(signal ? { signal } : {}) })
      });
      await expect(readFile(installed.binary, "utf8")).resolves.toBe("#!/bin/sh\necho joko-ollama\n");
      await expect(readFile(join(runtimeRoot(dataRoot), "v0.40.19", "lib", "ollama", "libggml-base.so"), "utf8")).resolves.toBe("ggml-shared-lib");
      await expect(readManagedRuntimeManifest(dataRoot)).resolves.toMatchObject({
        format: 1,
        version: "0.40.19",
        archiveSha256: sha256
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("preserves contained versioned shared-library links inside a .tar.zst archive", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-runtime-zst-links-"));
    try {
      const archivePath = join(root, "ollama-linux-amd64.tar.zst");
      await writeFile(archivePath, buildTarZstArchive([
        { name: "bin/", type: "5" },
        { name: "bin/ollama", content: "elf-binary" },
        { name: "lib/ollama/", type: "5" },
        { name: "lib/ollama/libstdc++.so.6.0.32", content: "shared-object" },
        { name: "lib/ollama/libstdc++.so.6", type: "2", target: "libstdc++.so.6.0.32" }
      ]));
      const destination = join(root, "extracted");
      const binary = await extractOfficialArchive({ archivePath, destination, platform: process.platform });
      expect(binary).toBe(join(destination, "bin", "ollama"));
      await expect(readFile(join(destination, "lib", "ollama", "libstdc++.so.6"), "utf8")).resolves.toBe("shared-object");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["path traversal", [{ name: "../outside", content: "escape" }, { name: "bin/ollama", content: "elf" }]],
    ["escaping symlink", [{ name: "bin/ollama", content: "elf" }, { name: "bin/escape", type: "2" as const, target: "../../outside" }]],
    ["escaping hardlink", [{ name: "bin/ollama", content: "elf" }, { name: "bin/escape", type: "1" as const, target: "../outside" }]],
    ["linked executable", [{ name: "bin/real", content: "elf" }, { name: "bin/ollama", type: "2" as const, target: "real" }]]
  ])("rejects a .tar.zst archive with %s before extracting any payload", async (_label, entries) => {
    const root = await mkdtemp(join(tmpdir(), "joko-runtime-zst-reject-"));
    try {
      const archivePath = join(root, "ollama-linux-amd64.tar.zst");
      const destination = join(root, "extracted");
      await writeFile(archivePath, buildTarZstArchive(entries));
      await expect(extractOfficialArchive({ archivePath, destination, platform: process.platform }))
        .rejects.toMatchObject({ code: "ARCHIVE_REJECTED" });
      await expect(access(destination)).rejects.toThrow();
      await expect(access(join(root, "outside"))).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects corrupt or oversized .tar.zst archives without leaving partial extraction directories", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-runtime-zst-corrupt-"));
    try {
      const corruptArchive = join(root, "corrupt.tar.zst");
      const corruptDest = join(root, "corrupt-dest");
      await writeFile(corruptArchive, Buffer.from("not-a-valid-zstd-stream", "utf8"));
      await expect(extractOfficialArchive({ archivePath: corruptArchive, destination: corruptDest, platform: process.platform }))
        .rejects.toMatchObject({ code: "ARCHIVE_REJECTED" });
      await expect(access(corruptDest)).rejects.toThrow();

      const oversizedArchive = join(root, "oversized.tar.zst");
      const oversizedDest = join(root, "oversized-dest");
      await writeFile(oversizedArchive, buildTarZstArchive([
        { name: "bin/", type: "5" },
        { name: "bin/ollama", content: Buffer.alloc(64 * 1024, 0x61) }
      ]));
      await expect(extractOfficialArchive({
        archivePath: oversizedArchive,
        destination: oversizedDest,
        platform: process.platform,
        maxDecompressedBytes: 4 * 1024
      })).rejects.toMatchObject({ code: "ARCHIVE_REJECTED" });
      await expect(access(oversizedDest)).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("kills .tar.zst streaming extraction on AbortSignal and cleans up temporary staging", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-runtime-zst-abort-"));
    const abort = new AbortController();
    try {
      const chunk = Buffer.alloc(8 * 1024, 0x78);
      const entries: TarFixtureEntry[] = [
        { name: "bin/", type: "5" },
        { name: "bin/ollama", content: chunk },
        { name: "lib/ollama/", type: "5" },
        ...Array.from({ length: 600 }, (_, index) => ({
          name: `lib/ollama/layer-${index}.so`,
          content: chunk
        }))
      ];
      const archiveBytes = buildTarZstArchive(entries);
      const sha256 = (await import("node:crypto")).createHash("sha256").update(archiveBytes).digest("hex");
      const dataRoot = join(root, "data");
      let stageDir: string | undefined;

      const installing = installManagedRuntime({
        dataRoot,
        platform: "linux",
        arch: "x64",
        signal: abort.signal,
        resolveAsset: async () => ({
          version: "0.40.19",
          assetName: "ollama-linux-amd64.tar.zst",
          url: "https://github.com/ollama/ollama/releases/download/v0.40.19/ollama-linux-amd64.tar.zst",
          sha256,
          sizeBytes: archiveBytes.byteLength
        }),
        readFreeDiskBytes: async () => MIN_RUNTIME_INSTALL_FREE_BYTES + archiveBytes.byteLength,
        downloadAsset: async ({ destination }) => {
          await mkdir(join(destination, ".."), { recursive: true });
          await writeFile(destination, archiveBytes);
        },
        extractArchive: ({ archivePath, destination, signal }) => {
          stageDir = destination;
          return extractOfficialArchive({ archivePath, destination, platform: process.platform, ...(signal ? { signal } : {}) });
        }
      });

      const stopped = expect(installing).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
      await vi.waitFor(async () => {
        expect(stageDir).toBeDefined();
        await access(stageDir!);
      }, { interval: 1 });
      abort.abort();
      await stopped;

      await expect(access(stageDir!)).rejects.toThrow();
      await expect(readManagedRuntimeManifest(dataRoot)).resolves.toBeUndefined();
      expect(await readdir(runtimeRoot(dataRoot))).toEqual(["downloads"]);
      expect(await readdir(join(runtimeRoot(dataRoot), "downloads"))).toEqual([]);
    } finally {
      abort.abort?.();
      await rm(root, { recursive: true, force: true });
    }
  });
});
