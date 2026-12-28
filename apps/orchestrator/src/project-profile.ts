import { Code, ConnectError } from "@connectrpc/connect";
import { parseProjectIcon } from "@joko/contracts";
import sharp from "sharp";

const invalid = () => new ConnectError("Choose one project symbol, emoji, short text or a valid PNG, JPEG or WebP image.", Code.InvalidArgument);

function imageFormat(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "jpeg";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "webp";
  return undefined;
}

export async function projectIconPng(bytes: Buffer, format?: string): Promise<string> {
  const detected = imageFormat(bytes);
  if (!detected || (format !== undefined && detected !== format)) throw invalid();
  try {
    const source = sharp(bytes, { limitInputPixels: 16_777_216, failOn: "warning" });
    const meta = await source.metadata();
    if (meta.format !== detected || !meta.width || !meta.height || (meta.pages ?? 1) !== 1) throw invalid();
    const png = await source.autoOrient().resize(96, 96, { fit: "cover" }).png({ compressionLevel: 9 }).toBuffer();
    if (png.length > 48 * 1024) throw invalid();
    return "data:image/png;base64," + png.toString("base64");
  } catch { throw invalid(); }
}

export async function prepareProjectIcon(value: string): Promise<string> {
  if (value === "") return value;
  const icon = parseProjectIcon(value);
  if (!icon) throw invalid();
  if (icon.kind !== "image") return value;
  const base64 = value.slice(value.indexOf(",") + 1);
  const bytes = Buffer.from(base64, "base64");
  if (bytes.toString("base64") !== base64) throw invalid();
  return projectIconPng(bytes, icon.format);
}

export interface ProjectProfilePatch {
  readonly projectIcon?: string;
  readonly projectNotificationsMuted?: boolean;
}

export function projectProfileMetadata(metadata: unknown, patch: ProjectProfilePatch): Record<string, unknown> {
  const next = metadata && typeof metadata === "object" ? { ...metadata } as Record<string, unknown> : {};
  if (patch.projectIcon) next.projectIcon = patch.projectIcon;
  else if (patch.projectIcon === "") delete next.projectIcon;
  if (patch.projectNotificationsMuted) next.projectNotificationsMuted = true;
  else if (patch.projectNotificationsMuted === false) delete next.projectNotificationsMuted;
  return next;
}
