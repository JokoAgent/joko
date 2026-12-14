import type { Event, Session } from "@joko/contracts";
import type { MobileComposerDraft } from "./mobile-composer-document";
import { mobileTaskOutboxEventMatches, mobileTaskOutboxHistoryMatches, mobileTaskOutboxPredecessorLimit,
  mobileTaskOutboxTimelineEventMatches, type MobileTaskOutboxRecord, type MobileTaskOutboxTimelineAnchor } from "./mobile-task-outbox";
import { mobileInputSummary, mobileComposerInput } from "./mobile-composer-document";
import { timelineRows, type TimelineRow } from "./timeline";

export interface MobilePendingSendProgress {
  readonly phase: "preparing" | "uploading" | "sending" | "queued" | "waiting" | "unknown" | "failed" | "accepted";
  readonly input: MobileComposerDraft;
  readonly sentAt: number;
  readonly attachmentId?: string;
  readonly error?: string;
  readonly outboxId?: string;
}

export function mobilePendingSendText(input: MobileComposerDraft): string {
  return input.text.trim() ? mobileInputSummary(mobileComposerInput({ ...input, attachments: [] })) : "";
}

export function captureMobileTaskOutboxTimelineAnchor(session: Session, events: readonly Event[], historyComplete: boolean): MobileTaskOutboxTimelineAnchor | undefined {
  const task = { sessionId: session.sessionId, targetId: session.targetId, backendId: session.backendId,
    runtimeGeneration: session.nativeBinding?.runtimeGeneration.toString() ?? "" };
  const ownEvents = new Map(events.filter(event => mobileTaskOutboxTimelineEventMatches(task, event)).map(event => [event.eventId, event]));
  const rows = timelineRows([...ownEvents.values()]).filter(isHostMessageRow);
  const precedingEventIds = [...new Set(rows.filter(row => row.completed).map(row => row.eventId))].slice(-mobileTaskOutboxPredecessorLimit);
  if (!precedingEventIds.length) return historyComplete && rows.length === 0 ? { firstInSession: true } : undefined;
  const cursor = ownEvents.get(precedingEventIds.at(-1)!)?.cursor;
  return { precedingEventIds, ...(cursor && cursor.generation > 0n && cursor.sequence > 0n
    ? { after: { generation: cursor.generation.toString(), sequence: cursor.sequence.toString() } } : {}) };
}

/** These are render hints from the original outbox, never a second delivery ledger. */
export function projectMobilePendingOutboxRows(rows: readonly TimelineRow[], records: readonly MobileTaskOutboxRecord[],
  connected: boolean, events: readonly Event[]): readonly TimelineRow[] {
  if (!records.length) return rows;
  const pending = new Map(records.map(record => [record.operationId, record]));
  const eventsById = new Map(events.map(item => [item.eventId, item]));
  // An exact echo or reply takes precedence over the observed predecessor.
  const replies = new Map<string, MobileTaskOutboxRecord>(), echoes = new Map<string, string>();
  if (records.some(record => record.queueReceipt)) {
    for (const event of eventsById.values()) {
      const record = event.identity && pending.get(event.identity.operationId);
      if (!record || !mobileTaskOutboxEventMatches(record, event)) continue;
      const message = event.payload?.kind;
      if (message?.case === "messageStarted" && mobileTaskOutboxHistoryMatches(record, event)) {
        echoes.set(record.operationId, message.value.messageId);
      } else if (record.state === "accepted") replies.set(event.eventId, record);
    }
  }
  const decorate = (row: TimelineRow, record: MobileTaskOutboxRecord): TimelineRow => ({ ...row,
    startedAtMs: record.createdAt, pendingSend: { input: record.input, sentAt: record.createdAt, outboxId: record.id,
      phase: record.state === "accepted" ? "accepted" : record.state === "confirming" ? "unknown" : record.state === "failed" ? "failed"
        : !connected ? "waiting" : record.uploadAttachmentId ? "uploading" : "preparing",
      ...(record.uploadAttachmentId ? { attachmentId: record.uploadAttachmentId } : {}), ...(record.error ? { error: record.error } : {}) } });
  const existing = rows.map(row => {
    const record = row.operationId ? pending.get(row.operationId) : undefined;
    if (!record) return row;
    if (record.queueReceipt && !row.optimistic && (row.queueItemId !== record.queueReceipt.queueItemId
      || echoes.get(record.operationId) !== row.id)) return row;
    pending.delete(record.operationId);
    return row.optimistic ? decorate(row, record) : row;
  });
  if (!pending.size) return existing;
  const local = (record: MobileTaskOutboxRecord) => decorate({ id: `optimistic-user:${record.operationId}`, eventId: record.operationId,
    label: "You", text: mobilePendingSendText(record.input), sequence: 0n, kind: "user", completed: false,
    operationId: record.operationId, optimistic: true }, record);
  const replySlots = new Map<string, number>();
  existing.forEach((row, index) => {
    const record = row.kind === "assistant" || row.kind === "tool" ? replies.get(row.eventId) : undefined;
    if (record && !replySlots.has(record.operationId)) replySlots.set(record.operationId, index);
  });
  const slots = new Map<number, TimelineRow[]>();
  for (const record of pending.values()) {
    const slot = replySlots.get(record.operationId) ?? predecessorSlot(record, existing, eventsById);
    const atSlot = slots.get(slot);
    if (atSlot) atSlot.push(local(record));
    else slots.set(slot, [local(record)]);
  }
  return [...existing.flatMap((row, index) => [...(slots.get(index) ?? []), row]), ...(slots.get(existing.length) ?? [])];
}

function predecessorSlot(record: MobileTaskOutboxRecord, rows: readonly TimelineRow[], events: ReadonlyMap<string, Event>): number {
  const anchor = record.timelineAnchor;
  if (!anchor || record.state !== "accepted" && record.state !== "confirming") return rows.length;
  const predecessors = "precedingEventIds" in anchor ? new Set(anchor.precedingEventIds) : undefined;
  const after = "after" in anchor ? anchor.after : undefined;
  const afterSequence = after ? BigInt(after.sequence) : undefined;
  let lastPredecessor = -1, firstSuccessor = -1;
  for (const [index, row] of rows.entries()) {
    const event = events.get(row.eventId);
    if (!isHostMessageRow(row) || !event || !mobileTaskOutboxTimelineEventMatches(record, event)) continue;
    if ("firstInSession" in anchor) return index;
    if (predecessors?.has(row.eventId)) lastPredecessor = index;
    const cursor = event.cursor;
    if (cursor && afterSequence !== undefined && cursor.generation.toString() === after?.generation) {
      if (cursor.sequence <= afterSequence) lastPredecessor = index;
      else if (firstSuccessor === -1) firstSuccessor = index;
    }
  }
  return lastPredecessor >= 0 ? lastPredecessor + 1 : firstSuccessor >= 0 ? firstSuccessor : rows.length;
}

function isHostMessageRow(row: TimelineRow): boolean {
  return !row.optimistic && !row.internalInput && !row.partnerPrivateOrigin && row.sequence > 0n
    && (row.kind === "user" || row.kind === "assistant" || row.kind === "tool");
}
