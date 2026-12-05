import { isInternalContinuation, type PromptInput } from "@joko/core";
import type { InteractionRecord, OperationalStore, QueueItemRecord } from "@joko/store";

export function isSharedTaskInputAllowed(input: PromptInput): boolean {
  return input.mentions.length === 0 && !input.messageReferences?.length && input.replyQuote === undefined
    && input.todoQuote === undefined && input.quotesEncoded !== true;
}

export function isSharedQueueItemVisible(store: OperationalStore, item: QueueItemRecord): boolean {
  if (isInternalContinuation(item.body)) return false;
  const operation = store.findOperation(item.operationId);
  return operation?.kind !== "service_send_input" || typeof operation.body !== "object" || operation.body === null
    || !("partnerPrivateOrigin" in operation.body);
}

export function isSharedRunVisible(store: OperationalStore, sessionId: string, runId?: string): boolean {
  if (runId === undefined) return true;
  const item = store.findQueueItemByRunId(sessionId, runId, { includeCleared: true });
  return item === undefined || isSharedQueueItemVisible(store, item);
}

export function isSharedInteractionVisible(store: OperationalStore, sessionId: string, interaction: InteractionRecord): boolean {
  return interaction.sessionId === sessionId && isSharedRunVisible(store, sessionId, interaction.runId)
    && (interaction.kind === "permission" || interaction.kind === "question" || interaction.kind === "plan_review");
}
