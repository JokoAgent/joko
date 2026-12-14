import { create } from "@bufbuild/protobuf";
import {
  appendPairedDraftText,
  checkPairedDraftRoundTrip,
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
  pairedDraftSessionMentionToken,
  pairedDraftWorkspaceMentionToken,
  taskMessageReferenceHref,
  type PairedComposerDraft
} from "@joko/contracts";
import { emptyMobileComposerDraft, mobileComposerAtomToken, normalizeMobileComposerDraft, type MobileComposerAtom,
  type MobileComposerDraft, type MobileComposerMention } from "./mobile-composer-document";
import type { MobileAttachmentFiles } from "./mobile-attachment-files";
import { normalizeMobileComposerAttachment, type MobileAttachmentPolicy, type MobileComposerAttachment } from "./mobile-attachments";
import { canAnnotateMobileImage, normalizeMobileAnnotationStrokes } from "./mobile-image-annotation";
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
  if (source.replyQuote || source.todoQuote || source.slashCommands.length || source.attachments.length > pairedDraftFileCount
    || totalBytes > pairedDraftFileBytes) throw new LocalOnlyDraft();
  const body = create(PairedComposerDraftSchema);
  const leading = source.text.length - source.text.trimStart().length;
  for (const mention of source.mentions) {
    if (source.atoms.length) throw new LocalOnlyDraft();
    const position = { label: mention.displayText, start: mention.start - leading, end: mention.end - leading };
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
  let cursor = 0;
  for (const a of source.atoms) {
    if (parseMobileIncomingSharePartIdentity(a.atomId)) throw new LocalOnlyDraft();
    appendPairedDraftText(body, source.text.slice(cursor, a.start));
    if (a.kind === "pasted-text") body.spans.push(create(ComposerDraftSpanSchema, { value: { case: "pastedText", value: a.text } }));
    else if (a.kind === "quote") body.spans.push(create(ComposerDraftSpanSchema, { value: { case: "reference", value: {
      sourceSessionId: a.sourceSessionId, messageId: a.sourceMessageId, eventId: a.sourceEventId,
      label: a.sourceRole, role: a.sourceRole, excerpt: a.text
    } } }));
    else if (a.kind === "file-quote") {
      if (!isValidPairedDraftFileQuotePath(a.sourcePath)) throw new LocalOnlyDraft();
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
    } else throw new LocalOnlyDraft();
    cursor = a.end;
  }
  appendPairedDraftText(body, source.text.slice(cursor));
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
          strokes: strokes.map(stroke => ({ points: stroke.points.map(point => ({ x: point.x, y: point.y })) }))
        })
      }));
    } else {
      body.files.push(create(ComposerDraftFileSchema, { name: a.fileName, mediaType: a.mediaType, data: owned.bytes }));
    }
  }
  return body.spans.length || body.files.length ? body : undefined;
}

export async function decodeMobileDraft(body: PairedComposerDraft | undefined, profileId: string, files: MobileAttachmentFiles,
  policy: MobileAttachmentPolicy | undefined, newId: () => string, signal: AbortSignal) {
  const atoms: MobileComposerAtom[] = [], attachments: MobileComposerAttachment[] = [];
  const extraOwnedIds: string[] = [];
  let text = "";
  for (const { value } of body?.spans ?? []) {
    if (value.case === "text") { text += value.value; continue; }
    const position = { atomId: newId(), start: text.length, end: text.length };
    let atom: MobileComposerAtom;
    if (value.case === "pastedText") atom = { ...position, kind: "pasted-text", text: value.value };
    else if (value.case === "fileQuote") {
      const fq = value.value;
      atom = {
        ...position,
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
      else if (ref.role === "user" || ref.role === "assistant") atom = { ...position, kind: "quote", text: ref.excerpt,
        sourceSessionId: ref.sourceSessionId, sourceMessageId: ref.messageId, sourceEventId: ref.eventId, sourceRole: ref.role };
      else throw new LocalOnlyDraft();
    } else throw new LocalOnlyDraft();
    text += mobileComposerAtomToken(atom);
    atoms.push({ ...atom, end: text.length });
  }
  const leading = text.length - text.trimStart().length;
  const mentions: MobileComposerMention[] = (body ? pairedDraftInlineMentions(body) : []).map(mention => {
    const { label, start, end } = mention.value;
    const position = { mentionId: newId(), displayText: label, start: start + leading, end: end + leading };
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
        let strokes: ReturnType<typeof normalizeMobileAnnotationStrokes>;
        try {
          strokes = normalizeMobileAnnotationStrokes(ann.strokes.map(stroke => ({
            points: stroke.points.map(point => ({ x: point.x, y: point.y }))
          })));
        } catch {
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
    let draft: MobileComposerDraft;
    try { draft = normalizeMobileComposerDraft({ ...emptyMobileComposerDraft(), text, atoms, attachments, mentions }); }
    catch { throw new LocalOnlyDraft("The mobile editor cannot preserve this draft's message blocks."); }
    checkPairedDraftRoundTrip(body, await encodeMobileDraft(draft, profileId, files, signal));
    return { draft, discard };
  } catch (error) { await discard(); throw error; }
}
