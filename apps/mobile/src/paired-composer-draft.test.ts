import { create } from "@bufbuild/protobuf";
import { PairedComposerDraftSchema } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { decodeMobileDraft, encodeMobileDraft } from "./paired-composer-draft";
import { MobileAttachmentFiles } from "./mobile-attachment-files";

it("restores original quote and paste atoms and never resolves a Blob ID from a draft", async () => {
  const files = new MobileAttachmentFiles(), signal = new AbortController().signal;
  const wire = create(PairedComposerDraftSchema, { spans: [
    { value: { case: "text", value: "  \n\n" } },
    { value: { case: "reference", value: { sourceSessionId: "s", messageId: "m", eventId: "e", label: "assistant", role: "assistant", excerpt: "quoted" } } },
    { value: { case: "text", value: "\n\n" } },
    { value: { case: "pastedText", value: "a\nb" } }
  ] });
  let id = 0;
  const { draft } = await decodeMobileDraft(wire, "profile", files, undefined, () => `atom-${++id}`, signal);
  expect(await encodeMobileDraft(draft, "profile", files, signal)).toEqual(wire);
  const read = vi.spyOn(files, "readOwnedBytes").mockRejectedValue(new Error("No local bytes"));
  await expect(encodeMobileDraft({ ...draft, attachments: [{ state: "uploaded", attachmentId: "a", blobId: "unrelated",
    kind: "file", fileName: "a.txt", mediaType: "text/plain", byteSize: 1, sha256Hex: "1".repeat(64), capturedAtUnixMs: 1 }]
  }, "profile", files, signal)).rejects.toThrow();
  expect(read).toHaveBeenCalledWith("profile", "a", 1, "1".repeat(64), signal);
});
