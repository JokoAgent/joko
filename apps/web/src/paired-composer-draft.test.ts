import { create } from "@bufbuild/protobuf";
import { ComposerDraftFileSchema, LocalOnlyDraft, PairedComposerDraftSchema } from "@joko/contracts";
import { expect, it } from "vitest";
import { decodeWebDraft, encodeWebDraft } from "./paired-composer-draft.js";

it("preserves literal whitespace and explicit reference identity and leaves device-only drafts intact", async () => {
  const anchor = { sourceSessionId: "s", messageId: "m", eventId: "e", label: "Message" };
  const wire = create(PairedComposerDraftSchema, { spans: [
    { value: { case: "text", value: "  before\n" } }, { value: { case: "reference", value: anchor } },
    { value: { case: "text", value: "  " } }
  ] });
  const restored = decodeWebDraft(wire, "prompt", { images: false, files: false });
  expect(await encodeWebDraft(restored, new AbortController().signal)).toEqual(wire);
  await expect(encodeWebDraft({ ...restored, extraDirectoryIds: [] }, new AbortController().signal)).rejects.toBeInstanceOf(LocalOnlyDraft);
  wire.files.push(create(ComposerDraftFileSchema, { name: "a", mediaType: "text/plain", data: Uint8Array.of(1) }));
  expect(() => decodeWebDraft(wire, "prompt", { images: false, files: false })).toThrow(LocalOnlyDraft);
});
