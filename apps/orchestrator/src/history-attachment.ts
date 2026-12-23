import { isInternalContinuation, type BlobRef } from "@joko/core";
import { operationBodyHash, type OperationalStore } from "@joko/store";

const excluded = /^(?:\.env(?:\..*)?|\.npmrc|\.DS_Store|Thumbs\.db|\.gitignore|\.gitattributes)$/iu;

function publicName(blob: BlobRef): string {
  const name = blob.fileName ?? "attachment";
  if (!name || name === "." || name === ".." || name.length > 255 || excluded.test(name.trim())
    || /[\\/:|\u0000-\u001f]/u.test(name) || !/^[\w.+-]+\/[\w.+-]+$/u.test(blob.mimeType)) {
    throw new Error("Unsupported attachment metadata.");
  }
  return name;
}

/** A message is a locator, never sufficient authority to read a global blob. */
export function captureHistoryAttachment(store: OperationalStore, callerId: string, sessionId: string, eventId: string, index: number) {
  function resolve() {
    const origin = store.findVisibleSessionMessageOrigin({ sessionId, eventId });
    const event = origin && store.findEvent(origin.eventId);
    if (!event || event.id !== eventId || event.sessionId !== sessionId || event.payload.type !== "message_complete"
      || isInternalContinuation(event.payload) || event.payload.partnerPrivateOrigin !== undefined) throw new Error("Invalid message.");
    const { blocks, role } = event.payload;
    const attachments = [
      ...blocks.filter(block => block.kind === "image"),
      ...blocks.filter(block => block.kind === "artifact")
    ];
    const attachment = attachments[index];
    if (!attachment || (role !== "user" && role !== "assistant")) throw new Error("Missing attachment.");
    const { blob } = attachment;
    const row = store.getArtifact(blob.id);
    if (blob.byteLength > 64 * 1024 * 1024 || operationBodyHash(blob) !== operationBodyHash(row.blob)) {
      throw new Error("Invalid attachment identity.");
    }
    const name = publicName(blob);
    let queueId: string | undefined;
    if (row.sessionId === undefined) {
      // Unscoped uploads have to come from this user input. An assistant echo,
      // pasted blob ID or workspace path cannot grant access to one.
      const queue = role === "user" && event.runId ? store.findQueueItemByRunId(sessionId, event.runId) : undefined;
      const inputs = attachment.kind === "image" ? queue?.body.images : queue?.body.files;
      if (!queue || !inputs?.some(item => operationBodyHash(item.blob) === operationBodyHash(blob))) {
        throw new Error("No matching input.");
      }
      queueId = queue.id;
    } else {
      store.getVisibleSessionArtifact(sessionId, blob.id);
    }
    const session = store.getSession(sessionId).descriptor;
    const identity = operationBodyHash({ blob, revision: row.revision.toString(), queueId, sessionId,
      backendId: session.backendId, targetId: session.targetId, binding: session.binding, eventId, index });
    return { blob, name, identity, bound: row.sessionId !== undefined };
  }
  const initial = resolve();
  const snapshot = initial.bound && sessionId !== callerId
    ? store.captureArtifactReferenceSnapshot(callerId, sessionId, initial.blob.id, index) : undefined;
  return { blob: initial.blob, name: initial.name, assertCurrent() {
    if (snapshot) store.assertArtifactReferenceSnapshot(snapshot);
    if (resolve().identity !== initial.identity) throw new Error("Attachment changed.");
  } };
}
