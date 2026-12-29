import { randomUUID } from "node:crypto";
import type { InboxPolicy } from "@joko/contracts";
import { NotFoundError, type OperationalStore, type StoredSession } from "@joko/store";

export interface SessionTaskActivityProjection {
  readonly runId: string;
  readonly completedReplySummary: string;
  readonly completionNotification: "none" | "pending" | "teammate";
  readonly inboxPolicy: InboxPolicy;
}
const KEY = "task.activity";
type NotificationOwner = Pick<SessionTaskActivityProjection, "runId"> &
  Partial<Pick<SessionTaskActivityProjection, "completionNotification" | "inboxPolicy">>;

/** Typed durable ownership is joined only to its exact current Run. */
export function isSilentTaskRun(store: OperationalStore, sessionId: string, runId: string): boolean {
  const owner = store.findSetting<NotificationOwner>("session", sessionId, KEY)?.value;
  return owner?.runId === runId && owner.inboxPolicy === "silent";
}

export function hasExplicitTaskNotification(store: OperationalStore, sessionId: string): boolean {
  const owner = store.findSetting<NotificationOwner>("session", sessionId, KEY)?.value;
  return owner?.inboxPolicy === "notify" && store.findLatestTaskActivityRun(sessionId)?.descriptor.id === owner.runId;
}

export function persistSessionTaskActivity(store: OperationalStore, sessionId: string, patch: NotificationOwner): void {
  let session: StoredSession;
  try { session = store.getSession(sessionId); } catch (error) { if (error instanceof NotFoundError) return; throw error; }
  if (session.descriptor.deletedAt !== undefined) return;
  const previous = store.findSetting("session", sessionId, KEY)?.value as NotificationOwner | undefined;
  const next = { ...(previous?.runId === patch.runId ? previous : {}), ...patch };
  if (JSON.stringify(previous) === JSON.stringify(next)) return;
  store.transaction(() => {
    store.setSetting("session", sessionId, KEY, next);
    store.appendEvent({ id: randomUUID(), backendId: session.descriptor.backendId, targetId: session.descriptor.targetId,
      sessionId, generation: session.descriptor.binding.generation, emittedAt: Date.now(), traceId: `task-activity:${randomUUID()}`,
      payload: { type: "session_changed" } });
  });
}

function currentActivity(store: OperationalStore, session: StoredSession) {
  const run = store.findLatestTaskActivityRun(session.descriptor.id)?.descriptor;
  if (!run) return undefined;
  const row = store.findSetting("session", session.descriptor.id, KEY)?.value as NotificationOwner | undefined;
  const owner = row?.runId === run.id ? row : undefined;
  return { run, owner };
}

export function taskInboxActivity(store: OperationalStore, session: StoredSession) {
  const task = session.descriptor, owner = currentActivity(store, session)?.owner;
  return { inboxPolicy: owner?.inboxPolicy, teammate: owner?.completionNotification === "teammate",
    projectMuted: store.projectNotificationsMuted(task.projectId), activityAt: task.updatedAt,
    lastUserInputAt: owner?.inboxPolicy === "silent" ? store.findLatestVisibleUserMessageAt(task.id) : undefined };
}

export function sessionTaskActivity(store: OperationalStore, session: StoredSession): SessionTaskActivityProjection | undefined {
  const current = currentActivity(store, session);
  if (!current) return;
  const { run, owner } = current;
  let completedReplySummary = "";
  if (run.state === "completed" || run.state === "failed") {
    // Never cross the latest input or Run, and never substitute thinking/tool
    // text or an older navigation summary for a reply from this turn.
    const latest = store.listEvents({ sessionId: session.descriptor.id, runId: run.id, messageCompleteOnly: true, order: "desc", limit: 1 })[0];
    if (latest?.payload.type === "message_complete" && latest.payload.role === "assistant") {
      completedReplySummary = latest.payload.blocks.filter(block => block.kind === "text").map(block => block.text).join(" ")
        .replace(/\s+/gu, " ").trim().slice(0, 600);
    }
  }
  return { runId: run.id, completedReplySummary,
    completionNotification: owner?.completionNotification ?? "none", inboxPolicy: owner?.inboxPolicy ?? "default" };
}
