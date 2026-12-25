export const CODE_HOST_PULL_REQUEST_CAPABILITY = "code-host.pull-request" as const;
export const CODE_HOST_SESSION_PROJECTION_SCHEMA_VERSION = 1 as const;
export const CODE_HOST_PULL_REQUEST_TITLE_MAX_LENGTH = 512;
export const CODE_HOST_PULL_REQUEST_HEAD_BRANCH_MAX_LENGTH = 255;

export type CodeHostPullRequestState = "open" | "closed" | "merged";

export interface CodeHostPullRequestChecks {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly pending: number;
  readonly skipped: number;
}

/** Credential-free, normalized identity extracted from user-visible task context. */
export interface CodeHostPullRequestReference {
  readonly key: string;
  readonly host: string;
  readonly repositoryOwner: string;
  readonly repositoryName: string;
  readonly number: number;
  readonly webUrl: string;
}

/** Bounded facts returned by a capability-owned code-host provider. */
export interface CodeHostPullRequestProjection {
  readonly state: CodeHostPullRequestState;
  readonly draft: boolean;
  readonly title: string;
  readonly headBranch: string;
  /** Exact GraphQL review-thread count. Absent when authentication or GraphQL is unavailable. */
  readonly unresolvedReviewThreadCount?: number;
  readonly checks?: CodeHostPullRequestChecks;
  readonly hasConflicts?: boolean;
  readonly observedAt: number;
}

export interface CodeHostSessionReferenceProjection {
  readonly reference: CodeHostPullRequestReference;
  readonly projection?: CodeHostPullRequestProjection;
  readonly freshUntil?: number;
  /** A negative-cache fence for a confirmed missing or inaccessible reference. */
  readonly notFoundUntil?: number;
  /** Service-private transient failure/rate-limit fence; never projected to clients. */
  readonly retryAfterUntil?: number;
}

export interface CodeHostSessionProjection {
  readonly schemaVersion: typeof CODE_HOST_SESSION_PROJECTION_SCHEMA_VERSION;
  readonly sessionOwnerId: string;
  readonly references: readonly CodeHostSessionReferenceProjection[];
}

export interface CodeHostProviderResult {
  readonly state: CodeHostPullRequestState;
  readonly draft: boolean;
  readonly title: string;
  readonly headBranch: string;
  readonly unresolvedReviewThreadCount?: number;
  readonly checks?: CodeHostPullRequestChecks;
  readonly hasConflicts?: boolean;
  /** Additional facts read only for an explicitly configured automation. */
  readonly activity?: CodeHostPullRequestActivity;
  /** Process-local views for explicit, read-only script requests. Never persist or serialize the authority guard. */
  readonly scriptObservation?: CodeHostScriptObservation;
}

export type CodeHostScriptDetailKind = "checks" | "threads" | "comments" | "reviews" | "rules";
export type CodeHostScriptFields = Readonly<Record<string, string | number | boolean>>;
export type CodeHostScriptFact = Readonly<Record<string, string | number | boolean | readonly CodeHostScriptFields[]>> & { readonly id: string };
export interface CodeHostScriptDetails {
  readonly items: readonly CodeHostScriptFact[];
  readonly partial: boolean;
}
export interface CodeHostScriptObservation {
  /** Host-only scope for encrypted change history. Never part of a public snapshot. */
  readonly journalScope?: () => string;
  readonly baseBranch?: string;
  readonly details: Partial<Record<CodeHostScriptDetailKind, CodeHostScriptDetails>>;
  /** Fetch missing pages only on explicit details or changes reads. */
  readonly loadDetails?: (kind: CodeHostScriptDetailKind, signal: AbortSignal, panel: boolean,
    assertAccess?: () => void) => Promise<CodeHostScriptDetails | undefined>;
  readonly generation: number;
  assertCurrent(): void;
}

export interface CodeHostPullRequestActivity {
  readonly headSha?: string;
  readonly mergedAt?: number;
  readonly closedAt?: number;
  readonly pipelineId?: string;
  readonly pipelineFinishedAt?: number;
  readonly pipelineStatus?: string;
  readonly blockingDiscussionsResolved?: boolean;
  readonly checks?: readonly string[];
  readonly mergeState?: string;
  readonly reviewDecision?: string;
  readonly commentCount?: number;
  readonly reviewCommentCount?: number;
}

/**
 * Implementations own credential resolution and outbound policy. Callers never pass
 * tokens, ambient environment values, Backend IDs, or raw message content.
 */
export interface CodeHostProvider {
  readonly capability: typeof CODE_HOST_PULL_REQUEST_CAPABILITY;
  /** Provider-specific lower bound between outbound reads for any result. */
  readonly minimumTimeToLiveMs?: number;
  supports(reference: CodeHostPullRequestReference): boolean;
  getPullRequest(
    reference: CodeHostPullRequestReference,
    options: {
      readonly signal: AbortSignal;
      /** Opaque product owner used to resolve an owner-scoped credential reference. */
      readonly sessionOwnerId: string;
      readonly purpose?: "follow";
      readonly scriptObservation?: boolean;
    }
  ): Promise<CodeHostProviderResult>;
}

export interface CodeHostProjectionRepository {
  read(sessionOwnerId: string): CodeHostSessionProjection | undefined;
  write(projection: CodeHostSessionProjection): void;
}

export class CodeHostPullRequestNotFoundError extends Error {
  constructor() {
    super("The code-host pull request was not found.");
    this.name = "CodeHostPullRequestNotFoundError";
  }
}

export class CodeHostProviderRetryableError extends Error {
  readonly retryAfterMs?: number;

  constructor(retryAfterMs?: number) {
    super("The code-host provider is temporarily unavailable.");
    this.name = "CodeHostProviderRetryableError";
    if (retryAfterMs !== undefined) {
      if (!Number.isSafeInteger(retryAfterMs) || retryAfterMs < 1 || retryAfterMs > 86_400_000) {
        throw new RangeError("The code-host retry delay is invalid.");
      }
      this.retryAfterMs = retryAfterMs;
    }
  }
}

/** The provider has no usable owner-scoped credential; coordinators may try the next provider. */
export class CodeHostProviderUnavailableError extends Error {
  constructor(message = "The code-host provider is unavailable for this owner.") {
    super(message);
    this.name = "CodeHostProviderUnavailableError";
  }
}

/** The current credential was refused for this reference. A missing credential alone is not a rejection. */
export class CodeHostCredentialRejectedError extends CodeHostProviderUnavailableError {}
