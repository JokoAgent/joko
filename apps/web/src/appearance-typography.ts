import { isDesktopAppearanceValue, isExtensionAppearanceAssetId } from "@joko/contracts";

interface FontTraits {
  weight?: number;
  style?: "normal" | "italic";
}

interface TextFont extends FontTraits {
  family?: string;
  size?: number;
}

interface Reading {
  bodyLineHeight?: number;
  codeLineHeight?: number;
  maxWidth?: number;
}

export const fontRoles = ["uiFont", "codeFont", "bodyFont"] as const;
export type FontRole = typeof fontRoles[number];

export interface PluginAppearanceSource {
  node: string;
  extensionId: string;
  generation: string;
}

export interface PluginFont extends PluginAppearanceSource {
  reference: string;
  sha256: string;
}

export type PluginFontFiles = Partial<Record<FontRole, ArrayBuffer>>;

export function isAppearanceResourceReference(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("asset:") && isExtensionAppearanceAssetId(value.slice(6));
}

export function sameAppearanceSource(a: PluginAppearanceSource, b: PluginAppearanceSource | undefined): boolean {
  return a.node === b?.node && a.extensionId === b.extensionId && a.generation === b.generation;
}

export function pluginFontFamily(font: PluginFont) {
  return "JokoPlugin_" + font.sha256;
}

export interface AppearanceTypography {
  fonts?: Partial<Record<FontRole, PluginFont>>;
  uiFont?: FontTraits;
  codeFont?: FontTraits;
  bodyFont?: TextFont;
  reading?: Reading;
}

const range = (n: unknown, min: number, max: number): n is number =>
  typeof n === "number" && Number.isFinite(n) && n >= min && n <= max;
const section = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length > 0;

export function isReading(value: unknown): value is Reading {
  return section(value) && Object.entries(value).every(([key, n]) => {
    if (key === "bodyLineHeight") return range(n, 1.2, 2.4);
    if (key === "codeLineHeight") return range(n, 1.1, 2.4);
    return key === "maxWidth" && range(n, 320, 1400);
  });
}

export function isTextFont(field: "bodyFont" | "uiFont" | "codeFont", value: unknown): value is TextFont {
  return section(value) && Object.entries(value).every(([key, v]) => {
    if (key === "weight") return range(v, 100, 900) && Number.isInteger(v);
    if (key === "style") return v === "normal" || v === "italic";
    if (key === "family") return typeof v === "string" && /^[\p{L}\p{N} _.,'"-]{0,256}$/u.test(v)
      && isDesktopAppearanceValue("uiFamily", v);
    return key === "size" && (field === "bodyFont" ? range(v, 12, 28)
      : isDesktopAppearanceValue(field === "uiFont" ? "uiSize" : "codeSize", v));
  });
}

export function isAppearanceTypography(value: unknown): value is AppearanceTypography {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.entries(value).every(([key, part]) => {
    if (key === "fonts") return section(part) && Object.entries(part).every(([role, font]) =>
      fontRoles.some(name => name === role) && section(font) && Object.keys(font).length === 5
      && typeof font.node === "string" && typeof font.generation === "string" && typeof font.extensionId === "string"
      && isAppearanceResourceReference(font.reference) && typeof font.sha256 === "string" && /^[0-9a-f]{64}$/u.test(font.sha256));
    if (key === "reading") return isReading(part);
    if (key === "bodyFont") return isTextFont(key, part);
    // UI and code families and sizes belong to the ordinary font controls.
    return (key === "uiFont" || key === "codeFont") && isTextFont(key, part) && !("family" in part || "size" in part);
  });
}

export function withoutPluginFonts(value: AppearanceTypography, roles: readonly FontRole[]): AppearanceTypography {
  if (!roles.some(role => value.fonts?.[role])) return value;
  const { fonts, ...rest } = value;
  const next = { ...fonts };
  for (const role of roles) delete next[role];
  return Object.keys(next).length ? { ...rest, fonts: next } : rest;
}

export function typographyProperties({ bodyFont, uiFont, codeFont, reading, fonts }: AppearanceTypography) {
  return {
    "--app-ui-weight": uiFont?.weight?.toString(),
    "--app-ui-style": uiFont?.style,
    "--app-body-family": fonts?.bodyFont ? pluginFontFamily(fonts.bodyFont) + ", var(--app-font-ui-default)" : bodyFont?.family ? bodyFont.family + ", var(--app-font-ui-default)" : undefined,
    "--app-body-size": bodyFont?.size === undefined ? undefined : bodyFont.size + "px",
    "--app-body-weight": bodyFont?.weight?.toString(),
    "--app-body-style": bodyFont?.style,
    "--app-code-weight": codeFont?.weight?.toString(),
    "--app-code-style": codeFont?.style,
    "--app-body-line-height": reading?.bodyLineHeight?.toString(),
    "--app-code-line-height": reading?.codeLineHeight?.toString(),
    "--app-reading-width": reading?.maxWidth === undefined ? undefined : reading.maxWidth + "px"
  };
}
