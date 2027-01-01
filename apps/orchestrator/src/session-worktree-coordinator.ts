import { lstat, realpath, stat } from "node:fs/promises";
import { JokoError } from "@joko/core";
import { canRememberSource, repositoryPreference } from "./worktree-source-preference.js";
import { worktreeRestoreMessage, type WorktreeRestoreFailureCode } from "@joko/contracts";
import { readWorkerWorkspaceBinding, workerDirectoryCurrent, workerWorkspaceTarget, WORKER_WORKSPACE_PLAN_KEY, WORKER_WORKSPACE_BINDING_KEY,
  type WorkerWorkspaceBinding, type WorkerWorkspacePlan } from "./collaboration-worker-workspace.js";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { SessionWorktreeBinding, TargetDescriptor } from "@joko/core";
import { operationBodyHash, SessionRuntimeHandoffStore, StoreError, type NativeSessionDerivationRecord, type OperationalStore, type StoredSession, type StoredTarget } from "@joko/store";
import type { RemoteGitCheckoutInspection, RemoteGitCheckoutLease, RemoteGitCheckoutPlan } from "@joko/remote-ssh";
import {
  EphemeralWorktreeService,
  ProvisionalWorktreePool,
  WorktreeServiceError,
  normalizeComparablePath,
  readWorktreeBranchStatus,
  resolvePhysicalOrMissingPath,
  sameSparseProfile,
  syncWorktreeBranch,
  type BranchCheckoutAction,
  type ProjectSnapshotOperation,
  type ProjectSnapshotPage,
  type WorktreeAcquisition,
  type WorktreeAutoCleanupPolicy,
  type WorktreeAutoCleanupPolicyPatch,
  type WorktreeBranchStatus,
  type WorktreeBranchSyncResult,
  type WorktreeCallOptions,
  type WorktreeErrorCode,
  type WorktreeLease,
  type WorktreeMergedRefreshNotice,
  type WorktreeRecycleControl,
  type WorktreeRecycleRecord,
  type WorktreeSparseProfiles,
  type WorktreeSourceOption
} from "@joko/worktree";
import { isTargetDeleted } from "@joko/store";
import { isPersonalDevelopmentTarget } from "./personal-development-purpose.js";
import {
  SessionWorktreeCleanupEngine,
  type AutoCleanupMaintenanceOptions,
  type TargetCheckoutReview,
  type DirectCleanupIdleWorktreesResult,
  type TargetWorktreeWorkspaceSummaryResult,
  type TargetCheckoutResult,
  type WorktreeCleanupOverviewResult
} from "./session-worktree-cleanup.js";

import type { WorkspaceRegistration, WorkspaceService } from "./workspace-service.js";
import { matchesRemoteWorktreeTargetRevision } from "./ssh-worktree-rename-authority.js";
import {
  remoteBindingFromLease,
  remoteLeaseFromBinding,
  type RemoteClaudeWorktreeOwner
} from "./remote-claude-worktree-owner.js";

/** Service-scoped durable owner marker written before a scheduled Adapter
 * creation effect. Keeping the key here lets startup retain an otherwise
 * pre-Session lease until SessionHost can reconcile it safely. */
export const SCHEDULED_WORKTREE_OWNER_SETTING_KEY = "scheduler.ephemeral-worktree-owner";
export const WORKTREE_MERGED_REFRESH_NOTICE_SETTING_KEY = "worktree.merged_refresh_notice.v1";

export interface StoredWorktreeMergedRefreshNotice extends WorktreeMergedRefreshNotice {
  readonly version: 1;
  readonly leaseId: string;
  readonly generation: number;
  readonly queueItemId?: string;
}

export function formatWorktreeMergedRefreshNotice(notice: WorktreeMergedRefreshNotice): string {
  return [
    "[Task worktree started fresh]",
    `This task's worktree at ${JSON.stringify(notice.worktreePath)} had been cleaned up. Everything on its branch ${JSON.stringify(notice.branch)} was already included in ${notice.baseLabel} and there were no uncommitted changes, so Joko recreated the worktree and moved the branch to ${notice.baseLabel} (${notice.head.slice(0, 12)}).`,
    `Earlier work on the task branch is already in ${notice.baseLabel}; treat new work on that branch as starting from this base and check the state of any earlier pull request before pushing to it. The previous branch tip was ${notice.previousHead.slice(0, 12)} and remains in the branch reflog.`
  ].join("\n");
}

export function readWorktreeMergedRefreshNotice(
  store: OperationalStore,
  sessionId: string
): StoredWorktreeMergedRefreshNotice | undefined {
  const value = store.findSetting("session", sessionId, WORKTREE_MERGED_REFRESH_NOTICE_SETTING_KEY)?.value;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record["version"] !== 1
    || typeof record["leaseId"] !== "string" || record["leaseId"].length === 0
    || typeof record["generation"] !== "number" || !Number.isSafeInteger(record["generation"]) || record["generation"] < 0
    || typeof record["worktreePath"] !== "string" || record["worktreePath"].length === 0
    || typeof record["branch"] !== "string" || record["branch"].length === 0
    || typeof record["baseRef"] !== "string" || record["baseRef"].length === 0
    || typeof record["baseLabel"] !== "string" || record["baseLabel"].length === 0
    || typeof record["head"] !== "string" || record["head"].length === 0
    || typeof record["previousHead"] !== "string" || record["previousHead"].length === 0
    || (record["queueItemId"] !== undefined && (typeof record["queueItemId"] !== "string" || record["queueItemId"].length === 0))) {
    return undefined;
  }
  return {
    version: 1,
    leaseId: record["leaseId"],
    generation: record["generation"],
    worktreePath: record["worktreePath"],
    branch: record["branch"],
    baseRef: record["baseRef"],
    baseLabel: record["baseLabel"],
    head: record["head"],
    previousHead: record["previousHead"],
    ...(record["queueItemId"] === undefined ? {} : { queueItemId: record["queueItemId"] })
  };
}

export function clearWorktreeMergedRefreshNotice(store: OperationalStore, sessionId: string): void {
  store.deleteSetting("session", sessionId, WORKTREE_MERGED_REFRESH_NOTICE_SETTING_KEY);
}

export function claimWorktreeMergedRefreshNotice(
  store: OperationalStore,
  session: StoredSession["descriptor"],
  queueItemId: string
): string | undefined {
  return store.transaction((tx) => {
    const notice = readWorktreeMergedRefreshNotice(tx, session.id);
    if (notice === undefined) return undefined;
    if (session.binding.generation < notice.generation
      || session.worktree === undefined
      || session.worktree.remote !== undefined
      || session.worktree.state !== "active"
      || session.worktree.leaseId !== notice.leaseId
      || resolve(session.worktree.path) !== resolve(notice.worktreePath)) {
      clearWorktreeMergedRefreshNotice(tx, session.id);
      return undefined;
    }
    if (notice.queueItemId !== undefined && notice.queueItemId !== queueItemId) return undefined;
    if (notice.queueItemId !== queueItemId) {
      tx.setSetting("session", session.id, WORKTREE_MERGED_REFRESH_NOTICE_SETTING_KEY, {
        ...notice,
        queueItemId
      });
    }
    return formatWorktreeMergedRefreshNotice(notice);
  });
}

export function consumeWorktreeMergedRefreshNotice(
  store: OperationalStore,
  sessionId: string,
  queueItemId: string
): void {
  const notice = readWorktreeMergedRefreshNotice(store, sessionId);
  if (notice?.queueItemId !== queueItemId) return;
  clearWorktreeMergedRefreshNotice(store, sessionId);
}

export function releaseUndispatchedWorktreeMergedRefreshNotice(
  store: OperationalStore,
  sessionId: string,
  queueItemId: string
): void {
  const notice = readWorktreeMergedRefreshNotice(store, sessionId);
  if (notice?.queueItemId !== queueItemId) return;
  const { queueItemId: _released, ...remaining } = notice;
  store.setSetting("session", sessionId, WORKTREE_MERGED_REFRESH_NOTICE_SETTING_KEY, remaining);
}

export type TargetWorktreeEligibility =
  | "eligible"
  | "not_git_repository"
  | "already_linked"
  | "git_not_found"
  | "unsafe"
  | "unavailable";

export interface TargetWorktreeProbe {
  readonly targetId: string;
  readonly eligibility: TargetWorktreeEligibility;
  readonly repositoryRoot?: string;
  readonly currentBranch?: string;
  readonly headCommit?: string;
  readonly canRefreshRemote: boolean;
}

export interface AcquireSessionWorktreeInput extends WorktreeCallOptions {
  readonly worktreeName?: string;
  readonly handoffBase?: true;
  readonly sessionId: string;
  readonly target: TargetDescriptor;
  readonly onDemand?: boolean;
  readonly sourceRef?: string;
  readonly sparseProfile?: SessionWorktreeBinding["sparseProfile"];
  readonly refreshRemote?: boolean;
}

export interface DeriveSessionWorktreeInput extends WorktreeCallOptions {
  readonly sessionId: string;
  readonly sourceSessionId: string;
}

export interface SessionWorktreeRemovalPreview {
  readonly gitOperation: boolean;
  readonly hasWorktree: boolean;
  readonly dirty: boolean;
}

export interface SessionWorktreeRecycleRecord extends Omit<WorktreeRecycleRecord, "lease" | "retainForRestore"> {
  readonly sessionId: string;
  readonly displayName: string;
  readonly pathDisplay: string;
}

export type SessionWorktreeRecycleSafetyCheck = (sessionId: string, binding: SessionWorktreeBinding) => Promise<boolean>;

type RemoteWorktreeOwnerPort = Pick<RemoteClaudeWorktreeOwner,
  "plan" | "derive" | "inspectExact" | "cleanupPending" | "assertExact" | "assertReleased" | "releaseExact">;

type RestoreOptions = WorktreeCallOptions & {
  readonly startFreshWhenMerged?: boolean;
  /** Only an explicit unarchive can resume registration of a previously activated SSH lease. */
  readonly interruptedSsh?: SessionWorktreeBinding;
};

export class SessionWorktreeCoordinatorError extends Error {
  readonly code: WorktreeErrorCode;

  constructor(code: WorktreeErrorCode) {
    super("The isolated workspace operation could not be completed safely.");
    this.name = "SessionWorktreeCoordinatorError";
    this.code = code;
  }
}

class SessionWorktreeRestoreError extends JokoError {
  constructor(readonly code: WorktreeErrorCode, reason?: unknown) {
    const failure: WorktreeRestoreFailureCode = reason === "in-use" ? "WORKTREE_IN_USE"
      : reason === "references-unverified" ? "WORKTREE_REFERENCES_UNVERIFIED"
      : ["SESSION_CONFLICT", "STATE_CORRUPT", "SOURCE_NOT_FOUND", "PATH_UNSAFE", "REPOSITORY_UNSAFE"].includes(code)
        ? "WORKTREE_STATE_CHANGED" : "WORKTREE_RESTORE_GIT_FAILED";
    super({ code: failure, message: worktreeRestoreMessage(failure), phase: "worktree_restore",
      retryable: false, stateMayHaveChanged: true,
      recovery: "Check the original task and repository before requesting another restore." });
    this.name = "SessionWorktreeRestoreError";
  }
}

/** Owns the cross-store lifecycle for Session-scoped isolated workspaces. */
export class SessionWorktreeCoordinator {
  readonly #store: OperationalStore;
  readonly #workspaces: WorkspaceService;
  readonly #service: EphemeralWorktreeService;
  readonly #pool: ProvisionalWorktreePool;
  readonly #remoteOwner: RemoteWorktreeOwnerPort | undefined;
  readonly #activeBindings = new Map<string, SessionWorktreeBinding>();
  readonly #sendRestores = new Map<string, { manualRestoreRequested: boolean }>();
  readonly #pendingWakeRegistration = new Map<string, SessionWorktreeBinding>();
  #initialized = false;
  #recycleSafetyCheck: SessionWorktreeRecycleSafetyCheck | undefined;
  #recycleTimer: ReturnType<typeof setTimeout> | undefined;
  #recycleFlight: Promise<void> | undefined;
  #recycleStopped = false;
  readonly #recycleAbort = new AbortController();
  readonly #recycleWake = new Set<string>();
  readonly #reconciledRemovedRecycleIds = new Set<string>();
  readonly #cleanup: SessionWorktreeCleanupEngine;
  readonly #policyListeners = new Set<() => void>();

  constructor(options: {
    readonly store: OperationalStore;
    readonly workspaces: WorkspaceService;
    readonly storageRoot: string;
    readonly service?: EphemeralWorktreeService;
    readonly poolOwnerId?: string;
    readonly remoteOwner?: RemoteWorktreeOwnerPort;
  }) {
    this.#store = options.store;
    this.#workspaces = options.workspaces;
    this.#service = options.service ?? new EphemeralWorktreeService({ storageRoot: options.storageRoot, recycle: true });
    this.#remoteOwner = options.remoteOwner;
    this.#pool = new ProvisionalWorktreePool({
      service: this.#service,
      currentOwnerId: () => this.#recycleStopped ? undefined : options.poolOwnerId ?? resolve(options.storageRoot),
      isSessionLive: async (_, lease) => this.#hasPoolReference(lease) || await this.#hasPhysicalLiveReference(lease),
      assertUnused: lease => {
        if (this.#hasPoolReference(lease)) throw new WorktreeServiceError("SESSION_CONFLICT", "The original checkout is in use.");
      }
    });
    this.#cleanup = new SessionWorktreeCleanupEngine({
      store: options.store,
      storageRoot: options.storageRoot,
      service: this.#service,
      isInitialized: () => this.#initialized,
      isStopped: () => this.#recycleStopped,
      activeBindings: () => this.#activeBindings,
      probeTarget: (target) => this.probe(target),
      notifyRecycleOpportunity: (sessionId) => this.notifyRecycleOpportunity(sessionId),
      reconciledRemovedRecycleIds: this.#reconciledRemovedRecycleIds
    });
  }

  async initialize(): Promise<void> {
    if (this.#initialized) return;
    const sessions = this.#store.listSessions({ includeArchived: true, includeDeleted: false })
      .filter((session) => session.descriptor.worktree !== undefined);
    for (const session of this.#store.listSessions({ includeArchived: false, includeDeleted: false })) {
      const binding = readWorkerWorkspaceBinding(this.#store, session.descriptor.id);
      if (binding) await this.registerWorkerWorkspace(binding, session.descriptor.title,
        this.#store.getTarget(session.descriptor.targetId).descriptor.trusted, true);
    }
    const localSessions = sessions.filter((session) => session.descriptor.worktree?.remote === undefined);
    const remoteSessions = sessions.filter((session) => session.descriptor.worktree?.remote !== undefined);
    const scheduledOwnerSessionIds = this.#store.listSettings("service")
      .filter((setting) => setting.key === SCHEDULED_WORKTREE_OWNER_SETTING_KEY)
      .map((setting) => setting.scopeId);
    const pendingDerivationSessionIds = this.#store.listUnadoptedNativeSessionDerivations()
      .filter((record) => record.worktree?.remote === undefined && record.remoteWorktreePlan === undefined)
      .map((record) => record.sessionId);
    const pendingReplacementSessions = this.#store.listPendingPortableReplacementCleanups()
      .filter((record) => record.worktreeState === "pending")
      .map((record) => this.#store.getSession(record.replacedSessionId))
      .filter((session) => session.descriptor.worktree?.remote === undefined);
    const pendingReplacementActiveSessionIds = pendingReplacementSessions
      .filter((session) => session.descriptor.worktree?.state === "active")
      .map((session) => session.descriptor.id);
    const pendingReplacementPreservedSessionIds = pendingReplacementSessions
      .filter((session) => session.descriptor.worktree?.state === "preserved")
      .map((session) => session.descriptor.id);
    // An archive in progress owns the checkout through its cleanup record,
    // even when its physical removal finished before the product commit.
    const pendingArchiveSessionIds = new Set(this.#store.listPendingSessionLifecycleCleanups()
      .filter((cleanup) => cleanup.disposition === "archive" && cleanup.releaseWorktree)
      .map((cleanup) => cleanup.sessionId));
    const liveSessionIds = localSessions
      .filter((session) => !session.descriptor.archived)
      .map((session) => session.descriptor.id);
    const archivedSessionIds = localSessions
      .filter((session) => session.descriptor.archived)
      .map((session) => session.descriptor.id);
    const archivedSessionIdSet = new Set(archivedSessionIds);
    const initialized = await this.#service.initialize({
      checkRestoreReferences: lease => this.#checkRestoreReferences(lease),
      preserveUnclaimed: true,
      deferRecycle: true,
      retainSessionIds: [...new Set([
        ...liveSessionIds,
        ...scheduledOwnerSessionIds.filter((sessionId) => !archivedSessionIdSet.has(sessionId)),
        ...pendingDerivationSessionIds,
        ...pendingReplacementActiveSessionIds
      ])].filter((sessionId) => !pendingArchiveSessionIds.has(sessionId)),
      preserveSessionIds: [...archivedSessionIds, ...pendingReplacementPreservedSessionIds]
    });
    if (!initialized.ok) throw new SessionWorktreeCoordinatorError(initialized.error.code);
    const active = new Map(this.#service.snapshot().active.map((lease) => [lease.sessionId, lease]));
    this.#activeBindings.clear();
    for (const lease of active.values()) {
      this.#activeBindings.set(lease.sessionId, worktreeBindingFor(lease.sessionId, lease));
    }
    for (const session of localSessions) {
      let binding = session.descriptor.worktree!;
      if (binding.checkoutPending) {
        const id = session.descriptor.id;
        const operation = this.#store.findWorktreeActivation(id);
        if (operation) {
          const lease = active.get(id), exact = exactLeaseFor(id, binding);
          const confirmed = lease?.checkoutPending
            ? await this.#service.verifyReservation(exact)
            : await this.#service.verifyActivatedReservation(exact);
          if (!lease || !confirmed.ok) {
            // Keep the unresolved operation and never expose an unverified path.
            this.#activeBindings.delete(id);
            this.#workspaces.unregister(binding.workspaceId);
            continue;
          }
          this.#store.settleWorktreeActivation(id, operation.id, lease.checkoutPending ? "reserved" : "activated");
          binding = this.#store.getSession(id).descriptor.worktree!;
        }
      }
      if (this.#store.findPendingSessionLifecycleCleanup(session.descriptor.id) !== undefined) {
        this.#activeBindings.delete(session.descriptor.id);
        this.#workspaces.unregister(binding.workspaceId);
        continue;
      }
      if (session.descriptor.archived) {
        this.#activeBindings.delete(session.descriptor.id);
        this.#workspaces.unregister(binding.workspaceId);
        if (binding.state !== "preserved") {
          this.#store.updateSessionWorktreeState(session.descriptor.id, "preserved");
        }
        continue;
      }
      const lease = active.get(session.descriptor.id);
      if (lease === undefined || !sameLease(lease, { ...binding, state: "active" })) {
        if (binding.state !== "preserved") {
          this.#store.updateSessionWorktreeState(session.descriptor.id, "preserved");
        }
        continue;
      }
      if (binding.state !== "active") this.#store.updateSessionWorktreeState(session.descriptor.id, "active");
      const activeBinding = this.#store.getSession(session.descriptor.id).descriptor.worktree!;
      this.#activeBindings.set(session.descriptor.id, activeBinding);
      await this.#registerWorkspace(session, activeBinding);
    }
    for (const record of this.#store.listUnadoptedNativeSessionDerivations()) {
      if (record.worktree === undefined || record.worktree.remote !== undefined) continue;
      const lease = active.get(record.sessionId);
      if (lease !== undefined && sameLease(lease, record.worktree)) {
        this.#activeBindings.set(record.sessionId, record.worktree);
      }
    }
    if (this.#remoteOwner !== undefined) {
      for (const session of remoteSessions) {
        const binding = session.descriptor.worktree!;
        const pending = this.#store.findPendingSessionLifecycleCleanup(session.descriptor.id);
        if (session.descriptor.archived || binding.state !== "active"
          || (pending !== undefined && (pending.disposition === "archive" || binding.remote?.binding.kind === "ssh"))) {
          this.#workspaces.unregister(binding.workspaceId);
          continue;
        }
        try {
          await this.#remoteOwner.assertExact(session.descriptor.id, binding);
          await this.#registerWorkspace(session, binding);
          this.#activeBindings.set(session.descriptor.id, binding);
        } catch {
          // An unavailable remote inspection leaves the durable lease intact.
          // A later explicit authority check can recover the registration.
        }
      }
      for (const record of this.#store.listUnadoptedNativeSessionDerivations()) {
        if (record.worktree?.remote === undefined || record.worktree.state !== "active") continue;
        try {
          await this.#remoteOwner.assertExact(record.sessionId, record.worktree);
          this.#activeBindings.set(record.sessionId, record.worktree);
        } catch {
          // Keep the Store receipt for an exact retry; never infer preservation.
        }
      }
    }
    await this.#pool.recover();
    this.#initialized = true;
  }

  async probe(target: TargetDescriptor): Promise<TargetWorktreeProbe> {
    if (target.remoteWorkspace !== undefined) {
      const base: TargetWorktreeProbe = { targetId: target.id, eligibility: "unavailable", canRefreshRemote: false };
      if (target.remoteWorkspace.kind !== "ssh") return base;
      return this.#probeSshTargetHead(target, base);
    }
    const result = await this.#service.detectCwd(target.workspaceRoot);
    if (!result.ok) {
      return {
        targetId: target.id,
        eligibility: probeEligibility(result.error.code),
        canRefreshRemote: false
      };
    }
    return {
      targetId: target.id,
      eligibility: result.value.isLinkedWorktree ? "already_linked" : "eligible",
      repositoryRoot: result.value.repositoryRoot,
      ...(result.value.currentBranch === undefined ? {} : { currentBranch: result.value.currentBranch }),
      headCommit: result.value.headCommit,
      canRefreshRemote: !result.value.isLinkedWorktree
    };
  }

  async sparseProfiles(target: TargetDescriptor, options: WorktreeCallOptions): Promise<WorktreeSparseProfiles & { unavailable?: boolean }> {
    if (!target.trusted || target.remoteWorkspace || target.managed) throw new SessionWorktreeCoordinatorError("REPOSITORY_UNSAFE");
    const result = await this.#service.listSparseProfiles(target.workspaceRoot, options);
    // The Git service converts failed guards to a result. Preserve the caller's authority error.
    options.assertCurrent?.();
    if (result.ok) return result.value;
    if (result.error.code === "REPOSITORY_UNSAFE") return { profiles: [], unavailable: true };
    throw new SessionWorktreeCoordinatorError(result.error.code);
  }

  async listSources(target: TargetDescriptor): Promise<readonly WorktreeSourceOption[]> {
    const result = await this.#service.listSources(target.workspaceRoot);
    if (!result.ok) throw new SessionWorktreeCoordinatorError(result.error.code);
    return result.value;
  }

  async branchStatus(target: TargetDescriptor, sourceRef: string, options?: WorktreeCallOptions): Promise<WorktreeBranchStatus> {
    if (target.remoteWorkspace || !target.trusted) throw new SessionWorktreeCoordinatorError("REPOSITORY_UNSAFE");
    return readWorktreeBranchStatus(target.workspaceRoot, sourceRef, options);
  }

  async syncBranch(target: TargetDescriptor, sourceRef: string, expectedRevision: string, assertCurrent: () => void, rebase = false): Promise<WorktreeBranchSyncResult> {
    if (target.remoteWorkspace || !target.trusted) throw new SessionWorktreeCoordinatorError("REPOSITORY_UNSAFE");
    return syncWorktreeBranch({ cwd: target.workspaceRoot, sourceRef, expectedRevision, assertCurrent, rebase });
  }

  hasReservation(sessionId: string, binding: SessionWorktreeBinding): boolean {
    const active = this.#activeBindings.get(sessionId);
    return this.#initialized && !!active?.checkoutPending && samePersistedBinding(active, binding)
      && !this.#store.findWorktreeActivation(sessionId)
      && this.#service.snapshot().active.some(lease => lease.sessionId === sessionId && sameLease(lease, binding));
  }

  #reservationGuard(session: StoredSession, options: WorktreeCallOptions) {
    this.#requireInitialized();
    const { id, worktree, binding, targetId } = session.descriptor;
    const target = this.#store.getTarget(targetId);
    const conflict = () => new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    if (!worktree?.checkoutPending || !this.hasReservation(id, worktree) || !target.descriptor.trusted || target.descriptor.managed
      || target.descriptor.remoteWorkspace || isTargetDeleted(target)
      || !localPathWithin(worktree.repositoryRoot, target.descriptor.workspaceRoot)) throw conflict();
    const assertCurrent = () => {
      options.signal?.throwIfAborted();
      options.assertCurrent?.();
      const latest = this.#store.getSession(id).descriptor;
      const active = this.#activeBindings.get(id);
      if (!this.#initialized || !active || !samePersistedBinding(active, worktree)
        || latest.archived || latest.deletedAt !== undefined || latest.binding.generation !== binding.generation
        || latest.targetId !== targetId || latest.backendId !== session.descriptor.backendId || !latest.worktree
        || !samePersistedBinding(latest.worktree, worktree) || this.#store.getTarget(targetId).revision !== target.revision
        || this.#store.findPendingSessionLifecycleCleanup(id) || readWorkerWorkspaceBinding(this.#store, id)) throw conflict();
    };
    assertCurrent();
    return { worktree, exact: exactLeaseFor(id, worktree), assertCurrent };
  }

  async verifyReservation(session: StoredSession, options: WorktreeCallOptions = {}): Promise<void> {
    const { exact, assertCurrent } = this.#reservationGuard(session, options);
    const result = await this.#service.verifyReservation(exact, { ...options, assertCurrent });
    assertCurrent();
    if (!result.ok) throw new SessionWorktreeCoordinatorError(result.error.code);
  }

  async queryReservation(session: StoredSession, operation: ProjectSnapshotOperation, args: Readonly<Record<string, unknown>>,
    options: WorktreeCallOptions = {}): Promise<ProjectSnapshotPage> {
    const { exact, assertCurrent } = this.#reservationGuard(session, options);
    const guard = () => {
      assertCurrent();
      if (this.#store.findWorktreeActivation(exact.sessionId)) throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    };
    const result = await this.#service.queryReservation(exact, operation, args, { ...options, assertCurrent: guard });
    guard();
    if (!result.ok) throw new SessionWorktreeCoordinatorError(result.error.code);
    return result.value;
  }

  async activateReservation(session: StoredSession, attemptId: string, options: WorktreeCallOptions): Promise<SessionWorktreeBinding> {
    const { id, binding } = session.descriptor;
    const { worktree, exact, assertCurrent } = this.#reservationGuard(session, options);
    this.#assertCheckoutNotUnderReview(id);
    const claim = this.#store.claimWorktreeActivation(id, worktree, attemptId, binding.generation);
    if (!claim.claimed) throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    const guard = () => {
      assertCurrent();
      this.#assertCheckoutNotUnderReview(id);
      if (this.#store.findWorktreeActivation(id)?.id !== claim.operation.id) throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    };
    const result = await this.#service.activateReservation(exact, { ...options, assertCurrent: guard });
    if (!result.ok) {
      // Only a positively verified original marker permits a new request.
      // An interrupted Git process remains owned by this receipt until recovery.
      const original = await this.#service.verifyReservation(exact);
      if (original.ok) this.#store.settleWorktreeActivation(id, claim.operation.id, "reserved");
      throw new SessionWorktreeCoordinatorError(result.error.code);
    }
    const { checkoutPending: _pending, ...published } = worktree;
    if (!sameLease(result.value, published)) throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    guard();
    try {
      await this.#registerWorkspace(session, published);
      guard();
      this.#store.settleWorktreeActivation(id, claim.operation.id, "activated");
      const next = this.#store.getSession(id).descriptor.worktree!;
      this.#activeBindings.set(id, next);
      return next;
    } catch (error) {
      this.#workspaces.unregister(worktree.workspaceId);
      throw error;
    }
  }

  async verifySparseLease(sessionId: string, binding: SessionWorktreeBinding, assertCurrent: () => void): Promise<void> {
    this.#requireInitialized();
    const result = await this.#service.verifySparseLease(exactLeaseFor(sessionId, binding), { assertCurrent });
    assertCurrent();
    if (!result.ok) throw new SessionWorktreeCoordinatorError(result.error.code);
  }

  async acquire(input: AcquireSessionWorktreeInput): Promise<SessionWorktreeBinding> {
    this.#requireInitialized();
    if ((input.onDemand || input.sparseProfile) && (!input.target.trusted || input.target.remoteWorkspace || input.target.managed)) {
      throw new SessionWorktreeCoordinatorError("REPOSITORY_UNSAFE");
    }
    const result = await this.#pool.acquire({
      ...(input.handoffBase && { handoffBase: true }),
      ...(input.worktreeName !== undefined && { worktreeName: input.worktreeName }),
      ...(input.onDemand && { onDemand: true }),
      ...(input.sparseProfile && { sparseProfile: input.sparseProfile }),
      sessionId: input.sessionId,
      cwd: input.target.workspaceRoot,
      ...(input.sourceRef === undefined ? {} : { sourceRef: input.sourceRef }),
      refreshRemote: input.refreshRemote === true
    }, {
      ...input,
      readHandoffSource: root => {
        input.signal?.throwIfAborted();
        input.assertCurrent?.();
        const target = this.#store.getTarget(input.target.id);
        if (!canRememberSource(target) || !input.target.trusted || input.target.remoteWorkspace || input.target.managed
          || relative(target.descriptor.workspaceRoot, input.target.workspaceRoot) !== "") return undefined;
        return repositoryPreference(this.#store, target, root).preference.sourceRef;
      }
    });
    if (!result.ok) throw new SessionWorktreeCoordinatorError(result.error.code);
    return this.#registerAcquisition(input, input.target, result.value);
  }

  async #registerAcquisition(input: AcquireSessionWorktreeInput | DeriveSessionWorktreeInput,
    target: TargetDescriptor, acquisition: WorktreeAcquisition): Promise<SessionWorktreeBinding> {
    const binding = worktreeBindingFor(input.sessionId, acquisition.lease);
    let registered = false;
    try {
      input.signal?.throwIfAborted();
      input.assertCurrent?.();
      if (!binding.checkoutPending) {
        await this.#workspaces.register({
          id: binding.workspaceId,
          root: binding.path,
          displayName: `${target.displayName} · ${binding.branch}`,
          trusted: target.trusted
        });
        registered = true;
      }
      input.signal?.throwIfAborted();
      input.assertCurrent?.();
    } catch (error) {
      // Registration can outlive the caller. Reclaim only a lease we just
      // created, using a fresh cleanup budget and its exact identity.
      if (!acquisition.existing) {
        if (registered) this.#workspaces.unregister(binding.workspaceId);
        await this.release(input.sessionId, binding).catch(() => undefined);
      }
      throw error;
    }
    this.#activeBindings.set(input.sessionId, binding);
    return binding;
  }

  async derive(input: DeriveSessionWorktreeInput): Promise<SessionWorktreeBinding> {
    this.#requireInitialized();
    const source = this.#store.getSession(input.sourceSessionId);
    const sourceBinding = source.descriptor.worktree;
    if (sourceBinding === undefined || sourceBinding.checkoutPending || sourceBinding.state !== "active") {
      throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    }
    const activeLease = this.#service.snapshot().active.find((lease) => lease.sessionId === input.sourceSessionId);
    if (activeLease === undefined || !sameLease(activeLease, sourceBinding)) {
      throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    }
    const result = await this.#service.derive({
      sessionId: input.sessionId,
      sourceSessionId: input.sourceSessionId,
      sourceLeaseId: sourceBinding.leaseId
    }, input);
    if (!result.ok) throw new SessionWorktreeCoordinatorError(result.error.code);
    const target = this.#store.getTarget(source.descriptor.targetId).descriptor;
    return this.#registerAcquisition(input, target, result.value);
  }

  async deriveFromCheckout(input: DeriveSessionWorktreeInput): Promise<SessionWorktreeBinding | undefined> {
    this.#requireInitialized();
    const source = this.#store.getSession(input.sourceSessionId);
    if (source.descriptor.worktree !== undefined) {
      throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    }
    const target = this.#store.getTarget(source.descriptor.targetId).descriptor;
    if (source.descriptor.remoteWorkspace !== undefined || target.remoteWorkspace !== undefined) return undefined;
    const detection = await this.#service.detectCwd(target.workspaceRoot, input);
    if (!detection.ok) {
      const eligibility = probeEligibility(detection.error.code);
      if (eligibility === "not_git_repository") return undefined;
      throw new SessionWorktreeCoordinatorError(detection.error.code);
    }
    if (detection.value.isLinkedWorktree) {
      throw new SessionWorktreeCoordinatorError("CWD_IS_WORKTREE");
    }
    const result = await this.#service.deriveFromCheckout({
      sessionId: input.sessionId,
      sourceSessionId: input.sourceSessionId,
      sourceCwd: target.workspaceRoot
    }, input);
    if (!result.ok) throw new SessionWorktreeCoordinatorError(result.error.code);
    return this.#registerAcquisition(input, target, result.value);
  }

  /** Read-only remote source probe. The returned full plan must be written to
   * the derivation receipt before acquirePlannedRemoteDerivation is called. */
  async planRemoteDerivation(input: DeriveSessionWorktreeInput): Promise<RemoteGitCheckoutPlan | undefined> {
    this.#requireInitialized();
    const owner = this.#requireRemoteOwner();
    const source = this.#store.getSession(input.sourceSessionId);
    const target = this.#store.getTarget(source.descriptor.targetId);
    const remote = target.descriptor.remoteWorkspace;
    const sourceRemote = source.descriptor.remoteWorkspace;
    if (remote === undefined || sourceRemote === undefined || !sameRemoteWorkspace(sourceRemote, remote)) {
      throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    }
    const sourceBinding = source.descriptor.worktree;
    const sourceLease = sourceBinding === undefined
      ? undefined
      : remoteLeaseFromBinding(input.sourceSessionId, sourceBinding);
    if (sourceBinding !== undefined) await this.assertActiveRemoteWorktree(input.sourceSessionId, sourceBinding, { register: true, signal: input.signal });
    input.signal?.throwIfAborted();
    input.assertCurrent?.();
    return owner.plan({
      target,
      sessionId: input.sessionId,
      sourceSessionId: input.sourceSessionId,
      workspaceId: workspaceIdFor(input.sessionId),
      sourceCwd: sourceBinding?.path ?? remote.workspaceRoot,
      ...(sourceLease === undefined ? {} : { sourceLease }),
      ...(input.signal === undefined ? {} : { signal: input.signal })
    });
  }

  async acquirePlannedRemoteDerivation(plan: RemoteGitCheckoutPlan, assertCurrent?: () => void, signal?: AbortSignal): Promise<SessionWorktreeBinding> {
    this.#requireInitialized();
    this.#assertDurableRemotePlan(plan);
    signal?.throwIfAborted();
    assertCurrent?.();
    const lease = await this.#requireRemoteOwner().derive(plan, signal, assertCurrent);
    signal?.throwIfAborted();
    const binding = remoteBindingFromLease(plan.workspaceId, lease);
    if (!remoteBindingMatchesPlan(binding, plan)) {
      throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    }
    const target = this.#store.getTarget(plan.authority.targetId);
    assertCurrent?.();
    await this.#registerRemoteWorkspace(target, plan.sessionId, binding, `${target.descriptor.displayName} · ${binding.branch}`);
    try { signal?.throwIfAborted(); assertCurrent?.(); }
    catch (error) { this.#workspaces.unregister(binding.workspaceId); throw error; }
    this.#activeBindings.set(plan.sessionId, binding);
    return binding;
  }

  async inspectPlannedRemoteDerivation(plan: RemoteGitCheckoutPlan): Promise<RemoteGitCheckoutInspection> {
    this.#requireInitialized();
    this.#assertDurableRemotePlan(plan);
    return this.#requireRemoteOwner().inspectExact(plan, undefined,
      plan.remote.binding.kind === "ssh" ? this.#unadoptedRemoteReclamationGuard(plan) : undefined);
  }

  async cleanupPendingRemoteDerivation(plan: RemoteGitCheckoutPlan): Promise<"absent" | "released" | "preserved"> {
    this.#requireInitialized();
    this.#assertDurableRemotePlan(plan);
    const outcome = await this.#requireRemoteOwner().cleanupPending(plan, undefined,
      plan.remote.binding.kind === "ssh" ? this.#unadoptedRemoteReclamationGuard(plan) : undefined);
    if (outcome !== "preserved") {
      this.#activeBindings.delete(plan.sessionId);
      this.#workspaces.unregister(plan.workspaceId);
    }
    return outcome;
  }

  async releasePlannedRemoteDerivation(
    plan: RemoteGitCheckoutPlan,
    lease: RemoteGitCheckoutLease
  ): Promise<"released" | "preserved"> {
    this.#requireInitialized();
    this.#assertDurableRemotePlan(plan);
    const binding = remoteBindingFromLease(plan.workspaceId, lease);
    if (!remoteBindingMatchesPlan(binding, plan)) {
      throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    }
    const outcome = await this.#requireRemoteOwner().releaseExact(plan.sessionId, binding, undefined,
      plan.remote.binding.kind === "ssh" ? this.#unadoptedRemoteReclamationGuard(plan) : undefined);
    if (outcome === "released") {
      this.#activeBindings.delete(plan.sessionId);
      this.#workspaces.unregister(plan.workspaceId);
    }
    return outcome;
  }

  /** Prove the remote manifest and checkout under current SSH authority. */
  async assertActiveRemoteWorktree(sessionId: string, expectedBinding: SessionWorktreeBinding,
    options?: { readonly register: boolean; readonly signal?: AbortSignal }): Promise<string> {
    this.#requireInitialized();
    if (expectedBinding.remote === undefined || expectedBinding.state !== "active"
      || expectedBinding.workspaceId !== workspaceIdFor(sessionId)
      || !this.#hasDurableRemoteBinding(sessionId, expectedBinding)) {
      throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    }
    const target = this.#store.getTarget(expectedBinding.remote.targetId);
    const owner = this.#requireRemoteOwner();
    if (options?.signal) await owner.assertExact(sessionId, expectedBinding, options.signal);
    else await owner.assertExact(sessionId, expectedBinding);
    options?.signal?.throwIfAborted();
    if (expectedBinding.remote.binding.kind === "ssh" && this.#store.getTarget(target.descriptor.id).revision !== target.revision) {
      throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    }
    if (options?.register === false) return expectedBinding.path;
    if (!this.#workspaces.listRegistrations().some((registration) =>
      registration.id === expectedBinding.workspaceId)) {
      await this.#registerRemoteWorkspace(target, sessionId, expectedBinding, `${target.descriptor.displayName} · ${expectedBinding.branch}`);
    }
    this.#activeBindings.set(sessionId, expectedBinding);
    return expectedBinding.path;
  }

  #assertDurableRemotePlan(plan: RemoteGitCheckoutPlan): NativeSessionDerivationRecord {
    const receipt = this.#store.listUnadoptedNativeSessionDerivations().find((record) =>
      record.sessionId === plan.sessionId && record.remoteWorktreePlan !== undefined
      && operationBodyHash(record.remoteWorktreePlan) === operationBodyHash(plan));
    if (receipt === undefined) throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    return receipt;
  }

  #unadoptedRemoteReclamationGuard(plan: RemoteGitCheckoutPlan): (() => void) | undefined {
    const receipt = this.#assertDurableRemotePlan(plan);
    if (receipt.state !== "workspace_cleanup_pending" || receipt.worktree !== undefined || receipt.binding !== undefined
      || this.#store.getBackend(receipt.backendId).descriptor.adapterKind !== "claude-agent-sdk-stdio") return undefined;
    const token = receipt.cleanupToken;
    const assertCurrent = (): void => {
      const current = this.#assertDurableRemotePlan(plan);
      const target = this.#store.getTarget(plan.authority.targetId);
      if (token === undefined || current.operationId !== receipt.operationId || current.cleanupToken !== token
        || current.state !== "workspace_cleanup_pending" || current.worktree !== undefined || current.binding !== undefined
        || current.backendId !== target.descriptor.backendId
        || this.#store.getBackend(current.backendId).descriptor.adapterKind !== "claude-agent-sdk-stdio"
        || this.#store.listSessions({ includeArchived: true, includeDeleted: true }).some(session => {
          const worktree = session.descriptor.worktree;
          return session.descriptor.id === plan.sessionId || worktree?.remote !== undefined
            && sameRemoteWorkspace(worktree.remote.binding, plan.remote.binding)
            && (worktree.leaseId === plan.leaseId || worktree.remote.manifestId === plan.manifestId || worktree.path === plan.path);
        })) throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    };
    assertCurrent();
    return assertCurrent;
  }

  #hasDurableRemoteBinding(sessionId: string, expectedBinding: SessionWorktreeBinding): boolean {
    const session = this.#store.listSessions({ includeArchived: true, includeDeleted: true })
      .find((candidate) => candidate.descriptor.id === sessionId);
    if (session?.descriptor.worktree !== undefined
      && samePersistedBinding(session.descriptor.worktree, expectedBinding)) return true;
    return this.#store.listUnadoptedNativeSessionDerivations().some((record) =>
      record.sessionId === sessionId && record.worktree !== undefined
      && samePersistedBinding(record.worktree, expectedBinding));
  }

  #requireRemoteOwner(): RemoteWorktreeOwnerPort {
    if (this.#remoteOwner === undefined) throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    return this.#remoteOwner;
  }

  effectiveTarget(session: StoredSession): TargetDescriptor {
    const target = this.#store.getTarget(session.descriptor.targetId).descriptor;
    const worktree = session.descriptor.worktree;
    if (worktree === undefined) return workerWorkspaceTarget(this.#store, session.descriptor, target);
    if (worktree.state !== "active") throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    if (worktree.remote !== undefined) {
      if (target.remoteWorkspace === undefined || worktree.remote.targetId !== target.id
        || !sameRemoteWorkspace(worktree.remote.binding, target.remoteWorkspace)) {
        throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
      }
      return {
        ...target,
        workspaceRoot: worktree.path,
        remoteWorkspace: { ...target.remoteWorkspace, workspaceRoot: worktree.path }
      };
    }
    return workerWorkspaceTarget(this.#store, session.descriptor, { ...target, workspaceRoot: worktree.path });
  }

  captureRemoteRuntimeCheckout(target: TargetDescriptor): (() => void) | undefined {
    if (target.remoteWorkspace === undefined) return undefined;
    for (const [sessionId, binding] of this.#activeBindings) {
      if (binding.remote?.targetId !== target.id || binding.path !== target.remoteWorkspace.workspaceRoot) continue;
      return () => {
        const current = this.#activeBindings.get(sessionId);
        if (current === undefined || !samePersistedBinding(binding, current)) {
          throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
        }
      };
    }
    return undefined;
  }

  async registerWorkerWorkspace(binding: WorkerWorkspaceBinding, displayName: string, trusted: boolean, restoring = false): Promise<void> {
    const current = () => workerDirectoryCurrent(binding);
    if (!restoring && !current()) throw new StoreError("The selected Worker directory changed.");
    await this.#workspaces.register({ id: binding.workspaceId, root: binding.path, displayName, trusted }, current);
  }

  unregisterWorkerWorkspace(sessionId: string): void {
    const binding = readWorkerWorkspaceBinding(this.#store, sessionId);
    if (binding) this.#workspaces.unregister(binding.workspaceId);
  }

  #workerReferencesLease(leaseId: string): boolean {
    return this.#store.listSettings("service").some(setting => {
      if (setting.key === WORKER_WORKSPACE_BINDING_KEY) {
        const session = this.#store.findSession(setting.scopeId)?.descriptor;
        if (session?.derivationOrigin?.sideChat !== true || session.deletedAt !== undefined) return false;
        const binding = readWorkerWorkspaceBinding(this.#store, session.id);
        return binding?.owner === "side_chat" && binding.inheritedWorktreeLeaseId === leaseId;
      }
      if (setting.key !== WORKER_WORKSPACE_PLAN_KEY) return false;
      const plan = setting.value as WorkerWorkspacePlan;
      if (plan.format !== 1 || plan.createWorktree || plan.inherited?.worktreeLeaseId !== leaseId) return false;
      const worker = this.#store.findCollaborationWorker(setting.scopeId);
      if (!worker) return false;
      if (worker.sessionId) { const session = this.#store.findSession(worker.sessionId); return session !== undefined && session.descriptor.deletedAt === undefined; }
      return worker.status === "provisioning" || worker.status === "dispatch_unknown";
    });
  }

  #reviewUsesCheckout(sessionId: string): boolean {
    return this.#store.listReviewRuns({ sourceSessionId: sessionId, state: "running", limit: 1 }).length > 0;
  }

  #assertCheckoutNotUnderReview(sessionId: string): void {
    if (this.#reviewUsesCheckout(sessionId)) throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
  }

  /** Join an already visible task to its live registration. Never open or restore a checkout for a catalog read. */
  ownsWorkspaceRegistration(session: StoredSession, registration: WorkspaceRegistration): boolean {
    const { id, worktree, targetId, archived, deletedAt } = session.descriptor;
    if (!this.#initialized || archived || deletedAt !== undefined || !registration.trusted) return false;
    const worker = readWorkerWorkspaceBinding(this.#store, id);
    if (registration.id !== (worker?.workspaceId ?? worktree?.workspaceId)) return false;
    const target = this.#store.getTarget(targetId);
    if (!target.descriptor.trusted || isTargetDeleted(target)) return false;
    if (worktree) {
      const active = this.#activeBindings.get(id);
      if (worktree.checkoutPending || worktree.state !== "active" || !active || !samePersistedBinding(active, worktree)) return false;
      if (worktree.remote) {
        return !worker && registration.remote?.targetId === targetId && worktree.remote.targetId === targetId
          && worktree.path === registration.root && !!target.descriptor.remoteWorkspace
          && matchesRemoteWorktreeTargetRevision(this.#store, target, id, worktree)
          && sameRemoteWorkspace(worktree.remote.binding, target.descriptor.remoteWorkspace)
          && sameRemoteWorkspace({ ...worktree.remote.binding, workspaceRoot: worktree.path }, registration.remote.binding);
      }
      if (!this.activeWorkspacePath(id, worktree)) return false;
    }
    if (registration.remote || target.descriptor.remoteWorkspace || session.descriptor.remoteWorkspace) return false;
    if (worker) {
      try { return this.effectiveTarget(session).workspaceRoot === registration.root && worker.path === registration.root; }
      catch { return false; }
    }
    return worktree?.path === registration.root;
  }

  activeWorkspacePath(sessionId: string, expectedBinding: SessionWorktreeBinding): string | undefined {
    if (!this.#initialized) return undefined;
    if (expectedBinding.remote !== undefined || expectedBinding.checkoutPending) return undefined;
    const authoritativeBinding = this.#activeBindings.get(sessionId);
    if (authoritativeBinding === undefined || !samePersistedBinding(authoritativeBinding, expectedBinding)) {
      return undefined;
    }
    const lease = this.#service.snapshot().active.find((candidate) => candidate.sessionId === sessionId);
    if (lease === undefined || !sameLease(lease, expectedBinding)) return undefined;
    return lease.path;
  }

  /** Private exact source lease for an independently owned child checkout. */
  activeSourceLease(sessionId: string, expectedBinding: SessionWorktreeBinding) {
    if (this.activeWorkspacePath(sessionId, expectedBinding) === undefined) return undefined;
    return this.#service.snapshot().active.find(lease => lease.sessionId === sessionId && lease.id === expectedBinding.leaseId);
  }

  async previewRemoval(
    sessionId: string,
    options?: WorktreeCallOptions
  ): Promise<SessionWorktreeRemovalPreview> {
    this.#requireInitialized();
    const session = this.#store.getSession(sessionId);
    const binding = session.descriptor.worktree;
    if (binding === undefined) return Object.freeze({ hasWorktree: false, dirty: false, gitOperation: false });
    if (binding.remote !== undefined) {
      if (binding.remote.binding.kind === "ssh" && session.descriptor.archived && binding.state === "preserved") {
        options?.assertCurrent?.();
        await this.#requireRemoteOwner().assertExact(sessionId, { ...binding, state: "active" }, options?.signal);
        options?.assertCurrent?.();
        if (!this.#hasDurableRemoteBinding(sessionId, binding)) throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
      } else {
        await this.assertActiveRemoteWorktree(sessionId, binding);
      }
      // The remote checkout owner does not expose a read-only dirty preview.
      // Treat it as dirty so a removal never promises a clean discard.
      return Object.freeze({ hasWorktree: true, dirty: true, gitOperation: false });
    }
    const result = await this.#service.previewRemoval({ sessionId, leaseId: binding.leaseId }, options);
    if (!result.ok) throw new SessionWorktreeCoordinatorError(result.error.code);
    const keptArchive = session.descriptor.archived && binding.state === "preserved" && result.value.state === "active"
      && (binding.checkoutPending || this.#isKeptArchiveCheckout(sessionId, binding));
    if (result.value.state !== binding.state && !keptArchive) {
      throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    }
    return Object.freeze({ hasWorktree: true, dirty: result.value.dirty, gitOperation: result.value.gitOperation });
  }

  listRecycleStatus(): readonly SessionWorktreeRecycleRecord[] {
    this.#requireInitialized();
    return this.#service.listRecycleStatus().flatMap(record => {
      if (this.#reconciledRemovedRecycleIds.has(record.id)) return [];
      const session = this.#recycleSession(record);
      if (session === undefined) return [];
      return [{
        id: record.id, generation: record.generation, sessionId: session.descriptor.id,
        displayName: session.descriptor.title, pathDisplay: record.lease.path,
        state: record.state, reason: record.reason, failures: record.failures,
        nextAttemptAt: record.nextAttemptAt
      }];
    });
  }

  setSessionActivityProbe(probe: ((sessionId: string) => boolean) | undefined): void {
    this.#cleanup.setSessionActivityProbe(probe);
  }

  startAutoCleanupMaintenance(options?: AutoCleanupMaintenanceOptions): void {
    this.#requireInitialized();
    this.#cleanup.startAutoCleanupMaintenance(options);
  }

  stopAutoCleanupMaintenance(): void {
    this.#cleanup.stopAutoCleanupMaintenance();
  }

  runAutoCleanupSweep(): Promise<void> {
    this.#requireInitialized();
    return this.#cleanup.runAutoCleanupSweep();
  }

  getAutoCleanupPolicy(): WorktreeAutoCleanupPolicy {
    return this.#cleanup.getAutoCleanupPolicy();
  }

  observeAutoCleanupPolicy(listener: () => void): () => void {
    this.#policyListeners.add(listener);
    return () => { this.#policyListeners.delete(listener); };
  }

  setAutoCleanupPolicy(patch: WorktreeAutoCleanupPolicyPatch): WorktreeAutoCleanupPolicy {
    const initial = this.getAutoCleanupPolicy();
    const policy = this.#cleanup.setAutoCleanupPolicy(patch);
    if (initial.enabled !== policy.enabled || initial.idleDays !== policy.idleDays) {
      for (const listener of this.#policyListeners) listener();
    }
    return policy;
  }

  listCleanupOverview(options?: { readonly targetIds?: readonly string[]; readonly signal?: AbortSignal }): Promise<WorktreeCleanupOverviewResult> {
    this.#requireInitialized();
    return this.#cleanup.listCleanupOverview(options);
  }

  cleanupIdleWorktrees(
    input: { readonly cleanupIds: readonly string[]; readonly allowUnpushed?: boolean; readonly deleteMergedBranches?: boolean },
    options?: { readonly signal?: AbortSignal; readonly assertCurrent?: () => void }
  ): Promise<DirectCleanupIdleWorktreesResult> {
    this.#requireInitialized();
    return this.#cleanup.cleanupIdleWorktrees(input, options);
  }

  getTargetWorkspaceSummary(
    target: TargetDescriptor,
    options?: { readonly signal?: AbortSignal }
  ): Promise<TargetWorktreeWorkspaceSummaryResult> {
    this.#requireInitialized();
    return this.#cleanup.getTargetWorkspaceSummary(target, options);
  }

  async resolveTargetLinkedWorktree(
    target: TargetDescriptor,
    worktreeKey: string,
    options?: {
      readonly signal?: AbortSignal;
      readonly assertCurrent?: () => void;
      readonly validateTarget?: (descriptor: TargetDescriptor) => Promise<void>;
    }
  ): Promise<{ readonly target: StoredTarget; readonly branch: string; readonly headCommit: string; readonly busy: boolean }> {
    this.#requireInitialized();
    const resolved = await this.#cleanup.findTargetLinkedWorktree(target, worktreeKey, { signal: options?.signal });
    const wtComparable = normalizeComparablePath(await resolvePhysicalOrMissingPath(resolved.worktree.path));
    options?.assertCurrent?.();

    for (const candidate of this.#store.listTargets()) {
      if (isTargetDeleted(candidate) || candidate.descriptor.remoteWorkspace !== undefined) continue;
      if (candidate.descriptor.backendId !== target.backendId || isPersonalDevelopmentTarget(candidate)) continue;
      const candidateComparable = normalizeComparablePath(await resolvePhysicalOrMissingPath(candidate.descriptor.workspaceRoot));
      if (candidateComparable === wtComparable) {
        const meta = candidate.metadata && typeof candidate.metadata === "object" && !Array.isArray(candidate.metadata)
          ? candidate.metadata as Record<string, unknown>
          : {};
        const workspaceId = typeof meta["workspaceId"] === "string" && meta["workspaceId"].length > 0
          ? meta["workspaceId"]
          : candidate.descriptor.id;
        await this.#workspaces.register({
          id: workspaceId,
          root: candidate.descriptor.workspaceRoot,
          displayName: candidate.descriptor.displayName,
          trusted: candidate.descriptor.trusted
        });
        options?.assertCurrent?.();
        return {
          target: candidate,
          branch: resolved.worktree.branch,
          headCommit: resolved.worktree.headCommit,
          busy: resolved.busy
        };
      }
    }

    const suffix = worktreeKey.slice(0, 24);
    const id = `target-wt-${suffix}`;
    const workspaceId = `workspace-wt-${suffix}`;
    const displayName = `${target.displayName} · ${resolved.worktree.branch || resolved.worktree.name}`;
    const descriptor: TargetDescriptor = {
      id,
      backendId: target.backendId,
      displayName,
      workspaceRoot: resolved.worktree.path,
      managed: false,
      trusted: target.trusted
    };
    if (options?.validateTarget !== undefined) {
      await options.validateTarget(descriptor);
    }
    options?.assertCurrent?.();
    this.#store.upsertTarget(descriptor, {
      workspaceId,
      linkedWorktreeOfTargetId: target.id
    });
    const stored = this.#store.getTarget(id);
    await this.#workspaces.register({
      id: workspaceId,
      root: stored.descriptor.workspaceRoot,
      displayName: stored.descriptor.displayName,
      trusted: stored.descriptor.trusted
    });
    options?.assertCurrent?.();
    return {
      target: stored,
      branch: resolved.worktree.branch,
      headCommit: resolved.worktree.headCommit,
      busy: resolved.busy
    };
  }

  reviewTargetBranchCheckout(target: TargetDescriptor, sourceRef: string, assertCurrent: () => void,
    signal?: AbortSignal): Promise<TargetCheckoutReview> {
    this.#requireInitialized();
    return this.#cleanup.reviewTargetBranchCheckout(target, sourceRef, assertCurrent, signal);
  }

  applyTargetBranchCheckout(target: TargetDescriptor, action: BranchCheckoutAction, expectedRevision: string,
    assertCurrent: () => void): Promise<TargetCheckoutResult> {
    this.#requireInitialized();
    return this.#cleanup.applyTargetBranchCheckout(target, action, expectedRevision, assertCurrent);
  }

  async controlRecycle(input: WorktreeRecycleControl, options?: WorktreeCallOptions, assertCurrent?: () => void): Promise<SessionWorktreeRecycleRecord | undefined> {
    this.#requireInitialized();
    const record = this.#service.listRecycleStatus().find(candidate => candidate.id === input.id);
    if (record === undefined || this.#recycleSession(record) === undefined) {
      throw new SessionWorktreeCoordinatorError("SOURCE_NOT_FOUND");
    }
    const controlled = await this.#service.controlRecycle(input, options, assertCurrent);
    if (!controlled.ok) throw new SessionWorktreeCoordinatorError(controlled.error.code);
    if (input.action === "retry") {
      await this.#runRecycleMaintenance(input, () => {
        options?.signal?.throwIfAborted();
        assertCurrent?.();
      });
    }
    this.#scheduleRecycleMaintenance();
    return this.listRecycleStatus().find(candidate => candidate.id === input.id);
  }

  /** Starts only after native owners and terminal cleanup are available. */
  startRecycleMaintenance(canRecycle: SessionWorktreeRecycleSafetyCheck): Promise<void> {
    this.#requireInitialized();
    this.#recycleSafetyCheck = canRecycle;
    for (const record of this.#service.listRecycleStatus()) this.#recycleWake.add(record.lease.sessionId);
    return this.#runRecycleMaintenance();
  }

  notifyRecycleOpportunity(sessionId?: string): void {
    if (this.#recycleStopped) return;
    if (sessionId === undefined) {
      for (const record of this.#service.listRecycleStatus()) this.#recycleWake.add(record.lease.sessionId);
    } else this.#recycleWake.add(sessionId);
    this.#scheduleRecycleMaintenance(100);
  }

  #recycleSession(record: WorktreeRecycleRecord): StoredSession | undefined {
    const session = this.#store.listSessions({ includeArchived: true, includeDeleted: true })
      .find(candidate => candidate.descriptor.id === record.lease.sessionId);
    const binding = session?.descriptor.worktree;
    if (session === undefined || binding === undefined || binding.remote !== undefined
      || !sameLease(record.lease, { ...binding, state: "active" })) return undefined;
    if (this.#store.findSetting("service", session.descriptor.id, SCHEDULED_WORKTREE_OWNER_SETTING_KEY) !== undefined) return undefined;
    const cleanup = this.#store.findPendingSessionLifecycleCleanup(session.descriptor.id);
    const ownsLifecycle = cleanup !== undefined && cleanup.releaseWorktree
      && !cleanup.worktreeCompleted && (cleanup.disposition === "archive") === record.retainForRestore;
    if (!session.descriptor.archived && session.descriptor.deletedAt === undefined && !ownsLifecycle) return undefined;
    return session;
  }

  #isKeptArchiveCheckout(sessionId: string, binding: SessionWorktreeBinding): boolean {
    return this.#service.listRecycleStatus().some(record =>
      record.lease.sessionId === sessionId && record.state === "kept" && record.retainForRestore
      && sameLease(record.lease, { ...binding, state: "active" }));
  }

  async #canRecycle(lease: WorktreeLease, retainForRestore: boolean): Promise<boolean> {
    if (this.#recycleStopped) return false;
    const record = this.#service.listRecycleStatus().find(candidate => candidate.id === lease.id);
    if (record === undefined || record.retainForRestore !== retainForRestore) return false;
    const session = this.#recycleSession(record);
    if (session === undefined || this.#recycleSafetyCheck === undefined) return false;
    const safeReferences = (): boolean => {
      const current = this.#recycleSession(record);
      if (current === undefined) return false;
      if (this.#workerReferencesLease(lease.id) || this.#reviewUsesCheckout(lease.sessionId)) return false;
      const cleanup = this.#store.findPendingSessionLifecycleCleanup(lease.sessionId);
      if (cleanup !== undefined && (!cleanup.closeCompleted || !cleanup.nativeCompleted)) return false;
      if (this.#store.listRuns({ sessionId: lease.sessionId, activeOnly: true, limit: 1 }).length > 0) return false;
      if (this.#store.listSettings("service").some(setting => setting.key === SCHEDULED_WORKTREE_OWNER_SETTING_KEY
        && setting.scopeId === lease.sessionId)) return false;
      if (this.#store.listUnadoptedNativeSessionDerivations().some(derivation =>
        derivation.sessionId === lease.sessionId || derivation.sourceSessionId === lease.sessionId)) return false;
      if (this.#store.listPendingPortableReplacementCleanups().some(replacement =>
        replacement.replacedSessionId === lease.sessionId && replacement.nativeState !== "completed")) return false;
      return !this.#store.listSessions({ includeArchived: true, includeDeleted: true }).some(other => {
        if (other.descriptor.id === lease.sessionId || other.descriptor.deletedAt !== undefined || other.descriptor.archived) return false;
        const otherBinding = other.descriptor.worktree;
        if (otherBinding?.remote !== undefined) return false;
        const target = this.#store.getTarget(other.descriptor.targetId).descriptor;
        if (target.remoteWorkspace !== undefined) return false;
        return localPathWithin(lease.path, readWorkerWorkspaceBinding(this.#store, other.descriptor.id)?.path ?? otherBinding?.path ?? target.workspaceRoot);
      });
    };
    if (!safeReferences() || await this.#hasPhysicalLiveReference(lease)) return false;
    let retired = false;
    try { retired = await this.#recycleSafetyCheck(lease.sessionId, session.descriptor.worktree!); }
    catch { return false; }
    return retired && !this.#recycleStopped && safeReferences() && !await this.#hasPhysicalLiveReference(lease);
  }

  #hasPoolReference(lease: WorktreeLease): boolean {
    const { sessionId, path } = lease;
    if (this.#recycleStopped || this.#store.findSession(sessionId) || this.#store.findPendingSessionLifecycleCleanup(sessionId)
      || this.#workerReferencesLease(lease.id) || this.#reviewUsesCheckout(sessionId)
      || new SessionRuntimeHandoffStore(this.#store).hasOpenCreation(sessionId, path)
      || this.#store.listUnadoptedNativeSessionDerivations().some(record => record.sessionId === sessionId
        || record.sourceSessionId === sessionId || record.worktree?.leaseId === lease.id)
      || this.#store.listPendingPortableReplacementCleanups().some(record => record.replacedSessionId === sessionId)) return true;
    for (const [id, binding] of this.#activeBindings) {
      if (id === sessionId ? !sameLease(lease, binding) : !binding.remote && localPathWithin(path, binding.path)) return true;
    }
    if (this.#store.listTargets().some(target => !isTargetDeleted(target) && !target.descriptor.remoteWorkspace
      && localPathWithin(path, target.descriptor.workspaceRoot))) return true;
    return this.#store.listSessions({ includeArchived: true, includeDeleted: false }).some(({ descriptor }) => {
      if (descriptor.worktree?.remote) return false;
      const root = readWorkerWorkspaceBinding(this.#store, descriptor.id)?.path ?? descriptor.worktree?.path;
      return root !== undefined && localPathWithin(path, root);
    });
  }

  #localReferenceRoots(sessionId: string): Set<string> {
    const roots = new Set<string>();
    for (const { descriptor } of this.#store.listSessions({ includeArchived: false, includeDeleted: false })) {
      if (descriptor.id === sessionId || descriptor.worktree?.remote !== undefined) continue;
      const target = this.#store.getTarget(descriptor.targetId).descriptor;
      if (target.remoteWorkspace !== undefined) continue;
      roots.add(readWorkerWorkspaceBinding(this.#store, descriptor.id)?.path ?? descriptor.worktree?.path ?? target.workspaceRoot);
    }
    return roots;
  }

  async #checkRestoreReferences(lease: WorktreeLease): Promise<"clear" | "in-use" | "unverified"> {
    const inUse = () => this.#workerReferencesLease(lease.id) || this.#reviewUsesCheckout(lease.sessionId);
    if (inUse()) return "in-use";
    const roots = this.#localReferenceRoots(lease.sessionId);
    const root = await physicalPath(lease.path);
    for (const other of roots) {
      if (localPathWithin(lease.path, other) || localPathWithin(root, await physicalPath(other))) return "in-use";
    }
    if (inUse()) return "in-use";
    // A task can move while resolving an alias. An unchecked new root must not authorize recovery.
    for (const other of this.#localReferenceRoots(lease.sessionId)) if (!roots.has(other)) return "unverified";
    return "clear";
  }

  async #hasPhysicalLiveReference(lease: WorktreeLease): Promise<boolean> {
    try { return await this.#checkRestoreReferences(lease) !== "clear"; }
    catch { return true; }
  }

  #runRecycleMaintenance(request?: WorktreeRecycleControl, assertCurrent?: () => void): Promise<void> {
    if (this.#recycleFlight !== undefined) return request
      ? this.#recycleFlight.then(() => this.#runRecycleMaintenance(request, assertCurrent)) : this.#recycleFlight;
    if (this.#recycleStopped || this.#recycleSafetyCheck === undefined) return Promise.resolve();
    if (this.#recycleTimer !== undefined) clearTimeout(this.#recycleTimer);
    this.#recycleTimer = undefined;
    const wake = new Set(this.#recycleWake);
    this.#recycleWake.clear();
    const task = (async () => {
      for (const record of this.#service.listRecycleStatus()) {
        const manual = request?.id === record.id && request.generation === record.generation;
        if (manual) wake.add(record.lease.sessionId);
        if (this.#recycleStopped || record.state === "kept" || record.state === "paused"
          || record.state === "waiting" && !wake.has(record.lease.sessionId)
          || record.nextAttemptAt > Date.now() && !wake.has(record.lease.sessionId)
          || this.#recycleSession(record) === undefined) continue;
        const result = await this.#service.retryRecycle(record, async (lease, retain) => {
          if (!await this.#canRecycle(lease, retain)) return false;
          if (manual) assertCurrent?.();
          return true;
        }, { signal: this.#recycleAbort.signal, manual });
        if (!this.#recycleStopped && result.ok && result.value.pathRemoved === true && record.retainForRestore) {
          const session = this.#recycleSession(record);
          if (session !== undefined) {
            const binding = session.descriptor.worktree!;
            this.#activeBindings.delete(session.descriptor.id);
            this.#workspaces.unregister(binding.workspaceId);
            if (binding.state !== "preserved") this.#store.updateSessionWorktreeState(session.descriptor.id, "preserved");
          }
        }
      }
    })().finally(() => {
      this.#recycleFlight = undefined;
      this.#scheduleRecycleMaintenance();
    });
    this.#recycleFlight = task;
    return task;
  }

  #scheduleRecycleMaintenance(delayMs?: number): void {
    if (this.#recycleStopped || this.#recycleSafetyCheck === undefined) return;
    if (this.#recycleTimer !== undefined) {
      if (delayMs === undefined) return;
      clearTimeout(this.#recycleTimer);
      this.#recycleTimer = undefined;
    }
    const eligible = this.#service.listRecycleStatus().filter(record => record.state !== "kept" && record.state !== "paused"
      && this.#recycleSession(record) !== undefined);
    if (eligible.length === 0) return;
    // A bounded metadata opportunity observes writer releases in other processes.
    // Reference waits never consume the removal failure budget.
    const delay = delayMs ?? Math.max(100, Math.min(...eligible.map(record =>
      record.state === "waiting" ? 30_000 : Math.max(0, record.nextAttemptAt - Date.now()))));
    this.#recycleTimer = setTimeout(() => {
      this.#recycleTimer = undefined;
      for (const record of this.#service.listRecycleStatus()) {
        if (record.state === "waiting") this.#recycleWake.add(record.lease.sessionId);
      }
      void this.#runRecycleMaintenance().catch(() => undefined);
    }, delay);
    this.#recycleTimer.unref();
  }

  async release(
    sessionId: string,
    expectedBinding?: SessionWorktreeBinding,
    options?: { readonly retiredCleanupOperationId?: string; readonly deleteUnmodifiedBranch?: boolean;
      readonly parkUnadoptedLeaseId?: string }
  ): Promise<void> {
    this.#requireInitialized();
    const session = this.#store.listSessions({ includeArchived: true, includeDeleted: true })
      .find((candidate) => candidate.descriptor.id === sessionId);
    const persistedBinding = session?.descriptor.worktree;
    const binding = expectedBinding ?? persistedBinding ?? this.#activeBindings.get(sessionId);
    if (binding?.checkoutPending && this.#store.findWorktreeActivation(sessionId)) throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    if (options?.parkUnadoptedLeaseId !== undefined) {
      const leaseId = options.parkUnadoptedLeaseId;
      const owner = () => this.#store.findSetting<{ readonly leaseId?: string; readonly phase?: string }>(
        "service", sessionId, SCHEDULED_WORKTREE_OWNER_SETTING_KEY);
      const original = owner();
      if (session || options.deleteUnmodifiedBranch || options.retiredCleanupOperationId || original?.value.leaseId !== leaseId
        || original.value.phase !== "creating") throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
      // A restart may fall between parking the lease and retiring the scheduler marker.
      if (this.#pool.listPooled().some(entry => entry.lease.sessionId === sessionId && entry.lease.id === leaseId
        && (!expectedBinding || sameLease(entry.lease, expectedBinding)))) return;
      const lease = this.#service.snapshot().active.find(candidate => candidate.sessionId === sessionId);
      const active = this.#activeBindings.get(sessionId);
      if (!lease || lease.id !== leaseId || !binding || !active || !sameLease(lease, binding) || !sameLease(lease, active)) {
        throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
      }
      const assertCurrent = () => {
        if (owner()?.revision !== original.revision || this.#activeBindings.get(sessionId) !== active) {
          throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
        }
      };
      const outcome = await this.#pool.releaseProvisional(lease, { parkForReuse: true, assertCurrent });
      assertCurrent();
      if (outcome.status !== "pooled" && (outcome.status !== "preserved"
        || !["dirty", "keep_sentinel"].includes(outcome.reason) || this.#hasPoolReference(lease))) {
        throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
      }
      this.#activeBindings.delete(sessionId);
      this.#workspaces.unregister(binding.workspaceId);
      this.unregisterWorkerWorkspace(sessionId);
      return;
    }
    const reviewGuard = { assertCurrent: () => this.#assertCheckoutNotUnderReview(sessionId) };
    if (binding !== undefined && binding.remote === undefined) reviewGuard.assertCurrent();
    if (binding?.remote === undefined && binding && this.#workerReferencesLease(binding.leaseId)) {
      if (expectedBinding) throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
      const retained = await this.#service.release(sessionId, { ...reviewGuard, retainForRestore: true }, async lease =>
        lease.id === binding.leaseId && !this.#workerReferencesLease(lease.id));
      if (!retained.ok) throw new SessionWorktreeCoordinatorError(retained.error.code);
      if (retained.value.status !== "preserved"
        || retained.value.pathRemoved === true && this.#workerReferencesLease(binding.leaseId)) {
        throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
      }
      this.#activeBindings.delete(sessionId);
      this.#workspaces.unregister(binding.workspaceId);
      if (persistedBinding && persistedBinding.state !== "preserved") this.#store.updateSessionWorktreeState(sessionId, "preserved");
      this.notifyRecycleOpportunity(sessionId);
      return;
    }
    if (binding?.remote !== undefined) {
      const pending = binding.state === "preserved" && binding.remote.binding.kind === "ssh"
        && expectedBinding === undefined && persistedBinding !== undefined
        ? this.#store.findPendingSessionLifecycleCleanup(sessionId) : undefined;
      const canReconcile = pending?.disposition === "delete" && pending.closeCompleted && pending.nativeCompleted
        && pending.releaseWorktree && !pending.worktreeCompleted;
      if ((binding.state !== "active" && !canReconcile) || !this.#hasDurableRemoteBinding(sessionId, binding)
        || (persistedBinding !== undefined && !samePersistedBinding(persistedBinding, binding))) {
        throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
      }
      const owner = this.#requireRemoteOwner();
      const exactBinding: SessionWorktreeBinding = binding.state === "active" ? binding : { ...binding, state: "active" };
      if (binding.state === "preserved" && !session?.descriptor.archived) {
        // The previous delete already recorded a release. Confirm the manifest without another removal.
        await owner.assertReleased(sessionId, exactBinding);
      } else {
        const outcome = await owner.releaseExact(sessionId, exactBinding);
        if (outcome === "preserved") throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
      }
      this.#activeBindings.delete(sessionId);
      this.#workspaces.unregister(binding.workspaceId);
      if (persistedBinding !== undefined && persistedBinding.state !== "preserved") {
        this.#store.updateSessionWorktreeState(sessionId, "preserved");
      }
      return;
    }
    let result: Awaited<ReturnType<EphemeralWorktreeService["release"]>>;
    if (binding !== undefined) {
      const authoritativeBinding = this.#activeBindings.get(sessionId);
      if (persistedBinding !== undefined && !samePersistedBinding(persistedBinding, binding)) {
        throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
      }
      const pendingCleanup = this.#store.findPendingSessionLifecycleCleanup(sessionId);
      if (expectedBinding === undefined && pendingCleanup?.disposition === "delete"
        && pendingCleanup.closeCompleted && pendingCleanup.nativeCompleted
        && pendingCleanup.releaseWorktree && !pendingCleanup.worktreeCompleted) {
        result = await this.#service.releaseExact(exactLeaseFor(sessionId, binding), { ...reviewGuard, ...(options?.deleteUnmodifiedBranch === true ? { deleteUnmodifiedBranch: true } : {}) });
      } else if (expectedBinding !== undefined) {
        const retiredCleanup = options?.retiredCleanupOperationId === undefined ? undefined : this.#store.findSessionLifecycleCleanup(options.retiredCleanupOperationId);
        const canReconcileReleased = retiredCleanup?.sessionId === sessionId && retiredCleanup.state === "pending"
          && retiredCleanup.closeCompleted && retiredCleanup.nativeCompleted && retiredCleanup.releaseWorktree && !retiredCleanup.worktreeCompleted;
        if (binding.state !== "active" && !canReconcileReleased
          || (authoritativeBinding !== undefined && !samePersistedBinding(authoritativeBinding, binding))) {
          throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
        }
        result = await this.#service.releaseExact(exactLeaseFor(sessionId, binding), { ...reviewGuard, ...(options?.deleteUnmodifiedBranch === true ? { deleteUnmodifiedBranch: true } : {}) });
      } else if (binding.state === "active") {
        const activeLease = this.#service.snapshot().active
          .find((candidate) => candidate.sessionId === sessionId);
        if (authoritativeBinding === undefined
          || !samePersistedBinding(authoritativeBinding, binding)
          || activeLease === undefined
          || !sameLease(activeLease, binding)) {
          throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
        }
        result = await this.#service.release(sessionId, { ...reviewGuard, ...(options?.deleteUnmodifiedBranch === true ? { deleteUnmodifiedBranch: true } : {}) });
      } else {
        if (persistedBinding === undefined) {
          throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
        }
        const preview = await this.#service.previewRemoval({ sessionId, leaseId: binding.leaseId });
        if (!preview.ok) throw new SessionWorktreeCoordinatorError(preview.error.code);
        if (preview.value.state !== "preserved" && !(binding.checkoutPending && preview.value.state === "active")) {
          throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
        }
        result = await this.#service.release(sessionId, { ...reviewGuard, ...(options?.deleteUnmodifiedBranch === true ? { deleteUnmodifiedBranch: true } : {}) });
      }
    } else {
      result = await this.#service.release(sessionId);
    }
    this.notifyRecycleOpportunity(sessionId);
    if (!result.ok) throw new SessionWorktreeCoordinatorError(result.error.code);
    if (expectedBinding !== undefined && result.value.status === "preserved") {
      throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    }
    this.#activeBindings.delete(sessionId);
    this.#workspaces.unregister(binding?.workspaceId ?? workspaceIdFor(sessionId));
    this.unregisterWorkerWorkspace(sessionId);
    // Once a lease is released it must never remain projected as active.
    if (persistedBinding !== undefined && binding !== undefined
      && samePersistedBinding(persistedBinding, binding)
      && persistedBinding.state !== "preserved") {
      this.#store.updateSessionWorktreeState(sessionId, "preserved");
    }
    clearWorktreeMergedRefreshNotice(this.#store, sessionId);
  }

  /** A deleted portable source retains its exact lease until native deletion is confirmed. */
  async releasePortableReplacement(operationId: string): Promise<void> {
    this.#requireInitialized();
    const receipt = this.#store.getPortableReplacementCleanup(operationId);
    if (receipt.nativeState !== "completed" || receipt.worktreeState !== "pending") {
      throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    }
    const session = this.#store.getSession(receipt.replacedSessionId);
    const binding = session.descriptor.worktree;
    if (session.descriptor.deletedAt === undefined || binding === undefined || binding.remote !== undefined) {
      throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    }
    this.#assertCheckoutNotUnderReview(receipt.replacedSessionId);
    const result = await this.#service.releaseExact(exactLeaseFor(receipt.replacedSessionId, binding), { assertCurrent: () => this.#assertCheckoutNotUnderReview(receipt.replacedSessionId) });
    if (!result.ok) throw new SessionWorktreeCoordinatorError(result.error.code);
    if (result.value.status === "preserved") throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    this.#activeBindings.delete(receipt.replacedSessionId);
    this.#workspaces.unregister(binding.workspaceId);
    if (binding.state !== "preserved") {
      this.#store.updateSessionWorktreeState(receipt.replacedSessionId, "preserved");
    }
    clearWorktreeMergedRefreshNotice(this.#store, receipt.replacedSessionId);
  }

  isHibernated(sessionId: string, binding: SessionWorktreeBinding | undefined): boolean {
    if (!this.#initialized || !binding || binding.remote || binding.state !== "preserved") return false;
    const pending = this.#pendingWakeRegistration.get(sessionId);
    return this.#service.isHibernatingExact(exactLeaseFor(sessionId, binding))
      || !!pending && samePersistedBinding(pending, binding)
        && this.#service.snapshot().active.some(lease => lease.sessionId === sessionId && sameLease(lease, { ...binding, state: "active" }));
  }

  /** A bound, idle schedule wakes its original task. Independent schedules,
   * including disabled ones, have no such guarantee. Check both name and real path. */
  async #canHibernate(lease: WorktreeLease, binding: SessionWorktreeBinding): Promise<boolean> {
    const { sessionId } = lease;
    const roots = () => {
      const directories = new Set<string>();
      for (const schedule of this.#store.listSchedules()) {
        if (schedule.sessionId === sessionId && schedule.sessionMode !== "fresh") continue;
        const target = this.#store.getTarget(schedule.targetId).descriptor;
        if (!target.remoteWorkspace) directories.add(target.workspaceRoot);
      }
      for (const workspace of this.#workspaces.listRegistrations()) {
        if (workspace.id !== binding.workspaceId && !workspace.remote) directories.add(workspace.root);
      }
      return directories;
    };
    const safe = () => !this.#recycleStopped && !this.#store.hasWorktreeScheduleExecution(sessionId)
      && !this.#store.findPendingSessionLifecycleCleanup(sessionId) && !this.#store.findPendingScheduleDeletionCleanupForSession(sessionId)
      && !this.#store.listUnadoptedNativeSessionDerivations().some(derivation => derivation.sessionId === sessionId
        || derivation.sourceSessionId === sessionId || derivation.worktree?.leaseId === lease.id)
      && !this.#store.listPendingPortableReplacementCleanups().some(replacement => replacement.replacedSessionId === sessionId)
      && !new SessionRuntimeHandoffStore(this.#store).hasOpenCreation(sessionId, lease.path);
    if (!safe() || await this.#hasPhysicalLiveReference(lease)) return false;
    const checked = roots(), physical = await physicalPath(lease.path);
    for (const other of checked) {
      if (localPathWithin(lease.path, other) || localPathWithin(physical, await physicalPath(other))) return false;
    }
    const result = await this.#cleanup.inspectLiveWorktreeProtection(lease.path, new Map(), { sessionId, leaseId: lease.id });
    return result.protectedReason === null && safe() && [...roots()].every(path => checked.has(path));
  }

  async hibernate(session: StoredSession, options: WorktreeCallOptions & {
    readonly requireClean: boolean;
    readonly lastFileActivityCutoff?: number;
    readonly assertEligible: () => void;
    readonly quiesce: () => Promise<void>;
  }) {
    this.#requireInitialized();
    const { id, worktree: binding, targetId } = session.descriptor;
    const target = this.#store.getTarget(targetId);
    const conflict = () => new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    if (!binding || binding.remote || session.descriptor.archived || session.descriptor.deletedAt !== undefined
      || !target.descriptor.trusted || target.descriptor.remoteWorkspace || isTargetDeleted(target)
      || (binding.state === "active" ? this.activeWorkspacePath(id, binding) === undefined : !this.isHibernated(id, binding))) throw conflict();
    const exact = exactLeaseFor(id, binding);
    const sameOwner = () => {
      const current = this.#store.findSession(id)?.descriptor;
      return !!current && current.targetId === targetId && current.binding.generation === session.descriptor.binding.generation
        && !current.archived && current.deletedAt === undefined && !!current.worktree && samePersistedBinding(current.worktree, binding);
    };
    let verifiedRevision: bigint | undefined;
    const assertCurrent = () => {
      options.signal?.throwIfAborted();
      options.assertCurrent?.();
      if (this.#recycleStopped) throw conflict();
      const revision = this.#store.readRevision();
      if (verifiedRevision !== revision) {
        if (this.#store.getTarget(targetId).revision !== target.revision || !sameOwner()) throw conflict();
        options.assertEligible();
        verifiedRevision = revision;
      }
    };
    assertCurrent();
    let retired = false;
    try {
      const result = await this.#service.hibernateExact(exact, {
        ...options,
        assertCurrent,
        quiesce: async () => {
          assertCurrent();
          await options.quiesce();
          assertCurrent();
          options.assertEligible();
          // A still-open writer must revalidate its original registration.
          this.#workspaces.unregister(binding.workspaceId);
          retired = true;
        },
        checkReferences: async lease => {
          options.assertEligible();
          if (!sameLease(lease, { ...binding, state: "active" }) || !await this.#canHibernate(lease, binding)) return false;
          options.assertEligible();
          return true;
        }
      });
      assertCurrent();
      if (!result.ok) throw new WorktreeServiceError(result.error.code, result.error.message, result.error.details);
      return { ...result.value, binding };
    } finally {
      // Reconcile physical ownership even if the request was cancelled after
      // capture. No second destructive operation is scheduled by this path.
      if (this.#service.isHibernatingExact(exact)) {
        const active = this.#activeBindings.get(id);
        if (active && samePersistedBinding(active, binding)) this.#activeBindings.delete(id);
        if (binding.state === "active" && sameOwner()) {
          this.#store.updateLiveTaskWorktreeState(id, "preserved");
          clearWorktreeMergedRefreshNotice(this.#store, id);
        }
      } else if (retired && binding.state === "active" && sameOwner() && this.activeWorkspacePath(id, binding)
        && !this.#recycleStopped && this.#store.getTarget(targetId).revision === target.revision) {
        await this.#registerWorkspace(session, binding);
      }
    }
  }

  async archive(sessionId: string): Promise<void> {
    this.#requireInitialized();
    const session = this.#store.getSession(sessionId);
    const binding = session.descriptor.worktree;
    if (binding === undefined) return;
    if (binding.checkoutPending && this.#store.findWorktreeActivation(sessionId)) throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    const cleanup = this.#store.findPendingSessionLifecycleCleanup(sessionId);
    const retiredArchiveOperationId = cleanup?.disposition === "archive" && cleanup.releaseWorktree
      && cleanup.closeCompleted && cleanup.nativeCompleted && !cleanup.worktreeCompleted ? cleanup.operationId : undefined;
    if (retiredArchiveOperationId === undefined && (binding.checkoutPending
      ? !this.hasReservation(sessionId, binding) : this.activeWorkspacePath(sessionId, binding) === undefined)) {
      throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    }
    this.#assertCheckoutNotUnderReview(sessionId);
    const assertCurrent = () => {
      this.#assertCheckoutNotUnderReview(sessionId);
      if (retiredArchiveOperationId === undefined) return;
      const current = this.#store.findPendingSessionLifecycleCleanup(sessionId);
      const currentBinding = this.#store.getSession(sessionId).descriptor.worktree;
      if (current === undefined || current.operationId !== retiredArchiveOperationId || !current.closeCompleted || !current.nativeCompleted
        || current.worktreeCompleted || currentBinding === undefined || !samePersistedBinding(currentBinding, binding)) {
        throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
      }
    };
    if (binding.remote !== undefined) {
      if (binding.remote.binding.kind !== "ssh" || retiredArchiveOperationId === undefined) {
        throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
      }
      assertCurrent();
      await this.#requireRemoteOwner().assertExact(sessionId, binding);
      assertCurrent();
      this.#activeBindings.delete(sessionId);
      this.#workspaces.unregister(binding.workspaceId);
      this.#store.updateSessionWorktreeState(sessionId, "preserved");
      return;
    }
    const options = { retainForRestore: true, assertCurrent };
    const result = retiredArchiveOperationId === undefined && !binding.checkoutPending
      ? await this.#service.release(sessionId, options)
      : await this.#service.releaseExact(exactLeaseFor(sessionId, binding), options);
    this.notifyRecycleOpportunity(sessionId);
    assertCurrent();
    if (!result.ok) throw new SessionWorktreeCoordinatorError(result.error.code);
    const released = result.value.status === "preserved" && result.value.reason === "restorable"
      && (binding.checkoutPending || result.value.pathRemoved === true);
    if (!released) {
      if (retiredArchiveOperationId === undefined || result.value.status !== "preserved"
        || result.value.reason !== "keep" || result.value.pathRemoved !== false) {
        throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
      }
      const preview = await this.#service.previewRemoval({ sessionId, leaseId: binding.leaseId }, { assertCurrent });
      assertCurrent();
      if (!preview.ok || preview.value.state !== "active" || !this.#isKeptArchiveCheckout(sessionId, binding)) {
        throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
      }
    }
    this.#activeBindings.delete(sessionId);
    this.#workspaces.unregister(binding.workspaceId);
    if (binding.state !== "preserved") this.#store.updateSessionWorktreeState(sessionId, "preserved");
    clearWorktreeMergedRefreshNotice(this.#store, sessionId);
  }

  async restore(
    sessionId: string,
    options?: RestoreOptions
  ): Promise<WorktreeMergedRefreshNotice | undefined> {
    const pending = this.#sendRestores.get(sessionId);
    if (pending !== undefined && options?.startFreshWhenMerged !== true) pending.manualRestoreRequested = true;
    if (pending !== undefined || options?.startFreshWhenMerged !== true) {
      return this.#restore(sessionId, options);
    }
    const restore = { manualRestoreRequested: false };
    this.#sendRestores.set(sessionId, restore);
    try {
      return await this.#restore(sessionId, options, () => !restore.manualRestoreRequested);
    } finally {
      this.#sendRestores.delete(sessionId);
    }
  }

  async #restore(
    sessionId: string,
    options: RestoreOptions | undefined,
    mayRefresh?: () => boolean
  ): Promise<WorktreeMergedRefreshNotice | undefined> {
    this.#requireInitialized();
    const session = this.#store.getSession(sessionId);
    const binding = session.descriptor.worktree;
    const interrupted = options?.interruptedSsh;
    if (interrupted !== undefined && (binding?.remote?.binding.kind !== "ssh" || binding.state !== "active"
      || !samePersistedBinding(binding, interrupted))) {
      throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    }
    if (binding === undefined) return undefined;
    const waking = !session.descriptor.archived && this.isHibernated(sessionId, binding);
    const target = this.#store.getTarget(session.descriptor.targetId);
    const assertCurrent = (): void => {
      options?.assertCurrent?.();
      const current = this.#store.getSession(sessionId).descriptor;
      if (current.archived !== session.descriptor.archived || current.deletedAt !== session.descriptor.deletedAt
        || current.binding.generation !== session.descriptor.binding.generation
        || current.targetId !== target.descriptor.id || this.#store.getTarget(current.targetId).revision !== target.revision
        || current.worktree === undefined || !samePersistedBinding(current.worktree, binding)) {
        throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
      }
      if (binding.remote !== undefined) {
        options?.signal?.throwIfAborted();
        if (this.#store.findPendingSessionLifecycleCleanup(sessionId) !== undefined) {
          throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
        }
      }
    };
    let mergedRefresh: WorktreeMergedRefreshNotice | undefined;
    if (binding.remote !== undefined) {
      if (binding.remote.binding.kind !== "ssh" || !session.descriptor.archived
        || session.descriptor.deletedAt !== undefined || (binding.state !== "preserved" && interrupted === undefined)) {
        throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
      }
      assertCurrent();
      if (interrupted !== undefined) {
        // A previous attempt in this process may still have the registration.
        this.#activeBindings.delete(sessionId);
        this.#workspaces.unregister(binding.workspaceId);
      }
      await this.#requireRemoteOwner().assertExact(sessionId, { ...binding, state: "active" }, options?.signal);
    } else {
      const result = await this.#service.acquire({
        sessionId,
        cwd: binding.repositoryRoot
      }, {
        ...options,
        expectedLease: exactLeaseFor(sessionId, binding),
        checkRestoreReferences: lease => this.#checkRestoreReferences(lease),
        assertCurrent,
        ...(mayRefresh !== undefined && session.descriptor.archived && binding.state === "preserved"
          && target.descriptor.trusted && target.descriptor.remoteWorkspace === undefined
          ? { mayRefreshMergedArchive: () => mayRefresh() && readWorkerWorkspaceBinding(this.#store, sessionId) === undefined }
          : {})
      });
      if (!result.ok) {
        assertCurrent();
        if (result.error.code === "ABORTED" || result.error.code === "DISPOSED" || result.error.code === "NOT_INITIALIZED") {
          throw new SessionWorktreeCoordinatorError(result.error.code);
        }
        throw new SessionWorktreeRestoreError(result.error.code, result.error.details?.["restoreReason"]);
      }
      if (!sameLease(result.value.lease, { ...binding, state: "active" })) {
        await this.#service.release(sessionId, { retainForRestore: true }).catch(() => undefined);
        throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
      }
      mergedRefresh = result.value.mergedRefresh;
    }
    try {
      assertCurrent();
      await this.#registerWorkspace(session, { ...binding, state: "active" });
      assertCurrent();
      if (waking) this.#store.updateLiveTaskWorktreeState(sessionId, "active");
      else if (binding.state !== "active") this.#store.updateSessionWorktreeState(sessionId, "active");
      if (mergedRefresh !== undefined) {
        this.#store.setSetting("session", sessionId, WORKTREE_MERGED_REFRESH_NOTICE_SETTING_KEY, {
          version: 1,
          leaseId: binding.leaseId,
          generation: session.descriptor.binding.generation,
          ...mergedRefresh
        } satisfies StoredWorktreeMergedRefreshNotice);
      }
      this.#activeBindings.set(sessionId, this.#store.getSession(sessionId).descriptor.worktree!);
      this.#pendingWakeRegistration.delete(sessionId);
      return mergedRefresh;
    } catch (error) {
      clearWorktreeMergedRefreshNotice(this.#store, sessionId);
      this.#workspaces.unregister(binding.workspaceId);
      if (waking) {
        // The exact checkout has already been recovered. Preserve it for an
        // authorized registration retry instead of recapturing changed data.
        this.#pendingWakeRegistration.set(sessionId, binding);
      } else if (binding.remote === undefined) {
        await this.#service.release(sessionId, { retainForRestore: true }).catch(() => undefined);
      }
      this.#activeBindings.delete(sessionId);
      throw error;
    }
  }

  dispose(): void {
    this.#recycleStopped = true;
    this.#policyListeners.clear();
    this.#cleanup.stopAutoCleanupMaintenance();
    this.#recycleAbort.abort();
    if (this.#recycleTimer !== undefined) clearTimeout(this.#recycleTimer);
    this.#service.dispose();
    this.#activeBindings.clear();
  }

  async #registerWorkspace(session: StoredSession, binding: SessionWorktreeBinding): Promise<void> {
    if (binding.checkoutPending) return;
    const target = this.#store.getTarget(session.descriptor.targetId);
    if (binding.remote !== undefined) {
      await this.#registerRemoteWorkspace(target, session.descriptor.id, binding, `${session.descriptor.title} · ${binding.branch}`);
      return;
    }
    await this.#workspaces.register({
      id: binding.workspaceId,
      root: readWorkerWorkspaceBinding(this.#store, session.descriptor.id)?.path ?? binding.path,
      displayName: `${session.descriptor.title} · ${binding.branch}`,
      trusted: target.descriptor.trusted
    });
  }

  async #registerRemoteWorkspace(target: StoredTarget, sessionId: string, binding: SessionWorktreeBinding, displayName: string): Promise<void> {
    const remote = target.descriptor.remoteWorkspace;
    if (remote === undefined || binding.remote === undefined || binding.remote.targetId !== target.descriptor.id
      || !matchesRemoteWorktreeTargetRevision(this.#store, target, sessionId, binding)
      || !sameRemoteWorkspace(binding.remote.binding, remote)
      || binding.state !== "active") {
      throw new SessionWorktreeCoordinatorError("SESSION_CONFLICT");
    }
    await this.#workspaces.register({
      id: binding.workspaceId,
      root: binding.path,
      displayName,
      trusted: target.descriptor.trusted,
      remote: {
        targetId: target.descriptor.id,
        binding: { ...remote, workspaceRoot: binding.path }
      }
    });
  }

  #requireInitialized(): void {
    if (!this.#initialized) throw new SessionWorktreeCoordinatorError("NOT_INITIALIZED");
  }

  async #probeSshTargetHead(target: TargetDescriptor, base: TargetWorktreeProbe): Promise<TargetWorktreeProbe> {
    const remote = target.remoteWorkspace;
    if (remote?.kind !== "ssh") return base;
    const readHead = typeof this.#workspaces.gitHead === "function"
      ? (workspaceId: string, request: { readonly signal: AbortSignal; readonly assertCurrent: () => void }) =>
          this.#workspaces.gitHead(workspaceId, request)
      : typeof this.#workspaces.gitState === "function"
        ? (workspaceId: string, request: { readonly signal: AbortSignal; readonly assertCurrent: () => void }) =>
            this.#workspaces.gitState(workspaceId, request)
        : undefined;
    if (readHead === undefined) return base;

    try {
      const stored = typeof this.#store.findTarget === "function" ? this.#store.findTarget(target.id) : undefined;
      if (stored !== undefined && (stored.descriptor.remoteWorkspace === undefined
        || !sameRemoteWorkspace(stored.descriptor.remoteWorkspace, remote))) {
        return base;
      }
      const metadata = stored?.metadata;
      const metadataWorkspaceId = typeof metadata === "object" && metadata !== null && !Array.isArray(metadata)
        && typeof (metadata as Record<string, unknown>)["workspaceId"] === "string"
        && ((metadata as Record<string, unknown>)["workspaceId"] as string).length > 0
        ? (metadata as Record<string, unknown>)["workspaceId"] as string
        : undefined;

      let workspaceId: string | undefined;
      if (typeof this.#workspaces.listRegistrations === "function") {
        const registrations = this.#workspaces.listRegistrations().filter((registration) =>
          registration.remote?.targetId === target.id
          && sameRemoteWorkspace(registration.remote.binding, remote)
        );
        const matched = metadataWorkspaceId !== undefined
          ? registrations.find((registration) => registration.id === metadataWorkspaceId)
          : registrations.find((registration) => registration.id === target.id)
            ?? registrations.find((registration) => !registration.id.startsWith("worktree-"));
        workspaceId = matched?.id;
      } else {
        workspaceId = metadataWorkspaceId ?? target.id;
      }
      if (workspaceId === undefined) return base;

      const controller = new AbortController();
      const assertCurrent = (): void => {
        controller.signal.throwIfAborted();
        if (typeof this.#store.findTarget === "function") {
          const current = this.#store.findTarget(target.id);
          if ((stored !== undefined && current === undefined)
            || (current !== undefined && (current.descriptor.remoteWorkspace === undefined
              || !sameRemoteWorkspace(current.descriptor.remoteWorkspace, remote)))) {
            throw new Error("SSH Target changed during probe.");
          }
        }
      };

      let timer: ReturnType<typeof setTimeout> | undefined;
      const head = await Promise.race([
        readHead(workspaceId, { signal: controller.signal, assertCurrent }),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve(undefined);
          }, 5_000);
          timer.unref?.();
        })
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
      if (head === undefined || !head.repository) return base;
      assertCurrent();
      return {
        ...base,
        ...(head.branch === undefined || head.branch === "" ? {} : { currentBranch: head.branch }),
        ...(head.head === undefined || head.head === "" ? {} : { headCommit: head.head })
      };
    } catch {
      return base;
    }
  }
}

function localPathWithin(root: string, candidate: string): boolean {
  const path = relative(resolve(root), resolve(candidate));
  return path === "" || path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

async function physicalPath(value: string): Promise<string> {
  if (!isAbsolute(value)) throw new Error("The project path is not absolute.");
  let cursor = resolve(value);
  const suffix: string[] = [];
  for (;;) {
    try {
      const base = await realpath(cursor);
      if (!(await stat(base)).isDirectory()) throw new Error("The project path is not a directory.");
      return join(base, ...suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(cursor) === cursor) throw error;
      // A dangling alias is not a verified missing folder.
      const absent = await lstat(cursor).then(() => false, (failure: NodeJS.ErrnoException) => {
        if (failure.code !== "ENOENT") throw failure;
        return true;
      });
      if (!absent) throw error;
      suffix.unshift(basename(cursor)); cursor = dirname(cursor);
    }
  }
}

function workspaceIdFor(sessionId: string): string {
  return `worktree-${sessionId}`;
}

function exactLeaseFor(sessionId: string, binding: SessionWorktreeBinding) {
  return {
    ...(binding.checkoutPending && { checkoutPending: true as const }),
    sessionId, leaseId: binding.leaseId, path: binding.path, repositoryRoot: binding.repositoryRoot,
    branch: binding.branch, source: leaseSourceFor(binding), acquiredAt: binding.acquiredAt
  };
}

function leaseSourceFor(binding: SessionWorktreeBinding): WorktreeLease["source"] {
  return {
    ref: binding.sourceRef, commit: binding.sourceCommit, strategy: binding.sourceStrategy, refreshed: binding.sourceRefreshed,
    ...(binding.sourceRemote === undefined ? {} : { remote: binding.sourceRemote }),
    ...(binding.sparseProfile && { sparseProfile: binding.sparseProfile })
  };
}

function worktreeBindingFor(
  sessionId: string,
  lease: ReturnType<EphemeralWorktreeService["snapshot"]>["active"][number]
): SessionWorktreeBinding {
  const now = Date.now();
  return {
    ...(lease.checkoutPending && { checkoutPending: true as const }),
    leaseId: lease.id,
    workspaceId: workspaceIdFor(sessionId),
    path: lease.path,
    repositoryRoot: lease.repositoryRoot,
    branch: lease.branch,
    sourceRef: lease.source.ref,
    sourceCommit: lease.source.commit,
    sourceStrategy: lease.source.strategy,
    sourceRefreshed: lease.source.refreshed,
    ...(lease.source.sparseProfile && { sparseProfile: lease.source.sparseProfile }),
    ...(lease.source.remote === undefined ? {} : { sourceRemote: lease.source.remote }),
    state: "active",
    acquiredAt: lease.acquiredAt,
    updatedAt: now
  };
}

function sameLease(
  lease: ReturnType<EphemeralWorktreeService["snapshot"]>["active"][number],
  binding: SessionWorktreeBinding
): boolean {
  return binding.remote === undefined
    && binding.workspaceId === workspaceIdFor(lease.sessionId)
    && binding.state === "active"
    && lease.checkoutPending === binding.checkoutPending
    && lease.id === binding.leaseId
    && resolve(lease.path) === resolve(binding.path)
    && resolve(lease.repositoryRoot) === resolve(binding.repositoryRoot)
    && lease.branch === binding.branch
    && lease.source.ref === binding.sourceRef
    && lease.source.commit === binding.sourceCommit
    && lease.source.strategy === binding.sourceStrategy
    && lease.source.refreshed === binding.sourceRefreshed
    && sameSparseProfile(lease.source.sparseProfile, binding.sparseProfile)
    && lease.source.remote === binding.sourceRemote
    && lease.acquiredAt === binding.acquiredAt;
}

function samePersistedBinding(left: SessionWorktreeBinding, right: SessionWorktreeBinding): boolean {
  if ((left.remote === undefined) !== (right.remote === undefined)) return false;
  const remote = left.remote !== undefined;
  return left.leaseId === right.leaseId
    && left.checkoutPending === right.checkoutPending
    && left.workspaceId === right.workspaceId
    && (remote ? left.path === right.path : resolve(left.path) === resolve(right.path))
    && (remote ? left.repositoryRoot === right.repositoryRoot
      : resolve(left.repositoryRoot) === resolve(right.repositoryRoot))
    && left.branch === right.branch
    && left.sourceRef === right.sourceRef
    && left.sourceCommit === right.sourceCommit
    && left.sourceStrategy === right.sourceStrategy
    && left.sourceRefreshed === right.sourceRefreshed
    && sameSparseProfile(left.sparseProfile, right.sparseProfile)
    && left.sourceRemote === right.sourceRemote
    && (remote ? operationBodyHash(left.remote) === operationBodyHash(right.remote) : true)
    && left.state === right.state
    && left.acquiredAt === right.acquiredAt
    && left.updatedAt === right.updatedAt;
}

function remoteBindingMatchesPlan(binding: SessionWorktreeBinding, plan: RemoteGitCheckoutPlan): boolean {
  return binding.remote !== undefined && binding.state === "active"
    && binding.workspaceId === plan.workspaceId && binding.leaseId === plan.leaseId
    && binding.path === plan.path && binding.repositoryRoot === plan.repositoryRoot
    && binding.branch === plan.branch && binding.sourceRef === plan.sourceRef
    && binding.sourceCommit === plan.sourceCommit && binding.sourceStrategy === plan.sourceStrategy
    && binding.sparseProfile === undefined
    && binding.sourceRefreshed === plan.sourceRefreshed
    && operationBodyHash(binding.remote) === operationBodyHash(plan.remote);
}

function sameRemoteWorkspace(
  left: NonNullable<TargetDescriptor["remoteWorkspace"]>,
  right: NonNullable<TargetDescriptor["remoteWorkspace"]>
): boolean {
  if (left.kind !== right.kind || left.workspaceRoot !== right.workspaceRoot) return false;
  return left.kind === "ssh" && right.kind === "ssh"
    ? left.hostTargetId === right.hostTargetId && left.hostId === right.hostId
    : left.kind === "device_peer" && right.kind === "device_peer"
      && left.controllerDeviceId === right.controllerDeviceId
      && left.targetDeviceId === right.targetDeviceId;
}

function probeEligibility(code: WorktreeErrorCode): TargetWorktreeEligibility {
  if (code === "NOT_GIT_REPOSITORY") return "not_git_repository";
  if (code === "CWD_IS_WORKTREE") return "already_linked";
  if (code === "GIT_NOT_FOUND") return "git_not_found";
  if (code === "DISPOSED" || code === "NOT_INITIALIZED") return "unavailable";
  return "unsafe";
}
