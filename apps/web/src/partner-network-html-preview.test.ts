import { create } from "@bufbuild/protobuf";
import * as wire from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { showPartnerNetworkHtml } from "./partner-network-html-preview.js";

const file = create(wire.PartnerNetworkAttachmentSchema, { id: "media:selected", name: "shared.html", sizeBytes: 2n, mediaType: "text/html" });
const target = { roomId: "original-room", joinId: "original-join" };
const viewer = () => ({ open: vi.fn(async (_request: Parameters<wire.PartnerNetworkHtmlPreview["open"]>[0]) => true),
  renew: vi.fn(async () => true), close: vi.fn(async () => {}) });

it("rejects a changed attachment or a break in the stream before opening a window", async () => {
  for (const second of [{ attachment: { ...file, id: "other" }, offset: 2n }, { attachment: file, offset: 1n }]) {
    const mediaPartnerNetwork = vi.fn()
      .mockResolvedValueOnce(create(wire.MediaPartnerNetworkResponseSchema, { attachment: file, offset: 1n, data: Uint8Array.of(65) }))
      .mockResolvedValueOnce(create(wire.MediaPartnerNetworkResponseSchema, { ...second, complete: true, data: Uint8Array.of(66) }));
    const desktop = viewer();
    await expect(showPartnerNetworkHtml({ mediaPartnerNetwork }, target, file, desktop, new AbortController().signal)).rejects.toThrow("attachment changed");
    expect(desktop.open).not.toHaveBeenCalled();
  }
});

it("closes on lost attachment visibility and never renews from an old successful read", async () => {
  const mediaPartnerNetwork = vi.fn()
    .mockResolvedValueOnce(create(wire.MediaPartnerNetworkResponseSchema, { attachment: file, offset: 2n, complete: true, data: Uint8Array.of(65, 66) }))
    .mockRejectedValueOnce(new Error("Attachment is no longer visible"));
  const desktop = viewer();
  await expect(showPartnerNetworkHtml({ mediaPartnerNetwork }, target, file, desktop, new AbortController().signal)).rejects.toThrow("no longer visible");
  const { requestId } = desktop.open.mock.calls[0]![0];
  expect(mediaPartnerNetwork.mock.calls.map(([request]) => request)).toEqual([0n, 2n].map(offset => ({ ...target, action: "read", mediaId: file.id, offset })));
  expect(desktop.renew).not.toHaveBeenCalled();
  expect(desktop.close).toHaveBeenCalledExactlyOnceWith(requestId);
});

it("keeps unavailable file types and oversized attachments out of the preview transport", async () => {
  const mediaPartnerNetwork = vi.fn(), desktop = viewer();
  for (const input of [{ ...file, name: "elsewhere/path.html" }, { ...file, name: "report.html.exe" }, { ...file, sizeBytes: BigInt(wire.PARTNER_NETWORK_HTML_LIMIT) + 1n }]) {
    await expect(showPartnerNetworkHtml({ mediaPartnerNetwork }, target, input, desktop, new AbortController().signal)).rejects.toThrow("unavailable");
  }
  expect(mediaPartnerNetwork).not.toHaveBeenCalled();
  expect(desktop.open).not.toHaveBeenCalled();
});
