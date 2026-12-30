import type { InputHandoffPicture } from "@joko/contracts";
import sharp from "sharp";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { shareMobileInputHandoffQr } from "./mobile-input-handoff-share";

const system = vi.hoisted(() => ({
  files: new Map<string, Uint8Array>(), next: 0,
  available: vi.fn<() => Promise<boolean>>(),
  read: vi.fn<(uri: string) => Promise<Uint8Array>>(),
  share: vi.fn<(uri: string, options: object) => Promise<void>>(),
  fetch: vi.fn()
}));
vi.mock("expo-sharing", () => ({ isAvailableAsync: system.available, shareAsync: system.share }));
vi.mock("expo-crypto", () => ({ randomUUID: () => "30ccf26e-a4d8-466c-91e1-" + String(++system.next).padStart(12, "0") }));
vi.mock("expo-file-system", () => {
  class Directory {
    readonly uri: string;
    constructor(parent: string, name: string) { this.uri = parent + name + "/"; }
    create() {}
    list() {
      return Array.from(system.files.keys()).filter(uri => uri.startsWith(this.uri)).map(uri => new File(this, uri.slice(this.uri.length)));
    }
  }
  class File {
    readonly uri: string;
    constructor(parent: Directory, readonly name: string) { this.uri = parent.uri + name; }
    get exists() { return system.files.has(this.uri); }
    get size() { return system.files.get(this.uri)?.length ?? 0; }
    create() { if (this.exists) throw new Error("Occupied"); system.files.set(this.uri, new Uint8Array()); }
    write(data: Uint8Array) { system.files.set(this.uri, data.slice()); }
    bytes() { return system.read(this.uri); }
    delete() { system.files.delete(this.uri); }
  }
  return { Directory, File, Paths: { cache: "file:///private-cache/" } };
});

const root = "file:///private-cache/joko-input-handoff-qr/";
const current = () => true;
const notPaused = () => false;
let picture: InputHandoffPicture;
beforeAll(async () => {
  const jpeg = await sharp({ create: { width: 18, height: 18, channels: 3, background: "white" } }).jpeg().toBuffer();
  picture = { mime: "image/jpeg", width: 18, height: 18, data: jpeg.toString("base64"), qr: { text: "private-payload" } };
});
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", system.fetch);
  system.files.clear();
  system.available.mockResolvedValue(true);
  system.read.mockImplementation(async uri => system.files.get(uri)!.slice());
  system.share.mockResolvedValue(undefined);
});
afterEach(() => {
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  expect(system.fetch).not.toHaveBeenCalled();
  vi.resetAllMocks();
});

describe("private input handoff QR sharing", () => {
  it("keeps an admitted JPEG readable for the original receiver after the system chooser pauses the app", async () => {
    let active = true;
    const paused = vi.fn(() => !active);
    system.share.mockImplementationOnce(async () => { active = false; });
    await expect(shareMobileInputHandoffQr(picture, () => active, paused)).resolves.toBe(true);
    expect(paused).toHaveBeenCalledOnce();
    const [[uri]] = system.share.mock.calls;
    vi.advanceTimersByTime(119_999);
    expect(Buffer.from(system.files.get(uri)!).toString("base64")).toBe(picture.data);
    vi.advanceTimersByTime(1);
    expect(system.files.size).toBe(0);
    paused.mockClear();
    await expect(shareMobileInputHandoffQr(picture, () => active, paused)).resolves.toBe(false);
    expect(paused).not.toHaveBeenCalled();
    expect(system.share).toHaveBeenCalledOnce();
  });

  it("only sends the exact verified JPEG and keeps it for the receiver for two minutes", async () => {
    await expect(shareMobileInputHandoffQr(picture, current, notPaused)).resolves.toBe(true);
    const [[uri, options]] = system.share.mock.calls;
    expect(uri).toMatch(/^file:\/\/\/private-cache\/joko-input-handoff-qr\/qr-[a-f0-9-]{36}\.jpg$/u);
    expect(options).toEqual({ mimeType: "image/jpeg", UTI: "public.jpeg" });
    expect(system.read).toHaveBeenCalledExactlyOnceWith(uri);
    expect(Buffer.from(system.files.get(uri)!).toString("base64")).toBe(picture.data);
    vi.advanceTimersByTime(119_999);
    expect(system.files.has(uri)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(system.files.size).toBe(0);
  });

  it("rejects account checks, screenshots, invalid JPEGs and lost ownership before touching the system", async () => {
    const url = "https://example.invalid/";
    const { qr: _qr, ...plain } = picture;
    for (const candidate of [{ accountVerification: true as const, qr: { text: url, url } }, plain,
      { ...picture, width: 19 }, { ...picture, data: "bm90IGEganBlZw==" }]) {
      await expect(shareMobileInputHandoffQr(candidate, current, notPaused)).resolves.toBe(false);
    }
    await expect(shareMobileInputHandoffQr(picture, () => false, notPaused)).resolves.toBe(false);
    expect(system.available).not.toHaveBeenCalled();
    expect(system.share).not.toHaveBeenCalled();
    expect(system.files.size).toBe(0);
  });

  it("does not stage on an unavailable system or after the pending owner changes", async () => {
    system.available.mockResolvedValueOnce(false);
    await expect(shareMobileInputHandoffQr(picture, current, notPaused)).resolves.toBe(false);
    let valid = true;
    system.available.mockImplementationOnce(async () => { valid = false; return true; });
    await expect(shareMobileInputHandoffQr(picture, () => valid, notPaused)).resolves.toBe(false);
    expect(system.files.size).toBe(0);
    expect(system.read).not.toHaveBeenCalled();
    expect(system.share).not.toHaveBeenCalled();
  });

  it("rechecks the original owner and image after a read and removes a corrupt or unavailable copy", async () => {
    for (const change of ["owner", "image", "corrupt", "error"]) {
      let valid = true;
      const source = { ...picture };
      system.read.mockImplementationOnce(async uri => {
        if (change === "owner") valid = false;
        if (change === "image") source.qr = { text: "other code" };
        if (change === "error") throw new Error("Read failed");
        const copy = system.files.get(uri)!.slice();
        if (change === "corrupt") copy[0] = 0;
        return copy;
      });
      await expect(shareMobileInputHandoffQr(source, () => valid, notPaused)).resolves.toBe(false);
      expect(system.files.size).toBe(0);
    }
    expect(system.share).not.toHaveBeenCalled();
  });

  it("rejects concurrent requests and retires the file immediately on failure or late revocation", async () => {
    system.share.mockRejectedValueOnce(new Error("Chooser failed"));
    await expect(shareMobileInputHandoffQr(picture, current, notPaused)).resolves.toBe(false);
    expect(system.files.size).toBe(0);
    let valid = true;
    system.share.mockImplementationOnce(async () => {
      await expect(shareMobileInputHandoffQr(picture, current, notPaused)).resolves.toBe(false);
      valid = false;
    });
    await expect(shareMobileInputHandoffQr(picture, () => valid, notPaused)).resolves.toBe(false);
    expect(valid).toBe(false);
    expect(system.share).toHaveBeenCalledTimes(2);
    expect(system.files.size).toBe(0);
  });

  it("removes a previous share without letting its timer delete a later one or an unrelated file", async () => {
    system.files.set(root + "keep.jpg", new Uint8Array());
    expect(await shareMobileInputHandoffQr(picture, current, notPaused)).toBe(true);
    vi.advanceTimersByTime(30_000);
    expect(await shareMobileInputHandoffQr(picture, current, notPaused)).toBe(true);
    const second = system.share.mock.calls[1]![0];
    expect([...system.files.keys()]).toEqual([root + "keep.jpg", second]);
    vi.advanceTimersByTime(90_000);
    expect(system.files.has(second)).toBe(true);
    vi.advanceTimersByTime(30_000);
    expect([...system.files.keys()]).toEqual([root + "keep.jpg"]);
  });
});
