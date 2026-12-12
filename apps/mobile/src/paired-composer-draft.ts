import { create } from "@bufbuild/protobuf";
import { appendPairedDraftText, checkPairedDraftRoundTrip, ComposerDraftFileSchema, ComposerDraftSpanSchema, LocalOnlyDraft,
  PairedComposerDraftSchema, pairedDraftFileBytes, pairedDraftFileCount, taskMessageReferenceHref, type PairedComposerDraft } from "@joko/contracts";
import { emptyMobileComposerDraft, mobileComposerAtomToken, normalizeMobileComposerDraft, type MobileComposerAtom,
  type MobileComposerDraft } from "./mobile-composer-document";
import type { MobileAttachmentFiles } from "./mobile-attachment-files";
import type { MobileAttachmentPolicy, MobileComposerAttachment } from "./mobile-attachments";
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
  if (source.replyQuote || source.todoQuote || source.mentions.length || source.slashCommands.length || source.attachments.length > pairedDraftFileCount
    || source.attachments.reduce((n, a) => n + a.byteSize, 0) > pairedDraftFileBytes) throw new LocalOnlyDraft();
  const body = create(PairedComposerDraftSchema);
  let cursor = 0;
  for (const a of source.atoms) {
    if (parseMobileIncomingSharePartIdentity(a.atomId)) throw new LocalOnlyDraft();
    appendPairedDraftText(body, source.text.slice(cursor, a.start));
    if (a.kind === "pasted-text") body.spans.push(create(ComposerDraftSpanSchema, { value: { case: "pastedText", value: a.text } }));
    else if (a.kind === "quote") body.spans.push(create(ComposerDraftSpanSchema, { value: { case: "reference", value: {
      sourceSessionId: a.sourceSessionId, messageId: a.sourceMessageId, eventId: a.sourceEventId,
      label: a.sourceRole, role: a.sourceRole, excerpt: a.text
    } } }));
    else if (a.kind === "route-reference" && a.routeKind === "session" && a.referenceMessage && a.messageId && a.eventId) {
      body.spans.push(create(ComposerDraftSpanSchema, { value: { case: "reference", value: {
        sourceSessionId: a.sessionId, messageId: a.messageId, eventId: a.eventId, label: a.displayText
      } } }));
    } else throw new LocalOnlyDraft();
    cursor = a.end;
  }
  appendPairedDraftText(body, source.text.slice(cursor));
  for (const a of source.attachments) {
    if (a.annotation || parseMobileIncomingSharePartIdentity(a.attachmentId)) throw new LocalOnlyDraft();
    // An uploaded Blob ID alone never authorizes a download.
    const owned = await files.readOwnedBytes(profileId, a.attachmentId, a.byteSize, a.sha256Hex, signal)
      .catch(() => { throw new LocalOnlyDraft(); });
    body.files.push(create(ComposerDraftFileSchema, { name: a.fileName, mediaType: a.mediaType, data: owned.bytes }));
  }
  return body.spans.length || body.files.length ? body : undefined;
}

export async function decodeMobileDraft(body: PairedComposerDraft | undefined, profileId: string, files: MobileAttachmentFiles,
  policy: MobileAttachmentPolicy | undefined, newId: () => string, signal: AbortSignal) {
  const atoms: MobileComposerAtom[] = [], attachments: MobileComposerAttachment[] = [];
  let text = "";
  for (const { value } of body?.spans ?? []) {
    if (value.case === "text") { text += value.value; continue; }
    const position = { atomId: newId(), start: text.length, end: text.length };
    let atom: MobileComposerAtom;
    if (value.case === "pastedText") atom = { ...position, kind: "pasted-text", text: value.value };
    else if (value.case === "reference") {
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
  const discard = () => Promise.all(attachments.map(a => files.remove(profileId, a)));
  try {
    for (const f of body?.files ?? []) {
      if (!policy) throw new LocalOnlyDraft();
      const sha256Hex = await files.digestOwnedBytes(f.data, signal);
      attachments.push(await files.stageVerifiedBytes(profileId, attachments, policy, {
        bytes: f.data, byteSize: f.data.length, fileName: f.name, mediaType: f.mediaType, sha256Hex
      }, newId, signal));
    }
    let draft: MobileComposerDraft;
    try { draft = normalizeMobileComposerDraft({ ...emptyMobileComposerDraft(), text, atoms, attachments }); }
    catch { throw new LocalOnlyDraft("The mobile editor cannot preserve this draft's message blocks."); }
    checkPairedDraftRoundTrip(body, await encodeMobileDraft(draft, profileId, files, signal));
    return { draft, discard };
  } catch (error) { await discard(); throw error; }
}
