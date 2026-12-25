import {
  reconcileCodeHostSessionReferences,
  sameCodeHostSessionProjection
} from "./projection.js";
import {
  CODE_HOST_PULL_REQUEST_CAPABILITY,
  CodeHostCredentialRejectedError,
  CodeHostProviderRetryableError,
  CodeHostProviderUnavailableError,
  CodeHostPullRequestNotFoundError,
  type CodeHostProjectionRepository,
  type CodeHostProvider,
  type CodeHostProviderResult,
  type CodeHostPullRequestReference,
  type CodeHostSessionProjection,
  type CodeHostSessionReferenceProjection
} from "./types.js";
import { boundedCodeHostChecks, boundedCodeHostHeadBranch, boundedCodeHostPullRequestTitle } from "./validation.js";

export interface CodeHostProjectionCoordinatorOptions {
  readonly repository: CodeHostProjectionRepository;
  readonly providers?: readonly CodeHostProvider[];
  readonly now?: () => number;
  readonly timeToLiveMs?: number;
  readonly closedTimeToLiveMs?: number;
  readonly mergedTimeToLiveMs?: number;
  readonly notFoundTimeToLiveMs?: number;
  readonly clearProjectionOnNotFound?: boolean;
  /** In-memory observations may recheck a preferred provider during a fallback's TTL. */
  readonly recheckPreferredProviders?: boolean;
  readonly failureTimeToLiveMs?: number;
  readonly requestTimeoutMs?: number;
}

export interface CodeHostProjectionRefreshResult {
  readonly projection: CodeHostSessionProjection;
  readonly changed: boolean;
}

export interface CodeHostNegativeObservation {
  readonly referenceKey: string;
  readonly notFoundUntil: number;
}

interface ProviderFallback {
  readonly cooldowns: ReadonlyMap<CodeHostProvider, number>;
  readonly preferred: readonly CodeHostProvider[];
}

type AssertReferenceCurrent = (reference?: CodeHostPullRequestReference) => void;

interface SessionRefresh {
  readonly lifetime: { retired: boolean };
  readonly references: readonly CodeHostPullRequestReference[];
  readonly assertCurrent?: AssertReferenceCurrent;
  readonly recheck?: CodeHostNegativeObservation;
  readonly request: Promise<CodeHostProjectionRefreshResult>;
}

export class CodeHostProjectionCoordinator {
  private readonly repository: CodeHostProjectionRepository;
  private readonly providers: readonly CodeHostProvider[];
  private readonly now: () => number;
  private readonly timeToLiveMs: number;
  private readonly closedTimeToLiveMs: number;
  private readonly mergedTimeToLiveMs: number;
  private readonly notFoundTimeToLiveMs: number;
  private readonly clearProjectionOnNotFound: boolean;
  private readonly failureTimeToLiveMs: number;
  private readonly requestTimeoutMs: number;
  private readonly fallbacks?: WeakMap<CodeHostSessionReferenceProjection, ProviderFallback>;
  private readonly sessionInflight = new Map<string, SessionRefresh>();

  constructor(options: CodeHostProjectionCoordinatorOptions) {
    this.repository = options.repository;
    this.providers = options.providers ?? [];
    for (const provider of this.providers) {
      if (provider.capability !== CODE_HOST_PULL_REQUEST_CAPABILITY) {
        throw new Error("The code-host Provider advertises an unsupported capability.");
      }
      if (provider.minimumTimeToLiveMs !== undefined) {
        positiveDuration(provider.minimumTimeToLiveMs, "Provider minimum projection TTL");
      }
    }
    this.now = options.now ?? Date.now;
    this.timeToLiveMs = positiveDuration(options.timeToLiveMs ?? 60_000, "projection TTL");
    this.closedTimeToLiveMs = Math.max(
      this.timeToLiveMs,
      positiveDuration(options.closedTimeToLiveMs ?? 30 * 60_000, "closed projection TTL")
    );
    this.mergedTimeToLiveMs = Math.max(
      this.timeToLiveMs,
      positiveDuration(options.mergedTimeToLiveMs ?? 24 * 60 * 60_000, "merged projection TTL")
    );
    this.notFoundTimeToLiveMs = positiveDuration(options.notFoundTimeToLiveMs ?? 30_000, "not-found TTL");
    this.clearProjectionOnNotFound = options.clearProjectionOnNotFound ?? false;
    if (options.recheckPreferredProviders === true) this.fallbacks = new WeakMap();
    this.failureTimeToLiveMs = positiveDuration(options.failureTimeToLiveMs ?? 60_000, "failure TTL");
    this.requestTimeoutMs = positiveDuration(options.requestTimeoutMs ?? 15_000, "request timeout");
  }

  refreshSession(
    sessionOwnerId: string,
    references: readonly CodeHostPullRequestReference[],
    assertCurrent?: AssertReferenceCurrent,
    recheckAfterSignIn?: CodeHostNegativeObservation
  ): Promise<CodeHostProjectionRefreshResult> {
    const pending = this.sessionInflight.get(sessionOwnerId);
    if (pending !== undefined && pending.assertCurrent === assertCurrent
      && pending.recheck?.referenceKey === recheckAfterSignIn?.referenceKey && pending.recheck?.notFoundUntil === recheckAfterSignIn?.notFoundUntil
      && pending.references.length === references.length && pending.references.every((reference, position) => {
        const next = references[position];
        return next !== undefined && reference.key === next.key && reference.webUrl === next.webUrl;
      })) return pending.request;
    const lifetime = pending?.lifetime ?? { retired: false };
    const selected = [...references];
    const start = () => this.refreshSessionUnshared(sessionOwnerId, selected, (reference) => {
      if (lifetime.retired) throw new Error("The code-host Session owner retired.");
      assertCurrent?.(reference);
    }, recheckAfterSignIn);
    const request = (pending === undefined ? start() : pending.request.then(start, start)).finally(() => {
      if (this.sessionInflight.get(sessionOwnerId)?.request === request) this.sessionInflight.delete(sessionOwnerId);
    });
    this.sessionInflight.set(sessionOwnerId, { lifetime, references: selected, assertCurrent, recheck: recheckAfterSignIn, request });
    return request;
  }

  retireSession(sessionOwnerId: string): void {
    const pending = this.sessionInflight.get(sessionOwnerId);
    if (pending !== undefined) pending.lifetime.retired = true;
    this.sessionInflight.delete(sessionOwnerId);
  }

  private async refreshSessionUnshared(
    sessionOwnerId: string,
    references: readonly CodeHostPullRequestReference[],
    assertCurrent: ((reference?: CodeHostPullRequestReference) => void) | undefined,
    recheckAfterSignIn: CodeHostNegativeObservation | undefined
  ): Promise<CodeHostProjectionRefreshResult> {
    assertCurrent?.();
    const before = this.repository.read(sessionOwnerId);
    let current = reconcileCodeHostSessionReferences(before, sessionOwnerId, references);
    if (before !== undefined && this.fallbacks !== undefined) {
      // Reconciliation copies entries. Carry the private cooldown with each unchanged reference.
      const previous = new Map(before.references.map((entry) => [entry.reference.key, entry]));
      for (const entry of current.references) {
        const prior = previous.get(entry.reference.key);
        if (prior === undefined || prior.reference.webUrl !== entry.reference.webUrl) continue;
        const fallback = this.fallbacks.get(prior);
        if (fallback !== undefined) this.fallbacks.set(entry, fallback);
      }
    }
    let changed = !sameCodeHostSessionProjection(before, current);
    if (changed) this.repository.write(current);

    for (const entry of current.references) {
      const assertReferenceCurrent = assertCurrent === undefined ? undefined : () => assertCurrent(entry.reference);
      assertReferenceCurrent?.();
      const recheck = recheckAfterSignIn?.referenceKey === entry.reference.key && entry.projection === undefined
        && entry.notFoundUntil === recheckAfterSignIn.notFoundUntil;
      const refreshed = await this.refreshReference(sessionOwnerId, entry, assertReferenceCurrent, recheck);
      assertReferenceCurrent?.();
      if (refreshed === entry) continue;
      current = {
        ...current,
        references: current.references.map((candidate) => candidate.reference.key === entry.reference.key ? refreshed : candidate)
      };
      this.repository.write(current);
      changed = true;
    }
    return { projection: current, changed };
  }

  private async refreshReference(
    sessionOwnerId: string,
    entry: CodeHostSessionReferenceProjection,
    assertCurrent: (() => void) | undefined,
    recheck: boolean
  ): Promise<CodeHostSessionReferenceProjection> {
    const observedAt = this.now();
    const cached = (entry.freshUntil ?? 0) > observedAt
      || (!recheck && (entry.notFoundUntil ?? 0) > observedAt)
      || (entry.retryAfterUntil ?? 0) > observedAt;
    const fallback = this.fallbacks?.get(entry);
    if (cached && !fallback?.preferred.length) return entry;
    const supporting = this.supportingProviders(entry.reference);
    const providers = cached && fallback !== undefined ? supporting.filter((provider) => fallback.preferred.includes(provider)) : supporting;
    if (providers.length === 0) return entry;
    const unavailable: CodeHostProvider[] = [];
    let rejected = false;
    let provider: CodeHostProvider | undefined;
    let refreshed: CodeHostSessionReferenceProjection;
    try {
      let result: CodeHostProviderResult | undefined;
      for (const candidate of providers) {
        assertCurrent?.();
        // An authenticated refresh must not reset the anonymous endpoint's cooldown.
        if ((fallback?.cooldowns.get(candidate) ?? 0) > observedAt) return entry;
        try {
          result = await withTimeout(
            (signal) => candidate.getPullRequest(entry.reference, { signal, sessionOwnerId }),
            this.requestTimeoutMs
          );
          provider = candidate;
          break;
        } catch (error) {
          if (error instanceof CodeHostProviderUnavailableError) {
            if (error instanceof CodeHostCredentialRejectedError) rejected = true;
            unavailable.push(candidate);
            continue;
          }
          provider = candidate;
          throw error;
        }
      }
      if (result === undefined || provider === undefined) {
        return rejected && entry.projection !== undefined ? { reference: entry.reference } : entry;
      }
      const projection = validatedProviderResult(result, observedAt);
      const baseTimeToLiveMs = projection?.state === "merged"
        ? this.mergedTimeToLiveMs
        : projection?.state === "closed"
          ? this.closedTimeToLiveMs
          : this.timeToLiveMs;
      const timeToLiveMs = Math.max(baseTimeToLiveMs, provider.minimumTimeToLiveMs ?? 0);
      refreshed = {
        reference: entry.reference,
        projection,
        freshUntil: observedAt + timeToLiveMs
      };
    } catch (error) {
      const minimumTimeToLiveMs = provider?.minimumTimeToLiveMs ?? 0;
      if (error instanceof CodeHostPullRequestNotFoundError) {
        const projection = this.clearProjectionOnNotFound ? undefined : entry.projection;
        refreshed = {
          reference: entry.reference,
          ...(projection === undefined ? {} : { projection }),
          notFoundUntil: observedAt + Math.max(
            this.notFoundTimeToLiveMs,
            minimumTimeToLiveMs
          )
        };
      } else {
        const requestedDelay = error instanceof CodeHostProviderRetryableError
          ? error.retryAfterMs ?? 0
          : 0;
        refreshed = {
          reference: entry.reference,
          ...(entry.projection === undefined ? {} : { projection: entry.projection }),
          retryAfterUntil: observedAt + Math.max(this.failureTimeToLiveMs, requestedDelay, minimumTimeToLiveMs)
        };
      }
    }
    if (this.fallbacks !== undefined && provider !== undefined) {
      const cooldowns = new Map(fallback?.cooldowns);
      const deadline = refreshed.freshUntil ?? refreshed.notFoundUntil ?? refreshed.retryAfterUntil;
      if (unavailable.length > 0 && deadline !== undefined) cooldowns.set(provider, deadline);
      if (cooldowns.size > 0) {
        this.fallbacks.set(refreshed, { cooldowns, preferred: refreshed.retryAfterUntil === undefined ? unavailable : [] });
      }
    }
    return refreshed;
  }

  private supportingProviders(reference: CodeHostPullRequestReference): CodeHostProvider[] {
    const supporting: CodeHostProvider[] = [];
    for (const provider of this.providers) {
      try {
        if (provider.supports(reference)) supporting.push(provider);
      } catch {
        // A broken capability probe is isolated like any other provider fault.
      }
    }
    return supporting;
  }
}

function validatedProviderResult(
  value: CodeHostProviderResult,
  observedAt: number
): CodeHostSessionReferenceProjection["projection"] {
  if (value.state !== "open" && value.state !== "closed" && value.state !== "merged") {
    throw new Error("The code-host Provider returned an invalid pull request state.");
  }
  const title = boundedCodeHostPullRequestTitle(value.title);
  const headBranch = boundedCodeHostHeadBranch(value.headBranch);
  const checks = boundedCodeHostChecks(value.checks);
  if (
    typeof value.draft !== "boolean"
    || title === undefined
    || headBranch === undefined
    || (value.unresolvedReviewThreadCount !== undefined && (
      !Number.isSafeInteger(value.unresolvedReviewThreadCount)
      || value.unresolvedReviewThreadCount < 0
      || value.unresolvedReviewThreadCount > 100
    ))
  ) {
    throw new Error("The code-host Provider returned invalid review metadata.");
  }
  return {
    state: value.state,
    draft: value.draft,
    title,
    headBranch,
    ...(typeof value.hasConflicts === "boolean" ? { hasConflicts: value.hasConflicts } : {}),
    ...(value.unresolvedReviewThreadCount === undefined
      ? {}
      : { unresolvedReviewThreadCount: value.unresolvedReviewThreadCount }),
    ...(checks === undefined ? {} : { checks }),
    observedAt
  };
}

async function withTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    return await operation(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

function positiveDuration(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 86_400_000) {
    throw new Error(`The code-host ${label} is invalid.`);
  }
  return value;
}
