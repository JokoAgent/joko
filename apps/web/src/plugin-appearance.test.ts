import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalState } from "./local-state.js";
import { executePluginAppearance } from "./plugin-appearance.js";
import { currentWallpaper } from "./wallpaper-settings.js";
import { pluginWallpaperSource } from "./plugin-wallpaper.js";

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("shows only approved fields, merges a partial edit and restores only the requested role", async () => {
  const local = await LocalState.open();
  const publish = vi.fn();
  const execute = (command: unknown) =>
    executePluginAppearance(local, publish, ["codeFont"], command, async () => true, () => true);
  await local.mutatePreferences(value => ({ ...value, uiSize: 17, terminalSize: 20, codeFamily: "Consolas" }));
  const before = await execute({});
  expect(before).toEqual({ ok: true, result: { revision: expect.any(String),
    values: { codeFont: { family: "Consolas", size: 14 } } } });
  if (!("result" in before)) throw new Error("Missing font snapshot.");
  const { revision } = before.result;
  expect(await execute({ patch: { codeFont: { size: 12 } }, ifRevision: revision })).toMatchObject({
    ok: true, result: { values: { codeFont: { family: "Consolas", size: 12 } } }
  });
  expect(await execute({ reset: ["codeFont"], ifRevision: revision })).toEqual({ ok: false, errorCode: "APPEARANCE_CHANGED" });
  expect(await execute({ reset: ["codeFont"] })).toMatchObject({ ok: true, result: { values: { codeFont: { family: "", size: 14 } } } });
  expect(publish).toHaveBeenCalledTimes(2);
  expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ uiSize: 17, terminalSize: 20, codeSize: 14, codeFamily: "" }));
});

it("rejects mixed, locked and malformed edits atomically", async () => {
  const local = await LocalState.open();
  const publish = vi.fn();
  const before = await local.readRendererSettings("appearance", () => {});
  for (const command of [
    { patch: { uiFont: { family: "serif" }, codeFont: { size: 17 } } }, { reset: ["uiFont", "terminalFont"] },
    { patch: { uiSize: 16 } }, { reset: ["uiFamily"] },
    { reset: ["uiFont", "uiFont"] }, { patch: { theme: { light: { surface: "#123456" } } } },
    { patch: { uiFont: { family: "url(file:///font)" } } }, { patch: { uiFont: { size: 12.5 } } },
    { patch: { uiFont: { size: 11 } } }, { patch: { uiFont: { size: 25 } } }, { reset: [], patch: {} },
    { patch: { uiFont: { size: 15, url: "asset:unknown" } } }, { patch: {}, ifRevision: false }
  ]) expect(await executePluginAppearance(local, publish, ["uiFont"], command, async () => true, () => true)).toMatchObject({ ok: false });
  expect(await local.readRendererSettings("appearance", () => {})).toEqual(before);
  expect(publish).not.toHaveBeenCalled();
});

it("persists approved message and code typography, isolates reads and resets just one role", async () => {
  const local = await LocalState.open();
  const publish = vi.fn();
  const execute = (command: unknown) =>
    executePluginAppearance(local, publish, ["bodyFont", "reading", "codeFont", "uiFont"], command, async () => true, () => true);
  const reading = { bodyLineHeight: 1.8, codeLineHeight: 1.25, maxWidth: 580 };
  const bodyFont = { family: "Noto Serif", size: 18.5, weight: 525, style: "italic" };
  const edited = await execute({ patch: { bodyFont, reading, codeFont: { weight: 600 }, uiFont: { style: "italic" } } });
  expect(edited).toMatchObject({ ok: true, result: { values: { bodyFont, reading,
    codeFont: { weight: 600, size: 14 }, uiFont: { style: "italic" } } } });
  if (!("result" in edited)) throw new Error("Missing changes");
  const other = await LocalState.open();
  const read = () => executePluginAppearance(other, publish, ["reading"], {}, async () => true, () => true);
  expect(await read()).toEqual({ ok: true, result: { revision: edited.result.revision, values: { reading } } });
  const changed = await execute({ patch: { bodyFont: { weight: 700 }, reading: { maxWidth: 800 } } });
  expect(changed).toMatchObject({ ok: true, result: { values: {
    bodyFont: { ...bodyFont, weight: 700 }, reading: { ...reading, maxWidth: 800 }
  } } });
  expect(await execute({ reset: ["bodyFont"], ifRevision: edited.result.revision })).toEqual({ ok: false, errorCode: "APPEARANCE_CHANGED" });
  expect(await execute({ reset: ["bodyFont", "uiFont"] })).toMatchObject({ ok: true });
  const { typography } = await other.readPluginAppearance(() => {});
  expect(typography).toEqual({ codeFont: { weight: 600 }, reading: { ...reading, maxWidth: 800 } });
  expect(await execute({ reset: ["reading", "codeFont"] })).toMatchObject({ ok: true });
  expect((await other.readPluginAppearance(() => {})).typography).toEqual({});
  expect(publish).toHaveBeenCalledTimes(4);
});

it("checks each text field and its permission before saving any part of an appearance patch", async () => {
  const local = await LocalState.open();
  const publish = vi.fn();
  const execute = (patch: unknown) =>
    executePluginAppearance(local, publish, ["bodyFont", "reading"], { patch }, async () => true, () => true);
  const before = await local.readPluginAppearance(() => {});
  for (const patch of [
    { bodyFont: { family: "url(file:///font)" } }, { bodyFont: { size: 11 } }, { bodyFont: { size: 29 } },
    { bodyFont: { weight: 99 } }, { bodyFont: { weight: 500.5 } }, { bodyFont: { style: "oblique" } },
    { reading: { bodyLineHeight: 1.1 } }, { reading: { codeLineHeight: 2.5 } }, { reading: { maxWidth: 319 } },
    { reading: { maxWidth: Infinity } }, { reading: { messagePadding: 8 } }, { bodyFont: { size: 18 }, uiFont: { weight: 600 } }
  ]) expect(await execute(patch)).toMatchObject({ ok: false });
  expect(await local.readPluginAppearance(() => {})).toEqual(before);
  expect(publish).not.toHaveBeenCalled();
});

it("commits decoded font bytes with the matching role and forgets them on a manual choice or reset", async () => {
  const local = await LocalState.open();
  const other = await LocalState.open();
  const source = { node: "a", extensionId: "test", generation: "one" };
  const publish = vi.fn();
  const reference = "asset:reading";
  const bytes = new Uint8Array([0, 1, 2, 3]).buffer;
  const read = vi.fn(async () => ({ bytes, mediaType: "font/ttf", sha256: "c".repeat(64) }));
  vi.stubGlobal("FontFace", class { async load() { return this; } });
  const execute = (command: unknown, owner = source) => executePluginAppearance(local, publish,
    ["uiFont", "bodyFont", "codeFont"], command, async () => true, () => true, false, { source: owner, read });
  const edited = await execute({ patch: { uiFont: { resource: reference }, codeFont: { resource: reference, size: 15 } } });
  expect(edited).toMatchObject({ ok: true, result: { values: { uiFont: { resource: reference }, codeFont: { resource: reference, size: 15 } } } });
  if (!("result" in edited)) throw new Error("Missing font snapshot.");
  expect(edited.result.values.uiFont).not.toHaveProperty("family");
  expect(await other.readPluginFont("uiFont")).toEqual(bytes);
  expect(await other.readPluginFont("codeFont")).toEqual(bytes);
  expect(await other.readPluginFont("bodyFont")).toBeUndefined();
  for (const owner of [{ ...source, node: "b" }, { ...source, extensionId: "other" }, { ...source, generation: "two" }]) {
    expect(JSON.stringify(await execute({}, owner))).not.toContain(reference);
  }
  await other.mutatePreferences(value => ({ ...value, uiFamily: "Georgia" }), ["uiFamily"]);
  expect(await execute({})).toMatchObject({ result: { values: { uiFont: { family: "Georgia" }, codeFont: { resource: reference } } } });
  expect(await local.readPluginFont("uiFont")).toBeUndefined();
  expect(await execute({ reset: ["codeFont"], ifRevision: edited.result.revision })).toMatchObject({ ok: false });
  expect(await other.readPluginFont("codeFont")).toEqual(bytes);
  expect(await execute({ reset: ["codeFont"] })).toMatchObject({ ok: true });
  expect(await other.readPluginFont("codeFont")).toBeUndefined();
});

it("rejects malformed, undecodable or withdrawn resources before any part of the edit is saved", async () => {
  const local = await LocalState.open(), publish = vi.fn();
  const before = await local.readPluginAppearance(() => {});
  const source = { node: "a", extensionId: "test", generation: "one" };
  const read = vi.fn(async () => ({ bytes: new ArrayBuffer(16), mediaType: "font/ttf", sha256: "a".repeat(64) }));
  const execute = (font: unknown, authorize = async () => true) =>
    executePluginAppearance(local, publish, ["bodyFont", "reading"], { patch: { reading: { maxWidth: 450 }, bodyFont: font } },
      authorize, () => true, false, { source, read });
  const resource = "asset:face";
  for (const font of [{ resource, family: "named" }, { resource: "file:///private" }, { resource: "asset:../a" }, { resource, size: 100 }]) {
    expect(await execute(font)).toMatchObject({ ok: false });
  }
  expect(read).not.toHaveBeenCalled();
  vi.stubGlobal("FontFace", class { async load() { throw new Error("Invalid face"); } });
  expect(await execute({ resource })).toMatchObject({ ok: false, errorCode: "RESOURCE_UNAVAILABLE" });
  vi.stubGlobal("FontFace", class { async load() { return this; } });
  let calls = 0;
  expect(await execute({ resource }, async () => ++calls === 1)).toMatchObject({ ok: false });
  expect(calls).toBe(2);
  expect(await local.readPluginAppearance(() => {})).toEqual(before);
  expect(await local.readPluginFont("bodyFont")).toBeUndefined();
  expect(publish).not.toHaveBeenCalled();
});

it("does not commit after withdrawal or over another document's newer appearance", async () => {
  const local = await LocalState.open(), other = await LocalState.open();
  const publish = vi.fn();
  const change = { patch: { uiFont: { size: 16 } } };
  let valid = true;
  const apply = (allowed: boolean) => executePluginAppearance(local, publish, ["uiFont"], change, async () => allowed, () => valid);
  expect(await apply(false)).toMatchObject({ ok: false });
  const commit = local.commitRendererSettings.bind(local);
  vi.spyOn(local, "commitRendererSettings").mockImplementationOnce(async (...args) => {
    await other.mutatePreferences(value => ({ ...value, uiSize: 18 }));
    return commit(...args);
  }).mockImplementationOnce((...args) => { valid = false; return commit(...args); });
  expect(await apply(true)).toMatchObject({ ok: false });
  expect(await apply(true)).toMatchObject({ ok: false });
  expect((await other.readRendererSettings("appearance", () => {})).value).toMatchObject({ uiSize: 18 });
  expect(publish).not.toHaveBeenCalled();
});

it("resolves approved wallpaper resources before writing effects and keeps private media out of the reply", async () => {
  const local = await LocalState.open();
  const id = "b".repeat(64), posterId = "c".repeat(64);
  const source = { node: "managed", extensionId: "test", generation: "one" };
  const initial = { version: 1, revision: 1, mode: "none", maskOpacity: 0.2, customImage: null } as const;
  const video = { video: true, id, url: `joko-wallpaper://video/${id}.mp4`, width: 640, height: 480 } as const;
  const saved = { ...initial, revision: 2, mode: "custom", motion: "dynamic", customImage: video,
    plugin: { source: pluginWallpaperSource(source), posterId } } as const;
  const set = vi.fn(async () => saved);
  const wallpaper = { get: async () => initial, set, import: vi.fn(), reset: vi.fn(), remove: vi.fn(), onChanged: vi.fn() };
  vi.stubGlobal("window", { jokoDesktop: { capabilities: ["appearance.wallpaper", "appearance.wallpaperPresets"], wallpaper } });
  const read = vi.fn(async (_field: string, ref: string) => {
    if (ref === "asset:missing") throw new Error("not declared");
    const movie = ref === "asset:movie";
    return { bytes: new Uint8Array([movie ? 1 : 2]).buffer, mediaType: movie ? "video/mp4" : "image/png", sha256: movie ? id : posterId };
  });
  const publish = vi.fn();
  const execute = (patch: unknown, authorize = async () => true) =>
    executePluginAppearance(local, publish, ["wallpaper", "uiFont"], { patch }, authorize, () => true, true, { source, read });
  const resource = "asset:movie", fallbackResource = "asset:poster";
  for (const patch of [{ fallbackResource }, { resource, mode: "custom" }, { resource: "file:///private" },
    { resource, fallbackResource: "https://example.com/image" }, { pluginMedia: null }]) {
    expect(await execute({ wallpaper: patch })).toEqual({ ok: false, errorCode: "INVALID_REQUEST" });
  }
  expect(read).not.toHaveBeenCalled();
  expect(await execute({ wallpaper: { resource, fallbackResource: resource } })).toEqual({ ok: false, errorCode: "RESOURCE_TYPE" });
  expect(await execute({ uiFont: { size: 19 }, wallpaper: { resource, fallbackResource: "asset:missing" } }))
    .toEqual({ ok: false, errorCode: "RESOURCE_UNAVAILABLE" });
  let calls = 0;
  expect(await execute({ wallpaper: { resource } }, async () => ++calls === 1)).toEqual({ ok: false, errorCode: "UNAVAILABLE" });
  expect(set).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  const reply = await execute({ wallpaper: { resource, fallbackResource, motion: "dynamic" } });
  expect(reply).toMatchObject({ ok: true, result: { values: { wallpaper: { mode: "custom", motion: "dynamic" } } } });
  expect(JSON.stringify(reply)).not.toContain(id);
  expect(JSON.stringify(reply)).not.toContain(posterId);
  expect(set.mock.calls).toEqual([[{ expectedRevision: 1, mode: "custom", motion: "dynamic",
    pluginMedia: { source: saved.plugin.source, bytes: new Uint8Array([1]), poster: new Uint8Array([2]) } }]]);
  expect(currentWallpaper(saved)).toEqual(video);
  expect(currentWallpaper({ ...saved, motion: "static" })).toEqual({ id: posterId, url: `joko-wallpaper://image/${posterId}.webp` });
});

it("limits wallpaper to local Desktop controls, uses the native revision and resets without deleting the user's image", async () => {
  const local = await LocalState.open();
  const id = "c".repeat(64), customImage = { id, url: `joko-wallpaper://image/${id}.webp`, width: 18, height: 22 };
  let native: JokoDesktopWallpaperSettings = {
    version: 1, revision: 3, mode: "custom", maskOpacity: 0.2, customImage, appIcon: "night"
  };
  const set = vi.fn(async ({ expectedRevision, ...patch }: JokoDesktopWallpaperSettingsChange) => {
    if (expectedRevision !== native.revision) throw new Error("changed");
    native = { ...native, ...patch, revision: expectedRevision + 1 };
    return native;
  });
  const denied = vi.fn(), publish = vi.fn();
  const wallpaper = { get: vi.fn(async () => native), set, import: denied, reset: denied, remove: denied, onChanged: vi.fn() };
  vi.stubGlobal("window", { jokoDesktop: { capabilities: ["appearance.wallpaper", "appearance.wallpaperPresets"], wallpaper } });
  const execute = (command: unknown, managed = true) => executePluginAppearance(local, publish,
    ["wallpaper", "uiFont"], command, async () => true, () => true, managed);
  expect(await execute({ patch: { wallpaper: { mode: "ember" } } }, false)).toMatchObject({ ok: false });
  expect(wallpaper.get).not.toHaveBeenCalled();
  const original = await execute({});
  if (!("result" in original)) throw new Error("Missing controls.");
  const { revision } = original.result;
  expect(original.result.values.wallpaper).toEqual({ mode: "custom", maskOpacity: 0.2, motion: "static", blur: null, visibility: null });
  expect(JSON.stringify(original)).not.toContain(id);
  for (const patch of [{ wallpaper: { appIcon: "default" } }, { wallpaper: { mode: "unknown" } }, { wallpaper: { motion: null } },
    { uiFont: { size: 20 }, wallpaper: { maskOpacity: 1.1 } }, { wallpaper: { visibility: -1 } }, { wallpaper: { blur: 20.5 } },
    { wallpaper: { mode: "none", path: "C:/users/other" } }]) expect(await execute({ patch })).toMatchObject({ ok: false });
  expect(set).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  expect(await execute({ patch: { wallpaper: { motion: "dynamic", blur: 6, visibility: 0.65 } }, ifRevision: revision }))
    .toMatchObject({ ok: true, result: { values: { wallpaper: { mode: "custom", blur: 6, visibility: 0.65 } } } });
  expect(set).toHaveBeenLastCalledWith({ expectedRevision: 3, motion: "dynamic", blur: 6, visibility: 0.65 });
  expect(await execute({ reset: ["wallpaper"], ifRevision: revision })).toEqual({ ok: false, errorCode: "APPEARANCE_CHANGED" });
  expect(await execute({ patch: { wallpaper: { mode: "ember" }, uiFont: { size: 18 } } })).toMatchObject({ ok: true });
  expect(native.mode).toBe("ember");
  expect(await execute({ reset: ["wallpaper"] })).toMatchObject({ ok: true, result: { values: { uiFont: { size: 18 } } } });
  expect(native).toMatchObject({ mode: "none", maskOpacity: 0.2, motion: "static", visibility: null, blur: null, appIcon: "night", customImage });
  expect(denied).not.toHaveBeenCalled();
  set.mockRejectedValueOnce(new Error("lost acknowledgement"));
  expect(await execute({ patch: { wallpaper: { blur: 9 } } })).toEqual({ ok: false, errorCode: "OUTCOME_UNKNOWN" });
});
