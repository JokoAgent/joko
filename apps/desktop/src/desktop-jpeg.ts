/** Validate dimensions before a JPEG reaches the native decoder. */
export function desktopJpegSize(jpeg: Buffer, maxBytes: number): { width: number; height: number } | null {
  if (jpeg.length < 12 || jpeg.length > maxBytes || jpeg[0] !== 0xff || jpeg[1] !== 0xd8
    || jpeg[jpeg.length - 2] !== 0xff || jpeg[jpeg.length - 1] !== 0xd9) return null;
  for (let offset = 2; offset + 4 < jpeg.length;) {
    if (jpeg[offset++] !== 0xff) return null;
    while (jpeg[offset] === 0xff) offset += 1;
    const marker = jpeg[offset++]; if (marker === undefined || marker === 0xda || marker === 0xd9) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > jpeg.length) return null;
    const length = jpeg.readUInt16BE(offset);
    if (length < 2 || offset + length > jpeg.length) return null;
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      if (length < 8) return null;
      const height = jpeg.readUInt16BE(offset + 3); const width = jpeg.readUInt16BE(offset + 5);
      return width >= 1 && height >= 1 && width <= 8_192 && height <= 8_192 && width * height <= 16_777_216
        ? { width, height } : null;
    }
    offset += length;
  }
  return null;
}
