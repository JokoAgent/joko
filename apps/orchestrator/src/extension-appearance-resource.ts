import { EXTENSION_APPEARANCE_MAX_BYTES, type ExtensionAppearanceResourceKind } from "@joko/contracts";
import type { ExtensionLibraryManager, ExtensionLibrarySessionDescriptor } from "./extension-library-manager.js";
import { sniffMediaMime } from "./extension-cards/media-sniff.js";

/** Bound every chunk to the same vault file and the original surface session. */
export async function readAppearanceLibraryFile(manager: ExtensionLibraryManager, session: ExtensionLibrarySessionDescriptor,
  connectionId: string, path: string, field: string): Promise<Buffer> {
  const { sessionId } = session;
  const entry = await manager.stat(sessionId, connectionId, path, "*");
  const limit = field === "wallpaper" ? EXTENSION_APPEARANCE_MAX_BYTES.video : EXTENSION_APPEARANCE_MAX_BYTES.font;
  if (entry.kind !== "file" || !entry.sourceTag || entry.bytes <= 0 || entry.bytes > limit)
    throw new Error("Appearance file unavailable.");
  const parts: Uint8Array[] = [];
  const sourceTag = entry.sourceTag;
  for (let offset = 0; offset < entry.bytes;) {
    const length = Math.min(session.capabilities.maximumReadBytes, entry.bytes - offset);
    const { bytes } = await manager.read(sessionId, connectionId, { path, offset, length, sourceTag });
    if (bytes.length !== length || !offset && entry.bytes > EXTENSION_APPEARANCE_MAX_BYTES.image && sniffMediaMime(bytes) !== "video/mp4")
      throw new Error("Invalid appearance file.");
    parts.push(bytes);
    offset += length;
  }
  await manager.stat(sessionId, connectionId, path, sourceTag);
  return Buffer.concat(parts);
}

/** Only single sfnt faces are accepted. The renderer also decodes the bytes
 * before committing any change, including the other fields in the request. */
export function appearanceResourceMediaType(bytes: Buffer, kind: ExtensionAppearanceResourceKind | "wallpaper"): string | undefined {
  if (kind !== "font") {
    const mime = sniffMediaMime(bytes);
    if (mime === "video/mp4" && kind !== "image" && bytes.length <= EXTENSION_APPEARANCE_MAX_BYTES.video) return mime;
    if (mime?.startsWith("image/") && kind !== "video" && bytes.length <= EXTENSION_APPEARANCE_MAX_BYTES.image) return mime;
    return;
  }
  if (bytes.length < 12 || bytes.length > EXTENSION_APPEARANCE_MAX_BYTES.font) return;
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
