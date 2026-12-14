import { createHash } from "node:crypto";
import { create, fromBinary } from "@bufbuild/protobuf";
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from "@connectrpc/connect";
import {
  SubscribeComposerDraftsResponseSchema,
  ComposerDraftService,
  ComposerDraftSummarySchema,
  ListComposerDraftsResponseSchema,
  LocalOnlyDraft,
  PairedComposerDraftSchema,
  composerDraftFileDigest,
  pairedDraftBytes,
  pairedDraftFileCount,
  type ComposerDraftSummary,
  type GetComposerDraftRequest,
  type ListComposerDraftsResponse,
  type PairedComposerDraft
} from "@joko/contracts";
import { StoreError, type ComposerDraftSummaryRecord } from "@joko/store";
import type { OrchestratorApplication } from "./application.js";

const DRAFT_SUBSCRIPTION_SWEEP_MS = 60_000;

export function composerDraftService(
  { connections, store, sessionHost, serverId }: Pick<OrchestratorApplication, "connections" | "store" | "serverId">
    & { sessionHost: Pick<OrchestratorApplication["sessionHost"], "canSyncComposerDraft"> },
  shutdownSignal?: AbortSignal
): ServiceImpl<typeof ComposerDraftService> {
  const fileDigests = new Map<string, string[]>();
  const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const assertActiveEditor = (deviceId: string) => {
    const device = store.getDevice(deviceId);
    if (device.state !== "active" || !["web", "desktop", "mobile"].includes(device.kind)) {
      throw new ConnectError("An active paired editor is required.", Code.PermissionDenied);
    }
    return device;
  };
  const authenticateEditor = (context: HandlerContext) => {
    context.signal.throwIfAborted();
    const actor = connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
    assertActiveEditor(actor.deviceId);
    return actor.deviceId;
  };
  const authorize = (context: HandlerContext, { sessionId, generation, newComposer }: Pick<GetComposerDraftRequest, "sessionId" | "generation" | "newComposer">) => {
    const deviceId = authenticateEditor(context);
    if (newComposer) {
      if (sessionId || generation !== undefined) throw new ConnectError("Ambiguous composer scope.", Code.InvalidArgument);
      if (!serverId || newComposer.serverId !== serverId) throw new ConnectError("The original paired node is required.", Code.PermissionDenied);
      return { deviceId, owner: { newComposerServerId: serverId } };
    }
    const session = store.findSession(sessionId);
    if (!session || !sessionHost.canSyncComposerDraft(session)) throw new ConnectError("Draft unavailable.", Code.PermissionDenied);
    if (generation !== BigInt(session.descriptor.binding.generation)) throw new ConnectError("Task generation changed.", Code.FailedPrecondition);
    return { deviceId, owner: sessionId };
  };
  const references = (owner: string | { newComposerServerId: string }, draft: PairedComposerDraft) => {
    const checkedSources = new Set<string>();
    const assertSourceSession = (sourceSessionId: string) => {
      if (typeof owner === "string" && sourceSessionId === owner) return;
      if (checkedSources.has(sourceSessionId)) return;
      const source = store.findSession(sourceSessionId);
      if (!source || !sessionHost.canSyncComposerDraft(source)) {
        throw new ConnectError("Draft unavailable.", Code.PermissionDenied);
      }
      checkedSources.add(sourceSessionId);
    };
    for (const { value } of draft.spans) {
      if (value.case === "fileQuote") {
        assertSourceSession(value.value.sourceSessionId);
        continue;
      }
      if (value.case !== "reference") continue;
      const ref = value.value;
      if (ref.excerpt === undefined) {
        if (typeof owner !== "string") throw new ConnectError("A copied selection is required.", Code.InvalidArgument);
        if (ref.sourceSessionId !== owner) throw new ConnectError("A whole-message reference must belong to this task.", Code.InvalidArgument);
      } else {
        assertSourceSession(ref.sourceSessionId);
      }
      const origin = store.findVisibleSessionMessageOrigin({
        sessionId: ref.sourceSessionId, eventId: ref.eventId,
        ...(ref.role === "user" || ref.role === "assistant" ? { role: ref.role } : {})
      });
      if (!origin || origin.messageId !== ref.messageId || origin.eventId !== ref.eventId) {
        throw new ConnectError("The original message is unavailable in this task.", Code.FailedPrecondition);
      }
    }
    for (const mention of draft.sessionMentions) assertSourceSession(mention.sessionId);
    for (const mention of draft.artifactMentions) {
      assertSourceSession(mention.sourceSessionId);
      try { store.getVisibleSessionArtifact(mention.sourceSessionId, mention.artifactId); }
      catch (error) {
        if (!(error instanceof StoreError)) throw error;
        throw new ConnectError("The original task artifact is unavailable.", Code.PermissionDenied);
      }
    }
  };
  const assertArtifactMentionSupport = (supported: boolean, draft?: PairedComposerDraft) => {
    if (!supported && draft?.artifactMentions.length) {
      throw new ConnectError("This editor cannot keep artifact references in paired drafts.", Code.FailedPrecondition);
    }
  };
  const toSummary = (record: ComposerDraftSummaryRecord, generation: bigint): ComposerDraftSummary =>
    create(ComposerDraftSummarySchema, {
      sessionId: record.sessionId ?? "",
      generation,
      revision: record.revision,
      digest: record.hasDraft ? record.digest : "",
      writerDeviceId: record.writerDeviceId,
      updatedAtMs: BigInt(record.updatedAt),
      hasDraft: record.hasDraft
    });
  const listAuthorizedSummaries = (includeNewComposer: boolean): ListComposerDraftsResponse => {
    const { drafts, newComposer } = store.listComposerDraftSummaries(includeNewComposer && serverId ? serverId : undefined);
    const authorized: ComposerDraftSummary[] = [];
    for (const row of drafts) {
      if (!row.sessionId || !row.hasDraft) continue;
      const session = store.findSession(row.sessionId);
      if (!session || session.descriptor.archived || session.descriptor.deletedAt !== undefined
        || !sessionHost.canSyncComposerDraft(session)) continue;
      authorized.push(toSummary(row, BigInt(session.descriptor.binding.generation)));
    }
    return create(ListComposerDraftsResponseSchema, {
      drafts: authorized,
      ...(newComposer !== undefined ? { newComposer: toSummary(newComposer, 0n) } : {})
    });
  };
  return {
    getComposerDraft(request, context) {
      const { owner } = authorize(context, request);
      const { body, revision, writerDeviceId, digest: headDigest } = store.readComposerDraft(owner, request.includeDraft);
      const draft = body && fromBinary(PairedComposerDraftSchema, body);
      assertArtifactMentionSupport(request.supportsArtifactMentions, draft);
      if (draft) references(owner, draft);
      let hashes = fileDigests.get(headDigest);
      if (request.includeFileDigests && headDigest && !hashes) {
        const bytes = draft ? undefined : store.readComposerDraft(owner, true).body;
        const saved = draft ?? (bytes && fromBinary(PairedComposerDraftSchema, bytes));
        if (saved) {
          hashes = saved.files.map(file => composerDraftFileDigest(file, digest));
          // Cache metadata only. Editor polling does not repeatedly load or hash attachments.
          if (fileDigests.size >= 200) fileDigests.delete(fileDigests.keys().next().value!);
          fileDigests.set(headDigest, hashes);
        }
      }
      return { state: { revision, digest: headDigest, writerDeviceId, draft, supportsSessionMentions: true, supportsArtifactMentions: true,
        fileDigests: request.includeFileDigests ? hashes : undefined } };
    },
    writeComposerDraft(request, context) {
      const { owner, deviceId } = authorize(context, request);
      if (request.expectedRevision === undefined) throw new ConnectError("Missing draft revision.", Code.InvalidArgument);
      const base = request.change.case === "patch" || !request.supportsArtifactMentions ? store.readComposerDraft(owner, true) : undefined;
      if (base && base.revision !== request.expectedRevision) throw new ConnectError("Draft revision changed.", Code.Aborted);
      const previous = base?.body && fromBinary(PairedComposerDraftSchema, base.body);
      assertArtifactMentionSupport(request.supportsArtifactMentions, previous);
      let body: Uint8Array | undefined;
      let draft = request.change.case === "save" ? request.change.value : undefined;
      if (request.change.case === "patch") {
        const patch = request.change.value;
        if (patch.files.length > pairedDraftFileCount || !/^[a-f0-9]{64}$/u.test(patch.expectedDigest)) {
          throw new ConnectError("Invalid draft attachment update.", Code.InvalidArgument);
        }
        const files = patch.files.map(({ source }) => {
          const file = source.case === "upload" ? source.value : source.case === "previousIndex" ? previous?.files[source.value] : undefined;
          if (!file) throw new ConnectError("Draft attachment is unavailable at the requested revision.", Code.InvalidArgument);
          return file;
        });
        draft = create(PairedComposerDraftSchema, { spans: patch.spans, files, sessionMentions: patch.sessionMentions, artifactMentions: patch.artifactMentions });
      }
      if (draft) {
        assertArtifactMentionSupport(request.supportsArtifactMentions, draft);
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
    },
    listComposerDrafts(request, context) {
      authenticateEditor(context);
      return listAuthorizedSummaries(request.includeNewComposer);
    },
    async *subscribeComposerDrafts(request, context) {
      const deviceId = authenticateEditor(context);
      const pending: ComposerDraftSummaryRecord[] = [];
      let wake: (() => void) | undefined;
      const notify = () => { const resolve = wake; wake = undefined; resolve?.(); };
      const unsubscribe = store.subscribeComposerDraftChanges((change) => {
        pending.push(change);
        notify();
      });
      const unsubscribeRevoked = typeof connections.onDeviceRevoked === "function"
        ? connections.onDeviceRevoked(deviceId, notify)
        : () => {};
      const onAbort = () => notify();
      context.signal.addEventListener("abort", onAbort, { once: true });
      shutdownSignal?.addEventListener("abort", onAbort, { once: true });
      const visibleSessions = new Set<string>();
      const visibleNew = { revision: 0n, hasDraft: false };
      try {
        const snapshot = listAuthorizedSummaries(request.includeNewComposer);
        for (const item of snapshot.drafts) {
          if (item.hasDraft && item.sessionId) visibleSessions.add(item.sessionId);
        }
        if (snapshot.newComposer) {
          visibleNew.revision = snapshot.newComposer.revision;
          visibleNew.hasDraft = snapshot.newComposer.hasDraft;
        }
        yield create(SubscribeComposerDraftsResponseSchema, { event: { case: "snapshot", value: snapshot } });
        while (!context.signal.aborted && !shutdownSignal?.aborted) {
          if (pending.length === 0) {
            await new Promise<void>((resolve) => {
              let timer: ReturnType<typeof setTimeout> | undefined;
              const done = () => {
                if (timer !== undefined) clearTimeout(timer);
                resolve();
              };
              wake = done;
              timer = setTimeout(() => {
                if (wake === done) wake = undefined;
                done();
              }, DRAFT_SUBSCRIPTION_SWEEP_MS);
            });
            if (context.signal.aborted || shutdownSignal?.aborted) break;
            assertActiveEditor(deviceId);
            if (pending.length === 0) {
              // Periodic sweep triggers 30-day TTL expiration and detects permission changes.
              const latest = listAuthorizedSummaries(request.includeNewComposer);
              const currentVisible = new Set(latest.drafts.map(item => item.sessionId));
              for (const sessionId of [...visibleSessions]) {
                if (currentVisible.has(sessionId)) continue;
                visibleSessions.delete(sessionId);
                const session = store.findSession(sessionId);
                const head = store.readComposerDraft(sessionId, false);
                yield create(SubscribeComposerDraftsResponseSchema, {
                  event: {
                    case: "updated",
                    value: create(ComposerDraftSummarySchema, {
                      sessionId,
                      generation: BigInt(session?.descriptor.binding.generation ?? 0),
                      revision: head.revision,
                      digest: "",
                      writerDeviceId: head.writerDeviceId,
                      updatedAtMs: BigInt(head.updatedAt),
                      hasDraft: false
                    })
                  }
                });
              }
              continue;
            }
          }
          assertActiveEditor(deviceId);
          while (pending.length > 0 && !context.signal.aborted && !shutdownSignal?.aborted) {
            const change = pending.shift()!;
            if (change.newComposerServerId !== undefined) {
              if (!request.includeNewComposer || !serverId || change.newComposerServerId !== serverId) continue;
              visibleNew.revision = change.revision;
              visibleNew.hasDraft = change.hasDraft;
              yield create(SubscribeComposerDraftsResponseSchema, {
                event: { case: "newComposerUpdated", value: toSummary(change, 0n) }
              });
              continue;
            }
            if (!change.sessionId) continue;
            const session = store.findSession(change.sessionId);
            const authorized = Boolean(session && !session.descriptor.archived && session.descriptor.deletedAt === undefined
              && sessionHost.canSyncComposerDraft(session));
            if (authorized && change.hasDraft) {
              visibleSessions.add(change.sessionId);
              yield create(SubscribeComposerDraftsResponseSchema, {
                event: { case: "updated", value: toSummary(change, BigInt(session!.descriptor.binding.generation)) }
              });
            } else if (visibleSessions.delete(change.sessionId)) {
              yield create(SubscribeComposerDraftsResponseSchema, {
                event: {
                  case: "updated",
                  value: create(ComposerDraftSummarySchema, {
                    sessionId: change.sessionId,
                    generation: BigInt(session?.descriptor.binding.generation ?? 0),
                    revision: change.revision,
                    digest: "",
                    writerDeviceId: change.writerDeviceId,
                    updatedAtMs: BigInt(change.updatedAt),
                    hasDraft: false
                  })
                }
              });
            }
          }
        }
      } finally {
        unsubscribe();
        unsubscribeRevoked();
        context.signal.removeEventListener("abort", onAbort);
        shutdownSignal?.removeEventListener("abort", onAbort);
      }
    }
  };
}
