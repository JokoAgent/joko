import { createHash } from "node:crypto";
import { access, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";

import { runGit } from "./git.js";
import { copyWorktreeIncludeFiles } from "./include-files.js";
import { DEFAULT_WORKTREE_OPERATION_TIMEOUT_MS, WorktreeOperationControl } from "./operation.js";
import { isWorktreeCleanIgnoringIgnored } from "./repository.js";
import type { EphemeralWorktreeService } from "./service.js";
import type {
  WorktreeAcquireOptions,
  WorktreeAcquireRequest,
  WorktreeAcquisition,
  WorktreeLease,
  WorktreeResult
} from "./types.js";

const DEFAULT_MAX_POOLED_WORKTREES = 5;
const KEEP_SENTINEL_FILE = ".worktree-keep";

export interface ProvisionalWorktreePoolOptions {
  readonly service: EphemeralWorktreeService;
  readonly currentOwnerId?: () => string | undefined;
  readonly isSessionLive?: (sessionId: string, lease: WorktreeLease) => boolean | Promise<boolean>;
  readonly maxPooled?: number;
  readonly operationTimeoutMs?: number;
  readonly now?: () => number;
}

export interface PooledWorktreeEntry {
  readonly ownerId: string;
  readonly repositoryKey: string;
  readonly lease: WorktreeLease;
  readonly parkedAt: number;
}

export type ProvisionalPoolReleaseOutcome =
  | { readonly status: "pooled"; readonly entry: PooledWorktreeEntry }
  | { readonly status: "discarded"; readonly branchDeleted: boolean }
  | { readonly status: "preserved"; readonly reason: "dirty" | "keep_sentinel" | "live_session" | "owner_changed" | "inflight" | "missing" };

async function exists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function canonicalRepoKey(repositoryRoot: string, ownerId: string): Promise<string> {
  let canonical = resolve(repositoryRoot);
  try {
    canonical = await realpath(canonical);
  } catch {
    // Fall back to normalized path if root was already removed.
  }
  return JSON.stringify([ownerId, canonical]);
}

function cancellationKey(ownerId: string, sessionId: string): string {
  return createHash("sha256").update(JSON.stringify([ownerId, sessionId])).digest("hex");
}

/**
 * Owner-scoped bounded pool of clean unused provisional Git worktrees.
 * Never reuses dirty checkouts, `.worktree-keep` checkouts, or live-referenced leases,
 * and supports deterministic discard/cancellation sealing to reclaim disk & temporary branches.
 */
export class ProvisionalWorktreePool {
  readonly #service: EphemeralWorktreeService;
  readonly #currentOwnerId: () => string | undefined;
  readonly #isSessionLive: (sessionId: string, lease: WorktreeLease) => boolean | Promise<boolean>;
  readonly #maxPooled: number;
  readonly #operationTimeoutMs: number;
  readonly #now: () => number;
  readonly #poolByRepo = new Map<string, PooledWorktreeEntry>();
  readonly #inflightRepos = new Set<string>();
  readonly #cancelled = new Set<string>();

  constructor(options: ProvisionalWorktreePoolOptions) {
    this.#service = options.service;
    this.#currentOwnerId = options.currentOwnerId ?? (() => "local");
    this.#isSessionLive = options.isSessionLive ?? (() => false);
    this.#maxPooled = Math.max(1, Math.min(32, Math.floor(options.maxPooled ?? DEFAULT_MAX_POOLED_WORKTREES)));
    this.#operationTimeoutMs = options.operationTimeoutMs ?? DEFAULT_WORKTREE_OPERATION_TIMEOUT_MS;
    this.#now = options.now ?? Date.now;
  }

  /** Seal a provisional session against late creation once the user cancels or discards its draft. */
  sealCancellation(sessionId: string, ownerId = this.#currentOwnerId() ?? "local"): void {
    this.#cancelled.add(cancellationKey(ownerId, sessionId));
  }

  isCancelled(sessionId: string, ownerId = this.#currentOwnerId() ?? "local"): boolean {
    return this.#cancelled.has(cancellationKey(ownerId, sessionId));
  }

  listPooled(): readonly PooledWorktreeEntry[] {
    return [...this.#poolByRepo.values()];
  }

  /**
   * Acquire an isolated worktree for a provisional or real session, reusing a clean pooled
   * checkout for the same owner & repository when available and safe, or creating fresh.
   */
  async acquire(
    request: WorktreeAcquireRequest,
    options?: WorktreeAcquireOptions
  ): Promise<WorktreeResult<WorktreeAcquisition> & { readonly reusedFromPool?: boolean }> {
    const ownerId = this.#currentOwnerId();
    if (!ownerId || this.isCancelled(request.sessionId, ownerId)) {
      return {
        ok: false,
        error: {
          code: "ABORTED",
          message: "Provisional worktree creation was cancelled; start a new draft."
        }
      };
    }

    const repoKey = await canonicalRepoKey(request.cwd, ownerId);
    this.#inflightRepos.add(repoKey);
    try {
      const candidate = this.#poolByRepo.get(repoKey);
      if (candidate !== undefined && candidate.ownerId === ownerId) {
        this.#poolByRepo.delete(repoKey);
        const reused = await this.#tryReuseEntry(candidate, request, options);
        if (reused !== undefined) {
          return { ...reused, reusedFromPool: true };
        }
        // Clean up unusable entry before falling back to fresh creation.
        await this.#releaseLease(candidate.lease).catch(() => undefined);
      }

      if (this.#currentOwnerId() !== ownerId || this.isCancelled(request.sessionId, ownerId)) {
        return {
          ok: false,
          error: {
            code: "ABORTED",
            message: "Provisional worktree owner changed or was cancelled."
          }
        };
      }

      return await this.#service.acquire(request, options);
    } finally {
      this.#inflightRepos.delete(repoKey);
    }
  }

  /**
   * Release a discarded provisional worktree. When `parkForReuse` is true and the checkout is clean,
   * unkept, and unreferenced, parks it for instant reuse on the next draft in the same repo;
   * otherwise deletes the worktree directory and temporary branch immediately.
   */
  async releaseProvisional(
    lease: WorktreeLease,
    options: { readonly parkForReuse?: boolean } = {}
  ): Promise<ProvisionalPoolReleaseOutcome> {
    const ownerId = this.#currentOwnerId();
    if (!ownerId) {
      return { status: "preserved", reason: "owner_changed" };
    }
    this.sealCancellation(lease.sessionId, ownerId);

    if (await this.#isSessionLive(lease.sessionId, lease)) {
      return { status: "preserved", reason: "live_session" };
    }

    const pathExists = await exists(lease.path);
    if (!pathExists) {
      const released = await this.#releaseLease(lease);
      return released
        ? { status: "discarded", branchDeleted: true }
        : { status: "preserved", reason: "missing" };
    }

    if (await exists(join(lease.path, KEEP_SENTINEL_FILE))) {
      return { status: "preserved", reason: "keep_sentinel" };
    }

    const control = new WorktreeOperationControl(undefined, this.#operationTimeoutMs, this.#now);
    const clean = await isWorktreeCleanIgnoringIgnored(lease.path, control).catch(() => false);
    if (!clean) {
      return { status: "preserved", reason: "dirty" };
    }

    const repoKey = await canonicalRepoKey(lease.repositoryRoot, ownerId);
    if (options.parkForReuse === true && !this.#inflightRepos.has(repoKey)) {
      const existing = this.#poolByRepo.get(repoKey);
      if (existing !== undefined && existing.lease.sessionId !== lease.sessionId) {
        this.#poolByRepo.delete(repoKey);
        await this.#releaseLease(existing.lease).catch(() => undefined);
      }
      if (this.#currentOwnerId() !== ownerId) {
        return { status: "preserved", reason: "owner_changed" };
      }
      const entry: PooledWorktreeEntry = {
        ownerId,
        repositoryKey: repoKey,
        lease,
        parkedAt: this.#now()
      };
      this.#poolByRepo.set(repoKey, entry);
      await this.#evictOverLimit(repoKey);
      return { status: "pooled", entry };
    }

    const released = await this.#releaseLease(lease);
    return released
      ? { status: "discarded", branchDeleted: true }
      : { status: "preserved", reason: "dirty" };
  }

  /** Immediately remove any pooled worktree for a repository (directory + temporary branch). */
  async drainRepository(repositoryRoot: string): Promise<boolean> {
    const ownerId = this.#currentOwnerId();
    if (!ownerId) return false;
    const repoKey = await canonicalRepoKey(repositoryRoot, ownerId);
    const entry = this.#poolByRepo.get(repoKey);
    if (entry === undefined) return false;
    this.#poolByRepo.delete(repoKey);
    return this.#releaseLease(entry.lease);
  }

  /** Immediately remove all pooled worktrees and clear state. */
  async drainAll(): Promise<void> {
    const entries = [...this.#poolByRepo.values()];
    this.#poolByRepo.clear();
    for (const entry of entries) {
      await this.#releaseLease(entry.lease).catch(() => undefined);
    }
  }

  async #tryReuseEntry(
    entry: PooledWorktreeEntry,
    request: WorktreeAcquireRequest,
    options?: WorktreeAcquireOptions
  ): Promise<WorktreeResult<WorktreeAcquisition> | undefined> {
    if (await this.#isSessionLive(entry.lease.sessionId, entry.lease)) return undefined;
    if (!(await exists(entry.lease.path)) || (await exists(join(entry.lease.path, KEEP_SENTINEL_FILE)))) {
      return undefined;
    }

    const control = new WorktreeOperationControl(options, this.#operationTimeoutMs, this.#now);
    const clean = await isWorktreeCleanIgnoringIgnored(entry.lease.path, control).catch(() => false);
    if (!clean) return undefined;

    const resolvedSource = await this.#service.resolveSource(
      {
        cwd: entry.lease.repositoryRoot,
        ...(request.sourceRef === undefined ? {} : { sourceRef: request.sourceRef }),
        ...(request.refreshRemote === undefined ? {} : { refreshRemote: request.refreshRemote })
      },
      options
    );
    if (!resolvedSource.ok) return undefined;

    // Reset the pooled checkout cleanly onto the target commit, clean ignored build detritus,
    // and refresh `.worktreeinclude` before delegating ownership.
    const previousBranch = entry.lease.branch;
    const targetCommit = resolvedSource.value.commit;
    try {
      await runGit(["checkout", "--detach", targetCommit], entry.lease.path, control);
      await runGit(["reset", "--hard", targetCommit], entry.lease.path, control);
      await runGit(["clean", "-fdx"], entry.lease.path, control);
      await copyWorktreeIncludeFiles(entry.lease.repositoryRoot, entry.lease.path, control).catch(() => undefined);
      // Release the old pooled lease record and re-acquire cleanly under the new sessionId.
      // Releasing removes the old branch reference cleanly without leaving orphaned refs.
      await runGit(["branch", "-D", previousBranch], entry.lease.repositoryRoot, control).catch(() => undefined);
      await this.#releaseLease(entry.lease);
      return await this.#service.acquire(request, options);
    } catch {
      return undefined;
    }
  }

  async #releaseLease(lease: WorktreeLease): Promise<boolean> {
    const result = await this.#service.releaseExact({
      sessionId: lease.sessionId,
      leaseId: lease.id,
      path: lease.path,
      repositoryRoot: lease.repositoryRoot,
      branch: lease.branch,
      source: lease.source,
      acquiredAt: lease.acquiredAt
    }, { deleteUnmodifiedBranch: true });
    return result.ok && (result.value.status === "destroyed" || result.value.status === "not_found");
  }

  async #evictOverLimit(keepKey: string): Promise<void> {
    while (this.#poolByRepo.size > this.#maxPooled) {
      const oldest = [...this.#poolByRepo.values()]
        .filter(entry => entry.repositoryKey !== keepKey)
        .sort((left, right) => left.parkedAt - right.parkedAt)[0];
      if (oldest === undefined) break;
      this.#poolByRepo.delete(oldest.repositoryKey);
      await this.#releaseLease(oldest.lease).catch(() => undefined);
    }
  }
}
