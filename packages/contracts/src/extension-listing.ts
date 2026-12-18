import { base64Encode } from "@bufbuild/protobuf/wire";

export const MAX_EXTENSION_ICON_BYTES = 12_270;

export function validExtensionCategory(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 64
    && value.trim() === value && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
}

/** Accept only the bounded static thumbnail emitted by package inspection.
 * A damaged decoration must not prevent use of the installed extension. */
export function extensionIconUrl(bytes: Uint8Array | undefined): string | undefined {
  if (!bytes || bytes.byteLength < 57 || bytes.byteLength > MAX_EXTENSION_ICON_BYTES) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a
    || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return;
  const width = view.getUint32(16), height = view.getUint32(20);
  if (!width || !height || width > 512 || height > 512) return;
  let data = false;
  for (let offset = 33; offset + 12 <= bytes.byteLength;) {
    const length = view.getUint32(offset), type = view.getUint32(offset + 4);
    offset += 12 + length;
    if (offset > bytes.byteLength || type === 0x6163544c || type === 0x49484452) return; // acTL, second IHDR
    if (type === 0x49444154 && length) data = true; // IDAT
    if (type === 0x49454e44) return data && !length && offset === bytes.byteLength
      ? "data:image/png;base64," + base64Encode(bytes) : undefined;
  }
}
