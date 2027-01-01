import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { readProjectSnapshot, type ProjectSnapshotOperation, type ProjectSnapshotPage } from "./project-snapshot.js";
import { MANAGED_BRANCH_PREFIX, matchesWorktreeName, validWorktreeName } from "./managed-branch.js";
import { CheckoutReservations, verifyReservation } from "./checkout-reservation.js";
import { isWorktreeServiceError, WorktreeServiceError } from "./errors.js";
import { restoreMissingWorktreeBranch, runGit } from "./git.js";
import {
  hibernationHistory, inspectHibernationSource, keepPrivateHistory, releasePrivateHistory, restoreHibernatedEdits, restorePrivateHistory,
  verifyHibernateBytes, verifyPrivateHistory, wakeLockReason
} from "./hibernate.js";
import {
  applySparseProfile, assertSparseCheckout, inheritedSparseSelection, listSparseProfiles, requireSparseProfile, sameSparseProfile, validSparseSelection
} from "./sparse-profiles.js";
import {
  READ_ONLY_GIT_ENV,
  ReadOnlyGitUnavailableError,
  assertReadOnlyGitReady,
  withTemporaryObjectStore
} from "./read-only-git.js";
import { assertPooledIncludes, assertTrackedCheckoutBytes, cleanCapturedUntrackedFiles, copyWorktreeIncludeFiles, readWorktreeIncludeMatcher } from "./include-files.js";
import { lfsArchive, pinLfsArchive, releaseLfsArchive, restoreLfsArchive, transferLfsToStash, verifyLfsArchive } from "./lfs-recovery.js";
import { cancelWorktreeSourceUses, withWorktreeSourceLock, worktreeSourceInUse } from "./source-use.js";
import { assertCheckoutRegistration, hasGitOperation, isManagedDetachedOperation, isOperationCheckoutArchived, moveOperationCheckout,
  needsOperationCheckout, prepareOperationArchive } from "./operation-checkout.js";
import { deferRecycle, newRecyclePolicy, recycleFailureReason } from "./recycle-policy.js";
import { captureRegisteredRemoval, finishRegisteredRemoval } from "./registered-removal.js";
import { captureWorktreeRemovalEvidence, removeCoveredWorktreeFiles, sameRemovalInventory } from "./removal-evidence.js";
import {
  DEFAULT_WORKTREE_OPERATION_TIMEOUT_MS,
  WorktreeOperationControl,
  validateWorktreeTimeout
} from "./operation.js";
import {
  attachedWorktreeBranch,
  branchExists,
  hasUnsafeTrackedIndexFlags,
  isWorktreeCleanIgnoringIgnored,
  isWorktreeCompletelyClean,
  listWorktreeSources,
  probeWorktreeCwd,
  resolveWorktreeSource,
  worktreeHeadCommit,
  wouldOverwriteIgnoredFiles
} from "./repository.js";
import {
  isEntryLayoutSafe,
  pathInside,
  samePath,
  validateOrdinaryDirectory,
  WORKTREE_STATE_SIZE_ERROR,
  WorktreeStateStore,
  type HibernationHistory,
  type ManagedWorktreeEntry
} from "./state.js";
import {
  MAXIMUM_WORKTREE_SESSION_ID_CHARACTERS,
  type WorktreeAcquireOptions,
  type WorktreeAcquireRequest,
  type WorktreeAcquisition,
  type WorktreeCallOptions,
  type WorktreeCheckoutDeriveRequest,
  type WorktreeCwdDetection,
  type WorktreeDeriveRequest,
  type WorktreeExactReleaseRequest,
  type WorktreeHibernateOptions,
  type WorktreeHibernation,
  type WorktreeInitialization,
  type WorktreeInitializeOptions,
  type WorktreeLease,
  type WorktreeSparseProfiles,
  type WorktreeMergedRefreshNotice,
  type WorktreeRecycleControl,
  type WorktreeRecycleGuard,
  type WorktreeRecycleRecord,
  type WorktreeRelease,
  type WorktreeReleaseOptions,
  type WorktreeRemovalPreview,
  type WorktreeRemovalPreviewRequest,
  type WorktreeResult,
  type WorktreeServiceSnapshot,
  type WorktreeSourceResolution,
  type WorktreeSourceOption,
  type WorktreeSweepRecord
} from "./types.js";

const SNAPSHOT_REF_PREFIX = "refs/joko/worktree-snapshots";
const ENTRY_ID_PATTERN = /^[a-f0-9]{24}$/u;
const MERGED_ARCHIVE_REFRESH_TIMEOUT_MS = 8_000;
const CREATION_ROLLBACK_TIMEOUT_MS = 15_000;

export interface EphemeralWorktreeServiceOptions {
  readonly storageRoot: string;
  readonly operationTimeoutMs?: number;
  readonly now?: () => number;
  /** Enable only for the Product Session owner, never private child checkouts. */
  readonly recycle?: boolean;
}

interface DestructionResult {
  readonly pathRemoved: boolean;
  readonly branchPreserved: boolean;
}

interface WorktreeSnapshotSource {
  readonly source?: WorktreeSourceResolution;
  readonly sessionId: string;
  readonly path: string;
  readonly repositoryRoot: string;
}

const SNAPSHOT_IDENTITY_ENVIRONMENT = Object.freeze({
  GIT_AUTHOR_NAME: "Joko Workspace Snapshot",
  GIT_AUTHOR_EMAIL: "workspace-snapshot@invalid.example",
  GIT_COMMITTER_NAME: "Joko Workspace Snapshot",
  GIT_COMMITTER_EMAIL: "workspace-snapshot@invalid.example"
});

/** Device-local lifecycle owner for isolated, disposable Git worktrees. */
export class EphemeralWorktreeService {
  readonly #storageRoot: string;
  readonly #operationTimeoutMs: number;
  readonly #now: () => number;
  readonly #activating = new Set<string>();
  readonly #unverifiedReservations = new Set<string>();
  readonly #recycle: boolean;
  #store: WorktreeStateStore | undefined;
  #initialized = false;
  #disposed = false;
  #tail: Promise<void> = Promise.resolve();

  constructor(options: EphemeralWorktreeServiceOptions) {
    if (options === null || typeof options !== "object") {
      throw new TypeError("Worktree service options are required.");
    }
    if (typeof options.storageRoot !== "string" || options.storageRoot.length === 0) {
      throw new TypeError("Worktree storageRoot is required.");
    }
    if (options.now !== undefined && typeof options.now !== "function") {
      throw new TypeError("Worktree now must be a function.");
    }
    this.#storageRoot = options.storageRoot;
    this.#operationTimeoutMs = validateWorktreeTimeout(
      options.operationTimeoutMs ?? DEFAULT_WORKTREE_OPERATION_TIMEOUT_MS,
      "operationTimeoutMs"
    );
    this.#now = options.now ?? Date.now;
    this.#recycle = options.recycle === true;
  }

  initialize(options?: WorktreeInitializeOptions): Promise<WorktreeResult<WorktreeInitialization>> {
    return this.#serialize(options, false, async (control) => {
      if (this.#initialized) {
        const store = this.#requireStore();
        return {
          storageRoot: store.root,
          removed: 0,
          preserved: store.entries().length,
          records: store.entries().map((entry) => sweepRecord(entry, "preserved", "service_already_initialized"))
        };
      }
      const store = await WorktreeStateStore.open(this.#storageRoot, control);
      this.#store = store;
      const retained = validateRetainedSessionIds(options?.retainSessionIds);
      const preservedOwners = validateRetainedSessionIds(options?.preserveSessionIds);
      if ([...retained].some((sessionId) => preservedOwners.has(sessionId))) {
        throw invalidArgument(
          "preserveSessionIds",
          "A Session cannot be both live and archived during worktree recovery."
        );
      }
      const records: WorktreeSweepRecord[] = [];
      for (const entry of store.entries()) {
        control.check();
        if (entry.pool) {
          if (entry.pool.nextBranch) await this.#recoverPooledBranch(entry, control).catch(() => undefined);
          records.push(sweepRecord(entry, "preserved", "parked_checkout"));
          continue;
        }
        if (options?.deferRecycle === true && entry.recycle !== undefined) {
          records.push(sweepRecord(entry, "preserved", "pending_recycle"));
          continue;
        }
        if (options?.preserveUnclaimed === true && !retained.has(entry.sessionId) && !preservedOwners.has(entry.sessionId)) {
          records.push(sweepRecord(entry, "preserved", "external_writer_unconfirmed"));
          continue;
        }
        try {
          if (entry.status === "creating") {
            await this.#rollbackCreation(entry, control);
            records.push(sweepRecord(entry, "removed", "interrupted_creation"));
            continue;
          }
          if (preservedOwners.has(entry.sessionId)) {
            const release = await this.#releaseEntry(entry, true, control);
            records.push(sweepRecord(entry, "preserved", release.reason ?? "archived_session"));
            continue;
          }
          if (retained.has(entry.sessionId)) {
            if (hibernationHistory(entry)) {
              // A live hibernated task must wake only for an authorized use of its exact lease.
              records.push(sweepRecord(entry, "preserved", "hibernated"));
              continue;
            }
            const { entry: active } = await this.#restoreEntry(entry, control, options);
            records.push(sweepRecord(active, "preserved", "live_session"));
            continue;
          }
          const release = await this.#releaseEntry(entry, false, control);
          records.push(sweepRecord(
            entry,
            release.status === "destroyed" || release.status === "not_found" ? "removed" : "preserved",
            release.reason
          ));
        } catch (error) {
          const current = store.get(entry.id);
          if (current?.status === "reserved") this.#unverifiedReservations.add(current.id);
          if (current !== undefined && current.status !== "creating" && current.status !== "reserved") {
            await store.set(preservedEntry(current, this.#now()), control).catch(() => undefined);
          }
          records.push(sweepRecord(entry, "preserved", errorCode(error)));
        }
      }
      this.#initialized = true;
      return Object.freeze({
        storageRoot: store.root,
        removed: records.filter((record) => record.status === "removed").length,
        preserved: records.filter((record) => record.status === "preserved").length,
        records: Object.freeze(records)
      });
    });
  }

  listSources(cwd: string, options?: WorktreeCallOptions): Promise<WorktreeResult<readonly WorktreeSourceOption[]>> {
    return this.#serialize(options, true, async (control) => {
      const detection = await probeWorktreeCwd(cwd, control);
      if (detection.isLinkedWorktree) {
        throw new WorktreeServiceError("CWD_IS_WORKTREE", "A linked worktree cannot be used as a worktree base.");
      }
      this.#assertRepositorySeparated(detection.repositoryRoot);
      return listWorktreeSources(detection, control);
    });
  }

  #reserved(request: WorktreeExactReleaseRequest): ManagedWorktreeEntry {
    const expected = validateExactReleaseRequest(request);
    const entry = this.#requireStore().get(expected.leaseId);
    if (!entry || entry.status !== "reserved" || this.#activating.has(entry.id)
      || !sameExactReleaseLease(leaseFromEntry(entry), expected)) {
      throw new WorktreeServiceError("SESSION_CONFLICT", "The original reserved checkout is no longer available.");
    }
    return entry;
  }

  verifyReservation(request: WorktreeExactReleaseRequest, options?: WorktreeCallOptions): Promise<WorktreeResult<void>> {
    return this.#serialize(options, true, async control => {
      const entry = this.#reserved(request);
      await this.#validateManagedPath(entry, true);
      await verifyReservation(entry, control);
      this.#unverifiedReservations.delete(entry.id);
    });
  }

  queryReservation(request: WorktreeExactReleaseRequest, operation: ProjectSnapshotOperation, args: Readonly<Record<string, unknown>>,
    options?: WorktreeCallOptions): Promise<WorktreeResult<ProjectSnapshotPage>> {
    return this.#serialize({ ...options, timeoutMs: Math.min(options?.timeoutMs ?? this.#operationTimeoutMs, 30_000) }, true, async control => {
      const entry = this.#reserved(request);
      await this.#validateManagedPath(entry, true);
      await verifyReservation(entry, control);
      const page = await readProjectSnapshot(entry, operation, args, control);
      await this.#validateManagedPath(entry, true);
      await verifyReservation(entry, control);
      return page;
    });
  }

  /** Reconcile an activation interrupted after publishing the Git checkout
   * but before its original task acknowledged the operation. */
  verifyActivatedReservation(request: WorktreeExactReleaseRequest, options?: WorktreeCallOptions): Promise<WorktreeResult<void>> {
    return this.#serialize(options, true, async control => {
      const expected = validateExactReleaseRequest(request);
      const entry = this.#requireStore().get(expected.leaseId);
      if (!expected.checkoutPending || !entry || entry.status !== "active" || entry.pool || entry.recycle
        || !sameExactReleaseLease({ ...leaseFromEntry(entry), checkoutPending: true }, expected)) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The activated checkout owner changed.");
      }
      await this.#validateCheckout(entry, control);
      if (await attachedWorktreeBranch(entry.path, control) !== entry.branch
        || await worktreeHeadCommit(entry.path, control) !== entry.source.commit) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The activated checkout moved.");
      }
      if (entry.source.sparseProfile) {
        await requireSparseProfile(entry.repositoryRoot, entry.source.sparseProfile, control);
        await assertSparseCheckout(entry.path, entry.source.sparseProfile, control);
      }
    });
  }

  activateReservation(request: WorktreeExactReleaseRequest, options?: WorktreeCallOptions): Promise<WorktreeResult<WorktreeLease>> {
    return this.#serialize(options, true, async control => {
      const entry = this.#reserved(request);
      return withWorktreeSourceLock(entry.path, async () => {
        await this.#validateManagedPath(entry, true);
        if (await worktreeSourceInUse(entry.path)) throw new WorktreeServiceError("SESSION_CONFLICT", "The reserved slot is in use.");
        const reservations = new CheckoutReservations(this.#requireStore(), this.#now);
        const current = entry.reservation?.phase === "ready" ? entry : await reservations.recover(entry, control);
        if (current.status === "active") return leaseFromEntry(current);
        const active = await reservations.activate(current, control, closed => {
          this.#activating.add(entry.id);
          void closed.then(() => this.#activating.delete(entry.id));
        });
        return leaseFromEntry(active);
      });
    });
  }

  verifySparseLease(request: WorktreeExactReleaseRequest, options?: WorktreeCallOptions): Promise<WorktreeResult<void>> {
    return this.#serialize(options, true, async control => {
      const expected = validateExactReleaseRequest(request);
      const entry = this.#requireStore().get(expected.leaseId);
      if (!entry || entry.status !== "active" || entry.pool || !entry.source.sparseProfile
        || !sameExactReleaseLease(leaseFromEntry(entry), expected)) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The sparse checkout no longer belongs to this task.");
      }
      await this.#validateCheckout(entry, control);
      await requireSparseProfile(entry.repositoryRoot, entry.source.sparseProfile, control);
      await assertSparseCheckout(entry.path, entry.source.sparseProfile, control);
    });
  }

  listSparseProfiles(cwd: string, options?: WorktreeCallOptions): Promise<WorktreeResult<WorktreeSparseProfiles>> {
    return this.#serialize(options, true, async control => {
      const detection = await probeWorktreeCwd(cwd, control);
      if (detection.isLinkedWorktree) {
        throw new WorktreeServiceError("CWD_IS_WORKTREE", "A linked worktree cannot be used as a worktree base.");
      }
      this.#assertRepositorySeparated(detection.repositoryRoot);
      return listSparseProfiles(detection.repositoryRoot, control);
    });
  }

  detectCwd(cwd: string, options?: WorktreeCallOptions): Promise<WorktreeResult<WorktreeCwdDetection>> {
    return this.#serialize(options, true, (control) => probeWorktreeCwd(cwd, control));
  }

  resolveSource(
    input: { readonly cwd: string; readonly sourceRef?: string; readonly refreshRemote?: boolean },
    options?: WorktreeCallOptions
  ): Promise<WorktreeResult<WorktreeSourceResolution>> {
    return this.#serialize(options, true, async (control) => {
      if (!isRecord(input) || hasUnsupportedKeys(input, ["cwd", "sourceRef", "refreshRemote"])) {
        throw invalidArgument("input", "The source-resolution request is invalid.");
      }
      if (input.refreshRemote !== undefined && typeof input.refreshRemote !== "boolean") {
        throw invalidArgument("refreshRemote", "refreshRemote must be a boolean.");
      }
      const detection = await probeWorktreeCwd(input.cwd, control);
      if (detection.isLinkedWorktree) {
        throw new WorktreeServiceError("CWD_IS_WORKTREE", "A linked worktree cannot be used as a worktree base.");
      }
      this.#assertRepositorySeparated(detection.repositoryRoot);
      return resolveWorktreeSource(detection, input.sourceRef, input.refreshRemote === true, control);
    });
  }

  pooledLeases(owner: string): readonly WorktreeLease[] {
    return (this.#store?.entries() ?? []).filter(entry => entry.pool?.owner === owner && !entry.pool.nextBranch).map(leaseFromEntry);
  }

  parkLease(lease: WorktreeLease, owner: string, options?: WorktreeCallOptions, assertUnused?: () => void): Promise<WorktreeResult<WorktreeLease>> {
    return this.#serialize(options, true, async control => {
      const store = this.#requireStore();
      const entry = store.get(lease.id);
      if (!entry || entry.status !== "active" || entry.recycle || entry.archiveSnapshot || entry.pool
        || !sameExactReleaseLease(leaseFromEntry(entry), { ...lease, leaseId: lease.id })) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The original checkout cannot be parked.");
      }
      return withWorktreeSourceLock(entry.path, async () => {
        const fingerprint = await this.#poolFingerprint(entry, control);
        await store.set({ ...entry, pool: { owner, fingerprint }, updatedAt: this.#now() }, control, assertUnused);
        return leaseFromEntry(entry);
      }, control.signal);
    });
  }

  async #poolFingerprint(entry: ManagedWorktreeEntry, control: WorktreeOperationControl): Promise<string> {
    await this.#validateCheckout(entry, control);
    const changed = () => new WorktreeServiceError("SESSION_CONFLICT", "The parked checkout changed or is still in use.");
    if (await pathExists(join(entry.path, ".worktree-keep")) || await cancelWorktreeSourceUses(entry.path)) throw changed();
    const records = (await runGit(["worktree", "list", "--porcelain", "-z"], entry.repositoryRoot, control))
      .stdout.split("\0\0").map(record => record.split("\0"));
    const attached = records.filter(record => record.includes("branch refs/heads/" + entry.branch));
    const registration = attached[0];
    if (attached.length !== 1 || !registration?.[0]?.startsWith("worktree ") || !samePath(registration[0].slice(9), entry.path)
      || !registration.includes("HEAD " + entry.source.commit) || registration.some(line => /^(?:locked|prunable)\b/u.test(line))
      || await attachedWorktreeBranch(entry.path, control) !== entry.branch
      || await worktreeHeadCommit(entry.path, control) !== entry.source.commit
      || !(await isWorktreeCleanIgnoringIgnored(entry.path, control, entry.source?.sparseProfile))) throw changed();
    const before = await captureWorktreeRemovalEvidence(entry.path, control);
    if (!before) throw changed();
    await assertTrackedCheckoutBytes(entry.path, entry.source.commit, control, entry.source.sparseProfile);
    await assertPooledIncludes(entry.repositoryRoot, entry.path, control);
    const fingerprint = createHash("sha256").update(JSON.stringify(before)).digest("hex");
    if (entry.pool && fingerprint !== entry.pool.fingerprint) throw changed();
    if (JSON.stringify(await captureWorktreeRemovalEvidence(entry.path, control)) !== JSON.stringify(before)) throw changed();
    control.check();
    return fingerprint;
  }

  async #recoverPooledBranch(entry: ManagedWorktreeEntry, control: WorktreeOperationControl): Promise<void> {
    if (!entry.pool?.nextBranch) return;
    await withWorktreeSourceLock(entry.path, async () => {
      await this.#validateCheckout(entry, control);
      const attached = await attachedWorktreeBranch(entry.path, control);
      if (!entry.pool || !attached || (attached !== entry.branch && attached !== entry.pool.nextBranch)) return;
      const settled = { ...entry, branch: attached, pool: { owner: entry.pool.owner, fingerprint: entry.pool.fingerprint } };
      await this.#poolFingerprint(settled, control);
      await this.#requireStore().set(settled, control);
    }, control.signal);
  }

  async #claimPooledCheckout(candidate: { readonly lease: WorktreeLease; readonly owner: string; readonly assertUnused?: () => void },
    sessionId: string, root: string, source: WorktreeSourceResolution, control: WorktreeOperationControl, worktreeName?: string
  ): Promise<ManagedWorktreeEntry | undefined> {
    const store = this.#requireStore();
    const entry = store.get(candidate.lease.id);
    // Transfer only a byte-identical base. A different source requires a fresh
    // checkout and cannot authorize resetting or cleaning this directory.
    if (!entry?.pool || entry.pool.owner !== candidate.owner || entry.pool.nextBranch || !samePath(root, entry.repositoryRoot)
      || source.commit !== entry.source.commit || !sameSparseProfile(source.sparseProfile, entry.source.sparseProfile)
      || !sameExactReleaseLease(leaseFromEntry(entry),
        { ...candidate.lease, leaseId: candidate.lease.id })) return;
    const pool = entry.pool;
    return withWorktreeSourceLock(entry.path, async () => {
      if (source.sparseProfile) await requireSparseProfile(root, source.sparseProfile, control);
      const branch = await this.#uniqueBranch(sessionId, root, control, worktreeName);
      await this.#poolFingerprint(entry, control);
      await store.set({ ...entry, pool: { ...pool, nextBranch: branch } }, control, candidate.assertUnused);
      // Rename, without force, while preserving the original files and index.
      // An interrupted state commit leaves both possible names in the journal.
      candidate.assertUnused?.();
      await runGit(["branch", "-m", entry.branch, branch], entry.path, control);
      await this.#poolFingerprint({ ...entry, branch }, control);
      if (source.sparseProfile) await requireSparseProfile(root, source.sparseProfile, control);
      const now = this.#now();
      const next: ManagedWorktreeEntry = {
        id: createHash("sha256").update(randomUUID()).digest("hex").slice(0, 24),
        slotId: entry.slotId, repositoryId: entry.repositoryId, repositoryRoot: entry.repositoryRoot,
        path: entry.path, sessionId, source, branch, status: "active", createdAt: now, updatedAt: now
      };
      await store.replaceLease(store.get(entry.id)!, next, control, candidate.assertUnused);
      return next;
    }, control.signal);
  }

  acquire(
    request: WorktreeAcquireRequest,
    options?: WorktreeAcquireOptions,
    candidate?: { readonly lease: WorktreeLease; readonly owner: string; readonly assertUnused?: () => void }
  ): Promise<WorktreeResult<WorktreeAcquisition>> {
    return this.#serialize(options, true, async (control) => {
      const accepted = validateAcquireRequest(request);
      const store = this.#requireStore();
      const existing = store.entries().find((entry) => entry.sessionId === accepted.sessionId);
      if (existing && hibernationHistory(existing) && !options?.expectedLease) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "Waking the hibernated checkout requires its exact original lease.");
      }
      if (options?.expectedLease && (!existing || existing.status === "creating"
        || !sameExactReleaseLease(leaseFromEntry(existing), validateExactReleaseRequest(options.expectedLease)))) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The original Session worktree is no longer available.");
      }
      const detection = await probeWorktreeCwd(accepted.cwd, control);
      if (existing !== undefined) {
        if (existing.pool) throw new WorktreeServiceError("SESSION_CONFLICT", "The prior worktree owner is retired.");
        if ((!options?.expectedLease && (existing.status === "reserved") !== !!accepted.onDemand)
          || (accepted.worktreeName !== undefined && !matchesWorktreeName(existing.branch, accepted.worktreeName))
          || !samePath(existing.repositoryRoot, detection.repositoryRoot)
          || (accepted.sparseProfile && !sameSparseProfile(accepted.sparseProfile, existing.source.sparseProfile))) {
          throw new WorktreeServiceError(
            "SESSION_CONFLICT",
            "The session already owns a different worktree lease.",
            { sessionId: accepted.sessionId }
          );
        }
        if (existing.status === "creating") {
          await this.#rollbackCreation(existing, control);
        } else {
          const restored = await this.#restoreEntry(existing, control, options);
          return Object.freeze({
            lease: leaseFromEntry(restored.entry),
            existing: true,
            ...(restored.mergedRefresh === undefined ? {} : { mergedRefresh: restored.mergedRefresh })
          });
        }
      }

      if (detection.isLinkedWorktree) {
        throw new WorktreeServiceError("CWD_IS_WORKTREE", "A linked worktree cannot be used as a worktree base.");
      }
      this.#assertRepositorySeparated(detection.repositoryRoot);
      const resolved = await resolveWorktreeSource(
        detection,
        accepted.sourceRef,
        accepted.refreshRemote === true,
        control,
        accepted.handoffBase,
        accepted.handoffBase && !accepted.sourceRef ? options?.readHandoffSource?.(detection.repositoryRoot) : undefined
      );

      const sparseProfile = accepted.sparseProfile ?? await inheritedSparseSelection(detection.repositoryRoot, control);
      const source = sparseProfile ? { ...resolved, sparseProfile } : resolved;
      if (!accepted.onDemand && candidate && sameSparseProfile(sparseProfile, candidate.lease.source.sparseProfile)) {
        const reused = await this.#claimPooledCheckout(candidate, accepted.sessionId, detection.repositoryRoot, source, control, accepted.worktreeName);
        if (reused) return Object.freeze({ lease: leaseFromEntry(reused), existing: false });
      }
      const created = await this.#createEntry(detection, accepted.sessionId, source, control, undefined, undefined, accepted.onDemand, accepted.worktreeName);
      return Object.freeze({ lease: leaseFromEntry(created), existing: false });
    });
  }

  derive(
    request: WorktreeDeriveRequest,
    options?: WorktreeCallOptions
  ): Promise<WorktreeResult<WorktreeAcquisition>> {
    return this.#serialize(options, true, async (control) => {
      const accepted = validateDeriveRequest(request);
      const store = this.#requireStore();
      if (store.entries().some((entry) => entry.sessionId === accepted.sessionId)) {
        throw new WorktreeServiceError(
          "SESSION_CONFLICT",
          "The derived Session already owns a worktree lease.",
          { sessionId: accepted.sessionId }
        );
      }
      const source = store.entries().find((entry) => entry.sessionId === accepted.sourceSessionId);
      if (source === undefined || source.id !== accepted.sourceLeaseId || source.pool || source.status !== "active") {
        throw new WorktreeServiceError(
          "SESSION_CONFLICT",
          "The source Session no longer owns the active worktree lease.",
          { sourceSessionId: accepted.sourceSessionId }
        );
      }
      await this.#validateCheckout(source, control);
      if (await attachedWorktreeBranch(source.path, control) !== source.branch) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The source worktree branch changed before derivation.");
      }
      const sourceDetection = await probeWorktreeCwd(source.path, control);
      const repositoryDetection = await probeWorktreeCwd(source.repositoryRoot, control);
      if (!sourceDetection.isLinkedWorktree
        || !samePath(sourceDetection.cwd, source.path)
        || !samePath(sourceDetection.repositoryRoot, source.path)
        || repositoryDetection.isLinkedWorktree
        || !samePath(repositoryDetection.repositoryRoot, source.repositoryRoot)
        || !samePath(sourceDetection.gitCommonDirectory, repositoryDetection.gitCommonDirectory)) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The source worktree identity changed before derivation.");
      }

      const sourceHead = await worktreeHeadCommit(source.path, control);
      if (sourceHead === undefined) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The source worktree has no stable HEAD commit.");
      }
      return this.#deriveCapturedCheckout(
        accepted.sessionId,
        source,
        repositoryDetection,
        sourceHead,
        async snapshotSha => {
          await assertCheckoutRegistration(source, control);
          return await attachedWorktreeBranch(source.path, control) === source.branch
            && await this.#sourceSnapshotStillCurrent(source, sourceHead, snapshotSha, control);
        },
        control
      );
    });
  }

  deriveFromCheckout(
    request: WorktreeCheckoutDeriveRequest,
    options?: WorktreeCallOptions
  ): Promise<WorktreeResult<WorktreeAcquisition>> {
    return this.#serialize(options, true, async (control) => {
      const accepted = validateCheckoutDeriveRequest(request);
      const detection = await probeWorktreeCwd(accepted.sourceCwd, control);
      if (detection.isLinkedWorktree) {
        throw new WorktreeServiceError(
          "CWD_IS_WORKTREE",
          "An externally linked worktree cannot be used as an ordinary checkout derivation source."
        );
      }
      this.#assertRepositorySeparated(detection.repositoryRoot);
      const source: WorktreeSnapshotSource = {
        sessionId: accepted.sourceSessionId,
        path: detection.repositoryRoot,
        repositoryRoot: detection.repositoryRoot
      };
      return this.#deriveCapturedCheckout(
        accepted.sessionId,
        source,
        detection,
        detection.headCommit,
        async (snapshotSha) => {
          const current = await probeWorktreeCwd(accepted.sourceCwd, control);
          if (
            current.isLinkedWorktree
            || current.currentBranch !== detection.currentBranch
            || !samePath(current.cwd, detection.cwd)
            || !samePath(current.repositoryRoot, detection.repositoryRoot)
            || !samePath(current.gitCommonDirectory, detection.gitCommonDirectory)
          ) return false;
          return this.#sourceSnapshotStillCurrent(source, detection.headCommit, snapshotSha, control);
        },
        control
      );
    });
  }

  /** Clone a checkout owned by another service's exact lease. The composition
   * owner supplies a synchronous durable-authority fence at every boundary. */
  deriveFromOwnedCheckout(
    sessionId: string,
    sourceLease: WorktreeLease,
    assertSourceCurrent: () => void,
    options?: WorktreeCallOptions
  ): Promise<WorktreeResult<WorktreeAcquisition>> {
    return this.#serialize(options, true, async control => {
      validateSessionId(sessionId);
      const source = validateExactReleaseRequest({ sessionId: sourceLease.sessionId, leaseId: sourceLease.id,
        path: sourceLease.path, repositoryRoot: sourceLease.repositoryRoot, branch: sourceLease.branch,
        source: sourceLease.source, acquiredAt: sourceLease.acquiredAt });
      assertSourceCurrent();
      await assertCheckoutRegistration(source, control);
      const sourceDetection = await probeWorktreeCwd(source.path, control);
      const repositoryDetection = await probeWorktreeCwd(source.repositoryRoot, control);
      if (!sourceDetection.isLinkedWorktree || !samePath(sourceDetection.repositoryRoot, source.path)
        || repositoryDetection.isLinkedWorktree || !samePath(repositoryDetection.repositoryRoot, source.repositoryRoot)
        || !samePath(sourceDetection.gitCommonDirectory, repositoryDetection.gitCommonDirectory)
        || await attachedWorktreeBranch(source.path, control) !== source.branch) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The external owned checkout identity changed.");
      }
      this.#assertRepositorySeparated(repositoryDetection.repositoryRoot);
      const head = await worktreeHeadCommit(source.path, control);
      if (head === undefined) throw new WorktreeServiceError("SESSION_CONFLICT", "The owned checkout has no stable HEAD.");
      return this.#deriveCapturedCheckout(sessionId, source, repositoryDetection, head, async snapshot => {
        assertSourceCurrent();
        await assertCheckoutRegistration(source, control);
        return await attachedWorktreeBranch(source.path, control) === source.branch
          && await this.#sourceSnapshotStillCurrent(source, head, snapshot, control);
      }, control, assertSourceCurrent);
    });
  }

  async #deriveCapturedCheckout(
    sessionId: string,
    source: WorktreeSnapshotSource,
    repositoryDetection: WorktreeCwdDetection,
    sourceHead: string,
    sourceStillCurrent: (snapshotSha: string | undefined) => Promise<boolean>,
    control: WorktreeOperationControl,
    assertSourceCurrent?: () => void
  ): Promise<WorktreeAcquisition> {
    const store = this.#requireStore();
    if (store.entries().some((entry) => entry.sessionId === sessionId)) {
      throw new WorktreeServiceError(
        "SESSION_CONFLICT",
        "The derived Session already owns a worktree lease.",
        { sessionId }
      );
    }
    const snapshotSha = await this.#createDirtySnapshotObject(source, control, true);
    if (!(await sourceStillCurrent(snapshotSha))) {
      throw new WorktreeServiceError("SESSION_CONFLICT", "The source checkout changed while it was being captured.");
    }

    // Applying a snapshot is part of creation, not work on a published lease.
    // An interrupted apply must leave the same pending owner for reconciliation.
    const created = await this.#createEntry(repositoryDetection, sessionId, {
      ref: sourceHead,
      commit: sourceHead,
      refreshed: false,
      strategy: "explicit",
      ...(source.source?.sparseProfile && { sparseProfile: source.source.sparseProfile }),
      reason: "derived_session_snapshot"
    }, control, async (pending, onUnconfirmedExit) => {
      if (snapshotSha !== undefined) {
        assertSourceCurrent?.();
        await runGit(["stash", "apply", "--index", snapshotSha], pending.path, control, { onUnconfirmedExit });
      }
      assertSourceCurrent?.();
      await this.#validateCheckout(pending, control);
      await copyWorktreeIncludeFiles(source.path, pending.path, control);
      if (!(await sourceStillCurrent(snapshotSha))) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The source checkout changed before derivation completed.");
      }
      await this.#validateCheckout(pending, control);
      if (await attachedWorktreeBranch(pending.path, control) !== pending.branch
        || !(await this.#sourceSnapshotStillCurrent(pending, sourceHead, snapshotSha, control))) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The derived worktree did not reproduce the captured source state.");
      }
    }, assertSourceCurrent);
    return Object.freeze({ lease: leaseFromEntry(created), existing: false });
  }

  previewRemoval(
    request: WorktreeRemovalPreviewRequest,
    options?: WorktreeCallOptions
  ): Promise<WorktreeResult<WorktreeRemovalPreview>> {
    return this.#serialize(options, true, async (control) => {
      const accepted = validateRemovalPreviewRequest(request);
      const entry = this.#requireStore().entries().find(
        (candidate) => candidate.sessionId === accepted.sessionId && candidate.id === accepted.leaseId
      );
      if (entry === undefined || entry.pool) {
        throw new WorktreeServiceError(
          "SESSION_CONFLICT",
          "The Session no longer owns the requested worktree lease.",
          { sessionId: accepted.sessionId }
        );
      }
      await this.#validateManagedRecord(entry);
      await validateOrdinaryDirectory(
        entry.repositoryRoot,
        "REPOSITORY_UNSAFE",
        "The managed repository is unavailable during removal preview."
      );
      if (entry.status === "reserved") {
        await this.#validateManagedPath(entry, true);
        await verifyReservation(entry, control);
        return Object.freeze({ state: "active" as const, dirty: false, gitOperation: false });
      }
      if (entry.status === "active") {
        if (entry.archiveSnapshot !== undefined || entry.pendingOwnerRefTransition !== undefined
          || entry.checkoutCleanup !== undefined || entry.deletionTransfer !== undefined) {
          throw new WorktreeServiceError(
            "STATE_CORRUPT",
            "An active Session worktree conflicts with durable removal state."
          );
        }
        await this.#validateCheckout(entry, control);
        const branch = await attachedWorktreeBranch(entry.path, control);
        if (branch !== entry.branch && !(branch === undefined && await isManagedDetachedOperation(entry, control))) {
          throw new WorktreeServiceError(
            "SESSION_CONFLICT",
            "The Session worktree branch changed before removal preview."
          );
        }
        const dirty = !(await isWorktreeCompletelyClean(entry.path, control, entry.source?.sparseProfile));
        return Object.freeze({
          state: "active" as const, dirty,
          gitOperation: dirty && await needsOperationCheckout(entry.path, control)
        });
      }
      if (entry.status === "preserved" && entry.archiveSnapshot !== undefined) {
        if (entry.archiveSnapshot.kind === "operation") {
          if (!await isOperationCheckoutArchived(entry, entry.archiveSnapshot, control)) {
            throw new WorktreeServiceError("SESSION_CONFLICT", "The interrupted Git checkout is still being archived.");
          }
          return Object.freeze({ state: "preserved" as const, dirty: true, gitOperation: true });
        }
        if (await pathExists(entry.path)) {
          throw new WorktreeServiceError(
            "SESSION_CONFLICT",
            "The preserved Session worktree unexpectedly still has a checkout."
          );
        }
        await this.#assertRecordedBranchTip(entry, control);
        await verifyLfsArchive(entry, control);
        await verifyPrivateHistory(entry, control);
        if (entry.pendingOwnerRefTransition !== undefined || entry.checkoutCleanup !== undefined
          || entry.deletionTransfer !== undefined) {
          throw new WorktreeServiceError(
            "SESSION_CONFLICT",
            "The preserved Session worktree is changing recovery ownership."
          );
        }
        const ownerSha = await this.#snapshotSha(entry, control);
        if (entry.archiveSnapshot.kind === "clean" && ownerSha !== undefined) {
          throw new WorktreeServiceError(
            "SESSION_CONFLICT",
            "A clean Session archive conflicts with a Git recovery object."
          );
        }
        if (entry.archiveSnapshot.kind === "dirty" && ownerSha === undefined) {
          throw new WorktreeServiceError(
            "STATE_CORRUPT",
            "The dirty Session archive is missing its authoritative owner reference."
          );
        }
        if (entry.archiveSnapshot.kind === "dirty" && ownerSha !== entry.archiveSnapshot.sha) {
          throw new WorktreeServiceError(
            "SESSION_CONFLICT",
            "The dirty Session archive owner reference moved away from its durable object identity."
          );
        }
        return Object.freeze({
          state: "preserved" as const,
          gitOperation: false, dirty: entry.archiveSnapshot.kind === "dirty"
        });
      }
      throw new WorktreeServiceError(
        "SESSION_CONFLICT",
        "The Session worktree is changing ownership."
      );
    });
  }

  /** Includes interrupted captures. Only acquire with the same exact lease can consume their recovery records. */
  isHibernatingExact(input: WorktreeExactReleaseRequest): boolean {
    if (!this.#initialized || this.#disposed) return false;
    const entry = this.#store?.get(input.leaseId);
    return !!entry && !entry.pool && !!hibernationHistory(entry) && sameExactReleaseLease(leaseFromEntry(entry), input);
  }

  /** One-shot admission. No pending recycle intent survives a declined request. */
  hibernateExact(input: WorktreeExactReleaseRequest, options: WorktreeHibernateOptions): Promise<WorktreeResult<WorktreeHibernation>> {
    return this.#serialize(options, true, async control => {
      const accepted = validateExactReleaseRequest(input);
      if (typeof options?.checkReferences !== "function" || options.requireClean !== undefined && typeof options.requireClean !== "boolean"
        || options.lastFileActivityCutoff !== undefined && !Number.isSafeInteger(options.lastFileActivityCutoff)) {
        throw invalidArgument("hibernate", "An exact checkout and verified task ownership are required.");
      }
      const store = this.#requireStore();
      const owner = (): ManagedWorktreeEntry => {
        const entry = store.get(accepted.leaseId);
        if (!entry || entry.pool || entry.recycle || !sameExactReleaseLease(leaseFromEntry(entry), accepted)) {
          throw new WorktreeServiceError("SESSION_CONFLICT", "The task does not exclusively own the requested checkout.");
        }
        return entry;
      };
      const admit = async () => {
        control.check();
        if (await options.checkReferences(leaseFromEntry(owner())) !== true) {
          throw new WorktreeServiceError("SESSION_CONFLICT", "The worktree is in use or its references cannot be verified.");
        }
        control.check();
      };
      const receipt = async (alreadyHibernated: boolean) => {
        const entry = owner(), snapshot = entry.archiveSnapshot;
        if (!snapshot || snapshot.kind === "operation" || !snapshot.history || entry.status !== "preserved" || entry.checkoutRemoval
          || entry.checkoutCleanup || entry.pendingOwnerRefTransition || entry.deletionTransfer || await pathExists(entry.path)) {
          throw new WorktreeServiceError("SESSION_CONFLICT", "The worktree is not durably hibernated.");
        }
        await this.#validatedArchiveSnapshot(entry, control);
        await verifyLfsArchive(entry, control);
        await verifyPrivateHistory(entry, control);
        if (options.requireClean && snapshot.kind === "dirty") throw dirtyHibernation();
        return Object.freeze({ snapshotHead: snapshot.branchHeadSha, dirtyArchived: snapshot.kind === "dirty", alreadyHibernated });
      };
      await this.#validateManagedRecord(owner());
      return withWorktreeSourceLock(owner().path, async () => {
        await admit();
        const original = owner();
        if (original.status === "preserved") return receipt(true);
        if (original.status !== "active" || original.archiveSnapshot || original.checkoutRemoval || await worktreeSourceInUse(original.path)) {
          throw new WorktreeServiceError("SESSION_CONFLICT", "The worktree is changing ownership.");
        }
        await this.#validateCheckout(original, control);
        await this.#validatedArchiveSnapshot(original, control);
        const inspect = (cutoff?: number) => inspectHibernationSource(original, control, cutoff);
        const source = await inspect(options.lastFileActivityCutoff);
        const checkSource = async (cutoff?: number) => {
          await admit();
          if (JSON.stringify(await inspect(cutoff)) !== JSON.stringify(source)) {
            throw new WorktreeServiceError("SESSION_CONFLICT", "The original checkout or its private Git history changed.");
          }
        };
        const clean = () => isWorktreeCompletelyClean(original.path, control, original.source.sparseProfile);
        const dirty = !(await clean());
        if (dirty && options.requireClean) throw dirtyHibernation();
        const sha = dirty ? await this.#createDirtySnapshotObject(original, control, true) : undefined;
        if (dirty && !sha) throw dirtyHibernation();
        await verifyHibernateBytes(original, source.head, sha, control);
        await checkSource(options.lastFileActivityCutoff);
        if (!await this.#sourceSnapshotStillCurrent(original, source.head, sha, control)) throw dirtyHibernation();
        if (options.quiesce) {
          await options.quiesce();
          await checkSource(options.lastFileActivityCutoff);
          if (!await this.#sourceSnapshotStillCurrent(original, source.head, sha, control)) throw dirtyHibernation();
          await verifyHibernateBytes(original, source.head, sha, control);
        }
        if (sha) {
          await this.#recordDirtyArchive(original, sha, control, undefined, source.history);
          await runGit(["update-ref", snapshotRefFor(original.sessionId), sha, ""], original.repositoryRoot, control);
          await this.#clearPendingOwnerRef(original, control);
        } else await this.#recordCleanArchive(original, control, source.history);
        await verifyPrivateHistory(owner(), control);
        await verifyLfsArchive(owner(), control, true);
        await checkSource(options.lastFileActivityCutoff);
        if (sha) {
          await this.#recordCheckoutCleanup(owner(), sha, control);
          await this.#finishCheckoutCleanup(owner(), sha, control, "capture");
        }
        if (!await clean()) throw dirtyHibernation();
        const checkoutRemoval = await captureWorktreeRemovalEvidence(original.path, control);
        await store.set(preservedEntry({ ...owner(), checkoutRemoval }, this.#now()), control);
        await this.#destroyLockedEntry(owner(), control, async () => {
          await verifyPrivateHistory(owner(), control);
          await checkSource(options.lastFileActivityCutoff);
          await assertTrackedCheckoutBytes(original.path, source.head, control, original.source.sparseProfile, true);
          await admit();
          if (JSON.stringify(await captureWorktreeRemovalEvidence(original.path, control)) !== JSON.stringify(checkoutRemoval)) throw dirtyHibernation();
          if (!await clean() || await pathExists(join(original.path, ".worktree-keep"))) throw dirtyHibernation();
        });
        return receipt(false);
      }, control.signal);
    });
  }

  release(sessionId: string, options?: WorktreeReleaseOptions, canRecycle?: WorktreeRecycleGuard): Promise<WorktreeResult<WorktreeRelease>> {
    return this.#serialize(options, true, async (control) => {
      if (options?.retainForRestore !== undefined && typeof options.retainForRestore !== "boolean") {
        throw invalidArgument("retainForRestore", "retainForRestore must be a boolean.");
      }
      const acceptedSessionId = validateSessionId(sessionId);
      const store = this.#requireStore();
      const entry = store.entries().find((candidate) => candidate.sessionId === acceptedSessionId);
      if (entry === undefined) {
        return Object.freeze({ status: "not_found" });
      }
      if (entry.status === "creating") {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The Session worktree is changing ownership.");
      }
      return this.#releaseEntry(entry, options?.retainForRestore === true, control, canRecycle, options?.deleteUnmodifiedBranch === true);
    });
  }

  snapshot(): WorktreeServiceSnapshot {
    const entries = this.#store?.entries() ?? [];
    const live = (entry: ManagedWorktreeEntry) => (entry.status === "active" && !entry.pool)
      || entry.reservation?.phase === "ready" && !this.#unverifiedReservations.has(entry.id);
    return Object.freeze({
      initialized: this.#initialized,
      active: Object.freeze(entries.filter(live).map(leaseFromEntry)),
      residualCount: entries.filter(entry => !live(entry)).length
    });
  }

  listRecycleStatus(): readonly WorktreeRecycleRecord[] {
    if (!this.#initialized || this.#disposed) return Object.freeze([]);
    return Object.freeze(this.#requireStore().entries()
      .filter(entry => entry.recycle !== undefined && entry.status !== "restoring" && entry.status !== "restored")
      .map(recycleRecord));
  }

  controlRecycle(input: WorktreeRecycleControl, options?: WorktreeCallOptions, assertCurrent?: () => void): Promise<WorktreeResult<WorktreeRecycleRecord>> {
    return this.#serialize(options, true, async control => {
      assertCurrent?.();
      const accepted = validateRecycleControl(input);
      const store = this.#requireStore();
      const candidate = store.get(accepted.id);
      if (!this.#recycle || candidate?.recycle === undefined) {
        throw new WorktreeServiceError("SOURCE_NOT_FOUND", "The worktree recycle record was not found.");
      }
      return withWorktreeSourceLock(candidate.path, async () => {
        const current = store.get(accepted.id);
        if (current?.recycle?.generation !== accepted.generation
          || current.status === "restoring" || current.status === "restored") {
          throw new WorktreeServiceError("SESSION_CONFLICT", "The worktree recycle request is stale.");
        }
        const next: ManagedWorktreeEntry = {
          ...current,
          recycle: {
            ...current.recycle, state: accepted.action === "keep" ? "kept" : "retrying",
            reason: accepted.action === "keep" ? "kept" : "pending",
            failures: 0, failedWorkMs: 0, nextAttemptAt: 0
          },
          updatedAt: this.#now()
        };
        await store.set(next, control, assertCurrent);
        return recycleRecord(next);
      }, control.signal);
    });
  }

  /** The guard is called inside the same resource lock as removal. A policy
   * control can only change scheduling; it can never provide native authority. */
  retryRecycle(
    input: Pick<WorktreeRecycleControl, "id" | "generation">,
    canRecycle: WorktreeRecycleGuard,
    options?: WorktreeCallOptions & { readonly manual?: boolean }
  ): Promise<WorktreeResult<WorktreeRelease>> {
    return this.#serialize(options, true, async control => {
      const accepted = validateRecycleControl({ id: input.id, generation: input.generation, action: "retry" });
      const entry = this.#requireStore().get(accepted.id);
      if (!this.#recycle || entry?.recycle === undefined) {
        throw new WorktreeServiceError("SOURCE_NOT_FOUND", "The worktree recycle record was not found.");
      }
      if (entry.recycle.generation !== accepted.generation) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The worktree recycle request is stale.");
      }
      return this.#releaseEntry(entry, entry.recycle.retainForRestore, control, canRecycle, false, undefined, options?.manual);
    });
  }

  dispose(): void {
    this.#disposed = true;
  }

  async #createEntry(
    detection: WorktreeCwdDetection,
    sessionId: string,
    source: WorktreeSourceResolution,
    control: WorktreeOperationControl,
    prepareCheckout?: (entry: ManagedWorktreeEntry, onUnconfirmedExit: (closed: Promise<void>) => void) => Promise<void>,
    assertSourceCurrent?: () => void,
    onDemand?: boolean,
    worktreeName?: string
  ): Promise<ManagedWorktreeEntry> {
    const profile = source.sparseProfile && await requireSparseProfile(detection.repositoryRoot, source.sparseProfile, control);
    const store = this.#requireStore();
    await validateOrdinaryDirectory(store.root, "STORAGE_UNSAFE", "The worktree storage root changed unsafely.");
    const repositoryId = repositoryIdFor(detection.repositoryRoot);
    const repositoryDirectory = join(store.root, repositoryId);
    await mkdir(repositoryDirectory, { recursive: true });
    await validateOrdinaryDirectory(
      repositoryDirectory,
      "PATH_UNSAFE",
      "The managed repository directory is unsafe."
    );
    if (!pathInside(store.root, repositoryDirectory)) {
      throw new WorktreeServiceError("PATH_UNSAFE", "The managed repository directory escaped storage.");
    }

    const id = createHash("sha256").update(randomUUID()).digest("hex").slice(0, 24);
    const slotId = `wt-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
    const path = join(repositoryDirectory, slotId);
    if (await pathExists(path)) {
      throw new WorktreeServiceError("PATH_UNSAFE", "The managed worktree slot already exists.");
    }
    const branch = await this.#uniqueBranch(sessionId, detection.repositoryRoot, control, worktreeName);
    const now = this.#now();
    const creating: ManagedWorktreeEntry = {
      id,
      repositoryId,
      slotId,
      path,
      repositoryRoot: detection.repositoryRoot,
      branch,
      source,
      sessionId,
      status: "creating",
      createdAt: now,
      updatedAt: now
    };
    if (onDemand) {
      const reservations = new CheckoutReservations(store, this.#now);
      try {
        return await reservations.create(creating, control);
      } catch (error) {
        const original = store.get(id);
        if (original?.reservation?.phase === "creating") {
          const rollback = new WorktreeOperationControl(undefined, CREATION_ROLLBACK_TIMEOUT_MS, this.#now);
          await this.#validateManagedPath(original, false);
          await reservations.release(original, rollback);
        }
        throw error;
      }
    }
    await store.set(creating, control, assertSourceCurrent);

    let lateGitExit: Promise<void> | undefined;
    const onUnconfirmedExit = (closed: Promise<void>) => { lateGitExit = closed; };
    try {
      await runGit([
        "-c",
        "core.longpaths=true",
        "worktree",
        "add",
        "--no-track",
        ...(profile ? ["--no-checkout"] : []),
        "-b",
        branch,
        path,
        source.commit
      ], detection.repositoryRoot, control, { onUnconfirmedExit });
      await this.#validateCheckout(creating, control);
      if (profile) await applySparseProfile(path, profile, control, onUnconfirmedExit);
      const attached = await attachedWorktreeBranch(path, control);
      if (attached !== branch || !(await isWorktreeCompletelyClean(path, control, source.sparseProfile))) {
        throw new WorktreeServiceError("GIT_FAILED", "The created worktree did not reach a clean attached state.");
      }
      if (prepareCheckout !== undefined) await prepareCheckout(creating, onUnconfirmedExit);
      else await copyWorktreeIncludeFiles(detection.repositoryRoot, path, control);
      if (source.sparseProfile) await requireSparseProfile(detection.repositoryRoot, source.sparseProfile, control);
      await this.#validateCheckout(creating, control);
      const active: ManagedWorktreeEntry = { ...creating, status: "active", updatedAt: this.#now() };
      await store.set(active, control, assertSourceCurrent);
      return active;
    } catch (error) {
      // The cancelled request can no longer publish a lease. Retire only the
      // unpublished checkout owned by its durable creation record.
      const rollback = new WorktreeOperationControl({ signal: AbortSignal.timeout(CREATION_ROLLBACK_TIMEOUT_MS) },
        CREATION_ROLLBACK_TIMEOUT_MS, this.#now);
      try {
        if (lateGitExit !== undefined) {
          await store.set({ ...creating, creationGitExitUnconfirmed: true, updatedAt: this.#now() }, rollback);
          void lateGitExit.then(() => this.#serialize({ timeoutMs: CREATION_ROLLBACK_TIMEOUT_MS }, true, async confirmed => {
            const current = store.get(creating.id);
            if (current?.creationGitExitUnconfirmed !== true) return;
            const { creationGitExitUnconfirmed: _pending, ...entry } = current;
            await store.set({ ...entry, updatedAt: this.#now() }, confirmed);
            await this.#rollbackCreation(creating, confirmed);
          }));
          throw error;
        }
        await this.#rollbackCreation(creating, rollback);
      } catch {
        if (isTerminalError(error) && isWorktreeServiceError(error)) {
          throw new WorktreeServiceError(error.code, error.message, { ...error.details, cleanupPending: true });
        }
        throw new WorktreeServiceError(
          "CLEANUP_FAILED",
          "A failed worktree creation was retained for safe cleanup."
        );
      }
      throw error;
    }
  }

  async #rollbackCreation(entry: ManagedWorktreeEntry, control: WorktreeOperationControl): Promise<void> {
    await withWorktreeSourceLock(entry.path, async () => {
      const store = this.#requireStore();
      const current = store.get(entry.id);
      if (current === undefined) return;
      if (current.status !== "creating" || current.sessionId !== entry.sessionId || current.branch !== entry.branch
        || !samePath(current.path, entry.path) || !samePath(current.repositoryRoot, entry.repositoryRoot)
        || current.source.commit !== entry.source.commit || !sameSparseProfile(current.source.sparseProfile, entry.source.sparseProfile)) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The pending worktree creation owner changed.");
      }
      if (current.creationGitExitUnconfirmed) {
        throw new WorktreeServiceError("CLEANUP_FAILED", "The Git process that created this checkout has no confirmed exit.");
      }
      await this.#validateManagedPath(current, false);
      const repository = await probeWorktreeCwd(current.repositoryRoot, control);
      if (repository.isLinkedWorktree || !samePath(repository.repositoryRoot, current.repositoryRoot)
        || await cancelWorktreeSourceUses(current.path)) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The pending worktree creation is still in use or its repository changed.");
      }

      const ref = `refs/heads/${current.branch}`;
      const listing = async () => (await runGit(["worktree", "list", "--porcelain", "-z"], current.repositoryRoot, control))
        .stdout.split("\0\0").map(record => record.split("\0"));
      const matchesSlot = (record: string[]) => {
        const path = record[0];
        return path?.startsWith("worktree ") === true && samePath(path.slice(9), current.path);
      };
      const registrations = await listing();
      const registered = registrations.find(matchesSlot);
      const tip = await runGit(["rev-parse", "--verify", "--quiet", ref],
        current.repositoryRoot, control, { expectedExitCodes: [1] });
      if ((tip.exitCode === 0 && tip.stdout.trim() !== current.source.commit)
        || registrations.some(record => !matchesSlot(record) && record.includes(`branch ${ref}`))) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The pending worktree branch moved or now belongs to another checkout.");
      }
      if (await pathExists(current.path)) {
        const checkout = await probeWorktreeCwd(current.path, control);
        if (tip.exitCode !== 0 || !registered?.includes(`branch ${ref}`) || !checkout.isLinkedWorktree
          || !samePath(checkout.repositoryRoot, current.path) || !samePath(checkout.gitCommonDirectory, repository.gitCommonDirectory)
          || checkout.currentBranch !== current.branch || checkout.headCommit !== current.source.commit
          || registered.some(line => /^(?:locked|prunable)\b/u.test(line))) {
          throw new WorktreeServiceError("CLEANUP_FAILED", "The pending checkout could not be verified for removal.");
        }
        if (await isEmptySparseSlot(current, repository.gitCommonDirectory, control)) {
          // A --no-checkout slot has no index. Git sees every path as a staged
          // deletion. Populate only its private index without materializing any
          // source files. A concurrent write must still stop ordinary removal.
          await runGit(["sparse-checkout", "set", "--no-cone", "--no-sparse-index", "--stdin"], current.path, control, { input: "!*\n" });
          if (!(await isEmptySparseSlot(current, repository.gitCommonDirectory, control))) {
            throw new WorktreeServiceError("CLEANUP_FAILED", "The pending checkout changed before its index was created.");
          }
          await runGit(["read-tree", "-m", "-u", "--no-recurse-submodules", current.source.commit], current.path, control);
          const files = await readdir(current.path);
          if (files.length !== 1 || files[0] !== ".git" || await hasGitOperation(current.path, control)
            || await attachedWorktreeBranch(current.path, control) !== current.branch
            || await worktreeHeadCommit(current.path, control) !== current.source.commit) {
            throw new WorktreeServiceError("CLEANUP_FAILED", "The pending checkout changed before removal.");
          }
        } else if (!(await isWorktreeCompletelyClean(current.path, control, current.source.sparseProfile))) {
          throw new WorktreeServiceError("CLEANUP_FAILED", "The pending checkout could not be verified clean for removal.");
        }
        await this.#validateCheckout(current, control);
        await runGit(["worktree", "remove", current.path], current.repositoryRoot, control);
      }
      const assertVacant = async () => {
        if (await pathExists(current.path) || (await listing()).some(record => matchesSlot(record) || record.includes(`branch ${ref}`))) {
          throw new WorktreeServiceError("CLEANUP_FAILED", "The pending checkout still has a Git registration.");
        }
      };
      if (tip.exitCode === 0) {
        await runGit(["update-ref", "--stdin"], current.repositoryRoot, control, {
          refTransaction: {
            commands: ["start", "option no-deref", `delete ${ref} ${current.source.commit}`, "prepare", ""].join("\n"),
            beforeCommit: async () => {
              const symbolic = await runGit(["symbolic-ref", "--quiet", "--no-recurse", ref],
                current.repositoryRoot, control, { expectedExitCodes: [1] });
              if (symbolic.exitCode === 0) throw new WorktreeServiceError("SESSION_CONFLICT", "The pending worktree branch became symbolic.");
              await assertVacant();
            }
          }
        });
      } else {
        await assertVacant();
      }
      await store.delete(current.id, control);
      await this.#removeEmptyRepositoryDirectory(current);
    }, control.signal);
  }

  async #releaseEntry(
    entry: ManagedWorktreeEntry,
    retainForRestore: boolean,
    control: WorktreeOperationControl,
    canRecycle?: WorktreeRecycleGuard,
    deleteUnmodifiedBranch = false,
    poolOwner?: string,
    manual = false
  ): Promise<WorktreeRelease> {
    return withWorktreeSourceLock(entry.path, async () => {
      const store = this.#requireStore();
      let current = store.get(entry.id);
      if (current === undefined) throw new WorktreeServiceError("SESSION_CONFLICT", "The worktree release owner changed.");
      if (current.status === "reserved") {
        if (poolOwner || this.#activating.has(current.id)) throw new WorktreeServiceError("SESSION_CONFLICT", "The reserved checkout is busy.");
        await this.#validateManagedPath(current, false);
        if (canRecycle && !await canRecycle(leaseFromEntry(current), retainForRestore) || await worktreeSourceInUse(current.path)) {
          return Object.freeze({ status: "preserved", reason: "in_use" });
        }
        const reservations = new CheckoutReservations(store, this.#now);
        if (current.reservation?.phase === "activating" || current.reservation?.phase === "prepared") {
          current = await reservations.recover(current, control);
        }
        if (current.status === "reserved") {
          if (retainForRestore) {
            await verifyReservation(current, control);
            return Object.freeze({ status: "preserved", reason: "restorable" });
          }
          await reservations.release(current, control);
          this.#unverifiedReservations.delete(current.id);
          await this.#removeEmptyRepositoryDirectory(current);
          return Object.freeze({ status: "destroyed", pathRemoved: true });
        }
      }
      if (current.pool) {
        if (current.pool.owner !== poolOwner || current.pool.nextBranch || retainForRestore) {
          throw new WorktreeServiceError("SESSION_CONFLICT", "The pooled worktree is no longer owned by this Session.");
        }
        await this.#poolFingerprint(current, control);
        const { pool: _parked, ...unparked } = current;
        await store.set(unparked, control);
        current = unparked;
      }
      if (this.#recycle) {
        if (current.recycle === undefined || current.recycle.retainForRestore !== retainForRestore) {
          const previous = current.recycle;
          const recycle = newRecyclePolicy(retainForRestore);
          current = { ...current,
            recycle: previous?.state === "kept" || previous?.state === "paused"
              ? { ...previous, generation: recycle.generation, retainForRestore }
              : recycle,
            updatedAt: this.#now()
          };
          await store.set(current, control);
        }
        if (current.recycle?.state === "kept" || current.recycle?.state === "paused") {
          return { status: "preserved", reason: current.recycle.state === "kept" ? "keep" : "paused", pathRemoved: false, branchPreserved: true };
        }
        if (canRecycle === undefined && current.recycle !== undefined && current.recycle.nextAttemptAt > this.#now()) {
          return { status: "preserved", reason: "retry_pending", pathRemoved: false, branchPreserved: true };
        }
      }
      const startedAt = this.#now();
      const assertCanRecycle = async (): Promise<void> => {
        if (canRecycle !== undefined && !await canRecycle(leaseFromEntry(current!), retainForRestore)) {
          throw new RecycleInUseError();
        }
      };
      try {
        await assertCanRecycle();
        const result = await this.#releaseLockedEntry(current, retainForRestore, control, assertCanRecycle, deleteUnmodifiedBranch, manual);
        const latest = store.get(current.id);
        if (latest?.recycle !== undefined) {
          const recycle = result.pathRemoved === true ? undefined : deferRecycle(latest.recycle,
            result.reason === "in_use" ? "in_use" : result.reason === "keep" ? "kept" : "changed",
            this.#now() - startedAt, this.#now());
          await store.set({ ...latest, recycle, updatedAt: this.#now() }, control);
        }
        return result;
      } catch (error) {
        const latest = store.get(current.id);
        const retained = error instanceof RecycleInUseError && latest !== undefined ? preservedEntry(latest, this.#now()) : latest;
        if (retained?.recycle !== undefined) {
          await store.set({ ...retained,
            recycle: deferRecycle(retained.recycle, error instanceof RecycleInUseError ? "in_use" : recycleFailureReason(error),
              this.#now() - startedAt, this.#now()), updatedAt: this.#now()
          }, control);
        } else if (error instanceof RecycleInUseError && retained !== undefined) {
          await store.set(retained, control);
        }
        if (error instanceof RecycleInUseError) {
          return { status: "preserved", reason: "in_use", pathRemoved: false, branchPreserved: true };
        }
        throw error;
      }
    }, control.signal);
  }

  async #releaseLockedEntry(
    entry: ManagedWorktreeEntry,
    retainForRestore: boolean,
    control: WorktreeOperationControl,
    assertCanRecycle: () => Promise<void>,
    deleteUnmodifiedBranch = false,
    manual = false
  ): Promise<WorktreeRelease> {
    const store = this.#requireStore();
    let current = store.get(entry.id) ?? entry;
    await this.#validateManagedRecord(current);
    if (await cancelWorktreeSourceUses(current.path)) {
      await store.set(preservedEntry(current, this.#now()), control);
      return Object.freeze({ status: "preserved", reason: "in_use", pathRemoved: false, branchPreserved: true });
    }
    if (current.archiveSnapshot?.kind === "operation") {
      return this.#releaseOperationCheckout(current, retainForRestore, control, assertCanRecycle);
    }
    if (lfsArchive(current) && (current.status === "restoring" || current.status === "restored")) {
      // A sweep must not snapshot partially restored files as new deletions.
      throw new WorktreeServiceError("SESSION_CONFLICT", "The interrupted Git LFS restore must be resumed first.");
    }
    await verifyLfsArchive(current, control);
    await verifyPrivateHistory(current, control);
    let snapshotSha = retainForRestore
      ? await this.#prepareSnapshotForRestore(current, control)
      : await this.#snapshotForDeletion(current, control);
    current = store.get(entry.id) ?? current;
    if (!(await pathExists(current.path))) {
      if (current.checkoutRemoval !== undefined) {
        if (current.recycle && current.checkoutRemoval.registration) {
          await finishRegisteredRemoval(current, current.checkoutRemoval, control, manual, assertCanRecycle);
        }
        current = { ...current, checkoutRemoval: undefined, updatedAt: this.#now() };
        await store.set(current, control);
      }
      if (retainForRestore) {
        if (current.archiveSnapshot === undefined) {
          throw new WorktreeServiceError(
            "STATE_CORRUPT",
            "A missing Session worktree has no durable clean-or-dirty archive evidence."
          );
        }
        const preserved = preservedEntry(current, this.#now());
        await store.set(preserved, control);
        return Object.freeze({
          status: "preserved",
          reason: "restorable",
          pathRemoved: true,
          branchPreserved: true
        });
      }
      if (snapshotSha !== undefined) {
        await this.#storeSnapshotInStash(current, snapshotSha, control);
        await this.#retireOwnerSnapshotAfterDeletion(current, snapshotSha, control);
      }
      await store.delete(current.id, control);
      await releaseLfsArchive(current, control);
      await releasePrivateHistory(current, control);
      await this.#removeEmptyRepositoryDirectory(current);
      return Object.freeze({ status: "destroyed", pathRemoved: true, branchPreserved: true });
    }

    await this.#validateManagedPath(current, true);
    // A previous Git removal may have retired the registration but left files
    // covered by the exact removal record. Only that recovery path can proceed.
    if (!this.#recycle || !current.checkoutRemoval || await pathExists(join(current.path, ".git"))) {
      await assertCheckoutRegistration(current, control);
    }
    if (await pathExists(join(current.path, ".worktree-keep"))) {
      await store.set(preservedEntry(current, this.#now()), control);
      return Object.freeze({ status: "preserved", reason: "keep", pathRemoved: false, branchPreserved: true });
    }
    if ((current.archiveSnapshot === undefined || current.archiveSnapshot.kind === "clean" && current.checkoutRemoval === undefined)
      && await needsOperationCheckout(current.path, control)) {
      const archiveSnapshot = await prepareOperationArchive(current, control);
      if (current.archiveSnapshot && current.archiveSnapshot.branchHeadSha !== archiveSnapshot.branchHeadSha) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The previously clean checkout's branch changed.");
      }
      current = { ...current, archiveSnapshot, status: "preserved", updatedAt: this.#now() };
      await store.set(current, control);
      return this.#releaseOperationCheckout(current, retainForRestore, control, assertCanRecycle);
    }
    const attached = await attachedWorktreeBranch(current.path, control);
    if (attached !== current.branch) {
      if (this.#recycle && attached === undefined && current.checkoutRemoval !== undefined &&
        await worktreeHeadCommit(current.path, control) === undefined) {
        await this.#assertRecordedBranchTip(current, control);
        if (!await finishRegisteredRemoval(current, current.checkoutRemoval, control, manual, assertCanRecycle)) {
          await removeCoveredWorktreeFiles(current.path, current.checkoutRemoval, control, assertCanRecycle);
        }
        return this.#releaseLockedEntry(current, retainForRestore, control, assertCanRecycle, deleteUnmodifiedBranch, manual);
      }
      await store.set(preservedEntry(current, this.#now()), control);
      return Object.freeze({
        status: "preserved",
        reason: "branch_changed",
        pathRemoved: false,
        branchPreserved: true
      });
    }

    if (current.checkoutCleanup !== undefined) {
      await assertCanRecycle();
      if (snapshotSha === undefined || current.checkoutCleanup.sha !== snapshotSha) {
        throw new WorktreeServiceError("STATE_CORRUPT", "The checkout cleanup lost its exact owner snapshot.");
      }
      await this.#finishCheckoutCleanup(current, snapshotSha, control, "resume");
      current = store.get(entry.id) ?? current;
    }

    if (!(await isWorktreeCompletelyClean(current.path, control, current.source?.sparseProfile))) {
      if (snapshotSha !== undefined) {
        if (!(await this.#snapshotMatchesWorktree(current, snapshotSha, control))) {
          await store.set(preservedEntry(current, this.#now()), control);
          return Object.freeze({ status: "preserved", reason: "dirty", pathRemoved: false, branchPreserved: true });
        }
      } else {
        snapshotSha = await this.#createDirtySnapshot(current, control);
        if (snapshotSha === undefined) {
          await store.set(preservedEntry(current, this.#now()), control);
          return Object.freeze({ status: "preserved", reason: "dirty", pathRemoved: false, branchPreserved: true });
        }
      }
    }

    current = store.get(entry.id) ?? current;

    await assertCanRecycle();
    const prepared = await this.#prepareCheckoutForRemoval(current, snapshotSha, control);
    snapshotSha = prepared.snapshotSha;
    current = store.get(entry.id) ?? current;
    if (snapshotSha === undefined && current.archiveSnapshot === undefined) {
      current = await this.#recordCleanArchive(current, control);
    }
    let checkoutRemoval = this.#recycle || lfsArchive(current) ? await captureWorktreeRemovalEvidence(current.path, control) : undefined;
    if (checkoutRemoval !== undefined && !(await isWorktreeCompletelyClean(current.path, control, current.source?.sparseProfile))) {
      throw new WorktreeServiceError("SESSION_CONFLICT", "The checkout changed before removal.");
    }
    // Git status may refresh the index. Record its identity after the clean
    // check, while keeping the earlier cutoff for files in the checkout.
    if (this.#recycle && checkoutRemoval) checkoutRemoval = await captureRegisteredRemoval(current, checkoutRemoval, control);
    await this.#assertRecordedBranchTip(current, control);
    await assertCanRecycle();
    let preserved = preservedEntry({ ...current, checkoutRemoval }, this.#now());
    for (;;) {
      try {
        await store.set(preserved, control);
        break;
      } catch (error) {
        const evidence = preserved.checkoutRemoval;
        if (!evidence || !isWorktreeServiceError(error) || error.code !== "STATE_CORRUPT" ||
          error.message !== WORKTREE_STATE_SIZE_ERROR) throw error;
        // Preserve the original recovery coverage when only the extra Git
        // directory inventory exceeds the state budget.
        preserved = { ...preserved, checkoutRemoval: evidence.registration
          ? { root: evidence.root, members: evidence.members } : undefined };
      }
    }
    const result = await this.#destroyEntry(preserved, control);
    if (retainForRestore) {
      return Object.freeze({
        status: "preserved",
        reason: "restorable",
        pathRemoved: result.pathRemoved,
        branchPreserved: result.branchPreserved
      });
    }
    if (snapshotSha !== undefined) {
      await this.#storeSnapshotInStash(current, snapshotSha, control);
      await this.#retireOwnerSnapshotAfterDeletion(current, snapshotSha, control);
    }
    await store.delete(current.id, control);
    await releaseLfsArchive(current, control);
    await releasePrivateHistory(current, control);
    await this.#removeEmptyRepositoryDirectory(current);
    let branchPreserved = result.branchPreserved;
    if (deleteUnmodifiedBranch && result.pathRemoved && current.branch.startsWith(`${MANAGED_BRANCH_PREFIX}/`)
      && await pathExists(current.repositoryRoot)) {
      try {
        const tip = (await runGit(["rev-parse", "--verify", `refs/heads/${current.branch}`], current.repositoryRoot, control)).stdout.trim();
        if (tip === current.source.commit) {
          await runGit(["branch", "-d", current.branch], current.repositoryRoot, control);
          branchPreserved = false;
        }
      } catch (error) {
        if (isTerminalError(error)) throw error;
      }
    }
    return Object.freeze({
      status: "destroyed",
      pathRemoved: result.pathRemoved,
      branchPreserved
    });
  }

  async #prepareCheckoutForRemoval(
    entry: ManagedWorktreeEntry,
    snapshotSha: string | undefined,
    control: WorktreeOperationControl
  ): Promise<{ readonly snapshotSha: string | undefined }> {
    if (await isWorktreeCompletelyClean(entry.path, control, entry.source?.sparseProfile)) {
      return { snapshotSha };
    }
    if (snapshotSha === undefined) {
      throw new WorktreeServiceError("SESSION_CONFLICT", "The dirty worktree has no durable recovery snapshot.");
    }

    const latestSha = await this.#createDirtySnapshotObject(entry, control);
    if (latestSha === undefined) {
      throw new WorktreeServiceError(
        "SESSION_CONFLICT",
        "The worktree contains content that cannot be archived safely."
      );
    }
    await this.#assertSnapshotMatchesRecordedBranchTip(entry, latestSha, control);
    const [expectedIdentity, latestIdentity] = await Promise.all([
      this.#snapshotContentIdentity(entry, snapshotSha, control),
      this.#snapshotContentIdentity(entry, latestSha, control)
    ]);
    if (expectedIdentity !== latestIdentity) {
      await this.#recordDirtyArchive(entry, latestSha, control, snapshotSha);
      await runGit(
        ["update-ref", snapshotRefFor(entry.sessionId), latestSha, snapshotSha],
        entry.repositoryRoot,
        control
      );
      await this.#clearPendingOwnerRef(entry, control);
      snapshotSha = latestSha;
    }

    // The exact latest tree/index/untracked identity is protected by durable
    // state and the owner ref before reset/clean mutates the checkout. No
    // temporary entry is added to the repository's shared stash.
    await this.#recordCheckoutCleanup(entry, snapshotSha, control);
    await this.#finishCheckoutCleanup(entry, snapshotSha, control, "capture");
    return { snapshotSha };
  }

  async #releaseOperationCheckout(entry: ManagedWorktreeEntry, retainForRestore: boolean,
    control: WorktreeOperationControl, assertCanRecycle: () => Promise<void>): Promise<WorktreeRelease> {
    const snapshot = entry.archiveSnapshot;
    if (snapshot?.kind !== "operation") throw new WorktreeServiceError("STATE_CORRUPT", "The Git operation lost its checkout record.");
    await this.#validateManagedPath(entry, false);
    if (await moveOperationCheckout(entry, snapshot, true, control, assertCanRecycle) === "kept") {
      await this.#requireStore().set({ ...entry, status: "active", archiveSnapshot: undefined, updatedAt: this.#now() }, control);
      return { status: "preserved", reason: "keep", pathRemoved: false, branchPreserved: true };
    }
    if (retainForRestore) return { status: "preserved", reason: "restorable", pathRemoved: true, branchPreserved: true };
    // A Git stash cannot represent an active merge or rebase. Transfer this registered
    // worktree to the repository owner, where git worktree list exposes the recovery path.
    await assertCanRecycle();
    if (!await isOperationCheckoutArchived(entry, snapshot, control)) {
      throw new WorktreeServiceError("SESSION_CONFLICT", "The Git recovery checkout changed before deletion.");
    }
    await this.#requireStore().delete(entry.id, control);
    return { status: "destroyed", pathRemoved: true, branchPreserved: true };
  }

  async #restoreEntry(
    entry: ManagedWorktreeEntry,
    control: WorktreeOperationControl,
    options?: WorktreeAcquireOptions
  ): Promise<{ readonly entry: ManagedWorktreeEntry; readonly mergedRefresh?: WorktreeMergedRefreshNotice }> {
    return withWorktreeSourceLock(entry.path, () => this.#restoreLockedEntry(entry, control, options), control.signal);
  }

  async #restoreLockedEntry(
    entry: ManagedWorktreeEntry,
    control: WorktreeOperationControl,
    { mayRefreshMergedArchive, checkRestoreReferences }: WorktreeAcquireOptions = {}
  ): Promise<{ readonly entry: ManagedWorktreeEntry; readonly mergedRefresh?: WorktreeMergedRefreshNotice }> {
    control.check();
    const store = this.#requireStore();
    let current = store.get(entry.id) ?? entry;
    await this.#validateManagedRecord(current);
    if (current.status === "reserved") {
      if (this.#activating.has(current.id)) throw new WorktreeServiceError("SESSION_CONFLICT", "The reserved checkout is busy.");
      await this.#validateManagedPath(current, true);
      const recovered = await new CheckoutReservations(store, this.#now).recover(current, control);
      this.#unverifiedReservations.delete(current.id);
      return { entry: recovered };
    }
    control.check();
    const checkReferences = async (): Promise<void> => {
      control.check();
      if (!current.archiveSnapshot || !checkRestoreReferences) return;
      let state: "clear" | "in-use" | "unverified";
      try { state = await checkRestoreReferences(leaseFromEntry(current)); }
      catch { state = "unverified"; }
      control.check();
      if (state !== "clear") {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The archive requires exclusive access to the original checkout.",
          { restoreReason: state === "in-use" ? "in-use" : "references-unverified" });
      }
    };
    await checkReferences();
    if (await cancelWorktreeSourceUses(current.path)) {
      throw new WorktreeServiceError("SESSION_CONFLICT", "The project worktree is still in use.", { restoreReason: "in-use" });
    }
    await validateOrdinaryDirectory(
      current.repositoryRoot,
      "REPOSITORY_UNSAFE",
      "The repository root is unavailable during worktree recovery."
    );
    if (current.archiveSnapshot?.kind === "operation") {
      await this.#validateManagedPath(current, false);
      await moveOperationCheckout(current, current.archiveSnapshot, false, control, checkReferences);
      if (current.source.sparseProfile) await assertSparseCheckout(current.path, current.source.sparseProfile, control);
      const active: ManagedWorktreeEntry = { ...current, status: "active", archiveSnapshot: undefined, recycle: undefined, updatedAt: this.#now() };
      await store.set(active, control);
      return { entry: active };
    }
    const lfs = lfsArchive(current);
    await verifyLfsArchive(current, control);
    await verifyPrivateHistory(current, control);
    const selection = current.source.sparseProfile;
    const profile = selection && ((lfs && current.checkoutRemoval) || !(await pathExists(current.path)))
      ? await requireSparseProfile(current.repositoryRoot, selection, control) : undefined;
    const branchWasMissing = !(await branchExists(current.repositoryRoot, current.branch, control));
    if (branchWasMissing) await this.#restoreArchivedBranch(current, control, checkReferences);
    if (current.archiveSnapshot !== undefined) await this.#assertRecordedBranchTip(current, control);
    if (current.status === "restored" && current.archiveSnapshot?.kind === "dirty"
      && current.pendingOwnerRefTransition === undefined
      && await this.#snapshotSha(current, control) === undefined) {
      if (!(await pathExists(current.path))) {
        throw new WorktreeServiceError(
          "SESSION_CONFLICT",
          "The applied Session worktree disappeared before recovery completed."
        );
      }
      await this.#validateCheckout(current, control);
      await verifyLfsArchive(current, control, true);
      await restorePrivateHistory(current, false, control);
      if (selection) await assertSparseCheckout(current.path, selection, control);
      if (await attachedWorktreeBranch(current.path, control) !== current.branch
        || !(await this.#snapshotMatchesWorktree(current, current.archiveSnapshot.sha, control))) {
        throw new WorktreeServiceError(
          "SESSION_CONFLICT",
          "The applied Session worktree no longer matches its durable recovery snapshot."
        );
      }
      const active = {
        ...current,
        status: "active" as const,
        archiveSnapshot: undefined,
        pendingOwnerRefTransition: undefined,
        checkoutCleanup: undefined,
        deletionTransfer: undefined,
        recycle: undefined,
        updatedAt: this.#now()
      };
      await store.set(active, control);
      await releaseLfsArchive(current, control);
      await releasePrivateHistory(current, control);
      return { entry: active };
    }
    const snapshotSha = await this.#prepareSnapshotForRestore(current, control);
    current = store.get(entry.id) ?? current;
    if (current.checkoutCleanup !== undefined) {
      if (snapshotSha === undefined || current.checkoutCleanup.sha !== snapshotSha) {
        throw new WorktreeServiceError("STATE_CORRUPT", "The checkout cleanup lost its exact owner snapshot.");
      }
      if (await pathExists(current.path)) {
        await checkReferences();
        await this.#finishCheckoutCleanup(current, snapshotSha, control, "resume");
      } else {
        await this.#clearCheckoutCleanup(current, control);
      }
      current = store.get(entry.id) ?? current;
    }

    if (lfs && snapshotSha && current.checkoutRemoval && await pathExists(current.path)) {
      // A Git lock may have left the clean, post-reset checkout on disk. Resume
      // removal only if every file is still the exact one we prepared to remove.
      await this.#validateCheckout(current, control);
      if (!sameRemovalInventory(await captureWorktreeRemovalEvidence(current.path, control), current.checkoutRemoval)
        || !(await isWorktreeCompletelyClean(current.path, control, selection))) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The previously locked checkout has changed.");
      }
      await checkReferences();
      await this.#destroyEntry(current, control);
      current = store.get(entry.id) ?? current;
    }
    const pathAvailable = await pathExists(current.path);
    if (pathAvailable && branchWasMissing) {
      throw new WorktreeServiceError("SESSION_CONFLICT", "The archived worktree path was occupied during branch recovery.");
    }
    if (!pathAvailable && current.archiveSnapshot === undefined) {
      throw new WorktreeServiceError(
        "STATE_CORRUPT",
        "A missing Session worktree has no durable clean-or-dirty archive evidence."
      );
    }
    if (!pathAvailable && current.status === "restored") {
      throw new WorktreeServiceError(
        "SESSION_CONFLICT",
        "The applied Session worktree disappeared before recovery completed."
      );
    }
    if (!pathAvailable) {
      await this.#validateManagedPath(current, false);
      if (selection && !profile) throw new WorktreeServiceError("SESSION_CONFLICT", "The sparse checkout changed during recovery.");
      if (lfs) {
        current = { ...current, status: "restoring", checkoutRemoval: undefined, updatedAt: this.#now() };
        await store.set(current, control);
      }
      // Create no private reflog on a wake. Only the exact locked registration
      // may fill missing fields on a subsequent authorized recovery.
      const lock = wakeLockReason(current);
      const add = ["-c", "core.longpaths=true", ...(lock ? ["-c", "core.logAllRefUpdates=false"] : []),
        "worktree", "add", ...(lock ? ["--lock", "--reason", lock] : []),
        ...(profile || lfs || lock ? ["--no-checkout"] : []), current.path, current.branch];
      await checkReferences();
      await runGit(add, current.repositoryRoot, control);
    }

    let recoveryRecord = current;
    let active: ManagedWorktreeEntry;
    try {
      await this.#validateCheckout(current, control);
      const attached = await attachedWorktreeBranch(current.path, control);
      if (attached !== current.branch && !(attached === undefined && current.archiveSnapshot === undefined
        && await isManagedDetachedOperation(current, control))) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The restored Session worktree branch does not match its owner record.");
      }
      await checkReferences();
      if (selection) {
        const repository = await probeWorktreeCwd(current.repositoryRoot, control);
        const checkout = await probeWorktreeCwd(current.path, control);
        if (!checkout.isLinkedWorktree || !samePath(checkout.gitCommonDirectory, repository.gitCommonDirectory)
          || !samePath(checkout.repositoryRoot, current.path)) {
          throw new WorktreeServiceError("SESSION_CONFLICT", "The restored sparse checkout changed repositories.");
        }
        const empty = current.archiveSnapshot && await isEmptySparseSlot(current, repository.gitCommonDirectory, control);
        if (empty && checkout.headCommit === current.archiveSnapshot?.branchHeadSha) {
          const selected = profile ?? await requireSparseProfile(current.repositoryRoot, selection, control);
          await applySparseProfile(current.path, selected, control, undefined, !!lfs || !!hibernationHistory(current));
          await requireSparseProfile(current.repositoryRoot, selection, control);
        } else await assertSparseCheckout(current.path, selection, control);
      }
      if (current.checkoutRemoval !== undefined) {
        current = { ...current, checkoutRemoval: undefined, updatedAt: this.#now() };
        recoveryRecord = current;
        await store.set(current, control);
      }
      if (branchWasMissing && await worktreeHeadCommit(current.path, control) !== current.archiveSnapshot?.branchHeadSha) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The restored Session worktree does not use the archived commit.");
      }
      await restorePrivateHistory(current, true, control);
      if (lfs) {
        if (current.status === "restoring") {
          await checkReferences();
          await restoreLfsArchive(current, control);
        } else await verifyLfsArchive(current, control, true);
        if (!snapshotSha && !(await isWorktreeCompletelyClean(current.path, control, selection))) {
          throw new WorktreeServiceError("SESSION_CONFLICT", "The Git LFS checkout changed during recovery.");
        }
      }
      if (current.status === "restored" && snapshotSha !== undefined
        && !(await this.#snapshotMatchesWorktree(current, snapshotSha, control))) {
        throw new WorktreeServiceError(
          "SESSION_CONFLICT",
          "The restored Session worktree changed before its recovery snapshot was consumed."
        );
      }
      if (current.status !== "restored" && snapshotSha !== undefined) {
        const clean = !lfs && await isWorktreeCompletelyClean(current.path, control, current.source?.sparseProfile);
        const hibernated = !lfs && hibernationHistory(current);
        if (clean || hibernated && current.status === "restoring") {
          recoveryRecord = { ...current, status: "restoring", updatedAt: this.#now() };
          await store.set(recoveryRecord, control);
          await checkReferences();
          if (hibernated) await restoreHibernatedEdits(recoveryRecord, snapshotSha, clean, control);
          else await runGit(["stash", "apply", "--index", snapshotSha], current.path, control);
        }
        if (!(await this.#snapshotMatchesWorktree(current, snapshotSha, control))) {
          throw new WorktreeServiceError(
            "SESSION_CONFLICT",
            "The Session worktree changed while its recovery snapshot was being applied."
          );
        }
        recoveryRecord = { ...current, status: "restored", updatedAt: this.#now() };
        await store.set(recoveryRecord, control);
      } else if (!lfs && current.status === "restoring") {
        throw new WorktreeServiceError(
          "STATE_CORRUPT",
          "The Session worktree lost its snapshot during recovery."
        );
      }
      await this.#validateCheckout(current, control);
      await checkReferences();
      if (hibernationHistory(current)) {
        await verifyHibernateBytes(current, current.archiveSnapshot!.branchHeadSha, snapshotSha, control);
        await restorePrivateHistory(current, false, control);
      }
      if (recoveryRecord.status === "restored" && snapshotSha !== undefined) {
        await this.#deleteSnapshotRef(current, snapshotSha, control);
      }
      if (!hibernationHistory(current)) await copyWorktreeIncludeFiles(current.repositoryRoot, current.path, control);
      active = {
        ...current,
        status: "active" as const,
        archiveSnapshot: undefined,
        pendingOwnerRefTransition: undefined,
        checkoutCleanup: undefined,
        deletionTransfer: undefined,
        recycle: undefined,
        updatedAt: this.#now()
      };
      await store.set(active, control);
    } catch (error) {
      await store.set(preservedEntry(recoveryRecord, this.#now()), control)
        .catch(() => undefined);
      throw error;
    }
    await releaseLfsArchive(current, control);
    await releasePrivateHistory(current, control);
    // The archive is consumed before moving its branch, so recovery never expects the old tip after a restart.
    let mergedRefresh: WorktreeMergedRefreshNotice | undefined;
    if (this.#recycle && !pathAvailable && !hibernationHistory(current)
      && (current.archiveSnapshot?.kind === "clean" || current.archiveSnapshot?.kind === "dirty")
      && mayRefreshMergedArchive?.()) {
      mergedRefresh = await this.#refreshMergedArchive(active, current.archiveSnapshot.branchHeadSha, mayRefreshMergedArchive, control);
    }
    return { entry: active, ...(mergedRefresh === undefined ? {} : { mergedRefresh }) };
  }

  async #refreshMergedArchive(
    entry: ManagedWorktreeEntry,
    archivedHead: string,
    mayRefresh: () => boolean,
    restoreControl: WorktreeOperationControl
  ): Promise<WorktreeMergedRefreshNotice | undefined> {
    const control = new WorktreeOperationControl({
      ...(restoreControl.signal === undefined ? {} : { signal: restoreControl.signal }),
      timeoutMs: restoreControl.remaining(MERGED_ARCHIVE_REFRESH_TIMEOUT_MS),
      assertCurrent: () => restoreControl.check()
    }, MERGED_ARCHIVE_REFRESH_TIMEOUT_MS, this.#now);
    try {
      if (!(await isWorktreeCleanIgnoringIgnored(entry.path, control, entry.source?.sparseProfile))) return undefined;
      const source = await resolveWorktreeSource(await probeWorktreeCwd(entry.repositoryRoot, control), undefined, true, control);
      if ((source.strategy !== "remote_default_refreshed" && source.strategy !== "remote_default_local")
        || !source.ref.startsWith("refs/remotes/")
        || source.commit === archivedHead
        || !(await defaultIncludesArchivedContent(entry.repositoryRoot, archivedHead, source.commit, control))) return undefined;
      await this.#validateCheckout(entry, control);
      if (!(await isWorktreeCleanIgnoringIgnored(entry.path, control, entry.source?.sparseProfile))
        || await attachedWorktreeBranch(entry.path, control) !== entry.branch
        || await worktreeHeadCommit(entry.path, control) !== archivedHead
        || await wouldOverwriteIgnoredFiles(entry.path, archivedHead, source.commit, control)
        || !mayRefresh()) return undefined;
      await runGit(["reset", "--keep", source.commit], entry.path, control);
      try {
        const remote = await runGit(["config", "--get", `branch.${entry.branch}.remote`], entry.path, control, { expectedExitCodes: [1] });
        if (remote.exitCode === 0 && remote.stdout.trim().length > 0) {
          await runGit(["branch", "--unset-upstream", entry.branch], entry.path, control, { expectedExitCodes: [128] });
        }
      } catch {
        restoreControl.check();
      }
      return Object.freeze({
        worktreePath: entry.path,
        branch: entry.branch,
        baseRef: source.ref,
        baseLabel: source.ref.slice("refs/remotes/".length),
        head: source.commit,
        previousHead: archivedHead
      });
    } catch {
      // The refresh is optional. Still honor a cancelled restore or a lost owner fence.
      restoreControl.check();
      return undefined;
    }
  }

  async #createDirtySnapshot(
    entry: ManagedWorktreeEntry,
    control: WorktreeOperationControl
  ): Promise<string | undefined> {
    const snapshotSha = await this.#createDirtySnapshotObject(entry, control);
    if (snapshotSha === undefined) return undefined;
    await this.#recordDirtyArchive(entry, snapshotSha, control);
    await runGit(
      ["update-ref", snapshotRefFor(entry.sessionId), snapshotSha, ""],
      entry.repositoryRoot,
      control
    );
    await this.#clearPendingOwnerRef(entry, control);
    const durableSha = await this.#snapshotSha(entry, control);
    if (durableSha !== snapshotSha) {
      throw new WorktreeServiceError("STATE_CORRUPT", "The Session worktree snapshot was not durably recorded.");
    }
    return snapshotSha;
  }

  /** Reconcile a release whose intent was durably recorded by the caller
   * before the first destructive effect. The lease id fences Session-id reuse;
   * the path check distinguishes a completed release from lost owner state. */
  releaseExact(
    input: WorktreeExactReleaseRequest,
    options?: WorktreeReleaseOptions,
    poolOwner?: string
  ): Promise<WorktreeResult<WorktreeRelease>> {
    return this.#serialize(options, true, async (control) => {
      if (options?.retainForRestore !== undefined && typeof options.retainForRestore !== "boolean") {
        throw invalidArgument("retainForRestore", "retainForRestore must be a boolean.");
      }
      const accepted = validateExactReleaseRequest(input);
      const store = this.#requireStore();
      if (!pathInside(store.root, accepted.path)) {
        throw new WorktreeServiceError("PATH_UNSAFE", "The exact worktree release path escaped storage.");
      }
      const byId = store.get(accepted.leaseId);
      const bySession = store.entries().find((candidate) => candidate.sessionId === accepted.sessionId);
      if (byId === undefined && bySession === undefined) {
        if (await pathExists(accepted.path)) {
          throw new WorktreeServiceError(
            "SESSION_CONFLICT",
            "The exact worktree release lost its owner while the checkout still exists."
          );
        }
        return Object.freeze({ status: "not_found" });
      }
      if (byId === undefined || bySession === undefined || byId.id !== bySession.id
        || !sameExactReleaseLease(leaseFromEntry(byId), accepted)) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The exact worktree release owner changed.");
      }
      if (byId.status === "creating") {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The Session worktree is changing ownership.");
      }
      return this.#releaseEntry(byId, options?.retainForRestore === true, control, undefined, options?.deleteUnmodifiedBranch === true, poolOwner);
    });
  }

  async #sourceSnapshotStillCurrent(
    entry: WorktreeSnapshotSource,
    expectedHead: string,
    snapshotSha: string | undefined,
    control: WorktreeOperationControl
  ): Promise<boolean> {
    if (await worktreeHeadCommit(entry.path, control) !== expectedHead) return false;
    return snapshotSha === undefined
      ? isWorktreeCompletelyClean(entry.path, control, entry.source?.sparseProfile)
      : this.#snapshotMatchesWorktree(entry, snapshotSha, control);
  }

  async #createDirtySnapshotObject(
    entry: WorktreeSnapshotSource,
    control: WorktreeOperationControl,
    requireDerivableContent = false
  ): Promise<string | undefined> {
    if (await hasGitOperation(entry.path, control)) {
      if (requireDerivableContent) throw new WorktreeServiceError("SESSION_CONFLICT", "The source checkout has a pending Git operation.");
      return undefined;
    }
    if (await hasUnsafeTrackedIndexFlags(entry.path, control, entry.source?.sparseProfile)) {
      if (requireDerivableContent) {
        throw new WorktreeServiceError(
          "SESSION_CONFLICT",
          "The source checkout uses index flags that cannot be captured safely."
        );
      }
      return undefined;
    }
    const status = await runGit(
      ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignored=matching"],
      entry.path,
      control
    );
    if (snapshotHasUnsupportedContent(status.stdout)) {
      if (requireDerivableContent) {
        throw new WorktreeServiceError(
          "SESSION_CONFLICT",
          "The source checkout contains ignored or nested repository state that cannot be captured safely."
        );
      }
      return undefined;
    }

    const ignored = (await runGit(
      ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"], entry.path, control
    )).stdout.split("\0").filter(Boolean);
    const [baseIncludes, checkoutIncludes] = await Promise.all([
      readWorktreeIncludeMatcher(entry.repositoryRoot), readWorktreeIncludeMatcher(entry.path)
    ]);
    if (ignored.some(path => !baseIncludes?.(path) && !checkoutIncludes?.(path))) {
      if (requireDerivableContent) throw new WorktreeServiceError("SESSION_CONFLICT",
        "The source checkout contains ignored files outside its worktree include rules.");
      return undefined;
    }
    const untracked = [...new Set([...(await runGit(
      ["ls-files", "--others", "--exclude-standard", "-z"],
      entry.path,
      control
    )).stdout.split("\0").filter((path) => path.length > 0), ...ignored])];
    const marker = `joko-worktree-snapshot:${snapshotOwnerKey(entry.sessionId)}:${randomUUID()}`;
    const created = await runGit(
      ["stash", "create", marker],
      entry.path,
      control,
      { environment: SNAPSHOT_IDENTITY_ENVIRONMENT }
    );
    const trackedSha = optionalGitObjectId(created.stdout, "The tracked worktree snapshot is invalid.");
    const snapshotSha = untracked.length === 0
      ? trackedSha
      : await this.#createSnapshotWithUntracked(entry, marker, trackedSha, untracked, control);
    return snapshotSha;
  }

  async #createSnapshotWithUntracked(
    entry: WorktreeSnapshotSource,
    marker: string,
    trackedSha: string | undefined,
    untracked: readonly string[],
    control: WorktreeOperationControl
  ): Promise<string> {
    let worktreeTree: string;
    let headCommit: string;
    let indexCommit: string;
    if (trackedSha === undefined) {
      headCommit = gitObjectId(
        (await runGit(["rev-parse", "HEAD"], entry.path, control)).stdout,
        "The worktree HEAD is invalid."
      );
      worktreeTree = gitObjectId(
        (await runGit(["write-tree"], entry.path, control)).stdout,
        "The worktree index tree is invalid."
      );
      indexCommit = await this.#commitSnapshotTree(
        entry,
        worktreeTree,
        [headCommit],
        `${marker} index`,
        control
      );
    } else {
      worktreeTree = gitObjectId(
        (await runGit(["rev-parse", `${trackedSha}^{tree}`], entry.path, control)).stdout,
        "The tracked worktree tree is invalid."
      );
      headCommit = gitObjectId(
        (await runGit(["rev-parse", `${trackedSha}^1`], entry.path, control)).stdout,
        "The tracked worktree base is invalid."
      );
      indexCommit = gitObjectId(
        (await runGit(["rev-parse", `${trackedSha}^2`], entry.path, control)).stdout,
        "The tracked worktree index snapshot is invalid."
      );
    }

    const temporaryRoot = await mkdtemp(join(tmpdir(), "joko-worktree-snapshot-"));
    try {
      const indexFile = join(temporaryRoot, "index");
      await runGit(["read-tree", "--empty"], entry.path, control, { indexFile });
      for (let offset = 0; offset < untracked.length; offset += 100) {
        await runGit(
          ["--literal-pathspecs", "add", "-f", "--", ...untracked.slice(offset, offset + 100)],
          entry.path,
          control,
          { indexFile }
        );
      }
      const untrackedTree = gitObjectId(
        (await runGit(["write-tree"], entry.path, control, { indexFile })).stdout,
        "The untracked worktree tree is invalid."
      );
      const untrackedCommit = await this.#commitSnapshotTree(
        entry,
        untrackedTree,
        [],
        `${marker} untracked`,
        control
      );
      return this.#commitSnapshotTree(
        entry,
        worktreeTree,
        [headCommit, indexCommit, untrackedCommit],
        marker,
        control
      );
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  async #commitSnapshotTree(
    entry: WorktreeSnapshotSource,
    tree: string,
    parents: readonly string[],
    message: string,
    control: WorktreeOperationControl
  ): Promise<string> {
    const args = ["commit-tree", tree];
    for (const parent of parents) args.push("-p", parent);
    args.push("-m", message);
    return gitObjectId(
      (await runGit(args, entry.repositoryRoot, control, { environment: SNAPSHOT_IDENTITY_ENVIRONMENT })).stdout,
      "The worktree snapshot commit is invalid."
    );
  }

  async #snapshotMatchesWorktree(
    entry: WorktreeSnapshotSource,
    expectedSha: string,
    control: WorktreeOperationControl
  ): Promise<boolean> {
    const actualSha = await this.#createDirtySnapshotObject(entry, control);
    if (actualSha === undefined) return false;
    const [expected, actual] = await Promise.all([
      this.#snapshotContentIdentity(entry, expectedSha, control),
      this.#snapshotContentIdentity(entry, actualSha, control)
    ]);
    return expected === actual;
  }

  async #snapshotContentIdentity(
    entry: WorktreeSnapshotSource,
    snapshotSha: string,
    control: WorktreeOperationControl
  ): Promise<string> {
    const worktreeTree = gitObjectId(
      (await runGit(["rev-parse", `${snapshotSha}^{tree}`], entry.repositoryRoot, control)).stdout,
      "The worktree snapshot tree is invalid."
    );
    const indexTree = gitObjectId(
      (await runGit(["rev-parse", `${snapshotSha}^2^{tree}`], entry.repositoryRoot, control)).stdout,
      "The worktree snapshot index tree is invalid."
    );
    const ancestry = (await runGit(
      ["rev-list", "--parents", "-n", "1", snapshotSha],
      entry.repositoryRoot,
      control
    )).stdout.trim().split(/\s+/u);
    if (ancestry.length < 3 || ancestry.some((candidate) => !/^[a-f0-9]{40,64}$/u.test(candidate))) {
      throw new WorktreeServiceError("STATE_CORRUPT", "The worktree snapshot ancestry is invalid.");
    }
    let untrackedTree = "";
    if (ancestry.length >= 4) {
      const candidate = gitObjectId(
        (await runGit(["rev-parse", `${snapshotSha}^3^{tree}`], entry.repositoryRoot, control)).stdout,
        "The untracked worktree snapshot tree is invalid."
      );
      if ((await runGit(["ls-tree", candidate], entry.repositoryRoot, control)).stdout.length > 0) {
        untrackedTree = candidate;
      }
    }
    return `${worktreeTree}:${indexTree}:${untrackedTree}`;
  }

  async #prepareSnapshotForRestore(
    entry: ManagedWorktreeEntry,
    control: WorktreeOperationControl
  ): Promise<string | undefined> {
    return this.#validatedArchiveSnapshot(entry, control);
  }

  async #snapshotForDeletion(
    entry: ManagedWorktreeEntry,
    control: WorktreeOperationControl
  ): Promise<string | undefined> {
    return this.#validatedArchiveSnapshot(entry, control);
  }

  async #validatedArchiveSnapshot(
    entry: ManagedWorktreeEntry,
    control: WorktreeOperationControl
  ): Promise<string | undefined> {
    const recorded = entry.archiveSnapshot;
    let ownerSha = await this.#snapshotSha(entry, control);
    if (recorded === undefined) {
      if (ownerSha !== undefined || entry.pendingOwnerRefTransition !== undefined
        || entry.checkoutCleanup !== undefined
        || entry.deletionTransfer !== undefined) {
        throw new WorktreeServiceError(
          "STATE_CORRUPT",
          "A worktree recovery object exists without durable archive ownership evidence."
        );
      }
      return undefined;
    }
    if (recorded.kind === "operation") throw new WorktreeServiceError("SESSION_CONFLICT", "The interrupted operation owns a native Git checkout.");
    await this.#assertRecordedBranchTip(entry, control);
    if (recorded.kind === "clean") {
      if (ownerSha !== undefined || entry.pendingOwnerRefTransition !== undefined
        || entry.checkoutCleanup !== undefined
        || entry.deletionTransfer !== undefined) {
        throw new WorktreeServiceError(
          "SESSION_CONFLICT",
          "A clean archive record conflicts with a Git recovery object."
        );
      }
      return undefined;
    }

    const transition = entry.pendingOwnerRefTransition;
    if (transition !== undefined) {
      if (transition.sha !== recorded.sha) {
        throw new WorktreeServiceError("STATE_CORRUPT", "The pending owner ref identity changed in durable state.");
      }
      const expectedPrevious = transition.previousSha;
      const ownerAtPrevious = expectedPrevious === undefined
        ? ownerSha === undefined
        : ownerSha === expectedPrevious;
      if (ownerAtPrevious) {
        if (!(await pathExists(entry.path))) {
          throw new WorktreeServiceError(
            "STATE_CORRUPT",
            "A pending owner ref cannot be recovered after its exact checkout disappeared."
          );
        }
        await this.#validateCheckout(entry, control);
        if (await attachedWorktreeBranch(entry.path, control) !== entry.branch
          || !(await this.#snapshotMatchesWorktree(entry, recorded.sha, control))) {
          throw new WorktreeServiceError(
            "SESSION_CONFLICT",
            "A pending owner ref no longer matches the exact managed checkout."
          );
        }
        await runGit(
          ["update-ref", snapshotRefFor(entry.sessionId), recorded.sha, expectedPrevious ?? ""],
          entry.repositoryRoot,
          control
        );
        ownerSha = recorded.sha;
      } else if (ownerSha !== recorded.sha) {
        throw new WorktreeServiceError(
          "SESSION_CONFLICT",
          "The pending owner ref was created with a different object identity."
        );
      }
      await this.#clearPendingOwnerRef(entry, control);
    }

    const current = this.#requireStore().get(entry.id) ?? entry;
    const expectedSha = current.archiveSnapshot?.kind === "dirty"
      ? current.archiveSnapshot.sha
      : recorded.sha;
    const currentOwnerSha = await this.#snapshotSha(current, control);
    if (currentOwnerSha === undefined) {
      if (current.deletionTransfer?.stashSha === expectedSha
        && await this.#stashContainsSha(current, expectedSha, control)) {
        return expectedSha;
      }
      throw new WorktreeServiceError(
        "STATE_CORRUPT",
        "The dirty Session archive is missing its authoritative owner reference."
      );
    }
    if (currentOwnerSha !== expectedSha) {
      throw new WorktreeServiceError(
        "SESSION_CONFLICT",
        "The dirty Session archive owner reference moved away from its durable object identity."
      );
    }
    return expectedSha;
  }

  async #snapshotSha(
    entry: ManagedWorktreeEntry,
    control: WorktreeOperationControl
  ): Promise<string | undefined> {
    const result = await runGit(
      ["for-each-ref", "--format=%(objectname)", snapshotRefFor(entry.sessionId)],
      entry.repositoryRoot,
      control
    );
    const sha = result.stdout.trim().toLowerCase();
    if (sha === "") return undefined;
    if (!/^[a-f0-9]{40,64}$/u.test(sha)) {
      throw new WorktreeServiceError("STATE_CORRUPT", "The Session worktree snapshot reference is invalid.");
    }
    return sha;
  }

  async #storeSnapshotInStash(
    entry: ManagedWorktreeEntry,
    snapshotSha: string,
    control: WorktreeOperationControl
  ): Promise<void> {
    const store = this.#requireStore();
    let current = store.get(entry.id) ?? entry;
    if (current.archiveSnapshot?.kind !== "dirty" || current.archiveSnapshot.sha !== snapshotSha) {
      throw new WorktreeServiceError("STATE_CORRUPT", "A deleted snapshot has no exact dirty archive authority.");
    }
    if (current.deletionTransfer !== undefined && current.deletionTransfer.stashSha !== snapshotSha) {
      throw new WorktreeServiceError("STATE_CORRUPT", "The deletion transfer changed object identity.");
    }
    await transferLfsToStash(current, control);
    if (current.deletionTransfer === undefined) {
      current = {
        ...current,
        deletionTransfer: { stashSha: snapshotSha },
        updatedAt: this.#now()
      };
      await store.set(current, control);
    }
    if (!(await this.#stashContainsSha(current, snapshotSha, control))) {
      await runGit(
        ["stash", "store", "-m", deletedSnapshotMarker(entry.sessionId), snapshotSha],
        entry.repositoryRoot,
        control
      );
    }
    if (!(await this.#stashContainsSha(current, snapshotSha, control))) {
      throw new WorktreeServiceError("STATE_CORRUPT", "The deleted worktree snapshot was not durably stored.");
    }
  }

  async #stashContainsSha(
    entry: ManagedWorktreeEntry,
    snapshotSha: string,
    control: WorktreeOperationControl
  ): Promise<boolean> {
    const listing = await runGit(
      ["stash", "list", "--format=%H"],
      entry.repositoryRoot,
      control
    );
    return listing.stdout.split(/\r?\n/u).some((candidate) => candidate.trim().toLowerCase() === snapshotSha);
  }

  async #commitArchive(
    prior: ManagedWorktreeEntry,
    next: ManagedWorktreeEntry,
    control: WorktreeOperationControl
  ): Promise<void> {
    const changed = lfsArchive(prior)?.lfsReceipt !== lfsArchive(next)?.lfsReceipt;
    const history = hibernationHistory(next);
    const newPin = history && !hibernationHistory(prior);
    try {
      if (history && newPin) await keepPrivateHistory(next, history, control);
      await this.#requireStore().set(next, control);
    } catch (error) {
      // The new pin never became authoritative. In particular cancellation
      // must not discard the old archive or strand a new copy of a large file.
      if (changed) await releaseLfsArchive(next, new WorktreeOperationControl(undefined, CREATION_ROLLBACK_TIMEOUT_MS, this.#now))
        .catch(() => undefined);
      if (newPin) await releasePrivateHistory(next, new WorktreeOperationControl(undefined, CREATION_ROLLBACK_TIMEOUT_MS, this.#now))
        .catch(() => undefined);
      throw error;
    }
    if (changed) await releaseLfsArchive(prior, control);
  }

  async #recordCleanArchive(
    entry: ManagedWorktreeEntry,
    control: WorktreeOperationControl,
    history?: HibernationHistory
  ): Promise<ManagedWorktreeEntry> {
    const store = this.#requireStore();
    const current = store.get(entry.id) ?? entry;
    const branchHeadSha = await worktreeHeadCommit(current.path, control);
    if (branchHeadSha === undefined) {
      throw new WorktreeServiceError("SESSION_CONFLICT", "The archive branch tip is unavailable.");
    }
    const snapshot = { kind: "clean" as const, branchHeadSha };
    const lfsReceipt = await pinLfsArchive(current, snapshot, control);
    const recorded = {
      ...current,
      archiveSnapshot: { ...snapshot, ...(lfsReceipt && { lfsReceipt }), ...(history && { history }) },
      ...(history && { status: "preserved" as const }),
      pendingOwnerRefTransition: undefined,
      checkoutCleanup: undefined,
      checkoutRemoval: undefined,
      deletionTransfer: undefined,
      updatedAt: this.#now()
    };
    await this.#commitArchive(current, recorded, control);
    return recorded;
  }

  async #recordDirtyArchive(
    entry: ManagedWorktreeEntry,
    sha: string,
    control: WorktreeOperationControl,
    previousSha?: string,
    history?: HibernationHistory
  ): Promise<ManagedWorktreeEntry> {
    const store = this.#requireStore();
    const current = store.get(entry.id) ?? entry;
    if (hibernationHistory(current)) throw new WorktreeServiceError("SESSION_CONFLICT", "Restore the hibernated checkout before recapturing it.");
    const snapshotBranchHeadSha = await this.#snapshotBranchHeadSha(current, sha, control);
    const branchHeadSha = current.archiveSnapshot?.branchHeadSha ?? snapshotBranchHeadSha;
    if (snapshotBranchHeadSha !== branchHeadSha) {
      throw new WorktreeServiceError(
        "SESSION_CONFLICT",
        "The cleanup snapshot was created from a moved archive branch tip."
      );
    }
    const snapshot = { kind: "dirty" as const, sha, branchHeadSha };
    const lfsReceipt = await pinLfsArchive(current, snapshot, control);
    const recorded = {
      ...current,
      archiveSnapshot: { ...snapshot, ...(lfsReceipt && { lfsReceipt }), ...(history && { history }) },
      ...(history && { status: "preserved" as const }),
      pendingOwnerRefTransition: {
        sha,
        ...(previousSha === undefined ? {} : { previousSha })
      },
      checkoutCleanup: undefined,
      checkoutRemoval: undefined,
      deletionTransfer: undefined,
      updatedAt: this.#now()
    };
    await this.#commitArchive(current, recorded, control);
    return recorded;
  }

  async #clearPendingOwnerRef(
    entry: ManagedWorktreeEntry,
    control: WorktreeOperationControl
  ): Promise<void> {
    const store = this.#requireStore();
    const current = store.get(entry.id) ?? entry;
    if (current.pendingOwnerRefTransition === undefined) return;
    await store.set({ ...current, pendingOwnerRefTransition: undefined, updatedAt: this.#now() }, control);
  }

  async #recordCheckoutCleanup(
    entry: ManagedWorktreeEntry,
    snapshotSha: string,
    control: WorktreeOperationControl
  ): Promise<void> {
    const store = this.#requireStore();
    const current = store.get(entry.id) ?? entry;
    if (current.archiveSnapshot?.kind !== "dirty" || current.archiveSnapshot.sha !== snapshotSha
      || current.pendingOwnerRefTransition !== undefined || current.deletionTransfer !== undefined) {
      throw new WorktreeServiceError("STATE_CORRUPT", "The checkout cleanup has no exact durable owner authority.");
    }
    if (current.checkoutCleanup !== undefined && current.checkoutCleanup.sha !== snapshotSha) {
      throw new WorktreeServiceError("STATE_CORRUPT", "The checkout cleanup changed object identity.");
    }
    if (current.checkoutCleanup === undefined) {
      await store.set({
        ...current,
        checkoutCleanup: { sha: snapshotSha },
        updatedAt: this.#now()
      }, control);
    }
  }

  async #finishCheckoutCleanup(
    entry: ManagedWorktreeEntry,
    snapshotSha: string,
    control: WorktreeOperationControl,
    phase: "capture" | "resume"
  ): Promise<void> {
    const current = this.#requireStore().get(entry.id) ?? entry;
    if (current.checkoutCleanup?.sha !== snapshotSha
      || await this.#snapshotSha(current, control) !== snapshotSha) {
      throw new WorktreeServiceError("STATE_CORRUPT", "The checkout cleanup lost its exact durable owner authority.");
    }
    await this.#validateCheckout(current, control);
    if (await hasGitOperation(current.path, control) || await attachedWorktreeBranch(current.path, control) !== current.branch) {
      throw new WorktreeServiceError("SESSION_CONFLICT", "The checkout cleanup branch changed.");
    }
    await this.#assertRecordedBranchTip(current, control);
    // On restart the tracked files and index may already be at HEAD. Otherwise
    // both must still match the captured edits before resetting either one.
    const needsReset = async (): Promise<boolean> => {
      if (await hasUnsafeTrackedIndexFlags(current.path, control, current.source?.sparseProfile)) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The checkout index can no longer be verified for cleanup.");
      }
      const tracked = optionalGitObjectId((await runGit(["stash", "create"], current.path, control,
        { environment: SNAPSHOT_IDENTITY_ENVIRONMENT })).stdout, "The cleanup worktree snapshot is invalid.");
      if (tracked === undefined) return false;
      const trees = (await runGit(["rev-parse", `${tracked}^{tree}`, `${snapshotSha}^{tree}`,
        `${tracked}^2^{tree}`, `${snapshotSha}^2^{tree}`], current.path, control)).stdout.trim().split(/\s+/u);
      if (trees.length !== 4 || trees[0] !== trees[1] || trees[2] !== trees[3]) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "Tracked work or its index changed after archive capture.");
      }
      return true;
    };
    const reset = await needsReset();
    await verifyLfsArchive(current, control, phase === "capture");
    const hibernating = !!hibernationHistory(current);
    if (phase === "resume" || hibernating) {
      await assertTrackedCheckoutBytes(current.path, reset ? snapshotSha : `${snapshotSha}^1`, control, current.source.sparseProfile, hibernating);
    }
    await cleanCapturedUntrackedFiles(current.path, snapshotSha, control, phase === "resume" || hibernating);
    if (reset && await needsReset()) {
      await this.#assertRecordedBranchTip(current, control);
      if (await attachedWorktreeBranch(current.path, control) !== current.branch ||
        await hasGitOperation(current.path, control) ||
        (await runGit(["ls-files", "--others", "-z"], current.path, control)).stdout !== "") {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The checkout changed before its tracked files could be reset.");
      }
      // read-tree restores only the index and files. A hard reset would also rewrite ORIG_HEAD and logs/HEAD.
      await runGit(hibernating ? ["read-tree", "--reset", "-u", "--no-recurse-submodules", "HEAD"] :
        ["reset", "--hard", "HEAD"], current.path, control);
    }
    if (!(await isWorktreeCompletelyClean(current.path, control, current.source?.sparseProfile))) {
      throw new WorktreeServiceError("SESSION_CONFLICT", "The checkout could not be cleaned without losing recovery authority.");
    }
    await this.#clearCheckoutCleanup(current, control);
  }

  async #clearCheckoutCleanup(
    entry: ManagedWorktreeEntry,
    control: WorktreeOperationControl
  ): Promise<void> {
    const store = this.#requireStore();
    const current = store.get(entry.id) ?? entry;
    if (current.checkoutCleanup === undefined) return;
    await store.set({ ...current, checkoutCleanup: undefined, updatedAt: this.#now() }, control);
  }

  async #snapshotBranchHeadSha(
    entry: ManagedWorktreeEntry,
    snapshotSha: string,
    control: WorktreeOperationControl
  ): Promise<string> {
    return gitObjectId(
      (await runGit(["rev-parse", `${snapshotSha}^1`], entry.repositoryRoot, control)).stdout,
      "The worktree snapshot branch-tip identity is invalid."
    );
  }

  async #restoreArchivedBranch(entry: ManagedWorktreeEntry, control: WorktreeOperationControl, checkReferences: () => Promise<void>): Promise<void> {
    const snapshot = entry.archiveSnapshot;
    if (!this.#recycle || entry.status !== "preserved" || snapshot === undefined || snapshot.kind === "operation" || entry.pendingOwnerRefTransition !== undefined
      || entry.checkoutCleanup !== undefined || entry.deletionTransfer !== undefined) {
      throw new WorktreeServiceError("SESSION_CONFLICT", "The preserved Session worktree branch is unavailable.");
    }
    const repository = await probeWorktreeCwd(entry.repositoryRoot, control);
    if (repository.isLinkedWorktree || !samePath(repository.repositoryRoot, entry.repositoryRoot)) {
      throw new WorktreeServiceError("SESSION_CONFLICT", "The archived worktree repository changed identity.");
    }
    const gitDirectory = repository.gitCommonDirectory;
    const originalMetadata = await lstat(gitDirectory);
    const assertVacantCheckout = async (): Promise<void> => {
      await checkReferences();
      await this.#validateManagedPath(entry, false);
      if (await pathExists(entry.path)) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The archived worktree path was occupied during branch recovery.");
      }
      await validateOrdinaryDirectory(gitDirectory, "REPOSITORY_UNSAFE", "The archived worktree Git directory is unsafe.");
      const metadata = await lstat(gitDirectory);
      if (metadata.dev !== originalMetadata.dev || metadata.ino !== originalMetadata.ino) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The archived worktree Git directory changed during branch recovery.");
      }
      control.check();
    };
    await assertVacantCheckout();
    const snapshotRef = snapshotRefFor(entry.sessionId);
    const snapshotSha = snapshot.kind === "dirty" ? snapshot.sha : undefined;
    if (await this.#snapshotSha(entry, control) !== snapshotSha) {
      throw new WorktreeServiceError("SESSION_CONFLICT", "The archived worktree no longer owns its exact recovery snapshot.");
    }
    const expectedRefs = [{ ref: snapshotRef, objectId: snapshotSha }];
    if (snapshot.kind === "dirty") {
      await this.#assertSnapshotMatchesRecordedBranchTip(entry, snapshot.sha, control);
      await this.#snapshotContentIdentity(entry, snapshot.sha, control);
    } else {
      await assertReadOnlyGitReady(entry.repositoryRoot, control);
      const readRef = (revision: string) => runGit(
        [`--git-dir=${gitDirectory}`, "rev-parse", "--verify", "--quiet", revision],
        entry.repositoryRoot,
        control,
        { expectedExitCodes: [1], environment: READ_ONLY_GIT_ENV }
      );
      if ((await readRef(`${snapshot.branchHeadSha}^{commit}`)).stdout.trim() !== snapshot.branchHeadSha) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The clean archive's original commit is no longer available.");
      }
      const remoteRef = `refs/remotes/origin/${entry.branch}`;
      const remoteTip = optionalGitObjectId((await readRef(remoteRef)).stdout, "The archived worktree's remote branch tip is invalid.");
      if (remoteTip !== undefined && remoteTip !== snapshot.branchHeadSha) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The remote branch moved away from the original archive commit.");
      }
      expectedRefs.push({ ref: remoteRef, objectId: remoteTip });
    }
    await restoreMissingWorktreeBranch(entry.repositoryRoot, {
      gitDirectory,
      branchRef: `refs/heads/${entry.branch}`,
      head: snapshot.branchHeadSha,
      expectedRefs
    }, control, assertVacantCheckout);
  }

  async #assertRecordedBranchTip(
    entry: ManagedWorktreeEntry,
    control: WorktreeOperationControl
  ): Promise<void> {
    const recordedTip = entry.archiveSnapshot?.branchHeadSha;
    if (recordedTip === undefined) return;
    const currentTip = gitObjectId(
      (await runGit(
        ["rev-parse", "--verify", `refs/heads/${entry.branch}^{commit}`],
        entry.repositoryRoot,
        control
      )).stdout,
      "The Session worktree branch tip is invalid."
    );
    if (currentTip !== recordedTip) {
      throw new WorktreeServiceError(
        "SESSION_CONFLICT",
        "The Session worktree branch moved away from its archived commit identity."
      );
    }
  }

  async #assertSnapshotMatchesRecordedBranchTip(
    entry: ManagedWorktreeEntry,
    snapshotSha: string,
    control: WorktreeOperationControl
  ): Promise<void> {
    const recordedTip = (this.#requireStore().get(entry.id) ?? entry).archiveSnapshot?.branchHeadSha;
    if (recordedTip !== undefined
      && await this.#snapshotBranchHeadSha(entry, snapshotSha, control) !== recordedTip) {
      throw new WorktreeServiceError(
        "SESSION_CONFLICT",
        "The worktree snapshot branch tip moved during archive cleanup."
      );
    }
  }

  async #deleteSnapshotRef(
    entry: ManagedWorktreeEntry,
    expectedSha: string,
    control: WorktreeOperationControl
  ): Promise<void> {
    const currentSha = await this.#snapshotSha(entry, control);
    if (currentSha === undefined) return;
    if (currentSha !== expectedSha) {
      throw new WorktreeServiceError("SESSION_CONFLICT", "The Session worktree snapshot changed during cleanup.");
    }
    await runGit(
      ["update-ref", "-d", snapshotRefFor(entry.sessionId), expectedSha],
      entry.repositoryRoot,
      control
    );
  }

  async #retireOwnerSnapshotAfterDeletion(
    entry: ManagedWorktreeEntry,
    snapshotSha: string,
    control: WorktreeOperationControl
  ): Promise<void> {
    const current = this.#requireStore().get(entry.id) ?? entry;
    if (current.deletionTransfer?.stashSha !== snapshotSha
      || !(await this.#stashContainsSha(current, snapshotSha, control))) {
      throw new WorktreeServiceError(
        "STATE_CORRUPT",
        "The owner ref cannot be retired before its exact deletion transfer is durable."
      );
    }
    const durableSha = await this.#snapshotSha(entry, control);
    if (durableSha === undefined) return;
    if (durableSha !== snapshotSha) {
      throw new WorktreeServiceError("SESSION_CONFLICT", "The worktree snapshot changed during deletion.");
    }
    await this.#deleteSnapshotRef(entry, snapshotSha, control);
  }

  async #destroyEntry(
    entry: ManagedWorktreeEntry,
    control: WorktreeOperationControl
  ): Promise<DestructionResult> {
    return withWorktreeSourceLock(entry.path, () => this.#destroyLockedEntry(entry, control), control.signal);
  }

  async #destroyLockedEntry(
    entry: ManagedWorktreeEntry,
    control: WorktreeOperationControl,
    beforeRemove?: () => Promise<void>
  ): Promise<DestructionResult> {
    const store = this.#requireStore();
    const current = store.get(entry.id) ?? entry;
    await this.#validateManagedRecord(current);
    if (await (beforeRemove ? worktreeSourceInUse : cancelWorktreeSourceUses)(current.path)) {
      throw new WorktreeServiceError("SESSION_CONFLICT", "The project worktree is still in use.");
    }
    const destroying: ManagedWorktreeEntry = {
      ...current,
      status: "destroying",
      updatedAt: this.#now()
    };
    await store.set(destroying, control);

    let pathRemoved = !(await pathExists(destroying.path));
    let repositoryAvailable = false;
    try {
      await validateOrdinaryDirectory(
        destroying.repositoryRoot,
        "REPOSITORY_UNSAFE",
        "The repository root is unavailable during cleanup."
      );
      repositoryAvailable = true;
    } catch {
      repositoryAvailable = false;
    }

    if (!pathRemoved) {
      if (!repositoryAvailable) {
        await store.set(preservedEntry(destroying, this.#now()), control);
        throw new WorktreeServiceError("REPOSITORY_UNSAFE", "The repository is unavailable for safe worktree removal.");
      }
      await this.#validateCheckout(destroying, control);
      await verifyLfsArchive(destroying, control, destroying.archiveSnapshot?.kind === "clean");
      try {
        await this.#assertRecordedBranchTip(destroying, control);
        if (await attachedWorktreeBranch(destroying.path, control) !== destroying.branch) {
          throw new WorktreeServiceError("SESSION_CONFLICT", "The worktree branch changed before removal.");
        }
        if (await hasGitOperation(destroying.path, control)) {
          throw new WorktreeServiceError("SESSION_CONFLICT", "A Git operation started before worktree removal.");
        }
        await beforeRemove?.();
        await this.#validateCheckout(destroying, control);
        await runGit(["worktree", "remove", destroying.path], destroying.repositoryRoot, control);
      } catch (error) {
        if (isTerminalError(error)) throw error;
      }
      pathRemoved = !(await pathExists(destroying.path));
    }
    if (!pathRemoved) {
      await store.set(preservedEntry(destroying, this.#now()), control);
      throw new WorktreeServiceError("SESSION_CONFLICT", "The worktree changed before it could be removed safely.");
    }

    // Product worktree branches are durable recovery handles. Removing the
    // checkout must never force-delete the branch, even when it still matches
    // its source exactly; a later user action may merge or cherry-pick it.
    await store.set(preservedEntry({ ...destroying, checkoutRemoval: undefined }, this.#now()), control);
    return Object.freeze({ pathRemoved, branchPreserved: true });
  }

  async #validateCheckout(entry: ManagedWorktreeEntry, control: WorktreeOperationControl): Promise<void> {
    await this.#validateManagedPath(entry, true);
    await assertCheckoutRegistration(entry, control);
  }

  async #validateManagedPath(entry: ManagedWorktreeEntry, requireExisting: boolean): Promise<void> {
    const store = this.#requireStore();
    await this.#validateManagedRecord(entry);
    const repositoryDirectory = dirname(entry.path);
    if (!samePath(repositoryDirectory, join(store.root, entry.repositoryId))) {
      throw new WorktreeServiceError("PATH_UNSAFE", "The managed worktree parent is invalid.");
    }
    await validateOrdinaryDirectory(
      repositoryDirectory,
      "PATH_UNSAFE",
      "The managed worktree parent is unsafe."
    );
    if (!(await pathExists(entry.path))) {
      if (requireExisting) throw new WorktreeServiceError("PATH_UNSAFE", "The managed worktree path is missing.");
      return;
    }
    let info;
    try { info = await lstat(entry.path); } catch {
      throw new WorktreeServiceError("PATH_UNSAFE", "The managed worktree path could not be inspected.");
    }
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new WorktreeServiceError("PATH_UNSAFE", "The managed worktree path is not an ordinary directory.");
    }
    const canonical = await realpath(entry.path).catch(() => undefined);
    if (canonical === undefined || !samePath(canonical, entry.path) || !pathInside(store.root, canonical)) {
      throw new WorktreeServiceError("PATH_UNSAFE", "The managed worktree path contains an unsafe alias.");
    }
  }

  async #validateManagedRecord(entry: ManagedWorktreeEntry): Promise<void> {
    const store = this.#requireStore();
    await validateOrdinaryDirectory(store.root, "STORAGE_UNSAFE", "The worktree storage root changed unsafely.");
    if (!isEntryLayoutSafe(store.root, entry) || !ENTRY_ID_PATTERN.test(entry.id)
      || entry.repositoryId !== repositoryIdFor(entry.repositoryRoot)) {
      throw new WorktreeServiceError("PATH_UNSAFE", "The managed worktree path does not match its durable record.");
    }
    if (samePath(store.root, entry.repositoryRoot) || pathInside(store.root, entry.repositoryRoot)
      || pathInside(entry.repositoryRoot, store.root)) {
      throw new WorktreeServiceError("PATH_UNSAFE", "The managed repository and storage paths overlap.");
    }
  }

  async #uniqueBranch(
    sessionId: string,
    repositoryRoot: string,
    control: WorktreeOperationControl,
    worktreeName?: string
  ): Promise<string> {
    const prefix = worktreeName ? worktreeName + "-" : "";
    const sessionKey = createHash("sha256").update(sessionId).digest("hex").slice(0, 12);
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const suffix = randomUUID().replaceAll("-", "").slice(0, 8);
      const branch = `${MANAGED_BRANCH_PREFIX}/${prefix}${sessionKey}-${suffix}`;
      if (!(await branchExists(repositoryRoot, branch, control))) return branch;
    }
    throw new WorktreeServiceError("GIT_FAILED", "A unique managed branch could not be allocated.");
  }

  #assertRepositorySeparated(repositoryRoot: string): void {
    const root = this.#requireStore().root;
    if (samePath(root, repositoryRoot) || pathInside(root, repositoryRoot) || pathInside(repositoryRoot, root)) {
      throw new WorktreeServiceError(
        "STORAGE_UNSAFE",
        "Worktree storage and the source repository must not contain one another."
      );
    }
  }

  async #removeEmptyRepositoryDirectory(entry: ManagedWorktreeEntry): Promise<void> {
    const store = this.#requireStore();
    if (store.entries().some((candidate) => candidate.repositoryId === entry.repositoryId)) return;
    const directory = join(store.root, entry.repositoryId);
    if (!pathInside(store.root, directory) || !samePath(directory, dirname(entry.path))) return;
    try { await rmdir(directory); } catch { /* It is either non-empty or already gone. */ }
  }

  #requireStore(): WorktreeStateStore {
    if (this.#store === undefined) {
      throw new WorktreeServiceError("NOT_INITIALIZED", "The worktree service has not been initialized.");
    }
    return this.#store;
  }

  #serialize<T>(
    options: WorktreeCallOptions | undefined,
    requireInitialized: boolean,
    operation: (control: WorktreeOperationControl) => Promise<T>
  ): Promise<WorktreeResult<T>> {
    let control: WorktreeOperationControl;
    try {
      control = new WorktreeOperationControl(options, this.#operationTimeoutMs, this.#now);
    } catch (error) {
      return Promise.resolve(failure(error));
    }
    const execute = async (): Promise<WorktreeResult<T>> => {
      try {
        if (this.#disposed) throw new WorktreeServiceError("DISPOSED", "The worktree service has been disposed.");
        control.check();
        if (requireInitialized && !this.#initialized) {
          throw new WorktreeServiceError("NOT_INITIALIZED", "The worktree service has not been initialized.");
        }
        return success(await operation(control));
      } catch (error) {
        return failure(error);
      }
    };
    const result = this.#tail.then(execute, execute);
    this.#tail = result.then(() => undefined, () => undefined);
    return result;
  }
}

function validateRetainedSessionIds(value: readonly string[] | undefined): ReadonlySet<string> {
  if (value === undefined) return new Set<string>();
  if (!Array.isArray(value) || value.length > 100_000) {
    throw invalidArgument("retainSessionIds", "retainSessionIds must be a bounded array.");
  }
  const accepted = new Set<string>();
  for (const sessionId of value) accepted.add(validateSessionId(sessionId));
  return accepted;
}

async function defaultIncludesArchivedContent(
  repositoryRoot: string,
  archivedHead: string,
  defaultHead: string,
  control: WorktreeOperationControl
): Promise<boolean> {
  try {
    await assertReadOnlyGitReady(repositoryRoot, control);
  } catch (error) {
    if (error instanceof ReadOnlyGitUnavailableError) return false;
    throw error;
  }
  const ancestor = await runGit(["-c", "core.fsmonitor=false", "merge-base", "--is-ancestor", archivedHead, defaultHead], repositoryRoot, control,
    { environment: READ_ONLY_GIT_ENV, expectedExitCodes: [1] });
  if (ancestor.exitCode === 0) return true;

  // Squash merges have no ancestry link. Prove the result with Git's built-in merge drivers inside an isolated object store.
  const drivers = await runGit(["-c", "core.fsmonitor=false", "config", "-z", "--name-only", "--get-regexp", "^merge\\..*\\.driver$"], repositoryRoot, control,
    { environment: READ_ONLY_GIT_ENV, expectedExitCodes: [1] });
  if (drivers.exitCode === 0) return false;
  let merged: Awaited<ReturnType<typeof runGit>>;
  try {
    merged = await withTemporaryObjectStore(
      repositoryRoot,
      control,
      (objectDirectory) => runGit(
        ["-c", "core.fsmonitor=false", "-c", "merge.renormalize=false", "merge-tree", "--write-tree", "--no-messages", archivedHead, defaultHead],
        repositoryRoot,
        control,
        { environment: READ_ONLY_GIT_ENV, objectDirectory, expectedExitCodes: [1] }
      )
    );
  } catch (error) {
    if (error instanceof ReadOnlyGitUnavailableError) return false;
    throw error;
  }
  if (merged.exitCode !== 0) return false;
  const mergedTree = merged.stdout.split(/\r?\n/u, 1)[0]?.trim();
  const defaultTree = await runGit(["-c", "core.fsmonitor=false", "rev-parse", `${defaultHead}^{tree}`], repositoryRoot, control, { environment: READ_ONLY_GIT_ENV });
  return mergedTree !== undefined && mergedTree.length > 0 && mergedTree === defaultTree.stdout.trim();
}

function validateAcquireRequest(value: unknown): WorktreeAcquireRequest {
  if (!isRecord(value) || hasUnsupportedKeys(value, ["sessionId", "cwd", "sourceRef", "refreshRemote", "sparseProfile", "onDemand", "handoffBase", "worktreeName"])) {
    throw invalidArgument("request", "The worktree acquisition request is invalid.");
  }
  const sessionId = validateSessionId(value["sessionId"]);
  if (typeof value["cwd"] !== "string") throw invalidArgument("cwd", "cwd must be a string.");
  if (value["sourceRef"] !== undefined && typeof value["sourceRef"] !== "string") {
    throw invalidArgument("sourceRef", "sourceRef must be a string.");
  }
  if (value["refreshRemote"] !== undefined && typeof value["refreshRemote"] !== "boolean") {
    throw invalidArgument("refreshRemote", "refreshRemote must be a boolean.");
  }
  const worktreeName = value["worktreeName"];
  if (worktreeName !== undefined && !validWorktreeName(worktreeName)) {
    throw invalidArgument("worktreeName", "Invalid worktree name.");
  }
  if (value["handoffBase"] !== undefined && (value["handoffBase"] !== true || value["refreshRemote"] !== true)) {
    throw invalidArgument("handoffBase", "A handoff must request the current remote base.");
  }
  if (value["onDemand"] !== undefined && typeof value["onDemand"] !== "boolean") {
    throw invalidArgument("onDemand", "onDemand must be a boolean.");
  }
  const sparseProfile = value["sparseProfile"];
  if (sparseProfile !== undefined && !validSparseSelection(sparseProfile)) {
    throw invalidArgument("sparseProfile", "The sparse checkout selection is invalid.");
  }
  return {
    sessionId,
    cwd: value["cwd"],
    ...(worktreeName && { worktreeName }),
    ...(value["handoffBase"] === true && { handoffBase: true as const }),
    ...(value["onDemand"] === true && { onDemand: true }),
    ...(sparseProfile && { sparseProfile: Object.freeze({ ...sparseProfile }) }),
    ...(value["sourceRef"] === undefined ? {} : { sourceRef: value["sourceRef"] }),
    ...(value["refreshRemote"] === undefined ? {} : { refreshRemote: value["refreshRemote"] })
  };
}

function validateDeriveRequest(value: unknown): WorktreeDeriveRequest {
  if (!isRecord(value) || hasUnsupportedKeys(value, ["sessionId", "sourceSessionId", "sourceLeaseId"])) {
    throw invalidArgument("request", "The worktree derivation request is invalid.");
  }
  const sessionId = validateSessionId(value["sessionId"]);
  const sourceSessionId = validateSessionId(value["sourceSessionId"]);
  const sourceLeaseId = value["sourceLeaseId"];
  if (sessionId === sourceSessionId) {
    throw invalidArgument("sessionId", "A derived worktree requires a distinct Session owner.");
  }
  if (typeof sourceLeaseId !== "string" || !ENTRY_ID_PATTERN.test(sourceLeaseId)) {
    throw invalidArgument("sourceLeaseId", "The source worktree lease id is invalid.");
  }
  return { sessionId, sourceSessionId, sourceLeaseId };
}

function validateCheckoutDeriveRequest(value: unknown): WorktreeCheckoutDeriveRequest {
  if (!isRecord(value) || hasUnsupportedKeys(value, ["sessionId", "sourceSessionId", "sourceCwd"])) {
    throw invalidArgument("request", "The checkout derivation request is invalid.");
  }
  const sessionId = validateSessionId(value["sessionId"]);
  const sourceSessionId = validateSessionId(value["sourceSessionId"]);
  if (sessionId === sourceSessionId) {
    throw invalidArgument("sessionId", "A derived worktree requires a distinct Session owner.");
  }
  if (typeof value["sourceCwd"] !== "string") throw invalidArgument("sourceCwd", "sourceCwd must be a string.");
  return { sessionId, sourceSessionId, sourceCwd: value["sourceCwd"] };
}

function validateRemovalPreviewRequest(value: unknown): WorktreeRemovalPreviewRequest {
  if (!isRecord(value) || hasUnsupportedKeys(value, ["sessionId", "leaseId"])) {
    throw invalidArgument("request", "The worktree removal-preview request is invalid.");
  }
  const sessionId = validateSessionId(value["sessionId"]);
  const leaseId = value["leaseId"];
  if (typeof leaseId !== "string" || !ENTRY_ID_PATTERN.test(leaseId)) {
    throw invalidArgument("leaseId", "The worktree lease id is invalid.");
  }
  return { sessionId, leaseId };
}

function validateExactReleaseRequest(value: unknown): WorktreeExactReleaseRequest {
  if (!isRecord(value) || hasUnsupportedKeys(value, [
    "sessionId", "leaseId", "path", "repositoryRoot", "branch", "source", "acquiredAt", "checkoutPending"
  ])) {
    throw invalidArgument("request", "The exact worktree release request is invalid.");
  }
  const sessionId = validateSessionId(value["sessionId"]);
  const leaseId = value["leaseId"];
  const path = value["path"];
  const repositoryRoot = value["repositoryRoot"];
  const branch = value["branch"];
  const source = value["source"];
  const acquiredAt = value["acquiredAt"];
  if (value["checkoutPending"] !== undefined && value["checkoutPending"] !== true) {
    throw invalidArgument("checkoutPending", "The pending checkout identity is invalid.");
  }
  if (typeof leaseId !== "string" || !ENTRY_ID_PATTERN.test(leaseId)) {
    throw invalidArgument("leaseId", "The worktree lease id is invalid.");
  }
  if (typeof path !== "string" || path.length === 0 || path.length > 32_768
    || path.includes("\0") || !isAbsolute(path)) {
    throw invalidArgument("path", "The worktree release path is invalid.");
  }
  if (typeof repositoryRoot !== "string" || repositoryRoot.length === 0 || repositoryRoot.length > 32_768
    || repositoryRoot.includes("\0") || !isAbsolute(repositoryRoot)) {
    throw invalidArgument("repositoryRoot", "The worktree repository root is invalid.");
  }
  if (typeof branch !== "string" || branch.length === 0 || branch.length > 1_024
    || branch.includes("\0") || /[\r\n]/u.test(branch)) {
    throw invalidArgument("branch", "The worktree branch is invalid.");
  }
  if (!isRecord(source) || hasUnsupportedKeys(source, ["ref", "commit", "refreshed", "strategy", "remote", "reason", "sparseProfile"])) {
    throw invalidArgument("source", "The worktree source is invalid.");
  }
  const ref = source["ref"];
  const commit = source["commit"];
  const refreshed = source["refreshed"];
  const strategy = source["strategy"];
  const remote = source["remote"];
  const reason = source["reason"];
  const sparseProfile = source["sparseProfile"];
  if (sparseProfile !== undefined && !validSparseSelection(sparseProfile, true)) {
    throw invalidArgument("source", "The worktree sparse profile is invalid.");
  }
  if (typeof ref !== "string" || ref.length === 0 || ref.length > 1_024 || ref.includes("\0")
    || typeof commit !== "string" || !/^[a-f0-9]{40,64}$/u.test(commit)
    || typeof refreshed !== "boolean"
    || !["explicit", "remote_default_refreshed", "remote_default_local", "current_branch", "local_default", "head"]
      .includes(String(strategy))
    || (remote !== undefined && (typeof remote !== "string" || remote.length === 0 || remote.length > 1_024
      || remote.includes("\0")))
    || (reason !== undefined && (typeof reason !== "string" || reason.length === 0 || reason.length > 1_024
      || reason.includes("\0")))) {
    throw invalidArgument("source", "The worktree source is invalid.");
  }
  if (!Number.isSafeInteger(acquiredAt) || (acquiredAt as number) < 0) {
    throw invalidArgument("acquiredAt", "The worktree acquisition time is invalid.");
  }
  return {
    sessionId,
    leaseId,
    path: resolve(path),
    repositoryRoot: resolve(repositoryRoot),
    branch,
    source: {
      ref,
      commit,
      refreshed,
      strategy: strategy as WorktreeSourceResolution["strategy"],
      ...(sparseProfile && { sparseProfile: Object.freeze({ ...sparseProfile }) }),
      ...(remote === undefined ? {} : { remote }),
      ...(reason === undefined ? {} : { reason })
    },
    ...(value["checkoutPending"] === true && { checkoutPending: true as const }),
    acquiredAt: acquiredAt as number
  };
}

function validateSessionId(value: unknown): string {
  if (typeof value !== "string" || value.trim() !== value || value.length === 0
    || value.length > MAXIMUM_WORKTREE_SESSION_ID_CHARACTERS || value.includes("\0") || /[\r\n]/u.test(value)) {
    throw invalidArgument("sessionId", "sessionId is invalid.");
  }
  return value;
}

function repositoryIdFor(repositoryRoot: string): string {
  const identity = process.platform === "win32" ? resolve(repositoryRoot).toLowerCase() : resolve(repositoryRoot);
  return `repo-${createHash("sha256").update(identity).digest("hex").slice(0, 20)}`;
}

function snapshotOwnerKey(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex");
}

function snapshotRefFor(sessionId: string): string {
  return `${SNAPSHOT_REF_PREFIX}/${snapshotOwnerKey(sessionId)}`;
}

function deletedSnapshotMarker(sessionId: string): string {
  return `joko-worktree-deleted:${snapshotOwnerKey(sessionId)}`;
}

function preservedEntry(entry: ManagedWorktreeEntry, updatedAt: number): ManagedWorktreeEntry {
  if (entry.status === "restoring" || entry.status === "restored") return { ...entry, updatedAt };
  return {
    ...entry,
    status: entry.archiveSnapshot === undefined ? "active" : "preserved",
    updatedAt
  };
}

class RecycleInUseError extends Error {}

function dirtyHibernation(): WorktreeServiceError {
  return new WorktreeServiceError("SESSION_CONFLICT", "The checkout has uncommitted changes or could not be verified clean for hibernation.",
    { hibernation: "dirty" });
}

function recycleRecord(entry: ManagedWorktreeEntry): WorktreeRecycleRecord {
  if (entry.recycle === undefined) throw new WorktreeServiceError("STATE_CORRUPT", "The worktree has no recycle intent.");
  return Object.freeze({
    id: entry.id, generation: entry.recycle.generation, lease: leaseFromEntry(entry),
    state: entry.recycle.state, reason: entry.recycle.reason, failures: entry.recycle.failures,
    nextAttemptAt: entry.recycle.nextAttemptAt, retainForRestore: entry.recycle.retainForRestore
  });
}

function validateRecycleControl(value: unknown): WorktreeRecycleControl {
  if (!isRecord(value) || hasUnsupportedKeys(value, ["id", "generation", "action"])
    || typeof value["id"] !== "string" || !ENTRY_ID_PATTERN.test(value["id"])
    || typeof value["generation"] !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(value["generation"])
    || (value["action"] !== "retry" && value["action"] !== "keep")) {
    throw invalidArgument("request", "The worktree recycle request is invalid.");
  }
  return { id: value["id"], generation: value["generation"], action: value["action"] };
}

function snapshotHasUnsupportedContent(status: string): boolean {
  for (const record of status.split("\0")) {
    if (record.startsWith("u ")) return true;
    if (record.startsWith("1 ") || record.startsWith("2 ")) {
      const submodule = record.split(" ", 4)[2];
      if (submodule?.startsWith("S") === true) return true;
    }
  }
  return false;
}

function optionalGitObjectId(value: string, message: string): string | undefined {
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length === 0) return undefined;
  return gitObjectId(trimmed, message);
}

function gitObjectId(value: string, message: string): string {
  const trimmed = value.trim().toLowerCase();
  if (!/^[a-f0-9]{40,64}$/u.test(trimmed)) {
    throw new WorktreeServiceError("GIT_FAILED", message);
  }
  return trimmed;
}

function leaseFromEntry(entry: ManagedWorktreeEntry): WorktreeLease {
  return Object.freeze({
    id: entry.id,
    sessionId: entry.sessionId,
    path: entry.path,
    repositoryRoot: entry.repositoryRoot,
    branch: entry.branch,
    source: Object.freeze({ ...entry.source }),
    ...(entry.status === "reserved" && { checkoutPending: true as const }),
    acquiredAt: entry.createdAt
  });
}

function sameExactReleaseLease(lease: WorktreeLease, expected: WorktreeExactReleaseRequest): boolean {
  return lease.id === expected.leaseId
    && lease.checkoutPending === expected.checkoutPending
    && lease.sessionId === expected.sessionId
    && samePath(lease.path, expected.path)
    && samePath(lease.repositoryRoot, expected.repositoryRoot)
    && lease.branch === expected.branch
    && lease.source.ref === expected.source.ref
    && lease.source.commit === expected.source.commit
    && lease.source.refreshed === expected.source.refreshed
    && lease.source.strategy === expected.source.strategy
    && lease.source.remote === expected.source.remote
    && sameSparseProfile(lease.source.sparseProfile, expected.source.sparseProfile)
    && lease.acquiredAt === expected.acquiredAt;
}

function sweepRecord(
  entry: ManagedWorktreeEntry,
  status: WorktreeSweepRecord["status"],
  reason?: string
): WorktreeSweepRecord {
  return Object.freeze({
    id: entry.id,
    path: entry.path,
    repositoryRoot: entry.repositoryRoot,
    status,
    ...(reason === undefined ? {} : { reason })
  });
}

function success<T>(value: T): WorktreeResult<T> {
  return Object.freeze({ ok: true, value });
}

function failure<T = never>(error: unknown): WorktreeResult<T> {
  const accepted = isWorktreeServiceError(error)
    ? error
    : new WorktreeServiceError("INTERNAL", "The worktree operation failed safely.");
  return Object.freeze({ ok: false, error: accepted.toJSON() });
}

function invalidArgument(field: string, message: string): WorktreeServiceError {
  return new WorktreeServiceError("INVALID_ARGUMENT", message, { field });
}

function hasUnsupportedKeys(value: Readonly<Record<string, unknown>>, allowed: readonly string[]): boolean {
  const accepted = new Set(allowed);
  return Object.keys(value).some((key) => !accepted.has(key));
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTerminalError(error: unknown): boolean {
  return isWorktreeServiceError(error)
    && (error.code === "ABORTED" || error.code === "DISPOSED" || error.code === "OPERATION_TIMEOUT");
}

function errorCode(error: unknown): string {
  return isWorktreeServiceError(error) ? error.code : "INTERNAL";
}

async function isEmptySparseSlot(
  entry: ManagedWorktreeEntry, common: string, control: WorktreeOperationControl
): Promise<boolean> {
  if (!entry.source.sparseProfile || await hasGitOperation(entry.path, control)) return false;
  const directory = resolve((await runGit(["rev-parse", "--absolute-git-dir"], entry.path, control)).stdout.trimEnd());
  if (!samePath(dirname(directory), join(common, "worktrees")) || !samePath(await realpath(directory), directory)
    || await pathExists(join(directory, "index")) || await pathExists(join(directory, "index.lock"))) return false;
  const files = await readdir(entry.path, { withFileTypes: true });
  return files.length === 1 && files[0]!.name === ".git" && files[0]!.isFile();
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isMissingPath(error)) return false;
    throw new WorktreeServiceError("PATH_UNSAFE", "A managed path could not be inspected safely.");
  }
}

function isMissingPath(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error
    && (error as { readonly code?: unknown }).code === "ENOENT";
}
