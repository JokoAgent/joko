import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp } from "../test/test-paths.js";
import { DesktopWallpaperStore, writeWallpaperSettings, type DesktopWallpaperStoreOptions } from "./wallpaper-store.js";

const temporaryRoots: string[] = [];
afterEach(async () => { for (const root of temporaryRoots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture(writeSettings?: DesktopWallpaperStoreOptions["writeSettings"]) {
  const root = await mkdtemp(join(tmpdir(), "joko-wallpaper-store-")); temporaryRoots.push(root);
  const directory = join(root, "wallpaper");
  const store = new DesktopWallpaperStore({ directory, writeSettings }); await store.initialize();
  const selected = join(root, "selected.png");
  const source = await sharp({ create: { width: 30, height: 20, channels: 3, background: "#126a7b" } }).png().toBuffer();
  await writeFile(selected, source);
  return { root, directory, store, selected, source };
}
it("preserves the Dock choice across wallpaper resets and restarts only on supported devices", async () => {
  const { directory, store } = await fixture();
  expect(store.get()).not.toHaveProperty("appIcon");
  await expect(store.set({ expectedRevision: 1, appIcon: "night" })).rejects.toMatchObject({ code: "UNAVAILABLE" });
  const mac = new DesktopWallpaperStore({ directory, dockAvailable: true });
  expect(await mac.initialize()).toMatchObject({ revision: 1, appIcon: "default" });
  await expect(mac.set({ expectedRevision: 1, appIcon: "../icon.svg" as "night" })).rejects.toMatchObject({ code: "UNAVAILABLE" });
  const published: string[] = [];
  mac.onChanged(value => published.push(value.appIcon!));
  expect(await mac.set({ expectedRevision: 1, appIcon: "portrait" })).toMatchObject({ revision: 2, appIcon: "portrait" });
  await expect(mac.set({ expectedRevision: 1, appIcon: "night" })).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
  expect(await mac.reset(2)).toMatchObject({ revision: 3, appIcon: "portrait" });
  expect(published).toEqual(["portrait", "portrait"]);
  const reopened = new DesktopWallpaperStore({ directory, dockAvailable: true });
  expect(await reopened.initialize()).toMatchObject({ revision: 3, appIcon: "portrait" });
  expect(await reopened.set({ expectedRevision: 3, appIcon: "default" })).toMatchObject({ revision: 4, appIcon: "default" });
  expect(await store.initialize()).not.toHaveProperty("appIcon");
});

it("keeps the approved MP4 private and preserves static or dynamic playback across resets and restarts", async () => {
  const { root, directory, store, selected } = await fixture();
  const box = (name: string, ...parts: Buffer[]) => {
    const bytes = Buffer.concat([Buffer.alloc(8), ...parts]);
    bytes.writeUInt32BE(bytes.length);
    bytes.write(name, 4);
    return bytes;
  };
  const header = Buffer.alloc(84);
  header.writeUInt32BE(1920 * 65536, 76);
  header.writeUInt32BE(1080 * 65536, 80);
  const input = join(root, "background.mp4");
  const data = Buffer.concat([box("ftyp", Buffer.from("isom0000")), box("mdat", Buffer.from("sample")),
    box("moov", box("mvhd", Buffer.alloc(32)), box("trak", box("tkhd", header),
      box("mdia", box("hdlr", Buffer.from("00000000vide")), box("minf", box("stbl", box("stsd", Buffer.alloc(16)))))))]);
  await writeFile(input, data.subarray(0, -1));
  await expect(store.importFromSelectedFile(input, 1)).rejects.toMatchObject({ code: "INVALID_IMAGE" });
  await writeFile(input, data);
  const video = await store.importFromSelectedFile(input, 1);
  const id = createHash("sha256").update(data).digest("hex");
  expect(video.customImage).toEqual({ video: true, id, url: `joko-wallpaper://video/${id}.mp4`, width: 1920, height: 1080 });
  await expect(store.readImage(id)).rejects.toThrow();
  await store.set({ expectedRevision: 2, motion: "dynamic" });
  const reopened = new DesktopWallpaperStore({ directory });
  expect(await reopened.initialize()).toMatchObject({ revision: 3, motion: "dynamic", customImage: video.customImage });
  await expect(reopened.set({ expectedRevision: 2, motion: "static" })).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
  expect(await reopened.reset(3)).toMatchObject({ mode: "none", motion: "static", customImage: video.customImage });
  expect(Buffer.from(await reopened.readVideo(id))).toEqual(data);
  expect(await reopened.importFromSelectedFile(selected, 4)).toMatchObject({ mode: "custom", customImage: { width: 30 } });
  await expect(reopened.readVideo(id)).rejects.toThrow();
  expect(await readdir(join(directory, "images"))).not.toContain(id + ".mp4");
  expect(await readFile(input)).toEqual(data);
});

async function secondImage(root: string): Promise<string> {
  const selected = join(root, "replacement.png");
  await writeFile(selected, await sharp({ create: { width: 12, height: 8, channels: 3, background: "#b1264a" } }).png().toBuffer());
  return selected;
}
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }

describe("Desktop wallpaper store", () => {
  it("persists explicit zero visibility across theme changes, rejects invalid effects and resets without dropping media", async () => {
    const { store, selected, directory } = await fixture();
    const { customImage } = await store.importFromSelectedFile(selected, 1);
    await store.set({ expectedRevision: 2, visibility: 0, blur: 20, maskOpacity: 0.65 });
    const restored = new DesktopWallpaperStore({ directory });
    expect(await restored.initialize()).toMatchObject({ revision: 3, visibility: 0, blur: 20, maskOpacity: 0.65, customImage });
    for (const patch of [{ visibility: 0.105 }, { visibility: -1 }, { blur: 20.1 }, { blur: 21 }, { visibility: 1.01 }]) {
      await expect(restored.set({ expectedRevision: 3, ...patch })).rejects.toThrow();
    }
    await expect(restored.set({ expectedRevision: 3, visibility: 1, blur: null, maskOpacity: 1 })).resolves.toMatchObject({ revision: 4, visibility: 1 });
    await expect(store.set({ expectedRevision: 3, blur: 0 })).rejects.toThrow();
    expect(await restored.reset(4)).toMatchObject({ revision: 5, visibility: null, blur: null, customImage, mode: "none" });
  });
  it("starts at revision one and rejects invalid mode, mask, fields and stale CAS", async () => {
    const { store } = await fixture();
    expect(store.get()).toEqual({ version: 1, revision: 1, mode: "none", maskOpacity: 0.2, customImage: null });
    for (const change of [{ expectedRevision: 1, mode: "custom" }, { expectedRevision: 1, maskOpacity: 0.12 },
      { expectedRevision: 1, maskOpacity: 1.05 }, { expectedRevision: 1, maskOpacity: NaN }, { expectedRevision: 1, url: "file:///private" }]) {
      await expect(store.set(change as Parameters<typeof store.set>[0])).rejects.toMatchObject({ code: "UNAVAILABLE" });
    }
    const confirmed = await store.set({ expectedRevision: 1, maskOpacity: 0.6 });
    expect(confirmed).toMatchObject({ revision: 2, maskOpacity: 0.6 });
    await expect(store.set({ expectedRevision: 1, mode: "none" })).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    expect(store.get()).toEqual(confirmed);
  });
  it("imports immutable owned bytes, resets while keeping the image, reopens and removes only after confirmation", async () => {
    const { directory, selected, source, store } = await fixture();
    const notifications: number[] = []; store.onChanged(() => { throw new Error("retired observer"); });
    store.onChanged(value => notifications.push(value.revision));
    const imported = await store.importFromSelectedFile(selected, 1); const image = imported.customImage!;
    expect(image).toMatchObject({ width: 30, height: 20 });
    expect(image.url).toBe(`joko-wallpaper://image/${image.id}.webp`);
    const bytes = await store.readImage(image.id);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(image.id);
    expect(await readFile(selected)).toEqual(source);
    const disk = await readFile(join(directory, "settings.json"), "utf8");
    expect(disk).not.toContain("url"); expect(disk).not.toContain(selected);
    await store.set({ expectedRevision: 2, maskOpacity: 0.5 });
    expect(await store.reset(3)).toMatchObject({ revision: 4, mode: "none", maskOpacity: 0.2, customImage: image });
    const reopened = new DesktopWallpaperStore({ directory });
    expect(await reopened.initialize()).toEqual(store.get());
    await reopened.set({ expectedRevision: 4, mode: "custom" });
    expect(await reopened.remove(5)).toMatchObject({ revision: 6, mode: "none", customImage: null });
    expect(await readdir(join(directory, "images"))).toEqual([]);
    await expect(reopened.readImage(image.id)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(notifications).toEqual([2, 3, 4]);
  });
  it("preserves the previous image after invalid decode or failed setting publication and collects the orphan only after a later commit", async () => {
    let fail = false;
    const { root, directory, selected, store } = await fixture(async (path, bytes, guard) => {
      if (fail) throw new Error("private disk error"); await writeWallpaperSettings(path, bytes, guard);
    });
    const before = await store.importFromSelectedFile(selected, 1); const id = before.customImage!.id;
    const invalid = join(root, "invalid.png"); await writeFile(invalid, "not an image");
    await expect(store.importFromSelectedFile(invalid, 2)).rejects.toMatchObject({ code: "INVALID_IMAGE" });
    fail = true;
    await expect(store.importFromSelectedFile(await secondImage(root), 2)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(store.get()).toEqual(before); expect((await readdir(join(directory, "images"))).length).toBe(2);
    await expect(store.readImage(id)).resolves.toBeInstanceOf(Uint8Array);
    expect(await new DesktopWallpaperStore({ directory }).initialize()).toEqual(before);
    fail = false; await store.set({ expectedRevision: 2, maskOpacity: 0.3 });
    expect(await readdir(join(directory, "images"))).toEqual([`${id}.webp`]);
  });
  it("serializes writes and checks the queued caller revision after the previous publication", async () => {
    const entered = deferred(), release = deferred();
    const { store } = await fixture(async (path, bytes, guard) => {
      entered.resolve(); await release.promise; await writeWallpaperSettings(path, bytes, guard);
    });
    const first = store.set({ expectedRevision: 1, maskOpacity: 0.3 }); await entered.promise;
    const second = store.set({ expectedRevision: 1, maskOpacity: 0.4 });
    const rejected = expect(second).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    release.resolve(); await first; await rejected;
    expect(store.get()).toMatchObject({ revision: 2, maskOpacity: 0.3 });
  });
  it("rechecks the captured owner immediately before rename and keeps the previous durable image", async () => {
    let hold = false, current = true; const entered = deferred(), release = deferred();
    const { root, directory, selected, store } = await fixture(async (path, bytes, guard) => {
      if (hold) { entered.resolve(); await release.promise; } await writeWallpaperSettings(path, bytes, guard);
    });
    const before = await store.importFromSelectedFile(selected, 1); hold = true;
    const pending = store.importFromSelectedFile(await secondImage(root), 2, () => { if (!current) throw new Error("retired owner"); });
    const failed = expect(pending).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await entered.promise; current = false; release.resolve(); await failed;
    expect(store.get()).toEqual(before); expect(await new DesktopWallpaperStore({ directory }).initialize()).toEqual(before);
  });
  it("refuses a replaced private directory at the final write boundary", async () => {
    const entered = deferred(), release = deferred();
    const { root, directory, store } = await fixture(async (path, bytes, guard) => {
      entered.resolve(); await release.promise; await writeWallpaperSettings(path, bytes, guard);
    });
    const pending = store.set({ expectedRevision: 1, maskOpacity: 0.3 });
    const failed = expect(pending).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await entered.promise; await rename(directory, join(root, "retired-wallpaper"));
    await mkdir(join(directory, "images"), { recursive: true }); release.resolve(); await failed;
    expect(store.get()).toMatchObject({ revision: 1, maskOpacity: 0.2 });
    expect(await readdir(directory)).toEqual(["images"]);
  });
  it("adopts a confirmed post-rename record without replaying or collecting during an uncertain error", async () => {
    let postCommitFailure = false;
    const { root, directory, selected, store } = await fixture(async (path, bytes, guard) => {
      await writeWallpaperSettings(path, bytes, guard); if (postCommitFailure) throw new Error("post-rename acknowledgement failed");
    });
    const first = await store.importFromSelectedFile(selected, 1); postCommitFailure = true;
    await expect(store.importFromSelectedFile(await secondImage(root), 2)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    const confirmed = store.get(); expect(confirmed.revision).toBe(3); expect(confirmed.customImage!.id).not.toBe(first.customImage!.id);
    expect(await new DesktopWallpaperStore({ directory }).initialize()).toEqual(confirmed);
    expect((await readdir(join(directory, "images"))).length).toBe(2);
    postCommitFailure = false; await store.set({ expectedRevision: 3, maskOpacity: 0.4 });
    expect(await readdir(join(directory, "images"))).toEqual([`${confirmed.customImage!.id}.webp`]);
  });
  it("rejects malformed current-v1 persistence and image dimension or byte drift without replacing the record", async () => {
    const { directory, selected, store } = await fixture();
    const before = await store.importFromSelectedFile(selected, 1);
    const path = join(directory, "settings.json"), original = await readFile(path);
    const record = JSON.parse(original.toString()) as Record<string, unknown>;
    for (const corrupt of [{ ...record, revision: 0 }, { ...record, version: 2 }, { ...record, url: "file:///secret" },
      { ...record, customImage: { ...(record["customImage"] as object), width: 31 } }]) {
      await writeFile(path, JSON.stringify(corrupt), { mode: 0o600 });
      await expect(new DesktopWallpaperStore({ directory }).initialize()).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual(corrupt);
    }
    await writeFile(path, original, { mode: 0o600 });
    await writeFile(join(directory, "images", `${before.customImage!.id}.webp`), "changed owned image");
    await expect(store.readImage(before.customImage!.id)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(new DesktopWallpaperStore({ directory }).initialize()).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });
  it("collects only hash-proven owned WebP leaves and preserves unrelated or mismatched files", async () => {
    const { directory, selected, store } = await fixture();
    await store.importFromSelectedFile(selected, 1);
    const media = join(directory, "images"), other = join(media, "other-file.txt"), mismatch = `${"b".repeat(64)}.webp`;
    await writeFile(other, "other owner"); await writeFile(join(media, mismatch), "not that hash");
    await store.remove(2);
    expect((await readdir(media)).sort()).toEqual([mismatch, "other-file.txt"].sort());
    expect(await readFile(other, "utf8")).toBe("other owner");
  });
});
