import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalState } from "./local-state.js";
import { executePluginAppearance } from "./plugin-appearance.js";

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
    { reset: ["uiFont", "uiFont"] }, { patch: { theme: { light: { surface: "#123456" } } } },
    { patch: { uiFont: { family: "url(file:///font)" } } }, { patch: { uiFont: { size: 12.5 } } },
    { patch: { uiFont: { size: 11 } } }, { patch: { uiFont: { size: 25 } } }, { reset: [], patch: {} },
    { patch: { uiFont: { size: 15, url: "asset:unknown" } } }, { patch: {}, ifRevision: false }
  ]) expect(await executePluginAppearance(local, publish, ["uiFont"], command, async () => true, () => true)).toMatchObject({ ok: false });
  expect(await local.readRendererSettings("appearance", () => {})).toEqual(before);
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
  for (const patch of [{ wallpaper: { appIcon: "default" } }, { wallpaperId: "unknown" }, { wallpaper: { motion: null } },
    { uiSize: 20, wallpaperOverlay: 1.1 }, { wallpaper: { visibility: -1 } }, { wallpaper: { blur: 20.5 } },
    { wallpaper: { mode: "none", path: "C:/users/other" } }]) expect(await execute({ patch })).toMatchObject({ ok: false });
  expect(set).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  expect(await execute({ patch: { wallpaper: { motion: "dynamic", blur: 6, visibility: 0.65 } }, ifRevision: revision }))
    .toMatchObject({ ok: true, result: { values: { wallpaper: { mode: "custom", blur: 6, visibility: 0.65 } } } });
  expect(set).toHaveBeenLastCalledWith({ expectedRevision: 3, motion: "dynamic", blur: 6, visibility: 0.65 });
  expect(await execute({ reset: ["wallpaper"], ifRevision: revision })).toEqual({ ok: false, errorCode: "APPEARANCE_CHANGED" });
  expect(await execute({ patch: { wallpaperId: "ember", uiSize: 18 } })).toMatchObject({ ok: true });
  expect(native.mode).toBe("ember");
  expect(await execute({ reset: ["wallpaper"] })).toMatchObject({ ok: true, result: { values: { uiFont: { size: 18 } } } });
  expect(native).toMatchObject({ mode: "none", maskOpacity: 0.2, motion: "static", visibility: null, blur: null, appIcon: "night", customImage });
  expect(denied).not.toHaveBeenCalled();
  set.mockRejectedValueOnce(new Error("lost acknowledgement"));
  expect(await execute({ patch: { wallpaperBlur: 9 } })).toEqual({ ok: false, errorCode: "OUTCOME_UNKNOWN" });
});
