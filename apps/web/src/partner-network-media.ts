import type { PartnerNetworkAttachment } from "@joko/contracts";
import type { PartnerNetworkApi } from "./partner-network-api.js";

type MediaApi = Pick<PartnerNetworkApi, "mediaPartnerNetwork">;
type RoomAttachmentOwner = { readonly roomId: string; readonly joinId: string };

export async function readPartnerNetworkAttachmentChunk(api: MediaApi, owner: RoomAttachmentOwner, file: PartnerNetworkAttachment,
  offset: bigint, signal: AbortSignal) {
  const result = await api.mediaPartnerNetwork({ ...owner, action: "read", mediaId: file.id, offset },
    { signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]) });
  signal.throwIfAborted();
  const entry = result.attachment;
  if (!entry || entry.id !== file.id || entry.name !== file.name || entry.mediaType !== file.mediaType || entry.sizeBytes !== file.sizeBytes
    || result.offset !== offset + BigInt(result.data.byteLength) || result.offset > file.sizeBytes || result.complete !== (result.offset === file.sizeBytes)
    || !result.data.byteLength && offset < file.sizeBytes) throw new Error("The room attachment changed.");
  return result;
}

export async function readPartnerNetworkAttachmentBytes(api: MediaApi, owner: RoomAttachmentOwner, file: PartnerNetworkAttachment,
  maximumBytes: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  signal.throwIfAborted();
  if (file.sizeBytes < 0n || file.sizeBytes > BigInt(maximumBytes)) throw new Error("The room attachment exceeds the available size.");
  if (file.sizeBytes === 0n) await readPartnerNetworkAttachmentChunk(api, owner, file, 0n, signal);
  const data = new Uint8Array(Number(file.sizeBytes));
  let offset = 0n;
  while (offset < file.sizeBytes) {
    const result = await readPartnerNetworkAttachmentChunk(api, owner, file, offset, signal);
    data.set(result.data, Number(offset));
    offset = result.offset;
  }
  return data;
}
