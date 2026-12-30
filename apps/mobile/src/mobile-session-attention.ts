import { timestampFromMs, timestampMs } from "@bufbuild/protobuf/wkt";
import { CapabilitySupport, inboxCompletionTime, scheduleRunHistoryState, SessionAttentionKind, type EventCursor, type InboxReadChoice,
  type InboxTaskAnchor, type OfflineInboxEntry, type Session, type Snapshot, type ViewedTaskAttention } from "@joko/contracts";

export interface MobileSessionAttention {
  readonly kind: SessionAttentionKind.DONE | SessionAttentionKind.AWAITING | SessionAttentionKind.ERROR;
  readonly cursor: EventCursor;
}

export function mobileAttentionAt(session: Session, now: number): Session["attention"] {
  const attention = session.attention;
  return attention?.unread && !(attention.kind === SessionAttentionKind.ERROR && attention.errorExpiresAt
    && timestampMs(attention.errorExpiresAt) <= now) ? attention : undefined;
}

export function mobileSessionAttention(owner: Snapshot | undefined, session: Session | undefined, now = Date.now()): MobileSessionAttention | undefined {
  if (!owner || !session || session.archived || session.hidden || session.provisionalDraftId
    || session.automationOrigin || session.derivationOrigin?.sideChat) return undefined;
  const attention = mobileAttentionAt(session, now);
  const cursor = attention?.attentionCursor;
  if (!attention?.unread || !cursor?.opaqueToken || cursor.sequence <= 0n
    || (attention.kind !== SessionAttentionKind.DONE && attention.kind !== SessionAttentionKind.AWAITING
      && attention.kind !== SessionAttentionKind.ERROR)) return undefined;
  if (!owner.backends.find(backend => backend.backendId === session.backendId)?.capabilities?.capabilities
    .some(capability => capability.name === "session.attention" && capability.support === CapabilitySupport.SUPPORTED)) return undefined;
  return { kind: attention.kind, cursor };
}

export function mobileAttentionKey(attention: MobileSessionAttention): string {
  return JSON.stringify([attention.kind, attention.cursor.generation.toString(), attention.cursor.sequence.toString(), attention.cursor.opaqueToken]);
}

export interface MobileInboxRead extends InboxTaskAnchor {
  readonly choice: InboxReadChoice;
  readonly retentionKey: string;
}

/** Freeze the owner's actual activity, including individual schedule occurrences.
 * A deliberate Mark as read must never expand to a later run on reconnect. */
export function mobileInboxRead(owner: Snapshot | undefined, session: Session | undefined, now = Date.now()): MobileInboxRead | undefined {
  const retentionKey = session?.inboxCompletion?.retentionKey;
  if (!owner || !session || !retentionKey || !session.nativeBinding?.runtimeGeneration || !session.lastActivityAt
    || session.archived || session.hidden || session.provisionalDraftId || session.derivationOrigin?.sideChat) return;
  const attention = mobileSessionAttention(owner, session, now);
  const cursor = attention && { sequence: String(attention.cursor.sequence), generation: String(attention.cursor.generation),
    opaqueToken: attention.cursor.opaqueToken, error: attention.kind === SessionAttentionKind.ERROR };
  const runs: InboxReadChoice["runs"][number][] = [];
  let activityAt = inboxCompletionTime(session);
  for (const schedule of owner.schedules) {
    if (schedule.sessionId && schedule.sessionId !== session.sessionId) continue;
    for (const run of schedule.recentRuns) {
      if (run.sessionId !== session.sessionId || run.readAt || !run.finishedAt) continue;
      const state = scheduleRunHistoryState(run.outcome);
      if (state === "running" || state === "skipped") continue;
      runs.push({ scheduleId: schedule.scheduleId, triggerId: run.triggerId });
      activityAt = Math.max(activityAt, timestampMs(run.finishedAt));
    }
  }
  if (!cursor && !runs.length) return;
  return { sessionId: session.sessionId, backendId: session.backendId, targetId: session.targetId,
    generation: String(session.nativeBinding.runtimeGeneration), retentionKey, activityAt,
    userInputAt: session.lastUserInputAt && timestampMs(session.lastUserInputAt), choice: { cursor, runs } };
}

export function sameMobileInboxRead(current: MobileInboxRead | undefined,
  observed: InboxTaskAnchor & { readonly choice: OfflineInboxEntry["choice"] }): boolean {
  if (!current || typeof observed.choice !== "object" || current.sessionId !== observed.sessionId
    || current.generation !== observed.generation || current.targetId !== observed.targetId || current.backendId !== observed.backendId
    || current.retentionKey !== observed.retentionKey || current.activityAt !== observed.activityAt || current.userInputAt !== observed.userInputAt) return false;
  const { cursor, runs } = observed.choice, expected = current.choice.cursor;
  return cursor?.generation === expected?.generation && cursor?.sequence === expected?.sequence
    && cursor?.opaqueToken === expected?.opaqueToken && cursor?.error === expected?.error
    && runs.length === current.choice.runs.length && runs.every((run, i) => run.scheduleId === current.choice.runs[i]?.scheduleId
      && run.triggerId === current.choice.runs[i]?.triggerId);
}

export function mobileInboxReadProjection(owner: Snapshot, entries: readonly OfflineInboxEntry[], now: number): Snapshot {
  const reads = new Map(entries.filter(item => typeof item.choice === "object").map(item => [item.sessionId, item]));
  if (!reads.size) return owner;
  const seen = new Map<string, number>();
  const sessions = owner.sessions.map(session => {
    const row = reads.get(session.sessionId);
    if (!row || typeof row.choice !== "object") return session;
    if (!sameMobileInboxRead(mobileInboxRead(owner, session, now), row)) return session;
    for (const run of row.choice.runs) seen.set(JSON.stringify([row.sessionId, run.scheduleId, run.triggerId]), row.createdAt);
    return row.choice.cursor && session.attention
      ? { ...session, attention: { ...session.attention, unread: false } } : session;
  });
  return { ...owner, sessions, schedules: seen.size ? owner.schedules.map(schedule => ({ ...schedule, recentRuns: schedule.recentRuns.map(run => {
    const readAt = seen.get(JSON.stringify([run.sessionId, schedule.scheduleId, run.triggerId]));
    return readAt && !run.readAt ? { ...run, readAt: timestampFromMs(readAt) } : run;
  }) })) : owner.schedules };
}

export function mobileViewedSessionAttention(owner: Snapshot | undefined, detail: Snapshot | undefined,
  sessionId: string): MobileSessionAttention | undefined {
  if (!owner || !detail || detail.generation !== owner.generation || detail.server?.serverId !== owner.server?.serverId
    || detail.scope?.kind.case !== "session" || detail.scope.kind.value.sessionId !== sessionId) return undefined;
  const attention = mobileSessionAttention(owner, owner.sessions.find(session => session.sessionId === sessionId));
  if (!attention || attention.kind === SessionAttentionKind.ERROR) return undefined;
  const detailAttention = mobileSessionAttention(owner, detail.sessions.find(session => session.sessionId === sessionId));
  const baseline = detail.resumeCursor;
  // The attention cursor retains the generation of the durable source event.
  // Snapshot resume cursors instead describe the current service stream.
  return detailAttention && mobileAttentionKey(detailAttention) === mobileAttentionKey(attention) && baseline?.opaqueToken
    && baseline.generation === owner.generation && baseline.sequence >= attention.cursor.sequence ? attention : undefined;
}

function viewedTaskMatches(owner: Snapshot, session: Session, row: ViewedTaskAttention): boolean {
  return row.requireOrdinaryTask === true && owner.generation.toString() === row.serviceGeneration && session.sessionId === row.sessionId
    && session.backendId === row.backendId && session.targetId === row.targetId
    && session.nativeBinding?.runtimeGeneration.toString() === row.runtimeGeneration;
}

export function mobileViewedTaskReplay(owner: Snapshot, row: ViewedTaskAttention): "current" | "wait" | "retire" {
  const task = owner.sessions.find(session => session.sessionId === row.sessionId);
  if (!task || !viewedTaskMatches(owner, task, row) || task.ordinaryViewedAttention === false) return "retire";
  if (task.ordinaryViewedAttention !== true) return "wait";
  const attention = task.attention, cursor = attention?.attentionCursor;
  const sequence = BigInt(row.cursor.sequence);
  if (!attention || !cursor) return (owner.resumeCursor?.sequence ?? 0n) < sequence ? "wait" : "retire";
  if (cursor.generation.toString() !== row.cursor.generation || cursor.sequence > sequence
    || (attention.kind !== SessionAttentionKind.DONE && attention.kind !== SessionAttentionKind.AWAITING)) return "retire";
  if (cursor.sequence < sequence) return "wait";
  return attention.unread && cursor.opaqueToken === row.cursor.opaqueToken ? "current" : "retire";
}

export function mobileViewedTaskProjection(owner: Snapshot | undefined, rows: readonly ViewedTaskAttention[]): Snapshot | undefined {
  if (!owner || !rows.length) return owner;
  const bySession = new Map(rows.map(row => [row.sessionId, row]));
  let changed = false;
  const sessions = owner.sessions.map(session => {
    const row = bySession.get(session.sessionId), attention = session.attention, cursor = attention?.attentionCursor;
    if (!row || session.ordinaryViewedAttention !== true || !viewedTaskMatches(owner, session, row) || !attention?.unread || !cursor
      || (attention.kind !== SessionAttentionKind.DONE && attention.kind !== SessionAttentionKind.AWAITING)
      || cursor.generation.toString() !== row.cursor.generation) return session;
    const sequence = BigInt(row.cursor.sequence);
    if (cursor.sequence > sequence || cursor.sequence === sequence && cursor.opaqueToken !== row.cursor.opaqueToken) return session;
    changed = true;
    return { ...session, attention: { ...attention, unread: false } };
  });
  return changed ? { ...owner, sessions } : owner;
}
