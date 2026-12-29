import type {
  OperationalStore,
  ScheduleRuntimeOccurrenceRecord,
  SchedulerRuntimeOwnerRecord
} from "@joko/store";

import {
  SchedulerRuntimeState,
  type ScheduleFireSource,
  type ScheduleRunPhase,
  type ScheduleRuntimeExecutionMode
} from "./scheduler-runtime-state.js";

export const DEFAULT_SCHEDULE_HEARTBEAT_INTERVAL_MS = 15_000;
export const DEFAULT_SCHEDULE_HEARTBEAT_LEASE_MS = 60_000;
export const DEFAULT_SCHEDULE_RUN_STALL_MS = 60 * 60_000;
export const DEFAULT_SCHEDULE_STALL_ABORT_GRACE_MS = 60_000;

export type ScheduleOccurrenceReleaseReason = "stalled" | "stale-owner";
type OrdinaryScheduleRunPhase = Exclude<ScheduleRunPhase, "stalled" | "recovering">;

export interface ScheduleOccurrenceRecoveryOptions {
  readonly now?: () => number;
  readonly heartbeatIntervalMs?: number;
  readonly heartbeatLeaseMs?: number;
  readonly runStallMs?: number;
  readonly stallAbortGraceMs?: number;
  readonly staleAbortGraceMs?: number;
  readonly suspendGapMs?: number;
  readonly onSuspendGap?: (gapMs: number, lastPulseAt: number) => void;
  readonly onAbortStale?: (occurrence: ScheduleRuntimeOccurrenceRecord) => unknown;
  readonly onForceRelease?: (
    occurrence: ScheduleRuntimeOccurrenceRecord,
    reason: ScheduleOccurrenceReleaseReason,
    noProgressMs: number
  ) => void;
  readonly onError?: (error: unknown) => void;
  readonly canForceRelease?: (occurrence: ScheduleRuntimeOccurrenceRecord) => boolean;
}

interface OccurrenceFence {
  readonly ownerId: string;
  readonly ownerGeneration: number;
}

interface TrackedOccurrence {
  readonly runtimeOwner: Pick<SchedulerRuntimeOwnerRecord, "ownerId" | "generation">;
  occurrence: ScheduleRuntimeOccurrenceRecord;
  readonly abort: ScheduleOccurrenceBeginInput["abort"];
  readonly onFenced?: () => void;
  readonly signal?: AbortSignal;
  readonly forceReleased: Promise<void>;
  readonly resolveForceReleased: () => void;
  stall?: {
    readonly lastProgressAt: number;
    readonly abortRequestedAt: number;
    readonly previousPhase: OrdinaryScheduleRunPhase;
  };
}

interface RecoveringOccurrence {
  occurrence: ScheduleRuntimeOccurrenceRecord;
  readonly deadline: number;
}

export interface ScheduleOccurrenceBeginInput {
  readonly resumeQueued?: true;
  readonly resumeActive?: true;
  readonly scheduleId: string;
  readonly scheduleName?: string;
  readonly runId: string;
  readonly source: ScheduleFireSource;
  readonly executionMode?: ScheduleRuntimeExecutionMode;
  readonly scheduledAt: number;
  readonly phase?: ScheduleRunPhase;
  readonly reservePrecheck?: true;
  readonly signal?: AbortSignal;
  /** Losing the lease can only withdraw this process's work, not the durable Run. */
  readonly onFenced?: () => void;
  readonly abort: (assertCurrent: () => void) => unknown;
}

export type ScheduleOccurrenceRaceResult<T> =
  | { readonly forceReleased: false; readonly value: T }
  | { readonly forceReleased: true };

/**
 * Couples process-local scheduler slots to content-free durable leases.
 *
 * Every destructive recovery path first takes an atomic generation-fenced
 * claim. A heartbeat or progress update that wins that race prevents the
 * claim, so an actively progressing occurrence cannot be force-released.
 */
export class SchedulerOccurrenceRecovery {
  readonly #store: OperationalStore;
  readonly #runtime: SchedulerRuntimeState;
  readonly #now: () => number;
  readonly #heartbeatIntervalMs: number;
  readonly #heartbeatLeaseMs: number;
  readonly #runStallMs: number;
  readonly #stallAbortGraceMs: number;
  readonly #staleAbortGraceMs: number;
  readonly #suspendGapMs: number;
  readonly #onSuspendGap?: (gapMs: number, lastPulseAt: number) => void;
  readonly #onAbortStale: (occurrence: ScheduleRuntimeOccurrenceRecord) => unknown;
  readonly #onForceRelease: (
    occurrence: ScheduleRuntimeOccurrenceRecord,
    reason: ScheduleOccurrenceReleaseReason,
    noProgressMs: number
  ) => void;
  readonly #onError: (error: unknown) => void;
  readonly #canForceRelease: (occurrence: ScheduleRuntimeOccurrenceRecord) => boolean;
  readonly #tracked = new Map<string, TrackedOccurrence>();
  readonly #recovering = new Map<string, RecoveringOccurrence>();
  readonly #forceReleased = new WeakSet<AbortSignal>();
  #owner: SchedulerRuntimeOwnerRecord | undefined;
  #timer: NodeJS.Timeout | undefined;
  #pulsing = false;
  #lastPulseAt: number | undefined;

  constructor(
    store: OperationalStore,
    runtime: SchedulerRuntimeState,
    options: ScheduleOccurrenceRecoveryOptions = {}
  ) {
    this.#store = store;
    this.#runtime = runtime;
    const wallNow = options.now ?? Date.now;
    const monotonicNow = options.now === undefined ? () => Math.floor(performance.now()) : () => 0;
    let lastAt = wallNow(), lastTick = monotonicNow();
    this.#now = () => {
      const tick = monotonicNow();
      lastAt = Math.max(wallNow(), lastAt + tick - lastTick);
      lastTick = tick;
      return lastAt;
    };
    this.#heartbeatIntervalMs = positiveDuration(
      options.heartbeatIntervalMs ?? DEFAULT_SCHEDULE_HEARTBEAT_INTERVAL_MS,
      "Schedule heartbeat interval"
    );
    this.#heartbeatLeaseMs = positiveDuration(
      options.heartbeatLeaseMs ?? DEFAULT_SCHEDULE_HEARTBEAT_LEASE_MS,
      "Schedule heartbeat lease"
    );
    if (this.#heartbeatLeaseMs <= this.#heartbeatIntervalMs) {
      throw new Error("Schedule heartbeat lease must exceed its touch interval.");
    }
    this.#runStallMs = positiveDuration(
      options.runStallMs ?? DEFAULT_SCHEDULE_RUN_STALL_MS,
      "Schedule stall threshold"
    );
    this.#stallAbortGraceMs = positiveDuration(
      options.stallAbortGraceMs ?? DEFAULT_SCHEDULE_STALL_ABORT_GRACE_MS,
      "Schedule stall abort grace"
    );
    this.#staleAbortGraceMs = positiveDuration(
      options.staleAbortGraceMs ?? this.#stallAbortGraceMs,
      "Schedule stale-owner abort grace"
    );
    this.#suspendGapMs = nonNegativeDuration(options.suspendGapMs ?? 30_000, "Schedule suspension gap");
    this.#onSuspendGap = options.onSuspendGap;
    this.#onAbortStale = options.onAbortStale ?? (() => undefined);
    this.#onForceRelease = options.onForceRelease ?? (() => undefined);
    this.#onError = options.onError ?? (() => undefined);
    this.#canForceRelease = options.canForceRelease ?? (() => true);
  }

  start(): void {
    if (this.#timer !== undefined) return;
    this.#ensureOwner();
    this.pulse();
    this.#timer = setInterval(() => this.pulse(), this.#heartbeatIntervalMs);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** Direct ticks may precede the first claim. Never claim or adopt an owner just to check it. */
  isSuperseded(): boolean {
    const owner = this.#owner;
    if (owner === undefined) return false;
    const current = this.#store.getSchedulerRuntimeOwner();
    return current?.ownerId !== owner.ownerId || current.generation !== owner.generation;
  }

  begin(input: ScheduleOccurrenceBeginInput): void {
    const owner = this.#ensureOwner();
    const now = this.#now();
    const occurrence = this.#store.beginScheduleRuntimeOccurrence({
      runId: input.runId,
      scheduleId: input.scheduleId,
      source: input.source,
      ...(input.executionMode === undefined ? {} : { executionMode: input.executionMode }),
      // The hook holds the same durable claim throughout precheck and promotion.
      phase: input.phase === "precheck" ? "claiming" : input.phase ?? "loading",
      ...(input.resumeQueued === undefined ? {} : { resumeQueued: input.resumeQueued }),
      ...(input.resumeActive === undefined ? {} : { resumeActive: input.resumeActive }),
      ownerId: owner.ownerId,
      ownerGeneration: owner.generation,
      scheduledAt: input.scheduledAt,
      startedAt: now,
      leaseExpiresAt: now + this.#heartbeatLeaseMs
    });
    let resolveForceReleased!: () => void;
    const forceReleased = new Promise<void>((resolve) => {
      resolveForceReleased = resolve;
    });
    try {
      this.#runtime.begin({
        scheduleId: input.scheduleId,
        ...(input.scheduleName === undefined ? {} : { scheduleName: input.scheduleName }),
        runId: input.runId,
        source: input.source,
        ...(input.executionMode === undefined ? {} : { executionMode: input.executionMode }),
        scheduledAt: input.scheduledAt,
        startedAt: occurrence.startedAt,
        lastProgressAt: occurrence.lastProgressAt,
        phase: input.phase ?? "loading",
        ...(input.reservePrecheck ? { reservePrecheck: true } : {})
      });
    } catch (error) {
      this.#store.releaseScheduleRuntimeOccurrence(fenceInput(occurrence));
      throw error;
    }
    this.#tracked.set(input.runId, {
      runtimeOwner: owner,
      occurrence,
      abort: input.abort,
      ...(input.onFenced === undefined ? {} : { onFenced: input.onFenced }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      forceReleased,
      resolveForceReleased
    });
  }

  /** A bound restore may outlive either durable lease before the next heartbeat. */
  assertRestoreOccurrenceCurrent(runId: string, signal: AbortSignal): void {
    const tracked = this.#tracked.get(runId);
    if (!tracked || tracked.signal !== signal || signal.aborted || this.wasForceReleased(signal)
      || !this.#ownsOccurrence(tracked, current => current.phase === "claiming" || current.phase === "running" || current.phase === "queued")) {
      throw new Error("The bound task restore lost its original Schedule occurrence authority.");
    }
  }

  #ownsOccurrence(tracked: TrackedOccurrence, accepts: (current: ScheduleRuntimeOccurrenceRecord) => boolean): boolean {
    const original = tracked.occurrence;
    if (this.#tracked.get(original.runId) !== tracked) return false;
    return this.#store.readConsistent(store => {
      const owner = store.getSchedulerRuntimeOwner();
      const current = store.findScheduleRuntimeOccurrence(original.runId);
      const now = this.#now();
      // Renewals change revisions and expiry times, not these two independent fences.
      return owner?.ownerId === tracked.runtimeOwner.ownerId && owner.generation === tracked.runtimeOwner.generation
        && owner.leaseExpiresAt > now && current !== undefined && current.leaseExpiresAt > now
        && sameFence(current, original) && current.scheduleId === original.scheduleId
        && current.source === original.source && current.scheduledAt === original.scheduledAt && accepts(current);
    });
  }

  transition(
    runId: string,
    phase: OrdinaryScheduleRunPhase,
    patch: { readonly scheduleName?: string; readonly executionMode?: ScheduleRuntimeExecutionMode } = {}
  ): boolean {
    const tracked = this.#tracked.get(runId);
    if (tracked === undefined) return false;
    const now = this.#now();
    const occurrence = this.#store.touchScheduleRuntimeOccurrence({
      ...fenceInput(tracked.occurrence),
      heartbeatAt: now,
      leaseExpiresAt: now + this.#heartbeatLeaseMs,
      progressAt: now,
      phase: phase === "precheck" ? "claiming" : phase,
      ...(patch.executionMode === undefined ? {} : { executionMode: patch.executionMode })
    });
    if (occurrence === undefined) {
      this.#fenceTracked(tracked);
      return false;
    }
    tracked.occurrence = occurrence;
    tracked.stall = undefined;
    this.#runtime.transition(runId, phase, { ...patch, progressAt: occurrence.lastProgressAt });
    return true;
  }

  progress(runId: string): boolean {
    const tracked = this.#tracked.get(runId);
    if (tracked === undefined) return false;
    const now = this.#now();
    const resumedPhase = tracked.stall?.previousPhase;
    const occurrence = this.#store.touchScheduleRuntimeOccurrence({
      ...fenceInput(tracked.occurrence),
      heartbeatAt: now,
      leaseExpiresAt: now + this.#heartbeatLeaseMs,
      progressAt: now,
      ...(resumedPhase === undefined ? {} : { phase: resumedPhase === "precheck" ? "claiming" : resumedPhase })
    });
    if (occurrence === undefined) {
      this.#fenceTracked(tracked);
      return false;
    }
    tracked.occurrence = occurrence;
    tracked.stall = undefined;
    if (resumedPhase === undefined) this.#runtime.progress(runId, occurrence.lastProgressAt);
    else this.#runtime.transition(runId, resumedPhase, { progressAt: occurrence.lastProgressAt });
    return true;
  }

  /** Commit the timed retry and retire its lease together so that stale-owner
   * recovery cannot interrupt a one-shot whose retry has already been saved. */
  defer(runId: string, persistRetry?: () => void): boolean {
    const tracked = this.#tracked.get(runId);
    if (tracked === undefined) return false;
    const release = () => this.#store.releaseScheduleRuntimeOccurrence(fenceInput(tracked.occurrence));
    const released = persistRetry === undefined ? release() : this.#store.transaction(() => {
      if (!release()) return false;
      persistRetry();
      return true;
    });
    if (!released) {
      this.#fenceTracked(tracked);
      return false;
    }
    this.#tracked.delete(runId);
    this.#runtime.finish(runId);
    return true;
  }

  finish(runId: string): boolean {
    const recovering = this.#recovering.get(runId);
    if (recovering !== undefined) {
      this.#recovering.delete(runId);
      const released = this.#store.releaseScheduleRuntimeOccurrence(fenceInput(recovering.occurrence));
      this.#runtime.finish(runId);
      return released;
    }
    const tracked = this.#tracked.get(runId);
    if (tracked === undefined) {
      this.#runtime.finish(runId);
      return false;
    }
    this.#tracked.delete(runId);
    const released = this.#store.releaseScheduleRuntimeOccurrence(fenceInput(tracked.occurrence));
    this.#runtime.finish(runId);
    return released;
  }

  async race<T>(runId: string, work: Promise<T>): Promise<ScheduleOccurrenceRaceResult<T>> {
    const tracked = this.#tracked.get(runId);
    if (tracked === undefined) return { forceReleased: false, value: await work };
    const forced = Symbol("schedule-force-release");
    const result = await Promise.race<T | typeof forced>([
      work,
      tracked.forceReleased.then(() => forced)
    ]);
    return result === forced ? { forceReleased: true } : { forceReleased: false, value: result };
  }

  wasForceReleased(signal: AbortSignal): boolean {
    return this.#forceReleased.has(signal);
  }

  pulse(): void {
    if (this.#pulsing) return;
    this.#pulsing = true;
    try {
      const owner = this.#ensureOwner();
      const now = this.#now();
      if (!this.#store.touchSchedulerRuntimeOwner({
        ownerId: owner.ownerId,
        generation: owner.generation,
        heartbeatAt: now,
        leaseExpiresAt: now + this.#heartbeatLeaseMs
      }) || this.isSuperseded()) {
        this.#fenceAllTracked();
        return;
      }
      this.#absorbSuspendGap(now);
      for (const tracked of [...this.#tracked.values()]) this.#pulseTracked(tracked, now);
      for (const recovery of [...this.#recovering.values()]) {
        const touched = this.#store.touchScheduleRuntimeOccurrence({
          ...fenceInput(recovery.occurrence),
          heartbeatAt: now,
          leaseExpiresAt: now + this.#heartbeatLeaseMs
        });
        if (touched === undefined) {
          this.#recovering.delete(recovery.occurrence.runId);
          this.#runtime.finish(recovery.occurrence.runId);
          continue;
        }
        recovery.occurrence = touched;
        if (now >= recovery.deadline) this.#finalizeRecovered(recovery.occurrence.runId);
      }
      this.#claimStale(now);
    } catch (error) {
      this.#report(error);
    } finally {
      this.#pulsing = false;
    }
  }

  #pulseTracked(tracked: TrackedOccurrence, now: number): void {
    const run = this.#runtime.find(tracked.occurrence.runId);
    if (run === undefined) return;
    if (tracked.stall !== undefined && run.lastProgressAt > tracked.stall.lastProgressAt) {
      this.transition(run.runId, tracked.stall.previousPhase, {
        ...(run.scheduleName === undefined ? {} : { scheduleName: run.scheduleName }),
        ...(run.executionMode === undefined ? {} : { executionMode: run.executionMode })
      });
      return;
    }
    const touched = this.#store.touchScheduleRuntimeOccurrence({
      ...fenceInput(tracked.occurrence),
      heartbeatAt: now,
      leaseExpiresAt: now + this.#heartbeatLeaseMs,
      ...(run.lastProgressAt > tracked.occurrence.lastProgressAt ? { progressAt: run.lastProgressAt } : {})
    });
    if (touched === undefined) {
      this.#fenceTracked(tracked);
      return;
    }
    tracked.occurrence = touched;
    if (tracked.stall !== undefined) {
      if (now - tracked.stall.abortRequestedAt >= this.#stallAbortGraceMs) {
        this.#forceReleaseTracked(tracked, now);
      }
      return;
    }
    if (
      run.executionMode === "script" ||
      run.phase === "queued" ||
      run.phase === "cancelling" ||
      run.phase === "finalizing" ||
      run.phase === "stalled" ||
      run.phase === "recovering" ||
      now - run.lastProgressAt < this.#runStallMs
    ) return;
    const stalled = this.#store.markScheduleRuntimeOccurrenceStalled({
      ...fenceInput(tracked.occurrence),
      expectedLastProgressAt: tracked.occurrence.lastProgressAt,
      stalledAt: now,
      leaseExpiresAt: now + this.#heartbeatLeaseMs
    });
    if (stalled === undefined) return;
    tracked.occurrence = stalled;
    tracked.stall = {
      lastProgressAt: stalled.lastProgressAt,
      abortRequestedAt: now,
      previousPhase: run.phase
    };
    this.#runtime.transition(run.runId, "stalled", { markProgress: false });
    const assertCurrent = () => {
      if (!this.#ownsOccurrence(tracked, current => current.phase === "stalled" && current.lastProgressAt === stalled.lastProgressAt)) {
        throw new Error("The Schedule lost its original stall authority.");
      }
    };
    try {
      assertCurrent();
      const result = tracked.abort(assertCurrent);
      if (isPromiseLike(result)) void Promise.resolve(result).catch((error) => this.#report(error));
    } catch (error) {
      this.#report(error);
    }
  }

  #forceReleaseTracked(tracked: TrackedOccurrence, now: number): void {
    if (!this.#canForceRelease(tracked.occurrence)) return;
    const stall = tracked.stall;
    if (stall === undefined) return;
    const owner = this.#owner;
    if (owner === undefined) return;
    const claimed = this.#store.claimStalledScheduleRuntimeOccurrence({
      runId: tracked.occurrence.runId,
      expectedOwnerId: tracked.occurrence.ownerId,
      expectedOwnerGeneration: tracked.occurrence.ownerGeneration,
      expectedLastProgressAt: stall.lastProgressAt,
      recoveryOwnerId: owner.ownerId,
      recoveryGenerationFloor: owner.generation,
      claimedAt: now,
      leaseExpiresAt: now + this.#heartbeatLeaseMs
    });
    if (claimed === undefined) {
      const current = this.#store.findScheduleRuntimeOccurrence(tracked.occurrence.runId);
      if (current === undefined || !sameFence(current, tracked.occurrence)) this.#fenceTracked(tracked);
      return;
    }
    tracked.occurrence = claimed;
    this.#runtime.transition(claimed.runId, "recovering", { markProgress: false });
    this.#tracked.delete(claimed.runId);
    if (tracked.signal) this.#forceReleased.add(tracked.signal);
    try {
      this.#onForceRelease(claimed, "stalled", Math.max(0, now - claimed.lastProgressAt));
    } catch (error) {
      this.#report(error);
    } finally {
      this.#store.releaseScheduleRuntimeOccurrence(fenceInput(claimed));
      this.#runtime.finish(claimed.runId);
      tracked.resolveForceReleased();
    }
  }

  #claimStale(now: number): void {
    const owner = this.#owner;
    if (owner === undefined) return;
    const claimed = this.#store.claimStaleScheduleRuntimeOccurrences({
      recoveryOwnerId: owner.ownerId,
      recoveryGenerationFloor: owner.generation,
      claimedAt: now,
      leaseExpiresAt: now + this.#heartbeatLeaseMs,
      limit: 100
    });
    for (const occurrence of claimed) {
      if (this.#recovering.has(occurrence.runId)) continue;
      this.#runtime.begin({
        scheduleId: occurrence.scheduleId,
        runId: occurrence.runId,
        source: occurrence.source,
        ...(occurrence.executionMode === undefined ? {} : { executionMode: occurrence.executionMode }),
        scheduledAt: occurrence.scheduledAt,
        startedAt: occurrence.startedAt,
        lastProgressAt: occurrence.lastProgressAt,
        phase: "recovering"
      });
      this.#recovering.set(occurrence.runId, {
        occurrence,
        deadline: now + this.#staleAbortGraceMs
      });
      try {
        const result = this.#onAbortStale(occurrence);
        if (isPromiseLike(result)) {
          void Promise.resolve(result).then(
            () => this.#finalizeRecovered(occurrence.runId),
            (error) => {
              this.#report(error);
              this.#finalizeRecovered(occurrence.runId);
            }
          );
        } else {
          this.#finalizeRecovered(occurrence.runId);
        }
      } catch (error) {
        this.#report(error);
        this.#finalizeRecovered(occurrence.runId);
      }
    }
  }

  #finalizeRecovered(runId: string): void {
    const recovery = this.#recovering.get(runId);
    if (recovery === undefined) return;
    if (!this.#canForceRelease(recovery.occurrence)) return;
    this.#recovering.delete(runId);
    const now = this.#now();
    try {
      this.#onForceRelease(
        recovery.occurrence,
        "stale-owner",
        Math.max(0, now - recovery.occurrence.lastProgressAt)
      );
    } catch (error) {
      this.#report(error);
    } finally {
      this.#store.releaseScheduleRuntimeOccurrence(fenceInput(recovery.occurrence));
      this.#runtime.finish(runId);
    }
  }

  #ensureOwner(): SchedulerRuntimeOwnerRecord {
    if (this.#owner !== undefined) return this.#owner;
    const now = this.#now();
    this.#owner = this.#store.claimSchedulerRuntimeOwner({
      ownerId: this.#runtime.instanceId(),
      startedAt: now,
      leaseExpiresAt: now + this.#heartbeatLeaseMs
    });
    this.#lastPulseAt = now;
    return this.#owner;
  }

  #absorbSuspendGap(now: number): void {
    const lastPulseAt = this.#lastPulseAt;
    this.#lastPulseAt = now;
    if (lastPulseAt === undefined || this.#suspendGapMs === 0) return;
    const gapMs = now - lastPulseAt - this.#heartbeatIntervalMs;
    if (gapMs <= this.#suspendGapMs) return;
    this.#onSuspendGap?.(gapMs, lastPulseAt);
    const shiftFor = (run: ScheduleRuntimeOccurrenceRecord) => Math.min(gapMs,
      Math.max(0, now - Math.max(run.startedAt, run.lastProgressAt, run.stallDetectedAt ?? 0, run.abortRequestedAt ?? 0)));
    for (const tracked of [...this.#tracked.values()]) {
      const shift = shiftFor(tracked.occurrence);
      if (shift === 0) continue;
      const shifted = this.#store.shiftScheduleRuntimeOccurrenceClock({
        ...fenceInput(tracked.occurrence),
        gapMs: shift,
        heartbeatAt: now,
        leaseExpiresAt: now + this.#heartbeatLeaseMs
      });
      if (shifted === undefined) {
        this.#fenceTracked(tracked);
        continue;
      }
      tracked.occurrence = shifted;
      this.#runtime.absorbClockGap(shifted.runId, shift);
      if (tracked.stall !== undefined) {
        tracked.stall = {
          lastProgressAt: tracked.stall.lastProgressAt + shift,
          abortRequestedAt: tracked.stall.abortRequestedAt + shift,
          previousPhase: tracked.stall.previousPhase
        };
      }
    }
    for (const [runId, recovery] of [...this.#recovering]) {
      const shift = shiftFor(recovery.occurrence);
      if (shift === 0) continue;
      const shifted = this.#store.shiftScheduleRuntimeOccurrenceClock({
        ...fenceInput(recovery.occurrence),
        gapMs: shift,
        heartbeatAt: now,
        leaseExpiresAt: now + this.#heartbeatLeaseMs
      });
      if (shifted === undefined) {
        this.#recovering.delete(runId);
        this.#runtime.finish(runId);
        continue;
      }
      this.#runtime.absorbClockGap(runId, shift);
      this.#recovering.set(runId, {
        occurrence: shifted,
        deadline: recovery.deadline + shift
      });
    }
  }

  #fenceTracked(tracked: TrackedOccurrence): void {
    const runId = tracked.occurrence.runId;
    if (!this.#tracked.delete(runId)) return;
    if (tracked.signal) this.#forceReleased.add(tracked.signal);
    try {
      tracked.onFenced?.();
    } catch (error) {
      this.#report(error);
    }
    this.#runtime.finish(runId);
    tracked.resolveForceReleased();
  }

  #fenceAllTracked(): void {
    for (const tracked of [...this.#tracked.values()]) this.#fenceTracked(tracked);
  }

  #report(error: unknown): void {
    try {
      this.#onError(error);
    } catch {
      // Diagnostics cannot change the recovery fence.
    }
  }
}

function fenceInput(occurrence: ScheduleRuntimeOccurrenceRecord): {
  readonly runId: string;
  readonly ownerId: string;
  readonly ownerGeneration: number;
} {
  return {
    runId: occurrence.runId,
    ownerId: occurrence.ownerId,
    ownerGeneration: occurrence.ownerGeneration
  };
}

function sameFence(left: OccurrenceFence, right: OccurrenceFence): boolean {
  return left.ownerId === right.ownerId && left.ownerGeneration === right.ownerGeneration;
}

function positiveDuration(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${label} must be a positive integer.`);
  return value;
}

function nonNegativeDuration(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} must be a non-negative integer.`);
  return value;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return value !== null && (typeof value === "object" || typeof value === "function") &&
    typeof (value as { readonly then?: unknown }).then === "function";
}
