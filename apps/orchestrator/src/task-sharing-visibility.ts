import { isInternalContinuation, type PromptInput } from "@joko/core";
import { TaskShareStore, type InteractionRecord, type OperationalStore, type QueueItemRecord, type SharedTaskAuthor } from "@joko/store";
import { GUEST_MEMORY_APPROVAL_PREFIX, MAKER_MEMORY_PROVIDER_ID } from "./maker-memory.js";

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

export function isSharedInteractionVisible(store: OperationalStore, member: SharedTaskAuthor, interaction: InteractionRecord): boolean {
  if (interaction.payload.kind === "permission" && (interaction.id.startsWith(GUEST_MEMORY_APPROVAL_PREFIX)
    || interaction.payload.toolName.startsWith(`${MAKER_MEMORY_PROVIDER_ID}/`)
    || interaction.payload.toolName.startsWith(`mcp__${MAKER_MEMORY_PROVIDER_ID}__`))) return false;
  if (interaction.sessionId !== member.sessionId || interaction.runId === undefined
    || !["permission", "question", "plan_review"].includes(interaction.kind)) return false;
  const queue = store.findQueueItemByRunId(member.sessionId, interaction.runId, { includeCleared: true });
  if (!queue || !isSharedQueueItemVisible(store, queue)) return false;
  const author = new TaskShareStore(store).getAuthorForOperation(queue.operationId);
  return author?.sessionId === member.sessionId && author.shareId === member.shareId && author.shareGeneration === member.shareGeneration
    && author.memberId === member.memberId && author.memberGeneration === member.memberGeneration;
}
