import { create, equals } from "@bufbuild/protobuf";
import { timestampFromMs, timestampMs } from "@bufbuild/protobuf/wkt";
import { ApplyOfflineInboxIntentMutationSchema, OperationState, SessionAttentionAcknowledgementIntent, type ApplyOfflineInboxIntentMutation, type Operation } from "./gen/joko/v1/operation_pb.js";
import { serializeLocalReceipt } from "./local-receipt-lock.js";
import type { TaskSnoozeChoice } from "./task-inbox.js";

export type OfflineInboxChoice = TaskSnoozeChoice | "complete" | "reopen";
export interface InboxReadChoice {
  readonly cursor?: { readonly generation: string; readonly sequence: string; readonly opaqueToken: string; readonly error: boolean };
  readonly runs: readonly { readonly scheduleId: string; readonly triggerId: string }[];
}
export interface InboxTaskAnchor {
  readonly sessionId: string; readonly backendId: string; readonly targetId: string; readonly generation: string;
  readonly activityAt: number; readonly userInputAt?: number;
  readonly retentionKey?: string; readonly handledAt?: number;
}
export interface OfflineInboxEntry extends InboxTaskAnchor {
  readonly operationId: string; readonly choice: OfflineInboxChoice | InboxReadChoice; readonly createdAt: number; readonly sent: boolean;
}
type Driver = { getItem(key: string): string | null | Promise<string | null>; setItem(key: string, value: string): unknown; removeItem?(key: string): unknown };
const inboxPrefix = "joko.task-inbox.v1:";
export function offlineInboxProfileKeyPrefix(profileId: string): string {
  return inboxPrefix + "[" + JSON.stringify(profileId) + ",";
}
type Lock = (key: string, action: () => Promise<void>) => Promise<void>;
const validId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 256 && !/[\u0000-\u001f]/u.test(v);
const time = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v <= 8_640_000_000_000_000;
const validGeneration = (v: unknown): v is string => typeof v === "string" && /^[1-9][0-9]{0,19}$/u.test(v) && BigInt(v) <= 0xffff_ffff_ffff_ffffn;

export function offlineInboxOwner(profileId: string, connectionId: string, serverId: string, deviceId: string): string | undefined {
  return [profileId, connectionId, serverId, deviceId].every(validId) ? JSON.stringify([profileId, connectionId, serverId, deviceId]) : undefined;
}
function validRead(read: InboxReadChoice): boolean {
  const { cursor, runs } = read;
  return Array.isArray(runs) && (!!cursor || runs.length > 0)
    && (cursor === undefined || !!cursor && typeof cursor.error === "boolean" && (cursor.generation === "0" || validGeneration(cursor.generation))
      && validGeneration(cursor.sequence) && validId(cursor.opaqueToken))
    && runs.every(run => run && validId(run.scheduleId) && validGeneration(run.triggerId) && BigInt(run.triggerId) <= 0x7fff_ffff_ffff_ffffn)
    && new Set(runs.map(run => run.triggerId)).size === runs.length;
}
function validEntry(value: unknown): value is OfflineInboxEntry {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<OfflineInboxEntry>;
  return validId(row.operationId) && validId(row.sessionId) && validId(row.backendId) && validId(row.targetId)
    && validGeneration(row.generation) && time(row.activityAt) && (row.userInputAt === undefined || time(row.userInputAt))
    && time(row.createdAt) && typeof row.sent === "boolean"
    && (row.retentionKey === undefined || validId(row.retentionKey))
    && (typeof row.choice === "object" ? row.choice !== null && validId(row.retentionKey) && validRead(row.choice)
      : row.choice === "reopen" ? time(row.handledAt) && validId(row.retentionKey)
      : row.choice === "complete" || row.choice === "indefinitely" || row.choice === "wake" || time(row.choice));
}

export function offlineInboxMutation(row: OfflineInboxEntry): ApplyOfflineInboxIntentMutation {
  const cursor = typeof row.choice === "object" ? row.choice.cursor : undefined;
  return create(ApplyOfflineInboxIntentMutationSchema, { sessionId: row.sessionId, backendId: row.backendId, targetId: row.targetId,
    runtimeGeneration: BigInt(row.generation), basedOnActivityAt: timestampFromMs(row.activityAt),
    basedOnUserInputAt: row.userInputAt === undefined ? undefined : timestampFromMs(row.userInputAt),
    ...(row.retentionKey === undefined ? {} : { retentionKey: row.retentionKey }),
    choice: typeof row.choice === "object" ? { case: "read", value: {
      ...(cursor && { throughCursor: { generation: BigInt(cursor.generation), sequence: BigInt(cursor.sequence), opaqueToken: cursor.opaqueToken },
        intent: cursor.error ? SessionAttentionAcknowledgementIntent.EXPLICIT : SessionAttentionAcknowledgementIntent.VIEWED }),
      runs: row.choice.runs.map(({ scheduleId, triggerId }) => ({ scheduleId, triggerId, dismissFailure: true }))
    } } : row.choice === "reopen" ? { case: "reopen", value: timestampFromMs(row.handledAt!) }
      : typeof row.choice === "number" ? { case: "until", value: timestampFromMs(row.choice) } : { case: row.choice, value: true } });
}

export function offlineInboxDecision(intent: ApplyOfflineInboxIntentMutation, task: InboxTaskAnchor & {
  readonly archived: boolean; readonly allowed: boolean; readonly snooze?: { readonly until?: number };
}, now: number): "apply" | "unchanged" | "superseded" | "unavailable" {
  if (!intent.basedOnActivityAt || !intent.runtimeGeneration || intent.sessionId !== task.sessionId
    || intent.backendId !== task.backendId || intent.targetId !== task.targetId || intent.runtimeGeneration.toString() !== task.generation) return "unavailable";
  const choice = intent.choice;
  if (!choice.case || choice.case !== "until" && !choice.value) return "unavailable";
  if (task.archived) return choice.case === "reopen" || choice.case === "read" ? "superseded" : "unchanged";
  if (!task.allowed) return "unavailable";
  const activityAt = timestampMs(intent.basedOnActivityAt);
  const inputAt = intent.basedOnUserInputAt ? timestampMs(intent.basedOnUserInputAt) : activityAt;
  const newInput = task.userInputAt !== undefined && task.userInputAt > inputAt;
  if (choice.case === "complete" || choice.case === "reopen" || choice.case === "read") {
    if (choice.case === "read" && !intent.retentionKey) return "unavailable";
    if (newInput || task.activityAt > activityAt || intent.retentionKey !== undefined && intent.retentionKey !== task.retentionKey) return "superseded";
    if (choice.case === "reopen" && (!intent.retentionKey || task.handledAt !== timestampMs(choice.value))) return "superseded";
    return "apply";
  }
  if (choice.case === "wake") return task.snooze ? "apply" : "unchanged";
  const until = choice.case === "until" ? timestampMs(choice.value) : undefined;
  if (newInput || until !== undefined && until <= now) return "superseded";
  return task.snooze && task.snooze.until === until ? "unchanged" : "apply";
}

// Marking read and changing disposition are independent user actions.
const slot = (row: OfflineInboxEntry) => JSON.stringify([row.sessionId, typeof row.choice === "object"]);

/** Unsent changes to a slot coalesce. A claimed request retains its original action and operation ID. */
export class OfflineInboxJournal {
  readonly key: string;
  constructor(private readonly driver: Driver, owner: string, private readonly lock: Lock = serializeLocalReceipt) {
    this.key = inboxPrefix + owner;
  }
  async list(): Promise<OfflineInboxEntry[]> {
    const raw = await this.driver.getItem(this.key);
    if (!raw) return [];
    if (raw.length > 1_000_000) throw new Error("The offline task inbox is too large.");
    const rows: unknown = JSON.parse(raw);
    if (!Array.isArray(rows) || rows.length > 200 || !rows.every(validEntry)
      || new Set(rows.map(slot)).size !== rows.length || new Set(rows.map(row => row.operationId)).size !== rows.length) {
      throw new Error("The saved offline task inbox is invalid.");
    }
    return rows;
  }
  async queue(entry: OfflineInboxEntry, hostSnoozed: boolean): Promise<void> {
    if (!validEntry(entry) || entry.sent) throw new Error("The offline task identity is unavailable.");
    await this.lock(this.key, async () => {
      const current = await this.list(), previous = current.find(row => slot(row) === slot(entry));
      if (previous?.sent) throw new Error("The original inbox operation is awaiting its receipt.");
      if (current.some(row => row.operationId === entry.operationId && row !== previous)) {
        throw new Error("This inbox operation already belongs to a different task.");
      }
      const next = current.filter(row => row !== previous);
      if (entry.choice !== "wake" || hostSnoozed) next.push(entry);
      if (next.length > 200) throw new Error("The offline task inbox is full.");
      const serialized = JSON.stringify(next);
      if (serialized.length > 1_000_000) throw new Error("The offline task inbox is too large.");
      await this.driver.setItem(this.key, serialized);
    });
  }
  async forget(): Promise<void> {
    await this.lock(this.key, async () => {
      if (this.driver.removeItem) await this.driver.removeItem(this.key);
      else await this.driver.setItem(this.key, "[]");
    });
  }
  async cancel(operationId: string): Promise<void> {
    await this.lock(this.key, async () => {
      const rows = await this.list();
      if (rows.some(row => row.operationId === operationId && !row.sent)) {
        await this.driver.setItem(this.key, JSON.stringify(rows.filter(row => row.operationId !== operationId)));
      }
    });
  }
  async #change(id: string, action: "claim" | "remove"): Promise<boolean> {
    let changed = false;
    await this.lock(this.key, async () => {
      const rows = await this.list(), row = rows.find(item => item.operationId === id);
      if (!row || action === "claim" && row.sent) return;
      await this.driver.setItem(this.key, JSON.stringify(action === "remove" ? rows.filter(item => item !== row)
        : rows.map(item => item === row ? { ...row, sent: true } : item)));
      changed = true;
    });
    return changed;
  }
  async replay(connectionId: string, signal: AbortSignal, transport: {
    read(id: string): Promise<Operation | undefined>; submit(id: string, value: ApplyOfflineInboxIntentMutation): Promise<Operation | undefined>;
    definitive(error: unknown): boolean;
  }): Promise<{ applied: number; rejected: number }> {
    let applied = 0, rejected = 0;
    for (const row of await this.list()) {
      signal.throwIfAborted();
      const original = offlineInboxMutation(row);
      let receipt: Operation | undefined;
      if (row.sent) receipt = await transport.read(row.operationId);
      else if (!await this.#change(row.operationId, "claim")) continue;
      signal.throwIfAborted();
      // A definitive NotFound may follow a crash between the durable claim and the first network write.
      // Both contenders submit the identical body to the host's idempotent operation service.
      try { receipt ??= await transport.submit(row.operationId, original); }
      catch (error) {
        signal.throwIfAborted();
        if (!transport.definitive(error)) throw error;
        if (await this.#change(row.operationId, "remove")) rejected++;
        continue;
      }
      signal.throwIfAborted();
      if (receipt?.operationId !== row.operationId || receipt.connectionId !== connectionId) continue;
      const payload = receipt.mutation?.payload;
      if (payload?.case !== "applyOfflineInboxIntent" || !equals(ApplyOfflineInboxIntentMutationSchema, payload.value, original)) continue;
      if (original.choice.case === "read" && receipt.state === OperationState.SUCCEEDED && receipt.result?.payload.case !== "acknowledgement") continue;
      if (receipt.state !== OperationState.SUCCEEDED && receipt.state !== OperationState.FAILED
        && receipt.state !== OperationState.CONFLICT && receipt.state !== OperationState.CANCELLED) continue;
      if (await this.#change(row.operationId, "remove")) {
        if (receipt.state === OperationState.SUCCEEDED) applied++; else rejected++;
      }
    }
    return { applied, rejected };
  }
}
