import { classifyTaskInbox, partnerGlanceTasks, scheduleInboxActivity, type OfflineInboxChoice, type PartnerGlanceRow, type TaskInboxSection } from "@joko/contracts";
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
      attention: task.attention, ...inboxSignalsAt(source, now), running: task.state === "running" || task.state === "retrying",
      teammate: task.listOrigin?.partnerRoutine === true || source.teammate,
      unreadDone: source.scheduleNotice === "done" || task.attention?.kind === "done" && task.attention.unread };
  }, now);
}

/** A timed error can expire independently of a live request or schedule notice.
 * The raw receipt and observation time remain available for explicit completion. */
export function inboxSignalsAt(source: InboxTaskSource, now: number) {
  const attention = source.session.attention;
  const error = attention?.unread && attention.kind === "error";
  const expired = error && attention.errorExpiresAt !== undefined && now >= attention.errorExpiresAt;
  return { awaiting: source.awaiting || !!error && !expired, unread: expired ? source.scheduleNotice !== undefined : source.unread };
}

export function inboxSectionForSource(source: InboxTaskSource, now: number): TaskInboxSection | undefined {
  const { session, subscribed, teammate, inboxPolicy, projectMuted } = source;
  return classifyTaskInbox({ ...session, ...inboxSignalsAt(source, now), subscribed, teammate, inboxPolicy, projectMuted, activityAt: session.updatedAt,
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
  const activity = scheduleInboxActivity(snapshot.schedules);
  return snapshot.sessions.flatMap(session => {
    if (session.hidden || session.derivationOrigin?.sideChat || session.provisionalDraftId || session.collaborationWorker) return [];
    const run = activity.get(session.id);
    const unreadActivityAt = Math.max(run?.at ?? 0, session.attention?.unread ? session.attention.updatedAt : 0);
    return [{ session, subscribed: followed.has(session.id) || (session.automationOrigin !== undefined && enabledIds.has(session.automationOrigin.scheduleId)),
      awaiting: run?.notice === "error" || awaiting.has(session.id) || session.state === "waiting",
      unread: session.attention?.unread === true || run?.notice !== undefined, scheduleNotice: run?.notice,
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
      attention: row.attentionKind && { kind: row.attentionKind, unread: row.attentionUnread === true, errorExpiresAt: row.errorExpiresAt },
      lastUserInputAt: inbox.lastUserInputAt, snooze: inbox.snooze, inboxSnoozeAllowed: inbox.allowed, inboxCompletion: inbox.completion,
      inboxAutoRunHoldUntil: inbox.inboxAutoRunHoldUntil, completionBlocked: inbox.completionBlocked },
      inboxPolicy: inbox.inboxPolicy, projectMuted: inbox.projectMuted,
      subscribed: inbox.subscribed, awaiting: inbox.scheduleNotice === "error" || row.interactionKind !== undefined || row.state === "waiting",
      unread: row.attentionUnread === true || inbox.scheduleNotice !== undefined, scheduleNotice: inbox.scheduleNotice,
      unreadActivityAt: inbox.unreadActivityAt, teammate: inbox.teammate }];
  });
}
