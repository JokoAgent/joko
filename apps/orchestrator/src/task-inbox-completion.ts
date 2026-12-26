import { createHash } from "node:crypto";
import type { SessionDescriptor } from "@joko/core";
import { StoreError, type OperationalStore } from "@joko/store";
import { isPartnerRoutineSchedule } from "./partner-routine-schedule.js";

function opaque(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Derive from the original node on each read and again in the write
 * transaction. Never expose channel, chat, peer or checkout identities. */
export function taskInboxRetention(store: OperationalStore, task: SessionDescriptor) {
  const conversations = store.listMessagingConversations({ sessionId: task.id, statuses: ["active"] });
  const routable = conversations.every(row => {
    const channel = store.findMessagingConnection(row.connectionId);
    return !row.partnerId && channel?.enabled && channel.generation === row.channelGeneration
      && row.sessionGeneration === task.binding.generation && row.targetId === task.targetId && row.backendId === task.backendId;
  });
  const messagingBinding = routable && conversations.length ? opaque(conversations.map(row => [
    row.id, row.connectionId, row.channelGeneration, row.sessionGeneration, row.routeScopeKey ?? null, row.revision.toString()
  ]).sort(([a], [b]) => String(a).localeCompare(String(b)))) : undefined;
  const schedules = store.listSchedules({ sessionId: task.id, enabledOnly: true });
  const origin = task.automationOrigin && store.findSchedule(task.automationOrigin.scheduleId);
  if (origin?.enabled && !schedules.some(s => s.id === origin.id)) schedules.push(origin);
  const follows = schedules.filter(s => !isPartnerRoutineSchedule(s)).map(s => s.id).sort();
  const silentLeaseId = !task.pinned && !conversations.length && !follows.length ? task.worktree?.leaseId : undefined;
  const keepOpen = task.pinned || conversations.length > 0 || follows.length > 0 || !!task.worktree;
  const record = store.inboxHandlingRecord(task.id);
  const mark = record?.value.active ? record.value : undefined;
  const handledAt = mark && (!mark.messagingBinding || mark.messagingBinding === messagingBinding)
    && (!mark.silentLeaseId || mark.silentLeaseId === task.worktree?.leaseId) ? mark.handledAt : undefined;
  const showCompleted = !!handledAt && (messagingBinding !== undefined && mark?.messagingBinding === messagingBinding
    || !!mark?.silentLeaseId && !follows.length);
  const retentionKey = opaque([task.createdAt, task.pinned, follows, messagingBinding, task.worktree?.leaseId, record?.revision.toString()]);
  return { routable, messagingBinding, silentLeaseId, keepOpen, handledAt, showCompleted, retentionKey };
}

/** May only be called inside a guarded owner write transaction. */
export function handleInboxTask(store: OperationalStore, task: SessionDescriptor, through: number, traceId: string,
  operationId?: string, now?: number): number {
  const state = taskInboxRetention(store, task);
  if (!state.keepOpen || !state.routable) throw new StoreError("The original inbox retention changed.");
  const attention = store.findSessionAttention(task.id);
  if (attention?.unread) {
    if (attention.updatedAt > through || store.getBackend(task.backendId).descriptor.capabilities.get("session.attention")?.supported !== true) {
      throw new StoreError("This task reminder changed or cannot be acknowledged.");
    }
    store.acknowledgeSessionAttention({ sessionId: task.id, throughCursor: attention.attentionCursor,
      generation: attention.attentionGeneration, intent: attention.kind === "error" ? "explicit" : "viewed",
      traceId, ...(operationId ? { operationId } : {}) });
  }
  for (const run of store.unreadScheduleRunsForSession(task.id, through)) {
    if (!isPartnerRoutineSchedule(store.getSchedule(run.scheduleId))) store.markScheduleRunRead(run.scheduleId, run.id, undefined, "explicit");
  }
  return store.markInboxHandled(task.id, {
    ...(state.silentLeaseId ? { silentLeaseId: state.silentLeaseId } : {}),
    ...(state.messagingBinding ? { messagingBinding: state.messagingBinding } : {})
  }, now);
}

/** A messaging-service task may acknowledge its own active route. This does
 * not grant ordinary task editing, archival, snoozing or model controls. */
export function ownerInboxStatus(store: OperationalStore, task: SessionDescriptor, ordinary: boolean) {
  if (task.archived || task.hidden || task.deletedAt !== undefined || task.derivationOrigin?.sideChat
    || store.findPendingSessionLifecycleCleanup(task.id) || store.findSessionRuntimePolicy(task.id)
    || store.findCollaborationWorkerBySession(task.id)) return;
  if (!ordinary && store.sessionCreationServiceKind(task.id) !== "messaging") return;
  const state = taskInboxRetention(store, task);
  if (!state.routable || !ordinary && !state.messagingBinding) return;
  return state;
}
