// @vitest-environment jsdom

import { act } from "react";
import { extensionAppearancePermission } from "@joko/contracts";
import { pluginWallpaperSource } from "./plugin-wallpaper.js";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppWithController } from "./App.js";
import type { AppController, ControllerState } from "./controller.js";
import { translate } from "./i18n.js";
import { DEFAULT_UI_PREFERENCES } from "./local-state.js";
import { emptySnapshot } from "./model.js";
import { AppearanceSettings } from "./components/SettingsPage.js";
import { WallpaperSection } from "./components/WallpaperSection.js";
import { wallpaperVeil } from "./wallpaper-settings.js";

type Api = NonNullable<JokoDesktopApi["wallpaper"]>;
const roots: Root[] = [];
const imageId = "a".repeat(64);
const image = { id: imageId, url: `joko-wallpaper://image/${imageId}.webp`, width: 640, height: 480 };
const t = (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) => translate("en", key, values);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  document.body.replaceChildren();
  localStorage.clear();
});
afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  Reflect.deleteProperty(window, "jokoDesktop");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("selects the Dock icon in order, follows the theme and recovers the confirmed choice after failure", async () => {
  const native = installNative({ ...settings(1), appIcon: "default" });
  const view = await render(<AppearanceSettings controller={controller()} locale="en" theme="light" onSuccess={() => undefined} onOpenPi={() => undefined} t={t} />);
  const section = required(view.host.querySelector<HTMLElement>('section[aria-label="Dock icon"]'));
  expect(section.querySelectorAll('[role="radio"]')).toHaveLength(4);
  const first = deferred<JokoDesktopWallpaperSettings>();
  native.api.set.mockImplementationOnce(() => first.promise);
  await click(section, "Night");
  await click(section, "Mark");
  expect(native.api.set).toHaveBeenCalledTimes(1);
  expect(radio(section, "Mark").getAttribute("aria-checked")).toBe("true");
  await act(async () => {
    native.replace({ ...settings(2), appIcon: "night" });
    first.resolve(native.current());
  });
  expect(native.api.set).toHaveBeenLastCalledWith({ expectedRevision: 2, appIcon: "mark" });
  const mark = radio(section, "Mark");
  const theme = document.documentElement.dataset.theme;
  try {
    await act(async () => { document.documentElement.dataset.theme = "light"; });
    const preview = mark.querySelector("img")!.src;
    await act(async () => { document.documentElement.dataset.theme = "dark"; });
    expect(mark.querySelector("img")!.src).not.toBe(preview);
  } finally {
    if (theme === undefined) delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
  }
  native.api.set.mockRejectedValueOnce(new Error("conflict"));
  await act(async () => { mark.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })); });
  expect(document.activeElement).toBe(radio(section, "Portrait"));
  expect(native.api.set).toHaveBeenLastCalledWith({ expectedRevision: 3, appIcon: "portrait" });
  expect(mark.getAttribute("aria-checked")).toBe("true");
  expect(section.querySelector('[role="alert"]')?.textContent).toContain("Dock icon");
  expect(wallpaper(view.host).querySelector('[role="alert"]')).toBeNull();
  await act(async () => native.publish({ ...settings(4), appIcon: "portrait" }));
  expect(radio(section, "Portrait").getAttribute("aria-checked")).toBe("true");
  await click(wallpaper(view.host), "Restore default");
  expect(native.current().appIcon).toBe("portrait");
});

it("exposes the native wallpaper controls through the actual Appearance settings and retains the image on reset", async () => {
  const native = installNative(settings(1, "custom", 0.4));
  const view = await render(<AppearanceSettings controller={controller()} locale="en" theme="light" onSuccess={() => undefined} onOpenPi={() => undefined} t={t} />);
  const section = wallpaper(view.host);
  expect(view.host.querySelector(".dock-icon-settings")).toBeNull();
  expect(section.querySelectorAll('[role="radio"]')).toHaveLength(15);
  await click(section, "Restore default");
  expect(native.api.reset).toHaveBeenCalledWith(1);
  expect(radio(section, "None").getAttribute("aria-checked")).toBe("true");
  expect(section.querySelector("output")?.textContent).toBe("20%");
  expect(button(section, "Replace image")).toBeDefined();
  expect(section.querySelector<HTMLElement>(".wallpaper-settings__preview[style]")?.style.backgroundImage).toContain(image.url);
  await click(section, "Custom wallpaper");
  expect(native.api.set).toHaveBeenLastCalledWith({ expectedRevision: 2, mode: "custom" });
  expect(native.api.import).not.toHaveBeenCalled();
});

it("keeps native cancellation and import failure on the confirmed image while busy prevents a duplicate chooser", async () => {
  const native = installNative(settings(1));
  const selected = deferred<JokoDesktopWallpaperImportResult>();
  native.api.import.mockImplementationOnce(() => selected.promise);
  const view = await render(<WallpaperSection t={t} />);
  const section = wallpaper(view.host);
  await act(async () => {
    button(section, "Replace image").click();
    button(section, "Replace image").click();
  });
  expect(native.api.import).toHaveBeenCalledOnce();
  expect(section.getAttribute("aria-busy")).toBe("true");
  expect(button(section, "Remove image").disabled).toBe(true);
  await act(async () => selected.resolve({ cancelled: true }));
  expect(radio(section, "Custom wallpaper").getAttribute("aria-checked")).toBe("true");
  expect(section.querySelector('[role="alert"]')).toBeNull();
  native.api.import.mockRejectedValueOnce(new Error("safe import failure"));
  await click(section, "Replace image");
  expect(section.querySelector('[role="alert"]')?.textContent).toContain("The last saved wallpaper is kept.");
  expect(section.querySelector<HTMLElement>(".wallpaper-settings__preview[style]")?.style.backgroundImage).toContain(image.url);
  await click(section, "Retry");
  expect(section.querySelector('[role="alert"]')).toBeNull();
});

it("imports, replaces and removes using only the current native revision and restores the neutral selection", async () => {
  const native = installNative(settings(1, "none", 0.2, null));
  const view = await render(<WallpaperSection t={t} />);
  const section = wallpaper(view.host);
  await click(section, "Custom wallpaper");
  expect(native.api.import).toHaveBeenCalledWith(1);
  expect(radio(section, "Custom wallpaper").getAttribute("aria-checked")).toBe("true");
  await click(section, "Replace image");
  expect(native.api.import).toHaveBeenLastCalledWith(2);
  await click(section, "Remove image");
  expect(native.api.remove).toHaveBeenCalledWith(3);
  expect(radio(section, "None").getAttribute("aria-checked")).toBe("true");
  expect(button(section, "Choose image or video")).toBeDefined();
  const previews = [...section.querySelectorAll<HTMLElement>(".wallpaper-settings__preview")];
  expect(previews.map(preview => preview.style.backgroundImage).slice(0, 2)).toEqual(["", ""]);
  expect(previews.slice(2)).toHaveLength(13);
  expect(previews.slice(2).every(preview => preview.style.backgroundImage !== "")).toBe(true);
  expect(section.innerHTML).not.toContain("joko-wallpaper://");
});

it("preserves the original veil curve and keeps explicit device visibility independent of blur", async () => {
  expect([0, 0.2, 0.6, 0.8, 1].map(level => wallpaperVeil(level, false))).toEqual([55, 63, 79, 89.5, 100]);
  expect([0, 0.2, 0.6, 0.8, 1].map(level => wallpaperVeil(level, true))).toEqual([65, 73, 89, 94.5, 100]);
  const native = installNative(settings(1));
  const view = await render(<><AppWithController controller={controller()} /><WallpaperSection t={t} /></>);
  const section = wallpaper(view.host);
  const app = required(view.host.querySelector<HTMLElement>(".app"));
  const controls = section.querySelectorAll<HTMLElement>(".wallpaper-settings__mask");
  await act(async () => { setRange(controls[1]!, "0"); setRange(controls[2]!, "18"); });
  expect(native.api.set.mock.calls).toEqual([[{ expectedRevision: 1, visibility: 0 }], [{ expectedRevision: 2, blur: 18 }]]);
  expect(app.style.getPropertyValue("--app-wallpaper-veil")).toBe("100%");
  expect(app.style.getPropertyValue("--app-wallpaper-filter")).toBe("blur(18px)");
  await act(async () => setRange(controls[1]!, "90"));
  expect(app.style.getPropertyValue("--app-wallpaper-veil")).toBe("10%");
  await act(async () => setRange(controls[0]!, "1"));
  expect(native.api.set).toHaveBeenLastCalledWith({ expectedRevision: 4, maskOpacity: 1, visibility: null });
  expect(app.style.getPropertyValue("--app-wallpaper-veil")).toBe("");
  expect(app.style.getPropertyValue("--app-wallpaper-dark-veil")).toBe("100%");
  expect(native.current().customImage).toEqual(image);
});

it("serializes optimistic veil edits against the latest confirmed revision and rolls failed edits back", async () => {
  const native = installNative(settings(1));
  const first = deferred<JokoDesktopWallpaperSettings>();
  native.api.set.mockImplementationOnce(() => first.promise);
  const view = await render(<WallpaperSection t={t} />);
  const section = wallpaper(view.host);
  await act(async () => { setRange(section, "0.35"); setRange(section, "0.5"); });
  expect(native.api.set).toHaveBeenCalledOnce();
  expect(native.api.set).toHaveBeenCalledWith({ expectedRevision: 1, maskOpacity: 0.35 });
  expect(section.querySelector("output")?.textContent).toBe("50%");
  native.replace(settings(2, "custom", 0.35));
  await act(async () => first.resolve(native.current()));
  expect(native.api.set).toHaveBeenLastCalledWith({ expectedRevision: 2, maskOpacity: 0.5 });
  expect(section.querySelector("output")?.textContent).toBe("50%");
  native.api.set.mockRejectedValueOnce(new Error("safe write failure"));
  await act(async () => setRange(section, "0.6"));
  expect(section.querySelector("output")?.textContent).toBe("50%");
  expect(section.querySelector('[role="alert"]')?.textContent).toContain("Could not update the wallpaper.");
});

it("subscribes before reading and rejects stale or malformed media projections without adopting a private arbitrary URL", async () => {
  const initial = deferred<JokoDesktopWallpaperSettings>();
  const native = installNative(settings(1));
  native.api.get.mockImplementationOnce(() => { native.order.push("get"); return initial.promise; });
  const view = await render(<WallpaperSection t={t} />);
  expect(native.order.slice(0, 2)).toEqual(["subscribe", "get"]);
  await act(async () => native.publish(settings(3, "none", 0.3)));
  await act(async () => initial.resolve(settings(2)));
  const section = wallpaper(view.host);
  expect(radio(section, "None").getAttribute("aria-checked")).toBe("true");
  expect(section.querySelector("output")?.textContent).toBe("30%");
  await act(async () => native.publish({ ...settings(4), customImage: { ...image, url: "file:///private/image.webp" } }));
  expect(radio(section, "None").getAttribute("aria-checked")).toBe("true");
  expect(section.innerHTML).not.toContain("file:");
});

it("shows an initial read failure and explicitly retries without enabling writes from malformed settings", async () => {
  const native = installNative(settings(1));
  native.api.get.mockResolvedValueOnce({ ...settings(1), maskOpacity: 0.63 });
  const view = await render(<WallpaperSection t={t} />);
  const section = wallpaper(view.host);
  expect(button(section, "Choose image or video").disabled).toBe(true);
  expect(section.querySelector('[role="alert"]')?.textContent).toContain("Could not load wallpaper settings.");
  await click(section, "Retry");
  expect(button(section, "Replace image").disabled).toBe(false);
});

it("retires old native work on pagehide, refreshes on pageshow, and cannot adopt a removed capability", async () => {
  const native = installNative(settings(1));
  const pending = deferred<JokoDesktopWallpaperImportResult>();
  native.api.import.mockImplementationOnce(() => pending.promise);
  const view = await render(<WallpaperSection t={t} />);
  await click(wallpaper(view.host), "Replace image");
  await act(async () => window.dispatchEvent(new Event("pagehide")));
  native.replace(settings(3, "none", 0.25));
  await act(async () => window.dispatchEvent(new Event("pageshow")));
  await act(async () => pending.resolve({ cancelled: false, settings: settings(2) }));
  expect(radio(wallpaper(view.host), "None").getAttribute("aria-checked")).toBe("true");
  expect(wallpaper(view.host).querySelector("output")?.textContent).toBe("25%");
  const lateRead = deferred<JokoDesktopWallpaperSettings>();
  native.api.get.mockImplementationOnce(() => lateRead.promise);
  await act(async () => window.dispatchEvent(new Event("pagehide")));
  await act(async () => window.dispatchEvent(new Event("pageshow")));
  Object.defineProperty(window, "jokoDesktop", { configurable: true, value: { capabilities: [], wallpaper: native.api } });
  await act(async () => view.root.render(<WallpaperSection t={t} />));
  await act(async () => lateRead.resolve(settings(9)));
  expect(wallpaper(view.host).textContent).toContain("requires the desktop application");
  expect([...wallpaper(view.host).querySelectorAll<HTMLElement>(".wallpaper-settings__preview")].every((preview) => preview.style.backgroundImage === "")).toBe(true);
});

it("makes the browser limitation explicit without creating a browser file picker", async () => {
  Reflect.deleteProperty(window, "jokoDesktop");
  const view = await render(<WallpaperSection t={t} />);
  expect(wallpaper(view.host).textContent).toContain("native image picker");
  expect(wallpaper(view.host).querySelectorAll('[role="radio"]')).toHaveLength(2);
  expect(button(wallpaper(view.host), "Choose image or video").disabled).toBe(true);
  expect(view.host.querySelector('input[type="file"]')).toBeNull();
});

it("selects offline presets, limits animation to supported artwork and localizes playlist names", async () => {
  const native = installNative(settings(1));
  const playlist = native.api.playlist.mockResolvedValueOnce({
    cancelled: false, settings: { ...settings(4, "aurora"), motion: "dynamic",
      playlist: { entries: [{ key: "quartz", name: "quartz" }], current: "quartz", trigger: "manual", minutes: 10, order: "random" } }
  });
  const view = await render(<><AppWithController controller={controller()} /><WallpaperSection t={t} /></>);
  const section = wallpaper(view.host);
  const app = required(view.host.querySelector<HTMLElement>(".app"));
  expect(section.querySelectorAll('[role="radio"]')).toHaveLength(15);
  await act(async () => radio(section, "Aurora").click());
  expect(native.api.set).toHaveBeenLastCalledWith({ expectedRevision: 1, mode: "aurora" });
  expect(app.dataset.wallpaperPreset).toBe("aurora");
  expect(app.dataset.wallpaperMotion).toBeUndefined();
  expect(app.style.getPropertyValue("--app-wallpaper-image")).toContain("radial-gradient");
  expect(app.style.getPropertyValue("--app-wallpaper-image")).not.toContain("url(");
  await act(async () => required(section.querySelector<HTMLInputElement>('input[type="checkbox"]')).click());
  expect(app.dataset.wallpaperMotion).toBe("dynamic");
  const add = required(section.querySelector<HTMLSelectElement>('select[aria-label="Add a built-in wallpaper"]'));
  await act(async () => {
    add.value = "quartz";
    add.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(playlist).toHaveBeenLastCalledWith(3, { type: "add", id: "quartz" });
  expect(app.dataset.wallpaperPreset).toBe("quartz");
  expect(app.dataset.wallpaperMotion).toBeUndefined();
  expect(section.querySelector('li[aria-current="true"]')?.textContent).toBe("Rose quartz");
  expect(add.querySelector<HTMLOptionElement>('option[value="quartz"]')?.disabled).toBe(true);
  expect(native.current().customImage).toEqual(image);
});

it("selects native playlist media, tracks changes from another window and returns to the saved wallpaper", async () => {
  const native = installNative(settings(1));
  const key = "c".repeat(64), another = "d".repeat(64);
  const items = [{ key, name: "Blue sky.png" }, { key: another, name: "Autumn.png" }];
  const active = { entries: items, current: key, order: "sequence" as const, trigger: "interval" as const, minutes: 10 };
  const playlist = native.api.playlist
    .mockResolvedValueOnce({ cancelled: true })
    .mockResolvedValueOnce({ cancelled: false, settings: { ...settings(2), playlist: { ...active, current: null } } })
    .mockResolvedValueOnce({ cancelled: false, settings: { ...settings(3), playlist: active } })
    .mockResolvedValueOnce({ cancelled: false, settings: { ...settings(4), playlist: { ...active, minutes: 30 } } })
    .mockResolvedValueOnce({ cancelled: false, settings: { ...settings(6), playlist: { ...active, current: null, trigger: "manual" } } });
  const view = await render(<><AppWithController controller={controller()} /><WallpaperSection t={t} /></>);
  const section = wallpaper(view.host);
  const canvas = () => required(view.host.querySelector<HTMLElement>(".app")).style.getPropertyValue("--app-wallpaper-image");
  await click(section, "Add photos or videos");
  expect(canvas()).toContain(image.url);
  await click(section, "Add photos or videos");
  expect(playlist).toHaveBeenLastCalledWith(1, { type: "import" });
  expect(section.textContent).toContain("Blue sky.png");
  expect(section.querySelector('[aria-label="Remove Autumn.png from playlist"]')).not.toBeNull();
  await click(section, "Next wallpaper");
  expect(playlist).toHaveBeenLastCalledWith(2, { type: "next" });
  expect(canvas()).toContain(key + ".webp");
  expect(section.querySelector('li[aria-current="true"]')?.textContent).toBe("Blue sky.png");
  const input = required(section.querySelector<HTMLInputElement>('input[type="number"]'));
  await act(async () => {
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "30");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => input.blur());
  expect(playlist).toHaveBeenLastCalledWith(3, { type: "minutes", value: 30 });
  await act(async () => native.publish({ ...settings(5), playlist: { ...active, current: another, minutes: 30 } }));
  expect(canvas()).toContain(another + ".webp");
  await click(section, "Stop and restore single wallpaper");
  expect(playlist).toHaveBeenLastCalledWith(5, { type: "stop" });
  expect(canvas()).toContain(image.url);
  expect(native.api.remove).not.toHaveBeenCalled();
});

it("plays approved video on request, pauses while hidden or reduced, and removes it across the shared canvas", async () => {
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("matchMedia", () => media);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  const video = { ...image, video: true as const, url: `joko-wallpaper://video/${imageId}.mp4` };
  const native = installNative(settings(1, "custom", 0.2, video));
  const view = await render(<><AppWithController controller={controller()} /><WallpaperSection t={t} /></>);
  const section = wallpaper(view.host);
  const canvas = required(view.host.querySelector<HTMLVideoElement>(".app-wallpaper-video"));
  const toggle = required(section.querySelector<HTMLInputElement>('input[type="checkbox"]'));
  expect(canvas.src).toBe(video.url);
  expect(canvas.loop).toBe(true);
  expect(toggle.checked).toBe(false);
  expect(play).not.toHaveBeenCalled();
  await act(async () => toggle.click());
  expect(native.api.set).toHaveBeenLastCalledWith({ expectedRevision: 1, motion: "dynamic" });
  expect(canvas.muted).toBe(true);
  expect(play).toHaveBeenCalledOnce();
  pause.mockClear();
  hidden.mockReturnValue(true);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(pause).toHaveBeenCalledOnce();
  media.matches = true;
  hidden.mockReturnValue(false);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(play).toHaveBeenCalledOnce();
  media.matches = false;
  await act(async () => { media.dispatchEvent(new Event("change")); });
  expect(play).toHaveBeenCalledTimes(2);
  canvas.currentTime = 3;
  await act(async () => toggle.click());
  expect(canvas.currentTime).toBe(0);
  await act(async () => { canvas.dispatchEvent(new Event("error")); });
  expect(section.textContent).toContain("This video could not play.");
  await click(section, "Remove video");
  expect(native.api.remove).toHaveBeenCalledWith(3);
  expect(view.host.querySelector(".app-wallpaper-video")).toBeNull();
  expect(section.textContent).not.toContain("This video could not play.");
});

it.each([
  ["Main", "/"],
  ["Task", "/?sessionWindow=1&bootSession=task"],
  ["Extension", "/?extensionWindow=1&bootExtension=extension_" + "b".repeat(32)]
])("applies one shared native projection to the actual %s App canvas without contaminating the root Document", async (_kind, url) => {
  window.history.replaceState(null, "", url);
  const native = installNative(settings(1));
  const rootStyle = document.documentElement.style.cssText;
  const bodyStyle = document.body.style.cssText;
  const view = await render(<><AppWithController controller={controller()} /><WallpaperSection t={t} /></>);
  const app = required(view.host.querySelector<HTMLElement>(".app"));
  expect(app.dataset["wallpaperActive"]).toBe("true");
  expect(app.style.getPropertyValue("--app-wallpaper-image")).toContain(image.url);
  expect(app.style.getPropertyValue("--app-wallpaper-mask-veil")).toBe("8%");
  expect(native.api.get).toHaveBeenCalledOnce();
  expect(document.documentElement.style.cssText).toBe(rootStyle);
  expect(document.body.style.cssText).toBe(bodyStyle);
  await act(async () => native.publish(settings(2, "none")));
  expect(app.dataset["wallpaperActive"]).toBeUndefined();
  expect(app.style.getPropertyValue("--app-wallpaper-image")).toBe("");
  await act(async () => view.root.unmount());
  roots.splice(roots.indexOf(view.root), 1);
  expect(native.listenerCount()).toBe(0);
});

it("hides plugin media while unbound and retires it only on a confirmed change in the managed catalog", async () => {
  const plugin = { source: pluginWallpaperSource({ node: "managed", extensionId: "test",
    generation: JSON.stringify(["package", "3", "snapshot"]) }) };
  const native = installNative({ ...settings(7), plugin });
  const base = controller();
  const element = (managedLocal: boolean, revision: bigint, enabled: boolean, guest = false) => {
    const entry = { id: "test", owner: { kind: "resource", resourceId: "package", resourceRevision: 3n,
      discoveredRevision: "snapshot" }, installed: true, enabled, setup: { state: "ready" }, hostUi: {},
      permissions: [{ id: extensionAppearancePermission("wallpaper"), granted: true }] };
    const state = { ...base.state, activeProfile: { ...base.state.activeProfile!, managedLocal },
      snapshot: { ...base.state.snapshot, extensionCatalogRevision: revision, extensions: [entry] },
      ...(guest && { sessionAccess: { role: "guest" } }) } as unknown as ControllerState;
    return <AppWithController controller={{ ...base, state }} />;
  };
  const view = await render(element(true, 0n, false));
  const canvas = () => required(view.host.querySelector<HTMLElement>(".app")).style.getPropertyValue("--app-wallpaper-image");
  expect(canvas()).toBe("");
  await act(async () => view.root.render(element(true, 1n, true)));
  expect(canvas()).toContain(image.url);
  await act(async () => view.root.render(element(false, 2n, false)));
  expect(canvas()).toBe("");
  await act(async () => view.root.render(element(true, 2n, false, true)));
  expect(native.api.set).not.toHaveBeenCalled();
  await act(async () => view.root.render(element(true, 2n, false)));
  expect(canvas()).toBe("");
  expect(native.api.set.mock.calls).toEqual([[{ expectedRevision: 7, pluginMedia: null }]]);
  await act(async () => native.publish(settings(8)));
  expect(canvas()).toContain(image.url);
  expect(native.api.set).toHaveBeenCalledTimes(1);
});

function settings(revision: number, mode: JokoDesktopWallpaperSettings["mode"] = "custom", maskOpacity = 0.2, customImage: JokoDesktopWallpaperSettings["customImage"] = image): JokoDesktopWallpaperSettings {
  return { version: 1, revision, mode, maskOpacity, customImage };
}
function installNative(initial: JokoDesktopWallpaperSettings) {
  let current = initial;
  const listeners = new Set<(settings: JokoDesktopWallpaperSettings) => void>();
  const order: string[] = [];
  const api = {
    get: vi.fn<Api["get"]>(async () => { order.push("get"); return current; }),
    set: vi.fn<Api["set"]>(async ({ expectedRevision: _, ...patch }) => { current = { ...current, ...patch, revision: current.revision + 1 }; return current; }),
    playlist: vi.fn<Api["playlist"]>(),
    import: vi.fn<Api["import"]>(async () => { current = { ...current, revision: current.revision + 1, mode: "custom", customImage: image }; return { cancelled: false, settings: current }; }),
    remove: vi.fn<Api["remove"]>(async () => { current = { ...current, revision: current.revision + 1, mode: "none", customImage: null }; return current; }),
    reset: vi.fn<Api["reset"]>(async () => { current = { ...current, revision: current.revision + 1, mode: "none", maskOpacity: 0.2 }; return current; }),
    onChanged: vi.fn<Api["onChanged"]>((listener) => { order.push("subscribe"); listeners.add(listener); return () => listeners.delete(listener); })
  };
  Object.defineProperty(window, "jokoDesktop", { configurable: true, value: {
    capabilities: ["appearance.wallpaper", ...(initial.appIcon ? ["appearance.dockIcon"] : [])],
    platform: initial.appIcon ? "darwin" : "win32", wallpaper: api,
    applicationMenu: { configure: async () => undefined, onCommand: () => () => undefined },
    sessionWindows: { getOwner: async () => ({ profileId: "profile", sessionId: "task" }) },
    extensionWindows: { getOwner: async () => ({ extensionId: "extension_" + "b".repeat(32) }) }
  } });
  return { api, order, current: () => current, replace: (value: JokoDesktopWallpaperSettings) => { current = value; },
    publish: (value: JokoDesktopWallpaperSettings) => { current = value; for (const listener of listeners) listener(value); }, listenerCount: () => listeners.size };
}
function controller(): AppController {
  const profile = { id: "profile", deviceId: "device", serverId: "server", name: "Local", origin: "http://127.0.0.1" };
  const state = {
    ready: true, connectionState: "connected", profiles: [profile], activeProfile: profile,
    machineCaches: [], machinePresenceByProfile: {}, discoveredNodes: [], discoveryState: "idle",
    managedOrchestratorStatus: undefined,
    automaticConnectionAvailable: false, snapshot: { ...emptySnapshot(), revision: 1n, generation: 1n },
    route: { kind: "session" }, navigationRevision: 0, preferences: DEFAULT_UI_PREFERENCES,
    systemLocale: "en", effectiveLocale: "en", extensionNotifications: []
  } as ControllerState;
  return {
    state, navigate: vi.fn(), disconnect: vi.fn(), probeRuntimeActivity: vi.fn(async () => false),
    partnerGroupApi: vi.fn(() => undefined), listPartners: vi.fn(async () => []),
    setTheme: vi.fn(), setLocale: vi.fn(), setNavigationOpen: vi.fn(), setNavigationLayout: vi.fn(),
    getTaskHistoryMaintenanceSupport: vi.fn(async () => ({ supported: false })),
    readPendingExtensionUse: vi.fn(async () => undefined), changeWindowZoom: vi.fn(async () => 1)
  } as unknown as AppController;
}
async function render(element: React.ReactNode) {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host); roots.push(root);
  await act(async () => { root.render(element); });
  return { host, root };
}
async function click(host: HTMLElement, label: string) { await act(async () => button(host, label).click()); }
function wallpaper(host: HTMLElement) { return required(host.querySelector<HTMLElement>(".wallpaper-settings")); }
function button(host: HTMLElement, label: string) {
  return required([...host.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent === label));
}
function radio(host: HTMLElement, label: string) { return required([...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((candidate) => candidate.querySelector("strong")?.textContent === label)); }
function setRange(host: HTMLElement, value: string) {
  const input = required(host.querySelector<HTMLInputElement>('input[type="range"]'));
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}
function required<T>(value: T | null | undefined): T { if (value == null) throw new Error("Missing wallpaper control."); return value; }
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}
