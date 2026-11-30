import type { AppSnapshot, ConnectionProfile, InboxTaskSource, MachineCacheView, SessionView } from "./model.js";

export function liveInboxSources(snapshot: AppSnapshot): InboxTaskSource<SessionView>[] {
  const enabled = snapshot.schedules.filter(schedule => schedule.enabled);
  const followed = new Set(enabled.flatMap(schedule => schedule.sessionId === undefined ? [] : [schedule.sessionId]));
  const enabledIds = new Set(enabled.map(schedule => schedule.id));
  const awaiting = new Set(snapshot.interactions.map(interaction => interaction.sessionId));
  return snapshot.sessions.flatMap(session => {
    if (session.hidden || session.derivationOrigin?.sideChat || session.provisionalDraftId) return [];
    return [{ session, subscribed: followed.has(session.id) || (session.automationOrigin !== undefined && enabledIds.has(session.automationOrigin.scheduleId)),
      awaiting: awaiting.has(session.id) || session.state === "waiting" || session.attention?.kind === "error",
      unread: session.attention?.unread === true,
      teammate: session.inboxSnoozeAllowed === false || session.taskActivity?.completionNotification === "teammate" }];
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
    if (!inbox || !row.backendId) return [];
    return [{ session: { id: row.id, name: row.name, backendId: row.backendId, targetId: inbox.targetId, generation: BigInt(inbox.generation),
      state: row.state, pinned: row.pinned, archived: row.archived, updatedAt: row.lastActivityAt,
      lastUserInputAt: inbox.lastUserInputAt, snooze: inbox.snooze, inboxSnoozeAllowed: inbox.allowed },
      subscribed: inbox.subscribed, awaiting: row.interactionKind !== undefined || row.state === "waiting" || row.attentionKind === "error",
      unread: row.attentionUnread === true, teammate: inbox.teammate }];
  });
}
