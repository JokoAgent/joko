import { createHash } from "node:crypto";
import { statfs } from "node:fs/promises";
import { basename, dirname, resolve, sep } from "node:path";

import type { SessionWorktreeBinding, TargetDescriptor } from "@joko/core";
import { isTargetDeleted, type OperationalStore, type StoredTarget } from "@joko/store";
import {
  applyWorktreeAutoCleanupPolicyPatch,
  checkoutMainBranch,
  cleanupRepoIdleWorktrees,
  computeWorktreeCleanupId,
  createGitLinkWarningReporter,
  createJokoManagedWorktreeMatcher,
  inspectMainCheckout,
  inspectRepoWorktreeCandidates,
  listLinkedWorktreesWithDirtyProbe,
  listPorcelainWorktrees,
  mapWithConcurrency,
  normalizeComparablePath,
  normalizeWorktreeAutoCleanupPolicy,
  readWorkspaceClutterSummary,
  resolveMainRepoRoot,
  resolvePhysicalOrMissingPath,
  shouldTriggerAutoCleanupAfterPolicyChange,
  undoMainBranchCheckout,
  WORKTREE_DIRECT_CLEANUP_MAX_PATHS,
  WorktreeServiceError,
  type EphemeralWorktreeService,
  type IsManagedWorktreePathFn,
  type LinkedWorktreeSummary,
  type MainBranchCheckoutConflictCode,
  type MainBranchCheckoutStrategy,
  type MainCheckoutStatus,
  type WorkspaceClutterSummary,
  type WorktreeAutoCleanupPolicy,
  type WorktreeAutoCleanupPolicyPatch,
  type WorktreeCleanupCandidate,
  type WorktreeLiveProtectionResult,
  type WorktreeRecoverySnapshot,
  type WorktreeSessionSummary
} from "@joko/worktree";

import {
  readWorkerWorkspaceBinding,
  WORKER_WORKSPACE_BINDING_KEY,
  WORKER_WORKSPACE_PLAN_KEY,
  type WorkerWorkspacePlan
} from "./collaboration-worker-workspace.js";
import {
  isPersonalDevelopmentTarget,
  PERSONAL_DEVELOPMENT_PURPOSE_KEY,
  PERSONAL_DEVELOPMENT_SCOPE
} from "./personal-development-purpose.js";
import type { TargetWorktreeProbe } from "./session-worktree-coordinator.js";

export const WORKTREE_AUTO_CLEANUP_SCOPE_ID = "worktree.auto-cleanup.v1";
export const WORKTREE_AUTO_CLEANUP_SETTING_KEY = "policy";
export const AUTO_CLEANUP_STARTUP_DELAY_MS = 30_000;
export const AUTO_CLEANUP_PERIODIC_INTERVAL_MS = 6 * 60 * 60 * 1_000;
export const AUTO_CLEANUP_POLICY_DEBOUNCE_MS = 15_000;

const MANAGED_CHILD_WORKSPACES_SCOPE = "native.managed-child-workspaces";
const SCHEDULED_WORKTREE_OWNER_KEY = "scheduler.ephemeral-worktree-owner";
const NATIVE_MANAGED_CHILD_DIR_NAME = "native-managed-child-worktrees";
const OPERATION_WORKTREE_PATH_RE = /[/\\]operation-[a-f0-9]{24}(?:[/\\]|$)/iu;
const HEX_64_RE = /^[a-f0-9]{64}$/u;
const MAX_CLEANUP_ID_CACHE_ENTRIES = 4_096;

export interface RepoWorktreeCleanupOverviewItem {
  readonly volume?: { readonly totalBytes: bigint; readonly freeBytes: bigint };
  readonly repoKey: string;
  readonly repoDisplayName: string;
  readonly repoPathDisplay: string;
  readonly targetIds: readonly string[];
  readonly candidates: readonly WorktreeCleanupCandidate[];
  readonly safeCount: number;
  readonly cautionCount: number;
  readonly protectedCount: number;
  readonly safeReclaimableBytes: number;
  readonly safeReclaimableApproximate: boolean;
}

async function projectVolume(root: string): Promise<RepoWorktreeCleanupOverviewItem["volume"]> {
  const disk = await statfs(root, { bigint: true }).catch(() => undefined);
  if (!disk || disk.bsize <= 0n || disk.blocks <= 0n || disk.bavail < 0n || disk.bavail > disk.blocks) return undefined;
  return { totalBytes: disk.bsize * disk.blocks, freeBytes: disk.bsize * disk.bavail };
}

export interface WorktreeCleanupOverviewResult {
  readonly policy: WorktreeAutoCleanupPolicy;
  readonly repos: readonly RepoWorktreeCleanupOverviewItem[];
  readonly totalSafeCount: number;
  readonly totalCautionCount: number;
  readonly totalProtectedCount: number;
  readonly totalReclaimableBytes: number;
  readonly totalReclaimableApproximate: boolean;
  readonly isMacOs: boolean;
  readonly scannedAtMs: number;
}

export interface DirectCleanupSkippedResult {
  readonly cleanupId: string;
  readonly pathDisplay: string;
  readonly reason: string;
  readonly message: string;
}

export interface DirectCleanupIdleWorktreesResult {
  readonly removedCleanupIds: readonly string[];
  readonly skipped: readonly DirectCleanupSkippedResult[];
  readonly deletedBranches: readonly string[];
  readonly recoverySnapshots: readonly WorktreeRecoverySnapshot[];
  readonly reclaimedBytes: number;
}

export interface MainCheckoutStatusWithSessions extends MainCheckoutStatus {
  readonly sessions: readonly WorktreeSessionSummary[];
}

export interface LinkedWorktreeSummaryWithSessions extends LinkedWorktreeSummary {
  readonly sessions: readonly WorktreeSessionSummary[];
}

export interface TargetWorktreeWorkspaceSummaryResult {
  readonly targetId: string;
  readonly eligibility: TargetWorktreeProbe["eligibility"];
  readonly repositoryRootDisplay: string;
  readonly mainCheckout?: MainCheckoutStatusWithSessions;
  readonly linkedWorktrees: readonly LinkedWorktreeSummaryWithSessions[];
  readonly clutter?: WorkspaceClutterSummary;
  readonly policy: WorktreeAutoCleanupPolicy;
}

export interface ResolvedLinkedWorktreeEntry {
  readonly mainRepoRoot: string;
  readonly worktree: LinkedWorktreeSummary;
  readonly busy: boolean;
}

export interface CheckoutTargetMainBranchResult {
  readonly ok: boolean;
  readonly status: MainCheckoutStatusWithSessions;
  readonly conflictCode?: MainBranchCheckoutConflictCode;
  readonly previousBranch?: string;
  readonly stashCommit?: string;
  readonly message?: string;
}

export interface UndoTargetMainBranchCheckoutResult {
  readonly ok: boolean;
  readonly status: MainCheckoutStatusWithSessions;
  readonly conflictCode?: MainBranchCheckoutConflictCode;
  readonly message?: string;
}

export interface AutoCleanupMaintenanceOptions {
  readonly startupDelayMs?: number;
  readonly periodicIntervalMs?: number;
  readonly debounceDelayMs?: number;
}

interface DiscoveredRepoGroup {
  readonly repoKey: string;
  readonly physicalMainRepo: string;
  readonly comparableRepoKey: string;
  readonly repoDisplayName: string;
  readonly targetIds: readonly string[];
}

interface CleanupDirectoryEntry {
  readonly mainRepoRoot: string;
  readonly wtPhysicalPath: string;
}

export class SessionWorktreeCleanupEngine {
  readonly #store: OperationalStore;
  readonly #storageRoot: string;
  readonly #service: EphemeralWorktreeService;
  readonly #isInitialized: () => boolean;
  readonly #isStopped: () => boolean;
  readonly #activeBindings: () => ReadonlyMap<string, SessionWorktreeBinding>;
  readonly #probeTarget: (target: TargetDescriptor) => Promise<TargetWorktreeProbe>;
  readonly #notifyRecycleOpportunity: (sessionId?: string) => void;
  readonly #reconciledRemovedRecycleIds: Set<string>;
  readonly #cleanupIdDirectory = new Map<string, CleanupDirectoryEntry>();
  readonly #reportGitLinkError = createGitLinkWarningReporter();

  #isSessionActive: ((sessionId: string) => boolean) | undefined;
  #maintenanceStarted = false;
  #debounceDelayMs = AUTO_CLEANUP_POLICY_DEBOUNCE_MS;
  #startupTimer: ReturnType<typeof setTimeout> | undefined;
  #periodicInterval: ReturnType<typeof setInterval> | undefined;
  #policyDebounceTimer: ReturnType<typeof setTimeout> | undefined;
  #autoCleanupFlight: Promise<void> | undefined;
  #autoCleanupRerunRequested = false;
  #autoCleanupAbort = new AbortController();

  constructor(options: {
    readonly store: OperationalStore;
    readonly storageRoot: string;
    readonly service: EphemeralWorktreeService;
    readonly isInitialized: () => boolean;
    readonly isStopped: () => boolean;
    readonly activeBindings: () => ReadonlyMap<string, SessionWorktreeBinding>;
    readonly probeTarget: (target: TargetDescriptor) => Promise<TargetWorktreeProbe>;
    readonly notifyRecycleOpportunity: (sessionId?: string) => void;
    readonly reconciledRemovedRecycleIds: Set<string>;
    readonly isSessionActive?: (sessionId: string) => boolean;
  }) {
    this.#store = options.store;
    this.#storageRoot = resolve(options.storageRoot);
    this.#service = options.service;
    this.#isInitialized = options.isInitialized;
    this.#isStopped = options.isStopped;
    this.#activeBindings = options.activeBindings;
    this.#probeTarget = options.probeTarget;
    this.#notifyRecycleOpportunity = options.notifyRecycleOpportunity;
    this.#reconciledRemovedRecycleIds = options.reconciledRemovedRecycleIds;
    this.#isSessionActive = options.isSessionActive;
  }

  setSessionActivityProbe(probe: ((sessionId: string) => boolean) | undefined): void {
    this.#isSessionActive = probe;
  }

  getAutoCleanupPolicy(): WorktreeAutoCleanupPolicy {
    const raw = this.#store.findSetting(
      "service",
      WORKTREE_AUTO_CLEANUP_SCOPE_ID,
      WORKTREE_AUTO_CLEANUP_SETTING_KEY
    )?.value;
    return normalizeWorktreeAutoCleanupPolicy(raw);
  }

  setAutoCleanupPolicy(patch: WorktreeAutoCleanupPolicyPatch): WorktreeAutoCleanupPolicy {
    const previous = this.getAutoCleanupPolicy();
    const next = applyWorktreeAutoCleanupPolicyPatch(previous, patch);
    this.#store.setSetting(
      "service",
      WORKTREE_AUTO_CLEANUP_SCOPE_ID,
      WORKTREE_AUTO_CLEANUP_SETTING_KEY,
      {
        enabled: next.enabled,
        idleDays: next.idleDays,
        deleteMergedBranches: next.deleteMergedBranches,
        customized: next.customized
      }
    );

    if (!next.enabled) {
      this.#clearPolicyDebounceTimer();
      this.#autoCleanupRerunRequested = false;
    } else if (
      this.#maintenanceStarted
      && !this.#isStopped()
      && shouldTriggerAutoCleanupAfterPolicyChange(previous, next)
    ) {
      this.#armPolicyDebounceTimer();
    }

    return next;
  }

  startAutoCleanupMaintenance(options?: AutoCleanupMaintenanceOptions): void {
    if (this.#isStopped()) return;
    this.stopAutoCleanupMaintenance();
    this.#autoCleanupAbort = new AbortController();
    this.#maintenanceStarted = true;
    this.#debounceDelayMs = Math.max(10, options?.debounceDelayMs ?? AUTO_CLEANUP_POLICY_DEBOUNCE_MS);
    const startupDelayMs = Math.max(10, options?.startupDelayMs ?? AUTO_CLEANUP_STARTUP_DELAY_MS);
    const periodicIntervalMs = Math.max(100, options?.periodicIntervalMs ?? AUTO_CLEANUP_PERIODIC_INTERVAL_MS);

    this.#startupTimer = setTimeout(() => {
      this.#startupTimer = undefined;
      if (this.#isStopped() || !this.#safeReadPolicyEnabled()) return;
      void this.runAutoCleanupSweep().catch(() => undefined);
    }, startupDelayMs);
    this.#startupTimer.unref();

    this.#periodicInterval = setInterval(() => {
      if (this.#isStopped() || !this.#safeReadPolicyEnabled()) return;
      void this.runAutoCleanupSweep().catch(() => undefined);
    }, periodicIntervalMs);
    this.#periodicInterval.unref();
  }

  stopAutoCleanupMaintenance(): void {
    this.#maintenanceStarted = false;
    this.#autoCleanupRerunRequested = false;
    if (this.#startupTimer !== undefined) {
      clearTimeout(this.#startupTimer);
      this.#startupTimer = undefined;
    }
    if (this.#periodicInterval !== undefined) {
      clearInterval(this.#periodicInterval);
      this.#periodicInterval = undefined;
    }
    this.#clearPolicyDebounceTimer();
    this.#autoCleanupAbort.abort();
  }

  runAutoCleanupSweep(): Promise<void> {
    if (this.#isStopped() || !this.#isInitialized()) {
      return Promise.resolve();
    }
    if (this.#autoCleanupFlight !== undefined) {
      this.#autoCleanupRerunRequested = true;
      return this.#autoCleanupFlight;
    }

    const signal = this.#autoCleanupAbort.signal;
    const task = (async () => {
      do {
        this.#autoCleanupRerunRequested = false;
        if (this.#isStopped() || signal.aborted) break;
        const policy = this.#safeGetPolicy();
        if (!policy?.enabled) break;
        await this.#executeLowPriorityAutoSweep(policy, signal);
      } while (
        this.#autoCleanupRerunRequested
        && !this.#isStopped()
        && !signal.aborted
        && this.#safeReadPolicyEnabled()
      );
    })().finally(() => {
      this.#autoCleanupFlight = undefined;
    });

    this.#autoCleanupFlight = task;
    return task;
  }

  createManagedWorktreeMatcher(): IsManagedWorktreePathFn {
    const childWorktreesRootKey = normalizeComparablePath(
      resolve(dirname(this.#storageRoot), NATIVE_MANAGED_CHILD_DIR_NAME)
    );
    const isExcludedExtraPath = (candidatePath: string): boolean => {
      if (!candidatePath || OPERATION_WORKTREE_PATH_RE.test(candidatePath)) return true;
      const comparable = normalizeComparablePath(candidatePath);
      return (
        comparable === childWorktreesRootKey
        || comparable.startsWith(`${childWorktreesRootKey}${sep}`)
      );
    };

    const extraPaths = new Set<string>();
    try {
      for (const lease of this.#service.snapshot().active) {
        if (!isExcludedExtraPath(lease.path)) extraPaths.add(lease.path);
      }
      for (const record of this.#service.listRecycleStatus()) {
        if (!isExcludedExtraPath(record.lease.path)) extraPaths.add(record.lease.path);
      }
      for (const binding of this.#activeBindings().values()) {
        if (binding.remote === undefined && !isExcludedExtraPath(binding.path)) {
          extraPaths.add(binding.path);
        }
      }
      for (const session of this.#store.listSessions({ includeArchived: true, includeDeleted: true })) {
        const binding = session.descriptor.worktree;
        if (binding !== undefined && binding.remote === undefined && !isExcludedExtraPath(binding.path)) {
          extraPaths.add(binding.path);
        }
      }
    } catch {
      // If store is closed, base storageRoot matcher still functions and oracle fails closed.
    }

    return createJokoManagedWorktreeMatcher(this.#storageRoot, extraPaths);
  }

  async inspectLiveWorktreeProtection(
    wtPhysicalPath: string,
    pathCache = new Map<string, string>(),
    hibernating?: { readonly sessionId: string; readonly leaseId: string }
  ): Promise<WorktreeLiveProtectionResult> {
    if (!this.#isInitialized() || this.#isStopped()) {
      return { protectedReason: "check-unavailable" };
    }
    try {
      // Probe store health first so a closed store fails closed immediately.
      this.#store.health();

      const resolveKey = async (rawPath: string): Promise<string> => {
        const cached = pathCache.get(rawPath);
        if (cached !== undefined) return cached;
        const resolved = normalizeComparablePath(await resolvePhysicalOrMissingPath(rawPath));
        pathCache.set(rawPath, resolved);
        return resolved;
      };

      const wtKey = await resolveKey(wtPhysicalPath);
      const referencesWorktree = async (rawCandidate: string | undefined): Promise<boolean> => {
        if (!rawCandidate || rawCandidate.includes("\0")) return false;
        const candidateKey = await resolveKey(rawCandidate);
        return candidateKey === wtKey || candidateKey.startsWith(`${wtKey}${sep}`);
      };

      const activeSessions: WorktreeSessionSummary[] = [];
      const seenActiveSessionIds = new Set<string>();
      let hasRunningOwner = false;
      let hasActiveOwner = false;
      let hasKeepSentinel = false;

      // 1. Check recycle records for `kept` sentinel.
      for (const record of this.#service.listRecycleStatus()) {
        if (this.#reconciledRemovedRecycleIds.has(record.id)) continue;
        if (record.state === "kept" && await referencesWorktree(record.lease.path)) {
          hasKeepSentinel = true;
        }
      }

      // 2. Check all durable sessions in OperationalStore (including archived & deleted with pending cleanup).
      const allSessions = this.#store.listSessions({ includeArchived: true, includeDeleted: true });
      const matchingLeaseIds = new Set<string>();

      for (const session of allSessions) {
        const desc = session.descriptor;
        if (desc.remoteWorkspace !== undefined || desc.worktree?.remote !== undefined) {
          continue;
        }
        const workerBinding = readWorkerWorkspaceBinding(this.#store, desc.id);
        const target = this.#store.findTarget(desc.targetId);
        const targetRoot = target?.descriptor.remoteWorkspace === undefined
          ? target?.descriptor.workspaceRoot
          : undefined;

        const matchesWorktreeBinding = await referencesWorktree(desc.worktree?.path);
        const matchesWorkerBinding = await referencesWorktree(workerBinding?.path);
        const matchesTargetRoot = desc.worktree === undefined && await referencesWorktree(targetRoot);

        if (matchesWorktreeBinding && desc.worktree !== undefined) {
          matchingLeaseIds.add(desc.worktree.leaseId);
        }

        if (!matchesWorktreeBinding && !matchesWorkerBinding && !matchesTargetRoot) {
          continue;
        }

        const running = this.#isSessionRunning(desc.id);
        if (hibernating && desc.id === hibernating.sessionId && matchesWorktreeBinding && !matchesWorkerBinding
          && desc.worktree?.leaseId === hibernating.leaseId && !desc.archived && desc.deletedAt === undefined) {
          // SessionHost fences new effects, checks pending input and active
          // runs, and retires this exact idle runtime after Git preflight.
          if (this.#store.listRuns({ sessionId: desc.id, activeOnly: true, limit: 1 }).length) hasRunningOwner = true;
          continue;
        }

        if (!desc.archived && desc.deletedAt === undefined) {
          hasActiveOwner = true;
          if (running) hasRunningOwner = true;
          if (!seenActiveSessionIds.has(desc.id)) {
            seenActiveSessionIds.add(desc.id);
            activeSessions.push({
              sessionId: desc.id,
              title: desc.title || desc.id,
              running
            });
          }
          continue;
        }

        // Archived or deleted session referencing wtPhysicalPath:
        if (running) {
          hasRunningOwner = true;
          hasActiveOwner = true;
        }
        if (desc.deletedAt === undefined && this.#store.readSessionArchiveSchedules(desc.id).count > 0) {
          hasActiveOwner = true;
        }
        if (this.#store.listReviewRuns({ sourceSessionId: desc.id, state: "running", limit: 1 }).length > 0) {
          hasActiveOwner = true;
        }
        if (this.#store.findSetting("service", desc.id, SCHEDULED_WORKTREE_OWNER_KEY) !== undefined) {
          hasActiveOwner = true;
        }
        const pendingCleanup = this.#store.findPendingSessionLifecycleCleanup(desc.id);
        if (
          pendingCleanup !== undefined
          && (!pendingCleanup.closeCompleted || !pendingCleanup.nativeCompleted || !pendingCleanup.releaseWorktree)
        ) {
          hasActiveOwner = true;
        }
      }

      // 3. Check in-memory active coordinator bindings and active EphemeralWorktreeService leases
      // (covers pre-commit acquire() / scheduled owners before session creation commits).
      for (const [sessionId, binding] of this.#activeBindings()) {
        if (binding.remote !== undefined) continue;
        if (await referencesWorktree(binding.path)) {
          matchingLeaseIds.add(binding.leaseId);
          if (hibernating?.sessionId === sessionId && hibernating.leaseId === binding.leaseId) continue;
          hasActiveOwner = true;
          if (this.#isSessionRunning(sessionId)) {
            hasRunningOwner = true;
          }
        }
      }

      for (const lease of this.#service.snapshot().active) {
        if (await referencesWorktree(lease.path)) {
          matchingLeaseIds.add(lease.id);
          if (hibernating?.sessionId === lease.sessionId && hibernating.leaseId === lease.id) continue;
          const stored = this.#store.findSession(lease.sessionId);
          if (
            stored === undefined
            || (!stored.descriptor.archived && stored.descriptor.deletedAt === undefined)
          ) {
            hasActiveOwner = true;
          }
        }
      }

      // 4. Unadopted native session derivations.
      for (const derivation of this.#store.listUnadoptedNativeSessionDerivations()) {
        if (derivation.worktree?.remote === undefined && await referencesWorktree(derivation.worktree?.path)) {
          hasActiveOwner = true;
        }
        if (derivation.sourceSessionId !== undefined) {
          const source = this.#store.findSession(derivation.sourceSessionId);
          if (
            source?.descriptor.worktree?.remote === undefined
            && await referencesWorktree(source?.descriptor.worktree?.path)
          ) {
            hasActiveOwner = true;
          }
        }
      }

      // 5. Pending portable replacement cleanups.
      for (const replacement of this.#store.listPendingPortableReplacementCleanups()) {
        if (replacement.nativeState !== "completed" || replacement.worktreeState === "pending") {
          const replaced = this.#store.findSession(replacement.replacedSessionId);
          if (
            replaced?.descriptor.worktree?.remote === undefined
            && await referencesWorktree(replaced?.descriptor.worktree?.path)
          ) {
            hasActiveOwner = true;
          }
        }
      }

      // 6. Service settings: scheduled worktree owners, worker bindings/plans, personal development purposes.
      for (const setting of this.#store.listSettings("service")) {
        if (setting.key === SCHEDULED_WORKTREE_OWNER_KEY) {
          const bound = this.#activeBindings().get(setting.scopeId)
            ?? this.#store.findSession(setting.scopeId)?.descriptor.worktree;
          if (bound?.remote === undefined && await referencesWorktree(bound?.path)) {
            hasActiveOwner = true;
          }
          continue;
        }

        if (setting.key === WORKER_WORKSPACE_BINDING_KEY) {
          const session = this.#store.findSession(setting.scopeId)?.descriptor;
          if (session === undefined || session.deletedAt !== undefined) continue;
          const binding = readWorkerWorkspaceBinding(this.#store, session.id);
          if (!binding) continue;
          if (
            (!session.archived && await referencesWorktree(binding.path))
            || (
              binding.owner === "side_chat"
              && binding.inheritedWorktreeLeaseId !== undefined
              && matchingLeaseIds.has(binding.inheritedWorktreeLeaseId)
            )
          ) {
            hasActiveOwner = true;
          }
          continue;
        }

        if (setting.key === WORKER_WORKSPACE_PLAN_KEY) {
          const plan = setting.value as Partial<WorkerWorkspacePlan> | null;
          if (!plan || plan.format !== 1) continue;
          const worker = this.#store.findCollaborationWorker(setting.scopeId);
          if (!worker) continue;
          const workerLive = worker.sessionId
            ? (() => {
                const s = this.#store.findSession(worker.sessionId);
                return s !== undefined && s.descriptor.deletedAt === undefined && !s.descriptor.archived;
              })()
            : (worker.status === "provisioning" || worker.status === "dispatch_unknown");
          if (!workerLive) continue;
          if (
            (!plan.createWorktree && plan.inherited?.worktreeLeaseId !== undefined && matchingLeaseIds.has(plan.inherited.worktreeLeaseId))
            || await referencesWorktree(plan.realDirectory)
            || await referencesWorktree(plan.directory)
          ) {
            hasActiveOwner = true;
          }
          continue;
        }

        if (setting.key === PERSONAL_DEVELOPMENT_PURPOSE_KEY) {
          const raw = setting.value as Record<string, unknown> | null;
          if (!raw || typeof raw !== "object") continue;
          const editing = raw["editing"];
          if (editing === "ended" || editing === "completed") continue;
          const wt = raw["worktree"] as { readonly path?: string; readonly remote?: unknown } | undefined;
          const merge = raw["merge"] as { readonly directory?: string } | undefined;
          if (
            (wt?.remote === undefined && await referencesWorktree(wt?.path))
            || await referencesWorktree(merge?.directory)
          ) {
            hasActiveOwner = true;
          }
        }
      }

      // 7. ManagedChildWorktreeOwner durable leases & active parent checkout sources.
      for (const setting of this.#store.listSettings("service", MANAGED_CHILD_WORKSPACES_SCOPE)) {
        const record = setting.value as {
          readonly state?: string;
          readonly writerRetired?: boolean;
          readonly sourceWorkspaceRoot?: string;
          readonly lease?: { readonly path?: string };
        } | null;
        if (!record || typeof record !== "object") continue;
        if (record.state !== "released" && await referencesWorktree(record.lease?.path)) {
          hasActiveOwner = true;
        }
        const writerStillActive =
          record.state === "reserved"
          || record.state === "active"
          || (record.state === "releasing" && record.writerRetired !== true);
        if (writerStillActive && await referencesWorktree(record.sourceWorkspaceRoot)) {
          hasActiveOwner = true;
        }
      }

      // 8. PERSONAL_DEVELOPMENT_SCOPE active `source-use:*` records.
      for (const setting of this.#store.listSettings("service", PERSONAL_DEVELOPMENT_SCOPE)) {
        if (!setting.key.startsWith("source-use:")) continue;
        const record = setting.value as {
          readonly lease?: { readonly path?: string };
          readonly receipt?: { readonly projectRoot?: string };
        } | null;
        if (!record || typeof record !== "object") continue;
        if (
          await referencesWorktree(record.lease?.path)
          || await referencesWorktree(record.receipt?.projectRoot)
        ) {
          hasActiveOwner = true;
        }
      }

      activeSessions.sort((left, right) =>
        Number(right.running) - Number(left.running)
        || left.title.localeCompare(right.title)
        || left.sessionId.localeCompare(right.sessionId)
      );

      if (hasRunningOwner) {
        return { protectedReason: "running-session", activeSessions };
      }
      if (hasActiveOwner || activeSessions.length > 0) {
        return { protectedReason: "active-session", activeSessions };
      }
      if (hasKeepSentinel) {
        return { protectedReason: "keep-sentinel", activeSessions: [] };
      }
      return { protectedReason: null, activeSessions: [] };
    } catch {
      return { protectedReason: "check-unavailable" };
    }
  }

  async listCleanupOverview(options?: {
    readonly targetIds?: readonly string[];
    readonly signal?: AbortSignal;
  }): Promise<WorktreeCleanupOverviewResult> {
    options?.signal?.throwIfAborted();
    const policy = this.getAutoCleanupPolicy();
    const targets = this.#selectEligibleTargets(options?.targetIds);
    const repoGroups = await this.#discoverDeduplicatedRepos(targets, options?.signal);

    const matcher = this.createManagedWorktreeMatcher();
    const pathCache = new Map<string, string>();
    const oracle = (wtPath: string) => this.inspectLiveWorktreeProtection(wtPath, pathCache);

    const scannedAtMs = Date.now();
    const inspections = await mapWithConcurrency(
      repoGroups,
      2,
      async (group) => {
        const inspection = await inspectRepoWorktreeCandidates(group.physicalMainRepo, {
          isManagedWorktreePath: matcher,
          inspectLiveProtection: oracle,
          reportGitLinkError: this.#reportGitLinkError,
          skipProtectedDiskEstimate: options?.targetIds?.length !== 1,
          now: () => scannedAtMs,
          signal: options?.signal
        });
        for (const candidate of inspection.candidates) {
          this.#rememberCleanupTarget(candidate.cleanupId, {
            mainRepoRoot: inspection.mainRepoRoot,
            wtPhysicalPath: candidate.path
          });
        }
        const volume = inspection.isBareOrInvalid ? undefined : await projectVolume(inspection.mainRepoRoot);
        options?.signal?.throwIfAborted();
        return { group, inspection, volume };
      }
    );

    const repos: RepoWorktreeCleanupOverviewItem[] = [];
    let totalSafeCount = 0;
    let totalCautionCount = 0;
    let totalProtectedCount = 0;
    let totalReclaimableBytes = 0;
    let totalReclaimableApproximate = false;

    for (const { group, inspection, volume } of inspections) {
      if (inspection.isBareOrInvalid) continue;
      totalSafeCount += inspection.safeCount;
      totalCautionCount += inspection.cautionCount;
      totalProtectedCount += inspection.protectedCount;
      totalReclaimableBytes += inspection.safeReclaimableBytes;
      if (inspection.safeReclaimableApproximate) {
        totalReclaimableApproximate = true;
      }
      repos.push({
        ...(volume && { volume }),
        repoKey: group.repoKey,
        repoDisplayName: group.repoDisplayName,
        repoPathDisplay: inspection.mainRepoRoot,
        targetIds: group.targetIds,
        candidates: inspection.candidates,
        safeCount: inspection.safeCount,
        cautionCount: inspection.cautionCount,
        protectedCount: inspection.protectedCount,
        safeReclaimableBytes: inspection.safeReclaimableBytes,
        safeReclaimableApproximate: inspection.safeReclaimableApproximate
      });
    }

    repos.sort((left, right) =>
      right.safeCount - left.safeCount
      || right.cautionCount - left.cautionCount
      || left.repoDisplayName.localeCompare(right.repoDisplayName)
    );

    return {
      policy,
      repos,
      totalSafeCount,
      totalCautionCount,
      totalProtectedCount,
      totalReclaimableBytes,
      totalReclaimableApproximate,
      isMacOs: process.platform === "darwin",
      scannedAtMs
    };
  }

  async cleanupIdleWorktrees(
    input: {
      readonly cleanupIds: readonly string[];
      readonly allowUnpushed?: boolean;
      readonly deleteMergedBranches?: boolean;
    },
    options?: {
      readonly signal?: AbortSignal;
      readonly assertCurrent?: () => void;
    }
  ): Promise<DirectCleanupIdleWorktreesResult> {
    if (!Array.isArray(input.cleanupIds)) {
      throw new WorktreeServiceError("INVALID_ARGUMENT", "cleanup_ids must be an array.");
    }
    if (input.cleanupIds.length > WORKTREE_DIRECT_CLEANUP_MAX_PATHS) {
      throw new WorktreeServiceError(
        "INVALID_ARGUMENT",
        `Cannot clean more than ${WORKTREE_DIRECT_CLEANUP_MAX_PATHS} worktrees in a single batch.`
      );
    }

    const uniqueIds: string[] = [];
    const seenIds = new Set<string>();
    for (const rawId of input.cleanupIds) {
      if (typeof rawId !== "string" || !HEX_64_RE.test(rawId)) {
        throw new WorktreeServiceError("INVALID_ARGUMENT", "cleanup_id is invalid.");
      }
      if (!seenIds.has(rawId)) {
        seenIds.add(rawId);
        uniqueIds.push(rawId);
      }
    }

    if (uniqueIds.length === 0) {
      return {
        removedCleanupIds: [],
        skipped: [],
        deletedBranches: [],
        recoverySnapshots: [],
        reclaimedBytes: 0
      };
    }

    options?.assertCurrent?.();
    options?.signal?.throwIfAborted();

    const eligibleRepos = await this.#discoverDeduplicatedRepos(this.#selectEligibleTargets(), options?.signal);
    const trustedRepoByComparableKey = new Map<string, DiscoveredRepoGroup>();
    for (const repo of eligibleRepos) {
      trustedRepoByComparableKey.set(repo.comparableRepoKey, repo);
    }

    const needsColdScan = uniqueIds.some((id) => {
      const cached = this.#cleanupIdDirectory.get(id);
      return cached === undefined || !trustedRepoByComparableKey.has(normalizeComparablePath(cached.mainRepoRoot));
    });

    if (needsColdScan) {
      await mapWithConcurrency(eligibleRepos, 2, async (repo) => {
        const linked = await listPorcelainWorktrees(repo.physicalMainRepo, { signal: options?.signal }).catch(() => []);
        for (const entry of linked) {
          const cleanupId = computeWorktreeCleanupId(repo.physicalMainRepo, entry.physicalPath);
          this.#rememberCleanupTarget(cleanupId, {
            mainRepoRoot: repo.physicalMainRepo,
            wtPhysicalPath: entry.physicalPath
          });
        }
      });
    }

    options?.assertCurrent?.();
    options?.signal?.throwIfAborted();

    const skipped: DirectCleanupSkippedResult[] = [];
    const groupedByRepo = new Map<string, { readonly mainRepoRoot: string; readonly paths: string[] }>();

    for (const cleanupId of uniqueIds) {
      const resolved = this.#cleanupIdDirectory.get(cleanupId);
      if (resolved === undefined) {
        skipped.push({
          cleanupId,
          pathDisplay: "",
          reason: "not-found",
          message: "Worktree cleanup candidate is not registered in any trusted local project."
        });
        continue;
      }
      const repoComparable = normalizeComparablePath(resolved.mainRepoRoot);
      const trustedRepo = trustedRepoByComparableKey.get(repoComparable);
      if (trustedRepo === undefined) {
        this.#cleanupIdDirectory.delete(cleanupId);
        skipped.push({
          cleanupId,
          pathDisplay: "",
          reason: "not-found",
          message: "The repository for this worktree is no longer a trusted local project."
        });
        continue;
      }
      const existingGroup = groupedByRepo.get(repoComparable);
      if (existingGroup !== undefined) {
        existingGroup.paths.push(resolved.wtPhysicalPath);
      } else {
        groupedByRepo.set(repoComparable, {
          mainRepoRoot: trustedRepo.physicalMainRepo,
          paths: [resolved.wtPhysicalPath]
        });
      }
    }

    const removedCleanupIds: string[] = [];
    const deletedBranches: string[] = [];
    const recoverySnapshots: WorktreeRecoverySnapshot[] = [];
    let reclaimedBytes = 0;

    const matcher = this.createManagedWorktreeMatcher();
    const pathCache = new Map<string, string>();
    const oracle = (wtPath: string) => this.inspectLiveWorktreeProtection(wtPath, pathCache);

    for (const group of groupedByRepo.values()) {
      options?.assertCurrent?.();
      options?.signal?.throwIfAborted();

      const result = await cleanupRepoIdleWorktrees(group.mainRepoRoot, {
        paths: group.paths,
        mode: "manual",
        reportGitLinkError: this.#reportGitLinkError,
        allowUnpushed: input.allowUnpushed === true,
        ...(input.deleteMergedBranches === undefined ? {} : { deleteMergedBranches: input.deleteMergedBranches }),
        isManagedWorktreePath: matcher,
        inspectLiveProtection: oracle,
        readPolicy: () => this.getAutoCleanupPolicy(),
        onWorktreeRemoved: async (removedPath) => {
          await this.#handleDirectCleanupWorktreeRemoved(removedPath);
        },
        signal: options?.signal
      });

      reclaimedBytes += result.reclaimedBytes;
      deletedBranches.push(...result.deletedBranches);
      recoverySnapshots.push(...result.recoverySnapshots);

      for (const removedPath of result.removedPaths) {
        const cleanupId = computeWorktreeCleanupId(result.mainRepoRoot, removedPath);
        removedCleanupIds.push(cleanupId);
        this.#cleanupIdDirectory.delete(cleanupId);
      }

      for (const item of result.skipped) {
        const cleanupId = computeWorktreeCleanupId(result.mainRepoRoot, item.path);
        skipped.push({
          cleanupId,
          pathDisplay: item.path,
          reason: item.reason,
          message: item.message ?? ""
        });
      }
    }

    return {
      removedCleanupIds,
      skipped,
      deletedBranches,
      recoverySnapshots,
      reclaimedBytes
    };
  }

  async getTargetWorkspaceSummary(
    target: TargetDescriptor,
    options?: { readonly signal?: AbortSignal }
  ): Promise<TargetWorktreeWorkspaceSummaryResult> {
    options?.signal?.throwIfAborted();
    const policy = this.getAutoCleanupPolicy();

    if (!target.trusted || target.remoteWorkspace !== undefined) {
      return {
        targetId: target.id,
        eligibility: "unavailable",
        repositoryRootDisplay: "",
        linkedWorktrees: [],
        policy
      };
    }

    const probe = await this.#probeTarget(target);
    if (probe.eligibility !== "eligible" && probe.eligibility !== "already_linked") {
      return {
        targetId: target.id,
        eligibility: probe.eligibility,
        repositoryRootDisplay: "",
        linkedWorktrees: [],
        policy
      };
    }

    const physicalMainRepo = await resolveMainRepoRoot(target.workspaceRoot, { signal: options?.signal });
    if (physicalMainRepo === null) {
      return {
        targetId: target.id,
        eligibility: "not_git_repository",
        repositoryRootDisplay: "",
        linkedWorktrees: [],
        policy
      };
    }

    const matcher = this.createManagedWorktreeMatcher();
    const pathCache = new Map<string, string>();
    const oracle = (wtPath: string) => this.inspectLiveWorktreeProtection(wtPath, pathCache);

    const linkedRaw = await listLinkedWorktreesWithDirtyProbe(physicalMainRepo, {
      isManagedWorktreePath: matcher,
      signal: options?.signal
    });

    const sessionsByCheckout = await this.#groupSessionsByCheckout(physicalMainRepo, linkedRaw, pathCache);
    const mainSessions = sessionsByCheckout.mainSessions;
    const mainBusy = mainSessions.some((s) => s.running) || sessionsByCheckout.mainUnderReview;

    const failedRecyclePaths = this.#failedRecyclePathsForRepo(physicalMainRepo);

    const [mainStatus, clutter] = await Promise.all([
      inspectMainCheckout(physicalMainRepo, {
        isBusy: () => mainBusy,
        signal: options?.signal
      }),
      readWorkspaceClutterSummary(physicalMainRepo, {
        isManagedWorktreePath: matcher,
        inspectLiveProtection: oracle,
        failedCleanupPaths: failedRecyclePaths,
        signal: options?.signal
      })
    ]);

    const linkedWorktrees: LinkedWorktreeSummaryWithSessions[] = linkedRaw.map((entry) => ({
      ...entry,
      sessions: sessionsByCheckout.linkedSessionsByKey.get(entry.worktreeKey) ?? []
    }));

    return {
      targetId: target.id,
      eligibility: probe.eligibility,
      repositoryRootDisplay: physicalMainRepo,
      mainCheckout: {
        ...mainStatus,
        sessions: mainSessions
      },
      linkedWorktrees,
      clutter,
      policy
    };
  }

  async findTargetLinkedWorktree(
    target: TargetDescriptor,
    worktreeKey: string,
    options?: { readonly signal?: AbortSignal }
  ): Promise<ResolvedLinkedWorktreeEntry> {
    if (!HEX_64_RE.test(worktreeKey)) {
      throw new WorktreeServiceError("INVALID_ARGUMENT", "worktree_key is invalid.");
    }
    if (!target.trusted || target.remoteWorkspace !== undefined) {
      throw new WorktreeServiceError("REPOSITORY_UNSAFE", "Select a trusted local repository Target.");
    }
    const physicalMainRepo = await resolveMainRepoRoot(target.workspaceRoot, { signal: options?.signal });
    if (physicalMainRepo === null) {
      throw new WorktreeServiceError("NOT_GIT_REPOSITORY", "The selected Target is not a non-bare Git repository.");
    }

    const matcher = this.createManagedWorktreeMatcher();
    const linked = await listLinkedWorktreesWithDirtyProbe(physicalMainRepo, {
      isManagedWorktreePath: matcher,
      maxDirtyProbes: 0,
      signal: options?.signal
    });

    const matched = linked.find((item) => item.worktreeKey === worktreeKey);
    if (matched === undefined) {
      throw new WorktreeServiceError("SOURCE_NOT_FOUND", "The requested linked worktree was not found.");
    }

    const pathCache = new Map<string, string>();
    const sessionsByCheckout = await this.#groupSessionsByCheckout(physicalMainRepo, linked, pathCache);
    const sessions = sessionsByCheckout.linkedSessionsByKey.get(matched.worktreeKey) ?? [];
    const underReview = sessionsByCheckout.linkedUnderReviewKeys.has(matched.worktreeKey);

    return {
      mainRepoRoot: physicalMainRepo,
      worktree: matched,
      busy: underReview || sessions.some((s) => s.running)
    };
  }

  async checkoutTargetMainBranch(
    target: TargetDescriptor,
    input: {
      readonly branch: string;
      readonly strategy: MainBranchCheckoutStrategy;
      readonly signal?: AbortSignal;
      readonly assertCurrent?: () => void;
    }
  ): Promise<CheckoutTargetMainBranchResult> {
    const physicalMainRepo = await this.#requirePrimaryLocalGitTarget(target, input.signal);

    const checkMainBusy = async (): Promise<boolean> => {
      input.assertCurrent?.();
      const linked = await listLinkedWorktreesWithDirtyProbe(physicalMainRepo, {
        maxDirtyProbes: 0,
        signal: input.signal
      });
      const grouped = await this.#groupSessionsByCheckout(physicalMainRepo, linked);
      return grouped.mainUnderReview || grouped.mainSessions.some((s) => s.running);
    };

    const result = await checkoutMainBranch(physicalMainRepo, {
      branch: input.branch,
      strategy: input.strategy,
      isBusy: checkMainBusy,
      signal: input.signal
    });

    const linkedAfter = await listLinkedWorktreesWithDirtyProbe(physicalMainRepo, {
      maxDirtyProbes: 0,
      signal: input.signal
    });
    const groupedAfter = await this.#groupSessionsByCheckout(physicalMainRepo, linkedAfter);

    return {
      ok: result.ok,
      status: {
        ...result.status,
        sessions: groupedAfter.mainSessions
      },
      ...(result.conflictCode === undefined ? {} : { conflictCode: result.conflictCode }),
      ...(result.previousBranch === undefined ? {} : { previousBranch: result.previousBranch }),
      ...(result.stashCommit === undefined ? {} : { stashCommit: result.stashCommit }),
      ...(result.message === undefined ? {} : { message: result.message })
    };
  }

  async undoTargetMainBranchCheckout(
    target: TargetDescriptor,
    input: {
      readonly previousBranch: string;
      readonly stashCommit?: string;
      readonly signal?: AbortSignal;
      readonly assertCurrent?: () => void;
    }
  ): Promise<UndoTargetMainBranchCheckoutResult> {
    const physicalMainRepo = await this.#requirePrimaryLocalGitTarget(target, input.signal);

    const checkMainBusy = async (): Promise<boolean> => {
      input.assertCurrent?.();
      const linked = await listLinkedWorktreesWithDirtyProbe(physicalMainRepo, {
        maxDirtyProbes: 0,
        signal: input.signal
      });
      const grouped = await this.#groupSessionsByCheckout(physicalMainRepo, linked);
      return grouped.mainUnderReview || grouped.mainSessions.some((s) => s.running);
    };

    const result = await undoMainBranchCheckout(physicalMainRepo, {
      previousBranch: input.previousBranch,
      ...(input.stashCommit === undefined || input.stashCommit === "" ? {} : { stashCommit: input.stashCommit }),
      isBusy: checkMainBusy,
      signal: input.signal
    });

    const linkedAfter = await listLinkedWorktreesWithDirtyProbe(physicalMainRepo, {
      maxDirtyProbes: 0,
      signal: input.signal
    });
    const groupedAfter = await this.#groupSessionsByCheckout(physicalMainRepo, linkedAfter);

    return {
      ok: result.ok,
      status: {
        ...result.status,
        sessions: groupedAfter.mainSessions
      },
      ...(result.conflictCode === undefined ? {} : { conflictCode: result.conflictCode }),
      ...(result.message === undefined ? {} : { message: result.message })
    };
  }

  async #requirePrimaryLocalGitTarget(target: TargetDescriptor, signal?: AbortSignal): Promise<string> {
    if (!target.trusted || target.remoteWorkspace !== undefined) {
      throw new WorktreeServiceError("REPOSITORY_UNSAFE", "Select a trusted local repository Target.");
    }
    const probe = await this.#probeTarget(target);
    if (probe.eligibility === "already_linked") {
      throw new WorktreeServiceError(
        "CWD_IS_WORKTREE",
        "Main branch checkout is only supported on the primary repository Target."
      );
    }
    if (probe.eligibility !== "eligible") {
      throw new WorktreeServiceError(
        "NOT_GIT_REPOSITORY",
        "Main branch checkout requires an eligible Git repository Target."
      );
    }
    const physicalMainRepo = await resolveMainRepoRoot(target.workspaceRoot, { signal });
    if (physicalMainRepo === null) {
      throw new WorktreeServiceError("NOT_GIT_REPOSITORY", "Main branch checkout requires a non-bare Git repository.");
    }
    return physicalMainRepo;
  }

  async #executeLowPriorityAutoSweep(
    initialPolicy: WorktreeAutoCleanupPolicy,
    signal: AbortSignal
  ): Promise<void> {
    if (!initialPolicy.enabled) return;
    let targets: readonly StoredTarget[];
    try {
      targets = this.#selectEligibleTargets();
    } catch {
      return;
    }

    // Low priority: repoConcurrency = 1 (sequential across repositories), maxConcurrentGit = 2, skipDiskEstimate = true.
    const repoGroups = await this.#discoverDeduplicatedRepos(targets, signal, 1);

    for (const group of repoGroups) {
      if (this.#isStopped() || signal.aborted) return;
      const currentPolicy = this.#safeGetPolicy();
      if (!currentPolicy?.enabled) return;

      const matcher = this.createManagedWorktreeMatcher();
      const pathCache = new Map<string, string>();
      const oracle = (wtPath: string) => this.inspectLiveWorktreeProtection(wtPath, pathCache);

      let inspection;
      try {
        inspection = await inspectRepoWorktreeCandidates(group.physicalMainRepo, {
          isManagedWorktreePath: matcher,
          inspectLiveProtection: oracle,
          reportGitLinkError: this.#reportGitLinkError,
          skipDiskEstimate: true,
          minIdleDaysForGitCheck: currentPolicy.idleDays,
          probeConcurrency: 2,
          maxConcurrentGit: 2,
          signal
        });
      } catch {
        continue;
      }

      for (const candidate of inspection.candidates) {
        this.#rememberCleanupTarget(candidate.cleanupId, {
          mainRepoRoot: inspection.mainRepoRoot,
          wtPhysicalPath: candidate.path
        });
      }

      const latestPolicy = this.#safeGetPolicy();
      if (!latestPolicy?.enabled || this.#isStopped() || signal.aborted) return;

      const eligiblePaths = inspection.candidates
        .filter(
          (candidate) =>
            candidate.category === "safe"
            && candidate.managed
            && candidate.pathExists
            && candidate.idleDays >= latestPolicy.idleDays
        )
        .map((candidate) => candidate.path);

      if (eligiblePaths.length === 0) continue;

      try {
        const cleaned = await cleanupRepoIdleWorktrees(inspection.mainRepoRoot, {
          paths: eligiblePaths,
          mode: "auto",
          reportGitLinkError: this.#reportGitLinkError,
          allowUnpushed: false,
          isManagedWorktreePath: matcher,
          inspectLiveProtection: oracle,
          readPolicy: () => this.getAutoCleanupPolicy(),
          onWorktreeRemoved: async (removedPath) => {
            await this.#handleDirectCleanupWorktreeRemoved(removedPath);
          },
          signal
        });
        for (const removedPath of cleaned.removedPaths) {
          this.#cleanupIdDirectory.delete(computeWorktreeCleanupId(cleaned.mainRepoRoot, removedPath));
        }
      } catch {
        // Keep background sweep resilient across individual repository errors.
      }
    }
  }

  async #handleDirectCleanupWorktreeRemoved(wtPhysicalPath: string): Promise<void> {
    const removedComparable = normalizeComparablePath(wtPhysicalPath);
    try {
      const records = this.#service.listRecycleStatus();
      for (const record of records) {
        if (record.state === "kept") continue;
        const recordPhysical = await resolvePhysicalOrMissingPath(record.lease.path);
        if (
          normalizeComparablePath(recordPhysical) !== removedComparable
          && normalizeComparablePath(record.lease.path) !== removedComparable
        ) {
          continue;
        }
        this.#reconciledRemovedRecycleIds.add(record.id);
        if (record.state === "paused") {
          await this.#service.controlRecycle({
            id: record.id,
            generation: record.generation,
            action: "retry"
          }).catch(() => undefined);
        }
        this.#notifyRecycleOpportunity(record.lease.sessionId);
      }
    } catch {
      // Non-blocking best-effort recycle queue reconciliation.
    }
  }

  #failedRecyclePathsForRepo(physicalMainRepo: string): readonly string[] {
    const repoKey = normalizeComparablePath(physicalMainRepo);
    const failedPaths: string[] = [];
    try {
      for (const record of this.#service.listRecycleStatus()) {
        if (this.#reconciledRemovedRecycleIds.has(record.id)) continue;
        if (record.state !== "paused" && !(record.state === "retrying" && record.failures > 0)) {
          continue;
        }
        if (normalizeComparablePath(record.lease.repositoryRoot) === repoKey) {
          failedPaths.push(record.lease.path);
        }
      }
    } catch {
      return [];
    }
    return failedPaths;
  }

  async #groupSessionsByCheckout(
    physicalMainRepo: string,
    linkedWorktrees: readonly LinkedWorktreeSummary[],
    pathCache = new Map<string, string>()
  ): Promise<{
    readonly mainSessions: readonly WorktreeSessionSummary[];
    readonly mainUnderReview: boolean;
    readonly linkedSessionsByKey: ReadonlyMap<string, readonly WorktreeSessionSummary[]>;
    readonly linkedUnderReviewKeys: ReadonlySet<string>;
  }> {
    const resolveKey = async (rawPath: string): Promise<string> => {
      const cached = pathCache.get(rawPath);
      if (cached !== undefined) return cached;
      const resolved = normalizeComparablePath(await resolvePhysicalOrMissingPath(rawPath));
      pathCache.set(rawPath, resolved);
      return resolved;
    };

    const mainKey = await resolveKey(physicalMainRepo);
    const linkedEntries = await Promise.all(
      linkedWorktrees.map(async (item) => ({
        worktreeKey: item.worktreeKey,
        comparableKey: await resolveKey(item.path)
      }))
    );
    // Sort longest comparableKey first so nested linked worktrees win over ancestor paths.
    linkedEntries.sort((left, right) => right.comparableKey.length - left.comparableKey.length);

    const mainSessions: WorktreeSessionSummary[] = [];
    let mainUnderReview = false;
    const linkedSessionsMap = new Map<string, WorktreeSessionSummary[]>();
    const linkedUnderReviewKeys = new Set<string>();

    const openSessions = this.#store.listSessions({ includeArchived: false, includeDeleted: false });
    for (const stored of openSessions) {
      const desc = stored.descriptor;
      if (desc.remoteWorkspace !== undefined || desc.worktree?.remote !== undefined) {
        continue;
      }
      const workerBinding = readWorkerWorkspaceBinding(this.#store, desc.id);
      const target = this.#store.findTarget(desc.targetId);
      if (desc.worktree === undefined && (target === undefined || target.descriptor.remoteWorkspace !== undefined)) {
        continue;
      }

      const effectiveRawPath = workerBinding?.path ?? desc.worktree?.path ?? target?.descriptor.workspaceRoot;
      if (!effectiveRawPath) continue;

      const effectiveKey = await resolveKey(effectiveRawPath);
      const running = this.#isSessionRunning(desc.id);
      const underReview = this.#store.listReviewRuns({ sourceSessionId: desc.id, state: "running", limit: 1 }).length > 0;
      const summary: WorktreeSessionSummary = {
        sessionId: desc.id,
        title: desc.title || desc.id,
        running
      };

      const matchedLinked = linkedEntries.find(
        (entry) =>
          effectiveKey === entry.comparableKey
          || effectiveKey.startsWith(`${entry.comparableKey}${sep}`)
      );

      if (matchedLinked !== undefined) {
        const list = linkedSessionsMap.get(matchedLinked.worktreeKey) ?? [];
        list.push(summary);
        linkedSessionsMap.set(matchedLinked.worktreeKey, list);
        if (underReview) linkedUnderReviewKeys.add(matchedLinked.worktreeKey);
      } else if (effectiveKey === mainKey || effectiveKey.startsWith(`${mainKey}${sep}`)) {
        mainSessions.push(summary);
        if (underReview) mainUnderReview = true;
      }
    }

    const sortSessions = (items: WorktreeSessionSummary[]) =>
      items.sort((left, right) =>
        Number(right.running) - Number(left.running)
        || left.title.localeCompare(right.title)
        || left.sessionId.localeCompare(right.sessionId)
      );

    sortSessions(mainSessions);
    for (const list of linkedSessionsMap.values()) {
      sortSessions(list);
    }

    return {
      mainSessions,
      mainUnderReview,
      linkedSessionsByKey: linkedSessionsMap,
      linkedUnderReviewKeys
    };
  }

  #selectEligibleTargets(requestedTargetIds?: readonly string[]): readonly StoredTarget[] {
    if (requestedTargetIds !== undefined && requestedTargetIds.length > 0) {
      const selected: StoredTarget[] = [];
      const seen = new Set<string>();
      for (const targetId of requestedTargetIds) {
        if (seen.has(targetId)) continue;
        seen.add(targetId);
        const target = this.#store.getTarget(targetId);
        if (isTargetDeleted(target)) continue;
        if (isPersonalDevelopmentTarget(target)) continue;
        if (target.descriptor.remoteWorkspace !== undefined || !target.descriptor.trusted) continue;
        selected.push(target);
      }
      return selected;
    }

    return this.#store
      .listTargets()
      .filter(
        (target) =>
          !isTargetDeleted(target)
          && target.descriptor.remoteWorkspace === undefined
          && target.descriptor.trusted
          && !isPersonalDevelopmentTarget(target)
      );
  }

  async #discoverDeduplicatedRepos(
    targets: readonly StoredTarget[],
    signal?: AbortSignal,
    concurrency = 4
  ): Promise<readonly DiscoveredRepoGroup[]> {
    if (targets.length === 0) return [];

    const resolvedTargets = await mapWithConcurrency(
      targets,
      concurrency,
      async (target) => {
        const physicalMainRepo = await resolveMainRepoRoot(target.descriptor.workspaceRoot, { signal });
        if (physicalMainRepo === null) return null;
        const physicalTargetRoot = await resolvePhysicalOrMissingPath(target.descriptor.workspaceRoot);
        return {
          target,
          physicalMainRepo,
          comparableRepoKey: normalizeComparablePath(physicalMainRepo),
          isPrimaryCheckoutTarget:
            normalizeComparablePath(physicalTargetRoot) === normalizeComparablePath(physicalMainRepo)
            && !isLinkedWorktreeMetadata(target.metadata)
        };
      }
    );

    const byRepo = new Map<
      string,
      {
        physicalMainRepo: string;
        primaryDisplayName: string | undefined;
        fallbackDisplayName: string | undefined;
        targetIds: string[];
      }
    >();

    for (const item of resolvedTargets) {
      if (item === null) continue;
      const existing = byRepo.get(item.comparableRepoKey);
      const displayName = item.target.descriptor.displayName.trim();
      if (existing === undefined) {
        byRepo.set(item.comparableRepoKey, {
          physicalMainRepo: item.physicalMainRepo,
          primaryDisplayName: item.isPrimaryCheckoutTarget && displayName ? displayName : undefined,
          fallbackDisplayName: displayName || undefined,
          targetIds: [item.target.descriptor.id]
        });
      } else {
        if (!existing.targetIds.includes(item.target.descriptor.id)) {
          existing.targetIds.push(item.target.descriptor.id);
        }
        if (existing.primaryDisplayName === undefined && item.isPrimaryCheckoutTarget && displayName) {
          existing.primaryDisplayName = displayName;
        }
        if (existing.fallbackDisplayName === undefined && displayName) {
          existing.fallbackDisplayName = displayName;
        }
      }
    }

    const groups: DiscoveredRepoGroup[] = [];
    for (const [comparableRepoKey, entry] of byRepo) {
      const repoKey = createHash("sha256").update(comparableRepoKey).digest("hex");
      const folderName = basename(entry.physicalMainRepo) || entry.physicalMainRepo;
      groups.push({
        repoKey,
        physicalMainRepo: entry.physicalMainRepo,
        comparableRepoKey,
        repoDisplayName: entry.primaryDisplayName ?? folderName ?? entry.fallbackDisplayName ?? entry.physicalMainRepo,
        targetIds: entry.targetIds
      });
    }
    return groups;
  }

  #rememberCleanupTarget(cleanupId: string, entry: CleanupDirectoryEntry): void {
    if (this.#cleanupIdDirectory.has(cleanupId)) {
      this.#cleanupIdDirectory.delete(cleanupId);
    } else if (this.#cleanupIdDirectory.size >= MAX_CLEANUP_ID_CACHE_ENTRIES) {
      const oldestKey = this.#cleanupIdDirectory.keys().next().value;
      if (oldestKey !== undefined) {
        this.#cleanupIdDirectory.delete(oldestKey);
      }
    }
    this.#cleanupIdDirectory.set(cleanupId, entry);
  }

  #isSessionRunning(sessionId: string): boolean {
    try {
      if (this.#isSessionActive?.(sessionId) === true) {
        return true;
      }
    } catch {
      // Session may have been deleted concurrently.
    }
    try {
      return this.#store.listRuns({ sessionId, activeOnly: true, limit: 1 }).length > 0;
    } catch {
      return false;
    }
  }

  #safeGetPolicy(): WorktreeAutoCleanupPolicy | undefined {
    try {
      return this.getAutoCleanupPolicy();
    } catch {
      return undefined;
    }
  }

  #safeReadPolicyEnabled(): boolean {
    return this.#safeGetPolicy()?.enabled === true;
  }

  #armPolicyDebounceTimer(): void {
    this.#clearPolicyDebounceTimer();
    this.#policyDebounceTimer = setTimeout(() => {
      this.#policyDebounceTimer = undefined;
      if (this.#isStopped() || !this.#safeReadPolicyEnabled()) return;
      void this.runAutoCleanupSweep().catch(() => undefined);
    }, this.#debounceDelayMs);
    this.#policyDebounceTimer.unref();
  }

  #clearPolicyDebounceTimer(): void {
    if (this.#policyDebounceTimer !== undefined) {
      clearTimeout(this.#policyDebounceTimer);
      this.#policyDebounceTimer = undefined;
    }
  }
}

function isLinkedWorktreeMetadata(metadata: unknown): boolean {
  return (
    metadata !== null
    && typeof metadata === "object"
    && !Array.isArray(metadata)
    && typeof (metadata as Record<string, unknown>)["linkedWorktreeOfTargetId"] === "string"
  );
}
