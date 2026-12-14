import { create } from "@bufbuild/protobuf";
import type { JSONContent } from "@tiptap/core";
import {
  appendPairedDraftText,
  ComposerDraftArtifactMentionSchema,
  ComposerDraftFileSchema,
  ComposerDraftImageAnnotationSchema,
  ComposerDraftPartnerReplyQuoteSchema,
  ComposerDraftPartnerTodoQuoteSchema,
  ComposerDraftResourceMentionSchema,
  ComposerDraftRouteReferenceSchema,
  ComposerDraftSessionMentionSchema,
  ComposerDraftSpanSchema,
  ComposerDraftWorkspaceMentionSchema,
  isAnnotatablePairedDraftImageMediaType,
  isValidPairedDraftFileQuotePath,
  isValidPairedDraftRouteReferenceHref,
  LocalOnlyDraft,
  PairedComposerDraftSchema,
  pairedDraftAnnotationMaxPoints,
  pairedDraftAnnotationMaxStrokes,
  pairedDraftFileBytes,
  pairedDraftFileCount,
  pairedDraftHasPartnerQuotes,
  pairedDraftInlineMentions,
  pairedDraftPlainText,
  pairedDraftSessionMentionToken,
  pairedDraftWorkspaceMentionToken,
  sanitizePairedDraftRouteReferenceLabel,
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
  if (source.builtinSkillIntent || source.extraDirectoryIds !== undefined
    || source.browserComments?.length || source.mentions.some(mention => mention.kind === "message")
    || source.attachments.length > pairedDraftFileCount) throw new LocalOnlyDraft();
  const body = create(PairedComposerDraftSchema);
  if (source.replyQuote) {
    body.replyQuote = create(ComposerDraftPartnerReplyQuoteSchema, {
      generation: source.replyQuote.generation,
      eventId: source.replyQuote.eventId,
      messageId: source.replyQuote.messageId,
      role: source.replyQuote.role,
      excerpt: source.replyQuote.excerpt
    });
  }
  if (source.todoQuote) {
    body.todoQuote = create(ComposerDraftPartnerTodoQuoteSchema, {
      partnerId: source.todoQuote.partnerId,
      todoId: source.todoQuote.todoId,
      revision: source.todoQuote.revision,
      title: source.todoQuote.title
    });
  }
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
        if (!isValidPairedDraftFileQuotePath(a.sourcePath, true)) throw new LocalOnlyDraft();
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
      } else if (node.type === "composerRouteReference" && (a?.kind === "session" || a?.kind === "project")
        && !a.sourceMessageId && !a.sourceEventId && !a.semanticText && !a.semanticTextTruncated && !a.directoryWorkspaceId
        && typeof a.reference === "string" && typeof a.href === "string" && typeof a.display === "string" && typeof a.serialized === "string") {
        const display = sanitizePairedDraftRouteReferenceLabel(a.display);
        if (!isValidPairedDraftRouteReferenceHref(a.kind, a.reference, a.href)
          || display === "" || display !== a.display
          || (a.serialized !== a.href && a.serialized !== `[${display}](${a.href})`)) throw new LocalOnlyDraft();
        body.spans.push(create(ComposerDraftSpanSchema, {
          value: {
            case: "routeReference",
            value: create(ComposerDraftRouteReferenceSchema, {
              kind: a.kind,
              targetId: a.reference,
              href: a.href,
              display: a.display,
              serialized: a.serialized
            })
          }
        }));
      } else if (node.type === "composerRouteReference" && a?.kind === "path"
        && typeof a.directoryWorkspaceId === "string" && a.directoryWorkspaceId.length > 0
        && !a.href && !a.semanticText && !a.semanticTextTruncated
        && typeof a.reference === "string" && typeof a.display === "string" && typeof a.serialized === "string") {
        if (!isValidPairedDraftFileQuotePath(a.reference, false) || a.reference.length > 500
          || a.display !== a.reference || a.serialized !== serializeComposerMentionPath(a.reference, true)) {
          throw new LocalOnlyDraft();
        }
        body.spans.push(create(ComposerDraftSpanSchema, {
          value: {
            case: "routeReference",
            value: create(ComposerDraftRouteReferenceSchema, {
              kind: "path",
              targetId: a.directoryWorkspaceId,
              relativePath: a.reference,
              directory: true
            })
          }
        }));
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
  if (source.voiceDictation === true
    && body.spans.some(span => (span.value.case === "text" || span.value.case === "pastedText") && span.value.value.trim() !== "")) {
    body.voiceDictation = true;
  }
  return body.spans.length || body.files.length || body.replyQuote || body.todoQuote ? body : undefined;
}

export async function encodeNewComposerDraft(source: ComposerDraft, signal: AbortSignal, options?: EncodeWebDraftOptions) {
  const body = await encodeWebDraft(source, signal, options);
  if (body && (pairedDraftHasPartnerQuotes(body) || body.resourceMentions.length
    || body.spans.some(span => span.value.case === "reference" && span.value.value.excerpt === undefined
      || span.value.case === "routeReference" && span.value.value.kind === "path"))) throw new LocalOnlyDraft();
  // Quote IDs are local editor handles. Reuse them only for this lossless round-trip check.
  const original = normalizeComposerDocument(source.editorDocument, source.text);
  const quotes = composerDocumentQuotes(original);
  let index = 0;
  const quoteId = () => quotes[index++]?.id ?? randomUuid();
  const restored = body && containsInlineMentions(body) ? restoreInlineMentions(body, quoteId).editorDocument : decodeDraftDocument(body, quoteId);
  if (source.text !== composerDocumentPlainText(restored) || JSON.stringify(original) !== JSON.stringify(restored)) throw new LocalOnlyDraft();
  return body;
}

function encodeInlineMentions(source: ComposerDraft, body: PairedComposerDraft): void {
  if (body.spans.some(span => span.value.case !== "text")) {
    encodeIndexedMentions(source, body);
    return;
  }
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
    wire += encodeWebMention(body, mention, wire.length - leading);
    cursor = to;
  }
  wire += text.slice(cursor) + raw.slice(leading + text.length);
  body.spans = [];
  appendPairedDraftText(body, wire);
}

type InlineWebMention = Exclude<ComposerDraft["mentions"][number], { kind: "message" }>;

function encodeWebMention(body: PairedComposerDraft, mention: InlineWebMention,
  start: number, textSpanIndex?: number): string {
  if (mention.kind === "workspace") {
    const suffix = workspaceLineSuffix(mention.lineRange);
    if (!mention.workspaceId || !mention.label.endsWith(suffix)) throw new LocalOnlyDraft();
    const metadata = { workspaceId: mention.workspaceId, relativePath: mention.reference,
      label: mention.label.slice(0, mention.label.length - suffix.length), directory: mention.directory === true, lineRange: mention.lineRange };
    if (mention.token !== webWorkspaceMentionPresentation(metadata).token) throw new LocalOnlyDraft();
    const token = pairedDraftWorkspaceMentionToken(metadata);
    body.workspaceMentions.push(create(ComposerDraftWorkspaceMentionSchema, { ...metadata, start, end: start + token.length, textSpanIndex }));
    return token;
  }
  if (mention.token !== serializeComposerMentionPath(mention.label)) throw new LocalOnlyDraft();
  const token = pairedDraftSessionMentionToken(mention.label);
  const position = { label: mention.label, start, end: start + token.length, textSpanIndex };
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
  return token;
}

interface WebDraftTextRun { readonly spanIndex: number; readonly start: number; readonly plainStart: number; readonly length: number }

/** Project only editable text back to the Web composer's plain-text offsets. */
function projectMixedDraftText(body: PairedComposerDraft) {
  const runs: WebDraftTextRun[] = [];
  let raw = "", buffer = "";
  let hasTextBlock = false, emittedInline = false;
  const flush = (includeEmpty: boolean) => {
    if (!includeEmpty && buffer === "") return;
    if (hasTextBlock) raw += "\n";
    raw += buffer;
    buffer = "";
    hasTextBlock = true;
    emittedInline = true;
  };
  const paragraph = () => {
    flush(!emittedInline);
    emittedInline = false;
  };
  for (const [spanIndex, { value }] of body.spans.entries()) {
    if (value.case === "text") {
      let start = 0;
      for (const [index, part] of value.value.split("\n").entries()) {
        if (index) { paragraph(); start += 1; }
        if (part) {
          runs.push({ spanIndex, start, plainStart: raw.length + Number(hasTextBlock) + buffer.length, length: part.length });
          buffer += part;
          start += part.length;
        }
      }
    } else if (value.case === "pastedText") buffer += value.value;
    else if (value.case === "reference" && value.value.excerpt === undefined) buffer += taskMessageReferenceHref(value.value);
    else if (value.case === "routeReference") {
      buffer += value.value.kind === "path" ? serializeComposerMentionPath(value.value.relativePath, true) : value.value.serialized;
    } else if (value.case === "reference" || value.case === "fileQuote") {
      flush(false);
      emittedInline = true;
    } else throw new LocalOnlyDraft();
  }
  paragraph();
  return { raw, runs };
}

interface IndexedTextEdit { readonly end: number; readonly prefix: string }

function editIndexedText(body: PairedComposerDraft, edits: Map<number, IndexedTextEdit>, index: number, start: number, end: number,
  replacement: (offset: number) => string) {
  const current = body.spans[index]?.value, previous = edits.get(index) ?? { end: 0, prefix: "" };
  if (current?.case !== "text" || start < previous.end || end > current.value.length || start >= end) throw new LocalOnlyDraft();
  const prefix = previous.prefix + current.value.slice(previous.end, start), value = replacement(prefix.length);
  edits.set(index, { end, prefix: prefix + value });
  return { start: prefix.length, end: prefix.length + value.length };
}

function editedTextSpans(body: PairedComposerDraft, edits: ReadonlyMap<number, IndexedTextEdit>) {
  return body.spans.map((span, index) => {
    const edit = edits.get(index);
    return edit === undefined || span.value.case !== "text" ? span : create(ComposerDraftSpanSchema,
      { value: { case: "text", value: edit.prefix + span.value.value.slice(edit.end) } });
  });
}

function encodeIndexedMentions(source: ComposerDraft, body: PairedComposerDraft): void {
  const { raw, runs } = projectMixedDraftText(body);
  const text = raw.trim();
  const ranges = normalizeComposerInlineMentionRanges(source.inlineMentionRanges, text, source.mentions);
  if (!ranges || text !== source.text) throw new LocalOnlyDraft();
  const leading = raw.length - raw.trimStart().length, edits = new Map<number, IndexedTextEdit>();
  const mentions = new Map(source.mentions.map(value => [value.id, value]));
  for (const { mentionId, from, to } of ranges) {
    const first = from + leading, last = to + leading, mention = mentions.get(mentionId);
    const run = runs.find(candidate => first >= candidate.plainStart && last <= candidate.plainStart + candidate.length);
    if (!run || !mention || mention.kind === "message") throw new LocalOnlyDraft();
    const start = run.start + first - run.plainStart;
    editIndexedText(body, edits, run.spanIndex, start, start + last - first, offset => encodeWebMention(body, mention, offset, run.spanIndex));
  }
  body.spans = editedTextSpans(body, edits);
}

type WorkspaceDraftLineRange = Pick<WorkspaceLineRange, "startLine" | "endLine">;

function workspaceLineSuffix(range?: WorkspaceDraftLineRange): string {
  return range === undefined ? "" : `:${range.startLine}–${range.endLine}`;
}

function webWorkspaceMentionPresentation(mention: {
  relativePath: string; label: string; directory: boolean; lineRange?: WorkspaceDraftLineRange;
}) {
  const suffix = workspaceLineSuffix(mention.lineRange);
  return { label: mention.label + suffix, token: serializeComposerMentionPath(mention.relativePath, mention.directory, true) + suffix };
}

function restoreInlineMentions(body: PairedComposerDraft, quoteId: () => string = randomUuid) {
  if (body.spans.some(span => span.value.case !== "text")) return restoreIndexedMentions(body, quoteId);
  const raw = pairedDraftPlainText(body), text = raw.trim();
  const leading = raw.length - raw.trimStart().length;
  let display = "", cursor = 0;
  const mentions: ComposerDraft["mentions"][number][] = [];
  const inlineMentionRanges: NonNullable<ComposerDraft["inlineMentionRanges"]>[number][] = [];
  for (const item of pairedDraftInlineMentions(body)) {
    const mention = item.value;
    if (mention.textSpanIndex !== undefined || mention.start < cursor || mention.end > text.length
      || text.slice(mention.start, mention.end) !== wireMentionToken(item)) {
      throw new LocalOnlyDraft();
    }
    display += text.slice(cursor, mention.start);
    const from = display.length, restored = restoredWebMention(item);
    display += restored.token;
    mentions.push(restored);
    inlineMentionRanges.push({ mentionId: restored.id, from, to: display.length });
    cursor = mention.end;
  }
  const editorDocument = plainTextToComposerDocument(raw.slice(0, leading) + display + text.slice(cursor) + raw.slice(leading + text.length));
  return { editorDocument, mentions, inlineMentionRanges };
}

type WireMention = ReturnType<typeof pairedDraftInlineMentions>[number];

function wireMentionToken(item: WireMention): string {
  return item.kind === "workspace" ? pairedDraftWorkspaceMentionToken(item.value) : pairedDraftSessionMentionToken(item.value.label);
}

function restoredWebMention(item: WireMention): InlineWebMention {
  const common = { id: randomUuid(), label: item.value.label, token: serializeComposerMentionPath(item.value.label) };
  if (item.kind === "workspace") {
    const { workspaceId, relativePath, directory, lineRange } = item.value;
    return { ...common, ...webWorkspaceMentionPresentation(item.value), kind: "workspace", workspaceId, reference: relativePath,
      ...(directory ? { directory } : {}), ...(lineRange ? { lineRange: { startLine: lineRange.startLine, endLine: lineRange.endLine } } : {}) };
  }
  if (item.kind === "artifact") return { ...common, kind: "artifact", reference: item.value.artifactId, sourceSessionId: item.value.sourceSessionId };
  if (item.kind === "resource") {
    const { resourceId, discoveredRevision, resourceVersion, runtimeGeneration } = item.value;
    return { ...common, kind: "resource", reference: resourceId, discoveredRevision, resourceVersion: resourceVersion.toString(),
      runtimeGeneration: Number(runtimeGeneration) };
  }
  return { ...common, kind: "session", reference: item.value.sessionId };
}

function restoreIndexedMentions(body: PairedComposerDraft, quoteId: () => string) {
  const edits = new Map<number, IndexedTextEdit>();
  const entries = pairedDraftInlineMentions(body).map(item => {
    const { textSpanIndex, start, end } = item.value;
    const span = textSpanIndex === undefined ? undefined : body.spans[textSpanIndex]?.value;
    if (textSpanIndex === undefined || span?.case !== "text" || span.value.slice(start, end) !== wireMentionToken(item)) throw new LocalOnlyDraft();
    const mention = restoredWebMention(item);
    const position = editIndexedText(body, edits, textSpanIndex, start, end, () => mention.token);
    return { mention, textSpanIndex, ...position };
  });
  const updated = { ...body, spans: editedTextSpans(body, edits) };
  const editorDocument = decodeDraftDocument(updated, quoteId);
  const { raw, runs } = projectMixedDraftText(updated);
  if (composerDocumentPlainText(editorDocument) !== raw.trim()) throw new LocalOnlyDraft();
  const leading = raw.length - raw.trimStart().length;
  const inlineMentionRanges = entries.map(({ mention, textSpanIndex, start, end }) => {
    const run = runs.find(candidate => candidate.spanIndex === textSpanIndex && start >= candidate.start && end <= candidate.start + candidate.length);
    if (!run) throw new LocalOnlyDraft();
    const offset = run.plainStart - run.start - leading;
    return { mentionId: mention.id, from: start + offset, to: end + offset };
  });
  return { editorDocument, mentions: entries.map(entry => entry.mention), inlineMentionRanges };
}

function containsInlineMentions(body: PairedComposerDraft): boolean {
  return (body.sessionMentions.length + body.artifactMentions.length + body.workspaceMentions.length + body.resourceMentions.length) > 0;
}

function decodeDraftDocument(body: PairedComposerDraft | undefined, quoteId: () => string): JSONContent {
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
    } else if (value.case === "routeReference") {
      const rr = value.value;
      if (rr.kind === "path") {
        if (!rr.directory || !rr.targetId || !isValidPairedDraftFileQuotePath(rr.relativePath, false)) throw new LocalOnlyDraft();
        inline.push({
          type: "composerRouteReference",
          attrs: {
            kind: "path",
            display: rr.relativePath,
            serialized: serializeComposerMentionPath(rr.relativePath, true),
            reference: rr.relativePath,
            directoryWorkspaceId: rr.targetId
          }
        });
      } else if (rr.kind === "session" || rr.kind === "project") {
        if (!isValidPairedDraftRouteReferenceHref(rr.kind, rr.targetId, rr.href)) throw new LocalOnlyDraft();
        inline.push({
          type: "composerRouteReference",
          attrs: {
            kind: rr.kind,
            display: rr.display,
            serialized: rr.serialized,
            href: rr.href,
            reference: rr.targetId
          }
        });
      } else throw new LocalOnlyDraft();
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
  let replyQuote: ComposerDraft["replyQuote"];
  if (body?.replyQuote !== undefined) {
    const rq = body.replyQuote;
    if (rq.role !== "user" && rq.role !== "assistant") throw new LocalOnlyDraft();
    replyQuote = { generation: rq.generation, eventId: rq.eventId, messageId: rq.messageId, role: rq.role, excerpt: rq.excerpt };
  }
  const todoQuote = body?.todoQuote === undefined ? undefined : {
    partnerId: body.todoQuote.partnerId,
    todoId: body.todoQuote.todoId,
    revision: body.todoQuote.revision,
    title: body.todoQuote.title
  };
  const plainText = composerDocumentPlainText(editorDocument);
  return { text: plainText, editorDocument, attachments, deliveryMode, mentions: restored?.mentions ?? [],
    ...(replyQuote === undefined ? {} : { replyQuote }),
    ...(todoQuote === undefined ? {} : { todoQuote }),
    ...(body?.voiceDictation === true && plainText.trim() !== "" ? { voiceDictation: true } : {}),
    ...(restored === undefined ? {} : { inlineMentionRanges: restored.inlineMentionRanges }) };
}
