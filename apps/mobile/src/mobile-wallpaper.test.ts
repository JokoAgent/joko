import { describe, expect, it, vi } from "vitest";
import {
  defaultWallpaperAppearance,
  MobileWallpaperStore,
  normalizeWallpaperAppearance,
  supportsAppWallpaper,
  wallpaperRaisedFill,
  wallpaperReadingFill,
  wallpaperScrimOpacity,
  wallpaperVisibility,
  type CustomWallpaper,
} from "./mobile-wallpaper";
import type { MobilePlainStorageDriver } from "./connection-storage";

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

describe("Mobile global wallpaper (iOS + Android) and WCAG contrast bounds", () => {
  it("enables global app wallpaper on both iOS and Android", () => {
    expect(supportsAppWallpaper("ios")).toBe(true);
    expect(supportsAppWallpaper("android")).toBe(true);
    expect(supportsAppWallpaper("web")).toBe(false);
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
      for (const visibility of [null, 0, 16, 22, 50, 80, 100] as const) {
        const appearance = { visibility, blur: 0 };
        const scrimOpacity = wallpaperScrimOpacity(appearance, theme.dark);
        const readingFill = wallpaperReadingFill(theme.surface, theme.dark, appearance);
        const raisedFill = wallpaperRaisedFill(theme.surface, theme.dark, appearance);
        const statusFill = wallpaperReadingFill(theme.background, theme.dark, appearance);

        for (const worstArtwork of ["#000000", "#ffffff"] as const) {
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
});
