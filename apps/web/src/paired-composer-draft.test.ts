import { create } from "@bufbuild/protobuf";
import { ComposerDraftFileSchema, LocalOnlyDraft, PairedComposerDraftSchema, pairedDraftBytes } from "@joko/contracts";
import { expect, it } from "vitest";
import { composerDocumentQuotes } from "./composer-quote-document.js";
import { decodeWebDraft, encodeNewComposerDraft, encodeWebDraft } from "./paired-composer-draft.js";

it("preserves copied selections in an empty new form with separate local IDs and bounded sources", async () => {
  const ref = { sourceSessionId: "source", messageId: "m", eventId: "e", label: "user", role: "user", excerpt: "选区 🎨" };
  const wire = (count: number, anchor = ref) => create(PairedComposerDraftSchema, {
    spans: Array.from({ length: count }, () => ({ value: { case: "reference" as const, value: anchor } }))
  });
  const open = () => decodeWebDraft(wire(1), "prompt", { images: false, files: false });
  const draft = open();
  expect(draft.text).toBe("");
  expect(composerDocumentQuotes(draft.editorDocument)[0]?.id).not.toBe(composerDocumentQuotes(open().editorDocument)[0]?.id);
  expect(await encodeNewComposerDraft(draft, new AbortController().signal)).toEqual(wire(1));
  expect(() => pairedDraftBytes(undefined, wire(32))).not.toThrow();
  expect(() => pairedDraftBytes(undefined, wire(33))).toThrow(LocalOnlyDraft);
  expect(() => pairedDraftBytes(undefined, wire(1, { ...ref, label: "assistant" }))).toThrow(LocalOnlyDraft);
  expect(() => pairedDraftBytes(undefined, wire(1, { ...ref, excerpt: "a\ud800" }))).toThrow(LocalOnlyDraft);
  expect(() => pairedDraftBytes(undefined, wire(1, { ...ref, excerpt: "x".repeat(4001) }))).toThrow(LocalOnlyDraft);
});

it("preserves literal whitespace and explicit reference identity and leaves device-only drafts intact", async () => {
  const anchor = { sourceSessionId: "s", messageId: "m", eventId: "e", label: "Message" };
  const wire = create(PairedComposerDraftSchema, { spans: [
    { value: { case: "text", value: "  before\n" } }, { value: { case: "reference", value: anchor } },
    { value: { case: "text", value: "  " } }
  ] });
  const restored = decodeWebDraft(wire, "prompt", { images: false, files: false });
  expect(await encodeWebDraft(restored, new AbortController().signal)).toEqual(wire);
  await expect(encodeNewComposerDraft(restored, new AbortController().signal)).rejects.toBeInstanceOf(LocalOnlyDraft);
  await expect(encodeWebDraft({ ...restored, extraDirectoryIds: [] }, new AbortController().signal)).rejects.toBeInstanceOf(LocalOnlyDraft);
  wire.files.push(create(ComposerDraftFileSchema, { name: "a", mediaType: "text/plain", data: Uint8Array.of(1) }));
  expect(() => decodeWebDraft(wire, "prompt", { images: false, files: false })).toThrow(LocalOnlyDraft);
});
