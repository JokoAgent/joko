import { extname } from "node:path";
import { extensionIconUrl, MAX_EXTENSION_ICON_BYTES, validExtensionCategory } from "@joko/contracts";
import sharp from "sharp";

export interface ExtensionListing {
  readonly marketCategory?: string;
  /** Only the compact PNG, never the source path or original metadata. */
  readonly iconPngBase64?: string;
}

export function extensionListing(value?: ExtensionListing): ExtensionListing {
  return {
    ...(value?.marketCategory === undefined ? {} : { marketCategory: value.marketCategory }),
    ...(value?.iconPngBase64 === undefined ? {} : { iconPngBase64: value.iconPngBase64 })
  };
}

export function storedExtensionListing(value: Readonly<Record<string, unknown>>): ExtensionListing {
  const { marketCategory, iconPngBase64 } = value;
  if (marketCategory !== undefined && !validExtensionCategory(marketCategory)) throw new Error("Invalid stored plugin category.");
  if (iconPngBase64 !== undefined) {
    if (typeof iconPngBase64 !== "string" || iconPngBase64.length > 4 * Math.ceil(MAX_EXTENSION_ICON_BYTES / 3)) {
      throw new Error("Invalid stored plugin icon.");
    }
    const png = Buffer.from(iconPngBase64, "base64");
    if (png.toString("base64") !== iconPngBase64 || !extensionIconUrl(png)) throw new Error("Invalid stored plugin icon.");
  }
  return extensionListing({ marketCategory, iconPngBase64 });
}

const signatures = {
  ".png": (bytes: Buffer) => bytes.length > 8 && bytes.readUInt32BE(0) === 0x89504e47 && bytes.readUInt32BE(4) === 0x0d0a1a0a,
  ".jpeg": (bytes: Buffer) => bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255,
  ".gif": (bytes: Buffer) => /^GIF8[79]a$/u.test(bytes.toString("latin1", 0, 6)),
  ".webp": (bytes: Buffer) => bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP"
};

export function extensionIconFormat(path: string): keyof typeof signatures | undefined {
  const suffix = extname(path).toLowerCase();
  if (suffix === ".jpg") return ".jpeg";
  return Object.hasOwn(signatures, suffix) ? suffix as keyof typeof signatures : undefined;
}

export const MAX_EXTENSION_ICON_INPUT_BYTES = 512 * 1024;

/** Restrict formats before libvips sniffs the input. Strip metadata, flatten
 * animations to their first frame and keep the result within the list budget. */
export async function compactExtensionIcon(path: string, input: Buffer): Promise<string | undefined> {
  const format = extensionIconFormat(path);
  if (!format || input.length > MAX_EXTENSION_ICON_INPUT_BYTES || !signatures[format](input)) return;
  try {
    const source = sharp(input, { limitInputPixels: 16_777_216, pages: 1, failOn: "warning" });
    const metadata = await source.metadata();
    if (metadata.format !== format.slice(1) || !metadata.width || !metadata.height
      || metadata.width * metadata.height > 16_777_216) return;
    for (const edge of [512, 384, 256, 192, 128, 96, 64]) {
      const png = await source.clone().autoOrient().resize(edge, edge, { fit: "inside", withoutEnlargement: true })
        .png({ palette: true, colours: edge >= 256 ? 256 : 128, effort: 2 }).toBuffer();
      if (extensionIconUrl(png)) return png.toString("base64");
    }
  } catch { /* Corrupt artwork is optional and is never passed through. */ }
  return;
}
