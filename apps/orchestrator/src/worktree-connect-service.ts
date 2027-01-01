import { canRememberSource, checkoutDefault, repositoryPreference, sourceKey, storeCheckoutDefault } from "./worktree-source-preference.js";
import { create } from "@bufbuild/protobuf";
import { ProjectionPulse } from "./projection-pulse.js";
import { supportsProjectCheckout } from "./session-project-checkout.js";
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import type { TargetDescriptor } from "@joko/core";
import {
  isValidWorktreeIdleDays,
  isWorktreeServiceError,
  type WorktreeAutoCleanupPolicy
} from "@joko/worktree";
import { createWorktreeBranchSyncService } from "./worktree-branch-sync-service.js";
import { suggestWorktreeName, WORKTREE_NAME_INPUT_LIMIT, type WorktreeNamingRoute } from "./worktree-naming.js";
import { AuthorizationError, isTargetDeleted, NotFoundError, StoreClosedError, type OperationalStore } from "@joko/store";
import { toProtoTarget } from "./proto-mapper.js";
import type { MainCheckoutStatusWithSessions } from "./session-worktree-cleanup.js";

import {
  SessionWorktreeCoordinator,
  SessionWorktreeCoordinatorError,
  type SessionWorktreeRecycleRecord,
  type TargetWorktreeEligibility
} from "./session-worktree-coordinator.js";

const DEFAULT_PAGE_SIZE = 100;
const MAXIMUM_PAGE_SIZE = 500;

const preferenceObservers = new WeakMap<OperationalStore, Map<string, Set<ProjectionPulse>>>();

export interface WorktreeConnectServiceOptions {
  readonly auxiliary?: WorktreeNamingRoute;
  readonly onRevoked?: (connectionId: string, listener: () => void) => () => void;
  readonly onPreferencesChanged?: () => void;
  readonly validateTarget?: (descriptor: TargetDescriptor) => Promise<void>;
}

/** Authenticated capability and exact-record recycle controls. */
export function createWorktreeConnectService(
  coordinator: SessionWorktreeCoordinator | undefined,
  store: OperationalStore,
  authenticate: (context: HandlerContext) => unknown,
  options?: WorktreeConnectServiceOptions
): ServiceImpl<typeof contract.WorktreeService> {
  const requireOwnerFence = (
    owner: { readonly connectionId?: string; readonly authKeyDigest?: string } | undefined
  ): (() => void) => {
    if (!owner?.connectionId || !owner.authKeyDigest) {
      throw new ConnectError("Authentication required.", Code.Unauthenticated);
    }
    const { connectionId, authKeyDigest } = owner;
    return () => {
      store.authorizeConnection(connectionId, authKeyDigest);
    };
  };

  const requireConnectionFence = (context: HandlerContext): (() => void) => {
    const owner = authenticate(context) as { readonly connectionId?: string; readonly authKeyDigest?: string } | undefined;
    return requireOwnerFence(owner);
  };

  const preferenceProject = async (targetId: string, context: HandlerContext, assertOwner: () => void) => {
    const target = store.getTarget(targetId);
    if (!canRememberSource(target)) throw new ConnectError("Select a trusted local project.", Code.PermissionDenied);
    const assertCurrent = () => {
      context.signal.throwIfAborted();
      assertOwner();
      if (store.getTarget(targetId).revision !== target.revision) throw new ConnectError("The original project changed.", Code.Aborted);
    };
    const service = requireCoordinator(coordinator);
    assertCurrent();
    const probe = await service.probe(target.descriptor);
    assertCurrent();
    const root = probe.repositoryRoot;
    if (probe.eligibility !== "eligible" || !root) throw new ConnectError("The repository is unavailable.", Code.FailedPrecondition);
    return { target, root, assertCurrent, service };
  };

  return {
    ...createWorktreeBranchSyncService(coordinator, store, authenticate),
    suggestWorktreeName: async (request, context) => worktreeRpc(async () => {
      const owner = authenticate(context) as { readonly connectionId?: string; readonly authKeyDigest?: string } | undefined;
      const assertOwner = requireOwnerFence(owner);
      const targetId = publicTargetId(request.targetId);
      const revision = request.expectedTargetRevision?.value;
      if (!revision || revision < 1n || request.taskText.length > WORKTREE_NAME_INPUT_LIMIT) {
        throw new ConnectError("Check the project revision and the task excerpt.", Code.InvalidArgument);
      }
      const revoked = new AbortController();
      const stop = options?.onRevoked?.(owner!.connectionId!, () => revoked.abort());
      const signal = AbortSignal.any([context.signal, revoked.signal]);
      const current = () => {
        assertOwner();
        if (signal.aborted) throw new ConnectError("The naming request was cancelled.", Code.Canceled);
        const target = store.getTarget(targetId);
        if (target.revision !== revision || isTargetDeleted(target) || !target.descriptor.trusted
          || target.descriptor.remoteWorkspace || target.descriptor.managed) {
          throw new ConnectError("Select the original trusted project before naming its workspace.", Code.FailedPrecondition);
        }
        return target.descriptor;
      };
      try {
        const project = current();
        const probe = await requireCoordinator(coordinator).probe(project);
        current();
        if (probe.eligibility !== "eligible" || probe.targetId !== targetId) {
          throw new ConnectError("The original project cannot create a worktree.", Code.FailedPrecondition);
        }
        const name = await suggestWorktreeName(options?.auxiliary, request.taskText, signal, () => {
          try { current(); return true; } catch { return false; }
        });
        current();
        return create(contract.SuggestWorktreeNameResponseSchema, { targetId, targetRevision: { value: revision }, name });
      } finally { stop?.(); }
    }),

    probeTargetWorktree: async (request, context) => worktreeRpc(async () => {
      const owner = authenticate(context) as { readonly connectionId?: string; readonly authKeyDigest?: string } | undefined;
      const target = store.getTarget(publicTargetId(request.targetId));
      const service = requireCoordinator(coordinator);
      const probe = await service.probe(target.descriptor);
      let sparseProfiles: contract.WorktreeSparseProfiles | undefined;
      if (request.includeSparseProfiles && probe.eligibility === "eligible" && target.descriptor.trusted
        && !target.descriptor.remoteWorkspace && !target.descriptor.managed) {
        const assertOwner = requireOwnerFence(owner);
        const assertCurrent = () => {
          assertOwner();
          context.signal.throwIfAborted();
          if (store.getTarget(target.descriptor.id).revision !== target.revision) {
            throw new ConnectError("The project changed while loading its checkout profiles.", Code.Aborted);
          }
        };
        assertCurrent();
        const value = await service.sparseProfiles(target.descriptor, { signal: context.signal, assertCurrent });
        assertCurrent();
        sparseProfiles = create(contract.WorktreeSparseProfilesSchema, {
          profiles: value.profiles.map(({ id, revision, ...option }) => ({ ...option, selection: { id, revision } })),
          ...(value.defaultProfile && { defaultProfile: value.defaultProfile }),
          unavailable: value.unavailable === true
        });
      }
      let sourcePreference: contract.TargetWorktreeSourcePreference | undefined;
      if (probe.eligibility === "eligible" && probe.repositoryRoot && canRememberSource(target)) {
        requireOwnerFence(owner)();
        context.signal.throwIfAborted();
        if (store.getTarget(target.descriptor.id).revision !== target.revision) {
          throw new ConnectError("The project changed while reading its source branch.", Code.Aborted);
        }
        sourcePreference = repositoryPreference(store, target, probe.repositoryRoot).preference;
      }
      return create(contract.ProbeTargetWorktreeResponseSchema, {
        sourcePreference,
        ...(sourcePreference && probe.repositoryRoot && {
          checkoutDefault: checkoutDefault(store, target, probe.repositoryRoot, sourcePreference.projectBinding)
        }),
        ...(probe.eligibility === "eligible" && store.getTarget(target.descriptor.id).revision === target.revision
          && supportsProjectCheckout(target.descriptor, store.getBackend(target.descriptor.backendId).descriptor.adapterKind)
          ? { onDemandAvailable: true } : {}),
        ...(sparseProfiles && { sparseProfiles }),
        targetId: probe.targetId,
        eligibility: toProtoEligibility(probe.eligibility),
        repositoryRootDisplay: probe.repositoryRoot ?? "",
        currentBranch: probe.currentBranch ?? "",
        headCommit: probe.headCommit ?? "",
        canRefreshRemote: probe.canRefreshRemote
      });
    }),

    watchTargetWorktreePreferences: async function* (request, context) {
      const owner = authenticate(context) as { connectionId?: string; authKeyDigest?: string } | undefined;
      const assertOwner = requireOwnerFence(owner);
      const targetId = publicTargetId(request.targetId);
      const { target, root, assertCurrent } = await worktreeRpc(() => preferenceProject(targetId, context, assertOwner));
      assertCurrent();
      const { preference, scope } = repositoryPreference(store, target, root);
      if (preference.projectBinding !== request.projectBinding) throw new ConnectError("The project changed. Refresh first.", Code.Aborted);
      const byRepository = preferenceObservers.get(store) ?? new Map<string, Set<ProjectionPulse>>();
      preferenceObservers.set(store, byRepository);
      const observers = byRepository.get(scope) ?? new Set<ProjectionPulse>();
      byRepository.set(scope, observers);
      const pulse = new ProjectionPulse(context.signal);
      const stop = options?.onRevoked?.(owner!.connectionId!, () => pulse.close());
      observers.add(pulse);
      try {
        // Subscribe before the first read so a write completed between the
        // probe and subscription cannot be missed. Coalesce to the latest row.
        let previous: string | undefined;
        do {
          assertCurrent();
          const sourcePreference = repositoryPreference(store, target, root).preference;
          const mode = checkoutDefault(store, target, root, sourcePreference.projectBinding);
          const revision = sourcePreference.revision + mode.revision;
          if (revision !== previous) {
            previous = revision;
            yield create(contract.WatchTargetWorktreePreferencesResponseSchema, { sourcePreference, checkoutDefault: mode });
          }
        } while (await pulse.next());
      } finally {
        observers.delete(pulse);
        if (!observers.size) byRepository.delete(scope);
        stop?.();
        pulse.close();
      }
    },

    setNewTaskCheckoutDefault: async (request, context) => worktreeRpc(async () => {
      const assertOwner = requireConnectionFence(context);
      const { mode, expectedRevision } = request;
      if (!/^[a-f0-9]{64}$/u.test(expectedRevision) || ![contract.NewTaskCheckoutMode.MAIN,
        contract.NewTaskCheckoutMode.IMMEDIATE, contract.NewTaskCheckoutMode.ON_DEMAND].includes(mode)) {
        throw new ConnectError("Select a checkout mode on the original project.", Code.InvalidArgument);
      }
      const { target, root, assertCurrent } = await preferenceProject(publicTargetId(request.targetId), context, assertOwner);
      const { result, changed } = store.transaction(() => {
        assertCurrent();
        const { projectBinding } = repositoryPreference(store, target, root).preference;
        const previous = checkoutDefault(store, target, root, projectBinding);
        if (previous.revision !== expectedRevision) throw new ConnectError("The computer default changed. Refresh first.", Code.Aborted);
        const changed = previous.mode !== mode;
        if (changed) storeCheckoutDefault(store, mode);
        return { result: create(contract.SetNewTaskCheckoutDefaultResponseSchema, {
          checkoutDefault: checkoutDefault(store, target, root, projectBinding)
        }), changed };
      });
      if (changed) {
        preferenceObservers.get(store)?.forEach(observers => observers.forEach(observer => observer.notify()));
        options?.onPreferencesChanged?.();
      }
      return result;
    }),

    setTargetWorktreeSourcePreference: async (request, context) => worktreeRpc(async () => {
      const assertOwner = requireConnectionFence(context);
      const targetId = publicTargetId(request.targetId);
      const { sourceRef, expectedRevision } = request;
      if (!/^[a-f0-9]{64}$/u.test(expectedRevision) || (sourceRef !== undefined
        && (sourceRef.length > 1024 || !/^refs\/(heads|remotes)\/[^\p{Cc}\u2028\u2029]+$/u.test(sourceRef)))) {
        throw new ConnectError("Select an exact source branch from the current project.", Code.InvalidArgument);
      }
      const { target, root, service, assertCurrent } = await preferenceProject(targetId, context, assertOwner);
      if (sourceRef !== undefined) {
        const sources = await service.listSources(target.descriptor);
        assertCurrent();
        if (!sources.some(source => source.ref === sourceRef)) throw new ConnectError("The selected source branch is unavailable.", Code.FailedPrecondition);
        const live = await service.probe(target.descriptor);
        if (live.eligibility !== "eligible" || live.repositoryRoot !== root) throw new ConnectError("The repository changed.", Code.Aborted);
      }
      const { result, changedScope } = store.transaction(() => {
        assertCurrent();
        const { preference, scope } = repositoryPreference(store, target, root);
        if (preference.revision !== expectedRevision) throw new ConnectError("The source preference changed. Refresh the project.", Code.Aborted);
        const changed = sourceRef !== preference.sourceRef;
        if (changed) store.setSetting("service", scope, sourceKey, sourceRef ? { sourceRef } : {});
        const result = create(contract.SetTargetWorktreeSourcePreferenceResponseSchema,
          { preference: repositoryPreference(store, target, root).preference });
        return { result, changedScope: changed ? scope : undefined };
      });
      if (changedScope) {
        preferenceObservers.get(store)?.get(changedScope)?.forEach(observer => observer.notify());
        options?.onPreferencesChanged?.();
      }
      return result;
    }),

    listTargetWorktreeSources: async (request, context) => worktreeRpc(async () => {
      authenticate(context);
      const target = store.getTarget(publicTargetId(request.targetId));
      const probe = await requireCoordinator(coordinator).probe(target.descriptor);
      if (probe.eligibility !== "eligible") {
        throw new ConnectError("The selected Target cannot create an isolated workspace.", Code.FailedPrecondition);
      }
      const sources = await requireCoordinator(coordinator).listSources(target.descriptor);
      const page = paginate(sources, request.page);
      return create(contract.ListTargetWorktreeSourcesResponseSchema, {
        sources: page.values.map((source) => create(contract.WorktreeSourceOptionSchema, {
          ref: source.ref,
          commit: source.commit,
          displayName: source.name,
          remote: source.kind === "remote",
          current: source.current
        })),
        page: page.info
      });
    }),

    getSessionWorktreeRemovalPreview: async (request, context) => worktreeRpc(async () => {
      authenticate(context);
      const sessionId = publicSessionId(request.sessionId);
      const preview = await requireCoordinator(coordinator).previewRemoval(sessionId, { signal: context.signal });
      authenticate(context);
      context.signal.throwIfAborted();
      const schedules = store.readSessionArchiveSchedules(sessionId);
      return create(contract.GetSessionWorktreeRemovalPreviewResponseSchema, {
        sessionId,
        hasWorktree: preview.hasWorktree,
        dirty: preview.dirty,
        gitOperation: preview.gitOperation,
        activeBoundScheduleCount: schedules.count,
        activeBoundScheduleNames: [...schedules.names],
        archiveConfirmation: schedules.confirmation
      });
    }),

    listWorktreeRecycleStatus: async (request, context) => worktreeRpc(async () => {
      authenticate(context);
      const records = requireCoordinator(coordinator).listRecycleStatus();
      const page = paginate(records, request.page);
      return create(contract.ListWorktreeRecycleStatusResponseSchema, {
        records: page.values.map(toProtoRecycleRecord), page: page.info
      });
    }),

    controlWorktreeRecycle: async (request, context) => worktreeRpc(async () => {
      const owner = authenticate(context) as { readonly connectionId?: string; readonly authKeyDigest?: string } | undefined;
      if (request.action !== contract.WorktreeRecycleAction.RETRY && request.action !== contract.WorktreeRecycleAction.KEEP) {
        throw new ConnectError("Worktree recycle action is invalid.", Code.InvalidArgument);
      }
      if (!/^[a-f0-9]{24}$/u.test(request.id)
        || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(request.generation)) {
        throw new ConnectError("Worktree recycle identity is invalid.", Code.InvalidArgument);
      }
      const assertCurrent = requireOwnerFence(owner);
      const record = await requireCoordinator(coordinator).controlRecycle({
        id: request.id, generation: request.generation,
        action: request.action === contract.WorktreeRecycleAction.KEEP ? "keep" : "retry"
      }, { signal: context.signal }, assertCurrent).catch((error: unknown) => {
        assertCurrent();
        throw error;
      });
      assertCurrent();
      return create(contract.ControlWorktreeRecycleResponseSchema, {
        ...(record === undefined ? {} : { record: toProtoRecycleRecord(record) })
      });
    }),

    getWorktreeAutoCleanupPolicy: async (_request, context) => worktreeRpc(async () => {
      authenticate(context);
      const policy = requireCoordinator(coordinator).getAutoCleanupPolicy();
      return create(contract.GetWorktreeAutoCleanupPolicyResponseSchema, {
        policy: toProtoAutoCleanupPolicy(policy)
      });
    }),

    setWorktreeAutoCleanupPolicy: async (request, context) => worktreeRpc(async () => {
      const assertCurrent = requireConnectionFence(context);
      if (request.idleDays !== undefined && !isValidWorktreeIdleDays(request.idleDays)) {
        throw new ConnectError("idle_days must be 7, 14, or 30.", Code.InvalidArgument);
      }
      assertCurrent();
      const policy = requireCoordinator(coordinator).setAutoCleanupPolicy({
        ...(request.enabled === undefined ? {} : { enabled: request.enabled }),
        ...(request.idleDays === undefined ? {} : { idleDays: request.idleDays }),
        ...(request.deleteMergedBranches === undefined ? {} : { deleteMergedBranches: request.deleteMergedBranches })
      });
      assertCurrent();
      return create(contract.SetWorktreeAutoCleanupPolicyResponseSchema, {
        policy: toProtoAutoCleanupPolicy(policy)
      });
    }),

    listWorktreeCleanupOverview: async (request, context) => worktreeRpc(async () => {
      authenticate(context);
      const targetIds = request.targetIds.map(publicTargetId);
      const overview = await requireCoordinator(coordinator).listCleanupOverview({
        ...(targetIds.length === 0 ? {} : { targetIds }),
        signal: context.signal
      });
      authenticate(context);
      context.signal.throwIfAborted();
      return create(contract.ListWorktreeCleanupOverviewResponseSchema, {
        policy: toProtoAutoCleanupPolicy(overview.policy),
        repos: overview.repos.map((repo) => create(contract.RepoWorktreeCleanupOverviewSchema, {
          ...(repo.volume && { volume: repo.volume }),
          repoKey: repo.repoKey,
          repoDisplayName: repo.repoDisplayName,
          repoPathDisplay: repo.repoPathDisplay,
          targetIds: [...repo.targetIds],
          candidates: repo.candidates.map((candidate) => create(contract.WorktreeCleanupCandidateSchema, {
            cleanupId: candidate.cleanupId,
            repoKey: repo.repoKey,
            pathDisplay: candidate.path,
            name: candidate.name,
            branch: candidate.branch ?? "",
            headCommit: candidate.headCommit,
            managed: candidate.managed,
            locked: candidate.locked,
            hasKeepSentinel: candidate.hasKeepSentinel,
            dirtyFiles: candidate.dirtyFiles,
            dirtyFilesKnown: candidate.dirtyFilesKnown,
            merged: candidate.merged,
            unpushedCommits: candidate.unpushedCommits,
            idleDays: candidate.idleDays,
            estimatedBytes: BigInt(candidate.estimatedBytes),
            estimatedBytesKnown: candidate.estimatedBytesKnown,
            estimatedBytesApproximate: candidate.estimatedBytesApproximate,
            category: candidate.category,
            protectedReason: candidate.protectedReason ?? "",
            activeSessions: candidate.activeSessions.map((session) => create(contract.WorktreeSessionRefSchema, {
              sessionId: session.sessionId,
              title: session.title,
              running: session.running
            }))
          })),
          safeCount: repo.safeCount,
          cautionCount: repo.cautionCount,
          protectedCount: repo.protectedCount,
          safeReclaimableBytes: BigInt(repo.safeReclaimableBytes),
          safeReclaimableApproximate: repo.safeReclaimableApproximate
        })),
        totalSafeCount: overview.totalSafeCount,
        totalCautionCount: overview.totalCautionCount,
        totalProtectedCount: overview.totalProtectedCount,
        totalReclaimableBytes: BigInt(overview.totalReclaimableBytes),
        totalReclaimableApproximate: overview.totalReclaimableApproximate,
        isMacOs: overview.isMacOs,
        scannedAtMs: BigInt(overview.scannedAtMs)
      });
    }),

    cleanupIdleWorktrees: async (request, context) => worktreeRpc(async () => {
      const assertCurrent = requireConnectionFence(context);
      const result = await requireCoordinator(coordinator).cleanupIdleWorktrees({
        cleanupIds: request.cleanupIds,
        allowUnpushed: request.allowUnpushed,
        ...(request.deleteMergedBranches === undefined ? {} : { deleteMergedBranches: request.deleteMergedBranches })
      }, { signal: context.signal, assertCurrent }).catch((error: unknown) => {
        assertCurrent();
        throw error;
      });
      assertCurrent();
      return create(contract.CleanupIdleWorktreesResponseSchema, {
        removedCleanupIds: [...result.removedCleanupIds],
        skipped: result.skipped.map((item) => create(contract.WorktreeCleanupSkippedSchema, {
          cleanupId: item.cleanupId,
          pathDisplay: item.pathDisplay,
          reason: item.reason,
          message: item.message
        })),
        deletedBranches: [...result.deletedBranches],
        recoverySnapshots: result.recoverySnapshots.map((snapshot) => create(contract.WorktreeRecoverySnapshotRefSchema, {
          pathDisplay: snapshot.worktreePath,
          branch: snapshot.branch ?? "",
          ref: snapshot.ref,
          commit: snapshot.commit
        })),
        reclaimedBytes: BigInt(result.reclaimedBytes)
      });
    }),

    getTargetWorktreeWorkspaceSummary: async (request, context) => worktreeRpc(async () => {
      authenticate(context);
      const target = store.getTarget(publicTargetId(request.targetId));
      const summary = await requireCoordinator(coordinator).getTargetWorkspaceSummary(target.descriptor, {
        signal: context.signal
      });
      authenticate(context);
      context.signal.throwIfAborted();
      return create(contract.GetTargetWorktreeWorkspaceSummaryResponseSchema, {
        targetId: summary.targetId,
        eligibility: toProtoEligibility(summary.eligibility),
        repositoryRootDisplay: summary.repositoryRootDisplay,
        ...(summary.mainCheckout === undefined ? {} : { mainCheckout: toProtoMainCheckoutStatus(summary.mainCheckout) }),
        linkedWorktrees: summary.linkedWorktrees.map((item) => create(contract.LinkedWorktreeSummarySchema, {
          worktreeKey: item.worktreeKey,
          pathDisplay: item.path,
          name: item.name,
          branch: item.branch,
          headCommit: item.headCommit,
          managed: item.managed,
          locked: item.locked,
          dirtyFiles: item.dirtyFiles,
          sessions: item.sessions.map((session) => create(contract.WorktreeSessionRefSchema, {
            sessionId: session.sessionId,
            title: session.title,
            running: session.running
          }))
        })),
        ...(summary.clutter === undefined ? {} : {
          clutter: create(contract.WorkspaceClutterSummarySchema, {
            localBranchCount: summary.clutter.localBranchCount,
            managedBranchCount: summary.clutter.managedBranchCount,
            worktreeCount: summary.clutter.worktreeCount,
            idleWorktreeCount: summary.clutter.idleWorktreeCount,
            activeWorktreeCount: summary.clutter.activeWorktreeCount,
            failedCleanupCount: summary.clutter.failedCleanupCount,
            estimatedIdleBytes: BigInt(summary.clutter.estimatedIdleBytes),
            estimatedIdleApproximate: summary.clutter.estimatedIdleApproximate,
            tier: summary.clutter.tier,
            protectedWorktreePaths: [...summary.clutter.protectedWorktreePaths]
          })
        }),
        policy: toProtoAutoCleanupPolicy(summary.policy)
      });
    }),

    resolveTargetLinkedWorktree: async (request, context) => worktreeRpc(async () => {
      const assertCurrent = requireConnectionFence(context);
      const target = store.getTarget(publicTargetId(request.targetId));
      const resolved = await requireCoordinator(coordinator).resolveTargetLinkedWorktree(
        target.descriptor,
        request.worktreeKey,
        {
          signal: context.signal,
          assertCurrent,
          ...(options?.validateTarget === undefined ? {} : { validateTarget: options.validateTarget })
        }
      ).catch((error: unknown) => {
        assertCurrent();
        throw error;
      });
      assertCurrent();
      return create(contract.ResolveTargetLinkedWorktreeResponseSchema, {
        target: toProtoTarget(resolved.target),
        branch: resolved.branch,
        headCommit: resolved.headCommit,
        busy: resolved.busy
      });
    })
  } satisfies ServiceImpl<typeof contract.WorktreeService>;
}

function toProtoAutoCleanupPolicy(policy: WorktreeAutoCleanupPolicy): contract.WorktreeAutoCleanupPolicy {
  return create(contract.WorktreeAutoCleanupPolicySchema, {
    enabled: policy.enabled,
    idleDays: policy.idleDays,
    deleteMergedBranches: policy.deleteMergedBranches,
    customized: policy.customized
  });
}

function toProtoMainCheckoutStatus(status: MainCheckoutStatusWithSessions): contract.MainCheckoutStatus {
  return create(contract.MainCheckoutStatusSchema, {
    branch: status.branch,
    headCommit: status.headCommit,
    dirtyFiles: status.dirtyFiles,
    conflicts: status.conflicts,
    gitOperation: status.gitOperation,
    busy: status.busy,
    sessions: status.sessions.map((session) => create(contract.WorktreeSessionRefSchema, {
      sessionId: session.sessionId,
      title: session.title,
      running: session.running
    }))
  });
}

function toProtoRecycleRecord(record: SessionWorktreeRecycleRecord): contract.WorktreeRecycleRecord {
  const states = {
    retrying: contract.WorktreeRecycleState.RETRYING, waiting: contract.WorktreeRecycleState.WAITING,
    paused: contract.WorktreeRecycleState.PAUSED, kept: contract.WorktreeRecycleState.KEPT
  };
  const reasons = {
    pending: contract.WorktreeRecycleReason.PENDING, in_use: contract.WorktreeRecycleReason.IN_USE,
    changed: contract.WorktreeRecycleReason.CHANGED, kept: contract.WorktreeRecycleReason.KEPT,
    integrity: contract.WorktreeRecycleReason.INTEGRITY, storage: contract.WorktreeRecycleReason.STORAGE,
    identity: contract.WorktreeRecycleReason.IDENTITY, failed: contract.WorktreeRecycleReason.FAILED
  };
  return create(contract.WorktreeRecycleRecordSchema, {
    id: record.id, generation: record.generation, sessionId: record.sessionId,
    displayName: record.displayName, pathDisplay: record.pathDisplay,
    state: states[record.state], reason: reasons[record.reason], failures: record.failures,
    nextAttemptAtMs: BigInt(record.nextAttemptAt)
  });
}

function requireCoordinator(value: SessionWorktreeCoordinator | undefined): SessionWorktreeCoordinator {
  if (value === undefined) throw new ConnectError("Isolated workspaces are unavailable.", Code.Unimplemented);
  return value;
}

function publicTargetId(value: string): string {
  if (
    value === "" || value !== value.trim() || value.length > 256 ||
    /[\p{Cc}\u2028\u2029]/u.test(value)
  ) throw new ConnectError("target_id is invalid.", Code.InvalidArgument);
  return value;
}

function publicSessionId(value: string): string {
  if (
    value === "" || value !== value.trim() || value.length > 256 ||
    /[\p{Cc}\u2028\u2029]/u.test(value)
  ) throw new ConnectError("session_id is invalid.", Code.InvalidArgument);
  return value;
}

function toProtoEligibility(value: TargetWorktreeEligibility): contract.WorktreeEligibility {
  switch (value) {
    case "eligible": return contract.WorktreeEligibility.ELIGIBLE;
    case "not_git_repository": return contract.WorktreeEligibility.NOT_GIT_REPOSITORY;
    case "already_linked": return contract.WorktreeEligibility.ALREADY_LINKED;
    case "git_not_found": return contract.WorktreeEligibility.GIT_NOT_FOUND;
    case "unsafe": return contract.WorktreeEligibility.UNSAFE;
    case "unavailable": return contract.WorktreeEligibility.UNAVAILABLE;
  }
}

function paginate<T>(
  values: readonly T[],
  request: contract.PageRequest | undefined
): { readonly values: readonly T[]; readonly info: contract.PageInfo } {
  const offset = decodePageToken(request?.pageToken ?? "");
  if (offset > values.length) {
    throw new ConnectError("Worktree page token is outside the current source catalog.", Code.FailedPrecondition);
  }
  const size = Math.min(Math.max(request?.pageSize || DEFAULT_PAGE_SIZE, 1), MAXIMUM_PAGE_SIZE);
  const selected = values.slice(offset, offset + size);
  const next = offset + selected.length;
  return {
    values: selected,
    info: create(contract.PageInfoSchema, {
      nextPageToken: next < values.length ? encodePageToken(next) : "",
      totalSize: BigInt(values.length)
    })
  };
}

function encodePageToken(offset: number): string {
  return Buffer.from(`joko-worktree-page:${offset}`, "utf8").toString("base64url");
}

function decodePageToken(token: string): number {
  if (token === "") return 0;
  try {
    const decoded = Buffer.from(token, "base64url").toString("utf8");
    if (Buffer.from(decoded, "utf8").toString("base64url") !== token) throw new Error("canonical");
    const match = /^joko-worktree-page:(\d+)$/u.exec(decoded);
    if (match?.[1] === undefined) throw new Error("format");
    const offset = Number(match[1]);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("range");
    return offset;
  } catch {
    throw new ConnectError("Worktree page_token is malformed.", Code.InvalidArgument);
  }
}

async function worktreeRpc<T>(callback: () => Promise<T>): Promise<T> {
  try {
    return await callback();
  } catch (error) {
    if (error instanceof ConnectError) throw error;
    if (error instanceof AuthorizationError) throw new ConnectError("Authentication required.", Code.Unauthenticated);
    if (error instanceof NotFoundError) throw new ConnectError("The requested object was not found.", Code.NotFound);
    if (error instanceof StoreClosedError) throw new ConnectError("Worktree storage is unavailable.", Code.Unavailable);
    if (isWorktreeServiceError(error)) {
      if (error.code === "ABORTED") throw new ConnectError("The Worktree request was cancelled.", Code.Canceled);
      if (error.code === "INVALID_ARGUMENT") throw new ConnectError(error.message, Code.InvalidArgument);
      if (error.code === "SOURCE_NOT_FOUND") throw new ConnectError(error.message, Code.NotFound);
      if (error.code === "OPERATION_TIMEOUT") throw new ConnectError(error.message, Code.DeadlineExceeded);
      if (error.code === "GIT_NOT_FOUND" || error.code === "DISPOSED" || error.code === "NOT_INITIALIZED") {
        throw new ConnectError("Worktree support is unavailable.", Code.Unavailable);
      }
      throw new ConnectError(error.message, Code.FailedPrecondition);
    }
    if (error instanceof SessionWorktreeCoordinatorError) {
      if (error.code === "ABORTED") throw new ConnectError("The Worktree request was cancelled.", Code.Canceled);
      if (error.code === "INVALID_ARGUMENT") throw new ConnectError("The Worktree request is invalid.", Code.InvalidArgument);
      if (error.code === "SOURCE_NOT_FOUND") throw new ConnectError("The requested Worktree source was not found.", Code.NotFound);
      if (error.code === "OPERATION_TIMEOUT") throw new ConnectError("The Worktree request timed out.", Code.DeadlineExceeded);
      if (error.code === "GIT_NOT_FOUND" || error.code === "DISPOSED" || error.code === "NOT_INITIALIZED") {
        throw new ConnectError("Worktree support is unavailable.", Code.Unavailable);
      }
      throw new ConnectError("The Worktree request is unsafe for the selected Target.", Code.FailedPrecondition);
    }
    throw new ConnectError("Orchestrator could not complete the Worktree request.", Code.Internal);
  }
}
