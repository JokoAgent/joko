import type { Event } from "@joko/contracts";
import type { MobileComposerDraft } from "./mobile-composer-document";
import { mobileTaskOutboxEventMatches, mobileTaskOutboxHistoryMatches, type MobileTaskOutboxRecord } from "./mobile-task-outbox";
import { mobileInputSummary, mobileComposerInput } from "./mobile-composer-document";
import type { TimelineRow } from "./timeline";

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

/** These are render hints from the original outbox, never a second delivery ledger. */
export function projectMobilePendingOutboxRows(rows: readonly TimelineRow[], records: readonly MobileTaskOutboxRecord[],
  connected: boolean, events: readonly Event[]): readonly TimelineRow[] {
  if (!records.length) return rows;
  const pending = new Map(records.map(record => [record.operationId, record]));
  // A snapshot cursor is not the position of a send. Only the original
  // operation, queue, run and task binding can reserve a slot before a reply.
  const replies = new Map<string, MobileTaskOutboxRecord>(), echoes = new Map<string, string>();
  if (records.some(record => record.queueReceipt)) {
    // Match the same event version as timelineRows when live and cached pages overlap.
    for (const event of new Map(events.map(item => [item.eventId, item])).values()) {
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
  const result: TimelineRow[] = [];
  for (const row of existing) {
    const record = row.kind === "assistant" || row.kind === "tool" ? replies.get(row.eventId) : undefined;
    if (record && pending.delete(record.operationId)) result.push(local(record));
    result.push(row);
  }
  for (const record of pending.values()) result.push(local(record));
  return result;
}
