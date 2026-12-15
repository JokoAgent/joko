import { createHash } from "node:crypto";
import { Code, ConnectError } from "@connectrpc/connect";
import { partnerGroupAvatarPhoto, type PartnerGroupAvatarSelection } from "@joko/contracts";
import type { PartnerGroupAvatarAsset } from "@joko/store";

export async function preparePartnerGroupAvatar(selection: PartnerGroupAvatarSelection): Promise<PartnerGroupAvatarAsset | null> {
  if (selection.value.case === "reset" && selection.value.value) return null;
  const { edge, maxBytes } = partnerGroupAvatarPhoto;
  try {
    if (selection.value.case !== "jpeg") throw new Error();
    const bytes = selection.value.value;
    if (!bytes.length || bytes.length > maxBytes || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) throw new Error();
    const { default: sharp } = await import("sharp");
    const decoder = sharp(bytes, { limitInputPixels: edge * edge, failOn: "warning" });
    const metadata = await decoder.metadata();
    if (metadata.format !== "jpeg" || !metadata.width || metadata.width !== metadata.height || metadata.width > edge || (metadata.pages ?? 1) !== 1) throw new Error();
    const jpeg = await decoder.autoOrient().jpeg({ quality: 85 }).toBuffer();
    if (jpeg.length > maxBytes) throw new Error();
    return { sha256: createHash("sha256").update(jpeg).digest("hex"), jpeg };
  } catch {
    throw new ConnectError("Select a valid group avatar photo.", Code.InvalidArgument);
  }
}
