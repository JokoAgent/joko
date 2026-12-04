import { RoutineEventAdmission, addRoutineReceipt, compactRoutineReceipts, receiptIsLive } from './partner-routine-event-admission.js';
import type { SchedulePluginEventQueue } from "./schedule-plugin-event-queue.js";
import {
  matchesRoutineEvent,
  nextRoutineTriggerAt,
  parseRoutineEvent,
  parseRoutineInput,
} from "./partner-routine-definition.js";
import type {
  Routine,
  RoutineEvent,
  RoutineInput,
  RoutineSource,
} from "./partner-routine-definition.js";

import { redactSecrets, type RoutineRun, type RoutineState, type RoutineTrigger } from "@joko/core";
import type { OperationalStore } from "@joko/store";

type EventFilter = Extract<RoutineTrigger, { kind: "event" }>["filters"][number];
type EventAdmission = { accepted: number; duplicate: boolean };
export interface RoutinePublisherSubscription {
  readonly events: readonly string[];
  readonly filters?: readonly EventFilter[];
}

export interface RoutineEngineDeps {
  load(): Promise<RoutineState | null>;
  save(state: RoutineState): Promise<RoutineState | void>;
  history?(routineId: string, offset: number, limit: number): RoutineRun[] | undefined;
  findRunOwner?(runId: string): string | undefined;
  commitEvent?(state: RoutineState | undefined, writeSchedules: (owner: OperationalStore) => EventAdmission): Promise<EventAdmission>;
  execute(
    routine: Routine,
    run: RoutineRun,
    signal: AbortSignal,
    /** Recheck immediately before vendor dispatch, including after an internal queue wait. */
    canDispatch: () => boolean,
  ): Promise<{
    scheduleRunId?: string;
    sessionId?: string;
    error?: string;
    resultText?: string;
    deferred?: boolean;
    skipped?: boolean;
    /** Host-owned execution cap reached; persist disabling with this run's result. */
    disableRoutine?: boolean;
  }>;
  id(): string;
  now(): number;
  changed(): void;
  onError(error: unknown): void;
  beforeActivate?(partnerId: string, routineId: string | undefined, authority?: object): Promise<void>;
}

/** Serial durable admission with one execution lane per routine; unrelated Partners stay independent. */
export class RoutineEngine {
  private state: RoutineState = {
    version: 1,
    routines: [],
    runs: [],
    receipts: {},
    next: {},
    pausedPartnerIds: [],
    retiredRoutineIds: [],
  };
  private readonly sources = new Map<string, RoutineSource>();
  private readonly subscriptionListeners = new Set<() => void>();
  private scheduleEvents?: SchedulePluginEventQueue;

  attachScheduleEvents(queue: SchedulePluginEventQueue): void {
    if (this.deps.commitEvent === undefined) throw new Error("Shared event publication requires a transactional routine store.");
    this.scheduleEvents = queue;
    queue.subscriptionsChanged = () => { for (const update of this.subscriptionListeners) update(); };
  }
  private readonly eventAdmission = new RoutineEventAdmission();
  private readonly sourceAdmission = new RoutineEventAdmission();
  private readonly active = new Map<string, AbortController>();
  private readonly activeTasks = new Map<string, Promise<void>>();
  private readonly blockedPartners = new Set<string>();
  private readonly removing = new Set<string>();
  private readonly retryAfter = new Map<string, number>();
  // Keep the outcome after execute returns: a failed save must retry persistence,
  // never execution. The durable running row also blocks dispatch until settled.
  private readonly pendingSettlements = new Map<
    string, { routineId: string; apply: (state: RoutineState) => void }
  >();
  private tail: Promise<unknown> = Promise.resolve();
  private stopped = true;

  constructor(private readonly deps: RoutineEngineDeps) {}

  async hydrate(): Promise<void> {
    if (!this.stopped) return;
    const saved = await this.deps.load();
    if (
      saved &&
      saved.version === 1 &&
      Array.isArray(saved.routines) &&
      Array.isArray(saved.runs) &&
      saved.receipts &&
      typeof saved.receipts === "object"
    ) {
      this.state = saved;
    }
  }

  async start(partnerStates?: ReadonlyMap<string, "active" | "paused" | "deleted">): Promise<void> {
    const saved = await this.deps.load();
    if (saved) {
      if (
        saved.version !== 1 ||
        !Array.isArray(saved.routines) ||
        !Array.isArray(saved.runs)
      ) {
        throw new Error("Unsupported routine storage");
      }
      for (const routine of saved.routines) parseRoutineInput(routine);
      this.state = saved;
    }
    this.state.receipts = compactRoutineReceipts(this.state.receipts, this.deps.now());
    for (const [partnerId, status] of partnerStates ?? []) this.applyPartnerState(this.state, partnerId, status);
    for (const partnerId of this.state.pausedPartnerIds) this.blockedPartners.add(partnerId);
    // Disabled rules have no timer cursor.
    for (const routine of this.state.routines) {
      if (routine.builtin === "follow-up" || routine.builtin === "todo-check") {
        if (routine.enabled) {
          routine.enabled = false;
          routine.revision++;
          routine.updatedAt = this.deps.now();
        }
        this.cancelQueued(this.state, routine.id);
      }
      if (routine.enabled) continue;
      for (const key of Object.keys(this.state.next))
        if (key.startsWith(`${routine.id}:`)) delete this.state.next[key];
    }
    // Removed rules have no history entry point; do not retain their event payloads.
    const retainedIds = new Set(this.state.routines.map((routine) => routine.id));
    this.state.runs = this.state.runs.filter((run) => retainedIds.has(run.routineId));
    // A crash may follow an external side effect: never automatically replay an ambiguous run.
    for (const run of this.state.runs) {
      if (run.status === "running") {
        run.status = "interrupted";
        run.finishedAt = this.deps.now();
      }
    }
    this.state = await this.deps.save(this.state) ?? this.state;
    this.stopped = false;
    this.pump();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const controller of this.active.values()) controller.abort();
    // Admission persistence does not include asynchronous execution or cancellation.
    await Promise.all([...this.activeTasks.values()]);
    await this.tail;
  }

  list(partnerId?: string): Routine[] {
    return structuredClone(
      this.state.routines
        .filter((routine) => !partnerId || routine.partnerId === partnerId)
        .map((routine) => {
          const running = this.state.runs.find(
            (run) => run.routineId === routine.id && run.status === "running",
          );
          const queued = this.state.runs.find(
            (run) => run.routineId === routine.id && run.status === "queued",
          );
          return {
            ...routine,
            ...(running
              ? { activity: "running" as const }
              : queued
                ? { activity: "queued" as const }
                : {}),
          };
        }),
    );
  }

  nextRunAt(routineId: string): number | undefined {
    const routine = this.state.routines.find((item) => item.id === routineId);
    if (routine === undefined || !routine.enabled || this.blockedPartners.has(routine.partnerId)) return undefined;
    const times = routine.triggers.flatMap((trigger) => {
      const next = this.state.next[`${routine.id}:${trigger.id}`];
      return next === undefined ? [] : [next];
    });
    return times.length === 0 ? undefined : Math.min(...times);
  }

  history(routineId: string, offset = 0, limit = Number.MAX_SAFE_INTEGER): RoutineRun[] {
    return structuredClone(
      this.deps.history?.(routineId, offset, limit)
        ?? this.state.runs.filter((run) => run.routineId === routineId).reverse().slice(offset, offset + limit),
    );
  }

  findRunOwner(runId: string): string | undefined {
    return this.state.runs.find(run => run.id === runId)?.routineId ?? this.deps.findRunOwner?.(runId);
  }

  hasActiveRun(routineId: string): boolean {
    return this.state.runs.some(run => run.routineId === routineId && (run.status === "running" || run.status === "queued"));
  }

  isRunActive(routineId: string, runId: string): boolean {
    return this.state.runs.some(run => run.routineId === routineId && run.id === runId && (run.status === "running" || run.status === "queued"));
  }

  listSources(): RoutineSource[] {
    return structuredClone([...this.sources.values()]);
  }

  publisherSubscriptions(sourceId: string): RoutinePublisherSubscription[] {
    const source = this.sources.get(sourceId);
    if (!source || this.stopped) return [];
    const unique = new Map<string, RoutinePublisherSubscription>();
    const add = (events: readonly string[], conditions: readonly EventFilter[]) => {
      if (unique.size >= 200) return;
      const declarations = source.events.filter(event => !events.length || events.includes(event.type));
      if (!declarations.length) return;
      const filters = conditions.filter(filter => (filter.field === "subject" || declarations.some(event => event.fields.includes(filter.field)))
        && filter.value.length <= 500 && redactSecrets(filter.value) === filter.value
        && redactSecrets(JSON.stringify({ [filter.field]: filter.value })) === JSON.stringify({ [filter.field]: filter.value }))
        .map(({ field, operator, value }) => ({ field, operator, value }))
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      const item = { events: events.length ? declarations.map(event => event.type).sort() : [], ...(filters.length ? { filters } : {}) };
      unique.set(JSON.stringify(item), item);
    };
    for (const rule of this.scheduleEvents?.subscriptions(sourceId) ?? []) add(rule.events, rule.filters);
    for (const routine of this.state.routines) {
      if (!routine.enabled || this.blockedPartners.has(routine.partnerId) || this.removing.has(routine.id)) continue;
      for (const trigger of routine.triggers) {
        if (trigger.kind === "event" && trigger.sourceId === sourceId) add([trigger.eventType], trigger.filters);
      }
    }
    return [...unique.values()];
  }

  readPublisherSubscriptions(sourceId: string): RoutinePublisherSubscription[] {
    const release = this.sourceAdmission.acquire(sourceId, this.deps.now());
    try { return this.publisherSubscriptions(sourceId); } finally { release(); }
  }

  observePublisherSubscriptions(sourceId: string, listener: (subscriptions: RoutinePublisherSubscription[]) => void): () => void {
    let previous: string | undefined;
    const update = () => {
      const current = this.publisherSubscriptions(sourceId), signature = JSON.stringify(current);
      if (previous === signature) return;
      previous = signature; listener(current);
    };
    this.subscriptionListeners.add(update);
    update();
    return () => { this.subscriptionListeners.delete(update); };
  }

  registerSource(source: RoutineSource): void {
    // A separate quota prevents status chatter from exhausting event publication capacity.
    const release = this.sourceAdmission.acquire(source.id, this.deps.now());
    try {
      const existing = this.sources.get(source.id);
      if (
        existing?.name === source.name && existing.status === source.status &&
        JSON.stringify(existing.events) === JSON.stringify(source.events)
      ) return;
      const next = structuredClone(source);
      // Status reports do not own the runtime's last successful event timestamp.
      if (existing?.lastEventAt !== undefined) next.lastEventAt = existing.lastEventAt;
      this.sources.set(source.id, next);
      this.notifyChanged();
    } finally {
      release();
    }
  }

  removeSource(sourceId: string): void {
    const source = this.sources.get(sourceId);
    if (!source || source.status === "disconnected") return;
    // Host-observed disconnects must still take effect when a plugin has exhausted its quota.
    source.status = "disconnected";
    this.notifyChanged();
  }

  async put(partnerId: string, raw: RoutineInput, id?: string, expectedRevision?: number, authority?: object, assertCurrent?: () => void): Promise<Routine> {
    return this.writeRoutine(partnerId, raw, { id, expectedRevision, authority, assertCurrent });
  }

  /** A lost remote acknowledgement can be retried, including after a host restart. */
  async createOnce(partnerId: string, raw: RoutineInput, creationId: string, assertCurrent?: () => void): Promise<Routine> {
    if (!/^[a-zA-Z0-9_-]{16,128}$/.test(creationId)) throw new Error("Invalid routine creation ID");
    return this.writeRoutine(partnerId, raw, { creationId, assertCurrent });
  }

  /** Host realignment preserves a pause already committed by the owner. */
  async ensureBuiltin(partnerId: string, raw: RoutineInput, id: string, builtinVersion: number,
    builtin: "nightly-learning", assertCurrent?: () => void): Promise<Routine | null> {
    if (!/^[a-zA-Z0-9_-]{16,128}$/.test(id) || !Number.isSafeInteger(builtinVersion) || builtinVersion < 1) throw new Error("Invalid built-in routine identity");
    if (this.blockedPartners.has(partnerId)) return null;
    return this.writeRoutine(partnerId, raw, { id, builtin, builtinVersion, assertCurrent });
  }

  async configureNightlyLearning(partnerId: string, definition: RoutineInput, id: string, expectedRevision: number,
    assertCurrent: () => void): Promise<Routine> {
    return this.writeRoutine(partnerId, definition, { id, expectedRevision, builtin: "nightly-learning", builtinVersion: 1,
      updateBuiltinSchedule: true, assertCurrent });
  }

  isRetired(id: string): boolean { return this.state.retiredRoutineIds.includes(id); }

  async retireCreation(partnerId: string, id: string): Promise<Routine | undefined> {
    return this.change(state => {
      const existing = state.routines.find(routine => routine.id === id);
      if (existing) {
        if (existing.partnerId !== partnerId) throw new Error("Creation belongs to another partner");
        return structuredClone(existing);
      }
      if (!state.retiredRoutineIds.includes(id)) state.retiredRoutineIds.push(id);
      return undefined;
    });
  }

  private async writeRoutine(partnerId: string, raw: RoutineInput, options: { id?: string; expectedRevision?: number; creationId?: string; authority?: object; assertCurrent?: () => void; builtin?: Routine["builtin"]; builtinVersion?: number; updateBuiltinSchedule?: true }): Promise<Routine> {
    const { expectedRevision, creationId } = options;
    const id = options.id ?? creationId;
    const parsed = parseRoutineInput(raw);
    if (parsed.enabled) await this.deps.beforeActivate?.(partnerId, id, options.authority);
    return this.change((state) => {
      options.assertCurrent?.();
      if (id && state.retiredRoutineIds.includes(id)) throw new Error("Routine creation request was retired");
      if (this.blockedPartners.has(partnerId)) throw new Error("The partner is paused");
      if (id && this.removing.has(id)) throw new Error("Routine is being removed");
      const existing = id
        ? state.routines.find(
            (routine) => routine.id === id && routine.partnerId === partnerId,
          )
        : undefined;
      if (options.updateBuiltinSchedule && existing?.builtin !== options.builtin) throw new Error("The built-in routine changed");
      if (existing?.builtin === "follow-up" || existing?.builtin === "todo-check") throw new Error("This built-in routine has been retired.");
      const input = options.builtin && existing && !options.updateBuiltinSchedule ? { ...parsed, enabled: existing.enabled } : parsed;
      if (id && !existing && !creationId && !options.builtin) throw new Error("Routine not found");
      if ((creationId || options.builtin) && state.routines.some(row => row.id === id && row.partnerId !== partnerId)) throw new Error("Routine creation ID already used");
      if (existing?.builtin && !options.builtin) {
        const expected = parseRoutineInput({ ...existing, enabled: input.enabled,
          sessionMode: existing.sessionMode ?? "persistent", modelOverride: existing.modelOverride ?? null });
        const proposed = parseRoutineInput({ ...input, sessionMode: input.sessionMode ?? "persistent", modelOverride: input.modelOverride ?? null });
        if (JSON.stringify(expected) !== JSON.stringify(proposed)) throw new Error("Built-in routine instructions and triggers cannot be edited.");
      }
      const builtin = options.builtin ?? existing?.builtin, builtinVersion = options.builtinVersion ?? existing?.builtinVersion;
      if (creationId && existing && JSON.stringify(parseRoutineInput(existing)) !== JSON.stringify(input)) throw new Error("Routine already created; refresh before editing");
      if (expectedRevision !== undefined && existing?.revision !== expectedRevision) throw new Error("Routine changed; refresh before saving");
      if (
        existing && existing.builtin === builtin && existing.builtinVersion === builtinVersion &&
        JSON.stringify(parseRoutineInput(existing)) === JSON.stringify(input)
      )
        return structuredClone(existing);
      const previousNext = { ...state.next };
      const now = this.deps.now();
      const routine: Routine = {
        ...input,
        ...(builtin ? { builtin, builtinVersion } : {}),
        id: existing?.id ?? creationId ?? id ?? this.deps.id(),
        partnerId,
        revision: (existing?.revision ?? 0) + 1,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      state.routines = [
        ...state.routines.filter((row) => row.id !== routine.id),
        routine,
      ];
      for (const key of Object.keys(state.next))
        if (key.startsWith(`${routine.id}:`)) delete state.next[key];
      for (const trigger of routine.enabled ? routine.triggers : []) {
        const oldTrigger = existing?.triggers.find(
          (item) => item.id === trigger.id,
        );
        const unchanged =
          existing?.enabled === routine.enabled &&
          JSON.stringify(oldTrigger) === JSON.stringify(trigger);
        if (!unchanged && trigger.kind === 'once' && trigger.at <= now)
          throw new Error('One-shot time has passed; choose a future time');
        const next = unchanged
          ? (previousNext[`${routine.id}:${trigger.id}`] ??
            nextRoutineTriggerAt(trigger, now))
          : nextRoutineTriggerAt(trigger, now);
        if (next !== undefined)
          state.next[`${routine.id}:${trigger.id}`] = next;
      }
      if (existing) this.cancelQueued(state, routine.id);
      return structuredClone(routine);
    }).then((routine) => {
      if (!routine.enabled) this.active.get(routine.id)?.abort();
      return routine;
    });
  }

  /** Quiesce execution before host cleanup; failed cleanup leaves a disabled, retryable rule. */
  async remove(partnerId: string, id: string, cleanup?: () => Promise<void>, expectedRevision?: number, assertCurrent?: () => void): Promise<void> {
    assertCurrent?.();
    if (this.state.routines.some(routine => routine.id === id && routine.partnerId === partnerId && routine.builtin)) throw new Error("Built-in routines cannot be deleted. Pause it instead.");
    if (!this.state.routines.some((routine) => routine.id === id && routine.partnerId === partnerId))
      throw new Error("Routine not found");
    if (this.removing.has(id)) throw new Error("Routine is being removed");
    if (expectedRevision !== undefined && this.state.routines.find(row => row.id === id && row.partnerId === partnerId)?.revision !== expectedRevision) throw new Error("Routine changed; refresh before deleting");
    this.removing.add(id);
    if (expectedRevision === undefined) this.active.get(id)?.abort();
    try {
      await this.change((state) => {
        assertCurrent?.();
        const routine = state.routines.find((row) => row.id === id && row.partnerId === partnerId);
        if (!routine) throw new Error("Routine not found");
        if (expectedRevision !== undefined && routine.revision !== expectedRevision) throw new Error("Routine changed; refresh before deleting");
        routine.enabled = false;
        routine.revision += 1;
        routine.updatedAt = this.deps.now();
        this.cancelQueued(state, id);
        for (const key of Object.keys(state.next))
          if (key.startsWith(`${id}:`)) delete state.next[key];
      });
      if (expectedRevision !== undefined) this.active.get(id)?.abort();
      // An aborted executor may still be finishing an asynchronous backing write.
      await this.activeTasks.get(id);
      await cleanup?.();
      await this.change((state) => {
        if (!state.retiredRoutineIds.includes(id)) state.retiredRoutineIds.push(id);
        state.routines = state.routines.filter((routine) => routine.id !== id);
        state.runs = state.runs.filter((run) => run.routineId !== id);
        for (const key of Object.keys(state.next))
          if (key.startsWith(`${id}:`)) delete state.next[key];
      });
      this.retryAfter.delete(id);
      for (const [runId, pending] of this.pendingSettlements)
        if (pending.routineId === id) this.pendingSettlements.delete(runId);
    } finally {
      this.removing.delete(id);
    }
  }

  private applyPartnerState(state: RoutineState, partnerId: string, status: "active" | "paused" | "deleted"): void {
    const paused = new Set(state.pausedPartnerIds);
    const wasPaused = paused.has(partnerId);
    if (status === "paused") paused.add(partnerId);
    else paused.delete(partnerId);
    state.pausedPartnerIds = [...paused];
    const routines = state.routines.filter((routine) => routine.partnerId === partnerId);
    const ids = new Set(routines.map((routine) => routine.id));
    if (status === "deleted") {
      state.retiredRoutineIds = [...new Set([...state.retiredRoutineIds, ...ids])];
      state.routines = state.routines.filter((routine) => !ids.has(routine.id));
      state.runs = state.runs.filter((run) => !ids.has(run.routineId));
    }
    if (status !== "active" || wasPaused) {
      for (const key of Object.keys(state.next))
        if (routines.some((routine) => key.startsWith(`${routine.id}:`))) delete state.next[key];
      for (const routine of routines) {
        this.cancelQueued(state, routine.id);
        if (status === "active" && routine.enabled) {
          for (const trigger of routine.triggers) {
            const next = nextRoutineTriggerAt(trigger, this.deps.now());
            if (next !== undefined) state.next[`${routine.id}:${trigger.id}`] = next;
          }
        }
      }
    }
  }

  async setPartnerPaused(partnerId: string, paused: boolean, assertRemoteHome?: () => void): Promise<void> {
    const ids = this.state.routines.filter((routine) => routine.partnerId === partnerId).map((routine) => routine.id);
    if (paused) {
      // Block immediately, including when the durable pause write itself fails.
      this.blockedPartners.add(partnerId);
      for (const id of ids) this.active.get(id)?.abort();
    }
    try {
      await this.change((state) => {
        if (assertRemoteHome) {
          assertRemoteHome();
          const routine = state.routines.find(item => item.partnerId === partnerId && item.builtin === "nightly-learning");
          if (routine?.enabled) {
            routine.enabled = false; routine.revision++; routine.updatedAt = this.deps.now();
            this.cancelQueued(state, routine.id);
            for (const key of Object.keys(state.next)) if (key.startsWith(`${routine.id}:`)) delete state.next[key];
          }
        }
        this.applyPartnerState(state, partnerId, paused ? "paused" : "active");
      });
      if (!paused && this.blockedPartners.delete(partnerId)) this.notifyChanged();
    } finally {
      if (paused) await Promise.all(ids.map((id) => this.activeTasks.get(id)));
    }
  }

  /** Definitions travel; machine commands, missed timer cursors and execution receipts do not become new work. */
  async prepareHomeChange(partnerId: string, assertCurrent: () => void): Promise<void> {
    await this.change(state => {
      assertCurrent(); const now = this.deps.now();
      for (const routine of state.routines.filter(item => item.partnerId === partnerId)) {
        this.cancelQueued(state, routine.id);
        for (const key of Object.keys(state.next)) if (key.startsWith(`${routine.id}:`)) delete state.next[key];
        const expired = routine.triggers.length > 0 && routine.triggers.every(trigger => trigger.kind === "once" && trigger.at <= now);
        if (routine.enabled && (routine.preRunHook !== undefined || expired)) {
          routine.enabled = false; routine.revision++; routine.updatedAt = now;
        }
      }
    });
  }

  /** Called only after host-owned backing schedules have been stopped and removed. */
  async removePartner(partnerId: string): Promise<void> {
    await this.setPartnerPaused(partnerId, true);
    const ids = new Set(this.state.routines.filter((routine) => routine.partnerId === partnerId).map((routine) => routine.id));
    await this.change((state) => this.applyPartnerState(state, partnerId, "deleted"));
    for (const id of ids) this.retryAfter.delete(id);
    for (const [id, pending] of this.pendingSettlements)
      if (ids.has(pending.routineId)) this.pendingSettlements.delete(id);
  }

  async publish(
    sourceId: string,
    raw: unknown,
    isCurrent: () => boolean = () => true,
  ): Promise<EventAdmission> {
    if (this.stopped) throw new Error("Routine service is stopped");
    const source = this.sources.get(sourceId);
    if (!source || source.status !== "listening") throw new Error("Event source is not listening");
    const release = this.eventAdmission.acquire(sourceId, this.deps.now());
    try {
      const event = parseRoutineEvent(raw);
      if (!source.events.some((item) => item.type === event.type))
        throw new Error("Event type is undeclared");
      const current = () => isCurrent() && this.sources.get(sourceId) === source && source.status === "listening";
      if (!current()) throw new Error("Event publisher is no longer active");
      const receipt = JSON.stringify([sourceId, event.id]);
      const result = await this.serializeMutation(async () => {
        if (!current()) throw new Error("Event publisher is no longer active");
        const now = this.deps.now();
        const duplicate = receiptIsLive(this.state.receipts[receipt], now);
        const next = duplicate ? undefined : structuredClone(this.state);
        let accepted = 0;
        if (next !== undefined) {
          addRoutineReceipt(next.receipts, sourceId, receipt, now);
          for (const routine of next.routines) {
            if (this.blockedPartners.has(routine.partnerId) || this.removing.has(routine.id)) continue;
            const ids = matchesRoutineEvent(routine, sourceId, event);
            if (ids.length > 0) {
              this.enqueue(next, routine, ids, { sourceId, event });
              accepted++;
            }
          }
        }
        const queue = this.scheduleEvents;
        let schedules: EventAdmission = { accepted: 0, duplicate: false };
        if (queue !== undefined) {
          schedules = await this.deps.commitEvent!(next, owner => queue.publish(sourceId, event, current, owner));
        } else if (next !== undefined) {
          await this.deps.save(next);
        }
        if (next !== undefined) {
          this.state = next;
          source.lastEventAt = this.deps.now();
          this.notifyChanged();
        }
        return { accepted: accepted + schedules.accepted, duplicate: accepted + schedules.accepted === 0 && (duplicate || schedules.duplicate) };
      });
      this.pump();
      return result;
    } finally {
      release();
    }
  }

  async runNow(partnerId: string, id: string, expectedRevision?: number, requestId?: string, assertCurrent?: () => void,
    hostBuiltin?: "nightly-learning"): Promise<void> {
    assertCurrent?.();
    await this.deps.beforeActivate?.(partnerId, id);
    await this.change((state) => {
      assertCurrent?.();
      if (this.blockedPartners.has(partnerId)) throw new Error("The partner is paused");
      const routine = state.routines.find(
        (row) => row.id === id && row.partnerId === partnerId,
      );
      if (!routine) throw new Error("Routine not found");
      if (routine.builtin !== hostBuiltin) throw new Error("Built-in observation runs only on current host events.");
      if (requestId !== undefined) {
        const previous = this.findRunOwner(requestId);
        if (previous) {
          if (previous !== id) throw new Error("The run request belongs to another routine");
          return;
        }
      }
      if (expectedRevision !== undefined && routine.revision !== expectedRevision) throw new Error("Routine changed; refresh before running");
      if (this.removing.has(id)) throw new Error("Routine is being removed");
      this.enqueue(state, routine, ["manual"], undefined, requestId);
    });
    this.pump();
  }

  async tick(): Promise<void> {
    if (this.stopped) return;
    await this.retrySettlements();
    this.pump();
    const now = this.deps.now();
    if (!Object.values(this.state.next).some((time) => time <= now)) return;
    await this.change((state) => {
      for (const routine of state.routines) {
        if (!routine.enabled || this.blockedPartners.has(routine.partnerId) || this.removing.has(routine.id)) continue;
        for (const trigger of routine.triggers) {
          const key = `${routine.id}:${trigger.id}`;
          if (state.next[key] === undefined || state.next[key] > now) continue;
          this.enqueue(state, routine, [trigger.id]);
          const next = nextRoutineTriggerAt(trigger, now);
          if (next !== undefined) state.next[key] = next;
          else delete state.next[key];
        }
      }
    });
    this.pump();
  }

  private cancelQueued(state: RoutineState, id: string): void {
    for (const run of state.runs)
      if (run.routineId === id && run.status === "queued") {
        run.status = "cancelled";
        run.finishedAt = this.deps.now();
      }
  }

  private enqueue(
    state: RoutineState,
    routine: Routine,
    triggerIds: string[],
    event?: RoutineRun["events"][number],
    requestId?: string,
  ): void {
    const pending = state.runs.find(
      (run) => run.routineId === routine.id && run.status === "queued",
    );
    if (pending && requestId === undefined) {
      if (event && pending.events.length >= 100)
        throw new Error("Routine queue is full; retry this event later");
      pending.triggerIds = [...new Set([...pending.triggerIds, ...triggerIds])];
      if (event) pending.events.push(event);
      return;
    }
    state.runs.push({
      id: requestId ?? this.deps.id(),
      routineId: routine.id,
      revision: routine.revision,
      triggerIds,
      events: event ? [event] : [],
      status: "queued",
      createdAt: this.deps.now(),
    });
  }

  private notifyChanged(): void {
    try {
      this.deps.changed();
      for (const update of this.subscriptionListeners) update();
    } catch (error) {
      this.deps.onError(error);
    }
  }

  private change<T>(mutate: (state: RoutineState) => T): Promise<T> {
    return this.serializeMutation(async () => {
      const next = structuredClone(this.state);
      const result = mutate(next);
      this.state = await this.deps.save(next) ?? next;
      this.notifyChanged();
      return result;
    });
  }

  private serializeMutation<T>(mutate: () => Promise<T>): Promise<T> {
    const operation = this.tail.then(() => {
      if (this.stopped) throw new Error("Routine service is stopped");
      return mutate();
    });
    this.tail = operation.catch(() => {});
    return operation;
  }

  private pump(): void {
    if (this.stopped) return;
    for (const pending of this.state.runs.filter(
      (run) => run.status === "queued",
    )) {
      const owner = this.state.routines.find((routine) => routine.id === pending.routineId)?.partnerId;
      if (
        (owner !== undefined && this.blockedPartners.has(owner)) ||
        this.removing.has(pending.routineId) ||
        this.active.has(pending.routineId) ||
        this.state.runs.some(
          (run) => run.routineId === pending.routineId && run.status === "running",
        ) ||
        (this.retryAfter.get(pending.routineId) ?? 0) > this.deps.now()
      )
        continue;
      const controller = new AbortController();
      this.active.set(pending.routineId, controller);
      let succeeded = false;
      const task = this.dispatch(pending.id, controller)
        .then(() => {
          succeeded = true;
        })
        .catch((error) => {
          this.retryAfter.set(pending.routineId, this.deps.now() + 30_000);
          this.deps.onError(error);
        })
        .finally(() => {
          this.active.delete(pending.routineId);
          this.activeTasks.delete(pending.routineId);
          if (succeeded) this.pump();
        });
      this.activeTasks.set(pending.routineId, task);
    }
  }

  private async retrySettlements(): Promise<void> {
    for (const [id, settlement] of this.pendingSettlements) {
      if (
        this.active.has(settlement.routineId) ||
        (this.retryAfter.get(settlement.routineId) ?? 0) > this.deps.now()
      ) continue;
      try {
        await this.change(settlement.apply);
        this.pendingSettlements.delete(id);
      } catch (error) {
        this.retryAfter.set(settlement.routineId, this.deps.now() + 30_000);
        this.deps.onError(error);
      }
    }
  }

  private async dispatch(
    id: string,
    controller: AbortController,
  ): Promise<void> {
    const claimed = await this.change((state) => {
      const run = state.runs.find((row) => row.id === id);
      if (!run || run.status !== "queued") return null;
      const routine = state.routines.find((row) => row.id === run.routineId);
      if (!routine || this.blockedPartners.has(routine.partnerId) || this.removing.has(routine.id) || controller.signal.aborted) {
        run.status = "cancelled";
        run.finishedAt = this.deps.now();
        return null;
      }
      run.status = "running";
      run.revision = routine.revision;
      return { routine: structuredClone(routine), run: structuredClone(run) };
    });
    if (!claimed || this.stopped) return;
    let result: Awaited<ReturnType<RoutineEngineDeps['execute']>> = {};
    try {
      result = await this.deps.execute(
        claimed.routine,
        claimed.run,
        controller.signal,
        () => !this.stopped && !controller.signal.aborted && this.state.routines.some(
          // A disabled routine may still be run manually. Disabling/editing an
          // existing attempt changes its revision (and disabling also aborts it).
          (routine) => routine.id === claimed.routine.id && routine.revision === claimed.routine.revision,
        ),
      );
    } catch (error) {
      result.error = "Routine execution failed. Refresh the current task and retry explicitly.";
    }
    if (this.stopped) return;
    const aborted = controller.signal.aborted;
    const finishedAt = this.deps.now();
    const settle = (state: RoutineState) => {
      const run = state.runs.find((row) => row.id === id);
      if (!run) return;
      if (result.deferred && !aborted) {
        if (
          !state.routines.some(
            (routine) =>
              routine.id === run.routineId &&
              routine.revision === claimed.routine.revision,
          )
        ) {
          run.status = "cancelled";
          run.finishedAt = finishedAt;
          return;
        }
        run.status = "queued";
        this.retryAfter.set(run.routineId, this.deps.now() + 30_000);
        return;
      }
      const completed = { ...result };
      delete completed.deferred;
      delete completed.skipped;
      delete completed.disableRoutine;
      Object.assign(run, completed, {
        status: aborted
          ? "cancelled"
          : result.error
            ? "failed"
            : result.skipped ? "skipped" : "success",
        finishedAt,
      });
      if (result.disableRoutine && !aborted && !result.error) {
        const routine = state.routines.find(row => row.id === run.routineId && row.revision === claimed.routine.revision);
        // A late result must not overwrite a newer user edit or cancel itself.
        if (routine) {
          routine.enabled = false;
          routine.revision += 1;
          routine.updatedAt = finishedAt;
          for (const key of Object.keys(state.next)) if (key.startsWith(`${routine.id}:`)) delete state.next[key];
          this.cancelQueued(state, routine.id);
        }
      }
    };
    this.pendingSettlements.set(id, { routineId: claimed.routine.id, apply: settle });
    await this.change(settle);
    this.pendingSettlements.delete(id);
  }
}
