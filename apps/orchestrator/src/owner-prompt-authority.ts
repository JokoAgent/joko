import type { SessionDescriptor } from "@joko/core";
import { TaskShareStore, type OperationalStore } from "@joko/store";
import type { BridgeToolCallContext } from "./mcp-router.js";

export const localOwnerBackends: ReadonlySet<string> = new Set(["pi", "codex", "claude-agent-sdk-stdio"]);

/** Capture only the owner of the actual user prompt. Neither tool arguments nor
 * the last active UI connection can act as authority for a local operation. */
export function captureOwnerPrompt(options: {
  readonly store: OperationalStore;
  readonly context: BridgeToolCallContext;
  readonly generation: number;
  readonly writes: boolean;
  readonly signal: AbortSignal | undefined;
  available(session: SessionDescriptor, targetId: string): boolean;
  unavailable(): Error;
}) {
  const { store, context, signal, writes } = options;
  const original = context.inputQueueItem;
  if (!context.localProductScope || !original) throw options.unavailable();
  const initial = store.getQueueItem(original.id);
  const operation = store.findOperation(initial.operationId);
  if (!operation?.connectionId || operation.status !== "completed" || (operation.kind !== "sendInput" && operation.kind !== "send_input")
    || new TaskShareStore(store).getAuthorForOperation(operation.id)) throw options.unavailable();
  const connection = store.getConnection(operation.connectionId);
  const assertCurrent = () => {
    signal?.throwIfAborted(); context.assertCurrent?.();
    store.authorizeConnection(connection.id, connection.authKeyDigest);
    const session = store.getSession(context.sessionId).descriptor;
    const queue = store.getQueueItem(original.id);
    const run = store.getRun(original.runId).descriptor;
    const attempt = store.getAttempt(original.attemptId).descriptor;
    const backend = store.getBackend(session.backendId).descriptor;
    if ((context.providerGeneration !== undefined && context.providerGeneration !== options.generation)
      || !options.available(session, context.targetId)
      || session.binding.generation !== context.generation || !localOwnerBackends.has(backend.adapterKind)
      || queue.sessionId !== session.id || queue.operationId !== initial.operationId || queue.bodyHash !== initial.bodyHash
      || queue.runId !== run.id || queue.attemptId !== attempt.id || !["dispatching", "backend_accepted"].includes(queue.state)
      || queue.disposition !== "prompt" || queue.body.messagingOrigin || queue.body.automaticContinuation
      || queue.body.objectiveContinuation || queue.body.inputHandoffContinuation
      || run.source !== "user" || run.sessionId !== session.id || run.parentRunId !== undefined
      || !["queued", "running", "waiting", "retrying"].includes(run.state) || run.activeAttemptId !== attempt.id
      || attempt.runId !== run.id || attempt.generation !== context.generation || attempt.endedAt !== undefined
      || attempt.backendInstanceGeneration !== backend.instanceGeneration
      || (writes && (queue.executionOverrides?.planMode ?? session.planMode))) throw options.unavailable();
  };
  assertCurrent();
  return { connection, queueId: original.id, assertCurrent };
}
