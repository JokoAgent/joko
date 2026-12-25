import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createBrowserNativeBinding, nativeBindingRoot } from "./native-binding.js";

const tempDirs: string[] = [];
const servers: net.Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0).reverse()) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("createBrowserNativeBinding", () => {
  it("computes platform-specific Joko native binding roots", () => {
    expect(nativeBindingRoot("darwin", "/Users/dev", {})).toBe(
      "/Users/dev/Library/Application Support/Joko/browser-native"
    );
    expect(nativeBindingRoot("linux", "/home/dev", {})).toBe(
      "/home/dev/.local/share/Joko/browser-native"
    );
    expect(nativeBindingRoot("win32", "C:\\Users\\dev", { LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local" })).toBe(
      "C:\\Users\\dev\\AppData\\Local\\Joko\\browser-native"
    );
  });

  it("installs macOS manifest only into installed browser parents and skips missing/symlink/TCC-denied targets", async () => {
    const tmp = await makeTempDir("joko-native-mac-");
    const home = path.join(tmp, "home");
    const binaryDir = path.join(tmp, "bin");
    const root = path.join(tmp, "root");
    await fs.mkdir(path.join(binaryDir, "darwin-arm64"), { recursive: true });
    await fs.writeFile(path.join(binaryDir, "darwin-arm64", "joko-browser-native"), "#!/bin/sh\necho ok\n", { mode: 0o755 });

    // Only Google Chrome parent exists; Edge is a symlink (must be skipped safely); Brave triggers TCC EPERM; Chromium is absent.
    const chromeParent = path.join(home, "Library", "Application Support", "Google", "Chrome");
    const appSupport = path.join(home, "Library", "Application Support");
    await fs.mkdir(chromeParent, { recursive: true });
    const fakeOutside = path.join(tmp, "outside");
    await fs.mkdir(fakeOutside, { recursive: true });
    try {
      await fs.symlink(fakeOutside, path.join(appSupport, "Microsoft Edge"), "junction");
    } catch {
      // Symlink creation may require privilege on some Windows hosts; test still verifies Chrome-only install.
    }

    const originalLstat = fs.lstat.bind(fs);
    const lstatSpy = vi.spyOn(fs, "lstat").mockImplementation(async (targetPath, opts) => {
      if (String(targetPath).includes("BraveSoftware")) {
        const err = Object.assign(new Error("Operation not permitted"), { code: "EPERM" });
        throw err;
      }
      return originalLstat(targetPath, opts as never);
    });

    try {
      const binding = createBrowserNativeBinding({
        hostName: "ai.joko.browser.native",
        binaryDir,
        platform: "darwin",
        arch: "arm64",
        home,
        root
      });

      const result = await binding.install(18_810, ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]);
      expect(result).toEqual({ ok: true });
      expect(binding.status()).toBe("ready");

      const chromeManifestPath = path.join(chromeParent, "NativeMessagingHosts", "ai.joko.browser.native.json");
      const manifest = JSON.parse(await fs.readFile(chromeManifestPath, "utf8")) as {
        name: string;
        path: string;
        type: string;
        allowed_origins: string[];
      };
      expect(manifest.name).toBe("ai.joko.browser.native");
      expect(manifest.type).toBe("stdio");
      expect(manifest.allowed_origins).toEqual(["chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"]);
      expect(path.basename(manifest.path)).toBe("joko-browser-native");

      // Non-installed browser parent (Chromium) must not have been created.
      await expect(
        fs.access(path.join(home, "Library", "Application Support", "Chromium", "NativeMessagingHosts"))
      ).rejects.toThrow();
      // Outside symlink target must never receive a manifest.
      await expect(fs.access(path.join(fakeOutside, "ai.joko.browser.native.json"))).rejects.toThrow();

      await binding.close();
    } finally {
      lstatSpy.mockRestore();
    }
  });

  it.each([
    { arch: "x64", armHost: false, expected: "MZ-fake-binary" },
    { arch: "arm64", armHost: false, expected: "MZ-fake-binary" },
    { arch: "arm64", armHost: true, expected: "MZ-arm64" }
  ])("writes Windows HKCU native messaging registry keys and rolls back atomically on partial failure ($arch, native arm host $armHost)", async ({ arch, armHost, expected }) => {
    const tmp = await makeTempDir("joko-native-win-");
    const binaryDir = path.join(tmp, "bin");
    const root = path.join(tmp, "root");
    await fs.mkdir(path.join(binaryDir, "win32-x64"), { recursive: true });
    await fs.writeFile(path.join(binaryDir, "win32-x64", "joko-browser-native.exe"), "MZ-fake-binary");
    if (armHost) {
      await fs.mkdir(path.join(binaryDir, "win32-arm64"));
      await fs.writeFile(path.join(binaryDir, "win32-arm64", "joko-browser-native.exe"), "MZ-arm64");
    }

    const registry = new Map<string, string>();
    const chromeKey = "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\ai.joko.browser.native";
    const edgeKey = "HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\ai.joko.browser.native";
    const braveKey = "HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\ai.joko.browser.native";
    const oldManifestPath = path.join(tmp, "previous-manifest.json");
    await fs.writeFile(
      oldManifestPath,
      JSON.stringify({ name: "ai.joko.browser.native", path: path.join(root, "joko-browser-native.exe"), type: "stdio" })
    );
    registry.set(chromeKey, oldManifestPath);

    let failOnBrave = true;
    const run = vi.fn(async (_file: string, args: string[]) => {
      const verb = (args[0] ?? "").toLowerCase();
      const key = args[1]!;
      if (verb === "add") {
        if (failOnBrave && key === braveKey) {
          throw new Error("Simulated registry write failure");
        }
        const valueIdx = args.indexOf("/d");
        registry.set(key, args[valueIdx + 1]!);
        return { stdout: "", stderr: "" };
      }
      if (verb === "delete") {
        registry.delete(key);
        return { stdout: "", stderr: "" };
      }
      if (verb === "query") {
        const val = registry.get(key);
        if (val === undefined) throw new Error("ERROR: The system was unable to find the specified registry key or value.");
        return { stdout: `\r\n${key}\r\n    (Default)    REG_SZ    ${val}\r\n`, stderr: "" };
      }
      throw new Error(`Unexpected reg command: ${args.join(" ")}`);
    });

    const binding = createBrowserNativeBinding({
      hostName: "ai.joko.browser.native",
      binaryDir,
      platform: "win32",
      arch,
      home: path.join(tmp, "home"),
      env: { LOCALAPPDATA: path.join(tmp, "local") },
      root,
      loadWindowsManifestReader: async () => (key) => registry.get(key) ?? null,
      run
    });

    // First attempt fails on Brave -> Chrome must roll back to previous manifest, Edge must be deleted.
    const failed = await binding.install(18_811, ["bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]);
    expect(failed.ok).toBe(false);
    expect(registry.get(chromeKey)).toBe(oldManifestPath);
    expect(registry.has(edgeKey)).toBe(false);
    expect(registry.has(braveKey)).toBe(false);

    // Retry succeeds -> all three HKCU keys point to the installed manifest.
    failOnBrave = false;
    const succeeded = await binding.install(18_811, ["bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]);
    expect(succeeded).toEqual({ ok: true });
    expect(binding.status()).toBe("ready");
    expect(registry.get(chromeKey)).toContain("ai.joko.browser.native.json");
    const manifest = JSON.parse(await fs.readFile(registry.get(chromeKey)!, "utf8"));
    expect(await fs.readFile(manifest.path, "utf8")).toBe(expected);
    expect(registry.get(edgeKey)).toBe(registry.get(chromeKey));
    expect(registry.get(braveKey)).toBe(registry.get(chromeKey));

    // Another installation can take over one browser independently between install and close.
    registry.set(edgeKey, oldManifestPath);
    await binding.close();
    expect(registry.get(edgeKey)).toBe(oldManifestPath);
    expect(registry.has(chromeKey)).toBe(false);
    expect(registry.has(braveKey)).toBe(false);
    expect(run).toHaveBeenCalledWith(expect.any(String), ["DELETE", chromeKey, "/ve", "/f"], expect.anything());
  });

  it("does not fall back when a Windows ARM native host is present but unreadable", async () => {
    const tmp = await makeTempDir("joko-native-invalid-");
    const binaryDir = path.join(tmp, "bin");
    await fs.mkdir(path.join(binaryDir, "win32-arm64", "joko-browser-native.exe"), { recursive: true });
    await fs.mkdir(path.join(binaryDir, "win32-x64"));
    await fs.writeFile(path.join(binaryDir, "win32-x64", "joko-browser-native.exe"), "MZ-x64");
    const run = vi.fn(async () => ({ stdout: "", stderr: "" }));
    const binding = createBrowserNativeBinding({
      hostName: "ai.joko.browser.native", binaryDir, root: path.join(tmp, "root"), platform: "win32", arch: "arm64",
      loadWindowsManifestReader: async () => () => null, run
    });
    try {
      expect((await binding.install(18_811, ["b".repeat(32)])).ok).toBe(false);
      expect(run).not.toHaveBeenCalled();
    } finally { await binding.close(); }
  });

  it("restores the original profile if approval retires just after the manifest replacement", async () => {
    const root = await makeTempDir("joko-native-review-");
    const profile = path.join(root, "profile"), binaryDir = path.join(root, "bin");
    const hostName = "ai.joko.browser.native";
    const file = path.join(profile, "NativeMessagingHosts", hostName + ".json");
    const previous = JSON.stringify({ path: "other-host", allowed_origins: ["other-extension"] });
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, previous);
    await fs.mkdir(path.join(binaryDir, "linux-x64"), { recursive: true });
    await fs.writeFile(path.join(binaryDir, "linux-x64/joko-browser-native"), "test-host");
    const binding = createBrowserNativeBinding({ hostName, binaryDir, root, platform: "linux", arch: "x64", profiles: [profile],
      confirmTakeover: async () => true });
    let replaced = false;
    const admit = () => {
      if (readFileSync(file, "utf8") === previous) return;
      replaced = true;
      throw new Error("Permission revoked");
    };
    expect(await binding.install(54321, ["c".repeat(32)], { takeover: true, admit })).toMatchObject({ ok: false, reason: "ADMISSION_REFUSED" });
    expect(replaced).toBe(true);
    await binding.close();
    expect(await fs.readFile(file, "utf8")).toBe(previous);
    await expect(fs.stat(path.join(root, "connections/54321.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses takeover when another live host is active unless takeover is approved", async () => {
    const tmp = await makeTempDir("joko-native-takeover-");
    const binaryDir = path.join(tmp, "bin");
    const root = path.join(tmp, "root");
    const home = path.join(tmp, "home");
    await fs.mkdir(path.join(binaryDir, `linux-${process.arch}`), { recursive: true });
    await fs.writeFile(path.join(binaryDir, `linux-${process.arch}`, "joko-browser-native"), "#!/bin/sh\n", { mode: 0o755 });
    await fs.mkdir(path.join(home, ".config", "google-chrome"), { recursive: true });

    // Start a real loopback TCP listener to represent an active owner process.
    const activeServer = net.createServer();
    await new Promise<void>((resolve) => activeServer.listen(0, "127.0.0.1", () => resolve()));
    servers.push(activeServer);
    const activePort = (activeServer.address() as net.AddressInfo).port;

    const ownerA = createBrowserNativeBinding({
      hostName: "ai.joko.browser.native",
      binaryDir,
      platform: "linux",
      home,
      root,
      registrationKey: "a".repeat(64)
    });
    expect(await ownerA.install(activePort, ["cccccccccccccccccccccccccccccccc"])).toEqual({ ok: true });

    let allowTakeover = false;
    const ownerB = createBrowserNativeBinding({
      hostName: "ai.joko.browser.native",
      binaryDir,
      platform: "linux",
      home,
      root,
      registrationKey: "b".repeat(64),
      confirmTakeover: async () => allowTakeover
    });
    const rejected = await ownerB.install(activePort + 1, ["cccccccccccccccccccccccccccccccc"]);
    expect(rejected.ok).toBe(false);
    expect(rejected).toMatchObject({ reason: "NATIVE_HOST_IN_USE" });

    allowTakeover = true;
    const approved = await ownerB.install(activePort + 1, ["cccccccccccccccccccccccccccccccc"], { takeover: true });
    expect(approved).toEqual({ ok: true });

    await ownerA.close();
    await ownerB.close();
  });
});
