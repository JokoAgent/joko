import { sanitizeBrowserUrlForDisplay } from "@joko/tool-browser";
import sharp from "sharp";
import { sniffMediaMime } from "./extension-cards/media-sniff.js";

export const BROWSER_INLINE_IMAGE_BYTES = 140_000;
export const MAX_EXTENSION_SCREENSHOT_BYTES = 24 * 1024 * 1024;
const MAX_DECODED_PIXELS = 64 * 1024 * 1024;
const MAXIMUM_MILLISECONDS = 5_000;

const failures = {
  BROWSER_SCREENSHOT_INVALID: "The browser did not return a valid PNG or JPEG screenshot.",
  BROWSER_SCREENSHOT_TOO_LARGE: "The screenshot is too large. Capture a smaller region, use JPEG or turn off fullPage.",
  BROWSER_SCREENSHOT_COMPRESSION_UNAVAILABLE: "The screenshot could not be compressed safely. Capture a smaller region and try again."
};

export class BrowserScreenshotError extends Error {
  constructor(readonly code: keyof typeof failures) { super(failures[code]); }
}

export function extensionScreenshotBytes(data: Readonly<Record<string, unknown>>): Buffer {
  const value = data["data"];
  if (typeof value !== "string" || !value) throw new BrowserScreenshotError("BROWSER_SCREENSHOT_INVALID");
  if (value.length > 4 * Math.ceil(MAX_EXTENSION_SCREENSHOT_BYTES / 3)) throw new BrowserScreenshotError("BROWSER_SCREENSHOT_TOO_LARGE");
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(value)) throw new BrowserScreenshotError("BROWSER_SCREENSHOT_INVALID");
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value || (data["bytes"] !== undefined && data["bytes"] !== bytes.length)) {
    throw new BrowserScreenshotError("BROWSER_SCREENSHOT_INVALID");
  }
  return bytes;
}

export function screenshotMetadata(source: Readonly<Record<string, unknown>>) {
  const result: Record<string, unknown> = {};
  for (const key of ["targetId", "tabId"]) {
    if (typeof source[key] === "string" && source[key]) result[key] = source[key].slice(0, 512);
  }
  if (typeof source["url"] === "string" && source["url"]) result["url"] = sanitizeBrowserUrlForDisplay(source["url"]).slice(0, 4_096);
  if (typeof source["labels"] === "boolean") result["labels"] = source["labels"];
  for (const key of ["labelsCount", "labelsSkipped", "annotationCount"]) {
    const count = source[key];
    if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) result[key] = count;
  }
  if (Array.isArray(source["annotations"])) result["annotationCount"] = source["annotations"].length;
  return result;
}

export async function browserInlineImage(
  value: Uint8Array, mime: unknown, maximum: number = MAX_EXTENSION_SCREENSHOT_BYTES, imageCount = 1
) {
  // Reserve 64 KiB of the 512 KiB MCP inline limit for metadata, JSON escaping and the browser text digest.
  const budget = Math.min(BROWSER_INLINE_IMAGE_BYTES, Math.floor(448 * 1024 / (4 * Math.max(1, imageCount))) * 3);
  if (!(value instanceof Uint8Array) || (mime !== "image/png" && mime !== "image/jpeg")) {
    throw new BrowserScreenshotError("BROWSER_SCREENSHOT_INVALID");
  }
  if (value.byteLength > maximum) throw new BrowserScreenshotError("BROWSER_SCREENSHOT_TOO_LARGE");
  const original = Buffer.from(value);
  if (!original.length || sniffMediaMime(original) !== mime) throw new BrowserScreenshotError("BROWSER_SCREENSHOT_INVALID");
  const compress = original.length > budget;
  const deadline = performance.now() + MAXIMUM_MILLISECONDS;
  const seconds = () => {
    const left = deadline - performance.now();
    if (left <= 0) throw new BrowserScreenshotError("BROWSER_SCREENSHOT_COMPRESSION_UNAVAILABLE");
    return Math.max(1, Math.ceil(left / 1000));
  };
  let output = original;
  let mediaType = mime;
  try {
    const decoder = sharp(original, { limitInputPixels: MAX_DECODED_PIXELS, failOn: "warning", pages: 1 })
      .timeout({ seconds: seconds() });
    if (compress) {
      // Decode the original once. Each smaller attempt starts from the same uncompressed pixels.
      const { data, info } = await decoder.flatten({ background: "white" }).toColourspace("srgb")
        .resize({ width: 2048, height: 2048, fit: "inside", withoutEnlargement: true })
        .raw().toBuffer({ resolveWithObject: true });
      const { width, height, channels } = info;
      let edge = Math.max(width, height);
      for (const quality of [86, 80, 77, 73, 68, 62]) {
        const candidate = await sharp(data, { raw: { width, height, channels } }).timeout({ seconds: seconds() })
          .resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true }).jpeg({ quality }).toBuffer();
        if (candidate.length <= budget) {
          output = candidate;
          mediaType = "image/jpeg";
          break;
        }
        edge = Math.max(1, Math.floor(edge * Math.min(0.9, Math.sqrt(budget / candidate.length))));
      }
    } else {
      // Signature checks alone also accept truncated headers.
      await decoder.resize(1, 1).raw().toBuffer();
    }
    seconds();
  } catch {
    throw new BrowserScreenshotError(compress ? "BROWSER_SCREENSHOT_COMPRESSION_UNAVAILABLE" : "BROWSER_SCREENSHOT_INVALID");
  }
  if (!output.length || sniffMediaMime(output) !== mediaType) throw new BrowserScreenshotError("BROWSER_SCREENSHOT_INVALID");
  if (output.length > budget) throw new BrowserScreenshotError("BROWSER_SCREENSHOT_TOO_LARGE");
  const bytes = output.length;
  return {
    original,
    metadata: { mediaType, mimeType: mediaType, bytes, byteSize: bytes, ...(compress ? { originalBytes: original.length } : {}) },
    image: { type: "image" as const, data: output.toString("base64"), mimeType: mediaType }
  };
}
