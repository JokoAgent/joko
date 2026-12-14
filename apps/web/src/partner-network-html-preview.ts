import { randomUuid } from "./web-crypto.js";
import { PARTNER_NETWORK_HTML_LIMIT, partnerNetworkHtmlName, type PartnerNetworkAttachment, type PartnerNetworkHtmlPreview } from "@joko/contracts";
import type { PartnerNetworkApi } from "./partner-network-api.js";
import { readPartnerNetworkAttachmentBytes, readPartnerNetworkAttachmentChunk } from "./partner-network-media.js";

function waitForRenewal(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise(resolve => {
    const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", finish); resolve(); };
    const timer = setTimeout(finish, 1_500);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/** Grant the viewer only the bytes read from this connection, room and attachment. */
export async function showPartnerNetworkHtml(api: Pick<PartnerNetworkApi, "mediaPartnerNetwork">, target: { roomId: string; joinId: string }, file: PartnerNetworkAttachment,
  viewer: PartnerNetworkHtmlPreview, signal: AbortSignal): Promise<void> {
  if (!partnerNetworkHtmlName(file.name) || file.sizeBytes < 1n || file.sizeBytes > BigInt(PARTNER_NETWORK_HTML_LIMIT)) throw new Error("Room HTML preview unavailable.");
  const data = await readPartnerNetworkAttachmentBytes(api, target, file, PARTNER_NETWORK_HTML_LIMIT, signal);
  const requestId = randomUuid();
  let closed = false;
  const close = () => {
    if (!closed) { closed = true; void viewer.close(requestId).catch(() => {}); }
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    if (!await viewer.open({ requestId, name: file.name, bytes: data })) throw new Error("The preview window is unavailable.");
    while (!signal.aborted) {
      await readPartnerNetworkAttachmentChunk(api, target, file, file.sizeBytes, signal);
      if (!await viewer.renew(requestId)) return;
      await waitForRenewal(signal);
    }
  } finally { signal.removeEventListener("abort", close); close(); }
}
