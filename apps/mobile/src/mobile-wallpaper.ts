import { animatedWallpaperPresets } from "@joko/contracts";
import type { ImagePickerAsset } from "expo-image-picker";
import type { MobilePlainStorageDriver } from "./connection-storage";

export type CustomWallpaperFile = { id: string; width: number; height: number; video: "mp4" | "mov" | "m4v" | null };
export type CustomWallpaper = CustomWallpaperFile & { imageUri: string; videoUri: string | null };
export type WallpaperMode = "off" | "static" | "dynamic";
export type WallpaperAppearance = { readonly visibility: number | null; readonly blur: number };
export const defaultWallpaperAppearance: WallpaperAppearance = Object.freeze({ visibility: null, blur: 0 });
export type MobileWallpaperPreset = typeof animatedWallpaperPresets[number];
const isPreset = (value: unknown): value is MobileWallpaperPreset => animatedWallpaperPresets.some(name => name === value);
export type WallpaperChoice = {
  readonly preset?: MobileWallpaperPreset;
  readonly followApp?: true;
  readonly mode: WallpaperMode;
  readonly file?: CustomWallpaper;
  readonly appearance: WallpaperAppearance;
};
export interface MobileWallpaperSurfaces {
  readonly raisedSurface: string;
  readonly raisedBackground: string;
  readonly raisedBrand: string;
}
const off: WallpaperChoice = Object.freeze({ mode: "off", appearance: defaultWallpaperAppearance });
const followApp: WallpaperChoice = Object.freeze({ ...off, followApp: true });
const key = "joko.mobile.wallpaper.v1";

export function supportsAppWallpaper(platform: string): boolean {
  return platform === "ios" || platform === "android";
}

/** A saved 0% selection uses the plain theme, including its opaque reading surfaces. */
export function visibleAppWallpaper(choice: WallpaperChoice): CustomWallpaper | MobileWallpaperPreset | undefined {
  return choice.mode !== "off" && choice.appearance.visibility !== 0 ? choice.preset ?? choice.file : undefined;
}

export function normalizeWallpaperVisibility(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function normalizeWallpaperBlur(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(20, Math.round(value)));
}

export function normalizeWallpaperAppearance(value: unknown): WallpaperAppearance {
  if (!value || typeof value !== "object") return defaultWallpaperAppearance;
  const record = value as Record<string, unknown>;
  return Object.freeze({
    visibility: normalizeWallpaperVisibility(record.visibility),
    blur: normalizeWallpaperBlur(record.blur),
  });
}

export function wallpaperVisibility(visibility: number | null, dark: boolean): number {
  return visibility ?? (dark ? 16 : 22);
}

export function wallpaperScrimOpacity(appearance: WallpaperAppearance | undefined, dark: boolean): number {
  return 1 - wallpaperVisibility(appearance?.visibility ?? null, dark) / 100;
}

function textSurfaceFill(surface: string, visible: number, maxArtwork: number, minimumAlpha: number): string {
  const base = surface.slice(0, 7);
  const alpha = Math.max(minimumAlpha, visible > maxArtwork ? Math.ceil(255 * (1 - maxArtwork / visible)) : 0);
  return base + Math.min(255, Math.max(0, alpha)).toString(16).padStart(2, "0").toUpperCase();
}

/**
 * Bound the artwork contribution behind foreground text and status bars without dimming
 * the open wallpaper canvas, preserving WCAG AA readability at every visibility setting.
 */
export function wallpaperReadingFill(surface: string, dark: boolean, appearance?: WallpaperAppearance): string {
  // The light canvas is darker than the reading surface. At low visibility
  // even a black image under the scrim can pull muted text below 4.5:1.
  return textSurfaceFill(surface, wallpaperVisibility(appearance?.visibility ?? null, dark), 4, dark ? 0 : 0x80);
}

export function wallpaperRaisedFill(surface: string, dark: boolean, appearance?: WallpaperAppearance): string {
  return textSurfaceFill(surface, wallpaperVisibility(appearance?.visibility ?? null, dark), 1, dark ? 0xA3 : 0xB8);
}

export function wallpaperSurfaces(surface: string, background: string, brand: string, dark: boolean,
  appearance: WallpaperAppearance): MobileWallpaperSurfaces {
  return {
    raisedSurface: wallpaperRaisedFill(surface, dark, appearance),
    raisedBackground: wallpaperRaisedFill(background, dark, appearance),
    raisedBrand: wallpaperRaisedFill(brand, dark, appearance)
  };
}

type FileManager = Pick<typeof import("./mobile-wallpaper-files"),
  "restoreCustomWallpaper" | "prepareCustomWallpaper" | "discardCustomWallpaper" | "cleanUnusedCustomWallpapers">;

type WallpaperFiles = (() => Promise<FileManager>) & { preload?: () => void };

/** Loading native support is independent of accessing a picked asset or a saved wallpaper. */
export function lazyWallpaperFiles(load: () => Promise<FileManager> = () => import("./mobile-wallpaper-files")): WallpaperFiles {
  return lazyWallpaperModule(load);
}

export function lazyWallpaperPicker() {
  return lazyWallpaperModule(() => import("expo-image-picker"));
}

function lazyWallpaperModule<T>(load: () => Promise<T>) {
  let module: Promise<T> | undefined;
  const resolve = () => module ??= Promise.resolve().then(load).catch(error => {
    module = undefined;
    throw error;
  });
  return Object.assign(resolve, { preload() { void resolve().catch(() => undefined); } });
}

export class MobileWallpaperStore {
  #current: WallpaperChoice = off;
  #listeners = new Set<() => void>();
  #hydration?: Promise<void>;
  #writes = Promise.resolve();
  #pendingWrites = 0;

  constructor(private readonly storage: MobilePlainStorageDriver, readonly supported: boolean,
    private readonly files: WallpaperFiles = lazyWallpaperFiles(), readonly partner = false) {
    if (partner) this.#current = followApp;
  }

  #retired = false;
  async retire() {
    if (!this.partner) return;
    this.#retired = true;
    await this.#writes;
    await this.#hydration?.catch(() => undefined);
    this.#publish(followApp);
  }

  preloadForPicker(): void {
    if (this.supported) this.files.preload?.();
  }

  get snapshot(): WallpaperChoice { return this.#current; }
  get saving(): boolean { return this.#pendingWrites > 0; }
  subscribe = (listener: () => void) => { this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; };

  hydrate(): Promise<void> {
    if (!this.supported) return Promise.resolve();
    return this.#hydration ??= this.#read().catch(error => { this.#hydration = undefined; throw error; });
  }

  async #read() {
    const raw = await this.storage.getItem(key);
    if (!raw) return;
    let saved: { version?: unknown; followApp?: unknown; mode?: unknown; preset?: unknown; file?: Partial<CustomWallpaperFile> | null; appearance?: unknown };
    try { saved = JSON.parse(raw); } catch { return; }
    if (saved?.version !== 1 || (saved.mode !== "off" && saved.mode !== "dynamic" && saved.mode !== "static")) return;
    const appearance = normalizeWallpaperAppearance(saved.appearance);
    if (saved.preset !== undefined && !isPreset(saved.preset)) return;
    const file = saved.file ? await (await this.files()).restoreCustomWallpaper(saved.file) : null;
    if (this.partner && saved.followApp === true) {
      this.#publish(file ? { ...followApp, file } : followApp);
    } else if (file || saved.preset || this.partner && saved.mode === "off") {
      this.#publish({
        mode: saved.mode === "dynamic" && !saved.preset && !file?.videoUri ? "static" : saved.mode,
        ...(saved.preset && { preset: saved.preset }),
        ...(file && { file }),
        appearance,
      });
    }
  }

  #publish(value: WallpaperChoice) {
    this.#current = value;
    this.#notify();
  }

  #notify() {
    for (const listener of this.#listeners) listener();
  }

  #change(update: (previous: WallpaperChoice) => Promise<WallpaperChoice> | WallpaperChoice): Promise<void> {
    if (!this.supported) return Promise.resolve();
    const change = this.#writes.then(async () => {
      if (this.#retired) return;
      await this.hydrate();
      const previous = this.#current;
      const next = await update(previous);
      if (next === previous) return;
      try {
        if (next.file || next.preset || (this.partner && !next.followApp)) {
          const custom = next.file;
          await this.storage.setItem(key, JSON.stringify({
            version: 1,
            mode: next.mode,
            preset: next.preset,
            followApp: next.followApp,
            file: custom && { id: custom.id, width: custom.width, height: custom.height, video: custom.video },
            appearance: next.appearance,
          }));
        } else await this.storage.removeItem(key);
      } catch (error) {
        if (next.file && next.file.id !== previous.file?.id) await (await this.files()).discardCustomWallpaper(next.file.id).catch(() => undefined);
        throw error;
      }
      this.#publish(next);
      if (previous.file && previous.file.id !== next.file?.id) await (await this.files()).discardCustomWallpaper(previous.file.id).catch(() => undefined);
    }).finally(() => {
      if (--this.#pendingWrites === 0) this.#notify();
    });
    this.#writes = change.catch(() => undefined);
    // Saving can outlive Settings. Keep the controls for the previous file
    // unavailable until every queued write has settled, including failures.
    if (++this.#pendingWrites === 1) this.#notify();
    return change;
  }

  importAsset(asset: ImagePickerAsset) {
    return this.#change(async previous => {
      const files = await this.files();
      await files.cleanUnusedCustomWallpapers(previous.file?.id).catch(() => undefined);
      const file = await files.prepareCustomWallpaper(asset);
      return { file, mode: file.videoUri ? "dynamic" : "static", appearance: previous.appearance };
    });
  }

  selectPreset(preset: MobileWallpaperPreset) {
    if (!isPreset(preset)) return Promise.reject(new Error("Unknown wallpaper."));
    return this.#change(previous => previous.preset === preset && previous.mode !== "off" ? previous
      : { file: previous.file, appearance: previous.appearance, preset, mode: previous.mode === "dynamic" ? "dynamic" : "static" });
  }

  selectCustom() {
    return this.#change(previous => previous.file
      ? { file: previous.file, appearance: previous.appearance,
        mode: previous.mode === "dynamic" && previous.file.videoUri ? "dynamic" : "static" } : previous);
  }

  followApp() {
    return this.#change(previous => !this.partner || previous.followApp ? previous
      : previous.file ? { ...followApp, file: previous.file } : followApp);
  }

  select(mode: WallpaperMode) {
    return this.#change(previous => previous.followApp
      ? mode === "off" ? { ...off, file: previous.file } : previous
      : (previous.preset || previous.file) && mode !== previous.mode
      && (mode !== "dynamic" || previous.preset || previous.file?.videoUri) ? { ...previous, mode } : previous);
  }

  setAppearance(change: Partial<WallpaperAppearance>) {
    return this.#change(previous => {
      if (this.partner || !previous.file && !previous.preset) return previous;
      const nextAppearance = normalizeWallpaperAppearance({
        visibility: "visibility" in change ? change.visibility : previous.appearance.visibility,
        blur: "blur" in change ? change.blur : previous.appearance.blur,
      });
      if (nextAppearance.visibility === previous.appearance.visibility && nextAppearance.blur === previous.appearance.blur) {
        return previous;
      }
      return { ...previous, appearance: nextAppearance };
    });
  }

  resetAppearance() {
    return this.setAppearance(defaultWallpaperAppearance);
  }

  remove() {
    return this.#change(previous => !previous.file ? previous : previous.preset
      ? { preset: previous.preset, mode: previous.mode, appearance: previous.appearance }
      : this.partner && (previous.mode !== "off" || previous.followApp) ? followApp : off);
  }
}
