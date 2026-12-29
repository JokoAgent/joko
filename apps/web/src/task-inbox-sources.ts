import { classifyTaskInbox, partnerGlanceTasks, type OfflineInboxChoice, type PartnerGlanceRow, type TaskInboxSection } from "@joko/contracts";
import type { AppSnapshot, ConnectionProfile, InboxTaskSource, MachineCacheView, SessionView } from "./model.js";
import { liveAwaitingSessionIds } from "./sidebar-layout.js";

export type RemoteInboxChoice = OfflineInboxChoice | "unarchive";

export function webPartnerTasks(rows: readonly PartnerGlanceRow[], snapshot: Parameters<typeof liveInboxSources>[0] | undefined,
  now: number): ReturnType<typeof partnerGlanceTasks<SessionView>> {
  const sources = new Map((snapshot && rows.length ? liveInboxSources(snapshot) : []).map(source => [source.session, source]));
  return partnerGlanceTasks(rows, rows.length ? snapshot?.sessions ?? [] : [], task => task.id, task => {
    const source = sources.get(task);
    if (!source || task.pairedWorkerOrigin) return null;
    return { targetId: task.targetId, generation: task.generation, activityAt: task.updatedAt, archived: task.archived, pinned: task.pinned, snooze: task.snooze,
      inboxCompletion: task.inboxCompletion, inboxAutoRunHoldUntil: task.inboxAutoRunHoldUntil, subscribed: source.subscribed,
      inboxPolicy: source.inboxPolicy, projectMuted: source.projectMuted, lastUserInputAt: task.lastUserInputAt,
      awaiting: source.awaiting, running: task.state === "running" || task.state === "retrying",
      teammate: task.listOrigin?.partnerRoutine === true || source.teammate, unread: source.unread,
      unreadDone: task.attention?.kind === "done" && task.attention.unread };
  }, now);
}

export function inboxSectionForSource({ session, awaiting, unread, subscribed, teammate, inboxPolicy, projectMuted }: InboxTaskSource, now: number): TaskInboxSection | undefined {
  return classifyTaskInbox({ ...session, awaiting, unread, subscribed, teammate, inboxPolicy, projectMuted, activityAt: session.updatedAt,
    running: session.state === "running" || session.state === "retrying" }, now);
}

export function hasPartnerTaskIdentity(session: Pick<SessionView, "partnerSnoozeAllowed" | "taskActivity">): boolean {
  return session.partnerSnoozeAllowed === true || session.taskActivity?.completionNotification === "pending"
    || session.taskActivity?.completionNotification === "teammate";
}

export function liveInboxSources(snapshot: Pick<AppSnapshot, "sessions" | "schedules" | "interactions" | "inputHandoffs">
  & Partial<Pick<AppSnapshot, "targets">>): InboxTaskSource<SessionView>[] {
  const muted = new Set(snapshot.targets?.filter(target => target.projectNotificationsMuted).map(target => target.id));
  const enabled = snapshot.schedules.filter(schedule => schedule.enabled);
  const followed = new Set(enabled.flatMap(schedule => schedule.sessionId === undefined ? [] : [schedule.sessionId]));
  const enabledIds = new Set(enabled.map(schedule => schedule.id));
  const awaiting = liveAwaitingSessionIds(snapshot);
  const unreadRunTimes = new Map<string, number>();
  for (const schedule of snapshot.schedules) {
    for (const run of schedule.history) {
      if (!run.sessionId || run.finishedAt === undefined || run.readAt !== undefined || run.state === "running" || run.state === "skipped") continue;
      unreadRunTimes.set(run.sessionId, Math.max(unreadRunTimes.get(run.sessionId) ?? 0, run.finishedAt));
    }
  }
  return snapshot.sessions.flatMap(session => {
    if (session.hidden || session.derivationOrigin?.sideChat || session.provisionalDraftId || session.collaborationWorker) return [];
    const unreadActivityAt = Math.max(unreadRunTimes.get(session.id) ?? 0, session.attention?.unread ? session.attention.updatedAt : 0);
    return [{ session, subscribed: followed.has(session.id) || (session.automationOrigin !== undefined && enabledIds.has(session.automationOrigin.scheduleId)),
      awaiting: awaiting.has(session.id) || session.state === "waiting" || session.attention?.unread === true && session.attention.kind === "error",
      unread: session.attention?.unread === true || unreadRunTimes.has(session.id),
      ...(unreadActivityAt > 0 ? { unreadActivityAt } : {}),
      inboxPolicy: session.taskActivity?.inboxPolicy, projectMuted: !!session.projectId && muted.has(session.projectId),
      teammate: session.inboxSnoozeAllowed === false && !session.inboxCompletion || session.taskActivity?.completionNotification === "teammate" }];
  });
}

export function cachedInboxForProfile(profile: ConnectionProfile, caches: readonly MachineCacheView[]): MachineCacheView | undefined {
  return caches.find(entry => entry.profileId === profile.id && entry.serverId === profile.serverId && entry.deviceId === profile.deviceId
    && entry.origin === profile.origin && entry.cursor !== undefined && entry.sessions.some(row => row.backendId && row.inbox));
}

export function cachedInboxSources(profile: ConnectionProfile, caches: readonly MachineCacheView[]): InboxTaskSource[] | undefined {
  const cache = cachedInboxForProfile(profile, caches);
  return cache?.sessions.flatMap(row => {
    const inbox = row.inbox;
    if (!inbox || !row.backendId || row.collaborationWorker) return [];
    return [{ session: { id: row.id, name: row.name, backendId: row.backendId, targetId: inbox.targetId, generation: BigInt(inbox.generation),
      state: row.state, pinned: row.pinned, archived: row.archived, updatedAt: row.lastActivityAt,
      lastUserInputAt: inbox.lastUserInputAt, snooze: inbox.snooze, inboxSnoozeAllowed: inbox.allowed, inboxCompletion: inbox.completion,
      inboxAutoRunHoldUntil: inbox.inboxAutoRunHoldUntil, completionBlocked: inbox.completionBlocked },
      inboxPolicy: inbox.inboxPolicy, projectMuted: inbox.projectMuted,
      subscribed: inbox.subscribed, awaiting: row.interactionKind !== undefined || row.state === "waiting" || row.attentionUnread === true && row.attentionKind === "error",
      unread: row.attentionUnread === true || inbox.unreadActivityAt !== undefined, unreadActivityAt: inbox.unreadActivityAt, teammate: inbox.teammate }];
  });
}
