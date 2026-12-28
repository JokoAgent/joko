import {
  EXTENSION_APPEARANCE_FIELDS, isWallpaperMode, rendererValue, type ExtensionAppearanceField,
  type RendererAppearance, type RendererSnapshot
} from "@joko/contracts";
import { isReading, isTextFont, type AppearanceTypography } from "./appearance-typography.js";
import type { LocalState, UiPreferences } from "./local-state.js";
import { currentWallpaperApi, normalizeWallpaperSettings } from "./wallpaper-settings.js";

type AppearanceOwner = Pick<LocalState, "readPluginAppearance" | "commitRendererSettings">;
export type PluginAppearanceRequest = (fields: readonly string[], command: unknown,
  authorize: () => Promise<boolean>, current: () => boolean) => Promise<unknown>;

const failure = (errorCode: string) => ({ ok: false as const, errorCode });
const invalid = failure("INVALID_REQUEST");
const unavailable = failure("UNAVAILABLE");
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;

const fontKeys = {
  uiFont: ["uiFamily", "uiSize"],
  codeFont: ["codeFamily", "codeSize"]
} as const;
type WallpaperPatch = Omit<JokoDesktopWallpaperSettingsChange, "expectedRevision" | "appIcon">;
const wallpaperDefaults = { mode: "none", visibility: null, blur: null, motion: "static", maskOpacity: 0.2 } as const;

function snapshot(state: RendererSnapshot, typography: AppearanceTypography, fields: readonly ExtensionAppearanceField[], wallpaper?: JokoDesktopWallpaperSettings) {
  const values: Record<string, unknown> = {};
  if (!("uiFamily" in state.value)) throw new Error("Missing appearance preferences.");
  for (const field of fields) {
    if (field === "wallpaper") {
      if (wallpaper) values.wallpaper = { mode: wallpaper.mode, visibility: wallpaper.visibility ?? null,
        blur: wallpaper.blur ?? null, motion: wallpaper.motion ?? "static", maskOpacity: wallpaper.maskOpacity };
    } else if (field === "bodyFont" || field === "reading") {
      if (typography[field]) values[field] = typography[field];
    } else {
      const [family, size] = fontKeys[field];
      values[field] = { family: state.value[family], size: state.value[size], ...typography[field] };
    }
  }
  return { revision: wallpaper ? state.revision + "." + wallpaper.revision : state.revision, values };
}

function wallpaperPatch(raw: Record<string, unknown>, before: JokoDesktopWallpaperSettings, base: RendererAppearance): WallpaperPatch | undefined {
  if (Object.keys(raw).some(key => !Object.hasOwn(wallpaperDefaults, key))) return;
  if ("mode" in raw && (!isWallpaperMode(raw.mode) || raw.mode === "custom" && !before.customImage)) return;
  if (Object.values(raw).includes(undefined)) return;
  const patch = raw as WallpaperPatch;
  try {
    const next = { ...before, ...patch };
    // Use the ordinary renderer bounds and steps without passing paths or media to a plugin.
    rendererValue("appearance", {
      ...base,
      wallpaperId: next.mode, wallpaperVisibility: next.visibility ?? null, wallpaperBlur: next.blur ?? null,
      wallpaperOverlay: next.maskOpacity, wallpaperMotion: next.motion ?? "static", wallpaperPlaylistActive: false
    });
    if ("motion" in patch && patch.motion !== "static" && patch.motion !== "dynamic") return;
    return patch;
  } catch { return; }
}

function edit(base: RendererAppearance, defaults: RendererAppearance, original: AppearanceTypography,
  fields: readonly ExtensionAppearanceField[], command: Record<string, unknown>, before?: JokoDesktopWallpaperSettings) {
  const { patch, reset } = command;
  const next = { ...base };
  const typography = { ...original };
  let wallpaper: WallpaperPatch | undefined;
  if ("reset" in command) {
    if ("patch" in command || !Array.isArray(reset) || !reset.length || new Set(reset).size !== reset.length) return invalid;
    for (const name of reset) {
      const field = fields.find(value => value === name);
      if (!field) return failure("FIELD_NOT_DECLARED");
      if (field === "wallpaper") { wallpaper = wallpaperDefaults; continue; }
      delete typography[field];
      if (field === "bodyFont" || field === "reading") continue;
      const [family, size] = fontKeys[field];
      next[family] = defaults[family];
      next[size] = defaults[size];
    }
  } else {
    if (!record(patch) || !Object.keys(patch).length) return invalid;
    for (const [name, value] of Object.entries(patch)) {
      const field = fields.find(value => value === name);
      if (!field) return failure("FIELD_NOT_DECLARED");
      if (field === "wallpaper") {
        if (!record(value) || !Object.keys(value).length) return invalid;
        if (!before) return unavailable;
        wallpaper = wallpaperPatch(value, before, base);
        if (!wallpaper) return invalid;
        continue;
      }
      if (field === "reading") {
        if (!isReading(value)) return invalid;
        typography.reading = { ...typography.reading, ...value };
        continue;
      }
      if (!isTextFont(field, value)) return invalid;
      if (field === "bodyFont") {
        typography.bodyFont = { ...typography.bodyFont, ...value };
        continue;
      }
      const [family, size] = fontKeys[field];
      if (value.family !== undefined) next[family] = value.family;
      if (value.size !== undefined) next[size] = value.size;
      if (value.weight !== undefined || value.style !== undefined) {
        const traits = { ...typography[field] };
        if (value.weight !== undefined) traits.weight = value.weight;
        if (value.style !== undefined) traits.style = value.style;
        typography[field] = traits;
      }
    }
  }
  return { ok: true as const, next, typography, wallpaper };
}

/** The installed view can only affect the approved preferences of its host.
 * No application paths, other preference groups or credentials cross the frame. */
export async function executePluginAppearance(local: AppearanceOwner, publish: (value: UiPreferences) => void,
  granted: readonly string[], command: unknown, authorize: () => Promise<boolean>, current: () => boolean, managed = false) {
  const native = managed && granted.includes("wallpaper") ? currentWallpaperApi() : undefined;
  const fields = EXTENSION_APPEARANCE_FIELDS.filter(field => granted.includes(field) && (field !== "wallpaper" || native));
  if (!fields.length) return unavailable;
  if (!record(command) || Object.keys(command).some(key => !["patch", "reset", "ifRevision"].includes(key))
    || "ifRevision" in command && (typeof command.ifRevision !== "string" || !command.ifRevision || command.ifRevision.length > 128))
    return invalid;
  const check = () => {
    if (!current() || native && native !== currentWallpaperApi()) throw new Error("The approved view was retired.");
  };
  let attemptedNativeWrite = false;
  try {
    check();
    if (!await authorize()) return unavailable;
    const { snapshot: before, typography } = await local.readPluginAppearance(check);
    check();
    const previous = native && normalizeWallpaperSettings(await native.get());
    check();
    const initial = snapshot(before, typography, fields, previous);
    if (command.ifRevision !== undefined && initial.revision !== command.ifRevision) return failure("APPEARANCE_CHANGED");
    if (!("patch" in command || "reset" in command)) return { ok: true, result: initial };
    if (!("uiFamily" in before.value) || !("uiFamily" in before.defaults)) return unavailable;
    const change = edit(before.value, before.defaults, typography, fields, command, previous);
    if (!change.ok) return change;
    let wallpaper = previous;
    if (change.wallpaper) {
      if (!native || !previous) return unavailable;
      if ((await local.readPluginAppearance(check)).snapshot.revision !== before.revision) return failure("APPEARANCE_CHANGED");
      check();
      attemptedNativeWrite = true;
      wallpaper = normalizeWallpaperSettings(await native.set({ expectedRevision: previous.revision, ...change.wallpaper }));
      check();
      if (wallpaper.revision !== previous.revision + 1) return failure("OUTCOME_UNKNOWN");
    }
    if (JSON.stringify(change.next) !== JSON.stringify(before.value) || JSON.stringify(change.typography) !== JSON.stringify(typography)) {
      const settings = await local.commitRendererSettings({ section: "appearance", expected: before, check }, change.next, change.typography);
      publish(settings);
    }
    const after = await local.readPluginAppearance(check);
    check();
    return { ok: true, result: { ...snapshot(after.snapshot, after.typography, fields, wallpaper), application: { status: "saved" } } };
  } catch {
    return attemptedNativeWrite ? failure("OUTCOME_UNKNOWN") : unavailable;
  }
}
