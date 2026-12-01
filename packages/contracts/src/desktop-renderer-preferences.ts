import { isDesktopAppearanceStoreId } from "./desktop-appearance.js";
import { SetupRendererPreferences_FollowUp as FollowUp, SetupRendererPreferences_Locale as Locale,
  SetupRendererPreferences_SendShortcut as SendShortcut, SetupRendererPreferences_WebLink as WebLink,
  ThemePreference as Theme, type SetupRendererPreferences } from "./gen/joko/v1/settings_pb.js";

const choices = {
  theme: { system: Theme.SYSTEM, light: Theme.LIGHT, dark: Theme.DARK },
  locale: { system: Locale.SYSTEM, en: Locale.EN, "zh-CN": Locale.ZH_CN },
  composerSendShortcut: { enter: SendShortcut.ENTER, "modifier-enter": SendShortcut.MODIFIER_ENTER },
  composerFollowUpBehavior: { queue: FollowUp.QUEUE, steer: FollowUp.STEER },
  webLinkOpenPreference: { sidebar: WebLink.SIDEBAR, external: WebLink.EXTERNAL }
} as const;
export const rendererPreferenceFields = ["theme", "locale", "sessionNotificationsEnabled", "streamFadeEnabled", "messageNavRailEnabled",
  "composerSendShortcut", "composerFollowUpBehavior", "webLinkOpenPreference"] as const;
export type RendererPreferenceField = (typeof rendererPreferenceFields)[number];
export type RendererPreferenceValues = { [K in RendererPreferenceField]?: K extends keyof typeof choices ? keyof (typeof choices)[K] : boolean };

export function readRendererPreferenceValues(raw: unknown): RendererPreferenceValues {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new TypeError("Invalid application preferences.");
  for (const [field, value] of Object.entries(raw)) {
    if (!rendererPreferenceFields.includes(field as RendererPreferenceField) || (Object.hasOwn(choices, field)
      ? typeof value !== "string" || !Object.hasOwn(choices[field as keyof typeof choices], value)
      : typeof value !== "boolean")) throw new TypeError("Unsupported application preference.");
  }
  return { ...raw };
}

export function encodeRendererPreferences(values: RendererPreferenceValues): Partial<SetupRendererPreferences> {
  return Object.fromEntries(Object.entries(readRendererPreferenceValues(values)).map(([field, value]) => {
    const options: Readonly<Record<string, number>> | undefined = choices[field as keyof typeof choices];
    return [field, options ? options[String(value)] : value];
  }));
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
  if (requireSelection && !entries.length) throw new TypeError("Choose at least one application preference.");
  return readRendererPreferenceValues(Object.fromEntries(entries));
}
