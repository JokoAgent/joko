import { create } from "@bufbuild/protobuf";
import {
  ComposerDraftFileSchema,
  ComposerDraftImageAnnotationSchema,
  ComposerDraftPartnerReplyQuoteSchema,
  ComposerDraftPartnerTodoQuoteSchema,
  ComposerDraftRouteReferenceSchema,
  LocalOnlyDraft,
  PairedComposerDraftSchema,
  pairedDraftBytes,
  pairedDraftFileBytes
} from "@joko/contracts";
import { expect, it } from "vitest";
import { composerDocumentQuotes, serializeComposerDocument } from "./composer-quote-document.js";
import { editImageAttachment } from "./image-attachment.js";
import { decodeWebDraft, encodeNewComposerDraft, encodeWebDraft } from "./paired-composer-draft.js";
import { parseSelectionQuoteMessage } from "./selection-quote.js";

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

it("keeps typed task identities for repeated labels across multiline new and existing drafts", async () => {
  const token = '@"Earlier task"';
  const label = "Earlier task";
  const text = `Compare 🎨 ${token}\nwith ${token}`;
  const from = [text.indexOf(token), text.lastIndexOf(token)];
  const mentions = ["first", "second"].map(reference => ({ id: reference, kind: "session" as const, reference, label, token }));
  const source = { text, mentions, deliveryMode: "prompt" as const, attachments: [], inlineMentionRanges: mentions.map((mention, i) => ({
    mentionId: mention.id, from: from[i]!, to: from[i]! + token.length
  })) };
  const signal = new AbortController().signal;
  const wireText = `Compare 🎨 @${label}\nwith @${label}`;
  const wire = await encodeNewComposerDraft(source, signal);
  expect(wire?.spans).toMatchObject([{ value: { case: "text", value: wireText } }]);
  expect(wire?.sessionMentions).toMatchObject([wireText.indexOf(`@${label}`), wireText.lastIndexOf(`@${label}`)].map((start, i) => ({
    label, sessionId: mentions[i]!.reference, start, end: start + label.length + 1
  })));
  const restored = decodeWebDraft(wire, "prompt", { images: false, files: false });
  expect(restored.text).toBe(text);
  expect(restored.mentions.map(value => value.reference)).toEqual(["first", "second"]);
  expect(restored.inlineMentionRanges?.map(({ mentionId, ...range }) => [restored.mentions.find(value => value.id === mentionId)?.reference, range]))
    .toEqual([["first", { from: from[0], to: from[0]! + token.length }], ["second", { from: from[1], to: from[1]! + token.length }]]);
  expect(await encodeWebDraft(restored, signal)).toEqual(wire);
  await expect(encodeNewComposerDraft({ ...source, inlineMentionRanges: source.inlineMentionRanges.slice(1) }, signal)).rejects.toBeInstanceOf(LocalOnlyDraft);
});

it("preserves indexed mentions on both sides of selection and pasted-text atoms", async () => {
  const first = "Look 🎨 @Case notes ", second = " continue in @guide file.md:21–27\n";
  const last = " with @Background task";
  const wire = create(PairedComposerDraftSchema, { spans: [
    { value: { case: "text", value: first } },
    { value: { case: "reference", value: { sourceSessionId: "source", messageId: "m", eventId: "e", label: "user", role: "user", excerpt: "copied selection" } } },
    { value: { case: "text", value: second } },
    { value: { case: "pastedText", value: "pasted\nblock" } },
    { value: { case: "text", value: last } }
  ], artifactMentions: [{ artifactId: "notes", sourceSessionId: "source", label: "Case notes", textSpanIndex: 0, start: first.indexOf("@"), end: first.length - 1 }],
    workspaceMentions: [{ workspaceId: "work", relativePath: "src/guide file.md", label: "guide file.md",
      lineRange: { startLine: 21, endLine: 27 }, textSpanIndex: 2, start: second.indexOf("@"), end: second.length - 1 }],
    sessionMentions: [{ sessionId: "background", label: "Background task", textSpanIndex: 4, start: last.indexOf("@"), end: last.length }]
  });
  const restored = decodeWebDraft(wire, "prompt", { images: false, files: false });
  expect(restored.text).toBe('Look 🎨 @"Case notes" \n continue in @"src/guide file.md":21–27\npasted\nblock with @"Background task"');
  expect(composerDocumentQuotes(restored.editorDocument)).toMatchObject([{ kind: "message", text: "copied selection", sourceEventId: "e" }]);
  const sent = serializeComposerDocument(restored.editorDocument, restored.inlineMentionRanges);
  expect(sent.mentionRanges?.map(({ start, end }) => sent.text.slice(start, end)))
    .toEqual(['@"Case notes"', '@"src/guide file.md":21–27', '@"Background task"']);
  const signal = new AbortController().signal;
  expect(await encodeWebDraft(restored, signal)).toEqual(wire);
  expect(await encodeNewComposerDraft(restored, signal)).toEqual(wire);
  expect(() => pairedDraftBytes(undefined, wire)).not.toThrow();
  wire.workspaceMentions[0]!.textSpanIndex = 1;
  expect(() => pairedDraftBytes(undefined, wire)).toThrow(LocalOnlyDraft);
  expect(() => decodeWebDraft(wire, "prompt", { images: false, files: false })).toThrow(LocalOnlyDraft);
});

it("keeps original artifact owners when the draft mixes equal artifact and task labels", async () => {
  const label = "Review notes", wireToken = `@${label}`, token = `@"${label}"`;
  const text = `🔎 ${wireToken}\n${wireToken} with ${wireToken}`;
  const first = text.indexOf(wireToken), last = text.lastIndexOf(wireToken), middle = text.indexOf(wireToken, first + 1);
  const at = (start: number) => ({ label, start, end: start + wireToken.length });
  const wire = create(PairedComposerDraftSchema, {
    spans: [{ value: { case: "text", value: text } }],
    sessionMentions: [{ sessionId: "task-lookup", ...at(middle) }],
    artifactMentions: [{ artifactId: "artifact-a", sourceSessionId: "source-a", ...at(first) },
      { artifactId: "artifact-b", sourceSessionId: "source-b", ...at(last) }]
  });
  const decoded = decodeWebDraft(wire, "prompt", { images: false, files: false });
  expect(decoded.text).toBe(text.replaceAll(wireToken, token));
  expect(decoded.mentions).toMatchObject([{ kind: "artifact", reference: "artifact-a", sourceSessionId: "source-a" },
    { kind: "session", reference: "task-lookup" }, { kind: "artifact", reference: "artifact-b", sourceSessionId: "source-b" }]);
  expect(decoded.inlineMentionRanges?.map(({ from, to }) => decoded.text.slice(from, to))).toEqual([token, token, token]);
  const signal = new AbortController().signal;
  expect(await encodeWebDraft(decoded, signal)).toEqual(wire);
  expect(await encodeNewComposerDraft(decoded, signal)).toEqual(wire);
});

it.each(["src tree", "src tree\\"])("keeps workspace ownership, directory %s and an exact file line range across paired drafts", async path => {
  const treeToken = `@${path}/`, fileToken = "@guide file.md:21–27", text = `🔎 ${treeToken}\nRead ${fileToken}`;
  const directory = text.indexOf(treeToken), file = text.indexOf(fileToken);
  const wire = create(PairedComposerDraftSchema, {
    spans: [{ value: { case: "text", value: text } }],
    workspaceMentions: [{ workspaceId: "work", relativePath: path, label: path, directory: true,
      start: directory, end: directory + treeToken.length },
    { workspaceId: "work", relativePath: `${path}/guide file.md`, label: "guide file.md", lineRange: { startLine: 21, endLine: 27 },
      start: file, end: file + fileToken.length }]
  });
  const restored = decodeWebDraft(wire, "prompt", { images: false, files: false });
  expect(restored.text).toBe(`🔎 @"${path}/"\nRead @"${path}/guide file.md":21–27`);
  expect(restored.mentions).toMatchObject([{ kind: "workspace", workspaceId: "work", directory: true, reference: path },
    { kind: "workspace", workspaceId: "work", reference: `${path}/guide file.md`, lineRange: { startLine: 21, endLine: 27 } }]);
  const signal = new AbortController().signal;
  expect(await encodeWebDraft(restored, signal)).toEqual(wire);
  expect(await encodeNewComposerDraft(restored, signal)).toEqual(wire);
  wire.workspaceMentions[1]!.relativePath = "src tree/../private.md";
  expect(() => pairedDraftBytes("task", wire)).toThrow(LocalOnlyDraft);
});

it("keeps an exact resource revision, version and generation in the original task draft", async () => {
  const text = "Use 🔎 @Release plan", label = "Release plan";
  const wire = create(PairedComposerDraftSchema, { spans: [{ value: { case: "text", value: text } }],
    resourceMentions: [{ resourceId: "release", discoveredRevision: "sha256:original", resourceVersion: 9007199254740993n,
      runtimeGeneration: 7n, label, start: text.indexOf("@"), end: text.length }] });
  const restored = decodeWebDraft(wire, "prompt", { images: false, files: false });
  expect(restored.text).toBe('Use 🔎 @"Release plan"');
  expect(restored.mentions).toMatchObject([{ kind: "resource", reference: "release", label,
    discoveredRevision: "sha256:original", resourceVersion: "9007199254740993", runtimeGeneration: 7 }]);
  const signal = new AbortController().signal;
  expect(await encodeWebDraft(restored, signal)).toEqual(wire);
  expect(() => pairedDraftBytes("task", wire)).not.toThrow();
  await expect(encodeNewComposerDraft(restored, signal)).rejects.toBeInstanceOf(LocalOnlyDraft);
});

it.each(["src/index.ts", "src\\index.ts"])("preserves file snippet quotes for %s and annotated image attachments across edits", async sourcePath => {
  const strokes = [{ points: [{ x: 0.1, y: 0.25 }, { x: 0.75, y: 0.8 }] }] as const;
  const wire = create(PairedComposerDraftSchema, {
    spans: [
      { value: { case: "text", value: "Review " } },
      { value: { case: "fileQuote", value: { sourceSessionId: "source-task", sourcePath, excerpt: "export const n = 1;", startLine: 4, endLine: 6 } } }
    ],
    files: [create(ComposerDraftFileSchema, {
      name: "shot.png",
      mediaType: "image/png",
      data: Uint8Array.of(137, 80, 78, 71),
      annotation: create(ComposerDraftImageAnnotationSchema, {
        sourceName: "shot.jpg",
        sourceMediaType: "image/jpeg",
        sourceData: Uint8Array.of(255, 216, 255),
        strokes: [{ points: [{ x: 0.1, y: 0.25 }, { x: 0.75, y: 0.8 }] }]
      })
    })]
  });
  expect(() => pairedDraftBytes("target-task", wire)).not.toThrow();
  expect(() => pairedDraftBytes(undefined, wire)).not.toThrow();

  const decoded = decodeWebDraft(wire, "prompt", { images: true, files: true });
  expect(composerDocumentQuotes(decoded.editorDocument)).toMatchObject([{
    kind: "file", sessionId: "source-task", sourcePath, text: "export const n = 1;", startLine: 4, endLine: 6
  }]);
  const dispatched = serializeComposerDocument(decoded.editorDocument);
  expect(parseSelectionQuoteMessage(dispatched.text, dispatched.quotesEncoded).quotes).toMatchObject([{ kind: "file", sourcePath, startLine: 4, endLine: 6 }]);
  expect(decoded.attachments).toHaveLength(1);
  expect(decoded.attachments[0]!.file.name).toBe("shot.jpg");
  expect(decoded.attachments[0]!.file.type).toBe("image/jpeg");
  expect(decoded.attachments[0]!.annotationStrokes).toEqual(strokes);
  expect(decoded.attachments[0]!.renderedAnnotation?.name).toBe("shot.png");

  // Lossless bit-for-bit round-trip without re-burning when strokes are unchanged.
  const signal = new AbortController().signal;
  expect(await encodeWebDraft(decoded, signal)).toEqual(wire);
  expect(await encodeNewComposerDraft(decoded, signal)).toEqual(wire);

  const markedWire = create(PairedComposerDraftSchema, { files: [{ name: wire.files[0]!.name, mediaType: "image/png", data: wire.files[0]!.data, annotation: {
    sourceName: wire.files[0]!.annotation!.sourceName, sourceMediaType: wire.files[0]!.annotation!.sourceMediaType,
      sourceData: wire.files[0]!.annotation!.sourceData, strokes: [
      { kind: "text", ink: "blue", text: "Owner label", size: 0, points: [{ x: 0.3, y: 0.5 }] },
      { kind: "crop", fitted: true, points: [{ x: 0.1, y: 0.2 }, { x: 0.85, y: 0.8 }] }
    ] } }] });
  const marked = decodeWebDraft(markedWire, "prompt", { images: true, files: true });
  expect(await encodeNewComposerDraft(marked, signal)).toEqual(markedWire);
  const old = marked.attachments[0]!;
  const changed = editImageAttachment(marked.attachments, old, old.annotationStrokes!.map(stroke =>
    stroke.kind === "text" ? { ...stroke, text: "Later label" } : stroke));
  expect(changed[0]!.renderedAnnotation).toBeUndefined();
  expect(() => editImageAttachment(changed, old, [])).toThrow("changed");

  // Editing strokes invalidates cached rendered bytes and invokes materializeImage on next encode.
  const editedStrokes = [{ points: [{ x: 0.2, y: 0.3 }] }] as const;
  const editedAttachments = editImageAttachment(decoded.attachments, decoded.attachments[0]!, editedStrokes);
  expect(editedAttachments[0]!.renderedAnnotation).toBeUndefined();
  const reburned = new File([Uint8Array.of(1, 2, 3, 4)], "shot.png", { type: "image/png" });
  const encodedEdited = await encodeWebDraft({ ...decoded, attachments: editedAttachments }, signal, {
    materializeImage: async () => reburned
  });
  expect(encodedEdited?.files[0]?.data).toEqual(Uint8Array.of(1, 2, 3, 4));
  expect(encodedEdited?.files[0]?.annotation?.strokes).toMatchObject([{ points: [{ x: 0.2, y: 0.3 }] }]);

  // Combined rendered + source bytes exceeding 20 MiB fail closed as LocalOnlyDraft.
  const huge = new Uint8Array(Math.floor(pairedDraftFileBytes / 2) + 1024);
  const oversized = create(PairedComposerDraftSchema, {
    files: [create(ComposerDraftFileSchema, {
      name: "big.png", mediaType: "image/png", data: huge,
      annotation: create(ComposerDraftImageAnnotationSchema, {
        sourceName: "big.jpg", sourceMediaType: "image/jpeg", sourceData: huge,
        strokes: [{ points: [{ x: 0.5, y: 0.5 }] }]
      })
    })]
  });
  expect(() => pairedDraftBytes("target-task", oversized)).toThrow(LocalOnlyDraft);
});

it.each([
  ["#/tasks/task-2", "#/projects/proj-1"],
  ["joko://task/task-2?server=node", "joko://project/proj-1?server=node"]
] as const)("round-trips Partner reply/todo quotes and session/project/directory route references on Web with %s", async (href, projectHref) => {
  const signal = new AbortController().signal;
  const routeWire = create(PairedComposerDraftSchema, {
    spans: [
      { value: { case: "text", value: "See " } },
      { value: { case: "routeReference", value: create(ComposerDraftRouteReferenceSchema, {
        kind: "session", targetId: "task-2", href, display: "Release checklist", serialized: "[Release checklist](" + href + ")"
      }) } },
      { value: { case: "text", value: " in " } },
      { value: { case: "routeReference", value: create(ComposerDraftRouteReferenceSchema, {
        kind: "project", targetId: "proj-1", href: projectHref, display: "Core", serialized: "[Core](" + projectHref + ")"
      }) } },
      { value: { case: "text", value: " and " } },
      { value: { case: "routeReference", value: create(ComposerDraftRouteReferenceSchema, {
        kind: "path", targetId: "ws-1", relativePath: "src/components", directory: true
      }) } },
      { value: { case: "text", value: " with @task-2" } }
    ],
    sessionMentions: [{ sessionId: "task-2", label: "task-2", start: 6, end: 13, textSpanIndex: 6 }]
  });
  expect(() => pairedDraftBytes("task-1", routeWire)).not.toThrow();
  expect(() => pairedDraftBytes(undefined, routeWire)).toThrow(LocalOnlyDraft);

  const decodedRoute = decodeWebDraft(routeWire, "prompt", { images: true, files: true });
  expect(decodedRoute.mentions).toMatchObject([{ kind: "session", reference: "task-2", label: "task-2" }]);
  expect(await encodeWebDraft(decodedRoute, signal)).toEqual(routeWire);
  await expect(encodeNewComposerDraft(decodedRoute, signal)).rejects.toBeInstanceOf(LocalOnlyDraft);

  // Plain session + project links without directory paths are allowed on NewComposerScope.
  const newComposerRouteWire = create(PairedComposerDraftSchema, {
    spans: [
      { value: { case: "routeReference", value: create(ComposerDraftRouteReferenceSchema, {
        kind: "session", targetId: "task-2", href, display: "Release checklist", serialized: "[Release checklist](" + href + ")"
      }) } },
      { value: { case: "text", value: " " } },
      { value: { case: "routeReference", value: create(ComposerDraftRouteReferenceSchema, {
        kind: "project", targetId: "proj-1", href: projectHref, display: "Core", serialized: projectHref
      }) } }
    ]
  });
  expect(() => pairedDraftBytes(undefined, newComposerRouteWire)).not.toThrow();
  const decodedNew = decodeWebDraft(newComposerRouteWire, "prompt", { images: true, files: true });
  expect(await encodeNewComposerDraft(decodedNew, signal)).toEqual(newComposerRouteWire);

  // Cross-task anchored message link or resolved semanticText stays local-only and never escalates authority.
  await expect(encodeWebDraft({
    text: "#/tasks/task-2?message=m1&event=e1",
    editorDocument: {
      type: "doc",
      content: [{
        type: "paragraph",
        content: [{
          type: "composerRouteReference",
          attrs: {
            kind: "session",
            display: "Quoted summary",
            href: "#/tasks/task-2?message=m1&event=e1",
            serialized: "#/tasks/task-2?message=m1&event=e1",
            reference: "task-2",
            semanticText: "Hidden body"
          }
        }]
      }]
    },
    attachments: [],
    mentions: [],
    deliveryMode: "prompt"
  }, signal)).rejects.toBeInstanceOf(LocalOnlyDraft);

  // Partner replyQuote + todoQuote round-trip losslessly (even without text spans) and reject NewComposerScope.
  const partnerWire = create(PairedComposerDraftSchema, {
    replyQuote: create(ComposerDraftPartnerReplyQuoteSchema, {
      generation: 3n,
      eventId: "evt-reply-1",
      messageId: "msg-reply-1",
      role: "assistant",
      excerpt: "Let us review the release notes"
    }),
    todoQuote: create(ComposerDraftPartnerTodoQuoteSchema, {
      partnerId: "partner-1",
      todoId: "todo-1",
      revision: 2n,
      title: "Ship parity batch"
    })
  });
  expect(() => pairedDraftBytes("partner-session", partnerWire)).not.toThrow();
  expect(() => pairedDraftBytes(undefined, partnerWire)).toThrow(LocalOnlyDraft);
  const decodedPartner = decodeWebDraft(partnerWire, "prompt", { images: true, files: true });
  expect(decodedPartner.replyQuote).toEqual({
    generation: 3n, eventId: "evt-reply-1", messageId: "msg-reply-1", role: "assistant", excerpt: "Let us review the release notes"
  });
  expect(decodedPartner.todoQuote).toEqual({
    partnerId: "partner-1", todoId: "todo-1", revision: 2n, title: "Ship parity batch"
  });
  expect(await encodeWebDraft(decodedPartner, signal)).toEqual(partnerWire);
  await expect(encodeNewComposerDraft(decodedPartner, signal)).rejects.toBeInstanceOf(LocalOnlyDraft);
});

it("round-trips voiceDictation on paired drafts and rejects non-canonical or textless flags", async () => {
  const signal = new AbortController().signal;
  const dictatedWire = create(PairedComposerDraftSchema, {
    spans: [{ value: { case: "text", value: "voice dictated note" } }],
    voiceDictation: true
  });
  expect(() => pairedDraftBytes("session-1", dictatedWire)).not.toThrow();
  expect(() => pairedDraftBytes(undefined, dictatedWire)).not.toThrow();
  const decoded = decodeWebDraft(dictatedWire, "prompt", { images: true, files: true });
  expect(decoded.voiceDictation).toBe(true);
  expect(await encodeWebDraft(decoded, signal)).toEqual(dictatedWire);
  expect(await encodeNewComposerDraft(decoded, signal)).toEqual(dictatedWire);

  // Explicit false is rejected so wire digests stay canonical (absent === not dictated).
  expect(() => pairedDraftBytes("session-1", create(PairedComposerDraftSchema, {
    spans: [{ value: { case: "text", value: "plain" } }],
    voiceDictation: false
  }))).toThrow(LocalOnlyDraft);
  // Textless draft cannot carry voiceDictation.
  expect(() => pairedDraftBytes("session-1", create(PairedComposerDraftSchema, {
    spans: [{ value: { case: "text", value: "   " } }],
    voiceDictation: true
  }))).toThrow(LocalOnlyDraft);
});
