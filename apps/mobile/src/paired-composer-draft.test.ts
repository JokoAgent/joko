import { create } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import {
  ComposerDraftFileSchema,
  ComposerDraftImageAnnotationSchema,
  ComposerDraftPartnerReplyQuoteSchema,
  ComposerDraftPartnerTodoQuoteSchema,
  ComposerDraftRouteReferenceSchema,
  LocalOnlyDraft,
  PairedComposerDraftSchema,
  pairedDraftBytes
} from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { decodeMobileDraft, encodeMobileDraft, finishMobileDraftInstall, waitForMobileDraftInstall } from "./paired-composer-draft";
import { MobileAttachmentFiles, type MobileAttachmentFileDriver } from "./mobile-attachment-files";
import { cloneMobileComposerDraft, emptyMobileComposerDraft, mobileComposerDraftsEqual, mobileComposerInput } from "./mobile-composer-document";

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

it("keeps successive draft installations ordered for the same returning task editor", async () => {
  const files = new MobileAttachmentFiles(), owner = { profileId: "profile", sessionId: "task" };
  const acknowledge = vi.fn(async (_revision: string) => {});
  let finishFirstSave!: () => void;
  const saved = new Promise<void>(resolve => { finishFirstSave = resolve; });
  const first = finishMobileDraftInstall(owner, saved, () => acknowledge("1"), files, [], () => null);
  const reopened = waitForMobileDraftInstall(owner).then(() => finishMobileDraftInstall(
    owner, Promise.resolve(), () => acknowledge("2"), files, [], () => null
  ));
  try {
    await waitForMobileDraftInstall({ ...owner, sessionId: "other-task" });
    expect(acknowledge).not.toHaveBeenCalled();
  } finally { finishFirstSave(); }
  await Promise.all([first, reopened]);
  expect(acknowledge.mock.calls).toEqual([["1"], ["2"]]);
  await waitForMobileDraftInstall(owner);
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
  // Cross-task copied selections remain transferable; whole-message chips stay same-task only.
  expect(pairedDraftBytes("different-task", wire)).toEqual(pairedDraftBytes("s", wire));
  const wholeMessage = create(PairedComposerDraftSchema, { spans: [
    { value: { case: "reference", value: { sourceSessionId: "s", messageId: "m", eventId: "e", label: "Message" } } }
  ] });
  expect(() => pairedDraftBytes("different-task", wholeMessage)).toThrow(LocalOnlyDraft);
  expect(() => pairedDraftBytes(undefined, wholeMessage)).toThrow(LocalOnlyDraft);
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

it("keeps distinct task identities for repeated labels with UTF-16 offsets and literal whitespace", async () => {
  const files = new MobileAttachmentFiles(), signal = new AbortController().signal;
  const label = "Earlier task", token = `@${label}`;
  const text = `  Compare 🎨 ${token}\nwith ${token}  `;
  const offsets = [text.indexOf(token), text.lastIndexOf(token)];
  const wire = create(PairedComposerDraftSchema, {
    spans: [{ value: { case: "text", value: text } }],
    sessionMentions: offsets.map((start, index) => ({ sessionId: `source-${index}`, label, start: start - 2, end: start - 2 + token.length }))
  });
  let id = 0;
  const { draft } = await decodeMobileDraft(wire, "profile", files, undefined, () => `mention-${++id}`, signal);
  expect(draft.text).toBe(text);
  expect(draft.mentions).toEqual(offsets.map((start, index) => ({
    kind: "session", mentionId: `mention-${index + 1}`, sessionId: `source-${index}`, displayText: label, start, end: start + token.length
  })));
  expect(await encodeMobileDraft(draft, "profile", files, signal)).toEqual(wire);
  wire.sessionMentions[1]!.start = wire.sessionMentions[0]!.start;
  expect(() => pairedDraftBytes("destination", wire)).toThrow(LocalOnlyDraft);
  await expect(decodeMobileDraft(wire, "profile", files, undefined, () => `mention-${++id}`, signal)).rejects.toBeInstanceOf(LocalOnlyDraft);
});

it("preserves a file line reference and an artifact mention beside the original mobile quote and paste", async () => {
  const files = new MobileAttachmentFiles(), signal = new AbortController().signal;
  const before = " 🎨 @Guide.md:8–9\n", after = " and @Case notes";
  const wire = create(PairedComposerDraftSchema, { spans: [
    { value: { case: "text", value: before } },
    { value: { case: "fileQuote", value: { sourceSessionId: "s", sourcePath: "guide.md", excerpt: "source note", startLine: 1 } } },
    { value: { case: "pastedText", value: "one\ntwo" } },
    { value: { case: "text", value: after } }
  ], workspaceMentions: [{ workspaceId: "workspace", relativePath: "guide.md", label: "Guide.md", lineRange: { startLine: 8, endLine: 9 },
    textSpanIndex: 0, start: before.indexOf("@"), end: before.length - 1 }],
  artifactMentions: [{ artifactId: "notes", sourceSessionId: "s", label: "Case notes", textSpanIndex: 3, start: after.indexOf("@"), end: after.length }] });
  let id = 0;
  const { draft } = await decodeMobileDraft(wire, "profile", files, undefined, () => `inline-${++id}`, signal);
  expect(draft.atoms).toMatchObject([{ kind: "file-quote", sourceSessionId: "s", text: "source note", pairedPadding: { before: 1, after: 2 } },
    { kind: "pasted-text", text: "one\ntwo" }]);
  expect(draft.text).toContain("\n\n⟦Quote from File⟧\n\n");
  expect(draft.mentions.map(({ start, end }) => draft.text.slice(start, end))).toEqual(["@Guide.md:8–9", "@Case notes"]);
  const input = mobileComposerInput(draft);
  expect(input.parts.slice(1).map(part => part.content.case)).toEqual(["workspaceMention", "artifactMention"]);
  const sentText = input.parts.flatMap(part => part.content.case === "text" ? [part.content.value] : []).join("");
  expect(input.mentionRanges.map(({ start, end }) => sentText.slice(start, end))).toEqual(["@Guide.md:8–9", "@Case notes"]);
  const restored = cloneMobileComposerDraft(draft);
  expect(mobileComposerDraftsEqual(draft, restored)).toBe(true);
  expect(await encodeMobileDraft(restored, "profile", files, signal)).toEqual(wire);
  wire.artifactMentions[0]!.textSpanIndex = undefined;
  expect(() => pairedDraftBytes("s", wire)).toThrow(LocalOnlyDraft);
  await expect(decodeMobileDraft(wire, "profile", files, undefined, () => `inline-${++id}`, signal)).rejects.toBeInstanceOf(LocalOnlyDraft);
});

it("restores mixed paired references and sends original artifact IDs and source tasks", async () => {
  const files = new MobileAttachmentFiles(), signal = new AbortController().signal;
  const label = "Review notes", tag = `@${label}`, text = `  🔎 ${tag}\n${tag} with ${tag}  `;
  const first = text.indexOf(tag), last = text.lastIndexOf(tag), middle = text.indexOf(tag, first + 1);
  const at = (offset: number) => ({ label, start: offset - 2, end: offset + tag.length - 2 });
  const wire = create(PairedComposerDraftSchema, { spans: [{ value: { case: "text", value: text } }],
    artifactMentions: [{ artifactId: "artifact-a", sourceSessionId: "source-a", ...at(first) },
      { artifactId: "artifact-b", sourceSessionId: "source-b", ...at(last) }],
    sessionMentions: [{ sessionId: "task-lookup", ...at(middle) }] });
  let id = 0;
  const { draft } = await decodeMobileDraft(wire, "profile", files, undefined, () => `mention-${++id}`, signal);
  expect(draft.text).toBe(text);
  expect(await encodeMobileDraft(draft, "profile", files, signal)).toEqual(wire);
  const input = mobileComposerInput(draft);
  expect(input.parts.slice(1).map(part => part.content)).toMatchObject([
    { case: "artifactMention", value: { artifactId: "artifact-a", sourceSessionId: "source-a" } },
    { case: "sessionMention", value: { sessionId: "task-lookup" } },
    { case: "artifactMention", value: { artifactId: "artifact-b", sourceSessionId: "source-b" } }
  ]);
  expect(input.mentionRanges.map(({ start, end }) => text.slice(start, end))).toEqual([tag, tag, tag]);
  wire.artifactMentions[1]!.start = wire.sessionMentions[0]!.start;
  expect(() => pairedDraftBytes("destination", wire)).toThrow(LocalOnlyDraft);
});

it.each(["src tree", "src tree\\"])("sends the original paired workspace directory %s and an exact file line range", async path => {
  const files = new MobileAttachmentFiles(), signal = new AbortController().signal;
  const dirToken = `@${path}/`, fileToken = "@guide file.md:21–27", text = `🔎 ${dirToken}\nRead ${fileToken}`;
  const directory = text.indexOf(dirToken), file = text.indexOf(fileToken);
  const wire = create(PairedComposerDraftSchema, { spans: [{ value: { case: "text", value: text } }],
    workspaceMentions: [{ workspaceId: "work", relativePath: path, label: path, directory: true,
      start: directory, end: directory + dirToken.length },
    { workspaceId: "work", relativePath: `${path}/guide file.md`, label: "guide file.md", lineRange: { startLine: 21, endLine: 27 },
      start: file, end: file + fileToken.length }] });
  let id = 0;
  const { draft } = await decodeMobileDraft(wire, "profile", files, undefined, () => `mention-${++id}`, signal);
  expect(draft.text).toBe(text);
  expect(await encodeMobileDraft(draft, "profile", files, signal)).toEqual(wire);
  expect(mobileComposerInput(draft).parts.slice(1).map(part => part.content)).toMatchObject([
    { case: "workspaceMention", value: { workspaceId: "work", relativePath: path, directory: true } },
    { case: "workspaceMention", value: { workspaceId: "work", relativePath: `${path}/guide file.md`, directory: false,
      lineRange: { startLine: 21, endLine: 27 } } }
  ]);
});

it("sends a paired resource with its original revision and full unsigned version", async () => {
  const files = new MobileAttachmentFiles(), signal = new AbortController().signal;
  const text = "Use 🔎 @Release plan", label = "Release plan";
  const wire = create(PairedComposerDraftSchema, { spans: [{ value: { case: "text", value: text } }],
    resourceMentions: [{ resourceId: "release", discoveredRevision: "sha256:original", resourceVersion: 9007199254740993n,
      runtimeGeneration: 7n, label, start: text.indexOf("@"), end: text.length }] });
  const { draft } = await decodeMobileDraft(wire, "profile", files, undefined, () => "resource-mention", signal);
  expect(draft.text).toBe(text);
  expect(await encodeMobileDraft(draft, "profile", files, signal)).toEqual(wire);
  expect(mobileComposerInput(draft).parts[1]?.content).toMatchObject({ case: "resourceMention", value: {
    resourceId: "release", discoveredRevision: "sha256:original", resourceVersion: 9007199254740993n, runtimeGeneration: 7n
  } });
  expect(() => pairedDraftBytes(undefined, wire)).toThrow(LocalOnlyDraft);
});

it.each(["src/main.ts", "src\\main.ts"])("round-trips file snippet paths for %s and annotated attachments on mobile", async sourcePath => {
  const stored = new Map<string, Uint8Array>();
  const driver: MobileAttachmentFileDriver = {
    pick: async () => ({ canceled: true, files: [] }),
    stage: async () => { throw new Error("unused"); },
    stageBytes: async (profileId, attachmentId, bytes) => {
      const copy = Uint8Array.from(bytes);
      stored.set(`${profileId}:${attachmentId}`, copy);
      return { uri: `file:///${attachmentId}`, byteSize: copy.byteLength, bytes: copy };
    },
    read: async (profileId, attachmentId) => {
      const copy = stored.get(`${profileId}:${attachmentId}`);
      if (!copy) throw new Error("missing");
      return { uri: `file:///${attachmentId}`, byteSize: copy.byteLength, bytes: Uint8Array.from(copy) };
    },
    remove: async (profileId, attachmentId) => { stored.delete(`${profileId}:${attachmentId}`); },
    clearProfile: async () => { stored.clear(); }
  };
  const files = new MobileAttachmentFiles(driver, async bytes => createHash("sha256").update(bytes).digest("hex"), () => 12345);
  const policy = { images: true, files: true, maximumItems: 20, maximumBytes: 10 * 1024 * 1024, imageMediaTypes: [], fileMediaTypes: [] };
  const signal = new AbortController().signal;
  const wire = create(PairedComposerDraftSchema, {
    spans: [
      { value: { case: "text", value: "Check\n\n" } },
      { value: { case: "fileQuote", value: { sourceSessionId: "task-1", sourcePath, excerpt: "return ok;", startLine: 12, endLine: 15 } } }
    ],
    files: [create(ComposerDraftFileSchema, {
      name: "annotated.png",
      mediaType: "image/png",
      data: Uint8Array.of(137, 80, 78, 71, 1),
      annotation: create(ComposerDraftImageAnnotationSchema, {
        sourceName: "raw.jpg",
        sourceMediaType: "image/jpeg",
        sourceData: Uint8Array.of(255, 216, 255, 2),
        strokes: [{ points: [{ x: 0.1, y: 0.2 }, { x: 0.9, y: 0.8 }] }]
      })
    })]
  });
  let seq = 0;
  const { draft, discard } = await decodeMobileDraft(wire, "profile-1", files, policy, () => `id-${++seq}`, signal);
  expect(draft.atoms).toMatchObject([{
    kind: "file-quote", sourceSessionId: "task-1", sourcePath, text: "return ok;", startLine: 12, endLine: 15
  }]);
  expect(draft.attachments).toHaveLength(1);
  expect(draft.attachments[0]!.annotation?.source.fileName).toBe("raw.jpg");
  expect(draft.attachments[0]!.annotation?.strokes).toEqual([{ points: [{ x: 0.1, y: 0.2 }, { x: 0.9, y: 0.8 }] }]);
  expect(stored.size).toBe(2);
  const serializedPart = mobileComposerInput({ ...draft, attachments: [] }).parts[0]?.content;
  expect(serializedPart?.case === "text" ? serializedPart.value : "").toContain(`— source: ${sourcePath}:12-15`);
  expect(await encodeMobileDraft(draft, "profile-1", files, signal)).toEqual(wire);
  await discard();
  expect(stored.size).toBe(0);

  const rich = create(PairedComposerDraftSchema, { files: [{ name: wire.files[0]!.name, mediaType: "image/png", data: wire.files[0]!.data, annotation: {
    sourceName: wire.files[0]!.annotation!.sourceName, sourceMediaType: wire.files[0]!.annotation!.sourceMediaType,
      sourceData: wire.files[0]!.annotation!.sourceData, strokes: [
      { kind: "ellipse", ink: "green", size: 2, filled: true, points: [{ x: 0.4, y: 0.35 }, { x: 0.6, y: 0.7 }] },
      { kind: "crop", fitted: true, points: [{ x: 0.3, y: 0.2 }, { x: 0.9, y: 0.8 }] }
    ] } }] });
  const marked = await decodeMobileDraft(rich, "profile-1", files, policy, () => `rich-${++seq}`, signal);
  expect(marked.draft.attachments[0]?.annotation?.strokes).toMatchObject([{ kind: "ellipse", filled: true }, { kind: "crop", fitted: true }]);
  expect(await encodeMobileDraft(marked.draft, "profile-1", files, signal)).toEqual(rich);
  await marked.discard();
  expect(stored.size).toBe(0);

  rich.files[0]!.annotation!.strokes.shift();
  await expect(decodeMobileDraft(rich, "profile-1", files, policy, () => `orphan-${++seq}`, signal)).rejects.toThrow(LocalOnlyDraft);
  expect(stored.size).toBe(0);

  // Invalid annotation cleans up staged visible bytes without leaking storage.
  const badWire = create(PairedComposerDraftSchema, {
    files: [create(ComposerDraftFileSchema, {
      name: "annotated.png", mediaType: "image/png", data: Uint8Array.of(1, 2),
      annotation: create(ComposerDraftImageAnnotationSchema, {
        sourceName: "anim.gif", sourceMediaType: "image/gif", sourceData: Uint8Array.of(71, 73, 70),
        strokes: [{ points: [{ x: 0.5, y: 0.5 }] }]
      })
    })]
  });
  await expect(decodeMobileDraft(badWire, "profile-1", files, policy, () => `bad-${++seq}`, signal)).rejects.toThrow(LocalOnlyDraft);
  expect(stored.size).toBe(0);
});

it.each([
  ["#/tasks/task-2", "#/projects/proj-1"],
  ["joko://task/task-2?server=node", "joko://project/proj-1?server=node"]
] as const)("round-trips Partner reply/todo quotes and session/project/directory route references on mobile with %s", async (href, projectHref) => {
  const signal = new AbortController().signal;
  const files = {
    readOwnedBytes: async () => { throw new Error("unused"); },
    digestOwnedBytes: async () => { throw new Error("unused"); },
    stageVerifiedBytes: async () => { throw new Error("unused"); },
    stageOwnedBytes: async () => { throw new Error("unused"); },
    removeOwnedBytes: async () => undefined,
    remove: async () => undefined
  } as unknown as MobileAttachmentFiles;
  const wire = create(PairedComposerDraftSchema, {
    spans: [
      { value: { case: "text", value: "Check " } },
      { value: { case: "routeReference", value: create(ComposerDraftRouteReferenceSchema, {
        kind: "session", targetId: "task-2", href, display: "Release checklist", serialized: "[Release checklist](" + href + ")"
      }) } },
      { value: { case: "text", value: " / " } },
      { value: { case: "routeReference", value: create(ComposerDraftRouteReferenceSchema, {
        kind: "project", targetId: "proj-1", href: projectHref, display: "Core", serialized: projectHref
      }) } },
      { value: { case: "text", value: " / " } },
      { value: { case: "routeReference", value: create(ComposerDraftRouteReferenceSchema, {
        kind: "path", targetId: "ws-1", relativePath: "src/components", directory: true
      }) } }
    ],
    replyQuote: create(ComposerDraftPartnerReplyQuoteSchema, {
      generation: 2n,
      eventId: "evt-1",
      messageId: "msg-1",
      role: "user",
      excerpt: "Check release notes"
    }),
    todoQuote: create(ComposerDraftPartnerTodoQuoteSchema, {
      partnerId: "partner-1",
      todoId: "todo-9",
      revision: 4n,
      title: "Verify draft fidelity"
    })
  });
  let seq = 0;
  const { draft } = await decodeMobileDraft(wire, "profile-1", files, undefined, () => `atom-${++seq}`, signal);
  expect(draft.atoms).toMatchObject([
    { kind: "route-reference", routeKind: "session", sessionId: "task-2", displayText: "Release checklist", serialized: "[Release checklist](" + href + ")" },
    { kind: "route-reference", routeKind: "project", projectId: "proj-1", displayText: "Core", serialized: projectHref },
    { kind: "route-reference", routeKind: "path", workspaceId: "ws-1", relativePath: "src/components", directory: true, serialized: "@src/components" }
  ]);
  expect(draft.replyQuote).toEqual({ generation: "2", eventId: "evt-1", messageId: "msg-1", role: "user", excerpt: "Check release notes" });
  expect(draft.todoQuote).toEqual({ partnerId: "partner-1", todoId: "todo-9", revision: "4", title: "Verify draft fidelity" });
  expect(await encodeMobileDraft(draft, "profile-1", files, signal)).toEqual(wire);

  // Cross-task anchored message links without whole-message authority and non-directory file path atoms remain local-only.
  const crossAnchored = {
    ...draft,
    replyQuote: undefined,
    todoQuote: undefined,
    text: "#/tasks/task-2?message=m1&event=e1",
    atoms: [{
      kind: "route-reference" as const,
      routeKind: "session" as const,
      atomId: "a1",
      href: "#/tasks/task-2?message=m1&event=e1",
      serialized: "#/tasks/task-2?message=m1&event=e1",
      displayText: "m1",
      sessionId: "task-2",
      messageId: "m1",
      eventId: "e1",
      start: 0,
      end: "#/tasks/task-2?message=m1&event=e1".length
    }]
  };
  await expect(encodeMobileDraft(crossAnchored, "profile-1", files, signal)).rejects.toBeInstanceOf(LocalOnlyDraft);

  const filePathAtom = {
    ...draft,
    replyQuote: undefined,
    todoQuote: undefined,
    text: "@src/index.ts",
    atoms: [{
      kind: "route-reference" as const,
      routeKind: "path" as const,
      atomId: "a2",
      workspaceId: "ws-1",
      relativePath: "src/index.ts",
      directory: false,
      serialized: "@src/index.ts",
      displayText: "src/index.ts",
      start: 0,
      end: "@src/index.ts".length
    }]
  };
  await expect(encodeMobileDraft(filePathAtom, "profile-1", files, signal)).rejects.toBeInstanceOf(LocalOnlyDraft);
});

it("round-trips voiceDictation through paired mobile drafts and preserves absence on plain text", async () => {
  const signal = new AbortController().signal;
  const files = {
    readBase64: async () => "",
    saveBase64: async () => "file:///unused",
    remove: async () => undefined
  } as unknown as MobileAttachmentFiles;
  const dictatedWire = create(PairedComposerDraftSchema, {
    spans: [{ value: { case: "text", value: "dictated mobile message" } }],
    voiceDictation: true
  });
  const { draft } = await decodeMobileDraft(dictatedWire, "profile-1", files, undefined, () => "atom-1", signal);
  expect(draft.voiceDictation).toBe(true);
  expect(await encodeMobileDraft(draft, "profile-1", files, signal)).toEqual(dictatedWire);

  const plainWire = create(PairedComposerDraftSchema, {
    spans: [{ value: { case: "text", value: "plain typed mobile message" } }]
  });
  const plainDecoded = await decodeMobileDraft(plainWire, "profile-1", files, undefined, () => "atom-2", signal);
  expect(plainDecoded.draft.voiceDictation).toBeUndefined();
  expect(await encodeMobileDraft(plainDecoded.draft, "profile-1", files, signal)).toEqual(plainWire);
});
