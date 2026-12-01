import type { RendererPreferenceValues } from "./desktop-renderer-preferences.js";

/** The seven appearance choices shared by the Desktop setup route and the
 * current application document. Local media and font resources stay with their owner. */
export interface DesktopAppearanceValues {
  uiFamily?: string;
  codeFamily?: string;
  terminalFamily?: string;
  uiSize?: number;
  codeSize?: number;
  terminalSize?: number;
  windowZoom?: number;
}
export const desktopAppearanceFields = ["uiFamily", "codeFamily", "terminalFamily", "uiSize", "codeSize", "terminalSize", "windowZoom"] as const;
export type DesktopAppearanceField = (typeof desktopAppearanceFields)[number];
export const isDesktopAppearanceStoreId = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

export function isDesktopAppearanceValue(field: DesktopAppearanceField, value: unknown): boolean {
  if (field === "uiFamily" || field === "codeFamily" || field === "terminalFamily") {
    return typeof value === "string" && value.length <= 256 && value.trim() === value
      && !/[\u0000-\u001f\u007f/\\]|(?:url|var|attr|env)\s*\(|(?:data|blob|file|https?|joko-resource):/iu.test(value);
  }
  if (typeof value !== "number" || !Number.isFinite(value)) return false;
  if (field === "windowZoom") return value >= 0.5 && value <= 3 && value === Math.round(value * 10) / 10;
  return Number.isInteger(value) && value >= (field === "uiSize" ? 12 : 10) && value <= 24;
}

export function readDesktopAppearanceValues(value: unknown): DesktopAppearanceValues {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Invalid portable appearance settings.");
  const result: DesktopAppearanceValues = {};
  for (const [field, stored] of Object.entries(value)) {
    if (!desktopAppearanceFields.includes(field as DesktopAppearanceField) || !isDesktopAppearanceValue(field as DesktopAppearanceField, stored)) {
      throw new TypeError("Unsupported portable appearance setting.");
    }
    Object.assign(result, { [field]: stored });
  }
  return result;
}

export function desktopAppearanceSetupPatch(value: DesktopAppearanceValues & { clientStoreId: string }): DesktopAppearanceValues {
  if (!isDesktopAppearanceStoreId(value.clientStoreId)) throw new TypeError("Choose the original appearance database.");
  const fields = desktopAppearanceFields.filter(key => value[key] !== undefined);
  if (!fields.length) throw new TypeError("Choose at least one appearance setting.");
  return readDesktopAppearanceValues(Object.fromEntries(fields.map(key => [key, value[key]])));
}

interface DesktopAppearanceRequestOwner { requestId: string; clientStoreId: string; expiresAt: number }
export type DesktopAppearanceRequest = DesktopAppearanceRequestOwner & ({ kind: "read" } | { kind: "readPreferences" } | {
  kind: "apply"; operationKey: string; bodyHash: string; values: DesktopAppearanceValues;
} | {
  kind: "applyPreferences"; operationKey: string; bodyHash: string; values: RendererPreferenceValues;
});
export type DesktopAppearanceReply = { kind: "unavailable" } | { kind: "read"; values: DesktopAppearanceValues } |
  { kind: "preferences"; values: RendererPreferenceValues } | { kind: "reviewRejected" } |
  { kind: "applied"; appliedFields: number; retainedFields: number };
export interface DesktopAppearanceBridge {
  ready(clientStoreId: string | null): Promise<void>;
  onRequest(receive: (request: DesktopAppearanceRequest) => void): () => void;
  authorize(requestId: string): boolean;
  reply(requestId: string, value: DesktopAppearanceReply): Promise<void>;
}
