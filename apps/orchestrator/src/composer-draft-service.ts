import { createHash } from "node:crypto";
import { create, fromBinary } from "@bufbuild/protobuf";
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from "@connectrpc/connect";
import { ComposerDraftService, LocalOnlyDraft, PairedComposerDraftSchema, composerDraftFileDigest, pairedDraftBytes, pairedDraftFileCount, type PairedComposerDraft } from "@joko/contracts";
import type { OrchestratorApplication } from "./application.js";

export function composerDraftService({ connections, store, sessionHost }: Pick<OrchestratorApplication,
  "connections" | "store"> & { sessionHost: Pick<OrchestratorApplication["sessionHost"], "canSyncComposerDraft"> }): ServiceImpl<typeof ComposerDraftService> {
  const fileDigests = new Map<string, string[]>();
  const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const authorize = (context: HandlerContext, sessionId: string, generation?: bigint) => {
    context.signal.throwIfAborted();
    const actor = connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
    const device = store.getDevice(actor.deviceId);
    if (device.state !== "active" || !["web", "desktop", "mobile"].includes(device.kind)) {
      throw new ConnectError("An active paired editor is required.", Code.PermissionDenied);
    }
    const session = store.findSession(sessionId);
    if (!session || !sessionHost.canSyncComposerDraft(session)) throw new ConnectError("Draft unavailable.", Code.PermissionDenied);
    if (generation !== BigInt(session.descriptor.binding.generation)) throw new ConnectError("Task generation changed.", Code.FailedPrecondition);
    return actor.deviceId;
  };
  const references = (id: string, draft: PairedComposerDraft) => {
    for (const { value } of draft.spans) {
      if (value.case !== "reference") continue;
      const ref = value.value;
      const origin = ref.sourceSessionId === id && store.findVisibleSessionMessageOrigin({
        sessionId: id, eventId: ref.eventId,
        ...(ref.role === "user" || ref.role === "assistant" ? { role: ref.role } : {})
      });
      if (!origin || origin.messageId !== ref.messageId || origin.eventId !== ref.eventId) {
        throw new ConnectError("The original message is unavailable in this task.", Code.FailedPrecondition);
      }
    }
  };
  return {
    getComposerDraft(request, context) {
      authorize(context, request.sessionId, request.generation);
      const { body, ...head } = store.readComposerDraft(request.sessionId, request.includeDraft);
      const draft = body && fromBinary(PairedComposerDraftSchema, body);
      if (draft) references(request.sessionId, draft);
      let hashes = fileDigests.get(head.digest);
      if (request.includeFileDigests && head.digest && !hashes) {
        const bytes = draft ? undefined : store.readComposerDraft(request.sessionId, true).body;
        const saved = draft ?? (bytes && fromBinary(PairedComposerDraftSchema, bytes));
        if (saved) {
          hashes = saved.files.map(file => composerDraftFileDigest(file, digest));
          // Cache metadata only. Editor polling does not repeatedly load or hash attachments.
          if (fileDigests.size >= 200) fileDigests.delete(fileDigests.keys().next().value!);
          fileDigests.set(head.digest, hashes);
        }
      }
      return { state: { ...head, draft, fileDigests: request.includeFileDigests ? hashes : undefined } };
    },
    writeComposerDraft(request, context) {
      const device = authorize(context, request.sessionId, request.generation);
      if (request.expectedRevision === undefined) throw new ConnectError("Missing draft revision.", Code.InvalidArgument);
      let body: Uint8Array | undefined;
      let draft = request.change.case === "save" ? request.change.value : undefined;
      if (request.change.case === "patch") {
        const patch = request.change.value;
        if (patch.files.length > pairedDraftFileCount || !/^[a-f0-9]{64}$/u.test(patch.expectedDigest)) {
          throw new ConnectError("Invalid draft attachment update.", Code.InvalidArgument);
        }
        const base = store.readComposerDraft(request.sessionId, true);
        if (base.revision !== request.expectedRevision) throw new ConnectError("Draft revision changed.", Code.Aborted);
        const previous = base.body && fromBinary(PairedComposerDraftSchema, base.body);
        const files = patch.files.map(({ source }) => {
          const file = source.case === "upload" ? source.value : source.case === "previousIndex" ? previous?.files[source.value] : undefined;
          if (!file) throw new ConnectError("Draft attachment is unavailable at the requested revision.", Code.InvalidArgument);
          return file;
        });
        draft = create(PairedComposerDraftSchema, { spans: patch.spans, files });
      }
      if (draft) {
        try { body = pairedDraftBytes(request.sessionId, draft); }
        catch (error) {
          if (error instanceof LocalOnlyDraft) throw new ConnectError(error.message, Code.InvalidArgument);
          throw error;
        }
        if (request.change.case === "patch" && digest(body) !== request.change.value.expectedDigest) {
          throw new ConnectError("Draft attachment content changed.", Code.FailedPrecondition);
        }
        references(request.sessionId, draft);
      } else if (request.change.case !== "clear" || !request.change.value) {
        throw new ConnectError("Missing draft change.", Code.InvalidArgument);
      }
      const state = store.writeComposerDraft(request.sessionId, request.expectedRevision, device, body);
      if (!state) throw new ConnectError("Draft revision changed.", Code.Aborted);
      return { state: { revision: state.revision, digest: state.digest, writerDeviceId: state.writerDeviceId } };
    }
  };
}
