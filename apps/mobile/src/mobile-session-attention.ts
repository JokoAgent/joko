import { timestampMs } from "@bufbuild/protobuf/wkt";
import { CapabilitySupport, SessionAttentionKind, type EventCursor, type Session, type Snapshot, type ViewedTaskAttention } from "@joko/contracts";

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
