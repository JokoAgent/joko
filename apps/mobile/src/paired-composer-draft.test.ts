import { create } from "@bufbuild/protobuf";
import { LocalOnlyDraft, PairedComposerDraftSchema, pairedDraftBytes } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { decodeMobileDraft, encodeMobileDraft, finishMobileDraftInstall, waitForMobileDraftInstall } from "./paired-composer-draft";
import { MobileAttachmentFiles } from "./mobile-attachment-files";
import { emptyMobileComposerDraft } from "./mobile-composer-document";

it("keeps a failed save unacknowledged and never releases the previous draft's bytes", async () => {
  const files = new MobileAttachmentFiles(), owner = { profileId: "profile", sessionId: "s" };
  const remove = vi.spyOn(files, "remove").mockResolvedValue(undefined), acknowledge = vi.fn();
  const previous = { state: "local", kind: "file", attachmentId: "old", fileName: "note.txt", mediaType: "text/plain",
    byteSize: 1, sha256Hex: "1".repeat(64), capturedAtUnixMs: 1 } as const;
  await expect(finishMobileDraftInstall(owner, Promise.reject(new Error("storage full")), acknowledge, files, [previous], () => null))
    .rejects.toThrow("storage full");
  expect(acknowledge).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  await waitForMobileDraftInstall(owner);
});

it("checks each task file against the latest edit even after a previous release failed", async () => {
  const files = new MobileAttachmentFiles(), owner = { profileId: "profile", sessionId: "s" };
  const prior = ["superseded", "reclaimed", "also-superseded"].map(attachmentId => ({
    state: "local", kind: "file", attachmentId, fileName: "note.txt", mediaType: "text/plain",
    byteSize: 1, sha256Hex: "1".repeat(64), capturedAtUnixMs: 1
  } as const));
  let retained = emptyMobileComposerDraft();
  const acknowledged = vi.fn(async () => {});
  const remove = vi.spyOn(files, "remove").mockResolvedValue(undefined).mockImplementationOnce(async () => {
    retained = { ...retained, attachments: [prior[1]!] };
    throw new Error("file unavailable");
  });
  await finishMobileDraftInstall(owner, Promise.resolve(), acknowledged, files, prior, () => retained);
  expect(acknowledged).toHaveBeenCalledOnce();
  expect(acknowledged.mock.invocationCallOrder[0]).toBeLessThan(remove.mock.invocationCallOrder[0]!);
  expect(remove.mock.calls).toEqual([["profile", prior[0]], ["profile", prior[2]]]);
});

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
  expect(pairedDraftBytes(undefined, wire)).toEqual(pairedDraftBytes("s", wire));
  expect(() => pairedDraftBytes("different-task", wire)).toThrow(LocalOnlyDraft);
  const only = create(PairedComposerDraftSchema, { spans: [wire.spans[1]!] });
  const copy = await decodeMobileDraft(only, "profile", files, undefined, () => "one", signal);
  expect(copy.draft.atoms).toMatchObject([{ kind: "quote", text: "quoted", sourceSessionId: "s", sourceMessageId: "m", sourceEventId: "e" }]);
  expect(await encodeMobileDraft(copy.draft, "profile", files, signal)).toEqual(only);
  const read = vi.spyOn(files, "readOwnedBytes").mockRejectedValue(new Error("No local bytes"));
  await expect(encodeMobileDraft({ ...draft, attachments: [{ state: "uploaded", attachmentId: "a", blobId: "unrelated",
    kind: "file", fileName: "a.txt", mediaType: "text/plain", byteSize: 1, sha256Hex: "1".repeat(64), capturedAtUnixMs: 1 }]
  }, "profile", files, signal)).rejects.toThrow();
  expect(read).toHaveBeenCalledWith("profile", "a", 1, "1".repeat(64), signal);
});
