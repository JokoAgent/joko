import { parsePluginWallpaperOwner, isWallpaperMode, isWallpaperPreset, parseWallpaperPlaylist, type WallpaperPlaylistAction } from "@joko/contracts";
import { useMemo, useSyncExternalStore } from "react";

type WallpaperApi = NonNullable<JokoDesktopApi["wallpaper"]>;
type WallpaperPatch = Omit<JokoDesktopWallpaperSettingsChange, "expectedRevision">;
type OperationKind = "set" | "import" | "remove" | "reset" | "playlist";

export interface WallpaperSettingsState {
  readonly available: boolean;
  readonly loading: boolean;
  readonly busy: boolean;
  readonly operation?: OperationKind;
  readonly settings?: JokoDesktopWallpaperSettings;
  readonly error?: "load" | "save" | "dock";
}

interface PendingOperation {
  readonly kind: OperationKind;
  readonly patch?: WallpaperPatch;
  readonly action?: WallpaperPlaylistAction;
}

const UNAVAILABLE: WallpaperSettingsState = Object.freeze({ available: false, loading: false, busy: false });
const stores = new WeakMap<WallpaperApi, WallpaperSettingsStore>();

export function currentWallpaperApi(): WallpaperApi | undefined {
  const desktop = typeof window === "undefined" ? undefined : window.jokoDesktop;
  const api = desktop?.wallpaper;
  return Array.isArray(desktop?.capabilities) && desktop.capabilities.includes("appearance.wallpaper")
    && typeof api?.get === "function" && typeof api.set === "function"
    && typeof api.import === "function" && typeof api.remove === "function"
    && typeof api.reset === "function" && typeof api.onChanged === "function"
    ? api : undefined;
}

/** App and its Settings surface share one current native occurrence and write queue. */
class WallpaperSettingsStore {
  #state: WallpaperSettingsState = { available: true, loading: true, busy: false };
  #confirmed: JokoDesktopWallpaperSettings | undefined;
  #listeners = new Set<() => void>();
  #pending: PendingOperation[] = [];
  #tail: Promise<void> = Promise.resolve();
  #epoch = 0;
  #read = 0;
  #changed = 0;
  #unsubscribe: (() => void) | undefined;
  #active = false;

  constructor(readonly api: WallpaperApi, readonly owner: Window) {}

  snapshot = (): WallpaperSettingsState => this.#state;
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    if (this.#listeners.size === 1) {
      this.owner.addEventListener("pagehide", this.#hide);
      this.owner.addEventListener("pageshow", this.#show);
      this.#start();
    }
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size === 0) {
        this.owner.removeEventListener("pagehide", this.#hide);
        this.owner.removeEventListener("pageshow", this.#show);
        this.#retire();
      }
    };
  };
  #hide = (): void => this.#retire();
  #show = (): void => this.#start();

  #start(): void {
    if (this.#active || currentWallpaperApi() !== this.api) return;
    this.#active = true;
    const epoch = ++this.#epoch;
    this.#publish({ available: true, loading: true, busy: false });
    try {
      this.#unsubscribe = this.api.onChanged((value) => {
        if (!this.#current(epoch)) return;
        try {
          const settings = normalizeWallpaperSettings(value);
          this.#changed += 1;
          this.#accept(settings);
          this.#project();
        } catch {
          // Invalid notifications cannot replace the last confirmed projection.
        }
      });
      void this.reload();
    } catch {
      this.#publish({ available: true, loading: false, busy: false, error: "load" });
    }
  }

  #retire(): void {
    this.#active = false;
    this.#epoch += 1;
    this.#read += 1;
    this.#pending = [];
    this.#tail = Promise.resolve();
    this.#confirmed = undefined;
    try { this.#unsubscribe?.(); } catch { /* Retirement must still complete. */ }
    this.#unsubscribe = undefined;
    this.#publish({ available: true, loading: true, busy: false });
  }

  #current(epoch: number): boolean {
    return this.#active && this.#epoch === epoch && currentWallpaperApi() === this.api;
  }

  #accept(settings: JokoDesktopWallpaperSettings): void {
    if (this.#confirmed === undefined || settings.revision > this.#confirmed.revision) this.#confirmed = settings;
  }

  #publish(state: WallpaperSettingsState): void {
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }

  #project(error?: WallpaperSettingsState["error"]): void {
    let settings = this.#confirmed;
    for (const operation of this.#pending) {
      if (settings === undefined) break;
      if (operation.kind === "set") settings = { ...settings, ...operation.patch };
      else if (operation.kind === "reset") settings = { ...settings, mode: "none", maskOpacity: 0.2, visibility: null, blur: null, motion: "static" };
    }
    this.#publish({
      available: true, loading: settings === undefined, busy: this.#pending.length > 0,
      ...(this.#pending[0] === undefined ? {} : { operation: this.#pending[0].kind }),
      ...(settings === undefined ? {} : { settings }), ...(error === undefined ? {} : { error })
    });
  }

  reload = async (): Promise<void> => {
    const epoch = this.#epoch;
    if (!this.#current(epoch) || this.#pending.length > 0) return;
    const read = ++this.#read;
    const changed = this.#changed;
    this.#project();
    try {
      const settings = normalizeWallpaperSettings(await this.api.get());
      if (!this.#current(epoch) || read !== this.#read || changed !== this.#changed) return;
      this.#accept(settings);
      this.#project();
    } catch {
      if (!this.#current(epoch) || read !== this.#read || changed !== this.#changed) return;
      this.#publish({ ...this.#state, loading: false, error: "load" });
    }
  };

  #enqueue(operation: PendingOperation): Promise<void> {
    const epoch = this.#epoch;
    if (!this.#current(epoch) || this.#confirmed === undefined) return Promise.resolve();
    if (operation.kind !== "set" && this.#pending.length > 0) return Promise.resolve();
    this.#read += 1;
    this.#pending.push(operation);
    this.#project();
    const work = async (): Promise<void> => {
      if (!this.#current(epoch) || !this.#pending.includes(operation) || this.#confirmed === undefined) return;
      let error: "save" | "dock" | undefined;
      const expectedRevision = this.#confirmed.revision;
      try {
        let result: JokoDesktopWallpaperSettings | undefined;
        if (operation.kind === "set") result = await this.api.set({ expectedRevision, ...operation.patch });
        else if (operation.kind === "reset") result = await this.api.reset(expectedRevision);
        else if (operation.kind === "remove") result = await this.api.remove(expectedRevision);
        else {
          const imported = operation.action
            ? await this.api.playlist!(expectedRevision, operation.action)
            : await this.api.import(expectedRevision);
          if (!isImportResult(imported)) throw new TypeError("Invalid wallpaper import result.");
          if (!imported.cancelled) result = imported.settings;
        }
        if (!this.#current(epoch)) return;
        if (result !== undefined) this.#accept(normalizeWallpaperSettings(result));
      } catch {
        if (!this.#current(epoch)) return;
        error = operation.patch?.appIcon !== undefined ? "dock" : "save";
        const changed = this.#changed;
        try {
          const settings = normalizeWallpaperSettings(await this.api.get());
          if (!this.#current(epoch)) return;
          if (changed === this.#changed) this.#accept(settings);
        } catch { /* Keep the last confirmed image when recovery also fails. */ }
      } finally {
        if (this.#current(epoch)) {
          this.#pending = this.#pending.filter((pending) => pending !== operation);
          this.#project(error);
        }
      }
    };
    this.#tail = this.#tail.then(work, work);
    return this.#tail;
  }

  setMode = (mode: JokoDesktopWallpaperSettings["mode"]): Promise<void> => {
    if (mode === "custom" && this.#confirmed?.customImage === null) return this.importImage();
    return this.#enqueue({ kind: "set", patch: { mode } });
  };
  setMaskOpacity = (value: number): Promise<void> => {
    if (!Number.isFinite(value)) return Promise.resolve();
    const maskOpacity = Math.round(Math.min(1, Math.max(0, value)) * 20) / 20;
    return this.#enqueue({ kind: "set", patch: { maskOpacity, ...(this.#state.settings?.visibility != null && { visibility: null }) } });
  };
  setVisibility = (visibility: number | null): Promise<void> => this.#enqueue({ kind: "set", patch: { visibility } });
  setBlur = (blur: number | null): Promise<void> => this.#enqueue({ kind: "set", patch: { blur } });
  changePlaylist = (action: WallpaperPlaylistAction): Promise<void> => this.#enqueue({ kind: "playlist", action });
  setAppIcon = (appIcon: NonNullable<JokoDesktopWallpaperSettings["appIcon"]>): Promise<void> =>
    this.#enqueue({ kind: "set", patch: { appIcon } });
  setMotion = (motion: "static" | "dynamic"): Promise<void> => this.#enqueue({ kind: "set", patch: { motion } });
  importImage = (): Promise<void> => this.#enqueue({ kind: "import" });
  removeImage = (): Promise<void> => this.#enqueue({ kind: "remove" });
  reset = (): Promise<void> => this.#enqueue({ kind: "reset" });
}

function isImportResult(value: unknown): value is JokoDesktopWallpaperImportResult {
  if (!record(value)) return false;
  return value["cancelled"] === true ? keys(value) === "cancelled"
    : value["cancelled"] === false && keys(value) === "cancelled,settings";
}

function wallpaperEffects(entry: Record<string, unknown>) {
  const { visibility, blur, motion, appIcon } = entry;
  if (Object.hasOwn(entry, "appIcon") && appIcon !== "default" && appIcon !== "night" && appIcon !== "mark"
    && appIcon !== "portrait") throw new TypeError("Invalid Dock icon.");
  if (Object.hasOwn(entry, "motion") && motion !== "static" && motion !== "dynamic") throw new TypeError("Wallpaper motion is invalid.");
  if (Object.hasOwn(entry, "visibility") && visibility !== null && (typeof visibility !== "number" || !Number.isFinite(visibility)
    || visibility < 0 || visibility > 1 || Math.abs(visibility * 100 - Math.round(visibility * 100)) > 1e-7)) {
    throw new TypeError("Wallpaper visibility is invalid.");
  }
  if (Object.hasOwn(entry, "blur") && blur !== null && (typeof blur !== "number" || !Number.isInteger(blur) || blur < 0 || blur > 20)) {
    throw new TypeError("Wallpaper blur is invalid.");
  }
  return {
    ...(Object.hasOwn(entry, "appIcon") && { appIcon: appIcon as NonNullable<JokoDesktopWallpaperSettings["appIcon"]> }),
    ...(Object.hasOwn(entry, "motion") && { motion: motion as "static" | "dynamic" }),
    ...(Object.hasOwn(entry, "visibility") && { visibility: visibility as number | null }),
    ...(Object.hasOwn(entry, "blur") && { blur: blur as number | null })
  };
}

export function normalizeWallpaperSettings(value: unknown): JokoDesktopWallpaperSettings {
  if (!record(value) || Object.keys(value).filter(key => key !== "visibility" && key !== "blur" && key !== "motion" && key !== "appIcon" && key !== "playlist" && key !== "plugin").sort().join(",") !== "customImage,maskOpacity,mode,revision,version"
    || value["version"] !== 1 || !Number.isSafeInteger(value["revision"]) || (value["revision"] as number) < 1
    || !isWallpaperMode(value["mode"])
    || typeof value["maskOpacity"] !== "number" || !Number.isFinite(value["maskOpacity"])
    || value["maskOpacity"] < 0 || value["maskOpacity"] > 1
    || Math.abs(value["maskOpacity"] * 20 - Math.round(value["maskOpacity"] * 20)) > 1e-7) {
    throw new TypeError("Invalid wallpaper settings.");
  }
  const image = value["customImage"];
  if (image !== null && (!record(image) || keys(image) !== (image["video"] === true ? "height,id,url,video,width" : "height,id,url,width")
    || typeof image["id"] !== "string" || !/^[a-f0-9]{64}$/u.test(image["id"])
    || image["url"] !== (image["video"] === true ? `joko-wallpaper://video/${image["id"]}.mp4` : `joko-wallpaper://image/${image["id"]}.webp`)
    || !Number.isSafeInteger(image["width"]) || !Number.isSafeInteger(image["height"])
    || (image["width"] as number) < 1 || (image["width"] as number) > (image["video"] ? 8192 : 3840)
    || (image["height"] as number) < 1 || (image["height"] as number) > (image["video"] ? 8192 : 3840))) {
    throw new TypeError("Invalid wallpaper image.");
  }
  if (Object.hasOwn(value, "plugin") && value["mode"] !== "custom") throw new TypeError("Invalid plugin wallpaper.");
  if (value["mode"] === "custom" && image === null) throw new TypeError("Missing wallpaper image.");
  return {
    version: 1, revision: value["revision"] as number, mode: value["mode"], maskOpacity: value["maskOpacity"],
    ...wallpaperEffects(value),
    ...(Object.hasOwn(value, "plugin") && { plugin: parsePluginWallpaperOwner(value["plugin"]) }),
    ...(Object.hasOwn(value, "playlist") && { playlist: parseWallpaperPlaylist(value["playlist"]) }),
    customImage: image === null ? null : {
      ...(image["video"] === true && { video: true as const }), id: image["id"] as string, url: image["url"] as string,
      width: image["width"] as number, height: image["height"] as number
    }
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function keys(value: Record<string, unknown>): string { return Object.keys(value).sort().join(","); }
const noSubscribe = (): (() => void) => () => undefined;
const unavailableSnapshot = (): WallpaperSettingsState => UNAVAILABLE;
const noOperation = (): Promise<void> => Promise.resolve();

export function useWallpaperSettings() {
  const api = currentWallpaperApi();
  const store = useMemo(() => {
    if (api === undefined) return undefined;
    let existing = stores.get(api);
    if (existing === undefined) { existing = new WallpaperSettingsStore(api, window); stores.set(api, existing); }
    return existing;
  }, [api]);
  const state = useSyncExternalStore(store?.subscribe ?? noSubscribe, store?.snapshot ?? unavailableSnapshot, unavailableSnapshot);
  return {
    changePlaylist: typeof api?.playlist === "function" ? store?.changePlaylist : undefined,
    state, reload: store?.reload ?? noOperation, setMode: store?.setMode ?? noOperation,
    setMaskOpacity: store?.setMaskOpacity ?? noOperation, importImage: store?.importImage ?? noOperation,
    setVisibility: store?.setVisibility ?? noOperation, setBlur: store?.setBlur ?? noOperation,
    setMotion: store?.setMotion ?? noOperation, setAppIcon: store?.setAppIcon ?? noOperation,
    removeImage: store?.removeImage ?? noOperation, reset: store?.reset ?? noOperation
  };
}

// Keep the original veil curve through 60%. Above that point the remaining
// range reaches a fully opaque background in both themes.
export function wallpaperVeil(mask: number, dark: boolean): number {
  const base = dark ? 65 : 55;
  return mask <= 0.6 ? base + mask * 40 : base + 24 + (mask - 0.6) * (76 - base) / 0.4;
}

export function currentWallpaper(settings?: JokoDesktopWallpaperSettings):
  | { readonly id: string; readonly video?: true; readonly url: string; readonly preset?: never }
  | { readonly id: string; readonly preset: import("@joko/contracts").WallpaperPreset; readonly video?: never }
  | undefined {
  const list = settings?.playlist;
  const entry = list?.current && list.entries.find(item => item.key === list.current);
  const selection = entry ? entry.key : settings?.mode;
  if (isWallpaperPreset(selection)) return { id: selection, preset: selection };
  if (!entry) {
    if (settings?.mode !== "custom") return;
    if (settings.plugin?.posterId && settings.customImage?.video && settings.motion !== "dynamic") {
      const id = settings.plugin.posterId;
      return { id, url: `joko-wallpaper://image/${id}.webp` };
    }
    return settings.customImage ?? undefined;
  }
  return { id: entry.key, video: entry.video,
    url: entry.video ? `joko-wallpaper://video/${entry.key}.mp4` : `joko-wallpaper://image/${entry.key}.webp` };
}

export function wallpaperStyle(settings: JokoDesktopWallpaperSettings) {
  return {
    "--app-wallpaper-mask-veil": `${wallpaperVeil(settings.maskOpacity, false) - 55}%`,
    "--app-wallpaper-dark-veil": `${wallpaperVeil(settings.maskOpacity, true)}%`,
    ...(settings.visibility != null && { "--app-wallpaper-veil": `${100 - Math.round(settings.visibility * 100)}%` }),
    ...(settings.blur && { "--app-wallpaper-filter": `blur(${settings.blur}px)` })
  };
}
