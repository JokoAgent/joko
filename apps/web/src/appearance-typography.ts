import { isDesktopAppearanceValue } from "@joko/contracts";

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

export interface AppearanceTypography {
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
    if (key === "reading") return isReading(part);
    if (key === "bodyFont") return isTextFont(key, part);
    // UI and code families and sizes belong to the ordinary font controls.
    return (key === "uiFont" || key === "codeFont") && isTextFont(key, part) && !("family" in part || "size" in part);
  });
}

export function typographyProperties({ bodyFont, uiFont, codeFont, reading }: AppearanceTypography) {
  return {
    "--app-ui-weight": uiFont?.weight?.toString(),
    "--app-ui-style": uiFont?.style,
    "--app-body-family": bodyFont?.family ? bodyFont.family + ", var(--app-font-ui-default)" : undefined,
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
