import { createClient, type Transport } from "@connectrpc/connect";
import { decodeModelSpeed, SessionService } from "@joko/contracts";

export interface HistoryForkLocation {
  readonly sessionId: string;
  readonly expectedGeneration: bigint;
  readonly messageId: string;
  readonly eventId: string;
}

/** Older nodes omit the hint. A partial or differently scoped response
 * must leave the destination picker untouched. */
export async function readHistoryForkSource(transport: Transport, location: HistoryForkLocation, signal: AbortSignal) {
  const { sessionId, ...anchor } = location;
  const response = await createClient(SessionService, transport).getSession({ sessionId, historyForkAnchor: anchor },
    { signal, timeoutMs: 5_000 });
  signal.throwIfAborted();
  const { session, historyForkAnchor: echoed, historyForkSource: target } = response;
  const selection = target?.model, model = selection?.model;
  if (!session?.historyForkSourceAllowed || session.sessionId !== sessionId || session.archived || session.hidden
    || anchor.expectedGeneration <= 0n || session.nativeBinding?.runtimeGeneration !== anchor.expectedGeneration
    || !echoed || echoed.messageId !== anchor.messageId || echoed.eventId !== anchor.eventId
    || echoed.expectedGeneration !== anchor.expectedGeneration || !target?.backendId.trim()
    || !selection || !model?.providerId.trim() || !model.modelId.trim() || selection.fastMode && selection.ultrafastMode) return undefined;
  return { backendId: target.backendId, providerId: model.providerId, modelId: model.modelId,
    ...(selection.effortId ? { effortId: selection.effortId } : {}), fastMode: decodeModelSpeed(selection) };
}
