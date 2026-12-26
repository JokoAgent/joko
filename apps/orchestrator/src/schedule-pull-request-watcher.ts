import { createHash, randomUUID } from "node:crypto";
import {
  CodeHostProviderRetryableError, CodeHostProviderUnavailableError, CodeHostPullRequestNotFoundError,
  boundedCodeHostChecks, parseCodeHostPullRequestReference,
  type CodeHostProvider, type CodeHostProviderResult, type CodeHostPullRequestReference,
  type CodeHostSessionAuthorization, type CodeHostSessionAuthorizationPort
} from "@joko/code-host";
import { scheduleRunIdFromDigest, type SchedulePullRequestRule } from "@joko/contracts";
import { SCHEDULE_PULL_REQUEST_WATCH_SETTING_KEY, type OperationalStore, type ScheduleRecord } from "@joko/store";
import { scheduleExtensionSnapshot } from "./schedule-extensions.js";
import type { ScheduleCapacityDeferral } from "./scheduler-runtime-state.js";
import type { SessionHost } from "./session-host.js";

const SWEEP_MS = 5_000;
const MIN_RETRIGGER_MS = 60_000;
const DEFAULT_POLL_MS = 60_000;
const MERGE_GRACE_MS = 2 * 60 * 60_000;

export interface TimedPullRequestCheck {
  readonly revision: bigint;
  readonly fire: (check: { readonly succeeded: boolean; readonly durationMs: number }) => Promise<ScheduleRecord | undefined>;
}

interface WatchedSchedule {
  readonly schedule: ScheduleRecord;
  readonly rule: SchedulePullRequestRule;
  readonly reference: CodeHostPullRequestReference;
  readonly identity: string;
  readonly ownerRevision: string;
}

export interface SchedulePullRequestWakeup {
  readonly operationId: string;
  readonly observedAt: number;
  readonly url: string;
  readonly retryAt?: number;
  readonly mergeRequest?: { readonly identity: string; readonly observation: Observation };
}

interface Observation {
  readonly state: CodeHostProviderResult["state"];
  readonly draft: boolean;
  readonly headSha?: string;
  readonly checks?: string;
  readonly checkCounts?: string;
  readonly pipelineId?: string;
  readonly pipelineFinishedAt?: number;
  readonly pipelineStatus?: string;
  readonly blockingDiscussionsResolved?: boolean;
  readonly mergeState?: string;
  readonly hasConflicts?: boolean;
  readonly reviewDecision?: string;
  readonly threads?: number;
  readonly comments?: number;
  readonly reviewComments?: number;
}

interface WatchState {
  readonly format: 1;
  readonly identity: string;
  readonly baseline: Observation;
  readonly lastDispatchedAt?: number;
  readonly pending?: SchedulePullRequestWakeup;
}

// The operational Store materializes undefined fields as null in older rows.
type StoredWatchState = Omit<WatchState, "lastDispatchedAt" | "pending"> & {
  readonly lastDispatchedAt?: number | null;
  readonly pending?: SchedulePullRequestWakeup | null;
};

/** An explicitly saved, enabled task binding authorizes reads of exactly one canonical PR. */
export class SchedulePullRequestAuthorization implements CodeHostSessionAuthorizationPort {
  constructor(
    private readonly store: OperationalStore,
    private readonly host: Pick<SessionHost, "canFollowPullRequestInTask">,
    private readonly now: () => number
  ) {}

  current(scheduleId: string): WatchedSchedule | undefined {
    const schedule = this.store.findSchedule(scheduleId);
    if (schedule === undefined || !schedule.enabled || schedule.sessionMode !== "bound" ||
      schedule.sessionId === undefined || schedule.kind === "one_shot" ||
      this.store.findPendingScheduleDeletionCleanupForSchedule(scheduleId) !== undefined) return undefined;
    const extension = scheduleExtensionSnapshot(schedule.executionSnapshot);
    if (extension.executionMode !== "agent" || extension.followPullRequest === undefined ||
      (extension.expireAt !== undefined && extension.expireAt <= this.now())) return undefined;
    const rule = extension.followPullRequest;
    const reference = parseCodeHostPullRequestReference(rule.url);
    if (reference === undefined || reference.webUrl !== rule.url) return undefined;
    const session = this.store.findSession(schedule.sessionId);
    if (session === undefined || !this.host.canFollowPullRequestInTask(session, "schedule") ||
      !this.store.scheduleMatchesSession(schedule, session.descriptor)) return undefined;
    return {
      schedule, rule, reference,
      identity: JSON.stringify([schedule.createdAt, schedule.sessionId, schedule.backendId, schedule.targetId, rule]),
      ownerRevision: JSON.stringify([String(schedule.revision), session.descriptor.backendId, session.descriptor.binding.generation])
    };
  }

  authorize(scheduleId: string, reference: CodeHostPullRequestReference): CodeHostSessionAuthorization | undefined {
    const current = this.current(scheduleId);
    if (current?.reference.key !== reference.key || current.reference.webUrl !== reference.webUrl) return undefined;
    return { sessionOwnerId: scheduleId, referenceKey: reference.key, ownerRevision: current.ownerRevision };
  }

  isCurrent(authorization: CodeHostSessionAuthorization, reference: CodeHostPullRequestReference): boolean {
    const current = this.authorize(authorization.sessionOwnerId, reference);
    return current?.ownerRevision === authorization.ownerRevision && current.referenceKey === authorization.referenceKey;
  }
}

interface WatcherOptions {
  readonly store: OperationalStore;
  readonly authority: SchedulePullRequestAuthorization;
  readonly providers: readonly CodeHostProvider[];
  readonly now: () => number;
  readonly ownsScheduler: () => boolean;
  readonly endMergedFollow?: (schedule: ScheduleRecord, rule: SchedulePullRequestRule, mergedAt: number) => void;
  readonly onDegraded?: (urls: readonly string[]) => void;
  readonly onPullRequestObserved?: (observation: {
    readonly reference: CodeHostPullRequestReference;
    readonly previousState?: CodeHostProviderResult["state"];
    readonly state: CodeHostProviderResult["state"];
  }) => void;
  readonly dispatch: (schedule: ScheduleRecord, wakeup: SchedulePullRequestWakeup, isCurrent: () => boolean) => Promise<boolean | ScheduleCapacityDeferral>;
}

export class SchedulePullRequestWatcher {
  private readonly nextPoll = new Map<string, {
    readonly identity: string; readonly at: number; readonly baseline: boolean;
    readonly ownerRevision: string; readonly mergedAt?: number; readonly succeeded: boolean;
    readonly mergeRequest?: Observation;
  }>();
  private readonly healthyUrls = new Map<string, string>();
  private running = false;
  private nextSweepAt = 0;
  private lifecycle = new AbortController();

  constructor(private readonly options: WatcherOptions) {}

  isUrlHealthy(url: string): boolean {
    const normalized = url.toLowerCase();
    for (const healthyUrl of this.healthyUrls.values()) {
      if (healthyUrl === normalized) return true;
    }
    return false;
  }

  stop(): void {
    const degraded = [...new Set(this.healthyUrls.values())];
    this.lifecycle.abort();
    this.lifecycle = new AbortController();
    this.nextPoll.clear();
    this.healthyUrls.clear();
    this.nextSweepAt = 0;
    if (degraded.length > 0) this.options.onDegraded?.(degraded);
  }

  async tick(timed?: ReadonlyMap<string, TimedPullRequestCheck>): Promise<void> {
    const at = this.options.now();
    if (this.running || (at < this.nextSweepAt && !timed?.size) || !this.options.ownsScheduler()) return;
    this.nextSweepAt = at + SWEEP_MS;
    this.running = true;
    try { await this.sweep(this.lifecycle.signal, timed); } finally { this.running = false; }
  }

  ownsOccurrence(scheduleId: string, runId: string): boolean {
    const pending = this.options.store.findSetting<StoredWatchState>("service", scheduleId, SCHEDULE_PULL_REQUEST_WATCH_SETTING_KEY)?.value.pending;
    return pending != null && scheduleRunIdFromDigest(createHash("sha256").update(pending.operationId).digest("hex")) === runId;
  }

  private async sweep(signal: AbortSignal, timed?: ReadonlyMap<string, TimedPullRequestCheck>): Promise<void> {
    const enabled = this.options.store.listSchedules({ enabledOnly: true });
    const ids = new Set(enabled.map(schedule => schedule.id));
    for (const id of this.nextPoll.keys()) if (!ids.has(id)) this.nextPoll.delete(id);
    for (const id of this.healthyUrls.keys()) if (!ids.has(id)) this.healthyUrls.delete(id);
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(4, enabled.length) }, async () => {
      while (cursor < enabled.length && !signal.aborted && this.options.ownsScheduler()) {
        const scheduleId = enabled[cursor++]!.id;
        // A bad stored rule, provider failure or changed owner leaves unrelated watches available.
        await this.readAndDispatch(scheduleId, signal, timed?.get(scheduleId)).catch(() => undefined);
      }
    }));
  }

  private async readAndDispatch(scheduleId: string, signal: AbortSignal, timed?: TimedPullRequestCheck): Promise<void> {
    const { store, authority, now, ownsScheduler } = this.options;
    let watched = authority.current(scheduleId);
    if (watched === undefined) {
      this.nextPoll.delete(scheduleId);
      this.healthyUrls.delete(scheduleId);
      return;
    }
    let ownerRevision = watched.ownerRevision;
    const isCurrent = () => !signal.aborted && ownsScheduler() && authority.current(scheduleId)?.ownerRevision === ownerRevision;
    const saved = store.findSetting<StoredWatchState>("service", scheduleId, SCHEDULE_PULL_REQUEST_WATCH_SETTING_KEY)?.value;
    let state: WatchState | undefined;
    if (saved?.format === 1 && saved.identity === watched.identity && saved.baseline != null) {
      const { pending, lastDispatchedAt, ...watch } = saved;
      state = { ...watch, ...(pending == null ? {} : { pending }), ...(lastDispatchedAt == null ? {} : { lastDispatchedAt }) };
    }
    if (state?.pending !== undefined) {
      const committed = store.findOperation(state.pending.operationId) ?? store.findOperation(`${state.pending.operationId}-outcome`);
      if (committed?.status === "completed") {
        const { pending: _accepted, ...settled } = state;
        state = { ...settled, lastDispatchedAt: committed.updatedAt };
        store.setSetting("service", scheduleId, SCHEDULE_PULL_REQUEST_WATCH_SETTING_KEY, state);
      }
    }
    const at = now();
    const poll = this.nextPoll.get(scheduleId);
    const { identity, rule: { url } } = watched;
    const followsGitLabState = watched.rule.change === "any" && watched.reference.webUrl.includes("/-/merge_requests/");
    const wakeup = (observation: Observation): SchedulePullRequestWakeup => ({
      operationId: `pull-request-schedule-${randomUUID()}`, observedAt: now(), url,
      ...(followsGitLabState ? { mergeRequest: { identity, observation } } : {})
    });
    if (poll?.identity !== watched.identity || (poll.baseline && state === undefined) || at >= poll.at
      || (timed?.revision === watched.schedule.revision && poll.ownerRevision !== ownerRevision && poll.succeeded)) {
      const read = await this.readProvider(watched, signal);
      if (!isCurrent()) return;
      let mergeRequest: Observation | undefined;
      if (read.result !== undefined) {
        this.healthyUrls.set(scheduleId, watched.rule.url.toLowerCase());
        const github = watched.reference.host === "github.com";
        const current = observe(read.result, github);
        const previous: Observation | undefined = state?.baseline;
        this.options.onPullRequestObserved?.({
          reference: watched.reference,
          ...(previous === undefined ? {} : { previousState: previous.state }),
          state: current.state
        });
        const pushed = !!previous?.headSha && !!current.headSha && previous.headSha !== current.headSha;
        const baseline = { ...(pushed && !github ? undefined : previous), ...current };
        // A missing GitHub summary is not a change. Never carry it across a push.
        const githubPush = github && pushed;
        if (githubPush) {
          if (current.mergeState === undefined) delete baseline.mergeState;
          if (current.hasConflicts === undefined) delete baseline.hasConflicts;
          if (current.checkCounts === undefined) delete baseline.checkCounts;
          if (current.threads === undefined) delete baseline.threads;
        }
        // A complete rollup supersedes older details. Reappearing details with
        // the same totals must not wake the task a second time.
        if (github && current.checks === undefined && (githubPush || current.checkCounts !== undefined)) delete baseline.checks;
        if (followsGitLabState) mergeRequest = current;
        const terminalAt = current.state === "merged" && (watched.rule.change === "merged" || watched.rule.change === "any")
          ? read.result.activity?.mergedAt
          : current.state === "closed" && followsGitLabState ? read.result.activity?.closedAt : undefined;
        const changed = previous === undefined
          ? terminalAt !== undefined && terminalAt > watched.schedule.createdAt && terminalAt > (watched.schedule.lastRunAt ?? 0)
          : matchesChange(watched.rule, previous, current, github);
        const pending = changed ? wakeup(baseline) : state?.pending;
        if (state === undefined || changed || !equalObservation(baseline, state.baseline)) {
          state = { format: 1, identity: watched.identity, baseline,
            ...(state?.lastDispatchedAt === undefined ? {} : { lastDispatchedAt: state.lastDispatchedAt }),
            ...(pending === undefined ? {} : { pending }) };
          store.setSetting("service", scheduleId, SCHEDULE_PULL_REQUEST_WATCH_SETTING_KEY, state);
        }
      } else {
        const previousUrl = this.healthyUrls.get(scheduleId);
        this.healthyUrls.delete(scheduleId);
        this.options.onDegraded?.([previousUrl ?? watched.rule.url]);
      }
      const mergedAt = read.result?.state === "merged" ? read.result.activity?.mergedAt : undefined;
      this.nextPoll.set(scheduleId, { identity: watched.identity, ownerRevision: watched.ownerRevision,
        succeeded: read.result !== undefined,
        ...(mergeRequest ? { mergeRequest } : {}),
        at: now() + read.delayMs, baseline: state !== undefined, ...(mergedAt === undefined ? {} : { mergedAt }) });
    }
    if (!isCurrent()) return;
    const observed = this.nextPoll.get(scheduleId);
    const mergedAt = observed?.ownerRevision === watched.ownerRevision ? observed.mergedAt : undefined;
    const schedule = watched.schedule;
    // Missing or stale metadata, manual watches and post-merge schedules never expire by inference.
    if (this.options.endMergedFollow && schedule.kind !== "manual" && mergedAt !== undefined && Number.isSafeInteger(mergedAt)
      && mergedAt > schedule.createdAt && mergedAt <= now()
      && (now() - mergedAt >= MERGE_GRACE_MS || store.hasSuccessfulScheduleRunSince(scheduleId, mergedAt))) {
      this.options.endMergedFollow(schedule, watched.rule, mergedAt);
      return;
    }
    if (timed?.revision === schedule.revision) {
      // Only a scheduled check can recover an already actionable open MR.
      // A regular poll still establishes a quiet baseline. Do not treat
      // missing summary fields or a failed read as current work.
      const mr = observed?.ownerRevision === ownerRevision && observed.identity === watched.identity ? observed.mergeRequest : undefined;
      if (followsGitLabState && state && !state.pending && mr?.state === "open" && !mr.draft) {
        const last = store.latestScheduleMergeRequestObservation(scheduleId, watched.identity);
        const work = reconcileMergeRequest(watched.rule, mr, last);
        if (work) {
          state = { ...state, pending: wakeup(work) };
          store.setSetting("service", scheduleId, SCHEDULE_PULL_REQUEST_WATCH_SETTING_KEY, state);
        }
      }
      const succeeded = observed?.identity === identity && observed.ownerRevision === ownerRevision && observed.succeeded;
      const advanced = await timed.fire({ succeeded, durationMs: Math.max(0, now() - at) });
      // Only our own status receipt may advance the revision used to dispatch
      // a change detected by the very same poll. An intervening edit wins.
      if (!advanced || !state?.pending || signal.aborted || !ownsScheduler()) return;
      const latest = authority.current(scheduleId);
      if (!latest || latest.schedule.revision !== advanced.revision || latest.identity !== watched.identity) return;
      watched = latest;
      ownerRevision = latest.ownerRevision;
    }
    const pending = state?.pending;
    if (state === undefined || pending === undefined || !isCurrent() || (pending.retryAt ?? 0) > now() ||
      (state.lastDispatchedAt !== undefined && now() - state.lastDispatchedAt < MIN_RETRIGGER_MS)) return;
    const ownsRule = () => !signal.aborted && ownsScheduler() && authority.current(scheduleId)?.identity === identity;
    const accepted = await this.options.dispatch(watched.schedule, pending, ownsRule);
    if (!accepted || signal.aborted || !ownsScheduler() || authority.current(scheduleId)?.identity !== watched.identity) return;
    const latest = store.findSetting<WatchState>("service", scheduleId, SCHEDULE_PULL_REQUEST_WATCH_SETTING_KEY)?.value;
    if (latest?.pending?.operationId !== pending.operationId) return;
    if (typeof accepted === "object") {
      store.setSetting("service", scheduleId, SCHEDULE_PULL_REQUEST_WATCH_SETTING_KEY, {
        ...latest, pending: { ...pending, retryAt: accepted.retryAt }
      });
      return;
    }
    const { pending: _accepted, ...settled } = latest;
    store.setSetting("service", scheduleId, SCHEDULE_PULL_REQUEST_WATCH_SETTING_KEY, { ...settled, lastDispatchedAt: now() });
  }

  private async readProvider(watched: WatchedSchedule, signal: AbortSignal): Promise<{
    readonly result?: CodeHostProviderResult;
    readonly delayMs: number;
  }> {
    for (const provider of this.options.providers) {
      if (!provider.supports(watched.reference)) continue;
      const delayMs = Math.max(SWEEP_MS, provider.minimumTimeToLiveMs ?? DEFAULT_POLL_MS);
      try {
        const result = await provider.getPullRequest(watched.reference, {
          sessionOwnerId: watched.schedule.id, purpose: "follow", signal
        });
        return { result, delayMs };
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof CodeHostProviderUnavailableError || error instanceof CodeHostPullRequestNotFoundError) continue;
        if (error instanceof CodeHostProviderRetryableError) return { delayMs: Math.max(delayMs, error.retryAfterMs ?? 0) };
        return { delayMs };
      }
    }
    return { delayMs: DEFAULT_POLL_MS };
  }
}

function observe(result: CodeHostProviderResult, github: boolean): Observation {
  const activity = result.activity;
  const counts = github ? boundedCodeHostChecks(result.checks) : result.checks;
  const threads = result.unresolvedReviewThreadCount;
  const threadsKnown = threads !== undefined && (!github || (
    !!activity?.headSha && Number.isSafeInteger(threads) && threads >= 0 && threads <= 100
  ));
  const mergeState = github && activity?.mergeState?.toUpperCase() === "UNKNOWN" ? undefined : activity?.mergeState;
  return {
    state: result.state, draft: result.draft,
    ...(activity?.headSha === undefined ? {} : { headSha: activity.headSha }),
    ...(activity?.checks === undefined ? {} : { checks: JSON.stringify([...activity.checks].sort()) }),
    ...(counts === undefined || (github && !activity?.headSha) ? {} : {
      checkCounts: `${counts.total},${counts.failed},${counts.passed},${counts.pending},${counts.skipped}`
    }),
    ...(activity?.pipelineId === undefined ? {} : { pipelineId: activity.pipelineId }),
    ...(activity?.pipelineFinishedAt === undefined ? {} : { pipelineFinishedAt: activity.pipelineFinishedAt }),
    ...(activity?.pipelineStatus === undefined ? {} : { pipelineStatus: activity.pipelineStatus }),
    ...(mergeState === undefined ? {} : { mergeState }),
    ...(result.hasConflicts !== undefined ? { hasConflicts: result.hasConflicts } : {}),
    ...(!github && activity?.blockingDiscussionsResolved !== undefined
      ? { blockingDiscussionsResolved: activity.blockingDiscussionsResolved } : {}),
    ...(activity?.reviewDecision === undefined ? {} : { reviewDecision: activity.reviewDecision }),
    ...(threadsKnown ? { threads } : {}),
    ...(activity?.commentCount === undefined ? {} : { comments: activity.commentCount }),
    ...(activity?.reviewCommentCount === undefined ? {} : { reviewComments: activity.reviewCommentCount })
  };
}

function reconcileMergeRequest(rule: SchedulePullRequestRule, current: Observation, saved: unknown): Observation | undefined {
  const failed = (parseCheckCounts(current.checkCounts)?.[1] ?? 0) > 0;
  const unresolved = (current.threads ?? 0) > 0;
  if (!saved || typeof saved !== "object" || !("state" in saved) || !("draft" in saved)) {
    return current.hasConflicts || failed || unresolved || current.pipelineStatus === "FAILED"
      || current.blockingDiscussionsResolved === false ? current : undefined;
  }
  const previous = saved as Observation;
  if (!matchesChange(rule, previous, current, false) && !(failed && !previous.checkCounts)
    && !(unresolved && previous.threads === undefined)
    && !(current.hasConflicts && previous.hasConflicts === undefined)
    && !(current.blockingDiscussionsResolved === false && previous.blockingDiscussionsResolved === undefined)) return;
  return current.headSha && previous.headSha === current.headSha ? { ...previous, ...current } : current;
}

function parseCheckCounts(value: string | undefined): readonly [number, number, number, number, number] | undefined {
  if (!value) return undefined;
  const parts = value.split(",").map(Number);
  if (parts.length !== 5 || parts.some((entry) => !Number.isFinite(entry))) return undefined;
  return parts as unknown as readonly [number, number, number, number, number];
}

function isNonActionableCiProgress(previousCounts: string | undefined, currentCounts: string | undefined): boolean {
  const prev = parseCheckCounts(previousCounts);
  const next = parseCheckCounts(currentCounts);
  if (prev === undefined || next === undefined) return false;
  const [, oldFailed, , oldPending] = prev;
  const [, failed, , pending] = next;
  return failed === oldFailed && oldPending >= 0 && pending > 0;
}

function matchesChange(rule: SchedulePullRequestRule, previous: Observation, current: Observation, github: boolean): boolean {
  const changed = (key: keyof Observation) => previous[key] !== undefined && current[key] !== undefined && previous[key] !== current[key];
  const pipelineChanged = (["pipelineId", "pipelineFinishedAt", "pipelineStatus"] as const)
    .some(key => current[key] !== undefined && previous[key] !== current[key]);
  // GitLab's job details mirror the totals. A first readable summary fills
  // the baseline. Only the due check can reconcile pre-existing failures.
  const compareRollups = current.checkCounts !== undefined && (!github || previous.checks === undefined || current.checks === undefined);
  const checkActivityChanged = compareRollups
    ? (github || previous.checkCounts !== undefined) && previous.checkCounts !== current.checkCounts
    : (current.checks !== undefined && previous.checks !== current.checks) || changed("checkCounts");
  const checksChanged = checkActivityChanged || pipelineChanged;
  const reviewDecisionChanged = current.reviewDecision !== undefined && previous.reviewDecision !== current.reviewDecision;
  // Only GitHub treats the first verified count (including zero) as review activity.
  const threadsChanged = github ? current.threads !== undefined && previous.threads !== current.threads : changed("threads");
  const review = reviewDecisionChanged || threadsChanged || changed("reviewComments") || changed("blockingDiscussionsResolved");
  const comments = changed("comments");
  const mergeabilityChanged = changed("mergeState") || changed("hasConflicts") ||
    (github && (
      (previous.hasConflicts === undefined && current.hasConflicts === true) ||
      (previous.mergeState === undefined && /^(?:dirty|behind)$/iu.test(current.mergeState ?? ""))
    ));
  const onlyChecksOrMergeabilityChanged =
    !changed("state")
    && !changed("draft")
    && !changed("headSha")
    && !review
    && !comments
    && !pipelineChanged;
  if (previous.draft && current.draft && onlyChecksOrMergeabilityChanged) return false;
  if (onlyChecksOrMergeabilityChanged
    && !mergeabilityChanged
    && checkActivityChanged
    && isNonActionableCiProgress(previous.checkCounts, current.checkCounts)) {
    return false;
  }
  switch (rule.change) {
    case "merged": return previous.state !== "merged" && current.state === "merged";
    // GitHub separates conversation comments from reviews. GitLab reports MR notes.
    case "review": return review || (comments && rule.url.includes("/-/merge_requests/"));
    case "checks": return checksChanged;
    case "any": return review || comments || checksChanged || changed("state") || changed("draft") || changed("headSha") || mergeabilityChanged;
  }
}

function equalObservation(a: Observation, b: Observation): boolean {
  const keys = Object.keys(a) as Array<keyof Observation>;
  return keys.length === Object.keys(b).length && keys.every(key => a[key] === b[key]);
}
