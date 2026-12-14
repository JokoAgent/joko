import { create } from "@bufbuild/protobuf";
import type { JSONContent } from "@tiptap/core";
import {
  appendPairedDraftText,
  ComposerDraftArtifactMentionSchema,
  ComposerDraftFileSchema,
  ComposerDraftImageAnnotationSchema,
  ComposerDraftResourceMentionSchema,
  ComposerDraftSessionMentionSchema,
  ComposerDraftSpanSchema,
  ComposerDraftWorkspaceMentionSchema,
  isAnnotatablePairedDraftImageMediaType,
  isValidPairedDraftFileQuotePath,
  LocalOnlyDraft,
  PairedComposerDraftSchema,
  pairedDraftAnnotationMaxPoints,
  pairedDraftAnnotationMaxStrokes,
  pairedDraftFileBytes,
  pairedDraftFileCount,
  pairedDraftInlineMentions,
  pairedDraftPlainText,
  pairedDraftSessionMentionToken,
  pairedDraftWorkspaceMentionToken,
  taskMessageReferenceHref,
  type PairedComposerDraft,
  type WorkspaceLineRange
} from "@joko/contracts";
import { composerDocumentPlainText, composerDocumentQuotes, normalizeComposerDocument, plainTextToComposerDocument, serializeComposerDocument } from "./composer-quote-document.js";
import { normalizeImageAnnotationStrokes, sameImageAnnotationStrokes, type ImageAnnotationStroke } from "./image-annotations.js";
import { materializeImageAttachment } from "./image-attachment.js";
import type { AttachmentDraft, ComposerDraft, DeliveryMode } from "./model.js";
import type { ComposerAttachmentPolicy } from "./components/composer-behavior.js";
import { randomUuid } from "./web-crypto.js";
import { normalizeComposerInlineMentionRanges } from "./composer-mention-ranges.js";
import { serializeComposerMentionPath } from "./composer-mention-path.js";

export interface EncodeWebDraftOptions {
  readonly materializeImage?: (attachment: AttachmentDraft, signal: AbortSignal) => Promise<File>;
}

function strokePointCount(strokes: readonly ImageAnnotationStroke[]): number {
  let count = 0;
  for (const stroke of strokes) count += stroke.points.length;
  return count;
}

export async function encodeWebDraft(source: ComposerDraft, signal: AbortSignal, options?: EncodeWebDraftOptions) {
  if (source.replyQuote || source.todoQuote || source.builtinSkillIntent || source.extraDirectoryIds !== undefined
    || source.browserComments?.length || source.mentions.some(mention => mention.kind === "message")
    || source.attachments.length > pairedDraftFileCount) throw new LocalOnlyDraft();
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
      } else if (node.type === "composerQuote" && a?.kind === "file"
        && typeof a.sessionId === "string" && typeof a.sourcePath === "string" && typeof a.text === "string") {
        if (!isValidPairedDraftFileQuotePath(a.sourcePath)) throw new LocalOnlyDraft();
        body.spans.push(create(ComposerDraftSpanSchema, { value: { case: "fileQuote", value: {
          sourceSessionId: a.sessionId,
          sourcePath: a.sourcePath,
          excerpt: a.text,
          ...(typeof a.startLine === "number" ? { startLine: a.startLine } : {}),
          ...(typeof a.endLine === "number" ? { endLine: a.endLine } : {})
        } } }));
      } else if (node.type === "composerRouteReference" && a?.kind === "session" && a.sourceMessageId && a.sourceEventId) {
        const ref = { sourceSessionId: a.reference, messageId: a.sourceMessageId, eventId: a.sourceEventId, label: a.display };
        if (a.serialized !== taskMessageReferenceHref(ref) || a.href !== a.serialized) throw new LocalOnlyDraft();
        body.spans.push(create(ComposerDraftSpanSchema, { value: { case: "reference", value: ref } }));
      } else throw new LocalOnlyDraft();
    }
  }
  if (source.mentions.length || source.inlineMentionRanges?.length) encodeInlineMentions(source, body);
  let totalBytes = 0;
  for (const item of source.attachments) {
    signal.throwIfAborted();
    const mediaType = item.file.type || "application/octet-stream";
    if ((item.kind === "image") !== mediaType.startsWith("image/")) throw new LocalOnlyDraft();
    const strokes = normalizeImageAnnotationStrokes(item.annotationStrokes);
    if (strokes === null) throw new LocalOnlyDraft();
    if (strokes !== undefined) {
      if (item.kind !== "image" || !isAnnotatablePairedDraftImageMediaType(mediaType)
        || strokes.length > pairedDraftAnnotationMaxStrokes || strokePointCount(strokes) > pairedDraftAnnotationMaxPoints) {
        throw new LocalOnlyDraft();
      }
      const sourceBytes = new Uint8Array(await item.file.arrayBuffer());
      signal.throwIfAborted();
      let renderedName: string;
      let renderedMediaType: "image/png" | "image/jpeg";
      let renderedBytes: Uint8Array;
      const cached = item.renderedAnnotation;
      if (cached && cached.data.length > 0 && (cached.mediaType === "image/png" || cached.mediaType === "image/jpeg")
        && sameImageAnnotationStrokes(cached.strokes, strokes)) {
        renderedName = cached.name;
        renderedMediaType = cached.mediaType;
        renderedBytes = Uint8Array.from(cached.data);
      } else {
        let materialized: File;
        try {
          materialized = await (options?.materializeImage ?? materializeImageAttachment)(item, signal);
        } catch {
          throw new LocalOnlyDraft();
        }
        signal.throwIfAborted();
        if (materialized.type !== "image/png" && materialized.type !== "image/jpeg") throw new LocalOnlyDraft();
        renderedName = materialized.name;
        renderedMediaType = materialized.type;
        renderedBytes = new Uint8Array(await materialized.arrayBuffer());
      }
      totalBytes += renderedBytes.byteLength + sourceBytes.byteLength;
      if (totalBytes > pairedDraftFileBytes) throw new LocalOnlyDraft();
      body.files.push(create(ComposerDraftFileSchema, {
        name: renderedName,
        mediaType: renderedMediaType,
        data: renderedBytes,
        annotation: create(ComposerDraftImageAnnotationSchema, {
          sourceName: item.file.name,
          sourceMediaType: mediaType,
          sourceData: sourceBytes,
          strokes: strokes.map(stroke => ({ points: stroke.points.map(point => ({ x: point.x, y: point.y })) }))
        })
      }));
    } else {
      totalBytes += item.file.size;
      if (totalBytes > pairedDraftFileBytes) throw new LocalOnlyDraft();
      body.files.push(create(ComposerDraftFileSchema, { name: item.file.name, mediaType, data: new Uint8Array(await item.file.arrayBuffer()) }));
    }
  }
  return body.spans.length || body.files.length ? body : undefined;
}

export async function encodeNewComposerDraft(source: ComposerDraft, signal: AbortSignal, options?: EncodeWebDraftOptions) {
  const body = await encodeWebDraft(source, signal, options);
  if (body && (body.resourceMentions.length || body.spans.some(span => span.value.case === "reference" && span.value.value.excerpt === undefined))) throw new LocalOnlyDraft();
  // Quote IDs are local editor handles. Reuse them only for this lossless round-trip check.
  const original = normalizeComposerDocument(source.editorDocument, source.text);
  const quotes = composerDocumentQuotes(original);
  let index = 0;
  const restored = decodeDraftDocument(body, () => quotes[index++]?.id ?? randomUuid());
  if (source.text !== composerDocumentPlainText(restored) || JSON.stringify(original) !== JSON.stringify(restored)) throw new LocalOnlyDraft();
  return body;
}

function encodeInlineMentions(source: ComposerDraft, body: PairedComposerDraft): void {
  const raw = pairedDraftPlainText(body);
  const text = raw.trim();
  const ranges = normalizeComposerInlineMentionRanges(source.inlineMentionRanges, text, source.mentions);
  if (!ranges || text !== source.text) throw new LocalOnlyDraft();
  const mentions = new Map(source.mentions.map(value => [value.id, value]));
  const leading = raw.length - raw.trimStart().length;
  let wire = raw.slice(0, leading), cursor = 0;
  for (const { mentionId, from, to } of ranges) {
    const mention = mentions.get(mentionId);
    if (!mention || mention.kind === "message") throw new LocalOnlyDraft();
    wire += text.slice(cursor, from);
    const start = wire.length - leading;
    if (mention.kind === "workspace") {
      const suffix = workspaceLineSuffix(mention.lineRange);
      if (!mention.workspaceId || !mention.label.endsWith(suffix)) throw new LocalOnlyDraft();
      const metadata = { workspaceId: mention.workspaceId, relativePath: mention.reference,
        label: mention.label.slice(0, mention.label.length - suffix.length), directory: mention.directory === true, lineRange: mention.lineRange };
      if (mention.token !== webWorkspaceMentionPresentation(metadata).token) throw new LocalOnlyDraft();
      const token = pairedDraftWorkspaceMentionToken(metadata);
      wire += token;
      body.workspaceMentions.push(create(ComposerDraftWorkspaceMentionSchema, { ...metadata, start, end: start + token.length }));
    } else {
      if (mention.token !== serializeComposerMentionPath(mention.label)) throw new LocalOnlyDraft();
      wire += pairedDraftSessionMentionToken(mention.label);
      const position = { label: mention.label, start, end: wire.length - leading };
      if (mention.kind === "artifact") {
        body.artifactMentions.push(create(ComposerDraftArtifactMentionSchema, { artifactId: mention.reference,
          sourceSessionId: mention.sourceSessionId, ...position }));
      } else if (mention.kind === "resource") {
        if (!/^[1-9][0-9]{0,19}$/u.test(mention.resourceVersion) || !Number.isSafeInteger(mention.runtimeGeneration)
          || mention.runtimeGeneration < 1) throw new LocalOnlyDraft();
        body.resourceMentions.push(create(ComposerDraftResourceMentionSchema, { resourceId: mention.reference,
          discoveredRevision: mention.discoveredRevision, resourceVersion: BigInt(mention.resourceVersion),
          runtimeGeneration: BigInt(mention.runtimeGeneration), ...position }));
      } else body.sessionMentions.push(create(ComposerDraftSessionMentionSchema, { sessionId: mention.reference, ...position }));
    }
    cursor = to;
  }
  wire += text.slice(cursor) + raw.slice(leading + text.length);
  body.spans = [];
  appendPairedDraftText(body, wire);
}

type WorkspaceDraftLineRange = Pick<WorkspaceLineRange, "startLine" | "endLine">;

function workspaceLineSuffix(range?: WorkspaceDraftLineRange): string {
  return range === undefined ? "" : `:${range.startLine}–${range.endLine}`;
}

function webWorkspaceMentionPresentation(mention: {
  relativePath: string; label: string; directory: boolean; lineRange?: WorkspaceDraftLineRange;
}) {
  const suffix = workspaceLineSuffix(mention.lineRange);
  return { label: mention.label + suffix, token: serializeComposerMentionPath(mention.relativePath, mention.directory) + suffix };
}

function restoreInlineMentions(body: PairedComposerDraft) {
  const raw = pairedDraftPlainText(body), text = raw.trim();
  const leading = raw.length - raw.trimStart().length;
  let display = "", cursor = 0;
  const mentions: ComposerDraft["mentions"][number][] = [];
  const inlineMentionRanges: NonNullable<ComposerDraft["inlineMentionRanges"]>[number][] = [];
  for (const item of pairedDraftInlineMentions(body)) {
    const mention = item.value;
    const wireToken = item.kind === "workspace" ? pairedDraftWorkspaceMentionToken(item.value) : pairedDraftSessionMentionToken(mention.label);
    if (mention.start < cursor || mention.end > text.length || text.slice(mention.start, mention.end) !== wireToken) {
      throw new LocalOnlyDraft();
    }
    display += text.slice(cursor, mention.start);
    const from = display.length, id = randomUuid();
    const presentation = item.kind === "workspace" ? webWorkspaceMentionPresentation(item.value)
      : { label: mention.label, token: serializeComposerMentionPath(mention.label) };
    display += presentation.token;
    const common = { id, ...presentation };
    if (item.kind === "workspace") {
      const { workspaceId, relativePath, directory, lineRange } = item.value;
      mentions.push({ ...common, kind: "workspace", workspaceId, reference: relativePath, ...(directory ? { directory } : {}),
        ...(lineRange ? { lineRange: { startLine: lineRange.startLine, endLine: lineRange.endLine } } : {}) });
    } else if (item.kind === "artifact") {
      mentions.push({ ...common, kind: "artifact", reference: item.value.artifactId, sourceSessionId: item.value.sourceSessionId });
    } else if (item.kind === "resource") {
      const { resourceId, discoveredRevision, resourceVersion, runtimeGeneration } = item.value;
      mentions.push({ ...common, kind: "resource", reference: resourceId, discoveredRevision, resourceVersion: resourceVersion.toString(),
        runtimeGeneration: Number(runtimeGeneration) });
    } else mentions.push({ ...common, kind: "session", reference: item.value.sessionId });
    inlineMentionRanges.push({ mentionId: id, from, to: display.length });
    cursor = mention.end;
  }
  const editorDocument = plainTextToComposerDocument(raw.slice(0, leading) + display + text.slice(cursor) + raw.slice(leading + text.length));
  return { editorDocument, mentions, inlineMentionRanges };
}

function containsInlineMentions(body: PairedComposerDraft): boolean {
  return (body.sessionMentions.length + body.artifactMentions.length + body.workspaceMentions.length + body.resourceMentions.length) > 0;
}

function decodeDraftDocument(body: PairedComposerDraft | undefined, quoteId: () => string): JSONContent {
  if (body && containsInlineMentions(body)) return restoreInlineMentions(body).editorDocument;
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
      } } : { type: "composerQuote", attrs: { id: quoteId(), kind: "message", text: ref.excerpt,
        sessionId: ref.sourceSessionId, messageId: ref.messageId, sourceEventId: ref.eventId, role: ref.role } });
    } else if (value.case === "fileQuote") {
      const fq = value.value;
      inline.push({
        type: "composerQuote",
        attrs: {
          id: quoteId(),
          kind: "file",
          text: fq.excerpt,
          sessionId: fq.sourceSessionId,
          sourcePath: fq.sourcePath,
          ...(fq.startLine === undefined ? {} : { startLine: fq.startLine }),
          ...(fq.endLine === undefined ? {} : { endLine: fq.endLine })
        }
      });
    } else throw new LocalOnlyDraft();
  }
  return normalizeComposerDocument({ type: "doc", content: [...blocks, { type: "paragraph", content: inline }] });
}

export function decodeWebDraft(body: PairedComposerDraft | undefined, deliveryMode: DeliveryMode, policy: ComposerAttachmentPolicy): ComposerDraft {
  const restored = body && containsInlineMentions(body) ? restoreInlineMentions(body) : undefined;
  const editorDocument = restored?.editorDocument ?? decodeDraftDocument(body, randomUuid);
  const files = body?.files ?? [];
  if (policy.maximumItems !== undefined && files.length > policy.maximumItems) throw new LocalOnlyDraft();
  const attachments: AttachmentDraft[] = files.map(item => {
    if (item.annotation !== undefined) {
      const ann = item.annotation;
      if (!policy.images
        || (item.mediaType !== "image/png" && item.mediaType !== "image/jpeg")
        || !isAnnotatablePairedDraftImageMediaType(ann.sourceMediaType)
        || policy.maximumBytes !== undefined && (item.data.length > policy.maximumBytes || ann.sourceData.length > policy.maximumBytes)) {
        throw new LocalOnlyDraft();
      }
      const strokes = normalizeImageAnnotationStrokes(ann.strokes.map(stroke => ({
        points: stroke.points.map(point => ({ x: point.x, y: point.y }))
      })));
      if (!strokes || strokes.length > pairedDraftAnnotationMaxStrokes || strokePointCount(strokes) > pairedDraftAnnotationMaxPoints) {
        throw new LocalOnlyDraft();
      }
      return {
        kind: "image",
        id: randomUuid(),
        file: new File([Uint8Array.from(ann.sourceData)], ann.sourceName, { type: ann.sourceMediaType }),
        annotationStrokes: strokes,
        renderedAnnotation: {
          name: item.name,
          mediaType: item.mediaType,
          data: Uint8Array.from(item.data),
          strokes
        }
      };
    }
    const kind = item.mediaType.startsWith("image/") ? "image" as const : "file" as const;
    if (!(kind === "image" ? policy.images : policy.files) || policy.maximumBytes !== undefined && item.data.length > policy.maximumBytes) throw new LocalOnlyDraft();
    return { kind, id: randomUuid(), file: new File([Uint8Array.from(item.data)], item.name, { type: item.mediaType }) };
  });
  return { text: composerDocumentPlainText(editorDocument), editorDocument, attachments, deliveryMode, mentions: restored?.mentions ?? [],
    ...(restored === undefined ? {} : { inlineMentionRanges: restored.inlineMentionRanges }) };
}
