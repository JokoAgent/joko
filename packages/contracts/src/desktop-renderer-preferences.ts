import { isDesktopAppearanceStoreId } from "./desktop-appearance.js";
import { create } from "@bufbuild/protobuf";
import { SetupAppShortcutsSchema, SetupRendererPreferences_FollowUp as FollowUp, SetupRendererPreferences_Locale as Locale,
  SetupRendererPreferences_SendShortcut as SendShortcut, SetupRendererPreferences_WebLink as WebLink,
  ThemePreference as Theme, type SetupRendererPreferences } from "./gen/joko/v1/settings_pb.js";

const choices = {
  theme: { system: Theme.SYSTEM, light: Theme.LIGHT, dark: Theme.DARK },
  locale: { system: Locale.SYSTEM, en: Locale.EN, "zh-CN": Locale.ZH_CN },
  composerSendShortcut: { enter: SendShortcut.ENTER, smart: SendShortcut.SMART, "modifier-enter": SendShortcut.MODIFIER_ENTER },
  composerFollowUpBehavior: { queue: FollowUp.QUEUE, steer: FollowUp.STEER },
  webLinkOpenPreference: { sidebar: WebLink.SIDEBAR, external: WebLink.EXTERNAL }
} as const;
export const rendererPreferenceFields = ["theme", "locale", "sessionNotificationsEnabled", "streamFadeEnabled", "messageNavRailEnabled",
  "composerSendShortcut", "composerFollowUpBehavior", "webLinkOpenPreference"] as const;
export type RendererPreferenceField = (typeof rendererPreferenceFields)[number];
export interface RendererAppShortcuts {
  readonly platform: "darwin" | "win32" | "linux";
  readonly entries: readonly { readonly action: string; readonly combo: null | {
    readonly code: string; readonly key?: string; readonly meta: boolean; readonly ctrl: boolean; readonly alt: boolean; readonly shift: boolean;
  } }[];
}
export type RendererPreferenceValues = { [K in RendererPreferenceField]?: K extends keyof typeof choices ? keyof (typeof choices)[K] : boolean }
  & { appShortcuts?: RendererAppShortcuts };

export function rendererPreferenceCount(values: RendererPreferenceValues) {
  return rendererPreferenceFields.filter(key => values[key] !== undefined).length + (values.appShortcuts?.entries.length ?? 0);
}

function record(value: unknown, fields: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(key => fields.includes(key));
}

function validShortcuts(value: unknown): value is RendererAppShortcuts {
  if (!record(value, ["platform", "entries"]) || typeof value.platform !== "string" || !["darwin", "win32", "linux"].includes(value.platform)
    || !Array.isArray(value.entries) || value.entries.length > 1024) return false;
  const seen = new Set<string>();
  for (const entry of value.entries) {
    if (!record(entry, ["action", "combo"]) || typeof entry.action !== "string" || !/^[a-zA-Z][a-zA-Z0-9._:-]{0,159}$/u.test(entry.action)
      || Object.hasOwn(Object.prototype, entry.action) || seen.has(entry.action)) return false;
    seen.add(entry.action);
    const combo = entry.combo;
    if (combo === null) continue;
    if (!record(combo, ["code", "key", "meta", "ctrl", "alt", "shift"]) || typeof combo.code !== "string"
      || !/^[a-zA-Z][a-zA-Z0-9]{0,63}$/u.test(combo.code)
      || combo.key !== undefined && (typeof combo.key !== "string" || combo.key.length > 64 || /\p{Cc}/u.test(combo.key))
      || ["meta", "ctrl", "alt", "shift"].some(key => typeof combo[key] !== "boolean")) return false;
  }
  return true;
}

export function readRendererPreferenceValues(raw: unknown): RendererPreferenceValues {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new TypeError("Invalid application preferences.");
  for (const [field, value] of Object.entries(raw)) {
    if (field === "appShortcuts" && validShortcuts(value)) continue;
    if (!rendererPreferenceFields.includes(field as RendererPreferenceField) || (Object.hasOwn(choices, field)
      ? typeof value !== "string" || !Object.hasOwn(choices[field as keyof typeof choices], value)
      : typeof value !== "boolean")) throw new TypeError("Unsupported application preference.");
  }
  return { ...raw };
}

export function encodeRendererPreferences(values: RendererPreferenceValues): Partial<SetupRendererPreferences> {
  const { appShortcuts, ...fields } = readRendererPreferenceValues(values);
  const result: Partial<SetupRendererPreferences> = Object.fromEntries(Object.entries(fields).map(([field, value]) => {
    const options: Readonly<Record<string, number>> | undefined = choices[field as keyof typeof choices];
    return [field, options ? options[String(value)] : value];
  }));
  if (appShortcuts) result.appShortcuts = create(SetupAppShortcutsSchema, {
    platform: appShortcuts.platform, entries: appShortcuts.entries.map(({ action, combo }) => ({
      action, override: combo === null ? { case: "disabled" as const, value: true } : { case: "combo" as const, value: combo }
    }))
  });
  return result;
}

export function decodeRendererPreferences(setting: SetupRendererPreferences, requireSelection = false): RendererPreferenceValues {
  if (!isDesktopAppearanceStoreId(setting.clientStoreId)) throw new TypeError("Choose the original application database.");
  const entries = rendererPreferenceFields.filter(field => setting[field] !== undefined).map(field => {
    const value = setting[field], options = choices[field as keyof typeof choices];
    if (!options) return [field, value];
    const entry = Object.entries(options).find(([, wire]) => wire === value);
    if (!entry) throw new TypeError("Unknown application preference.");
    return [field, entry[0]];
  });
  const values = Object.fromEntries(entries);
  if (setting.appShortcuts) values.appShortcuts = {
    platform: setting.appShortcuts.platform,
    entries: setting.appShortcuts.entries.map(({ action, override }) => {
      if (override.case === "disabled" && override.value) return { action, combo: null };
      if (override.case !== "combo") throw new TypeError("Choose a shortcut or disable it.");
      const { code, key, meta, ctrl, alt, shift } = override.value;
      return { action, combo: { code, ...(key === undefined ? {} : { key }), meta, ctrl, alt, shift } };
    })
  };
  const result = readRendererPreferenceValues(values);
  if (requireSelection && (!rendererPreferenceCount(result) || result.appShortcuts?.entries.length === 0)) throw new TypeError("Choose at least one application preference.");
  return result;
}
