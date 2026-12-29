import { createHash, randomUUID } from "node:crypto";

import type { CodeHostProvider, CodeHostSessionAuthorizationPort } from "@joko/code-host";
import { manualScheduleDispatchOperationId, scheduleRunIdFromDigest, timedPullRequestCheck } from "@joko/contracts";
import { JokoError, redactSecrets, type NativeSubscriptionAuthority, type PermissionMode, type SessionDescriptor } from "@joko/core";
import type {
  OperationalStore,
  ScheduleDeletionCleanupRecord,
  ScheduleRecord,
  ScheduleRuntimeOccurrenceRecord,
  UpsertScheduleInput
} from "@joko/store";

import { isProjectScheduleTargetTrusted, projectScheduleTrustFailure } from "./project-automation-config.js";
import { createSchedulerWakeGate, type ReadHostWake } from "./sleep-aware.js";
import type { ScheduleResultDelivery } from "./schedule-result-delivery.js";
import {
  boundOneShotScheduleProvider,
  scheduleExtensionSnapshot,
  scheduleNativeSubscriptionKey,
  scheduleWorktreeConfiguration,
  withScheduleExtensionSnapshot,
  type ScheduleExtensionSnapshot,
  type ScheduleWorktreeConfiguration
} from "./schedule-extensions.js";
import { validateScheduleHookScriptBinding } from "./schedule-hook-script-installer.js";
import { SchedulePluginEventQueue, schedulePluginEventContext, type SchedulePluginBatch, type SchedulePluginDispatchResult } from "./schedule-plugin-event-queue.js";
import {
  SchedulePullRequestAuthorization,
  SchedulePullRequestWatcher,
  type SchedulePullRequestWakeup,
  type TimedPullRequestCheck
} from "./schedule-pull-request-watcher.js";
import {
  durableSchedulePreRunHookResult,
  executeSchedulePreRunHook,
  isIndependentPullRequestGate,
  PRECHECK_HISTORY_LIMIT,
  withSchedulePrecheckContext,
  schedulePreRunFailureSummary,
  schedulePreRunSkipSummary,
  withScheduleHookPluginIssue,
  type ScheduleHookResources,
  type SchedulePreRunHookInput,
  type SchedulePreRunHookResult
} from "./schedule-pre-run-hook.js";
import { HostScheduleScriptCapabilityBroker } from "./schedule-script-capability-broker.js";
import {
  executeScheduleScript,
  type QuietScriptRestore,
  type ScheduleScriptCapabilityBroker,
  type ScheduleScriptExecutionResult,
  type ScheduleScriptInput
} from "./schedule-script-runner.js";
import { nextOccurrence, repeatedWallTime, type ScheduleTiming } from "./scheduler.js";
import {
  SchedulerOccurrenceRecovery,
  type ScheduleOccurrenceReleaseReason
} from "./scheduler-occurrence-recovery.js";
import {
  SchedulerRuntimeState,
  type ScheduleCapacityDeferral,
  type SchedulerRuntimeSnapshot,
  type SchedulerWaitingSchedule
} from "./scheduler-runtime-state.js";
import type { SessionHost } from "./session-host.js";
import { canRecheckUnsentCatalog, UnsentScheduleCatalogTimeout, type CheckScheduledEngine } from "./schedule-engine-catalog.js";

export interface ScheduleCoordinatorOptions {
  readonly resultDelivery?: ScheduleResultDelivery;
  readonly tickMs?: number;
  readonly misfireGraceMs?: number;
  readonly now?: () => number;
  readonly isPairedPiBackend?: (backendId: string) => boolean;
  readonly checkScheduledEngine?: CheckScheduledEngine;
  /** Content-free transition hook for destructive-action quiet-period fencing. */
  readonly onActivityTransition?: () => void;
  readonly executePreRunHook?: (input: SchedulePreRunHookInput) => Promise<SchedulePreRunHookResult>;
  readonly validatePreRunHookBinding?: typeof validateScheduleHookScriptBinding;
  readonly hookResources?: ScheduleHookResources;
  readonly executeScript?: (input: ScheduleScriptInput) => Promise<ScheduleScriptExecutionResult>;
  readonly scriptBroker?: ScheduleScriptCapabilityBroker;
  readonly scriptUsage?: import("./schedule-script-usage.js").ScheduleScriptUsage;
  readonly scriptGithub?: import("./schedule-script-github.js").ScheduleScriptGithub;
  readonly scriptMessaging?: import("./schedule-script-capability-broker.js").ScheduleScriptMessaging;
  readonly scriptSettings?: import("./schedule-script-settings.js").ScheduleScriptSettings;
  readonly scriptDevices?: import("./schedule-script-device.js").ScheduleScriptDevices;
  readonly scriptJira?: import("./schedule-script-jira.js").ScheduleScriptJira;
  readonly maxConcurrentRuns?: number | (() => number);
  readonly maxConcurrentPrechecks?: number;
  readonly schedulerInstanceId?: string;
  readonly processId?: number;
  readonly onRuntimeStateChange?: (snapshot: SchedulerRuntimeSnapshot) => void;
  readonly onConcurrencyGateHolding?: (diagnostic: ScheduleConcurrencyGateDiagnostic) => void;
  readonly heartbeatIntervalMs?: number;
  readonly heartbeatLeaseMs?: number;
  readonly runStallMs?: number;
  readonly stallAbortGraceMs?: number;
  readonly staleAbortGraceMs?: number;
  readonly suspendGapMs?: number;
  readonly readHostWake?: ReadHostWake;
  readonly onSuspendGap?: (gapMs: number, lastPulseAt: number) => void;
  readonly observeSleepDecision?: import("./sleep-aware.js").ObserveSleepDecision;
  readonly pullRequestProviders?: (authority: CodeHostSessionAuthorizationPort) => readonly CodeHostProvider[];
  readonly onPullRequestObserved?: (observation: {
    readonly reference: import("@joko/code-host").CodeHostPullRequestReference;
    readonly previousState?: import("@joko/code-host").CodeHostPullRequestState;
    readonly state: import("@joko/code-host").CodeHostPullRequestState;
  }) => void;
}

export interface ScheduleDispatchResult {
  readonly runId: string;
  readonly sessionId?: string;
  readonly status: "queued" | "success" | "skipped" | "failed" | "aborted";
}

type LinkedScheduleOccurrence = { readonly runId: string; readonly sessionId?: string };

type ScheduleOccurrenceResult = ScheduleDispatchResult | ScheduleCapacityDeferral;

interface ScheduleOccurrenceOptions {
  readonly scheduledAt?: number;
  readonly operationId?: string;
  readonly preserveNextRun?: boolean;
  readonly ignoreMisfire?: boolean;
  readonly sleepCatchUp?: boolean;
  readonly source?: "automatic" | "run-now";
  readonly canDispatch?: () => boolean;
  readonly pullRequestUrl?: string;
  readonly mergeRequest?: SchedulePullRequestWakeup["mergeRequest"];
  readonly pluginBatch?: SchedulePluginBatch;
}

export interface ScheduleConcurrencyGateDiagnostic {
  readonly schedulerInstanceId: string;
  readonly processId?: number;
  readonly inFlight: number;
  readonly slotsInUse: number;
  readonly maxConcurrentRuns: number;
  readonly prechecksInUse: number;
  readonly maxConcurrentPrechecks: number;
  readonly inFlightRuns: readonly {
    readonly runId: string;
    readonly scheduleId: string;
    readonly scheduleName?: string;
    readonly phase: string;
    readonly durationMs: number;
  }[];
  readonly gatedSchedules: readonly {
    readonly scheduleId: string;
    readonly scheduleName: string;
    readonly waitingMs: number;
    readonly waitingForPrecheck?: boolean;
  }[];
  readonly suppressedCount?: number;
}

export const SCHEDULE_GATE_LOG_THROTTLE_MS = 30_000;
export const SCHEDULE_GATE_LOG_HEARTBEAT_MS = 5 * 60_000;

const SCHEDULE_BUSY_WAIT_MS = 30 * 60_000;
const SCHEDULE_PROMOTION_RETRY_MS = 15_000;

/** Durable peer caller for SessionHost. The deterministic operation ID is the distributed claim. */
export class ScheduleCoordinator {
  readonly #store: OperationalStore;
  readonly #host: SessionHost;
  readonly #wake: ReturnType<typeof createSchedulerWakeGate>;
  readonly #tickMs: number;
  readonly #misfireGraceMs: number;
  readonly #now: () => number;
  readonly #observeSleepDecision?: import("./sleep-aware.js").ObserveSleepDecision;
  readonly #isPairedPiBackend: (backendId: string) => boolean;
  readonly #checkScheduledEngine: CheckScheduledEngine | undefined;
  readonly #onActivityTransition: () => void;
  readonly #executePreRunHook: (input: SchedulePreRunHookInput) => Promise<SchedulePreRunHookResult>;
  readonly #validatePreRunHookBinding: typeof validateScheduleHookScriptBinding;
  readonly #hookResources: ScheduleHookResources | undefined;
  readonly #executeScript: (input: ScheduleScriptInput) => Promise<ScheduleScriptExecutionResult>;
  readonly #scriptBroker: ScheduleScriptCapabilityBroker;
  readonly #runtime: SchedulerRuntimeState;
  readonly #onConcurrencyGateHolding: ((diagnostic: ScheduleConcurrencyGateDiagnostic) => void) | undefined;
  readonly #recovery: SchedulerOccurrenceRecovery;
  readonly #pullRequests: SchedulePullRequestWatcher | undefined;
  readonly pluginEvents: SchedulePluginEventQueue;
  readonly resultDelivery: ScheduleResultDelivery | undefined;
  retryPendingScheduleDeletion?: (operationId: string) => void;
  readonly #activeOccurrences = new Map<string, Map<AbortController, string>>();
  readonly #inFlightPreRunDegraded = new Map<string, true | Set<string>>();
  readonly #deletionFences = new Map<string, string>();
  readonly #deletionCreationReceipts = new Map<string, {
    readonly operationId: string;
    readonly originalRevision: bigint;
    readonly deletionRevision: bigint;
    readonly manifestRevision: bigint;
  }>();
  readonly #scheduleIdleWaiters = new Map<string, Set<() => void>>();
  readonly #admittedRuns = new Set<string>();
  #unsubscribeRuns: (() => void) | undefined;
  #releaseDispatchGate: (() => void) | undefined;
  #timer: NodeJS.Timeout | undefined;
  #ticking = false;
  #inFlightDispatches = 0;
  #lastGateLogAt: number | null = null;
  #lastGateLogSignature: string | null = null;
  #gateLogSuppressedCount = 0;
  #lastGateLogSuppressedAt: number | null = null;

  constructor(store: OperationalStore, host: SessionHost, options: ScheduleCoordinatorOptions = {}) {
    this.#store = store;
    this.#host = host;
    this.resultDelivery = options.resultDelivery;
    this.#wake = createSchedulerWakeGate(options.readHostWake ?? (() => undefined));
    this.#tickMs = options.tickMs ?? 1_000;
    this.#misfireGraceMs = options.misfireGraceMs ?? 5 * 60_000;
    this.#now = options.now ?? Date.now;
    this.#observeSleepDecision = options.observeSleepDecision;
    this.#isPairedPiBackend = options.isPairedPiBackend ?? (() => false);
    this.#checkScheduledEngine = options.checkScheduledEngine;
    this.#onActivityTransition = options.onActivityTransition ?? (() => undefined);
    this.#executePreRunHook = options.executePreRunHook ?? executeSchedulePreRunHook;
    this.#validatePreRunHookBinding = options.validatePreRunHookBinding ?? validateScheduleHookScriptBinding;
    this.#hookResources = options.hookResources;
    this.#executeScript = options.executeScript ?? executeScheduleScript;
    this.#scriptBroker = options.scriptBroker ?? new HostScheduleScriptCapabilityBroker(
      store,
      host,
      options.scriptUsage,
      options.scriptGithub,
      options.scriptMessaging,
      options.scriptSettings,
      options.scriptJira,
      options.scriptDevices
    );
    this.#onConcurrencyGateHolding = options.onConcurrencyGateHolding;
    this.#runtime = new SchedulerRuntimeState({
      ...(options.maxConcurrentRuns === undefined ? {} : { maxConcurrentRuns: options.maxConcurrentRuns }),
      ...(options.maxConcurrentPrechecks === undefined ? {} : { maxConcurrentPrechecks: options.maxConcurrentPrechecks }),
      ...(options.schedulerInstanceId === undefined ? {} : { instanceId: options.schedulerInstanceId }),
      ...(options.processId === undefined ? {} : { processId: options.processId }),
      now: this.#now,
      ...(options.onRuntimeStateChange === undefined ? {} : { onChange: options.onRuntimeStateChange })
    });
    this.#recovery = new SchedulerOccurrenceRecovery(store, this.#runtime, {
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.heartbeatIntervalMs === undefined ? {} : { heartbeatIntervalMs: options.heartbeatIntervalMs }),
      ...(options.heartbeatLeaseMs === undefined ? {} : { heartbeatLeaseMs: options.heartbeatLeaseMs }),
      ...(options.runStallMs === undefined ? {} : { runStallMs: options.runStallMs }),
      ...(options.stallAbortGraceMs === undefined ? {} : { stallAbortGraceMs: options.stallAbortGraceMs }),
      ...(options.staleAbortGraceMs === undefined ? {} : { staleAbortGraceMs: options.staleAbortGraceMs }),
      ...(options.suspendGapMs === undefined ? {} : { suspendGapMs: options.suspendGapMs }),
      ...(options.onSuspendGap === undefined ? {} : { onSuspendGap: options.onSuspendGap }),
      onAbortStale: (occurrence) => this.abortStaleOccurrence(occurrence),
      onForceRelease: (occurrence, reason, noProgressMs) => {
        this.recordForceReleasedOccurrence(occurrence, reason, noProgressMs);
      },
      onError: () => this.recordRecoveryFailure(),
      canForceRelease: (occurrence) => {
        const run = this.#store.findRun(occurrence.runId)?.descriptor;
        if (run === undefined || !activeScheduleRunState(run.state)) return true;
        const item = this.#store.findQueueItemByRunId(run.sessionId, run.id);
        return run.state === "queued" && item?.state === "accepted" && item.backendInstanceGeneration === undefined;
      }
    });
    this.pluginEvents = new SchedulePluginEventQueue(store, this.#now, (schedule, batch, current) => this.dispatchPluginBatch(schedule, batch, current), () => {
      const owner = store.getSchedulerRuntimeOwner();
      return this.#timer !== undefined && owner?.ownerId === this.#runtime.instanceId() && owner.leaseExpiresAt > this.#now();
    });
    if (options.pullRequestProviders !== undefined) {
      const authority = new SchedulePullRequestAuthorization(store, host, this.#now);
      const providers = options.pullRequestProviders(authority);
      if (providers.length > 0) this.#pullRequests = new SchedulePullRequestWatcher({
        store, authority, providers, now: this.#now,
        ownsScheduler: () => {
          if (this.#timer === undefined) return false;
          const owner = store.getSchedulerRuntimeOwner();
          return owner?.ownerId === this.#runtime.instanceId() && owner.leaseExpiresAt > this.#now();
        },
        endMergedFollow: (schedule, rule, mergedAt) => {
          if (this.isScheduleDeletionFenced(schedule.id) || this.#activeOccurrences.get(schedule.id)?.size
            || store.listScheduleRuntimeOccurrences({ scheduleId: schedule.id, limit: 1 }).length) return;
          const now = this.#now();
          const extension = scheduleExtensionSnapshot(schedule.executionSnapshot);
          store.upsertSchedule({
            ...copyScheduleForCoordinator(schedule, { enabled: false, expectedRevision: schedule.revision, now }),
            executionSnapshot: withScheduleExtensionSnapshot(schedule.executionSnapshot, { ...extension, expireAt: now })
          }, {
            kind: "pr_follow_ended", mergedAt, pullRequestUrl: rule.url,
            runId: scheduledRunId(JSON.stringify(["pr-follow-ended", schedule.id, schedule.createdAt, rule.url, mergedAt, String(schedule.revision)]))
          });
        },
        onDegraded: (urls) => {
          this.rearmDeferredPullRequestSchedules(urls);
        },
        ...(options.onPullRequestObserved === undefined ? {} : { onPullRequestObserved: options.onPullRequestObserved }),
        dispatch: (schedule, wakeup, isCurrent) => this.dispatchPullRequestWakeup(schedule, wakeup, isCurrent)
      });
    }
    this.connectRunLifecycle();
    this.observeAdmittedRuns();
  }

  start(): void {
    if (this.#timer !== undefined) return;
    if (!this.#recovery.isSuperseded()) {
      this.#store.reconcileConsumedOneShotSchedules();
      this.connectRunLifecycle();
      this.observeAdmittedRuns();
    }
    this.#recovery.start();
    // A failed owner pulse retires local slots, not the successor's queued work.
    if (this.#recovery.isSuperseded()) {
      this.#recovery.stop();
      return;
    }
    this.pluginEvents.start();
    this.reconcileInterruptedScripts();
    void this.#host.reconcileScheduledWorktrees?.();
    this.#timer = setInterval(() => void this.tick(), this.#tickMs);
    this.#timer.unref();
    void this.tick();
  }

  stop(): void {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
    this.#pullRequests?.stop();
    this.pluginEvents.stop();
    this.#recovery.stop();
    this.#unsubscribeRuns?.();
    this.#unsubscribeRuns = undefined;
    this.#releaseDispatchGate?.();
    this.#releaseDispatchGate = undefined;
    this.#deletionCreationReceipts.clear();
    for (const controllers of this.#activeOccurrences.values()) {
      for (const controller of controllers.keys()) controller.abort();
    }
    this.#runtime.clear();
    this.#admittedRuns.clear();
    this.#resetGateLogState({ resetThrottle: true });
  }

  private connectRunLifecycle(): void {
    this.#releaseDispatchGate ??= this.#host.setScheduleDispatchGate?.({
      acquire: (runId) => this.acquireRunSlot(runId),
      release: (runId) => { this.#recovery.transition(runId, "queued"); }
    });
    this.#unsubscribeRuns ??= this.#store.subscribe((event) => {
      if (event.runId === undefined || !this.#admittedRuns.has(event.runId)) return;
      const run = this.#store.findRun(event.runId)?.descriptor;
      if (run === undefined || !activeScheduleRunState(run.state)) {
        this.#admittedRuns.delete(event.runId);
        this.#recovery.finish(event.runId);
        queueMicrotask(() => { try { this.wakeQueuedRuns(); } catch { this.recordRecoveryFailure(); } });
      } else if (run.state !== "queued") this.#recovery.progress(event.runId);
    });
  }

  private observeAdmittedRuns(): void {
    for (const schedule of this.#store.listSchedules()) {
      for (const history of listAllScheduleRuns(this.#store, schedule.id)) {
        if (this.#runtime.has(history.runId)) continue;
        const run = this.#store.findRun(history.runId)?.descriptor;
        if (run === undefined || !activeScheduleRunState(run.state)) continue;
        const item = this.#store.findQueueItemByRunId(run.sessionId, run.id);
        const queued = run.state === "queued" && item?.state === "accepted" && item.backendInstanceGeneration === undefined;
        const prior = this.#store.findScheduleRuntimeOccurrence(run.id);
        this.#recovery.begin({
          scheduleId: schedule.id, scheduleName: schedule.name, runId: run.id,
          source: prior?.source ?? "automatic", executionMode: "agent", scheduledAt: history.firedAt,
          phase: queued ? "queued" : "running", ...(queued ? { resumeQueued: true } : { resumeActive: true }),
          onFenced: () => { this.#admittedRuns.delete(run.id); },
          abort: assertCurrent => this.abortOccurrence(schedule.id, history, assertCurrent)
        });
        this.#admittedRuns.add(run.id);
      }
    }
  }

  private wakeQueuedRuns(): void {
    if (this.#unsubscribeRuns === undefined || this.#wake(this.#now()) === "held") return;
    for (const run of this.#store.listQueuedScheduleRuns()) {
      if (this.#recovery.isSuperseded()) return;
      if (run.sessionId !== undefined) this.#host.requestQueueDrain(run.sessionId);
    }
  }

  private expireQueuedRun(runId: string): boolean {
    const history = this.#store.findScheduleRunByRunId(runId);
    if (history?.sessionId === undefined || history.status !== "queued") return false;
    const item = this.#store.findQueueItemByRunId(history.sessionId, runId);
    if (item?.state !== "accepted" || this.#now() - item.createdAt < SCHEDULE_BUSY_WAIT_MS) return false;
    const expired = this.#store.transaction((store) => {
      // A successor can adopt this Run between the queue scan and this write.
      if (this.#recovery.isSuperseded()) return false;
      store.cancelQueueItem({ queueItemId: item.id, traceId: `schedule:${runId}:busy-expired`, at: this.#now() });
      if (item.attemptId !== undefined) store.finishAttempt(item.attemptId, undefined, this.#now());
      store.recordScheduleRun(history.scheduleId, runId, "skipped", {
        reason: "task remained busy beyond the Schedule queue grace period"
      }, history.firedAt);
      return true;
    });
    if (expired) void this.#host.reconcileScheduledWorktrees();
    return expired;
  }

  private acquireRunSlot(runId: string): boolean {
    if (this.expireQueuedRun(runId) || this.#recovery.isSuperseded()) return false;
    const history = this.#store.findScheduleRunByRunId(runId);
    if (history === undefined) return true;
    const current = this.#runtime.find(runId);
    if (current?.phase === "running") return true;
    const source = current?.source ?? this.#store.findScheduleRuntimeOccurrence(runId)?.source ?? "automatic";
    if (source !== "run-now" && !this.#runtime.hasCapacity()) return false;
    if (current === undefined) {
      const schedule = this.#store.findSchedule(history.scheduleId);
      if (schedule === undefined) return true;
      this.#recovery.begin({
        scheduleId: schedule.id, scheduleName: schedule.name, runId,
        source, executionMode: "agent", scheduledAt: history.firedAt,
        phase: "queued", resumeQueued: true,
        onFenced: () => { this.#admittedRuns.delete(runId); },
        abort: assertCurrent => this.abortOccurrence(schedule.id, history, assertCurrent)
      });
      this.#admittedRuns.add(runId);
    }
    return this.#recovery.transition(runId, "running");
  }

  /** Pause/delete control path. Pre-run and script processes are interrupted
   * immediately; already-admitted product Runs are aborted through SessionHost. */
  async abortSchedule(
    scheduleId: string,
    linkedOccurrences: readonly LinkedScheduleOccurrence[] = listAllScheduleRuns(this.#store, scheduleId),
    invokingRunId?: string
  ): Promise<void> {
    for (const [controller, runId] of this.#activeOccurrences.get(scheduleId) ?? []) {
      if (runId !== invokingRunId) controller.abort();
    }
    const errors: unknown[] = [];
    for (const occurrence of linkedOccurrences) {
      if (occurrence.runId === invokingRunId) continue;
      try { await this.abortAdmittedOccurrence(scheduleId, occurrence); }
      catch (error) { errors.push(error); }
    }
    if (errors.length) throw errors[0];
  }

  private async abortOccurrence(scheduleId: string, occurrence: LinkedScheduleOccurrence, assertCurrent?: () => void): Promise<void> {
    for (const [controller, runId] of this.#activeOccurrences.get(scheduleId) ?? []) {
      if (runId === occurrence.runId) controller.abort();
    }
    await this.abortAdmittedOccurrence(scheduleId, occurrence, assertCurrent);
  }

  private async abortAdmittedOccurrence(scheduleId: string, occurrence: LinkedScheduleOccurrence, assertCurrent?: () => void): Promise<void> {
    if (occurrence.sessionId === undefined) return;
    const run = this.#store.findRun(occurrence.runId);
    if (run === undefined || run.descriptor.sessionId !== occurrence.sessionId || !activeScheduleRunState(run.descriptor.state)) return;
    const queueItem = this.#store.findQueueItemByRunId(occurrence.sessionId, occurrence.runId);
    if (queueItem?.state === "accepted") {
      const cancel = () => this.#store.cancelQueueItem({ queueItemId: queueItem.id, traceId: `schedule:${scheduleId}:cancelled` });
      if (assertCurrent === undefined) cancel();
      else this.#store.transaction(() => { assertCurrent(); cancel(); });
      void this.#host.reconcileScheduledWorktrees();
    } else {
      try {
        if (assertCurrent === undefined) await this.#host.abort(occurrence.sessionId, occurrence.runId);
        else await this.#host.abort(occurrence.sessionId, occurrence.runId, assertCurrent);
      } catch (error) {
        const current = this.#store.findRun(occurrence.runId)?.descriptor;
        if (current && activeScheduleRunState(current.state)) throw error;
      }
    }
  }

  /** Capture only this process's in-flight creation authority around the
   * synchronous durable deletion transaction. It cannot recover an unknown
   * native creation after restart. */
  prepareScheduleDeletion(
    input: Parameters<OperationalStore["prepareScheduleDeletionCleanup"]>[0]
  ): ScheduleDeletionCleanupRecord {
    const owner = this.#deletionFences.get(input.scheduleId);
    if (owner !== undefined && owner !== input.operationId) throw new Error("Another Schedule deletion is already in progress.");
    const existing = this.#store.findScheduleDeletionCleanup(input.operationId);
    if (existing !== undefined) return this.#store.prepareScheduleDeletionCleanup(input);
    const original = this.#store.getSchedule(input.scheduleId);
    const manifest = this.#store.prepareScheduleDeletionCleanup(input);
    if (manifest.state === "pending" && manifest.disposition === "keep") {
      this.#deletionCreationReceipts.set(input.scheduleId, {
        operationId: manifest.operationId,
        originalRevision: original.revision,
        deletionRevision: this.#store.getSchedule(input.scheduleId).revision,
        manifestRevision: manifest.revision
      });
    }
    return manifest;
  }

  /** Fence new dispatch synchronously, cancel current occurrences, and wait
   * through the pre-Session resolution window before deletion can snapshot. */
  async beginScheduleDeletion(
    scheduleId: string,
    ownerId: string,
    linkedOccurrences: readonly { readonly runId: string; readonly sessionId?: string }[] =
      listAllScheduleRuns(this.#store, scheduleId),
    invokingRunId?: string
  ): Promise<readonly string[]> {
    const currentOwner = this.#deletionFences.get(scheduleId);
    if (currentOwner !== undefined && currentOwner !== ownerId) {
      throw new Error("Another Schedule deletion is already in progress.");
    }
    const occurrenceRunIds = this.#store.listScheduleRuntimeOccurrences({ scheduleId, limit: 10_000 })
      .map((occurrence) => occurrence.runId);
    const receipt = this.#deletionCreationReceipts.get(scheduleId);
    this.#deletionFences.set(scheduleId, ownerId);
    try {
      await this.abortSchedule(scheduleId, linkedOccurrences, invokingRunId);
      await this.waitForScheduleIdle(scheduleId, invokingRunId);
      if (linkedOccurrences.some(occurrence => {
        const run = this.#store.findRun(occurrence.runId)?.descriptor;
        return occurrence.runId !== invokingRunId && (this.#scriptBroker.hasActiveCalls?.(occurrence.runId)
          || run && run.sessionId === occurrence.sessionId && activeScheduleRunState(run.state));
      })) throw new Error("An admitted Schedule run has yet to confirm cancellation.");
      return occurrenceRunIds;
    } finally {
      if (receipt?.operationId === ownerId && this.#deletionCreationReceipts.get(scheduleId) === receipt) {
        this.#deletionCreationReceipts.delete(scheduleId);
      }
    }
  }

  /** Only used when deletion failed before any durable manifest was written. */
  releaseScheduleDeletion(scheduleId: string, ownerId: string): void {
    if (this.#deletionFences.get(scheduleId) === ownerId) this.#deletionFences.delete(scheduleId);
    if (this.#deletionCreationReceipts.get(scheduleId)?.operationId === ownerId) this.#deletionCreationReceipts.delete(scheduleId);
  }

  isScheduleDeletionFenced(scheduleId: string): boolean {
    return this.#deletionFences.has(scheduleId) || this.#store.findPendingScheduleDeletionCleanupForSchedule(scheduleId) !== undefined;
  }

  /** Includes the pre-Session/pre-Run window once an occurrence starts resolving. */
  hasInFlightActivity(): boolean {
    // `#ticking` also covers the ordinary empty due-schedule scan. Counting it
    // would make an otherwise idle Orchestrator report a short false-positive busy
    // window every tick. `dispatchOccurrence()` increments synchronously
    // before its first await, so this counter still closes the entire real
    // occurrence window, including session resolution before a Run exists.
    return this.#inFlightDispatches > 0;
  }

  runtimeSnapshot(): SchedulerRuntimeSnapshot {
    return this.#runtime.snapshot();
  }

  pullRequestFollowAvailable(): boolean {
    return this.#pullRequests !== undefined;
  }

  canFollowPullRequestInTask(sessionId: string): boolean {
    const session = this.#store.findSession(sessionId);
    return this.pullRequestFollowAvailable() && session !== undefined && this.#host.canFollowPullRequestInTask(session, "schedule");
  }

  /**
   * Immediately pulls back PR-associated recurring schedules whose next check was
   * deferred by a pre-run NEXT_CHECK_AT hint when their PR listener degrades.
   * Also marks in-flight pre-run hooks so a stale backoff hint cannot re-defer them.
   */
  rearmDeferredPullRequestSchedules(urls?: readonly string[]): number {
    if (this.#timer === undefined || this.#recovery.isSuperseded()) return 0;
    const now = this.#now();
    const owner = this.#store.getSchedulerRuntimeOwner();
    if (owner?.ownerId !== this.#runtime.instanceId() || owner.leaseExpiresAt <= now) return 0;
    const filter = urls && urls.length > 0 ? new Set(urls.map((url) => url.toLowerCase())) : null;
    for (const [runId, degraded] of this.#inFlightPreRunDegraded.entries()) {
      if (filter === null) {
        this.#inFlightPreRunDegraded.set(runId, true);
      } else if (degraded !== true) {
        for (const url of filter) degraded.add(url);
      }
    }
    let rearmed = 0;
    for (const schedule of this.#store.listSchedules({ enabledOnly: true })) {
      if ((schedule.kind !== "interval" && schedule.kind !== "cron") || schedule.nextRunAt === undefined) continue;
      if (this.isScheduleDeletionFenced(schedule.id)) continue;
      const extension = occurrenceExtension(schedule);
      const prUrl = extension?.followPullRequest?.url.toLowerCase();
      if (prUrl === undefined || (filter !== null && !filter.has(prUrl))) continue;
      const normalNextAt = nextScheduleOccurrenceOrUndefined(schedule, now);
      if (normalNextAt === undefined) continue;
      const intervalMs = schedule.kind === "interval" ? Number(schedule.expression) : 0;
      const backlogPhaseAllowanceMs = Number.isFinite(intervalMs) && intervalMs > 0 ? Math.floor(intervalMs / 2) : 0;
      if (schedule.nextRunAt <= normalNextAt + Math.max(60_000, backlogPhaseAllowanceMs)) continue;
      try {
        const current = this.#store.findSchedule(schedule.id);
        if (!current?.enabled || current.revision !== schedule.revision || current.nextRunAt === undefined) continue;
        if (current.nextRunAt <= normalNextAt + Math.max(60_000, backlogPhaseAllowanceMs)) continue;
        this.#store.upsertSchedule(copyScheduleForCoordinator(current, {
          enabled: true,
          nextRunAt: normalNextAt,
          expectedRevision: current.revision,
          now
        }));
        rearmed += 1;
      } catch {
        // An intervening user edit, pause, or deletion owns the newer revision.
      }
    }
    return rearmed;
  }

  async tick(): Promise<void> {
    if (this.#ticking || this.#recovery.isSuperseded() || this.#wake(this.#now()) === "held") return;
    this.#ticking = true;
    const dispatches: Promise<void>[] = [];
    try {
      for (const run of this.#store.listQueuedScheduleRuns()) this.expireQueuedRun(run.runId);
      this.wakeQueuedRuns();
      if (this.#recovery.isSuperseded()) return;
      void this.#host.reconcileScheduledWorktrees?.();
      const dueAt = this.#now(), dueSchedules: ScheduleRecord[] = [];
      this.expireSchedulesAt(dueAt);
      // Capture every page before dispatch can advance or disable a due row.
      // Active occurrences can occupy the first page while later rows need slots.
      for (let offset = 0; ; offset += 100) {
        const page = this.#store.listDueSchedules(dueAt, 100, offset);
        dueSchedules.push(...page);
        if (page.length < 100) break;
      }
      if (dueSchedules.length > 0) {
        this.#observeSleepDecision?.("would-hold", { dueCount: dueSchedules.length });
      }
      const waiting: SchedulerWaitingSchedule[] = [];
      const timedPullRequests = new Map<string, TimedPullRequestCheck>();
      for (const schedule of dueSchedules) {
        // Loading, hooks and scripts retain their own occurrence until they
        // settle. A later scan must still admit unrelated due Schedules.
        if ((this.#activeOccurrences.get(schedule.id)?.size ?? 0) > 0) continue;
        const recovery = this.#wake(dueAt, schedule.nextRunAt);
        if (recovery === "held") continue;
        const sleepCatchUp = recovery === "catch-up";
        const extension = occurrenceExtension(schedule);
        if (extension?.followPullRequest) {
          // Join the authorized watcher sweep before consuming the timer. A
          // merge can end this follow instead of starting another hook or run.
          timedPullRequests.set(schedule.id, {
            revision: schedule.revision,
            fire: check => this.fireTimedPullRequest(schedule, extension, dueAt, check, sleepCatchUp)
          });
          continue;
        }
        const dispatch = this.startAutomaticOccurrence(schedule, { source: "automatic", sleepCatchUp }, extension);
        if (dispatch === undefined) {
          waiting.push({
            scheduleId: schedule.id,
            scheduleName: schedule.name,
            waitingSince: schedule.nextRunAt ?? this.#now(),
            ...(extension?.preRunHook === undefined ? {} : { waitingForPrecheck: true })
          });
          continue;
        }
        dispatches.push(dispatch
          .then(() => undefined)
          .catch((error: unknown) => this.recordFailure(schedule, error)));
      }
      this.#runtime.syncWaiting(waiting);
      if (waiting.length > 0) this.#logConcurrencyGateHolding(waiting);
      else this.#resetGateLogState();
      if (this.#pullRequests) {
        const sweep = this.#pullRequests.tick(timedPullRequests);
        if (timedPullRequests.size) dispatches.push(sweep);
        else void sweep.catch(() => undefined);
      }
      this.pluginEvents.tick();
      this.resultDelivery?.drain();
    } finally {
      this.#ticking = false;
    }
    // Await this scan's work for callers without holding the scan gate for an
    // entire script or pre-run hook. Per-occurrence ownership prevents replay.
    await Promise.all(dispatches);
  }

  async runNow(scheduleId: string, operationId: string = randomUUID()): Promise<void> {
    await this.runNowWithResult(scheduleId, operationId);
  }

  #resetGateLogState(options?: { readonly resetThrottle?: boolean }): void {
    this.#lastGateLogSignature = null;
    this.#gateLogSuppressedCount = 0;
    this.#lastGateLogSuppressedAt = null;
    if (options?.resetThrottle) this.#lastGateLogAt = null;
  }

  #buildGateLogSignature(
    snapshot: SchedulerRuntimeSnapshot,
    waiting: readonly SchedulerWaitingSchedule[]
  ): string {
    const inFlight = snapshot.inFlightRuns
      .map((run) => [run.runId, run.phase] as const)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    const gated = waiting.map((schedule) => [schedule.scheduleId, !!schedule.waitingForPrecheck] as const)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return JSON.stringify([inFlight, gated]);
  }

  #logConcurrencyGateHolding(
    waiting: readonly SchedulerWaitingSchedule[]
  ): void {
    if (this.#onConcurrencyGateHolding === undefined) return;
    const now = this.#now();
    const clockSteppedBack = this.#lastGateLogAt !== null && now < this.#lastGateLogAt;
    const elapsedMs = this.#lastGateLogAt === null || clockSteppedBack
      ? Number.POSITIVE_INFINITY
      : now - this.#lastGateLogAt;
    if (elapsedMs < SCHEDULE_GATE_LOG_THROTTLE_MS) return;

    const snapshot = this.#runtime.snapshot();
    const signature = this.#buildGateLogSignature(snapshot, waiting);
    const unchanged = !clockSteppedBack && this.#lastGateLogSignature === signature;
    if (unchanged && elapsedMs < SCHEDULE_GATE_LOG_HEARTBEAT_MS) {
      if (this.#lastGateLogSuppressedAt !== null && now < this.#lastGateLogSuppressedAt) {
        this.#lastGateLogSuppressedAt = now;
      } else if (
        this.#lastGateLogSuppressedAt === null
        || now - this.#lastGateLogSuppressedAt >= SCHEDULE_GATE_LOG_THROTTLE_MS
      ) {
        this.#gateLogSuppressedCount += 1;
        this.#lastGateLogSuppressedAt = now;
      }
      return;
    }

    const suppressedCount = this.#gateLogSuppressedCount;
    this.#lastGateLogAt = now;
    this.#lastGateLogSignature = signature;
    this.#gateLogSuppressedCount = 0;
    this.#lastGateLogSuppressedAt = now;
    this.#onConcurrencyGateHolding({
      schedulerInstanceId: snapshot.schedulerInstanceId,
      ...(snapshot.processId === undefined ? {} : { processId: snapshot.processId }),
      inFlight: snapshot.inFlight,
      slotsInUse: snapshot.slotsInUse,
      maxConcurrentRuns: snapshot.maxConcurrentRuns,
      prechecksInUse: snapshot.prechecksInUse,
      maxConcurrentPrechecks: snapshot.maxConcurrentPrechecks,
      inFlightRuns: snapshot.inFlightRuns.map((run) => ({
        runId: run.runId,
        scheduleId: run.scheduleId,
        ...(run.scheduleName === undefined ? {} : { scheduleName: run.scheduleName }),
        phase: run.phase,
        durationMs: Math.max(0, now - run.startedAt)
      })),
      gatedSchedules: waiting.map((schedule) => ({
        scheduleId: schedule.scheduleId,
        scheduleName: schedule.scheduleName,
        waitingMs: Math.max(0, now - schedule.waitingSince),
        ...(schedule.waitingForPrecheck ? { waitingForPrecheck: true } : {})
      })),
      ...(suppressedCount > 0 ? { suppressedCount } : {})
    });
  }

  async runNowWithResult(
    scheduleId: string,
    operationId: string = randomUUID(),
    canDispatch?: () => boolean
  ): Promise<ScheduleDispatchResult> {
    const schedule = this.#store.getSchedule(scheduleId);
    return this.dispatchOccurrence(schedule, {
      scheduledAt: this.#now(),
      operationId: manualScheduleDispatchOperationId(operationId),
      preserveNextRun: true,
      ignoreMisfire: true,
      source: "run-now",
      ...(canDispatch === undefined ? {} : { canDispatch })
    }, occurrenceExtension(schedule));
  }

  private async dispatchPluginBatch(schedule: ScheduleRecord, batch: SchedulePluginBatch, current: () => boolean): Promise<SchedulePluginDispatchResult> {
    const runId = scheduledRunId(batch.operationId);
    const recorded = () => {
      const history = this.#store.findScheduleRunByRunId(runId);
      return history?.scheduleId === schedule.id && history.status !== "preflight_passed";
    };
    if (recorded()) return true;
    if (!current() || this.#activeOccurrences.has(schedule.id) || this.isScheduleDeletionFenced(schedule.id)) return false;
    if (schedule.sessionId && !this.pullRequestTaskIdle(schedule.sessionId)) return false;
    try {
      const result = await this.startAutomaticOccurrence(schedule, { scheduledAt: batch.firstAt, operationId: batch.operationId, preserveNextRun: true,
        ignoreMisfire: true, pluginBatch: batch, canDispatch: current });
      if (result === undefined) return false;
      if ("retryAt" in result) return result;
    } catch (error) {
      if (recorded()) return true;
      const creation = this.#store.findOperation(`${batch.operationId}-session`);
      if (!current() || creation?.kind !== "create_scheduled_session" || creation.status !== "failed") throw error;
      if (isRecord(creation.error) && creation.error.stateMayHaveChanged === false && creation.error.retryable === true
        && (batch.creationRetries ?? 0) < 2) return "retry_creation";
      this.recordPreSessionOutcome({ schedule, operationId: batch.operationId, runId, scheduledAt: batch.firstAt, status: "failed",
        detail: { reason: "The task for these plugin events could not be created.", costAttribution: "zero" } });
    }
    return recorded();
  }

  private async fireTimedPullRequest(schedule: ScheduleRecord, extension: ScheduleExtensionSnapshot, dueAt: number,
    check: Parameters<TimedPullRequestCheck["fire"]>[0], sleepCatchUp: boolean): Promise<ScheduleRecord | undefined> {
    if (this.isScheduleDeletionFenced(schedule.id) || this.#activeOccurrences.get(schedule.id)?.size) return;
    const rule = timedPullRequestCheck(extension);
    if (!rule) {
      if (!this.pullRequestTaskIdle(schedule.sessionId) && !this.independentWorkerGate(schedule, extension)) return;
      const dispatch = this.startAutomaticOccurrence(schedule, { source: "automatic", sleepCatchUp }, extension);
      await dispatch?.catch((error: unknown) => this.recordFailure(schedule, error));
      return;
    }
    const nextRunAt = nextScheduleOccurrenceOrUndefined(schedule, dueAt);
    return this.#store.upsertSchedule(copyScheduleForCoordinator(schedule, {
      enabled: nextRunAt !== undefined, ...(nextRunAt === undefined ? {} : { nextRunAt }), expectedRevision: schedule.revision, now: dueAt
    }), {
      kind: "pr_status_only",
      check,
      hookSkipped: extension.preRunHook !== undefined,
      runId: scheduledRunId(`pr-status-${occurrenceOperationId(schedule.id, schedule.nextRunAt ?? dueAt)}`),
      pullRequestUrl: rule.url
    });
  }

  private async dispatchPullRequestWakeup(
    schedule: ScheduleRecord,
    wakeup: SchedulePullRequestWakeup,
    isCurrent: () => boolean
  ): Promise<boolean | ScheduleCapacityDeferral> {
    if (!isCurrent() || (this.#activeOccurrences.get(schedule.id)?.size ?? 0) > 0 ||
      this.isScheduleDeletionFenced(schedule.id) || (!this.pullRequestTaskIdle(schedule.sessionId)
        && !this.independentWorkerGate(schedule, occurrenceExtension(schedule)))) return false;
    const runId = scheduledRunId(wakeup.operationId);
    const recorded = () => {
      const run = this.#store.findScheduleRunByRunId(runId);
      return run?.scheduleId === schedule.id && run.status !== "preflight_passed";
    };
    if (recorded()) return true;
    const result = await this.startAutomaticOccurrence(schedule, {
      scheduledAt: wakeup.observedAt,
      operationId: wakeup.operationId,
      preserveNextRun: true,
      ignoreMisfire: true,
      pullRequestUrl: wakeup.url,
      mergeRequest: wakeup.mergeRequest,
      canDispatch: isCurrent
    });
    if (result === undefined) return false;
    return "retryAt" in result ? result : recorded();
  }

  private independentWorkerGate(schedule: ScheduleRecord, extension: ScheduleExtensionSnapshot | undefined): boolean {
    const sessionId = schedule.sessionId;
    const hook = extension?.preRunHook;
    return !!sessionId && schedule.sessionMode === "bound" && extension?.executionMode === "agent"
      && !!extension.followPullRequest && hook?.filePath === ""
      && !!this.#store.findCollaborationWorkerBySession(sessionId)
      && !this.#store.findPendingSessionLifecycleCleanup(sessionId) && !this.#store.findPendingScheduleDeletionCleanupForSession(sessionId)
      && this.canFollowPullRequestInTask(sessionId)
      && isIndependentPullRequestGate(hook.command, extension.followPullRequest.url);
  }

  private pullRequestTaskIdle(sessionId: string | undefined): boolean {
    if (sessionId === undefined || this.#store.findPendingSessionLifecycleCleanup(sessionId) !== undefined ||
      this.#store.findPendingScheduleDeletionCleanupForSession(sessionId) !== undefined) return false;
    try {
      this.#host.assertSessionLifecycleIdle(sessionId);
      return true;
    } catch { return false; }
  }

  private startAutomaticOccurrence(
    schedule: ScheduleRecord,
    options: ScheduleOccurrenceOptions & { readonly source?: "automatic" },
    extension = occurrenceExtension(schedule)
  ): Promise<ScheduleOccurrenceResult> | undefined {
    if (!this.#runtime.hasCapacity(extension?.preRunHook === undefined ? "execution" : "precheck")) return undefined;
    return this.dispatchOccurrence(schedule, options, extension);
  }

  private dispatchOccurrence(
    schedule: ScheduleRecord,
    options: ScheduleOccurrenceOptions & { readonly source: "run-now" },
    extension: ScheduleExtensionSnapshot | undefined
  ): Promise<ScheduleDispatchResult>;
  private dispatchOccurrence(
    schedule: ScheduleRecord,
    options: ScheduleOccurrenceOptions,
    extension: ScheduleExtensionSnapshot | undefined
  ): Promise<ScheduleOccurrenceResult>;
  private async dispatchOccurrence(
    schedule: ScheduleRecord,
    options: ScheduleOccurrenceOptions,
    extension: ScheduleExtensionSnapshot | undefined
  ): Promise<ScheduleOccurrenceResult> {
    if (this.isScheduleDeletionFenced(schedule.id)) {
      throw new Error("Schedule deletion is in progress.");
    }
    const scheduledAt = options.scheduledAt ?? schedule.nextRunAt ?? this.#now();
    if (options.source === "automatic" && schedule.kind === "cron") {
      const repeated = repeatedWallTime(scheduledAt, schedule.timezone);
      if (repeated?.later === scheduledAt) {
        // A schedule can still have an occurrence from before the later-instant
        // rule. Its exact automatic Run already consumed this wall-clock slot.
        const earlierRunId = scheduledRunId(occurrenceOperationId(schedule.id, repeated.earlier));
        const earlier = this.#store.findScheduleRunByRunId(earlierRunId);
        if (earlier?.scheduleId === schedule.id && earlier.firedAt === repeated.earlier) {
          const nextRunAt = nextScheduleOccurrence(schedule, scheduledAt);
          this.#store.upsertSchedule(copyScheduleForCoordinator(schedule, {
            enabled: nextRunAt !== undefined && schedule.enabled,
            ...(nextRunAt === undefined ? {} : { nextRunAt }),
            expectedRevision: schedule.revision,
            now: this.#now()
          }));
          return { runId: earlierRunId, status: "skipped" };
        }
      }
    }
    const operationId = options.operationId ?? occurrenceOperationId(schedule.id, scheduledAt);
    const runtimeRunId = scheduledRunId(operationId);
    if (this.#admittedRuns.has(runtimeRunId)) {
      const history = this.#store.findScheduleRunByRunId(runtimeRunId);
      return { runId: runtimeRunId, ...(history?.sessionId === undefined ? {} : { sessionId: history.sessionId }), status: "queued" };
    }
    const controller = new AbortController();
    this.#recovery.begin({
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      runId: runtimeRunId,
      source: options.source ?? "automatic",
      ...(extension === undefined ? {} : { executionMode: extension.executionMode }),
      scheduledAt,
      phase: "loading",
      ...(extension?.preRunHook === undefined ? {} : { reservePrecheck: true }),
      signal: controller.signal,
      onFenced: () => {
        this.#admittedRuns.delete(runtimeRunId);
        controller.abort();
      },
      abort: assertCurrent => {
        controller.abort();
        const history = this.#store.findScheduleRunByRunId(runtimeRunId);
        if (history !== undefined) return this.abortAdmittedOccurrence(schedule.id, history, assertCurrent);
      }
    });
    let controllers = this.#activeOccurrences.get(schedule.id);
    if (controllers === undefined) {
      controllers = new Map();
      this.#activeOccurrences.set(schedule.id, controllers);
    }
    controllers.set(controller, runtimeRunId);
    this.#inFlightDispatches += 1;
    this.#notifyActivityTransition();
    try {
      const work = this.dispatchOccurrenceTracked(schedule, {
        ...options,
        scheduledAt,
        operationId
      }, controller.signal, extension);
      const result = await this.#recovery.race(runtimeRunId, work);
      return result.forceReleased
        ? { runId: runtimeRunId, status: "failed" }
        : result.value;
    } finally {
      try {
        if (!this.#admittedRuns.has(runtimeRunId)) this.#recovery.transition(runtimeRunId, "finalizing");
      } catch {
        // A generation-fenced recovery already owns terminal persistence.
      }
      controllers.delete(controller);
      if (controllers.size === 0) this.#activeOccurrences.delete(schedule.id);
      for (const checkIdle of this.#scheduleIdleWaiters.get(schedule.id) ?? []) checkIdle();
      this.#inFlightDispatches -= 1;
      this.#notifyActivityTransition();
      try {
        if (!this.#admittedRuns.has(runtimeRunId)) this.#recovery.finish(runtimeRunId);
      } catch {
        // A newer owner can fence this late settle after restart recovery.
        this.#runtime.finish(runtimeRunId);
      }
      void this.#host.reconcileScheduledWorktrees?.();
    }
  }

  private waitForScheduleIdle(scheduleId: string, exceptRunId?: string): Promise<void> {
    const idle = () => !Array.from(this.#activeOccurrences.get(scheduleId)?.values() ?? []).some(id => id !== exceptRunId);
    if (idle()) return Promise.resolve();
    return new Promise((resolveIdle) => {
      const waiters = this.#scheduleIdleWaiters.get(scheduleId) ?? new Set<() => void>();
      this.#scheduleIdleWaiters.set(scheduleId, waiters);
      const checkIdle = () => {
        if (!idle()) return;
        waiters.delete(checkIdle);
        if (waiters.size === 0) this.#scheduleIdleWaiters.delete(scheduleId);
        resolveIdle();
      };
      waiters.add(checkIdle);
    });
  }

  #notifyActivityTransition(): void {
    try {
      this.#onActivityTransition();
    } catch {
      // Observability must not change durable schedule dispatch semantics.
    }
  }

  private async dispatchOccurrenceTracked(
    schedule: ScheduleRecord,
    options: ScheduleOccurrenceOptions,
    signal: AbortSignal,
    extension: ScheduleExtensionSnapshot | undefined
  ): Promise<ScheduleOccurrenceResult> {
    const scheduledAt = options.scheduledAt ?? schedule.nextRunAt ?? this.#now();
    const operationId = options.operationId ?? occurrenceOperationId(schedule.id, scheduledAt);
    const now = this.#now();
    const runId = scheduledRunId(operationId);
    const quietArchiveSince = this.#store.readRevision();
    const admitDelivery = extension?.executionMode === "agent" ? this.resultDelivery?.capture(schedule, runId) : undefined;
    this.#recovery.transition(runId, "claiming");
    const misfired = options.ignoreMisfire !== true && now - scheduledAt > this.#misfireGraceMs;
    let worktree: ScheduleWorktreeConfiguration | undefined;
    try {
      worktree = scheduleWorktreeConfiguration(schedule.executionSnapshot);
    } catch { /* Persist the invalid configuration through the occurrence outcome below. */ }
    if (extension === undefined || worktree === undefined) {
      const invalidNextRunAt = options.preserveNextRun === true
        ? schedule.nextRunAt
        : nextScheduleOccurrenceOrUndefined(schedule, misfired ? now : scheduledAt);
      this.recordPreSessionOutcome({
        schedule,
        operationId,
        runId,
        scheduledAt,
        ...(invalidNextRunAt === undefined ? {} : { nextRunAt: invalidNextRunAt }),
        status: "failed",
        detail: { reason: "Schedule extensions are invalid." }
      });
      return { runId, status: "failed" };
    }
    if (worktree.useWorktree && (
      extension.executionMode !== "agent" || schedule.sessionMode !== "fresh" || schedule.sessionId !== undefined
    )) {
      const incompatibleNextRunAt = options.preserveNextRun === true
        ? schedule.nextRunAt
        : nextScheduleOccurrenceOrUndefined(schedule, misfired ? now : scheduledAt);
      this.recordPreSessionOutcome({
        schedule,
        operationId,
        runId,
        scheduledAt,
        ...(incompatibleNextRunAt === undefined ? {} : { nextRunAt: incompatibleNextRunAt }),
        status: "failed",
        detail: { reason: "Isolated workspace Schedules require agent execution with a fresh task for every run." }
      });
      return { runId, status: "failed" };
    }
    if (worktree.useWorktree && this.#store.getTarget(schedule.targetId).descriptor.managed) {
      const incompatibleNextRunAt = options.preserveNextRun === true
        ? schedule.nextRunAt
        : nextScheduleOccurrenceOrUndefined(schedule, misfired ? now : scheduledAt);
      this.recordPreSessionOutcome({
        schedule,
        operationId,
        runId,
        scheduledAt,
        ...(incompatibleNextRunAt === undefined ? {} : { nextRunAt: incompatibleNextRunAt }),
        status: "failed",
        detail: { reason: "Isolated workspace Schedules require a user project Target." }
      });
      return { runId, status: "failed" };
    }
    if (extension.expireAt !== undefined && now >= extension.expireAt) {
      this.expireSchedule(schedule, now);
      throw new Error("Schedule has expired and cannot be triggered.");
    }
    const nextRunAt = options.preserveNextRun === true
      ? schedule.nextRunAt
      : nextScheduleOccurrence(schedule, misfired ? now : scheduledAt);
    if (misfired && schedule.misfirePolicy === "skip") {
      this.recordPreSessionOutcome({
        schedule,
        operationId,
        runId,
        scheduledAt,
        ...(nextRunAt === undefined ? {} : { nextRunAt }),
        status: "skipped",
        detail: { reason: "misfire grace elapsed; misfire policy is skip" }
      });
      return { runId, status: "skipped" };
    }

    const projectIsTrusted = () => isProjectScheduleTargetTrusted(this.#store, schedule.executionSnapshot, schedule.targetId);
    const projectTrustFailed = (): ScheduleDispatchResult => {
      this.recordPreSessionOutcome({ schedule, operationId, runId, scheduledAt,
        ...(nextRunAt === undefined ? {} : { nextRunAt }), status: "failed",
        detail: { reason: projectScheduleTrustFailure.message, costAttribution: "zero" } });
      return { runId, status: "failed" };
    };
    const assertProjectTrust = () => {
      if (!projectIsTrusted()) throw new JokoError(projectScheduleTrustFailure);
    };
    if (!projectIsTrusted()) return projectTrustFailed();

    if (extension.followPullRequest && (!schedule.sessionId || !this.canFollowPullRequestInTask(schedule.sessionId))) {
      this.recordPreSessionOutcome({ schedule, operationId, runId, scheduledAt,
        ...(nextRunAt === undefined ? {} : { nextRunAt }), status: "failed",
        detail: { reason: "The original pull request watch is no longer authorized.", costAttribution: "zero" } });
      return { runId, status: "failed" };
    }

    let subscription: NativeSubscriptionAuthority | undefined;
    if (boundOneShotScheduleProvider(schedule) !== undefined) {
      let accountMatches = false;
      try {
        const savedKey = scheduleNativeSubscriptionKey(schedule.executionSnapshot);
        subscription = await this.#host.captureScheduleSubscription(schedule, signal);
        subscription?.assertCurrent();
        accountMatches = subscription?.accountKey === savedKey;
      } catch { /* The account must still be provable before this occurrence starts. */ }
      if (this.#recovery.wasForceReleased(signal)) return { runId, status: "failed" };
      if (signal.aborted || this.isScheduleDeletionFenced(schedule.id) || options.canDispatch?.() === false
        || this.#store.findSchedule(schedule.id)?.revision !== schedule.revision) return { runId, status: "aborted" };
      if (!projectIsTrusted()) return projectTrustFailed();
      if (!accountMatches) {
        this.recordPreSessionOutcome({ schedule, operationId, runId, scheduledAt,
          ...(nextRunAt === undefined ? {} : { nextRunAt }), status: "failed", detail: {
            reason: "The original Schedule subscription account is unavailable or has changed. Open the Schedule and save it with the intended account.",
            costAttribution: "zero"
          } });
        return { runId, status: "failed" };
      }
    }

    if (extension.executionMode === "script" && this.#store.getTarget(schedule.targetId).descriptor.remoteWorkspace !== undefined) {
      this.recordPreSessionOutcome({ schedule, operationId, runId, scheduledAt,
        ...(nextRunAt === undefined ? {} : { nextRunAt }), status: "failed",
        detail: { reason: "Script Schedules require a project on this node.", costAttribution: "zero" } });
      return { runId, status: "failed" };
    }
    let restoredArchivedTarget = false;
    let assertOccurrenceCurrent: (() => void) | undefined;
    if (schedule.sessionMode !== "fresh" && schedule.sessionId !== undefined) {
      const session = this.#store.findSession(schedule.sessionId);
      if (options.source === "automatic" && schedule.enabled && schedule.kind === "interval"
        && schedule.sessionMode === "bound" && extension.executionMode === "script"
        && session?.descriptor.deletedAt !== undefined && session.descriptor.worktree === undefined
        && session.descriptor.automationOrigin === undefined
        && session.descriptor.backendId === schedule.backendId && session.descriptor.targetId === schedule.targetId) {
        this.recordPreSessionOutcome({
          schedule, operationId, runId, scheduledAt,
          ...(schedule.nextRunAt === undefined ? {} : { nextRunAt: schedule.nextRunAt }),
          pauseSchedule: true,
          status: "skipped",
          detail: { reason: "The task bound to this Schedule was deleted.", costAttribution: "zero" }
        });
        return { runId, status: "skipped" };
      }
      if (session && session.descriptor.deletedAt === undefined
        && (session.descriptor.archived || session.descriptor.worktree?.state === "preserved")) {
        if (schedule.sessionMode === "bound") {
          assertOccurrenceCurrent = () => this.#recovery.assertRestoreOccurrenceCurrent(runId, signal);
          assertOccurrenceCurrent();
        }
        restoredArchivedTarget = await this.#host.restoreScheduledTarget({ sessionId: session.descriptor.id, operationId: `${operationId}-restore`, assertCurrent: () => {
          signal.throwIfAborted();
          assertOccurrenceCurrent?.();
          subscription?.assertCurrent();
          assertProjectTrust();
          const current = this.#store.findSchedule(schedule.id);
          if (!current || current.revision !== schedule.revision || current.sessionId !== session.descriptor.id
            || this.isScheduleDeletionFenced(schedule.id) || this.#recovery.wasForceReleased(signal) || options.canDispatch?.() === false) {
            throw new Error("The Schedule changed or was cancelled before its task could be restored.");
          }
        } });
        assertOccurrenceCurrent?.();
      }
    }
    const preRunRevision = schedule.revision;
    if (!this.#recovery.transition(runId, extension.preRunHook === undefined ? "running" : "precheck")) {
      return { runId, status: "aborted" };
    }
    const independentGate = options.source !== "run-now" && this.independentWorkerGate(schedule, extension);
    const assertTriggerCurrent = () => {
      if (independentGate && !this.independentWorkerGate(schedule, extension)) throw new Error("The PR gate lost its original worker.");
      if (extension.followPullRequest && (!schedule.sessionId || !this.canFollowPullRequestInTask(schedule.sessionId))) {
        throw new Error("The pull request watch lost its original task.");
      }
      assertOccurrenceCurrent?.();
      subscription?.assertCurrent();
      assertProjectTrust();
      if (options.canDispatch?.() === false) throw new Error("Schedule trigger authority changed.");
    };
    if (options.canDispatch?.() === false) return { runId, status: "aborted" };
    this.#inFlightPreRunDegraded.set(runId, new Set());
    let preRun: { readonly result: SchedulePreRunHookResult; readonly detail: Readonly<Record<string, unknown>> } | undefined;
    let prDegradedDuringHook = false;
    try {
      const pullRequestListenerHealthy = extension.followPullRequest !== undefined
        && this.#pullRequests?.isUrlHealthy(extension.followPullRequest.url) === true;
      preRun = await this.evaluatePreRunHook(
        schedule,
        runId,
        scheduledAt,
        extension.preRunHook,
        signal,
        assertTriggerCurrent,
        pullRequestListenerHealthy,
        independentGate ? extension.followPullRequest?.url : undefined
      );
      const prUrl = extension.followPullRequest?.url.toLowerCase();
      const degraded = this.#inFlightPreRunDegraded.get(runId);
      prDegradedDuringHook = prUrl !== undefined
        && (degraded === true || (degraded !== undefined && degraded.has(prUrl)));
    } finally {
      this.#inFlightPreRunDegraded.delete(runId);
    }
    if (this.#recovery.wasForceReleased(signal)) return { runId, status: "failed" };
    if (!signal.aborted) assertOccurrenceCurrent?.();
    if ((options.pullRequestUrl !== undefined || options.pluginBatch !== undefined) && (signal.aborted || options.canDispatch?.() === false)) {
      return { runId, status: "aborted" };
    }
    if (preRun !== undefined) {
      const current = this.#store.findSchedule(schedule.id);
      if (current === undefined) return { runId, status: "aborted" };
      if (current.revision !== preRunRevision) {
        this.recordPreSessionOutcome({
          // This occurrence belongs to the captured revision. Recording its
          // abort must not advance or disable a newly edited cadence.
          schedule,
          operationId,
          runId,
          scheduledAt,
          ...(nextRunAt === undefined ? {} : { nextRunAt }),
          status: "aborted",
          detail: { preRunHook: preRun.detail.preRunHook, reason: "Schedule changed during its pre-run gate." }
        });
        return { runId, status: "aborted" };
      }
      if (preRun.result.decision !== "run") {
        const status = preRun.result.aborted || signal.aborted
          ? "aborted"
          : preRun.result.decision === "skip" ? "skipped" : "failed";
        const finishedAt = Math.max(scheduledAt, this.#now());
        let nextAfterGate = nextRunAt;
        // Timed automatic occurrences (including PR-associated timed checks when
        // the PR listener has not degraded in flight) may honor NEXT_CHECK_AT.
        // Event-driven wakeups set preserveNextRun: true and never alter cadence.
        if (status === "skipped" && options.source === "automatic" && !options.preserveNextRun
          && (current.kind === "interval" || current.kind === "cron")
          && extension.pluginEvents === undefined && !prDegradedDuringHook) {
          const hint = preRun.result.nextCheckAt;
          const { expireAt } = extension;
          if (hint !== undefined && hint > finishedAt && (expireAt === undefined || hint < expireAt)) nextAfterGate = hint;
          if (expireAt !== undefined && nextAfterGate !== undefined && nextAfterGate >= expireAt) nextAfterGate = undefined;
        }
        this.recordPreSessionOutcome({
          schedule: current,
          operationId,
          runId,
          scheduledAt,
          ...(nextAfterGate === undefined ? {} : { nextRunAt: nextAfterGate }),
          status,
          ...(status === "skipped" && restoredArchivedTarget && current.sessionId !== undefined
            ? { quietArchive: { sessionId: current.sessionId, since: quietArchiveSince } } : {}),
          detail: status === "failed" && current.sessionMode !== "fresh" && current.sessionId !== undefined
            ? { ...preRun.detail, preRunSourceSessionId: current.sessionId } : preRun.detail
        }, finishedAt);
        return { runId, status };
      }
    }
    if (signal.aborted) {
      const current = this.#store.findSchedule(schedule.id);
      if (current === undefined) return { runId, status: "aborted" };
      this.recordPreSessionOutcome({
        schedule: current,
        operationId,
        runId,
        scheduledAt,
        ...(nextRunAt === undefined ? {} : { nextRunAt }),
        status: "aborted",
        detail: { ...(preRun?.detail ?? {}), reason: "Schedule execution was cancelled before task admission." }
      });
      return { runId, status: "aborted" };
    }
    if (!projectIsTrusted()) return projectTrustFailed();
    if (preRun !== undefined) {
      if (options.canDispatch?.() === false || this.isScheduleDeletionFenced(schedule.id)) return { runId, status: "aborted" };
      // A passed precheck may never consume the wakeup or occupy a model
      // slot while the worker is still busy. Retry the original operation.
      const waitingForWorker = independentGate && !this.pullRequestTaskIdle(schedule.sessionId);
      if (options.source !== "run-now" && (waitingForWorker || !this.#runtime.hasCapacity())) {
        const finishedAt = this.#now();
        const retryAt = finishedAt + SCHEDULE_PROMOTION_RETRY_MS;
        const deferred = this.#recovery.defer(runId, options.preserveNextRun ? undefined : () => {
          this.#store.upsertSchedule(copyScheduleForCoordinator(schedule, {
            enabled: schedule.enabled, nextRunAt: retryAt, expectedRevision: schedule.revision, now: finishedAt
          }));
        });
        return deferred ? { retryAt } : { runId, status: "aborted" };
      }
      if (!this.#recovery.transition(runId, "running")) return { runId, status: "aborted" };
      this.#store.recordScheduleOccurrence({
        scheduleId: schedule.id,
        runId,
        firedAt: scheduledAt,
        status: "preflight_passed",
        detail: preRun.detail
      });
      schedule = this.#store.getSchedule(schedule.id);
    }
    if (extension.executionMode === "script") {
      if (schedule.overlapPolicy === "skip" && (
        Array.from(this.#activeOccurrences.get(schedule.id)?.values() ?? []).some(id => id !== runId)
        || schedule.sessionId !== undefined && this.#store.listRuns({ sessionId: schedule.sessionId, activeOnly: true }).length > 0
      )) {
        this.recordPreSessionOutcome({ schedule, operationId, runId, scheduledAt, status: "skipped",
          ...(nextRunAt === undefined ? {} : { nextRunAt }), detail: { reason: "The Schedule or bound task is already running.", costAttribution: "zero" } });
        return { runId, status: "skipped" };
      }
      return this.executeScriptOccurrence({
        schedule,
        extension,
        operationId,
        runId,
        scheduledAt,
        preserveNextRun: options.preserveNextRun === true,
        ...(nextRunAt === undefined ? {} : { nextRunAt }),
        signal,
        ...(options.canDispatch === undefined ? {} : { canDispatch: options.canDispatch }),
        ...(options.pluginBatch === undefined ? {} : { pluginBatch: options.pluginBatch }),
        ...(preRun === undefined ? {} : { preRunDetail: preRun.detail })
      });
    }
    const resolved = await this.resolveSession(schedule, operationId, runId, worktree, signal, options.canDispatch);
    if (!signal.aborted) assertOccurrenceCurrent?.();
    schedule = resolved.schedule;
    const sessionId = resolved.sessionId;
    const createdFreshSession = schedule.sessionMode === "fresh"
      && this.#store.findSession(sessionId)?.descriptor.automationOrigin?.runId === runId
      && this.#store.findSession(sessionId)?.descriptor.automationOrigin?.scheduleId === schedule.id;
    const discardUnusedFresh = () => {
      if (createdFreshSession) {
        this.#host.trackQuietScheduleArchive?.(schedule.id, runId, sessionId, quietArchiveSince, "unused_fresh");
        void this.#host.reconcileScheduledWorktrees();
      }
    };
    if (this.#recovery.wasForceReleased(signal)) {
      discardUnusedFresh();
      return { runId, status: "failed" };
    }
    if (signal.aborted || this.isScheduleDeletionFenced(schedule.id) || options.canDispatch?.() === false) {
      if (options.pullRequestUrl !== undefined) {
        discardUnusedFresh();
        return { runId, sessionId, status: "aborted" };
      }
      const current = this.#store.findSchedule(schedule.id);
      if (current !== undefined) {
        this.recordPreSessionOutcome({
          schedule: current,
          operationId,
          runId,
          scheduledAt,
          ...(nextRunAt === undefined ? {} : { nextRunAt }),
          status: "aborted",
          detail: {
            ...(preRun?.detail ?? {}),
            reason: "Schedule execution was cancelled before task admission.",
            costAttribution: "zero"
          }
        });
      }
      discardUnusedFresh();
      return { runId, sessionId, status: "aborted" };
    }
    if (!projectIsTrusted()) {
      const failed = projectTrustFailed();
      discardUnusedFresh();
      return failed;
    }

    const capturedSession = this.#store.getSession(sessionId);
    const currentSession = capturedSession.descriptor;
    if (this.#checkScheduledEngine && schedule.sessionMode === "bound" && schedule.sessionId === sessionId
      && currentSession.backendId === schedule.backendId) {
      const saved = isRecord(schedule.executionSnapshot) ? schedule.executionSnapshot : {};
      const group = typeof saved["taskModelGroupId"] === "string";
      const providerId = !group && typeof saved["providerId"] === "string" ? saved["providerId"] : currentSession.providerId;
      const modelId = !group && typeof saved["modelId"] === "string" ? saved["modelId"] : currentSession.modelId;
      let failed = false;
      let unsent = false;
      let assertEngine: (() => void) | undefined;
      try {
        const checking = this.#checkScheduledEngine({ backendId: schedule.backendId,
          ...(providerId === undefined ? {} : { providerId }), ...(modelId === undefined ? {} : { modelId }) }, signal);
        if (checking) assertEngine = await checking;
      } catch (error) {
        failed = true;
        if (error instanceof UnsentScheduleCatalogTimeout) {
          unsent = true;
          assertEngine = error.assertCurrent;
        }
      }
      if (failed || assertEngine) {
        if (this.#recovery.wasForceReleased(signal) || this.#recovery.isSuperseded()) return { runId, status: "failed" };
        if (!signal.aborted) {
          // A slow catalog read can outlive either durable lease, just like a
          // bound worktree restore. Check both again in the admission write.
          assertOccurrenceCurrent = () => this.#recovery.assertRestoreOccurrenceCurrent(runId, signal);
          assertOccurrenceCurrent();
        }
        const current = this.#store.findSchedule(schedule.id);
        if (!current || this.isScheduleDeletionFenced(schedule.id)) return { runId, status: "aborted" };
        const unchanged = current.revision === schedule.revision && !signal.aborted
          && this.#store.findSession(sessionId)?.revision === capturedSession.revision;
        let authorized = unchanged;
        try { assertTriggerCurrent(); } catch { authorized = false; }
        if (!authorized) {
          this.recordPreSessionOutcome({ schedule, operationId, runId, scheduledAt, status: "aborted",
            ...(nextRunAt === undefined ? {} : { nextRunAt }),
            detail: { ...preRun?.detail, reason: "The original schedule or task changed during the engine check.", costAttribution: "zero" } });
          return { runId, status: "aborted" };
        }
        try { assertEngine?.(); } catch { failed = true; unsent = false; }
        if (failed) {
          const finishedAt = Math.max(scheduledAt, this.#now());
          const recheck = unsent && !independentGate && (options.source === "automatic" || options.pullRequestUrl !== undefined)
            && !options.pluginBatch && preRun?.result.recheckPending === true && preRun.result.checkSucceeded === true
            && preRun.result.status === "passed" && preRun.result.exitCode === 0
            && canRecheckUnsentCatalog(current, sessionId, nextRunAt, extension.expireAt, finishedAt);
          this.recordPreSessionOutcome({ schedule, operationId, runId, scheduledAt, status: "failed",
            ...(nextRunAt === undefined ? {} : { nextRunAt }), catalogFailure: { sessionId, recheck },
            detail: { ...preRun?.detail, reason: unsent ? "The paired engine catalog check timed out before dispatch."
              : "The paired engine route could not be verified.", costAttribution: "zero" } }, finishedAt);
          return { runId, sessionId, status: "failed" };
        }
      }
    }
    if (options.pullRequestUrl !== undefined && !this.pullRequestTaskIdle(sessionId)) {
      discardUnusedFresh();
      return { runId, sessionId, status: "aborted" };
    }
    const boundBackendId = currentSession.backendId === schedule.backendId ? undefined : currentSession.backendId;
    if (boundBackendId !== undefined && (!this.#store.scheduleMatchesSession(schedule, currentSession)
      || !this.#store.scheduleOwnsModelGroupSession(schedule, currentSession) && !this.#isPairedPiBackend(boundBackendId))) {
      this.recordPreSessionOutcome({ schedule, operationId, runId, scheduledAt,
        ...(nextRunAt === undefined ? {} : { nextRunAt }), status: "failed",
        detail: { reason: "The adopted task Backend is no longer available as a paired Pi route.", costAttribution: "zero" } });
      discardUnusedFresh();
      return { runId, status: "failed" };
    }
    const busy = this.#store.listRuns({ sessionId, activeOnly: true }).length > 0;
    const alreadyQueued = this.#store.listQueuedScheduleRuns().some((run) =>
      run.scheduleId === schedule.id && run.sessionId === sessionId);
    const skipForOverlap = (busy && schedule.overlapPolicy === "skip") || alreadyQueued;
    if (skipForOverlap) {
      const skipped = this.#host.skipScheduledOccurrence({
        operationId,
        schedule,
        sessionId,
        scheduledAt,
        ...(assertOccurrenceCurrent === undefined ? {} : { assertOccurrenceCurrent }),
        ...(nextRunAt === undefined ? {} : { nextRunAt }),
        reason: alreadyQueued ? "this Schedule already has a queued input for the task" : "task is busy; overlap policy is skip"
      });
      discardUnusedFresh();
      return { runId: skipped.value.runId, sessionId, status: "skipped" };
    }
    const queueControl = this.#store.getQueueControl(sessionId);
    const hasPendingQueue = this.#store.listQueueItems({
      sessionId,
      states: ["accepted", "dispatching", "backend_accepted", "dispatch_unknown"],
      limit: 1
    }).length > 0;
    const queuedBehindBusy = schedule.sessionMode !== "fresh"
      && (busy || hasPendingQueue || queueControl.paused || queueControl.interactionLocked);
    assertOccurrenceCurrent?.();
    this.#admittedRuns.add(runId);
    if (queuedBehindBusy) this.#recovery.transition(runId, "queued");
    let queued;
    try { queued = this.#host.enqueueScheduledInput({
      operationId,
      schedule,
      sessionId,
      ...(assertOccurrenceCurrent === undefined ? {} : { assertOccurrenceCurrent }),
      ...(admitDelivery === undefined ? {} : { admitDelivery }),
      scheduledAt,
      ...(restoredArchivedTarget || createdFreshSession ? { quietArchiveSince } : {}),
      ...(boundBackendId === undefined ? {} : { boundBackendId }),
      ...(options.pullRequestUrl === undefined ? {} : { pullRequestUrl: options.pullRequestUrl }),
      mergeRequest: options.mergeRequest,
      ...(options.pluginBatch ? { eventContext: schedulePluginEventContext(options.pluginBatch) } : options.sleepCatchUp
        ? { eventContext: "\n\nThis scheduled run was delayed while the computer was asleep. It was due at " + new Date(scheduledAt).toISOString() + ". Use the current time when checking for changes." } : {}),
      // The admitted Run consumes a one-shot, even when Run Now fired it early.
      ...(schedule.kind === "one_shot" || nextRunAt === undefined ? {} : { nextRunAt })
    }); } catch (error) {
      this.#admittedRuns.delete(runId);
      discardUnusedFresh();
      throw error;
    }
    return { runId: queued.value.runId, sessionId, status: "queued" };
  }

  private async evaluatePreRunHook(
    schedule: ScheduleRecord,
    runId: string,
    scheduledAt: number,
    hook: ReturnType<typeof scheduleExtensionSnapshot>["preRunHook"],
    signal: AbortSignal,
    assertAccountCurrent?: () => void,
    pullRequestListenerHealthy = false,
    independentPullRequestUrl?: string
  ): Promise<{ readonly result: SchedulePreRunHookResult; readonly detail: Readonly<Record<string, unknown>> } | undefined> {
    if (hook === undefined) return undefined;
    const capturedTarget = this.#store.getTarget(schedule.targetId);
    const isolated = !independentPullRequestUrl && schedule.sessionMode !== "fresh" && schedule.sessionId !== undefined
      && this.#store.getSession(schedule.sessionId).descriptor.worktree !== undefined;
    const target = isolated
      ? this.#host.scheduledExecutionTarget(schedule.sessionId!) : capturedTarget.descriptor;
    const assertCurrent = () => {
      signal.throwIfAborted();
      assertAccountCurrent?.();
      if (schedule.sessionMode === "bound" || schedule.sessionMode === "persistent" && schedule.sessionId !== undefined
        && this.#store.findSession(schedule.sessionId)?.descriptor.deletedAt === undefined) this.requireUsableSession(schedule, schedule.sessionId);
      const current = this.#store.getTarget(schedule.targetId);
      const currentExecution = isolated ? this.#host.scheduledExecutionTarget(schedule.sessionId!) : current.descriptor;
      if (this.isScheduleDeletionFenced(schedule.id) || this.#recovery.wasForceReleased(signal)
        || this.#store.findSchedule(schedule.id)?.revision !== schedule.revision
        || current.revision !== capturedTarget.revision || currentExecution.workspaceRoot !== target.workspaceRoot
        || !current.descriptor.trusted || current.descriptor.remoteWorkspace || currentExecution.remoteWorkspace) {
        throw new Error("A pre-run hook requires the original trusted workspace on this node.");
      }
    };
    let result: SchedulePreRunHookResult;
    try {
      assertCurrent();
      await this.#validatePreRunHookBinding({
        workspaceRoot: capturedTarget.descriptor.workspaceRoot,
        filePath: hook.filePath,
        command: hook.command
      });
      assertCurrent();
      const previous = findLatestFinishedScheduleRun(this.#store, schedule.id);
      result = await this.#executePreRunHook({
        command: hook.command,
        now: this.#now,
        ...(hook.timeoutMs === undefined ? {} : { timeoutMs: hook.timeoutMs }),
        ...(independentPullRequestUrl ? { independentPullRequestUrl } : { cwd: target.workspaceRoot }),
        signal,
        assertCurrent,
        ...(pullRequestListenerHealthy ? { pullRequestListenerHealthy: true } : {}),
        stdinPayload: {
          event: "schedule-pre-run",
          scheduleId: schedule.id,
          scheduleName: schedule.name,
          runId,
          firedAt: scheduledAt,
          ...(!independentPullRequestUrl && { workingDir: target.workspaceRoot }),
          ...(previous?.finishedAt === undefined ? {} : { lastFinishedAt: previous.finishedAt })
        }
      });
      assertCurrent();
      if (result.decision === "block" && !result.aborted) {
        result = withSchedulePrecheckContext(result, hook.command,
          this.#store.listEarlierScheduleRuns(schedule.id, scheduledAt, PRECHECK_HISTORY_LIMIT));
      }
      result = withScheduleHookPluginIssue(result, this.#hookResources,
        { backendId: schedule.backendId, targetId: schedule.targetId, command: hook.command });
    } catch (error) {
      result = failedPreRunHookResult(error);
    }
    const durable = durableSchedulePreRunHookResult(result);
    const summary = result.decision === "skip"
      ? schedulePreRunSkipSummary(result)
      : result.decision === "block"
        ? schedulePreRunFailureSummary(result)
        : undefined;
    return {
      result,
      detail: {
        preRunHook: durable,
        ...(summary === undefined ? {} : { reason: redactSecrets(summary).slice(0, 2_048) }),
        ...(result.decision === "skip" ? { costAttribution: "zero" } : {})
      }
    };
  }

  private recordPreSessionOutcome(input: {
    readonly schedule: ScheduleRecord;
    readonly operationId: string;
    readonly runId: string;
    readonly scheduledAt: number;
    readonly nextRunAt?: number;
    readonly intervalFromFinish?: boolean;
    readonly pauseSchedule?: boolean;
    readonly quietArchive?: { readonly sessionId: string; readonly since: bigint };
    readonly catalogFailure?: { readonly sessionId: string; readonly recheck: boolean };
    readonly status: "skipped" | "failed" | "aborted" | "interrupted";
    readonly detail: unknown;
  }, finishedAt = Math.max(input.scheduledAt, this.#now())): void {
    const pullRequestUrl = input.operationId.startsWith("pull-request-schedule-")
      ? scheduleExtensionSnapshot(input.schedule.executionSnapshot).followPullRequest?.url : undefined;
    this.#store.runOperation(
      {
        id: `${input.operationId}-outcome`,
        kind: "schedule_preflight_outcome",
        body: {
          scheduleId: input.schedule.id,
          scheduleRevision: input.schedule.revision.toString(10),
          runId: input.runId,
          scheduledAt: input.scheduledAt,
          status: input.status,
          ...(input.pauseSchedule === true ? { pauseSchedule: true } : {})
        }
      },
      (store) => {
        advanceScheduleWithoutSession(store, input.schedule, input.scheduledAt, input.nextRunAt, finishedAt, input);
        let quiet = false;
        if (input.catalogFailure?.recheck && input.nextRunAt !== undefined) {
          const rearmed = store.getSchedule(input.schedule.id);
          try {
            quiet = rearmed.enabled && rearmed.nextRunAt === input.nextRunAt && rearmed.sessionId === input.catalogFailure.sessionId
              && !store.hasScheduleFailureSinceSuccess(input.schedule.id, input.scheduledAt);
          } catch { /* Missing continuity must leave the failure visible. */ }
        }
        const detail = quiet ? { ...(isRecord(input.detail) ? input.detail : {}), readAt: finishedAt, transientQuiet: true } : input.detail;
        store.recordScheduleOccurrence({
          scheduleId: input.schedule.id,
          runId: input.runId,
          ...(input.catalogFailure ? { sessionId: input.catalogFailure.sessionId } : {}),
          firedAt: input.scheduledAt,
          finishedAt,
          status: input.status,
          detail: pullRequestUrl === undefined ? detail : { ...(isRecord(detail) ? detail : {}), pullRequestUrl }
        });
        if (input.quietArchive !== undefined) {
          this.#host.trackQuietScheduleArchive(input.schedule.id, input.runId, input.quietArchive.sessionId, input.quietArchive.since, "precheck");
        }
        return { runId: input.runId, status: input.status };
      }
    );
  }

  private async executeScriptOccurrence(input: {
    readonly schedule: ScheduleRecord;
    readonly extension: ReturnType<typeof scheduleExtensionSnapshot>;
    readonly operationId: string;
    readonly runId: string;
    readonly scheduledAt: number;
    readonly nextRunAt?: number;
    readonly preserveNextRun: boolean;
    readonly signal: AbortSignal;
    readonly canDispatch?: () => boolean;
    readonly preRunDetail?: Readonly<Record<string, unknown>>;
    readonly pluginBatch?: SchedulePluginBatch;
  }): Promise<ScheduleDispatchResult> {
    const config = input.extension.scriptConfig;
    if (
      config === undefined || input.extension.silentWhenIdle ||
      !(input.schedule.sessionMode === "fresh" && input.schedule.sessionId === undefined || input.schedule.sessionMode === "bound" && input.schedule.sessionId !== undefined)
    ) {
      this.recordPreSessionOutcome({
        schedule: input.schedule,
        operationId: input.operationId,
        runId: input.runId,
        scheduledAt: input.scheduledAt,
        ...(input.nextRunAt === undefined ? {} : { nextRunAt: input.nextRunAt }),
        status: "failed",
        detail: { reason: "Stored script Schedule configuration is invalid.", costAttribution: "zero" }
      });
      return { runId: input.runId, status: "failed" };
    }
    input.signal.throwIfAborted();
    if (this.#store.findSchedule(input.schedule.id)?.revision !== input.schedule.revision || this.isScheduleDeletionFenced(input.schedule.id)) {
      throw new Error("The Schedule changed before script execution.");
    }
    const routing = { backendId: input.schedule.backendId, targetId: input.schedule.targetId,
      ...(input.schedule.sessionMode === "bound" ? { boundSessionId: input.schedule.sessionId } : {}) };
    const intervalFromFinish = !input.preserveNextRun && input.schedule.kind === "interval";
    const occurrence = this.#store.recordScheduleOccurrence({
      scheduleId: input.schedule.id,
      runId: input.runId,
      firedAt: input.scheduledAt,
      status: "running",
      detail: {
        ...(input.preRunDetail ?? {}),
        routing,
        script: { status: "running" },
        costAttribution: "zero",
        cadence: {
          preserveNextRun: input.preserveNextRun,
          ...(intervalFromFinish ? { intervalFromFinish: true } : {}),
          ...(input.nextRunAt === undefined ? {} : { nextRunAt: input.nextRunAt })
        }
      }
    });
    const runningSchedule = structuredClone(this.#store.getSchedule(input.schedule.id));
    const target = this.#store.getTarget(runningSchedule.targetId);
    const isolated = runningSchedule.sessionMode === "bound" && runningSchedule.sessionId !== undefined
      && this.#store.getSession(runningSchedule.sessionId).descriptor.worktree !== undefined;
    const executionTarget = isolated
      ? this.#host.scheduledExecutionTarget(runningSchedule.sessionId!) : target.descriptor;
    let scopeOpen = true;
    const ownsOccurrence = () => {
      const current = this.#store.findScheduleRunByRunId(input.runId);
      const detail = current?.detail;
      const frozen = isRecord(detail) && isRecord(detail["routing"]) ? detail["routing"] : undefined;
      return current?.id === occurrence.id && current.scheduleId === runningSchedule.id
        && current.firedAt === occurrence.firedAt && current.status === "running"
        && frozen?.["backendId"] === routing.backendId && frozen?.["targetId"] === routing.targetId
        && frozen?.["boundSessionId"] === routing.boundSessionId;
    };
    const assertCurrent = () => {
      input.signal.throwIfAborted();
      const currentSchedule = this.#store.findSchedule(runningSchedule.id);
      // Configuration edits belong to the next occurrence. Pause/delete still
      // abort the captured signal, and a direct disable also retires this scope.
      if (!scopeOpen || this.#recovery.wasForceReleased(input.signal) || this.isScheduleDeletionFenced(runningSchedule.id)
        || currentSchedule === undefined || runningSchedule.enabled && !currentSchedule.enabled
        || input.canDispatch?.() === false || !ownsOccurrence()) {
        throw new Error("The Schedule occurrence is no longer active.");
      }
      const current = this.#store.getTarget(runningSchedule.targetId);
      if (current.descriptor.remoteWorkspace !== undefined || executionTarget.remoteWorkspace !== undefined) {
        throw new Error("Script Schedules require a project on this node.");
      }
      if (current.revision !== target.revision || current.descriptor.workspaceRoot !== target.descriptor.workspaceRoot || !current.descriptor.trusted) {
        throw new Error("The Schedule workspace changed or is no longer trusted.");
      }
      if (runningSchedule.sessionMode === "bound") this.requireUsableSession(runningSchedule, runningSchedule.sessionId);
      if (isolated) {
        const effective = this.#host.scheduledExecutionTarget(runningSchedule.sessionId!);
        if (effective.remoteWorkspace !== undefined || effective.workspaceRoot !== executionTarget.workspaceRoot) {
          throw new Error("The Schedule task workspace changed.");
        }
      }
    };
    try {
      assertCurrent();
      const quietRestores: QuietScriptRestore[] = [];
      const result = await this.#executeScript({
        onQuietRestore: restore => { assertCurrent(); quietRestores.push(restore); },
        command: config.command,
        cwd: executionTarget.workspaceRoot,
        schedule: runningSchedule,
        ...(input.pluginBatch ? { pluginEvents: { events: input.pluginBatch.events, omitted: input.pluginBatch.omitted } } : {}),
        assertCurrent,
        runId: input.runId,
        firedAt: input.scheduledAt,
        capabilities: config.capabilities,
        ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
        signal: input.signal,
        broker: this.#scriptBroker
      });
      assertCurrent();
      const sessionId = this.validScriptPrimarySession(runningSchedule, result.primarySessionId);
      const detail = {
        ...(input.preRunDetail ?? {}),
        script: durableScriptResult(result),
        costAttribution: "zero"
      };
      this.recordScriptSuccess({
        quietRestores,
        schedule: runningSchedule,
        operationId: input.operationId,
        runId: input.runId,
        scheduledAt: input.scheduledAt,
        ...(input.nextRunAt === undefined ? {} : { nextRunAt: input.nextRunAt }),
        intervalFromFinish,
        ...(sessionId === undefined ? {} : { sessionId }),
        detail
      });
      if (quietRestores.length) void this.#host.reconcileScheduledWorktrees();
      return { runId: input.runId, ...(sessionId === undefined ? {} : { sessionId }), status: "success" };
    } catch (error) {
      if (this.#recovery.wasForceReleased(input.signal) || !ownsOccurrence()) return { runId: input.runId, status: "failed" };
      const status = input.signal.aborted ? "aborted" : "failed";
      const current = this.#store.findSchedule(runningSchedule.id);
      if (current !== undefined) {
        this.recordPreSessionOutcome({
          schedule: runningSchedule,
          operationId: input.operationId,
          runId: input.runId,
          scheduledAt: input.scheduledAt,
          ...(input.nextRunAt === undefined ? {} : { nextRunAt: input.nextRunAt }),
          intervalFromFinish: status === "failed" && intervalFromFinish,
          status,
          detail: {
            ...(input.preRunDetail ?? {}),
            script: { status, error: safeScheduleError(error) },
            costAttribution: "zero"
          }
        });
      }
      return { runId: input.runId, status };
    } finally {
      scopeOpen = false;
    }
  }

  private recordScriptSuccess(input: {
    readonly quietRestores: readonly QuietScriptRestore[];
    readonly schedule: ScheduleRecord;
    readonly operationId: string;
    readonly runId: string;
    readonly sessionId?: string;
    readonly scheduledAt: number;
    readonly nextRunAt?: number;
    readonly intervalFromFinish: boolean;
    readonly detail: unknown;
  }): void {
    const finishedAt = Math.max(input.scheduledAt, this.#now());
    this.#store.runOperation(
      {
        id: `${input.operationId}-outcome`,
        kind: "schedule_script_outcome",
        body: {
          scheduleId: input.schedule.id,
          scheduleRevision: input.schedule.revision.toString(10),
          runId: input.runId,
          scheduledAt: input.scheduledAt,
          status: "success"
        }
      },
      (store) => {
        const sameRevision = store.findSchedule(input.schedule.id)?.revision === input.schedule.revision;
        advanceScheduleWithoutSession(store, input.schedule, input.scheduledAt, input.nextRunAt, finishedAt, input);
        store.recordScheduleOccurrence({
          scheduleId: input.schedule.id,
          runId: input.runId,
          occurrenceRouting: { backendId: input.schedule.backendId, targetId: input.schedule.targetId,
            ...(input.schedule.sessionMode === "bound" ? { boundSessionId: input.schedule.sessionId } : {}) },
          ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
          firedAt: input.scheduledAt,
          finishedAt,
          status: "success",
          detail: input.detail
        });
        if (sameRevision) for (const restored of input.quietRestores) {
          this.#host.trackQuietScheduleArchive(input.schedule.id, restored.runId, restored.sessionId, restored.since,
            "script", input.runId);
        }
        return { runId: input.runId, status: "success" };
      }
    );
  }

  private validScriptPrimarySession(schedule: ScheduleRecord, sessionId: string | undefined): string | undefined {
    if (sessionId === undefined) return undefined;
    let session: SessionDescriptor | undefined;
    try {
      session = this.#store.getSession(sessionId).descriptor;
    } catch {
      session = undefined;
    }
    return session !== undefined && session.deletedAt === undefined && !session.archived &&
      session.backendId === schedule.backendId && session.targetId === schedule.targetId
      && (schedule.sessionMode !== "bound" || session.id === schedule.sessionId)
      ? session.id
      : undefined;
  }

  private async abortStaleOccurrence(occurrence: ScheduleRuntimeOccurrenceRecord): Promise<void> {
    const history = this.#store.findScheduleRunByRunId(occurrence.runId);
    const run = this.#store.findRun(occurrence.runId)?.descriptor;
    if (run !== undefined && run.state !== "queued" && activeScheduleRunState(run.state)) {
      this.#admittedRuns.add(occurrence.runId);
      return;
    }
    // A queued/terminal history row proves admission committed before the
    // previous process disappeared. The runtime lease can be reclaimed, but
    // the independently progressing product Run must not be aborted.
    if (history !== undefined && !isRecoverableScheduleRuntimeStatus(history.status)) return;
    await this.abortOccurrence(occurrence.scheduleId, {
      runId: occurrence.runId,
      ...(history?.sessionId === undefined ? {} : { sessionId: history.sessionId })
    });
  }

  private recordForceReleasedOccurrence(
    occurrence: ScheduleRuntimeOccurrenceRecord,
    reason: ScheduleOccurrenceReleaseReason,
    noProgressMs: number
  ): void {
    const schedule = this.#store.findSchedule(occurrence.scheduleId);
    if (schedule === undefined) return;
    const history = this.#store.findScheduleRunByRunId(occurrence.runId);
    if (history !== undefined && !isRecoverableScheduleRuntimeStatus(history.status)) return;
    const now = this.#now();
    const pullRequest = this.#pullRequests?.ownsOccurrence(occurrence.scheduleId, occurrence.runId) === true ||
      isRecord(history?.detail) && typeof history.detail["pullRequestUrl"] === "string";
    const nextRunAt = occurrence.source === "run-now" || pullRequest
      ? schedule.nextRunAt
      : nextScheduleOccurrenceOrUndefined(schedule, Math.max(now, occurrence.scheduledAt));
    const status = reason === "stalled" ? "failed" : "interrupted";
    const message = reason === "stalled"
      ? "Schedule dispatch stopped after making no progress and ignoring cancellation."
      : "Schedule dispatch owner stopped renewing its durable lease.";
    const previousDetail = isRecord(history?.detail) ? history.detail : {};
    const previousScript = isRecord(previousDetail["script"]) ? previousDetail["script"] : undefined;
    const cadence = isRecord(previousDetail["cadence"]) ? previousDetail["cadence"] : undefined;
    this.recordPreSessionOutcome({
      schedule,
      operationId: `schedule-runtime-recovery-${occurrence.runId}-${occurrence.ownerGeneration}`,
      runId: occurrence.runId,
      scheduledAt: occurrence.scheduledAt,
      ...(nextRunAt === undefined ? {} : { nextRunAt }),
      intervalFromFinish: !pullRequest && occurrence.source === "automatic" && cadence?.["intervalFromFinish"] === true,
      status,
      detail: {
        ...previousDetail,
        ...(previousScript === undefined
          ? {}
          : { script: { ...previousScript, status, error: message } }),
        reason: message,
        runtimeRecovery: {
          reason: reason === "stalled" ? "stalled" : "stale_owner",
          noProgressMs: Math.max(0, Math.floor(noProgressMs)),
          ownerGeneration: occurrence.ownerGeneration
        }
      }
    });
    void this.#host.reconcileScheduledWorktrees?.();
  }

  private recordRecoveryFailure(): void {
    try {
      this.#store.appendDiagnostic({
        id: `schedule-recovery-${randomUUID()}`,
        severity: "error",
        component: "scheduler",
        code: "SCHEDULE_RUNTIME_RECOVERY_FAILED",
        message: "The scheduler could not complete a durable runtime recovery step.",
        details: {}
      });
    } catch {
      // A storage failure cannot be diagnosed through the same failed store.
    }
  }

  private reconcileInterruptedScripts(): void {
    for (const schedule of this.#store.listSchedules()) {
      const interrupted = listAllScheduleRuns(this.#store, schedule.id)
        .filter((run) => run.status === "running" && isRunningScriptDetail(run.detail))
        .filter((run) => this.#store.findScheduleRuntimeOccurrence(run.runId) === undefined)
        .sort((left, right) => left.firedAt - right.firedAt);
      for (const occurrence of interrupted) {
        const current = this.#store.findSchedule(schedule.id);
        if (current === undefined) break;
        const detail = isRecord(occurrence.detail) ? occurrence.detail : {};
        const cadence = isRecord(detail["cadence"]) ? detail["cadence"] : {};
        const preserveNextRun = cadence["preserveNextRun"] === true;
        const storedNextRunAt = Number.isSafeInteger(cadence["nextRunAt"])
          ? cadence["nextRunAt"] as number
          : undefined;
        const nextRunAt = preserveNextRun
          ? current.nextRunAt
          : storedNextRunAt ?? nextScheduleOccurrenceOrUndefined(current, occurrence.firedAt);
        this.recordPreSessionOutcome({
          schedule: current,
          operationId: `schedule-script-recovery-${occurrence.runId}`,
          runId: occurrence.runId,
          scheduledAt: occurrence.firedAt,
          ...(nextRunAt === undefined ? {} : { nextRunAt }),
          intervalFromFinish: !preserveNextRun && cadence["intervalFromFinish"] === true,
          status: "interrupted",
          detail: {
            ...detail,
            script: {
              status: "interrupted",
              error: "Service restarted before script completion was confirmed."
            },
            costAttribution: "zero"
          }
        });
      }
    }
  }

  private expireSchedulesAt(at: number): void {
    let afterId = "";
    while (true) {
      const expired = this.#store.listExpiredEnabledSchedules(at, afterId);
      for (const schedule of expired) {
        // Let an occurrence already admitted before the cutoff settle under its own revision.
        if ((this.#activeOccurrences.get(schedule.id)?.size ?? 0) === 0) this.expireSchedule(schedule, at);
        afterId = schedule.id;
      }
      if (expired.length < 100) return;
    }
  }

  private expireSchedule(schedule: ScheduleRecord, now: number): void {
    const current = this.#store.findSchedule(schedule.id);
    if (!current?.enabled || current.revision !== schedule.revision || this.isScheduleDeletionFenced(schedule.id)) return;
    this.#store.upsertSchedule(copyScheduleForCoordinator(current, {
      enabled: false,
      expectedRevision: current.revision,
      now
    }));
  }

  private async resolveSession(
    schedule: ScheduleRecord,
    operationId: string,
    runId: string,
    worktree: ScheduleWorktreeConfiguration,
    signal: AbortSignal,
    canDispatch?: () => boolean
  ): Promise<{ readonly schedule: ScheduleRecord; readonly sessionId: string }> {
    const assertOwner = () => {
      if (this.#recovery.wasForceReleased(signal) || canDispatch?.() === false) {
        throw new Error("The Schedule occurrence authority changed before task admission.");
      }
    };
    const assertSchedule = () => {
      assertOwner();
      signal.throwIfAborted();
      if (!isProjectScheduleTargetTrusted(this.#store, schedule.executionSnapshot, schedule.targetId)) {
        throw new JokoError(projectScheduleTrustFailure);
      }
      if (this.#store.findSchedule(schedule.id)?.revision !== schedule.revision || this.isScheduleDeletionFenced(schedule.id)) {
        throw new Error("The Schedule changed before task admission.");
      }
    };
    const assertCreationAdoption = (): "active" | "cancelled" => {
      assertOwner();
      const receipt = this.#deletionCreationReceipts.get(schedule.id);
      const manifest = receipt === undefined ? undefined : this.#store.findScheduleDeletionCleanup(receipt.operationId);
      if (receipt !== undefined && receipt.originalRevision === schedule.revision
        && this.#deletionFences.get(schedule.id) === receipt.operationId
        && this.#store.findSchedule(schedule.id)?.revision === receipt.deletionRevision
        && manifest?.state === "pending" && manifest.disposition === "keep"
        && manifest.scheduleId === schedule.id && manifest.revision === receipt.manifestRevision
        && manifest.occurrenceRunIds.includes(runId)
        && this.#store.getTarget(schedule.targetId).descriptor.trusted) {
        return "cancelled";
      }
      assertSchedule();
      return "active";
    };
    assertSchedule();
    if (schedule.sessionMode === "bound") {
      return { schedule, sessionId: this.requireUsableSession(schedule, schedule.sessionId) };
    }
    if (schedule.sessionMode === "persistent" && schedule.sessionId !== undefined) {
      const existing = this.#store.getSession(schedule.sessionId);
      if (
        existing.descriptor.deletedAt === undefined &&
        this.#store.scheduleMatchesSession(schedule, existing.descriptor)
      ) {
        return { schedule, sessionId: this.requireUsableSession(schedule, existing.descriptor.id) };
      }
    }

    const execution = scheduleCreationSnapshot(schedule.executionSnapshot);
    const created = await this.#host.createScheduledSession({
      operationId: `${operationId}-session`,
      assertServiceScope: assertSchedule,
      assertCreationAdoption,
      savedModelGroupId: execution.taskModelGroupId,
      targetId: schedule.targetId,
      title: schedule.name,
      automationOrigin: { scheduleId: schedule.id, scheduleName: schedule.name, runId, scheduleRevision: schedule.revision },
      ...(execution.providerId === undefined ? {} : { providerId: execution.providerId }),
      ...(execution.modelId === undefined ? {} : { modelId: execution.modelId }),
      ...(execution.effort === undefined ? {} : { effort: execution.effort }),
      fastMode: execution.fastMode,
      permissionMode: execution.permissionMode,
      planMode: execution.planMode,
      ...(worktree.useWorktree ? {
        worktree: {
          ...(worktree.sourceRef === undefined ? {} : { sourceRef: worktree.sourceRef }),
          refreshRemote: worktree.refreshRemote
        },
        worktreeOwner: { scheduleId: schedule.id, runId }
      } : {})
    });
    const sessionId = created.value.sessionId;
    if (this.isScheduleDeletionFenced(schedule.id)) return { schedule, sessionId };
    if (schedule.sessionMode === "fresh") return { schedule, sessionId };

    // Persist the generated Session before the prompt is queued. If an edit
    // raced creation, fail closed instead of binding a Session created from a
    // stale execution snapshot.
    const current = this.#store.getSchedule(schedule.id);
    if (current.revision !== schedule.revision || current.sessionMode !== "persistent") {
      throw new Error("Schedule changed while its persistent task was being created.");
    }
    const bound = this.#store.bindPersistentScheduleSession(
      schedule.id,
      sessionId,
      schedule.revision,
      this.#now()
    );
    return { schedule: bound, sessionId };
  }

  private requireUsableSession(schedule: ScheduleRecord, sessionId: string | undefined): string {
    if (sessionId === undefined) throw new Error("Bound Schedule has no product task.");
    const session = this.#store.getSession(sessionId);
    if (session.descriptor.deletedAt !== undefined || session.descriptor.archived) {
      throw new Error("The task bound to this Schedule is archived or deleted.");
    }
    if (!this.#store.scheduleMatchesSession(schedule, session.descriptor)) {
      throw new Error("The task bound to this Schedule no longer matches its routing.");
    }
    return sessionId;
  }

  private recordFailure(schedule: ScheduleRecord, error: unknown): void {
    this.#store.appendDiagnostic({
      id: `schedule-${schedule.id}-${randomUUID()}`,
      severity: "error",
      component: "scheduler",
      code: "SCHEDULE_DISPATCH_FAILED",
      message: error instanceof Error ? error.message : "Schedule dispatch failed.",
      details: { scheduleId: schedule.id }
    });
  }
}

function nextScheduleOccurrence(schedule: ScheduleRecord, after: number): number | undefined {
  let timing: ScheduleTiming;
  switch (schedule.kind) {
    case "manual": timing = { kind: "manual" }; break;
    case "one_shot": timing = { kind: "once", at: schedule.nextRunAt ?? after }; break;
    case "interval": {
      const everyMs = Number(schedule.expression);
      if (!Number.isSafeInteger(everyMs) || everyMs < 1_000) throw new Error("Schedule interval is invalid.");
      if (schedule.anchorAt === undefined) throw new Error("Interval schedule has no durable anchor.");
      timing = { kind: "interval", everyMs, anchorAt: schedule.anchorAt };
      break;
    }
    case "cron":
      if (schedule.expression === undefined) throw new Error("Cron schedule has no expression.");
      timing = { kind: "cron", expression: schedule.expression, timezone: schedule.timezone };
      break;
  }
  return nextOccurrence(timing, after);
}

function occurrenceOperationId(scheduleId: string, scheduledAt: number): string {
  return `schedule-${createHash("sha256").update(`${scheduleId}\0${scheduledAt}`).digest("hex").slice(0, 32)}`;
}

function nextScheduleOccurrenceOrUndefined(schedule: ScheduleRecord, after: number): number | undefined {
  try {
    return nextScheduleOccurrence(schedule, after);
  } catch {
    return undefined;
  }
}

function occurrenceExtension(schedule: ScheduleRecord): ScheduleExtensionSnapshot | undefined {
  try {
    return scheduleExtensionSnapshot(schedule.executionSnapshot);
  } catch { return undefined; }
}

function scheduledRunId(operationId: string): string {
  return scheduleRunIdFromDigest(createHash("sha256").update(operationId).digest("hex"));
}

function failedPreRunHookResult(error: unknown): SchedulePreRunHookResult {
  const message = redactSecrets(error instanceof Error ? error.message : "Pre-run hook validation failed.")
    .slice(0, 2_048);
  return {
    status: "failed",
    decision: "block",
    exitCode: null,
    durationMs: 0,
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    aborted: false,
    error: message
  };
}

function durableScriptResult(result: ScheduleScriptExecutionResult): Readonly<Record<string, unknown>> {
  const resultText = result.resultText === undefined
    ? undefined
    : redactSecrets(result.resultText);
  return {
    status: "completed",
    durationMs: Math.max(0, Math.floor(result.durationMs)),
    stderrTruncated: result.stderrTruncated,
    ...(resultText === undefined || resultText === "" ? {} : { resultText })
  };
}

function safeScheduleError(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : "Schedule script execution failed.")
    .slice(0, 2_048);
}

function isRunningScriptDetail(value: unknown): boolean {
  return isRecord(value) && isRecord(value["script"]) && value["script"]["status"] === "running";
}

function listAllScheduleRuns(
  store: OperationalStore,
  scheduleId: string
): ReturnType<OperationalStore["listScheduleRuns"]> {
  const runs: ReturnType<OperationalStore["listScheduleRuns"]> = [];
  for (;;) {
    const page = store.listScheduleRuns(scheduleId, 10_000, runs.length);
    runs.push(...page);
    if (page.length < 10_000) return runs;
  }
}

function findLatestFinishedScheduleRun(
  store: OperationalStore,
  scheduleId: string
): ReturnType<OperationalStore["listScheduleRuns"]>[number] | undefined {
  let offset = 0;
  for (;;) {
    const page = store.listScheduleRuns(scheduleId, 10_000, offset);
    const finished = page.find((run) => run.finishedAt !== undefined);
    if (finished !== undefined || page.length < 10_000) return finished;
    offset += page.length;
  }
}

function activeScheduleRunState(state: string): boolean {
  return state === "queued" || state === "running" || state === "waiting" ||
    state === "retrying" || state === "dispatch_unknown";
}

function isRecoverableScheduleRuntimeStatus(status: string): boolean {
  return status === "running" || status === "preflight_passed";
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function advanceScheduleWithoutSession(
  store: OperationalStore,
  schedule: ScheduleRecord,
  firedAt: number,
  nextRunAt: number | undefined,
  now: number,
  { intervalFromFinish = false, pauseSchedule = false }: { readonly intervalFromFinish?: boolean; readonly pauseSchedule?: boolean }
): void {
  if (store.findPendingScheduleDeletionCleanupForSchedule(schedule.id) !== undefined) return;
  const current = store.findSchedule(schedule.id);
  if (current === undefined) return;
  if (intervalFromFinish) {
    // Only this automatic due occurrence owns the interval. Keep any schedule
    // edits, including a new due time or recurrence published while it ran.
    if (!current.enabled || current.kind !== "interval" || current.nextRunAt !== firedAt) return;
    try {
      if (scheduleExtensionSnapshot(current.executionSnapshot).executionMode !== "script") return;
    } catch {
      return;
    }
    nextRunAt = nextScheduleOccurrenceOrUndefined({ ...current, anchorAt: now }, now);
  } else if (current.revision !== schedule.revision) return;
  store.upsertSchedule(copyScheduleForCoordinator(current, {
    enabled: !pauseSchedule && current.kind !== "one_shot" && current.enabled,
    ...(nextRunAt === undefined ? {} : { nextRunAt }),
    lastRunAt: intervalFromFinish ? Math.max(current.lastRunAt ?? firedAt, firedAt) : firedAt,
    expectedRevision: current.revision,
    now
  }));
}

function copyScheduleForCoordinator(
  schedule: ScheduleRecord,
  patch: {
    readonly enabled: boolean;
    readonly nextRunAt?: number;
    readonly lastRunAt?: number;
    readonly expectedRevision: bigint;
    readonly now: number;
  }
): UpsertScheduleInput {
  return {
    id: schedule.id,
    backendId: schedule.backendId,
    targetId: schedule.targetId,
    sessionMode: schedule.sessionMode,
    ...(schedule.sessionId === undefined ? {} : { sessionId: schedule.sessionId }),
    name: schedule.name,
    kind: schedule.kind,
    ...(schedule.expression === undefined ? {} : { expression: schedule.expression }),
    ...(schedule.anchorAt === undefined ? {} : { anchorAt: schedule.anchorAt }),
    timezone: schedule.timezone,
    enabled: patch.enabled,
    prompt: schedule.prompt,
    executionSnapshot: schedule.executionSnapshot,
    overlapPolicy: schedule.overlapPolicy,
    misfirePolicy: schedule.misfirePolicy,
    ...(patch.nextRunAt === undefined ? {} : { nextRunAt: patch.nextRunAt }),
    ...(patch.lastRunAt === undefined
      ? schedule.lastRunAt === undefined ? {} : { lastRunAt: schedule.lastRunAt }
      : { lastRunAt: patch.lastRunAt }),
    expectedRevision: patch.expectedRevision,
    now: patch.now
  };
}

function scheduleCreationSnapshot(value: unknown): {
  readonly taskModelGroupId?: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly effort?: string;
  readonly fastMode: boolean | "ultrafast";
  readonly permissionMode: PermissionMode;
  readonly planMode: boolean;
} {
  const record = value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const providerId = typeof record["providerId"] === "string" && record["providerId"].length > 0
    ? record["providerId"]
    : undefined;
  const modelId = typeof record["modelId"] === "string" && record["modelId"].length > 0
    ? record["modelId"]
    : undefined;
  const effort = typeof record["effort"] === "string" && record["effort"].length > 0
    ? record["effort"]
    : undefined;
  const permissionMode = record["permissionMode"] === "acceptEdits"
    || record["permissionMode"] === "auto" || record["permissionMode"] === "bypassPermissions"
    ? record["permissionMode"]
    : "ask";
  return {
    ...(providerId === undefined || modelId === undefined ? {} : { providerId, modelId }),
    ...(typeof record["taskModelGroupId"] === "string" ? { taskModelGroupId: record["taskModelGroupId"] } : {}),
    ...(effort === undefined ? {} : { effort }),
    fastMode: record["fastMode"] === "ultrafast" ? "ultrafast" : record["fastMode"] === true,
    permissionMode,
    planMode: record["planMode"] === true
  };
}
