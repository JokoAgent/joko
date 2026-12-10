import { create } from "@bufbuild/protobuf";
import type { JSONContent } from "@tiptap/core";
import { appendPairedDraftText, ComposerDraftFileSchema, ComposerDraftSpanSchema, LocalOnlyDraft,
  PairedComposerDraftSchema, pairedDraftFileBytes, pairedDraftFileCount, taskMessageReferenceHref, type PairedComposerDraft } from "@joko/contracts";
import { composerDocumentPlainText, normalizeComposerDocument, plainTextToComposerDocument, serializeComposerDocument } from "./composer-quote-document.js";
import type { ComposerDraft, DeliveryMode } from "./model.js";
import type { ComposerAttachmentPolicy } from "./components/composer-behavior.js";
import { randomUuid } from "./web-crypto.js";

export async function encodeWebDraft(source: ComposerDraft, signal: AbortSignal) {
  if (source.replyQuote || source.todoQuote || source.builtinSkillIntent || source.extraDirectoryIds !== undefined
    || source.browserComments?.length || source.mentions.length || source.inlineMentionRanges?.length
    || source.attachments.length > pairedDraftFileCount || source.attachments.reduce((n, a) => n + a.file.size, 0) > pairedDraftFileBytes) throw new LocalOnlyDraft();
  const body = create(PairedComposerDraftSchema);
  const blocks = (source.editorDocument ?? plainTextToComposerDocument(source.text)).content ?? [];
  for (const [i, block] of blocks.entries()) {
    if (i) appendPairedDraftText(body, "\n");
    if (block.type === "orderedList" || block.type === "bulletList") {
      const doc = { type: "doc", content: [block] }, plain = serializeComposerDocument(doc).text;
      if (JSON.stringify(normalizeComposerDocument(doc)) !== JSON.stringify(plainTextToComposerDocument(plain))) throw new LocalOnlyDraft();
      appendPairedDraftText(body, plain);
      continue;
    }
    if (block.type !== "paragraph") throw new LocalOnlyDraft();
    for (const node of block.content ?? []) {
      const a = node.attrs;
      if (node.marks?.length) throw new LocalOnlyDraft();
      if (node.type === "text") appendPairedDraftText(body, node.text ?? "");
      else if (node.type === "hardBreak") appendPairedDraftText(body, "\n");
      else if (node.type === "composerPastedText" && typeof a?.text === "string") {
        body.spans.push(create(ComposerDraftSpanSchema, { value: { case: "pastedText", value: a.text } }));
      } else if (node.type === "composerQuote" && a?.kind === "message" && a.sourceEventId) {
        body.spans.push(create(ComposerDraftSpanSchema, { value: { case: "reference", value: {
          sourceSessionId: a.sessionId, messageId: a.messageId, eventId: a.sourceEventId, label: a.role, role: a.role, excerpt: a.text
        } } }));
      } else if (node.type === "composerRouteReference" && a?.kind === "session" && a.sourceMessageId && a.sourceEventId) {
        const ref = { sourceSessionId: a.reference, messageId: a.sourceMessageId, eventId: a.sourceEventId, label: a.display };
        if (a.serialized !== taskMessageReferenceHref(ref) || a.href !== a.serialized) throw new LocalOnlyDraft();
        body.spans.push(create(ComposerDraftSpanSchema, { value: { case: "reference", value: ref } }));
      } else throw new LocalOnlyDraft();
    }
  }
  for (const item of source.attachments) {
    signal.throwIfAborted();
    if (item.annotationStrokes?.length) throw new LocalOnlyDraft();
    const mediaType = item.file.type || "application/octet-stream";
    if ((item.kind === "image") !== mediaType.startsWith("image/")) throw new LocalOnlyDraft();
    body.files.push(create(ComposerDraftFileSchema, { name: item.file.name, mediaType, data: new Uint8Array(await item.file.arrayBuffer()) }));
  }
  return body.spans.length || body.files.length ? body : undefined;
}

export async function encodeNewComposerDraft(source: ComposerDraft, signal: AbortSignal) {
  const body = await encodeWebDraft(source, signal);
  if (body?.spans.some(span => span.value.case === "reference")) throw new LocalOnlyDraft();
  const spans = body && create(PairedComposerDraftSchema, { spans: body.spans });
  const restored = decodeWebDraft(spans, "prompt", { images: false, files: false });
  if (source.text !== restored.text || JSON.stringify(normalizeComposerDocument(source.editorDocument, source.text))
    !== JSON.stringify(restored.editorDocument)) throw new LocalOnlyDraft();
  return body;
}

export function decodeWebDraft(body: PairedComposerDraft | undefined, deliveryMode: DeliveryMode, policy: ComposerAttachmentPolicy): ComposerDraft {
  const blocks: JSONContent[] = [], inline: JSONContent[] = [];
  for (const { value } of body?.spans ?? []) {
    if (value.case === "text") {
      for (const [i, text] of value.value.split("\n").entries()) {
        if (i) blocks.push({ type: "paragraph", content: inline.splice(0) });
        if (text) inline.push({ type: "text", text });
      }
    } else if (value.case === "pastedText") {
      inline.push({ type: "composerPastedText", attrs: { text: value.value, display: value.value.split("\n")[0]?.slice(0, 80) || "…" } });
    } else if (value.case === "reference") {
      const ref = value.value, href = taskMessageReferenceHref(ref);
      inline.push(ref.excerpt === undefined ? { type: "composerRouteReference", attrs: {
        kind: "session", display: ref.label, serialized: href, href, reference: ref.sourceSessionId,
        sourceMessageId: ref.messageId, sourceEventId: ref.eventId
      } } : { type: "composerQuote", attrs: { id: randomUuid(), kind: "message", text: ref.excerpt,
        sessionId: ref.sourceSessionId, messageId: ref.messageId, sourceEventId: ref.eventId, role: ref.role } });
    } else throw new LocalOnlyDraft();
  }
  const editorDocument = normalizeComposerDocument({ type: "doc", content: [...blocks, { type: "paragraph", content: inline }] });
  const files = body?.files ?? [];
  if (policy.maximumItems !== undefined && files.length > policy.maximumItems) throw new LocalOnlyDraft();
  const attachments = files.map(item => {
    const kind = item.mediaType.startsWith("image/") ? "image" as const : "file" as const;
    if (!(kind === "image" ? policy.images : policy.files) || policy.maximumBytes !== undefined && item.data.length > policy.maximumBytes) throw new LocalOnlyDraft();
    return { kind, id: randomUuid(), file: new File([Uint8Array.from(item.data)], item.name, { type: item.mediaType }) };
  });
  return { text: composerDocumentPlainText(editorDocument), editorDocument, attachments, deliveryMode, mentions: [] };
}
