import type { ComputerZoomCrop } from "@joko/tool-computer";
import sharp from "sharp";

// Native zoom pixels are driver coordinates: transcode without resizing them.
// A host crop can be resized, since the provider maps both axes back.
export async function renderWindowZoom(
  input: Uint8Array,
  crop: ComputerZoomCrop | undefined,
  maximumBytes: number,
  assertCurrent: () => void
): Promise<Buffer> {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const decoder = sharp(bytes, { failOn: "warning", limitInputPixels: 64 * 1024 * 1024 }).timeout({ seconds: 5 });
  const { format, width, height, pages } = await decoder.metadata();
  assertCurrent();
  if ((format !== "png" && format !== "jpeg") || (crop && format !== "png") || !width || !height ||
    width > 16_384 || height > 16_384 || (pages !== undefined && pages > 1)) throw new Error("Unsupported zoom image.");
  for (const [edge, quality] of [[1000, 76], [700, 68], [500, 60], [384, 52], [256, 42]] as const) {
    const image = decoder.clone();
    if (crop) image.extract(crop).resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true });
    const jpeg = await image.jpeg({ quality }).toBuffer();
    assertCurrent();
    if (jpeg.byteLength <= maximumBytes) return jpeg;
  }
  throw new Error("Window zoom exceeds the inline image limit.");
}
