import { create } from "@bufbuild/protobuf";
import {
  appendPairedDraftText,
  checkPairedDraftRoundTrip,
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
  normalizeImageMarks,
  LocalOnlyDraft,
  PairedComposerDraftSchema,
  pairedDraftAnnotationMaxPoints,
  pairedDraftAnnotationMaxStrokes,
  pairedDraftFileBytes,
  pairedDraftFileCount,
  pairedDraftHasIndexedMentions,
  pairedDraftInlineMentions,
  pairedDraftSessionMentionToken,
  pairedDraftWorkspaceMentionToken,
  sanitizePairedDraftRouteReferenceLabel,
  taskMessageReferenceHref,
  type PairedComposerDraft
} from "@joko/contracts";
import { emptyMobileComposerDraft, isMobileComposerQuoteAtom, mobileComposerAtomToken, normalizeMobileComposerDraft, type MobileComposerAtom,
  type MobileComposerDraft, type MobileComposerMention } from "./mobile-composer-document";
import type { MobileAttachmentFiles } from "./mobile-attachment-files";
import { normalizeMobileComposerAttachment, type MobileAttachmentPolicy, type MobileComposerAttachment } from "./mobile-attachments";
import { canAnnotateMobileImage, normalizeMobileAnnotationStrokes } from "./mobile-image-annotation";
import { inspectMobileImageGalleryBytes } from "./mobile-image-gallery";
import { parseMobileIncomingSharePartIdentity } from "./mobile-incoming-share-order";
import type { MobileNewTaskDraft } from "./new-task-draft-store";

type DraftOwner = { readonly profileId: string; readonly sessionId?: string };
const installKey = (owner: DraftOwner) => JSON.stringify([owner.profileId, owner.sessionId]);
const installing = new Map<string, Promise<void>>();

/** Re-mounted editors share the durable store, not the previous effect's abort signal. */
export async function waitForMobileDraftInstall(owner: DraftOwner) {
  await installing.get(installKey(owner));
}

export async function finishMobileDraftInstall(owner: DraftOwner, persisted: Promise<void>, acknowledge: () => Promise<void>,
  files: MobileAttachmentFiles, previous: readonly MobileComposerAttachment[], read: () => MobileComposerDraft | MobileNewTaskDraft | null) {
  const key = installKey(owner);
  const recorded = persisted.then(acknowledge);
  installing.set(key, recorded);
  try { await recorded; }
  finally { if (installing.get(key) === recorded) installing.delete(key); }

  // A later edit may have reclaimed a file while another removal was in flight.
  for (const prior of previous) {
    const uses = (draft?: MobileComposerDraft) => draft?.attachments.some(item =>
      item.attachmentId === prior.attachmentId || item.annotation?.source.storageId === prior.attachmentId);
    const retained = read();
    if (retained && ("input" in retained
      ? uses(retained.input) || uses(retained.submission?.input) || uses(retained.conversation?.input)
        || retained.conversation?.followUps.some(item => uses(item.input))
      : uses(retained))) continue;
    await files.remove(owner.profileId, prior).catch(() => undefined);
  }
  return true;
}

export async function encodeMobileDraft(source: MobileComposerDraft, profileId: string, files: MobileAttachmentFiles, signal: AbortSignal) {
  const totalBytes = source.attachments.reduce((n, a) => n + a.byteSize + (a.annotation?.source.byteSize ?? 0), 0);
  if (source.slashCommands.length || source.attachments.length > pairedDraftFileCount
    || totalBytes > pairedDraftFileBytes) throw new LocalOnlyDraft();
  const body = create(PairedComposerDraftSchema);
  if (source.replyQuote) {
    if (!/^[1-9]\d{0,15}$/u.test(source.replyQuote.generation)) throw new LocalOnlyDraft();
    body.replyQuote = create(ComposerDraftPartnerReplyQuoteSchema, {
      generation: BigInt(source.replyQuote.generation),
      eventId: source.replyQuote.eventId,
      messageId: source.replyQuote.messageId,
      role: source.replyQuote.role,
      excerpt: source.replyQuote.excerpt
    });
  }
  if (source.todoQuote) {
    if (!/^[1-9]\d{0,15}$/u.test(source.todoQuote.revision)) throw new LocalOnlyDraft();
    body.todoQuote = create(ComposerDraftPartnerTodoQuoteSchema, {
      partnerId: source.todoQuote.partnerId,
      todoId: source.todoQuote.todoId,
      revision: BigInt(source.todoQuote.revision),
      title: source.todoQuote.title
    });
  }
  const leading = source.text.length - source.text.trimStart().length;
  const indexed = source.atoms.length > 0 && source.mentions.length > 0;
  const textSpans: { start: number; end: number; index: number }[] = [];
  const appendText = (start: number, end: number) => {
    if (start >= end) return;
    textSpans.push({ start, end, index: body.spans.length });
    appendPairedDraftText(body, source.text.slice(start, end));
  };
  let cursor = 0;
  for (const [index, a] of source.atoms.entries()) {
    if (parseMobileIncomingSharePartIdentity(a.atomId)) throw new LocalOnlyDraft();
    const padding = indexed && isMobileComposerQuoteAtom(a) ? a.pairedPadding : undefined;
    const before = padding?.before ?? 0, after = padding?.after ?? 0;
    const paddedStart = a.start - before, paddedEnd = a.end + after;
    const left = paddedStart >= cursor && source.text.slice(paddedStart, a.start) === "\n".repeat(before) ? paddedStart : a.start;
    const right = paddedEnd <= (source.atoms[index + 1]?.start ?? source.text.length)
      && source.text.slice(a.end, paddedEnd) === "\n".repeat(after) ? paddedEnd : a.end;
    appendText(cursor, left);
    if (a.kind === "pasted-text") body.spans.push(create(ComposerDraftSpanSchema, { value: { case: "pastedText", value: a.text } }));
    else if (a.kind === "quote") body.spans.push(create(ComposerDraftSpanSchema, { value: { case: "reference", value: {
      sourceSessionId: a.sourceSessionId, messageId: a.sourceMessageId, eventId: a.sourceEventId,
      label: a.sourceRole, role: a.sourceRole, excerpt: a.text
    } } }));
    else if (a.kind === "file-quote") {
      if (!isValidPairedDraftFileQuotePath(a.sourcePath, true)) throw new LocalOnlyDraft();
      body.spans.push(create(ComposerDraftSpanSchema, { value: { case: "fileQuote", value: {
        sourceSessionId: a.sourceSessionId,
        sourcePath: a.sourcePath,
        excerpt: a.text,
        ...(a.startLine === undefined ? {} : { startLine: a.startLine }),
        ...(a.endLine === undefined ? {} : { endLine: a.endLine })
      } } }));
    } else if (a.kind === "route-reference" && a.routeKind === "session" && a.referenceMessage && a.messageId && a.eventId) {
      body.spans.push(create(ComposerDraftSpanSchema, { value: { case: "reference", value: {
        sourceSessionId: a.sessionId, messageId: a.messageId, eventId: a.eventId, label: a.displayText
      } } }));
    } else if (a.kind === "route-reference" && a.routeKind === "session" && !a.referenceMessage && !a.messageId && !a.eventId) {
      const display = sanitizePairedDraftRouteReferenceLabel(a.displayText);
      if (!isValidPairedDraftRouteReferenceHref("session", a.sessionId, a.href)
        || display === "" || display !== a.displayText
        || (a.serialized !== a.href && a.serialized !== `[${display}](${a.href})`)) throw new LocalOnlyDraft();
      body.spans.push(create(ComposerDraftSpanSchema, {
        value: {
          case: "routeReference",
          value: create(ComposerDraftRouteReferenceSchema, {
            kind: "session",
            targetId: a.sessionId,
            href: a.href,
            display: a.displayText,
            serialized: a.serialized
          })
        }
      }));
    } else if (a.kind === "route-reference" && a.routeKind === "project") {
      const display = sanitizePairedDraftRouteReferenceLabel(a.displayText);
      if (!isValidPairedDraftRouteReferenceHref("project", a.projectId, a.href)
        || display === "" || display !== a.displayText
        || (a.serialized !== a.href && a.serialized !== `[${display}](${a.href})`)) throw new LocalOnlyDraft();
      body.spans.push(create(ComposerDraftSpanSchema, {
        value: {
          case: "routeReference",
          value: create(ComposerDraftRouteReferenceSchema, {
            kind: "project",
            targetId: a.projectId,
            href: a.href,
            display: a.displayText,
            serialized: a.serialized
          })
        }
      }));
    } else if (a.kind === "route-reference" && a.routeKind === "path" && a.directory) {
      if (!isValidPairedDraftFileQuotePath(a.relativePath, false) || a.relativePath.length > 500
        || a.serialized !== `@${a.relativePath}` || a.displayText !== a.relativePath) throw new LocalOnlyDraft();
      body.spans.push(create(ComposerDraftSpanSchema, {
        value: {
          case: "routeReference",
          value: create(ComposerDraftRouteReferenceSchema, {
            kind: "path",
            targetId: a.workspaceId,
            relativePath: a.relativePath,
            directory: true
          })
        }
      }));
    } else throw new LocalOnlyDraft();
    cursor = right;
  }
  appendText(cursor, source.text.length);
  for (const mention of source.mentions) {
    const span = source.atoms.length ? textSpans.find(candidate => candidate.start <= mention.start && candidate.end >= mention.end) : undefined;
    if (source.atoms.length && span === undefined) throw new LocalOnlyDraft();
    const offset = span?.start ?? leading;
    const position = { label: mention.displayText, start: mention.start - offset, end: mention.end - offset, textSpanIndex: span?.index };
    const token = mention.kind === "workspace" ? pairedDraftWorkspaceMentionToken({ ...mention, label: position.label }) : pairedDraftSessionMentionToken(position.label);
    if (source.text.slice(mention.start, mention.end) !== token) throw new LocalOnlyDraft();
    if (mention.kind === "workspace") {
      body.workspaceMentions.push(create(ComposerDraftWorkspaceMentionSchema, { workspaceId: mention.workspaceId,
        relativePath: mention.relativePath, directory: mention.directory, lineRange: mention.lineRange, ...position }));
    } else if (mention.kind === "artifact") {
      body.artifactMentions.push(create(ComposerDraftArtifactMentionSchema, { artifactId: mention.artifactId,
        sourceSessionId: mention.sourceSessionId, ...position }));
    } else if (mention.kind === "resource") {
      if (!/^[1-9][0-9]{0,19}$/u.test(mention.resourceVersion) || !/^[1-9][0-9]{0,19}$/u.test(mention.runtimeGeneration)) throw new LocalOnlyDraft();
      body.resourceMentions.push(create(ComposerDraftResourceMentionSchema, { resourceId: mention.resourceId,
        discoveredRevision: mention.discoveredRevision, resourceVersion: BigInt(mention.resourceVersion),
        runtimeGeneration: BigInt(mention.runtimeGeneration), ...position }));
    } else body.sessionMentions.push(create(ComposerDraftSessionMentionSchema, { sessionId: mention.sessionId, ...position }));
  }
  for (const a of source.attachments) {
    if (parseMobileIncomingSharePartIdentity(a.attachmentId)) throw new LocalOnlyDraft();
    // An uploaded Blob ID alone never authorizes a download.
    const owned = await files.readOwnedBytes(profileId, a.attachmentId, a.byteSize, a.sha256Hex, signal)
      .catch(() => { throw new LocalOnlyDraft(); });
    if (a.annotation) {
      if (a.kind !== "image" || (a.mediaType !== "image/png" && a.mediaType !== "image/jpeg")
        || !isAnnotatablePairedDraftImageMediaType(a.annotation.source.mediaType)) {
        throw new LocalOnlyDraft();
      }
      let strokes: ReturnType<typeof normalizeMobileAnnotationStrokes>;
      try { strokes = normalizeMobileAnnotationStrokes(a.annotation.strokes); }
      catch { throw new LocalOnlyDraft(); }
      const pointCount = strokes.reduce((sum, stroke) => sum + stroke.points.length, 0);
      if (strokes.length < 1 || strokes.length > pairedDraftAnnotationMaxStrokes || pointCount > pairedDraftAnnotationMaxPoints) {
        throw new LocalOnlyDraft();
      }
      const sourceOwned = await files.readOwnedBytes(
        profileId,
        a.annotation.source.storageId,
        a.annotation.source.byteSize,
        a.annotation.source.sha256Hex,
        signal
      ).catch(() => { throw new LocalOnlyDraft(); });
      body.files.push(create(ComposerDraftFileSchema, {
        name: a.fileName,
        mediaType: a.mediaType,
        data: owned.bytes,
        annotation: create(ComposerDraftImageAnnotationSchema, {
          sourceName: a.annotation.source.fileName,
          sourceMediaType: a.annotation.source.mediaType,
          sourceData: sourceOwned.bytes,
          strokes: strokes.map(stroke => ({ ...stroke, points: stroke.points.map(point => ({ x: point.x, y: point.y })) }))
        })
      }));
    } else {
      body.files.push(create(ComposerDraftFileSchema, { name: a.fileName, mediaType: a.mediaType, data: owned.bytes }));
    }
  }
  if (source.voiceDictation === true
    && body.spans.some(span => (span.value.case === "text" || span.value.case === "pastedText") && span.value.value.trim() !== "")) {
    body.voiceDictation = true;
  }
  return body.spans.length || body.files.length || body.replyQuote || body.todoQuote ? body : undefined;
}

export async function decodeMobileDraft(body: PairedComposerDraft | undefined, profileId: string, files: MobileAttachmentFiles,
  policy: MobileAttachmentPolicy | undefined, newId: () => string, signal: AbortSignal) {
  const atoms: MobileComposerAtom[] = [], attachments: MobileComposerAttachment[] = [];
  const extraOwnedIds: string[] = [];
  const textSpanOffsets = new Map<number, number>();
  const indexed = body !== undefined && pairedDraftHasIndexedMentions(body);
  let text = "";
  for (const [index, { value }] of (body?.spans ?? []).entries()) {
    if (value.case === "text") { textSpanOffsets.set(index, text.length); text += value.value; continue; }
    const quote = value.case === "fileQuote" || value.case === "reference" && value.value.excerpt !== undefined;
    const next = body?.spans[index + 1]?.value;
    const before: 0 | 1 | 2 = indexed && quote && text && !text.endsWith("\n\n") ? text.endsWith("\n") ? 1 : 2 : 0;
    const nextText = next?.case === "text" ? next.value : "";
    const after: 0 | 1 | 2 = indexed && quote && next && !nextText.startsWith("\n\n") ? nextText.startsWith("\n") ? 1 : 2 : 0;
    text += "\n".repeat(before);
    const position = { atomId: newId(), start: text.length, end: text.length };
    const pairedPadding = before || after ? { pairedPadding: { before, after } } : {};
    let atom: MobileComposerAtom;
    if (value.case === "pastedText") atom = { ...position, kind: "pasted-text", text: value.value };
    else if (value.case === "fileQuote") {
      const fq = value.value;
      atom = {
        ...position,
        ...pairedPadding,
        kind: "file-quote",
        sourceSessionId: fq.sourceSessionId,
        sourcePath: fq.sourcePath,
        text: fq.excerpt,
        ...(fq.startLine === undefined ? {} : { startLine: fq.startLine }),
        ...(fq.endLine === undefined ? {} : { endLine: fq.endLine })
      };
    } else if (value.case === "reference") {
      const ref = value.value, href = taskMessageReferenceHref(ref);
      if (ref.excerpt === undefined) atom = { ...position, kind: "route-reference", routeKind: "session", href,
        serialized: href, displayText: ref.label, sessionId: ref.sourceSessionId, messageId: ref.messageId, eventId: ref.eventId, referenceMessage: true };
      else if (ref.role === "user" || ref.role === "assistant") atom = { ...position, ...pairedPadding, kind: "quote", text: ref.excerpt,
        sourceSessionId: ref.sourceSessionId, sourceMessageId: ref.messageId, sourceEventId: ref.eventId, sourceRole: ref.role };
      else throw new LocalOnlyDraft();
    } else if (value.case === "routeReference") {
      const rr = value.value;
      if (rr.kind === "session") {
        if (!isValidPairedDraftRouteReferenceHref("session", rr.targetId, rr.href)) throw new LocalOnlyDraft();
        atom = { ...position, kind: "route-reference", routeKind: "session", href: rr.href,
          serialized: rr.serialized, displayText: rr.display, sessionId: rr.targetId };
      } else if (rr.kind === "project") {
        if (!isValidPairedDraftRouteReferenceHref("project", rr.targetId, rr.href)) throw new LocalOnlyDraft();
        atom = { ...position, kind: "route-reference", routeKind: "project", href: rr.href,
          serialized: rr.serialized, displayText: rr.display, projectId: rr.targetId };
      } else if (rr.kind === "path") {
        if (!rr.directory || !rr.targetId || !isValidPairedDraftFileQuotePath(rr.relativePath, false)) throw new LocalOnlyDraft();
        atom = { ...position, kind: "route-reference", routeKind: "path", workspaceId: rr.targetId,
          relativePath: rr.relativePath, directory: true, serialized: `@${rr.relativePath}`, displayText: rr.relativePath };
      } else throw new LocalOnlyDraft();
    } else throw new LocalOnlyDraft();
    text += mobileComposerAtomToken(atom);
    atoms.push({ ...atom, end: text.length });
    text += "\n".repeat(after);
  }
  const leading = text.length - text.trimStart().length;
  const mentions: MobileComposerMention[] = (body ? pairedDraftInlineMentions(body) : []).map(mention => {
    const { label, start, end, textSpanIndex } = mention.value;
    const offset = textSpanIndex === undefined ? leading : textSpanOffsets.get(textSpanIndex);
    if (offset === undefined) throw new LocalOnlyDraft();
    const position = { mentionId: newId(), displayText: label, start: start + offset, end: end + offset };
    if (mention.kind === "workspace") {
      const { workspaceId, relativePath, directory, lineRange } = mention.value;
      return { kind: "workspace", workspaceId, relativePath, directory, ...position,
        ...(lineRange ? { lineRange: { startLine: lineRange.startLine, endLine: lineRange.endLine } } : {}) };
    }
    if (mention.kind === "resource") {
      const { resourceId, discoveredRevision, resourceVersion, runtimeGeneration } = mention.value;
      return { kind: "resource", resourceId, discoveredRevision, resourceVersion: resourceVersion.toString(),
        runtimeGeneration: runtimeGeneration.toString(), ...position };
    }
    return mention.kind === "artifact"
      ? { kind: "artifact", artifactId: mention.value.artifactId, sourceSessionId: mention.value.sourceSessionId, ...position }
      : { kind: "session", sessionId: mention.value.sessionId, ...position };
  });
  const discard = async () => {
    await Promise.all([
      ...attachments.map(a => files.remove(profileId, a).catch(() => undefined)),
      ...extraOwnedIds.map(id => files.removeOwnedBytes(profileId, id).catch(() => undefined))
    ]);
  };
  try {
    for (const f of body?.files ?? []) {
      if (!policy) throw new LocalOnlyDraft();
      const sha256Hex = await files.digestOwnedBytes(f.data, signal);
      const staged = await files.stageVerifiedBytes(profileId, attachments, policy, {
        bytes: f.data, byteSize: f.data.length, fileName: f.name, mediaType: f.mediaType, sha256Hex
      }, newId, signal);
      if (f.annotation !== undefined) {
        const ann = f.annotation;
        if (staged.kind !== "image" || (staged.mediaType !== "image/png" && staged.mediaType !== "image/jpeg")
          || !canAnnotateMobileImage(ann.sourceMediaType)
          || !isAnnotatablePairedDraftImageMediaType(ann.sourceMediaType)
          || ann.sourceData.length > policy.maximumBytes) {
          extraOwnedIds.push(staged.attachmentId);
          throw new LocalOnlyDraft();
        }
        const strokes = normalizeImageMarks(ann.strokes);
        if (!strokes?.length) {
          extraOwnedIds.push(staged.attachmentId);
          throw new LocalOnlyDraft();
        }
        const sourceStorageId = newId();
        const sourceSha256Hex = await files.digestOwnedBytes(ann.sourceData, signal);
        try {
          await files.stageOwnedBytes(profileId, sourceStorageId, ann.sourceData, sourceSha256Hex, signal);
        } catch {
          extraOwnedIds.push(staged.attachmentId);
          throw new LocalOnlyDraft();
        }
        extraOwnedIds.push(sourceStorageId);
        let annotated: MobileComposerAttachment;
        try {
          // Freehand drafts need only normalized points. A paired label, step
          // or crop uses the same original pixel frame as the desktop editor.
          let size;
          if (strokes.some(stroke => stroke.kind && stroke.kind !== "pen")) {
            try { size = inspectMobileImageGalleryBytes(ann.sourceData, ann.sourceMediaType); }
            catch { /* Outside preview limits, keep normalized geometry and the paired rendered bytes. */ }
          }
          annotated = normalizeMobileComposerAttachment({
            ...staged,
            annotation: {
              source: {
                storageId: sourceStorageId,
                fileName: ann.sourceName,
                mediaType: ann.sourceMediaType,
                byteSize: ann.sourceData.length,
                sha256Hex: sourceSha256Hex,
                capturedAtUnixMs: staged.capturedAtUnixMs
              },
              ...(size ? { sourceSize: { width: size.width, height: size.height } } : {}),
              strokes
            }
          });
        } catch {
          extraOwnedIds.push(staged.attachmentId);
          throw new LocalOnlyDraft();
        }
        extraOwnedIds.pop();
        attachments.push(annotated);
      } else {
        attachments.push(staged);
      }
    }
    let replyQuote: MobileComposerDraft["replyQuote"];
    if (body?.replyQuote !== undefined) {
      const rq = body.replyQuote;
      if (rq.role !== "user" && rq.role !== "assistant") throw new LocalOnlyDraft();
      replyQuote = {
        generation: rq.generation.toString(),
        eventId: rq.eventId,
        messageId: rq.messageId,
        role: rq.role,
        excerpt: rq.excerpt
      };
    }
    const todoQuote: MobileComposerDraft["todoQuote"] = body?.todoQuote === undefined ? undefined : {
      partnerId: body.todoQuote.partnerId,
      todoId: body.todoQuote.todoId,
      revision: body.todoQuote.revision.toString(),
      title: body.todoQuote.title
    };
    let draft: MobileComposerDraft;
    try {
      draft = normalizeMobileComposerDraft({
        ...emptyMobileComposerDraft(),
        ...(replyQuote === undefined ? {} : { replyQuote }),
        ...(todoQuote === undefined ? {} : { todoQuote }),
        ...(body?.voiceDictation === true && text.trim() !== "" ? { voiceDictation: true as const } : {}),
        text,
        atoms,
        attachments,
        mentions
      });
    }
    catch { throw new LocalOnlyDraft("The mobile editor cannot preserve this draft's message blocks."); }
    checkPairedDraftRoundTrip(body, await encodeMobileDraft(draft, profileId, files, signal));
    return { draft, discard };
  } catch (error) { await discard(); throw error; }
}
