import { createHash } from "node:crypto";
import { StoreError, type OperationalStore, type QueueItemRecord } from "@joko/store";
import type { BridgeToolCallContext } from "./mcp-router.js";

export const PARTNER_TASK_RETURNS = "partner.task-returns.v1";

// Keep only a reference and a fingerprint. The inbound text, credentials and
// provider address remain with their original queue and conversation owners.
export interface PartnerTaskReplySource {
  readonly queueItemId: string;
  readonly routeDigest: string;
}

export interface PartnerTaskReturn {
  readonly source: PartnerTaskReplySource;
  readonly sessionId: string;
  readonly partnerId: string;
  readonly operationId: string;
  readonly queueItemId: string;
  readonly childSessionId: string;
}

export function taskReplyDigest(store: OperationalStore, queue: QueueItemRecord): string {
  const origin = queue.body.messagingOrigin;
  if (!origin) throw new StoreError("The original message source is unavailable.");
  const conversation = store.getMessagingConversation(origin.conversationId);
  const session = store.getSession(queue.sessionId).descriptor;
  return createHash("sha256").update(JSON.stringify([
    queue.id, queue.runId, queue.attemptId, queue.operationId, queue.sessionId,
    session.targetId, session.binding.generation, session.binding.opaqueRef,
    origin.partnerId, origin.bindingRevision, origin.requestId, origin.connectionId, origin.channel,
    origin.channelGeneration, origin.credentialGeneration, origin.providerUserId, origin.isOwner,
    conversation.id, conversation.providerConversationId, conversation.providerThreadId, conversation.conversationKind
  ])).digest("hex");
}

export function capturePartnerTaskReply(store: OperationalStore, sessionId: string, partnerId: string,
  input: BridgeToolCallContext["inputQueueItem"]): PartnerTaskReplySource | undefined {
  if (!input) return;
  const queue = store.getQueueItem(input.id), origin = queue.body.messagingOrigin;
  if (!origin) return;
  const request = store.findMessagingInboundRequestByRunId(input.runId);
  const attempt = store.getAttempt(input.attemptId).descriptor;
  if (queue.sessionId !== sessionId || queue.runId !== input.runId || queue.attemptId !== input.attemptId
    || !["dispatching", "backend_accepted"].includes(queue.state) || attempt.runId !== input.runId || attempt.endedAt !== undefined
    || attempt.generation !== store.getSession(sessionId).descriptor.binding.generation || origin.partnerId !== partnerId
    || request?.id !== origin.requestId || request.conversationId !== origin.conversationId || request.status !== "queued") {
    throw new StoreError("The originating message turn changed before task creation.");
  }
  if (request.protectedContent) return;
  return { queueItemId: queue.id, routeDigest: taskReplyDigest(store, queue) };
}
