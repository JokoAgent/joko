import { fromBinary } from "@bufbuild/protobuf";
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from "@connectrpc/connect";
import { ComposerDraftService, LocalOnlyDraft, PairedComposerDraftSchema, pairedDraftBytes, type PairedComposerDraft } from "@joko/contracts";
import type { OrchestratorApplication } from "./application.js";

export function composerDraftService({ connections, store, sessionHost }: Pick<OrchestratorApplication,
  "connections" | "store"> & { sessionHost: Pick<OrchestratorApplication["sessionHost"], "canSyncComposerDraft"> }): ServiceImpl<typeof ComposerDraftService> {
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
      return { state: { ...head, draft } };
    },
    writeComposerDraft(request, context) {
      const device = authorize(context, request.sessionId, request.generation);
      if (request.expectedRevision === undefined) throw new ConnectError("Missing draft revision.", Code.InvalidArgument);
      let body: Uint8Array | undefined;
      if (request.change.case === "save") {
        try { body = pairedDraftBytes(request.sessionId, request.change.value); }
        catch (error) {
          if (error instanceof LocalOnlyDraft) throw new ConnectError(error.message, Code.InvalidArgument);
          throw error;
        }
        references(request.sessionId, request.change.value);
      } else if (request.change.case !== "clear" || !request.change.value) {
        throw new ConnectError("Missing draft change.", Code.InvalidArgument);
      }
      const state = store.writeComposerDraft(request.sessionId, request.expectedRevision, device, body);
      if (!state) throw new ConnectError("Draft revision changed.", Code.Aborted);
      return { state: { revision: state.revision, digest: state.digest, writerDeviceId: state.writerDeviceId } };
    }
  };
}
