import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startWallpaperPlayback } from "./wallpaper-playlist.js";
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

function videoFixture() {
  const box = (name: string, ...parts: Buffer[]) => {
    const bytes = Buffer.concat([Buffer.alloc(8), ...parts]);
    bytes.writeUInt32BE(bytes.length);
    bytes.write(name, 4);
    return bytes;
  };
  const header = Buffer.alloc(84);
  header.writeUInt32BE(1920 * 65536, 76);
  header.writeUInt32BE(1080 * 65536, 80);
  return Buffer.concat([box("ftyp", Buffer.from("isom0000")), box("mdat", Buffer.from("sample")),
    box("moov", box("mvhd", Buffer.alloc(32)), box("trak", box("tkhd", header),
      box("mdia", box("hdlr", Buffer.from("00000000vide")), box("minf", box("stbl", box("stsd", Buffer.alloc(16)))))))]);
}

it("keeps the approved MP4 private and preserves static or dynamic playback across resets and restarts", async () => {
  const { root, directory, store, selected } = await fixture();
  const input = join(root, "background.mp4");
  const data = videoFixture();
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
  const own = () => undefined;
  const list = await reopened.playlist(5, { type: "import" }, [input], own);
  expect(list.playlist?.entries).toEqual([{ name: "background.mp4", video: true, key: id }]);
  await expect(reopened.readVideo(id)).rejects.toThrow();
  await reopened.playlist(6, { type: "next" }, [], own);
  expect(Buffer.from(await reopened.readVideo(id))).toEqual(data);
  await reopened.playlist(7, { type: "stop" }, [], own);
  await expect(reopened.readVideo(id)).rejects.toThrow();
  expect(await readdir(join(directory, "images"))).toContain(id + ".mp4");
});

async function secondImage(root: string): Promise<string> {
  const selected = join(root, "replacement.png");
  await writeFile(selected, await sharp({ create: { width: 12, height: 8, channels: 3, background: "#b1264a" } }).png().toBuffer());
  return selected;
}
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }

describe("Desktop wallpaper store", () => {
  it("publishes the video and poster together and retires only the original plugin media", async () => {
    const { directory, store, source, root } = await fixture();
    const pluginMedia = { source: "a".repeat(64), bytes: videoFixture(), poster: source };
    const installed = await store.set({ expectedRevision: 1, mode: "custom", motion: "dynamic", pluginMedia });
    expect(installed.plugin?.source).toBe(pluginMedia.source);
    const video = installed.customImage!.id, poster = installed.plugin!.posterId!;
    expect(Buffer.from(await store.readVideo(video))).toEqual(pluginMedia.bytes);
    expect((await sharp(await store.readImage(poster)).metadata()).format).toBe("webp");
    const reopened = new DesktopWallpaperStore({ directory });
    expect(await reopened.initialize()).toEqual(installed);
    await expect(reopened.set({ expectedRevision: 1, pluginMedia: null })).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    const list = await reopened.playlist(2, { type: "add", id: "ember" }, [], () => {});
    const released = await reopened.set({ expectedRevision: 3, pluginMedia: null });
    expect(released).toMatchObject({ customImage: null, mode: "none", playlist: list.playlist });
    expect(released.plugin).toBeUndefined();
    await expect(reopened.readVideo(video)).rejects.toThrow();
    await expect(reopened.readImage(poster)).rejects.toThrow();
    expect(await readdir(join(directory, "images"))).toEqual([]);
    await reopened.set({ expectedRevision: 4, mode: "custom", pluginMedia });
    const chosen = await reopened.importFromSelectedFile(await secondImage(root), 5);
    expect(chosen.plugin).toBeUndefined();
    await expect(reopened.set({ expectedRevision: 6, pluginMedia: null })).rejects.toThrow();
    expect(reopened.get()).toEqual(chosen);
    expect(await readdir(join(directory, "images"))).toEqual([chosen.customImage!.id + ".webp"]);
  });

  it("preserves the prior wallpaper on failed poster, revision, or owner checks", async () => {
    const { directory, store, selected } = await fixture();
    const first = await store.importFromSelectedFile(selected, 1);
    const pluginMedia = { source: "a".repeat(64), bytes: videoFixture() };
    for (const poster of [Buffer.from("bad"), videoFixture()]) {
      await expect(store.set({ expectedRevision: 2, mode: "custom", pluginMedia: { ...pluginMedia, poster } })).rejects.toThrow();
    }
    let reads = 0;
    await expect(store.set({ expectedRevision: 2, mode: "custom", pluginMedia }, () => {
      if (++reads > 5) throw new Error("Owner retired.");
    })).rejects.toThrow();
    expect(store.get()).toEqual(first);
    expect(await readdir(join(directory, "images"))).toEqual([first.customImage!.id + ".webp"]);
  });

  it("retains the single wallpaper throughout a deduplicated playlist, across launch and removal", async () => {
    const { directory, store, selected, root, source } = await fixture();
    const another = await secondImage(root);
    const single = (await store.importFromSelectedFile(selected, 1)).customImage!;
    const own = () => undefined;
    const result = await store.playlist(2, { type: "import" }, [selected, another, selected], own);
    expect(JSON.stringify(result)).not.toContain(root);
    expect(result.playlist).toMatchObject({ trigger: "manual", current: null, order: "random", minutes: 10 });
    expect(result.playlist!.entries.map(item => item.name)).toEqual(["selected.png", "replacement.png"]);
    const second = result.playlist!.entries[1]!.key;
    await expect(store.readImage(second)).rejects.toThrow();
    await store.playlist(3, { type: "order", value: "sequence" }, [], own);
    const start = await store.playlist(4, { type: "trigger", value: "startup" }, [], own);
    expect(start.playlist?.current).toBe(single.id);
    const restored = new DesktopWallpaperStore({ directory });
    expect(await restored.initialize()).toEqual(start);
    const advanced = deferred();
    const unsubscribe = restored.onChanged(() => advanced.resolve());
    const quit = startWallpaperPlayback(restored);
    await advanced.promise;
    unsubscribe();
    expect(restored.get().playlist?.current).toBe(second);
    expect(await restored.readImage(second)).toBeInstanceOf(Uint8Array);
    expect((await restored.set({ expectedRevision: 6, visibility: 0 })).playlist?.current).toBe(second);
    expect((await restored.playlist(7, { type: "remove", key: second }, [], own)).playlist?.current).toBe(single.id);
    expect(await readdir(join(directory, "images"))).toEqual([single.id + ".webp"]);
    expect(await restored.playlist(8, { type: "stop" }, [], own))
      .toMatchObject({ playlist: { current: null, trigger: "manual" }, mode: "custom", customImage: single });
    await restored.playlist(9, { type: "next" }, [], own);
    expect(await restored.set({ expectedRevision: 10, mode: "none" })).toMatchObject({ mode: "none", playlist: { current: null } });
    await restored.remove(11);
    expect(await readdir(join(directory, "images"))).toEqual([single.id + ".webp"]);
    await restored.playlist(12, { type: "remove", key: single.id }, [], own);
    expect(await readdir(join(directory, "images"))).toEqual([]);
    expect(await readFile(selected)).toEqual(source);
    quit();
  });

  it("rotates without repeating, keeps the interval during display edits and retires the timer on stop", async () => {
    const { root, store, selected } = await fixture();
    const own = () => undefined;
    await store.playlist(1, { type: "import" }, [selected, await secondImage(root)], own);
    await store.playlist(2, { type: "minutes", value: 1 }, [], own);
    const initial = await store.playlist(3, { type: "trigger", value: "interval" }, [], own);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const dispose = startWallpaperPlayback(store);
    try {
      await vi.advanceTimersByTimeAsync(59_000);
      expect(store.get()).toEqual(initial);
      await store.set({ expectedRevision: 4, blur: 4 });
      const tick = deferred();
      const unsubscribe = store.onChanged(() => tick.resolve());
      await vi.advanceTimersByTimeAsync(1_000);
      await tick.promise;
      unsubscribe();
      expect(store.get().playlist?.current).not.toBe(initial.playlist?.current);
      const stopped = await store.playlist(6, { type: "stop" }, [], own);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(store.get()).toEqual(stopped);
      expect(vi.getTimerCount()).toBe(0);
    } finally { dispose(); vi.useRealTimers(); }
  });

  it("keeps a built-in selection distinct from both single and playlist media across a restart", async () => {
    const { directory, store, selected } = await fixture();
    const single = (await store.importFromSelectedFile(selected, 1)).customImage;
    const own = () => undefined;
    await store.set({ expectedRevision: 2, mode: "eclipse", motion: "dynamic" });
    await store.playlist(3, { type: "add", id: "prism" }, [], own);
    await store.playlist(4, { type: "add", id: "prism" }, [], own);
    await store.playlist(5, { type: "next" }, [], own);
    const reopened = new DesktopWallpaperStore({ directory });
    expect(await reopened.initialize()).toMatchObject({ mode: "eclipse", motion: "dynamic", customImage: single,
      playlist: { entries: [{ key: "prism" }], current: "prism" } });
    expect(await reopened.playlist(6, { type: "stop" }, [], own)).toMatchObject({ mode: "eclipse", playlist: { current: null } });
    await expect(reopened.playlist(7, { type: "add", id: "custom" as "prism" }, [], own)).rejects.toThrow();
    await expect(reopened.set({ expectedRevision: 7, mode: "../x" as "prism" })).rejects.toThrow();
    expect(await reopened.set({ expectedRevision: 7, mode: "custom" })).toMatchObject({ customImage: single });
  });

  it("rolls back a broken multi-file import and rejects invalid intervals without publishing", async () => {
    const { store, selected, directory, root } = await fixture();
    const invalid = join(root, "bad.png");
    await writeFile(invalid, "invalid bytes");
    const own = () => undefined;
    await expect(store.playlist(1, { type: "import" }, [selected, invalid], own)).rejects.toThrow();
    expect(await readdir(join(directory, "images"))).toEqual([]);
    for (const value of [0, 10081, 1.5, NaN]) await expect(store.playlist(1, { type: "minutes", value }, [], own)).rejects.toThrow();
    expect(store.get().revision).toBe(1);
    expect(store.get().playlist).toBeUndefined();
  });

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
