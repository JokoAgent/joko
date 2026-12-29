import { createHash } from "node:crypto";
import { create, toBinary } from "@bufbuild/protobuf";
import {
  TaskControlPeerQueueEntrySchema, TaskControlPeerQueuePageSchema, TaskControlPeerRuntimeSchema,
  type TaskControlPeerQueueEntry, type TaskControlPeerQueuePage, type TaskControlPeerQueueQuery,
  type TaskControlPeerRuntime
} from "@joko/contracts";
import type { OperationalStore, QueueItemRecord } from "@joko/store";
import { SessionHelperError } from "./session-helper-error.js";
import { helperQueueStates, queueBlockPayload, validRuntimeReceipt } from "./task-control-runtime.js";
import { taskServiceInputOrigin } from "./task-message-origin.js";

// Each entry has at most 500 Unicode characters, a bounded source label and
// one queue id. Leave space in the 256 KiB envelope for the runtime receipt.
const PAGE = 48;
const IDLE_HEAD_MS = 60_000;
const fingerprint = /^[a-f0-9]{64}$/u;
const identifier = /^[^\s\u0000-\u001f\u007f]{1,256}$/u;

export function validQueueQuery(query: TaskControlPeerQueueQuery) {
  return !query.$unknown?.length && query.offset % PAGE === 0
    && (query.offset ? fingerprint.test(query.snapshot) : !query.snapshot);
}

export function validQueuePage(id: string, query: TaskControlPeerQueueQuery, page: TaskControlPeerQueuePage) {
  const { snapshot, entries, runtime, stalledHead } = page;
  if (page.$unknown?.length || !fingerprint.test(snapshot) || query.offset && query.snapshot !== snapshot
    || query.offset && query.offset >= page.total || entries.length !== Math.min(PAGE, page.total - query.offset)
    || new Set(entries.map(entry => entry.queueItemId)).size !== entries.length
    || !entries.every(item => !item.$unknown?.length && identifier.test(item.queueItemId)
      && ["user", "scheduler", "session"].includes(item.source)
      && !(item.held && item.consuming)
      && (item.sourceLabel === undefined || item.source === "session" && Array.from(item.sourceLabel).length <= 160)
      && item.enqueuedAtMs > 0n && item.enqueuedAtMs <= 8_640_000_000_000_000n
      && Array.from(item.contentSummary).length <= (item.truncated ? 501 : 500))) return false;
  if (query.offset) return !runtime && stalledHead === undefined;
  if (!runtime || !validRuntimeReceipt(id, { case: "readRuntime", value: true }, runtime)
    || runtime.result.case !== "state") return false;
  const state = runtime.result.value;
  if (state.queueBlock && (state.queueBlock.queueItemId !== entries[0]?.queueItemId || entries[0].held)) return false;
  return stalledHead === undefined || stalledHead === entries[0]?.queueItemId && !entries[0].consuming && !entries[0].held
    && !state.queuePaused && !state.queueBlock && !state.activeState && state.phase === "queued";
}

function visibleItems(store: OperationalStore, sessionId: string) {
  const items: QueueItemRecord[] = [];
  for (let offset = 0; ; offset += 1000) {
    const page = store.listQueueItems({ sessionId, states: helperQueueStates, publicTaskOnly: true, limit: 1000, offset });
    items.push(...page);
    if (page.length < 1000) return items;
  }
}

function entry(store: OperationalStore, item: QueueItemRecord) {
  const source = taskServiceInputOrigin(store, item.sessionId, item.operationId);
  const text = Array.from(item.body.text.replace(/\s+/gu, " ").trim());
  const label = source?.senderPartnerName ?? source?.senderSessionTitle;
  return create(TaskControlPeerQueueEntrySchema, {
    queueItemId: item.id,
    source: source ? "session" : store.getRun(item.runId).descriptor.source === "schedule" ? "scheduler" : "user",
    ...(label && { sourceLabel: Array.from(label).slice(0, 160).join("") }),
    enqueuedAtMs: BigInt(item.createdAt), consuming: item.state !== "accepted", held: !!item.held,
    contentSummary: text.length > 500 ? text.slice(0, 500).join("") + "…" : text.join(""), truncated: text.length > 500
  });
}

export function readTaskQueue(store: OperationalStore, sessionId: string, runtime: TaskControlPeerRuntime, now: number,
  query?: TaskControlPeerQueueQuery) {
  const items = visibleItems(store, sessionId);
  const control = store.getQueueControl(sessionId);
  const head = items[0];
  const state = runtime.result.case === "state" ? runtime.result.value : undefined;
  const stalled = head?.state === "accepted" && !head.held && !head.editLocked && !head.error && state?.phase === "queued"
    && !state.queueBlock && !control.paused && !control.interactionLocked
    && now - Math.max(store.queueHeadChangedAt(head), Number(state.lastActivityAtMs), control.updatedAt) >= IDLE_HEAD_MS
    && !store.listInteractions({ sessionId, status: "open", limit: 1 }).length
    && store.listQueueItems({ sessionId, states: helperQueueStates, limit: 1 })[0]?.id === head.id;
  const hash = createHash("sha256").update(toBinary(TaskControlPeerRuntimeSchema, runtime));
  for (const item of items) hash.update(JSON.stringify([item.id, String(item.revision)]));
  const snapshot = hash.digest("hex");
  if (query?.offset && (query.snapshot !== snapshot || query.offset >= items.length)) {
    throw new SessionHelperError("PRECONDITION_FAILED", "The task queue changed during inspection.");
  }
  const page = query ? items.slice(query.offset, query.offset + PAGE) : items;
  return create(TaskControlPeerQueuePageSchema, {
    snapshot, total: items.length, entries: page.map(item => entry(store, item)),
    ...(!query?.offset && { runtime, ...(stalled && { stalledHead: head.id }) })
  });
}

export function queuePayload(id: string, first: TaskControlPeerQueuePage, entries: TaskControlPeerQueueEntry[], selected?: string) {
  const runtime = first.runtime?.result;
  if (runtime?.case !== "state") throw new SessionHelperError("HOST_NOT_READY", "Queue runtime is unavailable.");
  const state = runtime.value;
  const stalled = first.stalledHead;
  return {
    session_id: id, phase: state.phase, active: state.activeState !== undefined, execution_paused: state.executionPaused, queue_paused: state.queuePaused,
    ...(state.activeState && { current_action_summary: state.activeState, graceful_stop_state: state.gracefulStopState }),
    ...(state.queueBlock && { queue_block: queueBlockPayload(state.queueBlock) }),
    ...(selected && { queued_message_id: selected }),
    ...(stalled && (!selected || stalled === selected) && {
      queue_stall: { queued_message_id: stalled, reason: "dispatch_blocked", next_action: "resume" }
    }),
    queued_count: first.total, queue: entries.flatMap((item, index) => selected && selected !== item.queueItemId ? [] : [{
      queued_message_id: item.queueItemId, position: index, source: item.source, held: item.held,
      ...(item.sourceLabel && { source_label: item.sourceLabel }), enqueued_at: new Date(Number(item.enqueuedAtMs)).toISOString(),
      content_summary: item.contentSummary, truncated: item.truncated, consuming: item.consuming
    }])
  };
}
