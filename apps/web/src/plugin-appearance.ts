import {
  EXTENSION_APPEARANCE_FIELDS, isWallpaperMode, rendererValue, type ExtensionAppearanceField,
  type RendererAppearance, type RendererSnapshot
} from "@joko/contracts";
import {
  isReading, isTextFont, isAppearanceResourceReference, pluginFontFamily, sameAppearanceSource, withoutPluginFonts,
  type AppearanceTypography, type FontRole, type PluginAppearanceSource, type PluginFontFiles
} from "./appearance-typography.js";
import { pluginWallpaperSource } from "./plugin-wallpaper.js";
import type { ExtensionMainViewSurfaceView } from "./model.js";
import type { LocalState, UiPreferences } from "./local-state.js";
import { currentWallpaperApi, normalizeWallpaperSettings } from "./wallpaper-settings.js";

type AppearanceOwner = Pick<LocalState, "readPluginAppearance" | "commitRendererSettings">;
export type PluginAppearanceRequest = (surface: ExtensionMainViewSurfaceView, command: unknown,
  authorize: () => Promise<boolean>, current: () => boolean, signal: AbortSignal) => Promise<unknown>;

interface AppearanceResources {
  source: PluginAppearanceSource;
  read(field: FontRole | "wallpaper", reference: string): Promise<{ bytes: ArrayBuffer; sha256: string; mediaType: string }>;
}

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

function snapshot(state: RendererSnapshot, typography: AppearanceTypography, fields: readonly ExtensionAppearanceField[], wallpaper?: JokoDesktopWallpaperSettings, source?: PluginAppearanceSource) {
  const values: Record<string, unknown> = {};
  if (!("uiFamily" in state.value)) throw new Error("Missing appearance preferences.");
  for (const field of fields) {
    if (field === "wallpaper") {
      if (wallpaper) values.wallpaper = { mode: wallpaper.mode, visibility: wallpaper.visibility ?? null,
        blur: wallpaper.blur ?? null, motion: wallpaper.motion ?? "static", maskOpacity: wallpaper.maskOpacity };
    } else if (field === "reading") {
      if (typography.reading) values.reading = typography.reading;
    } else {
      const font = typography.fonts?.[field];
      const reference = font && sameAppearanceSource(font, source) ? font.reference : undefined;
      if (field === "bodyFont") {
        if (reference) {
          const { family: _family, ...traits } = typography.bodyFont ?? {};
          values.bodyFont = { ...traits, resource: reference };
        } else if (typography.bodyFont) values.bodyFont = typography.bodyFont;
      } else {
        const [family, size] = fontKeys[field];
        values[field] = { ...(reference ? { resource: reference } : { family: state.value[family] }),
          size: state.value[size], ...typography[field] };
      }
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
  let typography = { ...original };
  const resources = new Map<FontRole, string>();
  let wallpaper: WallpaperPatch | undefined;
  let media: { reference: string; poster?: string } | undefined;
  if ("reset" in command) {
    if ("patch" in command || !Array.isArray(reset) || !reset.length || new Set(reset).size !== reset.length) return invalid;
    for (const name of reset) {
      const field = fields.find(value => value === name);
      if (!field) return failure("FIELD_NOT_DECLARED");
      if (field === "wallpaper") { wallpaper = wallpaperDefaults; continue; }
      delete typography[field];
      if (field !== "reading") typography = withoutPluginFonts(typography, [field]);
      if (field === "bodyFont" || field === "reading") continue;
      const [family, size] = fontKeys[field];
      next[family] = defaults[family];
      next[size] = defaults[size];
    }
  } else {
    if (!record(patch) || !Object.keys(patch).length) return invalid;
    for (const [name, input] of Object.entries(patch)) {
      let value = input;
      const field = fields.find(value => value === name);
      if (!field) return failure("FIELD_NOT_DECLARED");
      if (field === "wallpaper") {
        if (!record(value) || !Object.keys(value).length) return invalid;
        if (!before) return unavailable;
        if ("resource" in value) {
          const { resource, fallbackResource, ...effects } = value;
          if (!isAppearanceResourceReference(resource) || "mode" in effects
            || "fallbackResource" in value && !isAppearanceResourceReference(fallbackResource)) return invalid;
          media = { reference: resource, ...(typeof fallbackResource === "string" && { poster: fallbackResource }) };
          wallpaper = wallpaperPatch(effects, before, base);
        } else wallpaper = wallpaperPatch(value, before, base);
        if (!wallpaper) return invalid;
        continue;
      }
      if (field === "reading") {
        if (!isReading(value)) return invalid;
        typography.reading = { ...typography.reading, ...value };
        continue;
      }
      if (record(value) && "resource" in value) {
        const { resource, ...traits } = value;
        if ("family" in traits || !isAppearanceResourceReference(resource)) return invalid;
        resources.set(field, resource);
        if (!Object.keys(traits).length) continue;
        value = traits;
      }
      if (!isTextFont(field, value)) return invalid;
      if (value.family !== undefined) typography = withoutPluginFonts(typography, [field]);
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
  return { ok: true as const, next, typography, wallpaper, resources, media };
}

/** The installed view can only affect the approved preferences of its host.
 * No application paths, other preference groups or credentials cross the frame. */
export async function executePluginAppearance(local: AppearanceOwner, publish: (value: UiPreferences) => void,
  granted: readonly string[], command: unknown, authorize: () => Promise<boolean>, current: () => boolean, managed = false,
  assets?: AppearanceResources) {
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
    const initial = snapshot(before, typography, fields, previous, assets?.source);
    if (command.ifRevision !== undefined && initial.revision !== command.ifRevision) return failure("APPEARANCE_CHANGED");
    if (!("patch" in command || "reset" in command)) return { ok: true, result: initial };
    if (!("uiFamily" in before.value) || !("uiFamily" in before.defaults)) return unavailable;
    const change = edit(before.value, before.defaults, typography, fields, command, previous);
    if (!change.ok) return change;
    const files: PluginFontFiles = {};
    if (change.resources.size || change.media) {
      if (!assets) return unavailable;
      try {
        for (const [role, reference] of change.resources) {
          const { bytes, sha256 } = await assets.read(role, reference);
          check();
          const font = { ...assets.source, reference, sha256 };
          await new FontFace(pluginFontFamily(font), bytes).load();
          check();
          files[role] = bytes;
          change.typography.fonts = { ...change.typography.fonts, [role]: font };
        }
        if (change.media && change.wallpaper) {
          const { reference, poster } = change.media;
          const primary = await assets.read("wallpaper", reference);
          check();
          const still = poster === reference ? primary : poster && await assets.read("wallpaper", poster);
          check();
          if (still && !still.mediaType.startsWith("image/")) return failure("RESOURCE_TYPE");
          change.wallpaper = { ...change.wallpaper, mode: "custom", pluginMedia: {
            source: pluginWallpaperSource(assets.source), bytes: new Uint8Array(primary.bytes),
            ...(still && { poster: new Uint8Array(still.bytes) })
          } };
        }
      } catch { return failure("RESOURCE_UNAVAILABLE"); }
      if (!await authorize()) return unavailable;
      check();
    }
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
      const settings = await local.commitRendererSettings({ section: "appearance", expected: before, check }, change.next, change.typography, files);
      publish(settings);
    }
    const after = await local.readPluginAppearance(check);
    check();
    return { ok: true, result: { ...snapshot(after.snapshot, after.typography, fields, wallpaper, assets?.source), application: { status: "saved" } } };
  } catch {
    return attemptedNativeWrite ? failure("OUTCOME_UNKNOWN") : unavailable;
  }
}
