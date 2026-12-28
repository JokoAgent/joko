import type { ExtensionAppearanceResourceKind } from "@joko/contracts";
import { sniffMediaMime } from "./extension-cards/media-sniff.js";

/** Only single sfnt faces are accepted. The renderer also decodes the bytes
 * before committing any change, including the other fields in the request. */
export function appearanceResourceMediaType(bytes: Buffer, kind: ExtensionAppearanceResourceKind): string | undefined {
  if (kind !== "font") {
    const mime = sniffMediaMime(bytes);
    if (kind === "video") return mime === "video/mp4" ? mime : undefined;
    return mime?.startsWith("image/") ? mime : undefined;
  }
  if (bytes.length < 12) return;
  const signature = bytes.readUInt32BE();
  if (signature !== 0x00010000 && signature !== 0x4f54544f) return;
  const count = bytes.readUInt16BE(4);
  const end = 12 + count * 16;
  if (count < 4 || count > 256 || end > bytes.length) return;
  const names = new Set<string>();
  for (let cursor = 12; cursor < end; cursor += 16) {
    const name = bytes.toString("latin1", cursor, cursor + 4);
    const start = bytes.readUInt32BE(cursor + 8);
    const size = bytes.readUInt32BE(cursor + 12);
    if (names.has(name) || start < end || start + size > bytes.length) return;
    names.add(name);
  }
  if (["head", "maxp", "cmap", "name"].every(tag => names.has(tag))) return signature === 0x00010000 ? "font/ttf" : "font/otf";
}
