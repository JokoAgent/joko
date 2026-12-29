import { readRegularFileSnapshot } from "@joko/device-peer/private-files";
import sharp from "sharp";
import { prepareWallpaperImage, validDimension, WALLPAPER_MAXIMUM_BYTES } from "./wallpaper-image.js";

// Keep the cover and its settings in the same private atomic replacement.
// Chromium counts escaped bytes in the URL passed to loadURL.
export const AWAY_GUARD_SETTINGS_BYTES = 2 * 1024 * 1024;
const MAXIMUM_COVER_URL = AWAY_GUARD_SETTINGS_BYTES - 4096;
const PREFIX = "data:image/webp;base64,";

export function isAwayGuardDataUrl(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAXIMUM_COVER_URL &&
    value.startsWith(PREFIX) && /^[A-Za-z0-9+/]+=*$/u.test(value.slice(PREFIX.length)) &&
    encodeURIComponent(value).length <= MAXIMUM_COVER_URL;
}

export async function readAwayGuardImage(saved: unknown): Promise<string | undefined> {
  if (!saved || typeof saved !== "object" || !("customImageDataUrl" in saved)) return undefined;
  const url = saved.customImageDataUrl;
  if (!isAwayGuardDataUrl(url)) return undefined;
  const bytes = Buffer.from(url.slice(PREFIX.length), "base64");
  if (bytes.length < 20 || bytes.readUInt32LE(4) + 8 !== bytes.length || PREFIX + bytes.toString("base64") !== url) return undefined;
  try {
    const image = sharp(bytes, { limitInputPixels: 40_000_000 });
    const metadata = await image.metadata();
    if (metadata.format !== "webp" || !validDimension(metadata.width) || !validDimension(metadata.height)
      || (metadata.pages ?? 1) !== 1) return undefined;
    // Metadata alone can succeed on a damaged frame.
    await image.raw().toBuffer();
    return url;
  } catch { return undefined; }
}

export async function prepareAwayGuardImage(path: string): Promise<string> {
  const input = await readRegularFileSnapshot(path, WALLPAPER_MAXIMUM_BYTES);
  const { bytes } = await prepareWallpaperImage(input);
  const prepared = PREFIX + Buffer.from(bytes).toString("base64");
  if (isAwayGuardDataUrl(prepared)) return prepared;
  for (const [side, quality] of [[3840, 80], [2560, 75], [1920, 70], [1280, 60]] as const) {
    const smaller = await sharp(bytes).flatten({ background: "#000" })
      .resize({ width: side, height: side, fit: "inside", withoutEnlargement: true })
      .webp({ quality }).toBuffer();
    const url = PREFIX + smaller.toString("base64");
    if (isAwayGuardDataUrl(url)) return url;
  }
  throw new Error("DESKTOP_AWAY_GUARD_INVALID_IMAGE");
}
