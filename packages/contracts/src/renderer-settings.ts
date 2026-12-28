import { create } from "@bufbuild/protobuf";
import { isWallpaperMode, isWallpaperPreset, type WallpaperPreset } from "./wallpaper-playlist.js";
import { desktopAppearanceFields, isDesktopAppearanceStoreId, isDesktopAppearanceValue } from "./desktop-appearance.js";
import { RendererSettingsSection, RendererSettingsStateSchema, RendererSettingsValueSchema,
  type RendererSettingsState, type RendererSettingsValue } from "./gen/joko/v1/renderer_settings_pb.js";

export type RendererSection = "appearance" | "preferences";
export interface RendererPreferences {
  theme: "system" | "light" | "dark";
  language: "system" | "en" | "zh-CN";
  notifications: boolean;
  sendShortcut: "enter" | "smart" | "modifier-enter";
  followUpBehavior: "queue" | "steer";
  webLinks: "external" | "sidebar";
  localLinks: "external" | "sidebar";
  streamFade: "on" | "off";
  messageNavigation: boolean;
  showIgnoredDirectories?: boolean;
  homeUsageDashboard?: boolean;
  worktreeModelNaming?: boolean;
}
export interface RendererWallpaper {
  wallpaperId: "none" | "custom" | WallpaperPreset;
  wallpaperPlaylistActive?: boolean;
  wallpaperOverlay: number;
  wallpaperVisibility: number | null;
  wallpaperBlur: number | null;
  wallpaperMotion?: "static" | "dynamic";
  appIcon?: "default" | "night" | "mark" | "portrait";
}
export const rendererWallpaperFields = ["wallpaperId", "wallpaperOverlay", "wallpaperVisibility", "wallpaperBlur", "wallpaperMotion", "appIcon", "wallpaperPlaylistActive"] as const;
export interface RendererAppearance extends Partial<RendererWallpaper> {
  uiFamily: string;
  codeFamily: string;
  terminalFamily: string;
  uiSize: number;
  codeSize: number;
  terminalSize: number | null;
  windowZoom: number;
}
export type RendererValue = RendererAppearance | RendererPreferences;
export interface RendererSnapshot {
  readonly revision: string;
  readonly wallpaperRevision?: number;
  readonly value: RendererValue;
  readonly defaults: RendererValue;
}

const invalid = () => new TypeError("Invalid application setting.");
const preferences = {
  theme: ["system", "light", "dark"], language: ["system", "en", "zh-CN"], notifications: [true, false],
  sendShortcut: ["enter", "smart", "modifier-enter"], followUpBehavior: ["queue", "steer"], webLinks: ["external", "sidebar"],
  localLinks: ["external", "sidebar"], streamFade: ["on", "off"], messageNavigation: [true, false],
  showIgnoredDirectories: [true, false], homeUsageDashboard: [true, false], worktreeModelNaming: [true, false]
} satisfies Record<keyof RendererPreferences, readonly unknown[]>;

function preferenceFields(raw: Record<string, unknown>, wire = false) {
  return Object.keys(preferences).filter(key => !["showIgnoredDirectories", "homeUsageDashboard", "worktreeModelNaming"].includes(key)
    || (wire ? raw[key] !== undefined : Object.hasOwn(raw, key)));
}

export function rendererSectionWire(section: RendererSection) {
  return section === "preferences" ? RendererSettingsSection.PREFERENCES : RendererSettingsSection.APPEARANCE;
}
export function rendererSectionName(section: RendererSettingsSection): RendererSection {
  if (section === RendererSettingsSection.PREFERENCES) return "preferences";
  if (section === RendererSettingsSection.APPEARANCE) return "appearance";
  throw invalid();
}

/** Accept only complete public fields. The same canonical order is used for
 * the approval shown to the user and its one-use check in the owning window. */
export function rendererValue(section: RendererSection, raw: unknown): RendererValue {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid();
  const values = raw as Record<string, unknown>, fields = section === "appearance"
    ? [...desktopAppearanceFields, ...(Object.hasOwn(values, "wallpaperId")
      ? rendererWallpaperFields.filter(key => !["wallpaperMotion", "appIcon", "wallpaperPlaylistActive"].includes(key) || Object.hasOwn(values, key)) : [])] : preferenceFields(values);
  if (Object.keys(values).length !== fields.length) throw invalid();
  const result = {};
  for (const key of fields) {
    if (!Object.hasOwn(values, key)) throw invalid();
    const value = values[key];
    if (section === "preferences") {
      const allowed: readonly unknown[] = preferences[key as keyof RendererPreferences];
      if (!allowed.includes(value)) throw invalid();
    } else if (key === "wallpaperId") {
      if (!isWallpaperMode(value) || isWallpaperPreset(value) && !Object.hasOwn(values, "wallpaperPlaylistActive")) throw invalid();
    } else if (key === "wallpaperPlaylistActive") {
      if (typeof value !== "boolean") throw invalid();
    } else if (key === "appIcon") {
      if (value !== "default" && value !== "night" && value !== "mark" && value !== "portrait") throw invalid();
    } else if (key === "wallpaperMotion") {
      if (value !== "static" && value !== "dynamic") throw invalid();
    } else if (key === "wallpaperBlur") {
      if (value !== null && (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 20)) throw invalid();
    } else if (key === "wallpaperVisibility" || key === "wallpaperOverlay") {
      const step = key === "wallpaperVisibility" ? 100 : 20;
      if (!(value === null && key === "wallpaperVisibility") && (typeof value !== "number" || !Number.isFinite(value)
        || value < 0 || value > 1 || Math.abs(value * step - Math.round(value * step)) > 1e-7)) throw invalid();
    } else if (key !== "terminalSize" || value !== null) {
      if (!isDesktopAppearanceValue(key as typeof desktopAppearanceFields[number], value)
        || typeof value === "string" && /[\p{C}\u2028\u2029<>@;{}]/u.test(value)) throw invalid();
    }
    Object.assign(result, { [key]: value });
  }
  return result as RendererValue;
}

export function rendererValueWire(section: RendererSection, values: RendererValue): RendererSettingsValue {
  const clean = rendererValue(section, values);
  if ("theme" in clean) return create(RendererSettingsValueSchema, { section: { case: "preferences", value: clean } });
  const { terminalSize, wallpaperId, wallpaperOverlay, wallpaperVisibility, wallpaperBlur, wallpaperMotion, wallpaperPlaylistActive, ...rest } = clean;
  return create(RendererSettingsValueSchema, { section: { case: "appearance",
    value: { ...rest, ...(terminalSize !== null && { terminalSize }),
      ...(wallpaperId && { wallpaper: { mode: wallpaperId, overlay: wallpaperOverlay,
        visibility: wallpaperVisibility ?? undefined, blur: wallpaperBlur ?? undefined, motion: wallpaperMotion, playlistActive: wallpaperPlaylistActive } }) } } });
}

export function rendererValueFromWire(section: RendererSection, input?: RendererSettingsValue): RendererValue {
  if (!input || input.section.case !== section) throw invalid();
  const raw = input.section.value as unknown as Record<string, unknown>;
  const fields = section === "appearance" ? desktopAppearanceFields : preferenceFields(raw, true);
  const wallpaper = input.section.case === "appearance" && input.section.value.wallpaper;
  return rendererValue(section, { ...Object.fromEntries(fields.map(field =>
    [field, field === "terminalSize" ? raw[field] ?? null : raw[field]])),
    ...(input.section.case === "appearance" && input.section.value.appIcon !== undefined && { appIcon: input.section.value.appIcon }),
    ...(wallpaper && {
      wallpaperId: wallpaper.mode, wallpaperOverlay: wallpaper.overlay,
      wallpaperVisibility: wallpaper.visibility ?? null, wallpaperBlur: wallpaper.blur ?? null,
      ...(wallpaper.motion !== undefined && { wallpaperMotion: wallpaper.motion }),
      ...(wallpaper.playlistActive !== undefined && { wallpaperPlaylistActive: wallpaper.playlistActive })
    }) });
}

export function rendererStateWire(section: RendererSection, snapshot: RendererSnapshot): RendererSettingsState {
  return create(RendererSettingsStateSchema, { revision: snapshot.revision,
    ...(snapshot.wallpaperRevision !== undefined && { wallpaperRevision: BigInt(snapshot.wallpaperRevision) }),
    current: rendererValueWire(section, snapshot.value), defaults: rendererValueWire(section, snapshot.defaults) });
}
export function rendererStateFromWire(section: RendererSection, input?: RendererSettingsState): RendererSnapshot {
  if (!input || input.revision !== "initial" && !isDesktopAppearanceStoreId(input.revision)) throw invalid();
  const value = rendererValueFromWire(section, input.current), defaults = rendererValueFromWire(section, input.defaults);
  if (Object.keys(value).some(key => !Object.hasOwn(defaults, key))
    || Object.keys(value).length !== Object.keys(defaults).length) throw invalid();
  const revision = input.wallpaperRevision;
  if (("wallpaperId" in value) !== (revision !== undefined)
    || revision !== undefined && (revision < 1n || revision > BigInt(Number.MAX_SAFE_INTEGER))) throw invalid();
  return { revision: input.revision, value, defaults, ...(revision !== undefined && { wallpaperRevision: Number(revision) }) };
}

export function rendererSettingsReview(section: RendererSection, current: RendererValue, requested: RendererValue, reset: boolean, zh: boolean,
  wallpaperRevision?: number) {
  const title = zh ? reset ? "恢复此窗口的外观默认值？" : "修改此窗口的设置？"
    : reset ? "Restore this window’s appearance defaults?" : "Change settings in this window?";
  const subject = "appIcon" in current ? zh ? "字体、缩放、本机壁纸与程序坞图标" : "Fonts, zoom, device wallpaper and Dock icon"
    : "wallpaperId" in current ? zh ? "字体、缩放与本机壁纸" : "Fonts, zoom and device wallpaper"
    : section === "appearance" ? zh ? "字体与缩放" : "Fonts and zoom" : zh ? "使用偏好" : "Application preferences";
  const summary = [subject, zh ? "仅更改这台设备的客户端设置。" : "This change applies to the app on this device.",
    ...(wallpaperRevision !== undefined ? ["wallpaperMotion" in current
      ? zh ? `本机壁纸版本 ${wallpaperRevision}，不会上传或删除壁纸文件。`
        : `Device wallpaper revision ${wallpaperRevision}. The wallpaper file stays on this device.`
      : zh ? `本机壁纸版本 ${wallpaperRevision}，不会上传或删除图片。`
        : `Device wallpaper revision ${wallpaperRevision}. The image stays on this device.`] : []),
    ...("wallpaperPlaylistActive" in current && current.wallpaperPlaylistActive
      && "wallpaperPlaylistActive" in requested && !requested.wallpaperPlaylistActive
      ? [zh ? "将停止轮播并显示所选壁纸，保留轮播列表。" : "This stops playback and keeps your wallpaper playlist."] : []),
    ...("worktreeModelNaming" in requested && requested.worktreeModelNaming
      && !("worktreeModelNaming" in current && current.worktreeModelNaming)
      ? [zh ? "新建工作树时，辅助文本模型将收到首条消息的前 2,000 个字符。生成的分支名会显示在 Git 中。"
        : "For new worktrees the auxiliary text model will receive up to 2,000 characters from the first message. The branch name is visible in Git."] : []),
    (zh ? "当前值 " : "Current ") + JSON.stringify(rendererValue(section, current)),
    (zh ? "新值 " : "Proposed ") + JSON.stringify(rendererValue(section, requested))].join("\n");
  return { title, summary };
}
