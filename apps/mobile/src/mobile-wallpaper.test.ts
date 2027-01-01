// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import {
  defaultWallpaperAppearance,
  MobileWallpaperStore,
  normalizeWallpaperAppearance,
  supportsAppWallpaper,
  visibleAppWallpaper,
  wallpaperRaisedFill,
  wallpaperReadingFill,
  wallpaperScrimOpacity,
  wallpaperVisibility,
  type CustomWallpaper,
} from "./mobile-wallpaper";
import { MobilePartnerWallpapers, effectiveWallpaper } from "./mobile-partner-wallpaper";
import type { MobilePlainStorageDriver } from "./connection-storage";

vi.mock("react-native-svg", () => ({
  SvgXml: ({ xml }: { xml: string }) => createElement("svg", { "data-xml": xml })
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 44, bottom: 0, left: 0, right: 0 }),
}));
const motion = vi.hoisted(() => ({ platform: "ios", reduced: false, start: vi.fn(), stop: vi.fn() }));
vi.mock("expo-image", () => ({
  Image: ({ testID, source, blurRadius, allowDownscaling, accessible, contentFit, contentPosition, cachePolicy, transition }: import("expo-image").ImageProps) =>
    createElement("img", { "data-testid": testID, "data-expo": "yes", "data-blur": blurRadius,
      "data-source": JSON.stringify(source), "data-options": JSON.stringify({ allowDownscaling, accessible, contentFit, contentPosition, cachePolicy, transition }) }),
}));
vi.mock("./MobileDrawer", () => ({
  useReducedMotion: () => motion.reduced,
}));
vi.mock("./MobileWallpaperMotion", () => ({
  default: ({ uri }: { uri: string }) => createElement("video", { "data-testid": "wallpaper.motion", src: uri }),
}));
vi.mock("./MobileMarkdownMessage", () => ({
  MobileMarkdownMessage: ({ text, answerStateKey }: { text: string; answerStateKey?: string }) =>
    createElement("div", { "data-testid": "markdown", "data-answer-key": answerStateKey }, text),
}));
vi.mock("react-native", async () => {
  const React = await import("react");
  const flatten = (style: unknown): Record<string, unknown> => {
    const list = Array.isArray(style) ? style : [style];
    return Object.assign({}, ...list.filter(Boolean).map(item => (Array.isArray(item) ? flatten(item) : item)));
  };
  return {
    Platform: { get OS() { return motion.platform; } },
    Animated: {
      View: ({ children }: { children?: ReactNode }) => React.createElement("div", { "data-animated-layer": "yes" }, children),
      Value: class {
        interpolate() { return 0; }
      },
      timing: vi.fn(),
      sequence: vi.fn(),
      loop: () => motion,
    },
    StyleSheet: {
      absoluteFill: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
      create: <T,>(v: T) => v,
    },
    View: ({ testID, style, children }: { testID?: string; style?: unknown; children?: ReactNode }) => {
      const merged = flatten(style);
      return React.createElement("div", {
        ...(testID ? { "data-testid": testID } : {}),
        "data-bg": typeof merged.backgroundColor === "string" ? merged.backgroundColor : undefined,
        "data-opacity": merged.opacity,
        "data-filter": merged.filter ? JSON.stringify(merged.filter) : undefined,
      }, children);
    },
    Image: ({ testID, blurRadius, source }: { testID?: string; blurRadius?: number; source?: { uri?: string } }) =>
      React.createElement("img", {
        ...(testID ? { "data-testid": testID } : {}),
        src: source?.uri,
        "data-blur": blurRadius !== undefined ? String(blurRadius) : undefined,
      }),
    Text: ({ style, children }: { style?: unknown; children?: ReactNode }) => {
      const merged = flatten(style);
      return React.createElement("span", {
        "data-bg": typeof merged.backgroundColor === "string" ? merged.backgroundColor : undefined,
      }, children);
    },
    Pressable: ({ onPress, children }: { onPress?: () => void; children?: ReactNode }) =>
      React.createElement("button", { onClick: onPress }, children),
    FlatList: ({ data, renderItem }: { data: readonly unknown[]; renderItem: (info: { item: never; index: number }) => ReactNode }) =>
      React.createElement("div", {}, data.map((item, index) => React.createElement("div", { key: index }, renderItem({ item: item as never, index })))),
  };
});

import { MobileWallpaperBackdrop } from "./MobileWallpaperBackdrop";
import { MobilePartnerOfflineConversationScreen } from "./MobilePartnerOfflineConversation";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "");
  const n = parseInt(clean, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function channel(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.7152 * 0 + 0.0722 * channel(b);
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = luminance(fg);
  const l2 = luminance(bg);
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

function compositeColor(front: string, back: string, opacity: number): string {
  const under = hexToRgb(back);
  return "#" + hexToRgb(front)
    .map((v, i) => Math.round(v * opacity + under[i]! * (1 - opacity)).toString(16).padStart(2, "0"))
    .join("");
}

function compositeFill(fill: string, background: string): string {
  const alpha = fill.length === 9 ? parseInt(fill.slice(7), 16) / 255 : 1;
  return compositeColor(fill.slice(0, 7), background, alpha);
}

function memoryStorage(): MobilePlainStorageDriver {
  const map = new Map<string, string>();
  return {
    getAllKeys: async () => [...map.keys()],
    getItem: async k => map.get(k) ?? null,
    setItem: async (k, v) => { map.set(k, v); },
    removeItem: async k => { map.delete(k); },
  };
}

const sampleWallpaper: CustomWallpaper = {
  id: "11111111-1111-4111-8111-111111111111",
  width: 1080,
  height: 1920,
  video: "mp4",
  imageUri: "file:///wallpapers/1/poster.jpg",
  videoUri: "file:///wallpapers/1/loop.mp4",
};

describe("Paired partner backgrounds", () => {
  const owner = { serverId: "desktop-1", profileId: "paired-1", deviceId: "phone-1" };
  const id = "shared-id";
  const asset = { uri: "file:///picker.mov", width: 800, height: 600, type: "video" } as const;
  const files = () => ({
    restoreCustomWallpaper: vi.fn(async () => sampleWallpaper),
    prepareCustomWallpaper: vi.fn(async () => sampleWallpaper),
    discardCustomWallpaper: vi.fn(async () => undefined),
    cleanUnusedCustomWallpapers: vi.fn(async () => undefined),
    clear: vi.fn(async () => undefined),
  });

  it("distinguishes follow, explicit off, local still and motion across owner changes and cold starts", async () => {
    const storage = memoryStorage();
    const media = files();
    const load = vi.fn(async () => media);
    const app = new MobileWallpaperStore(storage, true, load);
    await app.selectPreset("prism");
    const partners = new MobilePartnerWallpapers(storage, true, load);
    expect(new MobilePartnerWallpapers(storage, false, load).get(owner, id)).toBeUndefined();
    const first = partners.get(owner, id)!;
    expect(effectiveWallpaper(app.snapshot, first.snapshot)).toBe(app.snapshot);
    await first.select("off");
    const reopened = new MobilePartnerWallpapers(storage, true, load).get(owner, id)!;
    await reopened.hydrate();
    expect(visibleAppWallpaper(effectiveWallpaper(app.snapshot, reopened.snapshot))).toBeUndefined();
    await reopened.selectPreset("ember");
    await reopened.select("dynamic");
    expect(effectiveWallpaper(app.snapshot, reopened.snapshot)).toMatchObject({ mode: "dynamic", preset: "ember" });
    for (const other of [{ ...owner, profileId: "other" }, { ...owner, deviceId: "other" }, { ...owner, serverId: "other" }]) {
      const separate = partners.get(other, id)!;
      await separate.hydrate();
      expect(effectiveWallpaper(app.snapshot, separate.snapshot)).toBe(app.snapshot);
    }
    await reopened.followApp();
    expect(effectiveWallpaper(app.snapshot, reopened.snapshot)).toBe(app.snapshot);
    expect(effectiveWallpaper(app.snapshot)).toBe(app.snapshot);
    expect(await storage.getAllKeys!()).toEqual(["joko.mobile.wallpaper.v1"]);
    expect(load).not.toHaveBeenCalled();
  });

  it("keeps retained custom media private during follow and cleans only matching files after deletion or revocation", async () => {
    const storage = memoryStorage();
    const media = new Map<string, ReturnType<typeof files>>();
    const load = async (scope: string) => {
      if (!media.has(scope)) media.set(scope, files());
      return media.get(scope)!;
    };
    const partners = new MobilePartnerWallpapers(storage, true, load);
    const first = partners.get(owner, id)!;
    const second = partners.get(owner, "other")!;
    const third = partners.get({ ...owner, profileId: "second-profile" }, id)!;
    for (const store of [first, second, third]) await store.importAsset(asset);
    expect(media.size).toBe(3);
    const [one, two, three] = Array.from(media.values());
    await first.followApp();
    const afterRestart = new MobilePartnerWallpapers(storage, true, load);
    const again = afterRestart.get(owner, id)!;
    await again.hydrate();
    expect(again.snapshot).toMatchObject({ followApp: true, file: sampleWallpaper });
    await again.selectCustom();
    await again.select("dynamic");
    expect(visibleAppWallpaper(again.snapshot)).toEqual(sampleWallpaper);
    expect(one!.discardCustomWallpaper).not.toHaveBeenCalled();
    await afterRestart.clearPartner(owner, id);
    expect(one!.clear).toHaveBeenCalledOnce();
    expect(two!.clear).not.toHaveBeenCalled();
    await again.importAsset(asset);
    expect(await storage.getAllKeys!()).toHaveLength(2);
    await afterRestart.clearProfile(owner.profileId);
    expect(two!.clear).toHaveBeenCalledOnce();
    expect(three!.clear).not.toHaveBeenCalled();
    expect(await storage.getAllKeys!()).toHaveLength(1);
  });

  it("drains the pending import before clearing, and never revives a retired owner", async () => {
    const storage = memoryStorage();
    const service = files();
    let finish!: (file: CustomWallpaper) => void;
    service.prepareCustomWallpaper.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const partners = new MobilePartnerWallpapers(storage, true, async () => service);
    const partner = partners.get(owner, id)!;
    const change = partner.importAsset(asset);
    await vi.waitFor(() => expect(finish).toBeDefined());
    const retire = partners.clearProfile(owner.profileId);
    finish(sampleWallpaper);
    await Promise.all([change, retire]);
    await partner.selectPreset("ember");
    expect(partner.snapshot.followApp).toBe(true);
    expect(service.clear).toHaveBeenCalledOnce();
    expect(await storage.getAllKeys!()).toEqual([]);
  });

  it("serializes the 256-entry boundary without losing previous settings or leaving staged media", async () => {
    const storage = memoryStorage();
    const service = files();
    const partners = new MobilePartnerWallpapers(storage, true, async () => service);
    await Promise.all(Array.from({ length: 255 }, (_, index) => partners.get(owner, String(index))!.select("off")));
    const changes = await Promise.allSettled(["last", "over"].map(name => partners.get(owner, name)!.importAsset(asset)));
    expect(changes.map(item => item.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await storage.getAllKeys!()).toHaveLength(256);
    expect(service.discardCustomWallpaper).toHaveBeenCalledExactlyOnceWith(sampleWallpaper.id);
  });
});

describe("Mobile global wallpaper (iOS + Android) and WCAG contrast bounds", () => {
  it("enables global app wallpaper on both iOS and Android", () => {
    expect(supportsAppWallpaper("ios")).toBe(true);
    expect(supportsAppWallpaper("android")).toBe(true);
    expect(supportsAppWallpaper("web")).toBe(false);
  });

  it("uses the plain app theme at 0% without losing a saved static or dynamic wallpaper", () => {
    for (const mode of ["static", "dynamic"] as const) {
      const saved = { mode, file: sampleWallpaper, appearance: { visibility: 0, blur: 10 } };
      expect(visibleAppWallpaper(saved)).toBeUndefined();
      expect(saved.file).toBe(sampleWallpaper);
      expect(visibleAppWallpaper({ ...saved, appearance: { ...saved.appearance, visibility: 1 } })).toBe(sampleWallpaper);
      expect(visibleAppWallpaper({ ...saved, appearance: defaultWallpaperAppearance })).toBe(sampleWallpaper);
      expect(visibleAppWallpaper({ ...saved, mode: "off", appearance: defaultWallpaperAppearance })).toBeUndefined();
    }
  });

  it("keeps a custom video behind an offline scene through restart and retains the original visibility", async () => {
    const storage = memoryStorage();
    const files = {
      restoreCustomWallpaper: vi.fn(async () => sampleWallpaper),
      prepareCustomWallpaper: vi.fn(async () => sampleWallpaper),
      discardCustomWallpaper: vi.fn(async () => undefined),
      cleanUnusedCustomWallpapers: vi.fn(async () => undefined),
    };
    const store = new MobileWallpaperStore(storage, true, async () => files);
    await store.importAsset({ uri: sampleWallpaper.videoUri!, width: 1080, height: 1920 });
    await store.setAppearance({ visibility: 63, blur: 4 });
    await store.selectPreset("eclipse");
    expect(visibleAppWallpaper(store.snapshot)).toBe("eclipse");
    const reopened = new MobileWallpaperStore(storage, true, async () => files);
    await reopened.hydrate();
    expect(reopened.snapshot).toMatchObject({ preset: "eclipse", mode: "dynamic", appearance: { visibility: 63, blur: 4 } });
    await reopened.select("off");
    expect(visibleAppWallpaper(reopened.snapshot)).toBeUndefined();
    await reopened.selectCustom();
    expect(visibleAppWallpaper(reopened.snapshot)).toBe(sampleWallpaper);
    expect(files.discardCustomWallpaper).not.toHaveBeenCalled();
    await reopened.selectPreset("tide");
    await reopened.remove();
    expect(visibleAppWallpaper(reopened.snapshot)).toBe("tide");
    expect(files.discardCustomWallpaper).toHaveBeenCalledExactlyOnceWith(sampleWallpaper.id);
  });

  it("persists, clamps, hydrates, and resets visibility and blur appearance settings", async () => {
    const storage = memoryStorage();
    const files = {
      restoreCustomWallpaper: vi.fn(async () => sampleWallpaper),
      prepareCustomWallpaper: vi.fn(async () => sampleWallpaper),
      discardCustomWallpaper: vi.fn(async () => undefined),
      cleanUnusedCustomWallpapers: vi.fn(async () => undefined),
    };
    const store = new MobileWallpaperStore(storage, true, async () => files);
    await store.importAsset({ uri: "file:///src.mp4", type: "video", width: 1080, height: 1920 } as never);
    expect(store.snapshot.mode).toBe("dynamic");
    expect(store.snapshot.appearance).toEqual(defaultWallpaperAppearance);

    await store.setAppearance({ visibility: 140, blur: 42 });
    expect(store.snapshot.appearance).toEqual({ visibility: 100, blur: 20 });

    const reloaded = new MobileWallpaperStore(storage, true, async () => files);
    await reloaded.hydrate();
    expect(reloaded.snapshot.mode).toBe("dynamic");
    expect(reloaded.snapshot.appearance).toEqual({ visibility: 100, blur: 20 });

    await reloaded.resetAppearance();
    expect(reloaded.snapshot.appearance).toEqual(defaultWallpaperAppearance);
    expect(normalizeWallpaperAppearance({ visibility: -5, blur: -3 })).toEqual({ visibility: 0, blur: 0 });
  });

  it("preserves WCAG AA foreground text contrast across CWeb Light and Dark at every visibility level", () => {
    const themes = [
      { dark: false, background: "#f7f6f3", surface: "#ffffff", ink: "#242a2d", muted: "#637073" },
      { dark: true, background: "#15191d", surface: "#24292d", ink: "#f4f4f2", muted: "#adb6b7" },
    ] as const;

    for (const theme of themes) {
      for (const visibility of [null, ...Array.from({ length: 101 }, (_, index) => index)]) {
        const appearance = { visibility, blur: 0 };
        const scrimOpacity = wallpaperScrimOpacity(appearance, theme.dark);
        const readingFill = wallpaperReadingFill(theme.surface, theme.dark, appearance);
        const raisedFill = wallpaperRaisedFill(theme.surface, theme.dark, appearance);
        const statusFill = wallpaperReadingFill(theme.background, theme.dark, appearance);

        for (const worstArtwork of ["#000000", "#ffffff", "#ff00ff", "#00ff00"] as const) {
          const canvas = compositeColor(theme.background, worstArtwork, scrimOpacity);
          const readingBg = compositeFill(readingFill, canvas);
          const raisedBg = compositeFill(raisedFill, canvas);
          const statusBg = compositeFill(statusFill, canvas);

          expect(contrastRatio(theme.ink, readingBg)).toBeGreaterThanOrEqual(7);
          expect(contrastRatio(theme.muted, readingBg)).toBeGreaterThanOrEqual(4.5);
          expect(contrastRatio(theme.ink, raisedBg)).toBeGreaterThanOrEqual(7);
          expect(contrastRatio(theme.ink, statusBg)).toBeGreaterThanOrEqual(7);
        }
      }
      expect(wallpaperVisibility(null, theme.dark)).toBe(theme.dark ? 16 : 22);
    }
  });

  it("short-circuits wallpaper artwork decode when visibility is 0%", () => {
    expect(wallpaperScrimOpacity({ visibility: 0, blur: 10 }, false)).toBe(1);
    expect(wallpaperScrimOpacity({ visibility: 0, blur: 10 }, true)).toBe(1);
    // Non-zero visibility keeps partial wallpaper transparency while reading fill preserves AA/AAA contrast
    const reading100 = wallpaperReadingFill("#ffffff", false, { visibility: 100, blur: 0 });
    expect(contrastRatio("#242a2d", compositeFill(reading100, "#000000"))).toBeGreaterThanOrEqual(7);
  });

  it.each(["android", "ios"])("retires the native %s transform when restoring the same static preset", async platform => {
    const host = document.createElement("div");
    const root = createRoot(host);
    const render = (dynamic: boolean) => act(async () => {
      root.render(createElement(MobileWallpaperBackdrop, { file: "ember", dynamic, fill: "#15191d", dark: false,
        appearance: { visibility: 12, blur: 0 } }));
    });
    try {
      motion.platform = platform;
      await render(false);
      const artwork = host.querySelector("svg")!.getAttribute("data-xml");
      await render(true);
      const moving = host.querySelector("[data-animated-layer]")!;
      expect(moving.querySelector("svg")!.getAttribute("data-xml")).toBe(artwork);
      await render(false);
      expect(host.contains(moving)).toBe(false);
      expect(host.querySelector("[data-animated-layer]")).toBeNull();
      expect(host.querySelector("svg")!.getAttribute("data-xml")).toBe(artwork);
      await render(true);
      expect(host.querySelector("[data-animated-layer]")).not.toBe(moving);
      expect(motion.start).toHaveBeenCalledTimes(2);
      expect(motion.stop).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      motion.platform = "ios";
      motion.start.mockClear();
      motion.stop.mockClear();
    }
  });

  it("renders five different local scenes and stops motion for still, reduced and invisible backgrounds", async () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    const files = ["ember", "aurora", "tide", "eclipse", "prism"] as const;
    const render = (file: typeof files[number], dynamic: boolean, visibility = 60) => act(async () => {
      root.render(createElement(MobileWallpaperBackdrop, {
        file, dynamic, fill: "#15191d", dark: true, appearance: { visibility, blur: 4 },
      }));
    });
    try {
      const designs = new Set<string>();
      for (const file of files) {
        await render(file, false);
        const xml = host.querySelector("svg")!.getAttribute("data-xml")!;
        const doc = new DOMParser().parseFromString(xml, "image/svg+xml");
        expect(doc.documentElement.tagName).toBe("svg");
        expect(doc.querySelector("image, script, [href], parsererror")).toBeNull();
        designs.add(xml);
      }
      expect(designs.size).toBe(5);
      expect(host.querySelector('[data-testid="wallpaper.preset"]')?.getAttribute("data-filter")).toBe('[{"blur":4}]');
      expect(motion.start).not.toHaveBeenCalled();
      await render("tide", true);
      expect(motion.start).toHaveBeenCalledOnce();
      motion.reduced = true;
      await render("tide", true);
      expect(motion.stop).toHaveBeenCalledOnce();
      expect(host.querySelector("svg")).not.toBeNull();
      expect(host.querySelector("[data-animated-layer]")).toBeNull();
      motion.reduced = false;
      await render("tide", true);
      await render("tide", true, 0);
      expect(motion.stop).toHaveBeenCalledTimes(2);
      expect(host.querySelector("svg")).toBeNull();
    } finally {
      motion.reduced = false;
      await act(async () => root.unmount());
    }
  });

  it.each([false, true])("downscales Android stills and retains the original image as blur changes in dark mode %s", async dark => {
    const host = document.createElement("div");
    const root = createRoot(host);
    const fill = dark ? "#15191d" : "#ffffff";
    const render = (blur: number, dynamic = false, visibility = 60) => act(async () => {
      root.render(createElement(MobileWallpaperBackdrop, { file: sampleWallpaper, dynamic, fill, dark, appearance: { blur, visibility } }));
    });
    const image = () => host.querySelector('[data-testid="wallpaper.image"]');
    const tint = () => host.querySelector('[data-testid="wallpaper.staticBlurTint"]');
    motion.platform = "android";
    try {
      await render(0);
      const original = image();
      expect(original?.getAttribute("data-expo")).toBe("yes");
      expect(original?.getAttribute("data-source")).toBe(JSON.stringify({ uri: sampleWallpaper.imageUri }));
      expect(JSON.parse(original!.getAttribute("data-options")!)).toEqual({ allowDownscaling: true, accessible: false,
        contentFit: "cover", contentPosition: "center", cachePolicy: "memory", transition: 0 });
      expect(original?.hasAttribute("data-blur")).toBe(false);
      expect(tint()).toBeNull();
      for (const [level, radius, alpha] of [[1, 1, dark ? 8 : 9], [4, 5, dark ? 35 : 39], [10, 13, dark ? 87 : 99],
        [20, 25, dark ? 175 : 198], [42, 25, dark ? 175 : 198]] as const) {
        await render(level);
        expect(image()).toBe(original);
        expect(original?.getAttribute("data-blur")).toBe(String(radius));
        expect(JSON.parse(original!.getAttribute("data-options")!).cachePolicy).toBe("memory-disk");
        expect(tint()?.getAttribute("data-bg")).toBe(fill);
        expect(Number(tint()?.getAttribute("data-opacity"))).toBeCloseTo(alpha / 255, 7);
        expect(original?.nextElementSibling).toBe(tint());
        expect(tint()?.nextElementSibling?.getAttribute("data-testid")).toBe("wallpaper.scrim");
      }
      for (const invalid of [0, -1, Number.NaN]) {
        await render(invalid);
        expect(image()).toBe(original);
        expect(original?.hasAttribute("data-blur")).toBe(false);
        expect(tint()).toBeNull();
      }
      await render(20, true);
      expect(image()?.hasAttribute("data-expo")).toBe(false);
      expect(host.querySelector("video")).not.toBeNull();
      expect(tint()).toBeNull();
      motion.reduced = true;
      await render(20, true);
      expect(host.querySelector("video")).toBeNull();
      expect(image()?.getAttribute("data-expo")).toBe("yes");
      expect(image()?.getAttribute("data-blur")).toBe("25");
      await render(20, true, 0);
      expect(image()).toBeNull();
      expect(tint()).toBeNull();
      await render(0, false, 90);
      expect(image()).not.toBe(original);
      expect(image()?.getAttribute("data-source")).toBe(JSON.stringify({ uri: sampleWallpaper.imageUri }));
      expect(image()?.hasAttribute("data-blur")).toBe(false);
      expect(JSON.parse(image()!.getAttribute("data-options")!).cachePolicy).toBe("memory");
      expect(tint()).toBeNull();
    } finally {
      motion.platform = "ios";
      motion.reduced = false;
      await act(async () => root.unmount());
    }
  });

  it("applies blur treatment to both video and image wallpapers and keeps reading surface backing on secondary screens", async () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          createElement(MobileWallpaperBackdrop, {
            file: sampleWallpaper,
            dynamic: true,
            fill: "#15191d",
            dark: true,
            appearance: { visibility: 60, blur: 12 },
          }),
        );
      });
      const img = host.querySelector('[data-testid="wallpaper.image"]');
      const videoWrap = host.querySelector('[data-testid="wallpaper.video"]');
      expect(img?.getAttribute("data-blur")).toBe("12");
      expect(videoWrap?.getAttribute("data-filter")).toBe(JSON.stringify([{ blur: 12 }]));

      const readingSurface = wallpaperReadingFill("#24292d", true, { visibility: 80, blur: 6 });
      await act(async () => {
        root.render(
          createElement(MobilePartnerOfflineConversationScreen, {
            conversation: {
              sourceKey: "src-1",
              partnerId: "p-1",
              sessionId: "s-1",
              displayName: "Architect",
              savedAt: 1_700_000_000_000,
              events: [],
            } as never,
            colors: {
              canvas: "transparent",
              background: "#15191d",
              surface: readingSurface,
              ink: "#f4f4f2",
              muted: "#adb6b7",
              border: "#394246",
              accent: "#ff9800",
              negative: "#cc634e",
              brandBackground: "#302920",
            },
            locale: "en",
            onBack: () => undefined,
          }),
        );
      });
      const screen = host.querySelector('[data-testid="partnerOfflineConversation.screen"]');
      expect(screen?.getAttribute("data-bg")).toBe("transparent");
      const backedNodes = host.querySelectorAll(`[data-bg="${readingSurface}"]`);
      expect(backedNodes.length).toBeGreaterThanOrEqual(2);
    } finally {
      act(() => root.unmount());
    }
  });
});
