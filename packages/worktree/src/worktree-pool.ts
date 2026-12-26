import { createHash } from "node:crypto";
import { access, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";

import { WorktreeServiceError } from "./errors.js";
import { DEFAULT_WORKTREE_OPERATION_TIMEOUT_MS } from "./operation.js";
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
  readonly assertUnused?: (lease: WorktreeLease) => void;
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
  readonly #assertUnused: ProvisionalWorktreePoolOptions["assertUnused"];
  readonly #maxPooled: number;
  readonly #operationTimeoutMs: number;
  readonly #now: () => number;
  readonly #poolByRepo = new Map<string, PooledWorktreeEntry>();
  readonly #inflightRepos = new Set<string>();
  readonly #cancelled = new Set<string>();

  constructor(options: ProvisionalWorktreePoolOptions) {
    this.#service = options.service;
    this.#assertUnused = options.assertUnused;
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

  /** Recover parked leases for this data owner, never revive prior Session IDs. */
  async recover(): Promise<void> {
    const ownerId = this.#currentOwnerId();
    if (!ownerId) return;
    for (const lease of this.#service.pooledLeases(ownerHash(ownerId))) {
      if (this.#currentOwnerId() !== ownerId) return;
      this.sealCancellation(lease.sessionId, ownerId);
      const repositoryKey = await canonicalRepoKey(lease.repositoryRoot, ownerId);
      if (await this.#isSessionLive(lease.sessionId, lease) || this.#currentOwnerId() !== ownerId) continue;
      const previous = this.#poolByRepo.get(repositoryKey);
      if (previous && previous.lease.id !== lease.id) await this.#releaseLease(previous);
      this.#poolByRepo.set(repositoryKey, { repositoryKey, ownerId, lease, parkedAt: lease.acquiredAt });
      await this.#evictOverLimit(repositoryKey);
    }
  }

  async acquire(
    request: WorktreeAcquireRequest,
    options?: WorktreeAcquireOptions
  ): Promise<WorktreeResult<WorktreeAcquisition> & { readonly reusedFromPool?: boolean }> {
    const ownerId = this.#currentOwnerId();
    const cancelled = () => this.#currentOwnerId() !== ownerId || !ownerId || this.isCancelled(request.sessionId, ownerId);
    if (!ownerId || cancelled()) return aborted();
    const guarded = { ...options, assertCurrent: () => {
      options?.assertCurrent?.();
      if (cancelled()) throw new WorktreeServiceError("ABORTED", "The worktree request was retired.");
    } };
    if (request.onDemand || !this.#poolByRepo.size) return this.#service.acquire(request, guarded);
    let key = await canonicalRepoKey(request.cwd, ownerId);
    if (!this.#poolByRepo.has(key)) {
      // Project targets can point at a subdirectory or a nested Git repository.
      const detection = await this.#service.detectCwd(request.cwd, guarded);
      if (!detection.ok) return detection;
      key = await canonicalRepoKey(detection.value.repositoryRoot, ownerId);
    }
    const candidate = this.#poolByRepo.get(key);
    if (!candidate || this.#inflightRepos.has(key)) return this.#service.acquire(request, guarded);
    this.#inflightRepos.add(key);
    try {
      if (await this.#isSessionLive(candidate.lease.sessionId, candidate.lease)) {
        this.#poolByRepo.delete(key);
        return this.#service.acquire(request, guarded);
      }
      const result = await this.#service.acquire(request, guarded, {
        lease: candidate.lease, owner: ownerHash(ownerId), assertUnused: () => this.#assertUnused?.(candidate.lease)
      });
      if (result.ok) {
        if (result.value.lease.path !== candidate.lease.path) return result;
        this.#poolByRepo.delete(key);
        return { ...result, reusedFromPool: true };
      }
      if (cancelled() || options?.signal?.aborted || result.error.code === "ABORTED") return result;
      // Preserve a changed checkout under its old durable owner. A failed
      // validation is never permission to clean files, drop a branch or reset.
      this.#poolByRepo.delete(key);
      return this.#service.acquire(request, guarded);
    } finally { this.#inflightRepos.delete(key); }
  }

  async releaseProvisional(
    lease: WorktreeLease,
    options: { readonly parkForReuse?: boolean; readonly assertCurrent?: () => void } = {}
  ): Promise<ProvisionalPoolReleaseOutcome> {
    const ownerId = this.#currentOwnerId();
    if (!ownerId) return { status: "preserved", reason: "owner_changed" };
    this.sealCancellation(lease.sessionId, ownerId);
    if (await this.#isSessionLive(lease.sessionId, lease)) return { status: "preserved", reason: "live_session" };
    if (!await exists(lease.path)) return { status: "preserved", reason: "missing" };
    if (await exists(join(lease.path, KEEP_SENTINEL_FILE))) return { status: "preserved", reason: "keep_sentinel" };
    const repositoryKey = await canonicalRepoKey(lease.repositoryRoot, ownerId);
    if (this.#inflightRepos.has(repositoryKey)) return { status: "preserved", reason: "inflight" };
    this.#inflightRepos.add(repositoryKey);
    try {
      const current = this.#poolByRepo.get(repositoryKey);
      if (current?.lease.id === lease.id && options.parkForReuse) return { status: "pooled", entry: current };
      if (this.#currentOwnerId() !== ownerId) return { status: "preserved", reason: "owner_changed" };
      const entry = { ownerId, repositoryKey, lease, parkedAt: this.#now() };
      if (current?.lease.id !== lease.id) {
        const parked = await this.#service.parkLease(lease, ownerHash(ownerId), {
          timeoutMs: this.#operationTimeoutMs,
          assertCurrent: () => {
            if (this.#currentOwnerId() !== ownerId) throw new WorktreeServiceError("ABORTED", "Worktree owner changed.");
          }
        }, () => {
          options.assertCurrent?.();
          this.#assertUnused?.(lease);
        });
        if (!parked.ok) return { status: "preserved", reason: "dirty" };
      }
      if (options.parkForReuse) {
        if (current && current.lease.id !== lease.id) await this.#releaseLease(current);
        if (this.#currentOwnerId() !== ownerId) return { status: "preserved", reason: "owner_changed" };
        this.#poolByRepo.set(repositoryKey, entry);
        await this.#evictOverLimit(repositoryKey);
        return { status: "pooled", entry };
      }
      if (current?.lease.id === lease.id) this.#poolByRepo.delete(repositoryKey);
      return await this.#releaseLease(entry)
        ? { status: "discarded", branchDeleted: true }
        : { status: "preserved", reason: "dirty" };
    } finally { this.#inflightRepos.delete(repositoryKey); }
  }

  async drainRepository(repositoryRoot: string): Promise<boolean> {
    const ownerId = this.#currentOwnerId();
    if (!ownerId) return false;
    const key = await canonicalRepoKey(repositoryRoot, ownerId);
    const entry = this.#poolByRepo.get(key);
    if (!entry || this.#inflightRepos.has(key)) return false;
    this.#poolByRepo.delete(key);
    return this.#releaseLease(entry);
  }

  async drainAll(): Promise<void> {
    for (const entry of this.listPooled()) {
      if (entry.ownerId === this.#currentOwnerId()) await this.drainRepository(entry.lease.repositoryRoot);
    }
  }

  #guard(entry: PooledWorktreeEntry) {
    return { timeoutMs: this.#operationTimeoutMs, assertCurrent: () => {
      if (this.#currentOwnerId() !== entry.ownerId) throw new WorktreeServiceError("ABORTED", "Worktree owner changed.");
      this.#assertUnused?.(entry.lease);
    } };
  }

  async #releaseLease(entry: PooledWorktreeEntry): Promise<boolean> {
    const { lease } = entry;
    if (await this.#isSessionLive(lease.sessionId, lease)) return false;
    const { id, ...original } = lease;
    const result = await this.#service.releaseExact({ ...original, leaseId: id },
      { ...this.#guard(entry), deleteUnmodifiedBranch: true }, ownerHash(entry.ownerId));
    return result.ok && result.value.status === "destroyed" && !result.value.branchPreserved;
  }

  async #evictOverLimit(keepKey: string): Promise<void> {
    while (this.#poolByRepo.size > this.#maxPooled) {
      const oldest = [...this.#poolByRepo.values()]
        .filter(entry => entry.repositoryKey !== keepKey && entry.ownerId === this.#currentOwnerId()
          && !this.#inflightRepos.has(entry.repositoryKey))
        .sort((left, right) => left.parkedAt - right.parkedAt)[0];
      if (!oldest) return;
      this.#poolByRepo.delete(oldest.repositoryKey);
      await this.#releaseLease(oldest);
    }
  }
}

function ownerHash(ownerId: string): string {
  return createHash("sha256").update(ownerId).digest("hex");
}

function aborted(): WorktreeResult<never> {
  return { ok: false, error: { code: "ABORTED", message: "The worktree owner or draft was retired." } };
}
