import { createHash } from "node:crypto";
import { create, fromBinary } from "@bufbuild/protobuf";
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from "@connectrpc/connect";
import { ComposerDraftService, LocalOnlyDraft, PairedComposerDraftSchema, composerDraftFileDigest, pairedDraftBytes, pairedDraftFileCount, type GetComposerDraftRequest, type PairedComposerDraft } from "@joko/contracts";
import type { OrchestratorApplication } from "./application.js";

export function composerDraftService({ connections, store, sessionHost, serverId }: Pick<OrchestratorApplication,
  "connections" | "store" | "serverId"> & { sessionHost: Pick<OrchestratorApplication["sessionHost"], "canSyncComposerDraft"> }): ServiceImpl<typeof ComposerDraftService> {
  const fileDigests = new Map<string, string[]>();
  const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const authorize = (context: HandlerContext, { sessionId, generation, newComposer }: Pick<GetComposerDraftRequest, "sessionId" | "generation" | "newComposer">) => {
    context.signal.throwIfAborted();
    const actor = connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
    const device = store.getDevice(actor.deviceId);
    if (device.state !== "active" || !["web", "desktop", "mobile"].includes(device.kind)) {
      throw new ConnectError("An active paired editor is required.", Code.PermissionDenied);
    }
    if (newComposer) {
      if (sessionId || generation !== undefined) throw new ConnectError("Ambiguous composer scope.", Code.InvalidArgument);
      if (!serverId || newComposer.serverId !== serverId) throw new ConnectError("The original paired node is required.", Code.PermissionDenied);
      return { deviceId: actor.deviceId, owner: { newComposerServerId: serverId } };
    }
    const session = store.findSession(sessionId);
    if (!session || !sessionHost.canSyncComposerDraft(session)) throw new ConnectError("Draft unavailable.", Code.PermissionDenied);
    if (generation !== BigInt(session.descriptor.binding.generation)) throw new ConnectError("Task generation changed.", Code.FailedPrecondition);
    return { deviceId: actor.deviceId, owner: sessionId };
  };
  const references = (owner: string | { newComposerServerId: string }, draft: PairedComposerDraft) => {
    const checkedSources = new Set<string>();
    for (const { value } of draft.spans) {
      if (value.case !== "reference") continue;
      const ref = value.value;
      if (typeof owner !== "string") {
        if (ref.excerpt === undefined) throw new ConnectError("A copied selection is required.", Code.InvalidArgument);
        if (!checkedSources.has(ref.sourceSessionId)) {
          const source = store.findSession(ref.sourceSessionId);
          if (!source || !sessionHost.canSyncComposerDraft(source)) throw new ConnectError("Draft unavailable.", Code.PermissionDenied);
          checkedSources.add(ref.sourceSessionId);
        }
      }
      const origin = (typeof owner !== "string" || ref.sourceSessionId === owner) && store.findVisibleSessionMessageOrigin({
        sessionId: ref.sourceSessionId, eventId: ref.eventId,
        ...(ref.role === "user" || ref.role === "assistant" ? { role: ref.role } : {})
      });
      if (!origin || origin.messageId !== ref.messageId || origin.eventId !== ref.eventId) {
        throw new ConnectError("The original message is unavailable in this task.", Code.FailedPrecondition);
      }
    }
  };
  return {
    getComposerDraft(request, context) {
      const { owner } = authorize(context, request);
      const { body, ...head } = store.readComposerDraft(owner, request.includeDraft);
      const draft = body && fromBinary(PairedComposerDraftSchema, body);
      if (draft) references(owner, draft);
      let hashes = fileDigests.get(head.digest);
      if (request.includeFileDigests && head.digest && !hashes) {
        const bytes = draft ? undefined : store.readComposerDraft(owner, true).body;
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
      const { owner, deviceId } = authorize(context, request);
      if (request.expectedRevision === undefined) throw new ConnectError("Missing draft revision.", Code.InvalidArgument);
      let body: Uint8Array | undefined;
      let draft = request.change.case === "save" ? request.change.value : undefined;
      if (request.change.case === "patch") {
        const patch = request.change.value;
        if (patch.files.length > pairedDraftFileCount || !/^[a-f0-9]{64}$/u.test(patch.expectedDigest)) {
          throw new ConnectError("Invalid draft attachment update.", Code.InvalidArgument);
        }
        const base = store.readComposerDraft(owner, true);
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
        try { body = pairedDraftBytes(typeof owner === "string" ? owner : undefined, draft); }
        catch (error) {
          if (error instanceof LocalOnlyDraft) throw new ConnectError(error.message, Code.InvalidArgument);
          throw error;
        }
        if (request.change.case === "patch" && digest(body) !== request.change.value.expectedDigest) {
          throw new ConnectError("Draft attachment content changed.", Code.FailedPrecondition);
        }
        references(owner, draft);
      } else if (request.change.case !== "clear" || !request.change.value) {
        throw new ConnectError("Missing draft change.", Code.InvalidArgument);
      }
      const state = store.writeComposerDraft(owner, request.expectedRevision, deviceId, body);
      if (!state) throw new ConnectError("Draft revision changed.", Code.Aborted);
      return { state: { revision: state.revision, digest: state.digest, writerDeviceId: state.writerDeviceId } };
    }
  };
}
