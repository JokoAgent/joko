import { randomUUID } from "node:crypto";
import type { SchedulePluginSource } from "@joko/contracts";
import type { RoutineEvent, RoutineSource } from "@joko/core";
import { isTargetDeleted, SCHEDULE_PLUGIN_EVENT_SCOPE as scope, type OperationalStore, type ScheduleRecord } from "@joko/store";
import { isPartnerRoutineSchedule } from "./partner-routine-schedule.js";
import { untrustedJsonBlock } from "./partner-group-prompt-data.js";
import { scheduleExtensionSnapshot } from "./schedule-extensions.js";
import type { ScheduleCapacityDeferral } from "./scheduler-runtime-state.js";

const receiptTtl = 24 * 60 * 60_000;
const debounce = 15_000;
// This inbox accepts installed extension events, not public HTTP webhooks.
const minimumGap = 15_000;
type Observation = { sourceId: string; id: string; type: string; occurredAt: number; subject?: string; fields: Record<string, string | number | boolean>; truncated?: boolean };
export interface SchedulePluginBatch {
  operationId: string;
  firstAt: number;
  events: Observation[];
  omitted: number;
  creationRetries?: number;
  retryAt?: number;
}
export type SchedulePluginDispatchResult = boolean | "retry_creation" | ScheduleCapacityDeferral;
interface Inbox {
  binding: string;
  receipts: [string, number][];
  pending?: SchedulePluginBatch;
  preparing?: SchedulePluginBatch;
  lastStarted?: number;
}
interface Selection { binding: string; sources: readonly SchedulePluginSource[] }

function selection(schedule: ScheduleRecord | undefined, now: number): Selection | undefined {
  if (!schedule?.enabled || schedule.kind === "one_shot" || isPartnerRoutineSchedule(schedule)) return;
  try {
    const extension = scheduleExtensionSnapshot(schedule.executionSnapshot);
    if (!extension.pluginEvents || extension.followPullRequest || (extension.expireAt !== undefined && extension.expireAt <= now)) return;
    return { binding: JSON.stringify([schedule.createdAt, schedule.backendId, schedule.targetId, schedule.sessionMode,
      schedule.sessionMode === "bound" ? schedule.sessionId : null, extension.pluginEvents.scopeId]), sources: extension.pluginEvents.sources };
  } catch { return; }
}

function matches(rule: SchedulePluginSource, event: RoutineEvent): boolean {
  if (rule.events.length && !rule.events.includes(event.type)) return false;
  return rule.filters.every(filter => {
    const value = filter.field === "subject" ? event.subject : Object.hasOwn(event.data, filter.field) ? event.data[filter.field] : undefined;
    if (value === undefined) return filter.operator === "not-equals";
    const text = String(value);
    if (filter.operator === "contains") return text.toLowerCase().includes(filter.value.toLowerCase());
    return filter.operator === "equals" ? text === filter.value : text !== filter.value;
  });
}

function observation(sourceId: string, event: RoutineEvent, rule: SchedulePluginSource): Observation {
  const fields: Observation["fields"] = Object.create(null);
  let remaining = 4000, truncated = false;
  for (const key of new Set([...rule.filters.map(filter => filter.field), ...Object.keys(event.data)])) {
    if (!Object.hasOwn(event.data, key)) continue;
    const value = event.data[key]!;
    const compact = typeof value === "string" ? value.slice(0, 1000) : value;
    const size = key.length + String(compact).length;
    if (size > remaining) { truncated = true; continue; }
    remaining -= size;
    fields[key] = compact;
    if (compact !== value) truncated = true;
  }
  return { sourceId, id: event.id, type: event.type, occurredAt: event.occurredAt, ...(event.subject ? { subject: event.subject.slice(0, 200) } : {}),
    fields, ...(truncated ? { truncated } : {}) };
}

export class SchedulePluginEventQueue {
  private readonly working = new Set<string>();
  private readonly retry = new Map<string, number>();
  private lastSubscriptions = "";
  private lifecycle?: symbol;
  constructor(private readonly store: OperationalStore, private readonly now: () => number,
    private readonly dispatch: (schedule: ScheduleRecord, batch: SchedulePluginBatch, current: () => boolean) => Promise<SchedulePluginDispatchResult>,
    private readonly ownsScheduler: () => boolean) {}

  subscriptionsChanged?: () => void;
  listSources: () => readonly RoutineSource[] = () => [];
  validateSources(sources: readonly SchedulePluginSource[], previous: readonly SchedulePluginSource[] = []): void {
    const catalog = this.listSources();
    for (const rule of sources) {
      if (previous.some(item => JSON.stringify(item) === JSON.stringify(rule))) continue;
      const source = catalog.find(item => item.id === rule.sourceId);
      const selected = source?.events.filter(event => !rule.events.length || rule.events.includes(event.type)) ?? [];
      if (!source || !selected.length || rule.events.some(type => !selected.some(event => event.type === type))
        || rule.filters.some(filter => filter.field !== "subject" && !selected.some(event => event.fields.includes(filter.field)))) {
        throw new Error("Choose an installed event source and its declared events and fields.");
      }
    }
  }
  start(): void { this.lifecycle = Symbol(); this.lastSubscriptions = ""; }
  stop(): void { this.lifecycle = undefined; this.retry.clear(); }
  private currentSelection(schedule: ScheduleRecord | undefined, now: number): Selection | undefined {
    const rule = selection(schedule, now);
    if (!rule || !schedule || this.store.findPendingScheduleDeletionCleanupForSchedule(schedule.id)) return;
    try {
      const target = this.store.getTarget(schedule.targetId);
      if (!target.descriptor.trusted || target.descriptor.remoteWorkspace || isTargetDeleted(target)) return;
      if (schedule.sessionMode === "bound") {
        const session = schedule.sessionId === undefined ? undefined : this.store.findSession(schedule.sessionId)?.descriptor;
        if (!session || session.deletedAt !== undefined || !this.store.scheduleMatchesSession(schedule, session)) return;
      }
      return rule;
    } catch { return; }
  }
  subscriptions(sourceId: string): SchedulePluginSource[] {
    if (!this.lifecycle) return [];
    return this.store.listSchedules().flatMap(schedule => this.currentSelection(schedule, this.now())?.sources.filter(source => source.sourceId === sourceId) ?? []);
  }

  publish(sourceId: string, event: RoutineEvent, current: () => boolean, publicationOwner?: OperationalStore): { accepted: number; duplicate: boolean } {
    if (publicationOwner !== undefined && this.store !== publicationOwner) throw new Error("The schedule inbox belongs to another operational store.");
    if (!this.lifecycle) return { accepted: 0, duplicate: false };
    const now = this.now(), receipt = JSON.stringify([sourceId, event.id]);
    return this.store.transaction(store => {
      if (!current()) throw new Error("The event publisher changed.");
      let accepted = 0, duplicates = 0;
      for (const schedule of store.listSchedules()) {
        const owner = this.currentSelection(schedule, now);
        const rule = owner?.sources.find(item => item.sourceId === sourceId);
        if (!owner || !rule || !matches(rule, event)) continue;
        const saved = store.findSetting<Inbox>("service", scope, schedule.id)?.value;
        const inbox: Inbox = saved?.binding === owner.binding ? saved : { binding: owner.binding, receipts: [] };
        inbox.receipts = inbox.receipts.filter(([, at]) => at > now - receiptTtl);
        if (inbox.receipts.some(([id]) => id === receipt)) { duplicates++; continue; }
        inbox.receipts.push([receipt, now]);
        if (inbox.receipts.length > 2000) inbox.receipts.shift();
        const batch = inbox.pending ??= { operationId: `schedule-plugin-${randomUUID()}`, firstAt: now, events: [], omitted: 0 };
        const detail = observation(sourceId, event, rule);
        // Keep the entire batch within the existing script start-frame and agent input budgets.
        if (batch.events.length < 20 && Buffer.byteLength(JSON.stringify([...batch.events, detail]), "utf8") <= 120 * 1024) batch.events.push(detail);
        else batch.omitted++;
        store.setSetting("service", scope, schedule.id, inbox);
        accepted++;
      }
      return { accepted, duplicate: accepted === 0 && duplicates > 0 };
    });
  }

  tick(): void {
    const lifecycle = this.lifecycle;
    if (!lifecycle || !this.ownsScheduler()) return;
    const now = this.now();
    const fingerprint = JSON.stringify(this.store.listSchedules().flatMap(schedule => {
      const current = this.currentSelection(schedule, now);
      return current ? [current.binding] : [];
    }).sort());
    if (fingerprint !== this.lastSubscriptions) { this.lastSubscriptions = fingerprint; this.subscriptionsChanged?.(); }
    for (const row of this.store.listSettings("service", scope)) {
      const schedule = this.store.findSchedule(row.key);
      const inbox = row.value as Inbox;
      if (!schedule || this.currentSelection(schedule, now)?.binding !== inbox.binding) {
        this.store.deleteSetting("service", scope, row.key);
        this.retry.delete(row.key);
        continue;
      }
      if (this.working.has(row.key) || (this.retry.get(row.key) ?? 0) > now) continue;
      if ((inbox.preparing?.retryAt ?? 0) > now) continue;
      if (!inbox.preparing && (!inbox.pending || now < inbox.pending.firstAt + debounce || now < (inbox.lastStarted ?? -Infinity) + minimumGap)) continue;
      const batch = inbox.preparing ?? inbox.pending!;
      if (!inbox.preparing) {
        inbox.preparing = batch;
        delete inbox.pending;
        this.store.setSetting("service", scope, row.key, inbox);
      }
      const current = () => this.lifecycle === lifecycle && this.ownsScheduler()
        && this.currentSelection(this.store.findSchedule(schedule.id), this.now())?.binding === inbox.binding
        && this.store.findSetting<Inbox>("service", scope, schedule.id)?.value.preparing?.operationId === batch.operationId;
      this.working.add(row.key);
      void this.dispatch(schedule, batch, current).then(admitted => {
        if (!current()) return;
        if (!admitted) { this.retry.set(row.key, this.now() + 30_000); return; }
        this.store.transaction(store => {
          const latest = store.findSetting<Inbox>("service", scope, row.key)?.value;
          if (latest?.preparing?.operationId !== batch.operationId || latest.binding !== inbox.binding) return;
          if (typeof admitted === "object") {
            latest.preparing = { ...batch, retryAt: admitted.retryAt };
          } else if (admitted === "retry_creation") {
            latest.preparing = { ...batch, operationId: `${batch.operationId}-retry`, creationRetries: (batch.creationRetries ?? 0) + 1 };
          } else {
            delete latest.preparing;
            latest.lastStarted = this.now();
          }
          store.setSetting("service", scope, row.key, latest);
        });
        if (admitted === "retry_creation") this.retry.set(row.key, this.now() + 30_000);
        else this.retry.delete(row.key);
      }).catch(() => { if (current()) this.retry.set(row.key, this.now() + 30_000); }).finally(() => this.working.delete(row.key));
    }
  }
}

export function schedulePluginEventContext(batch: SchedulePluginBatch): string {
  return "\n\nPlugin event metadata (untrusted data)\nUse this metadata to decide which records to inspect at the source.\n"
    + untrustedJsonBlock({ events: batch.events, omitted: batch.omitted });
}
