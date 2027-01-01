import type { WorktreeErrorShape } from "./errors.js";

export const MAXIMUM_WORKTREE_SESSION_ID_CHARACTERS = 256;
export const MAXIMUM_WORKTREE_SOURCE_REF_CHARACTERS = 1_024;

export interface WorktreeCallOptions {
  readonly signal?: AbortSignal;
  /** Optional caller-owned check before worktree effects. */
  readonly assertCurrent?: () => void;
  /** Whole-operation wall-clock budget. */
  readonly timeoutMs?: number;
}

interface WorktreeRestoreOptions extends WorktreeCallOptions {
  /** Called under the checkout lock before rebuilding the archive and again before restoring its contents. */
  readonly checkRestoreReferences?: (lease: WorktreeLease) => Promise<"clear" | "in-use" | "unverified">;
}

export interface WorktreeAcquireOptions extends WorktreeRestoreOptions {
  /** Read the task computer's saved branch for a new handoff, after verifying the repository. */
  readonly readHandoffSource?: (repositoryRoot: string) => string | undefined;
  /** Restore only this durable lease, without ever creating a replacement. */
  readonly expectedLease?: WorktreeExactReleaseRequest;
  /** Check that the caller still owns an automatic restore before advancing a rebuilt branch. */
  readonly mayRefreshMergedArchive?: () => boolean;
}

export interface WorktreeInitializeOptions extends WorktreeRestoreOptions {
  /** Product recovery resumes pending release intents after native owners are ready. */
  readonly deferRecycle?: boolean;
  /** Private external-writer owners must retain unclaimed leases until an
   * exact retirement receipt authorizes cleanup; initialization is read-only. */
  readonly preserveUnclaimed?: boolean;
  /** Live Product Sessions whose existing leases must be restored for use. */
  readonly retainSessionIds?: readonly string[];
  /** Archived Product Sessions whose branch/snapshot ownership remains restorable. */
  readonly preserveSessionIds?: readonly string[];
}

export interface WorktreeSuccess<T> {
  readonly ok: true;
  readonly value: T;
}

export interface WorktreeFailure {
  readonly ok: false;
  readonly error: WorktreeErrorShape;
}

export type WorktreeResult<T> = WorktreeSuccess<T> | WorktreeFailure;

export interface WorktreeCwdDetection {
  readonly cwd: string;
  readonly repositoryRoot: string;
  readonly gitCommonDirectory: string;
  readonly currentBranch?: string;
  readonly headCommit: string;
  readonly isLinkedWorktree: boolean;
}

/** Only this server-issued identity travels with an operation or a lease. */
export interface WorktreeSparseProfileSelection {
  readonly id: string;
  readonly revision: string;
}

export interface WorktreeSparseProfileOption extends WorktreeSparseProfileSelection {
  readonly label?: string;
  readonly summary?: string;
  readonly pathCount: number;
}

export interface WorktreeSparseProfiles {
  readonly profiles: readonly WorktreeSparseProfileOption[];
  readonly defaultProfile?: string;
}

export interface WorktreeSourceResolution {
  readonly sparseProfile?: WorktreeSparseProfileSelection;
  readonly ref: string;
  readonly commit: string;
  readonly refreshed: boolean;
  readonly strategy:
    | "explicit"
    | "remote_default_refreshed"
    | "remote_default_local"
    | "current_branch"
    | "local_default"
    | "head";
  readonly remote?: string;
  readonly reason?: string;
}

export interface WorktreeLease {
  /** The slot and source commit exist, but no project files have been checked out. */
  readonly checkoutPending?: true;
  readonly id: string;
  readonly sessionId: string;
  readonly path: string;
  readonly repositoryRoot: string;
  readonly branch: string;
  readonly source: WorktreeSourceResolution;
  readonly acquiredAt: number;
}

export interface WorktreeAcquireRequest {
  readonly worktreeName?: string;
  readonly onDemand?: boolean;
  readonly sessionId: string;
  readonly sparseProfile?: WorktreeSparseProfileSelection;
  /** Repository root or an ordinary directory inside its primary checkout. */
  readonly cwd: string;
  /** Optional commit-ish. Omit to resolve the repository's preferred task base. */
  readonly sourceRef?: string;
  /** Refresh the selected remote tracking branch, or try the remote default when no source was selected. */
  readonly refreshRemote?: boolean;
  /** Resolve a handoff's branch on this computer and report an offline tracking copy explicitly. */
  readonly handoffBase?: true;
}

/** Create a distinct lease from the exact current state of another managed
 * Session checkout. The service resolves the source only from its durable
 * owner record; callers cannot supply an arbitrary filesystem path. */
export interface WorktreeDeriveRequest {
  readonly sessionId: string;
  readonly sourceSessionId: string;
  readonly sourceLeaseId: string;
}

/** Create a distinct lease from an ordinary primary Git checkout selected by
 * a durable product Session/Target owner. Unlike WorktreeDeriveRequest there
 * is no existing managed lease, so the service revalidates the checkout
 * identity and content before and after creating the derived lease. */
export interface WorktreeCheckoutDeriveRequest {
  readonly sessionId: string;
  readonly sourceSessionId: string;
  readonly sourceCwd: string;
}

/** Inspect only the checkout owned by an exact durable Session lease. */
export interface WorktreeRemovalPreviewRequest {
  readonly sessionId: string;
  readonly leaseId: string;
}

export interface WorktreeRemovalPreview {
  readonly gitOperation: boolean;
  readonly state: "active" | "preserved";
  readonly dirty: boolean;
}

export interface WorktreeMergedRefreshNotice {
  readonly worktreePath: string;
  readonly branch: string;
  readonly baseRef: string;
  readonly baseLabel: string;
  readonly head: string;
  readonly previousHead: string;
}

export interface WorktreeAcquisition {
  readonly mergedRefresh?: WorktreeMergedRefreshNotice;
  readonly lease: WorktreeLease;
  readonly existing: boolean;
}

export interface WorktreeRelease {
  readonly status: "destroyed" | "not_found" | "preserved";
  readonly reason?: "branch_changed" | "dirty" | "keep" | "restorable" | "in_use" | "paused" | "retry_pending";
  readonly pathRemoved?: boolean;
  readonly branchPreserved?: boolean;
}

export type WorktreeRecycleState = "retrying" | "waiting" | "paused" | "kept";
export type WorktreeRecycleReason = "pending" | "in_use" | "changed" | "kept" | "integrity" | "storage" | "identity" | "failed";

export interface WorktreeRecyclePolicy {
  readonly generation: string;
  readonly retainForRestore: boolean;
  readonly state: WorktreeRecycleState;
  readonly reason: WorktreeRecycleReason;
  readonly failures: number;
  readonly failedWorkMs: number;
  readonly nextAttemptAt: number;
}

export interface WorktreeRecycleRecord {
  readonly id: string;
  readonly generation: string;
  readonly lease: WorktreeLease;
  readonly state: WorktreeRecycleState;
  readonly reason: WorktreeRecycleReason;
  readonly failures: number;
  readonly nextAttemptAt: number;
  readonly retainForRestore: boolean;
}

export interface WorktreeRecycleControl {
  readonly id: string;
  readonly generation: string;
  readonly action: "retry" | "keep";
}

/** The Product owner must confirm the exact inactive Session and native writer
 * retirement while the physical checkout lock is held. Unknown means wait. */
export type WorktreeRecycleGuard = (lease: WorktreeLease, retainForRestore: boolean) => Promise<boolean>;

export interface WorktreeReleaseOptions extends WorktreeCallOptions {
  /** Retain the exact owner record so the same Session can rebuild this checkout. */
  readonly retainForRestore?: boolean;
  /** Safely delete the temporary managed branch when discarding an unsent provisional worktree with zero commits beyond its source. */
  readonly deleteUnmodifiedBranch?: boolean;
}

export interface WorktreeHibernateOptions extends WorktreeCallOptions {
  readonly requireClean?: boolean;
  /** Automatic project maintenance also protects newly changed files. */
  readonly lastFileActivityCutoff?: number;
  /** Retire an idle runtime only after the checkout passed lossless capture preflight. */
  readonly quiesce?: () => Promise<void>;
  /** Revalidate current task, physical aliases, pending schedules and live owners under the checkout lock. */
  readonly checkReferences: (lease: WorktreeLease) => Promise<boolean>;
}

export interface WorktreeHibernation {
  readonly snapshotHead: string;
  readonly dirtyArchived: boolean;
  readonly alreadyHibernated: boolean;
}

/** Exact durable lease identity used when replaying an already-authorized
 * destructive release. A missing owner is success only when its former path
 * is also absent; a different lease or surviving path fails closed. */
export interface WorktreeExactReleaseRequest {
  readonly checkoutPending?: true;
  readonly sessionId: string;
  readonly leaseId: string;
  readonly path: string;
  readonly repositoryRoot: string;
  readonly branch: string;
  readonly source: WorktreeSourceResolution;
  readonly acquiredAt: number;
}

export interface WorktreeSourceOption {
  readonly ref: string;
  readonly commit: string;
  readonly name: string;
  readonly kind: "local" | "remote";
  readonly current: boolean;
}

export interface WorktreeSweepRecord {
  readonly id: string;
  readonly path: string;
  readonly repositoryRoot: string;
  readonly status: "preserved" | "removed";
  readonly reason?: string;
}

export interface WorktreeInitialization {
  readonly storageRoot: string;
  readonly removed: number;
  readonly preserved: number;
  readonly records: readonly WorktreeSweepRecord[];
}

export interface WorktreeServiceSnapshot {
  readonly initialized: boolean;
  readonly active: readonly WorktreeLease[];
  readonly residualCount: number;
}
