import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createPlatformSystemFrontmostInput }
  from "./dedicated-hardware-action/system-frontmost-input.js";
import { loadNativeSystemFrontmostInput } from "./native-system-frontmost-input.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function artifact(overrides: Record<string, unknown> = {}, platform: "win32" | "darwin" | "linux" = "win32", architecture = "x64"): string {
  const directory = mkdtempSync(join(tmpdir(), "joko-native-frontmost-"));
  directories.push(directory);
  const bytes = Buffer.from("native input test artifact");
  const helper = platform === "win32" ? "joko-windows-frontmost-input.node"
    : platform === "darwin" ? "joko-macos-frontmost-input.node" : "joko-linux-frontmost-input.node";
  writeFileSync(join(directory, helper), bytes);
  writeFileSync(join(directory, "manifest.json"), JSON.stringify({
    architecture, helper, platform, protocolVersion: 1,
    sha256: createHash("sha256").update(bytes).digest("hex"), ...overrides
  }));
  return directory;
}

describe("native foreground sampler admission", () => {
  it("samples window geometry only on request without creating a foreground input target", async () => {
    const captureTarget = vi.fn(), captureWindowLayout = vi.fn(async () => [[-150, 100, 230, 420]]);
    const native = { ...nativeExports(captureTarget), captureWindowLayout };
    const options = { directory: artifact(), platform: "win32", architecture: "x64" } as const;
    const helper = loadNativeSystemFrontmostInput({ ...options, loadNative: () => native });
    expect(captureWindowLayout).not.toHaveBeenCalled();
    expect(await helper?.captureWindowLayout?.()).toEqual([[-150, 100, 230, 420]]);
    expect(captureTarget).not.toHaveBeenCalled();
    expect(loadNativeSystemFrontmostInput({ ...options, loadNative: () => ({ ...native, captureWindowLayout: true }) })).toBeUndefined();
  });

  it.each([
    ["Code.exe", undefined, "code_editor"], ["Chrome", "com.apple.Terminal", "terminal"],
    ["gnome-terminal-server", undefined, "terminal"], ["飞书", undefined, "chat"],
    ["Mail.app", undefined, "email"], ["WINWORD.EXE", undefined, "document"], ["msedge.exe", undefined, "browser"],
    ["/Users/private/Code", undefined, undefined], ["constructor", undefined, undefined], ["unknown", "private.id", undefined]
  ] as const)("reduces a voice capture to its original target and at most one category (%s)", (processName, bundleId, category) => {
    const identity = { nativeId: "123", processId: 456 };
    const captureVoiceTarget = vi.fn(() => ({ ...identity, processName, bundleId }));
    const exports = nativeExports(() => identity);
    const helper = loadNativeSystemFrontmostInput({
      directory: artifact(), platform: "win32", architecture: "x64", loadNative: () => ({ ...exports, captureVoiceTarget })
    })!;
    const input = createPlatformSystemFrontmostInput({ platform: "win32", windowsHelper: helper, currentProcessId: 1 });
    if (input.status !== "available") throw new Error("Missing voice sampler");
    input.runner.captureTarget();
    expect(captureVoiceTarget).not.toHaveBeenCalled();
    const captured = input.runner.captureVoiceTarget!();
    expect(captureVoiceTarget).toHaveBeenCalledOnce();
    expect(JSON.parse(JSON.stringify(captured))).toEqual({
      target: { platform: "win32", ...identity }, ...(category ? { category } : {})
    });
  });

  it("rejects extra fields and self-owned windows in the voice capture path", () => {
    const value = { nativeId: "123", processId: 456, processName: "Code.exe" };
    const captureVoiceTarget = vi.fn(() => value);
    const helper = loadNativeSystemFrontmostInput({
      directory: artifact(), platform: "win32", architecture: "x64",
      loadNative: () => ({ ...nativeExports(() => value), captureVoiceTarget })
    })!;
    const input = createPlatformSystemFrontmostInput({ platform: "win32", windowsHelper: helper, currentProcessId: 456 });
    if (input.status !== "available") throw new Error("Missing voice sampler");
    expect(input.runner.captureVoiceTarget).toThrow(/belongs to this process/u);
    captureVoiceTarget.mockImplementationOnce(() => ({ ...value, processId: 789, title: "private" }));
    expect(input.runner.captureVoiceTarget).toThrow(/identity is invalid/u);
  });

  it.each((["darwin", "linux"] as const).flatMap((platform) => ["x64", "arm64"].map((architecture) => ({
    platform, architecture,
    filename: platform === "darwin" ? "joko-macos-frontmost-input.node" : "joko-linux-frontmost-input.node",
    nativeId: platform === "darwin" ? "1780500000000000" : "314"
  }))))("admits only the current $platform helper for $architecture without capture during loading", ({ platform, architecture, filename, nativeId }) => {
    const captureTarget = vi.fn(() => ({ nativeId, processId: 999 }));
    const loadNative = vi.fn(() => nativeExports(captureTarget));
    const directory = artifact({}, platform, architecture);
    const helper = loadNativeSystemFrontmostInput({ directory, platform, architecture, loadNative });
    expect(helper).toBeDefined();
    expect(Object.isFrozen(helper)).toBe(true);
    expect(loadNative).toHaveBeenCalledExactlyOnceWith(join(directory, filename));
    expect(captureTarget).not.toHaveBeenCalled();
    const target = helper!.captureTarget();
    expect(target).toEqual({ nativeId, processId: 999 });
    expect(Object.isFrozen(target)).toBe(true);
    expect(captureTarget).toHaveBeenCalledOnce();
  });

  it.each((["darwin", "linux"] as const).flatMap((platform) => [
    { platform: "win32" }, { architecture: "x64" }, { protocolVersion: 2 },
    { helper: "joko-windows-frontmost-input.node" }, { sha256: "0".repeat(64) }, { extra: true }
  ].map((overrides) => ({ platform, overrides }))))("rejects $platform artifact identity drift before loading: $overrides", ({ platform, overrides }) => {
    const loadNative = vi.fn();
    expect(loadNativeSystemFrontmostInput({
      directory: artifact(overrides, platform, "arm64"), platform, architecture: "arm64", loadNative
    })).toBeUndefined();
    expect(loadNative).not.toHaveBeenCalled();
  });

  it.each((["darwin", "linux"] as const).flatMap((platform) => [
    null, { nativeId: "0", processId: 999 }, { nativeId: "01", processId: 999 },
    { nativeId: "-1", processId: 999 }, { nativeId: "9223372036854775808", processId: 999 },
    { nativeId: "1780500000000000", processId: 0 }, { nativeId: "1780500000000000", processId: 0x1_0000_0000 },
    { nativeId: "1780500000000000", processId: 1.5 }, { nativeId: "1780500000000000", processId: 999, extra: true }
  ].map((identity) => ({ platform, identity }))))("rejects malformed $platform native identity without a fallback: $identity", ({ platform, identity }) => {
    const helper = loadNativeSystemFrontmostInput({
      directory: artifact({}, platform), platform, architecture: "x64",
      loadNative: () => nativeExports(() => identity)
    })!;
    expect(() => helper.captureTarget()).toThrow("identity is invalid");
  });

  it("loads once without sampling and synchronously captures the physical activation target", async () => {
    let foreground = "123";
    const captureTarget = vi.fn(() => ({ nativeId: foreground, processId: 999 }));
    const native = nativeExports(captureTarget);
    const loadNative = vi.fn(() => native);
    const windowsHelper = loadNativeSystemFrontmostInput({
      directory: artifact(), platform: "win32", architecture: "x64", loadNative
    });
    expect(windowsHelper).toBeDefined();
    expect(Object.isFrozen(windowsHelper)).toBe(true);
    expect(captureTarget).not.toHaveBeenCalled();
    const platform = createPlatformSystemFrontmostInput({ platform: "win32", windowsHelper: windowsHelper! });
    if (platform.status !== "available") throw new Error("Expected admitted native capture.");
    const target = platform.runner.captureTarget();
    foreground = "456";
    await platform.runner.postReturn(target);
    await platform.runner.postScroll(target, 120);
    await platform.runner.postPaste(target);
    expect(captureTarget).toHaveBeenCalledOnce();
    expect(loadNative).toHaveBeenCalledOnce();
    expect(native.postReturn).toHaveBeenCalledExactlyOnceWith("123", 999);
    expect(native.postScroll).toHaveBeenCalledExactlyOnceWith("123", 999, 120);
    expect(native.postPaste).toHaveBeenCalledExactlyOnceWith("123", 999);
  });

  it.each([
    { platform: "linux" }, { architecture: "arm64" }, { protocolVersion: 2 },
    { helper: "../other.node" }, { sha256: "0".repeat(64) }, { extra: true }
  ])("rejects a different or corrupt artifact before native loading: %j", (overrides) => {
    const loadNative = vi.fn();
    expect(loadNativeSystemFrontmostInput({
      directory: artifact(overrides), platform: "win32", architecture: "x64", loadNative
    })).toBeUndefined();
    expect(loadNative).not.toHaveBeenCalled();
  });

  it.each(["win32", "linux"] as const)("fails closed for missing, extra, unloadable and incompatible %s native inputs", (platform) => {
    const directory = artifact({}, platform);
    const options = { directory, platform, architecture: "x64" };
    expect(loadNativeSystemFrontmostInput({ ...options, loadNative: () => { throw new Error("native unavailable"); } }))
      .toBeUndefined();
    for (const native of [{}, { ...nativeExports(() => undefined), protocolVersion: 2 },
      { ...nativeExports(() => undefined), extra: true },
      { ...nativeExports(() => undefined), postPaste: undefined },
      { protocolVersion: 1, captureTarget: () => undefined }]) {
      expect(loadNativeSystemFrontmostInput({ ...options, loadNative: () => native })).toBeUndefined();
    }
    writeFileSync(join(directory, "unexpected.node"), "extra");
    const loadNative = vi.fn();
    expect(loadNativeSystemFrontmostInput({ ...options, loadNative })).toBeUndefined();
    expect(loadNative).not.toHaveBeenCalled();
    expect(loadNativeSystemFrontmostInput({ ...options, directory: join(directory, "missing") })).toBeUndefined();
    expect(loadNativeSystemFrontmostInput({ ...options, platform: "darwin", loadNative })).toBeUndefined();
  });

  it("propagates unavailable foreground and rejects native identity drift without a fallback target", () => {
    let identity: unknown = { nativeId: "123", processId: process.pid };
    const windowsHelper = loadNativeSystemFrontmostInput({
      directory: artifact(), platform: "win32", architecture: "x64",
      loadNative: () => nativeExports(() => identity)
    })!;
    const platform = createPlatformSystemFrontmostInput({ platform: "win32", windowsHelper });
    if (platform.status !== "available") throw new Error("Expected native capture.");
    expect(() => platform.runner.captureTarget()).toThrow("belongs to this process");
    for (identity of [null, { nativeId: "0", processId: 999 }, { nativeId: "123", processId: 0 },
      { nativeId: "123", processId: 999, extra: true }]) {
      expect(() => platform.runner.captureTarget()).toThrow("identity is invalid");
    }
    const unavailable = loadNativeSystemFrontmostInput({
      directory: artifact(), platform: "win32", architecture: "x64",
      loadNative: () => nativeExports(() => { throw new Error("Foreground changed."); })
    })!;
    expect(() => unavailable.captureTarget()).toThrow("Foreground changed");
  });
});

function nativeExports(captureTarget: () => unknown) {
  return {
    protocolVersion: 1, captureTarget,
    postReturn: vi.fn((_nativeId: string, _processId: number) => undefined),
    postPaste: vi.fn((_nativeId: string, _processId: number) => undefined),
    postScroll: vi.fn((_nativeId: string, _processId: number, _deltaY: number) => undefined)
  };
}
