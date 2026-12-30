import { createHash } from "node:crypto";
import { PartnerGroupAttachmentCategory } from "@joko/contracts";
import type { PairedClient } from "./fixture.js";

/** Two original uploads in one broadcast. A broadcast without individual
 * mentions leaves the group idle while the phone inspects the files. */
export async function provisionNativeGroupHtml(origin: string, manager: PairedClient, group: { id: string; name: string }, pixelPort: number) {
  const { artifact, partnerGroup } = manager.clients;
  const { detail } = await partnerGroup.getPartnerGroup({ groupId: group.id });
  if (detail?.group?.id !== group.id || detail.group.name !== group.name || !detail.group.revision || detail.roundRunning) {
    throw new Error("Missing the original idle HTML attachment group.");
  }
  const upload = async (id: string, name: string, title: string, paged: boolean) => {
    // Keep the entire inline source pasteable into the single-line native
    // Find field. The multi-page fixture still spans thousands of lines.
    const separator = paged ? "\n" : " ";
    const body = '<meta name="viewport" content="width=device-width">' + separator + '<!-- Archive source -->' + separator
      + (paged ? "<!--\n" + ("x".repeat(999) + "\n").repeat(2_100) + "-->\n" : "")
      // The title exists as a continuous string only in the rendered document.
      + '<h1 style="font: bold 28px sans-serif">' + title.replace(" ", "&#32;") + "</h1>"
      + '<script>document.body.innerText="Scripts ran"</script>'
      + '<img alt="" src="http://127.0.0.1:' + pixelPort + "/" + id + '">';
    const sha256Hex = createHash("sha256").update(body).digest("hex"), size = Buffer.byteLength(body);
    const { upload } = await artifact.beginBlobUpload({ fileName: name, mediaType: "text/html", byteSize: BigInt(size), sha256Hex });
    if (!upload?.ticket?.relativeEndpoint) throw new Error("Missing a group upload ticket.");
    const result = await fetch(origin + upload.ticket.relativeEndpoint, {
      method: "PUT", headers: { authorization: "Bearer " + manager.authKey, "content-type": "application/octet-stream" }, body
    });
    if (result.status !== 201) throw new Error("The group HTML upload was not accepted.");
    await result.body?.cancel();
    const { blob } = await artifact.completeBlobUpload({ uploadId: upload.uploadId });
    if (blob?.sha256Hex !== sha256Hex || blob.byteSize !== BigInt(size) || blob.fileName !== name || blob.mediaType !== "text/html") {
      throw new Error("The original HTML upload changed.");
    }
    return { file: { name, title, size, sha256Hex }, attachment: { id, name, category: PartnerGroupAttachmentCategory.TEXT, blob } };
  };
  const inline = await upload("garden", "garden.html", "Quiet garden", false);
  const paged = await upload("mountain", "mountain.html", "Silver peak", true);
  const { message } = await partnerGroup.sendPartnerGroupMessage({ groupId: group.id, expectedRevision: detail.group.revision,
    clientId: "native-group-html", text: "Read the attached pages", mentions: { all: true },
    attachments: [inline.attachment, paged.attachment] });
  if (!message?.id) throw new Error("The HTML group broadcast was not recorded.");
  const verify = async () => {
    const { detail: current } = await partnerGroup.getPartnerGroup({ groupId: group.id });
    const saved = current?.messages.find(row => row.id === message.id);
    if (current?.group?.id !== group.id || current.group.name !== group.name || current.roundRunning
      || !saved?.mentions?.all || saved.attachments.length !== 2) throw new Error("The original group broadcast is unavailable.");
    for (const { attachment } of [inline, paged]) {
      const observed = saved.attachments.find(item => item.id === attachment.id);
      if (observed?.name !== attachment.name || observed.category !== attachment.category
        || observed.blob?.sha256Hex !== attachment.blob.sha256Hex || observed.blob.byteSize !== attachment.blob.byteSize) {
        throw new Error("The original group attachment changed.");
      }
    }
  };
  await verify();
  return { inline: inline.file, paged: paged.file, verify };
}
