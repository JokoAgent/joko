import { NativeResponseIdentities, NATIVE_RESPONSE_IDENTITY_FIELD, validNativeResponseId } from "@joko/core";
import type { OperationalStore, QueueItemRecord } from "@joko/store";

type OperatorIdentity = { actualModelId?: string; upstreamProvider?: string };
export type StandaloneResponseOwner = { runId: string; attemptId?: string; recoveredDispatch?: { operationId: string; attemptId: string } };
export type StandaloneSessionScope = { sessionId: string; backendId: string; targetId: string };

/** Native history recovery can close a dispatched queue item using a separate, service-owned settlement Attempt. */
export function standaloneRecoveredDispatch(sessionId: string, run: StandaloneResponseOwner & { queueItemId?: string },
  item: Pick<QueueItemRecord, "id" | "sessionId" | "runId" | "attemptId" | "state" | "operationId">) {
  if (item.sessionId !== sessionId || item.runId !== run.runId || item.id !== run.queueItemId) throw new Error("The dispatched queue item does not own this trial Run.");
  if (!run.attemptId || !item.attemptId || run.attemptId === item.attemptId || !["completed", "cancelled", "failed"].includes(item.state)) return undefined;
  return { attemptId: item.attemptId, operationId: item.operationId };
}

export function ownsStandaloneResponse(owner: StandaloneResponseOwner | undefined, attemptId: string | undefined, operationId: string | undefined,
  nativeEntryId: string | undefined): boolean {
  if (!owner?.attemptId) return false;
  if (attemptId) return attemptId === owner.attemptId || attemptId === owner.recoveredDispatch?.attemptId;
  // A generation change drops the old Attempt from the projected history entry. The Host still binds the recovered suffix to its original operation and Run.
  return !!nativeEntryId && !!owner.recoveredDispatch && operationId === owner.recoveredDispatch.operationId;
}

export function standaloneOperatorIdentity(environment: NodeJS.ProcessEnv): OperatorIdentity {
  const actualModelId = environment.JOKO_STANDALONE_ACTUAL_MODEL, upstreamProvider = environment.JOKO_STANDALONE_UPSTREAM_PROVIDER;
  for (const id of [actualModelId, upstreamProvider]) {
    if (id !== undefined && !validNativeResponseId(id)) throw new Error("Supply a bounded, nonempty identifier for the asserted model or upstream Provider.");
  }
  return { actualModelId, upstreamProvider };
}

export function standaloneNativeIdentity(store: Pick<OperationalStore, "listEvents">, scope: StandaloneSessionScope,
  turns: readonly (StandaloneResponseOwner & { continuations?: readonly StandaloneResponseOwner[] })[], asserted: OperatorIdentity = {}) {
  const attempts = new Map(turns.flatMap(turn => [turn, ...turn.continuations ?? []]).map(run => [run.runId, run]));
  const collected = new NativeResponseIdentities();
  let afterCursor: bigint | undefined;
  for (;;) {
    const page = store.listEvents({ sessionId: scope.sessionId, messageCompleteOnly: true, order: "asc", afterCursor, limit: 64 });
    for (const event of page) {
      const metadata = event.metadata;
      if (event.sessionId !== scope.sessionId || event.backendId !== scope.backendId || event.targetId !== scope.targetId || !event.runId
        || event.payload.type !== "message_complete" || event.payload.role !== "assistant" || event.payload.partnerPrivateOrigin
        || !metadata || (metadata.namespace !== scope.backendId && metadata.namespace !== scope.backendId + ".native_history")
        || !ownsStandaloneResponse(attempts.get(event.runId), event.attemptId, event.operationId,
          event.payload.nativeHistory?.identity?.entryId)) continue;
      const observed = metadata.fields[NATIVE_RESPONSE_IDENTITY_FIELD];
      if (observed !== undefined) collected.readMetadata(observed);
      else if (event.payload.modelSubstitution) collected.observe(event.payload.modelSubstitution.actualModelId);
    }
    if (page.length < 64) break;
    afterCursor = page[page.length - 1]!.globalCursor;
  }
  const { observedModels, requestIds, truncated } = collected.snapshot();
  const observedModel = !truncated && observedModels.length === 1 ? observedModels[0] : undefined;
  return { actualModelId: asserted.actualModelId ?? observedModel ?? null, upstreamProvider: asserted.upstreamProvider ?? null,
    observedModels, requestIds, truncated, gatewayAttested: false, requestIdsSource: requestIds.length ? "native-event" : "unknown",
    modelSource: asserted.actualModelId ? "operator-asserted" : observedModel ? "native-event" : "unknown",
    upstreamProviderSource: asserted.upstreamProvider ? "operator-asserted" : "unknown" } as const;
}
