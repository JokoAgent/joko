import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import { promisify } from "node:util";

import type { CodeHostPullRequestReference, CodeHostPullRequestState } from "@joko/code-host";
import type { OperationalStore, StoredSession } from "@joko/store";
import {
  normalizeComparablePath,
  tryFastForwardDefaultBranchAfterMerge,
  type AutoFastForwardResult
} from "@joko/worktree";

import {
  readSessionCodeHostReferences,
  readSessionPullRequestAssociations
} from "./session-code-host-context.js";

const execFileAsync = promisify(execFile);

const DEFAULT_COOLDOWN_MS = 10_000;
const DEFAULT_MAX_TRACKED_KEYS = 2_000;
const GIT_COMMON_DIR_TIMEOUT_MS = 3_000;

export interface PrMergedAutoSyncEvent {
  readonly referenceKey: string;
  readonly repo: string;
  readonly result: AutoFastForwardResult;
}

export interface PrMergedAutoSyncDeps {
  readonly findLocalBaseReposForPr: (referenceKey: string) => Promise<readonly string[]>;
  readonly fastForwardDefaultBranch: (repoPath: string) => Promise<AutoFastForwardResult>;
  readonly now?: () => number;
  readonly cooldownMs?: number;
  readonly maxTrackedKeys?: number;
  readonly onEvent?: (event: PrMergedAutoSyncEvent) => void;
}

export interface PullRequestStateObservation {
  readonly reference: Pick<CodeHostPullRequestReference, "key">;
  readonly previousState?: CodeHostPullRequestState;
  readonly state: CodeHostPullRequestState;
}

/**
 * Listens for associated pull/merge request state observations and triggers a
 * non-destructive default-branch fast-forward on clean local base repositories
 * ONLY when a PR transitions from a non-merged state into `merged`.
 */
export class PrMergedAutoSync {
  readonly #lastState = new Map<string, CodeHostPullRequestState>();
  readonly #inflight = new Set<string>();
  readonly #lastSyncedAt = new Map<string, number>();
  readonly #activeTasks = new Set<Promise<void>>();
  readonly #now: () => number;
  readonly #cooldownMs: number;
  readonly #maxTrackedKeys: number;

  constructor(private readonly deps: PrMergedAutoSyncDeps) {
    this.#now = deps.now ?? Date.now;
    this.#cooldownMs = deps.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.#maxTrackedKeys = deps.maxTrackedKeys ?? DEFAULT_MAX_TRACKED_KEYS;
  }

  /** Record a known durable state without triggering a sync if unseen. */
  seed(referenceKey: string, state: CodeHostPullRequestState): void {
    if (this.#lastState.has(referenceKey)) return;
    this.#remember(referenceKey, state);
  }

  /** Observe the latest PR/MR state. Triggers auto-sync only on non-merged -> merged. */
  observe(
    referenceKey: string,
    state: CodeHostPullRequestState,
    previousState?: CodeHostPullRequestState
  ): void {
    if (!this.#lastState.has(referenceKey) && previousState !== undefined) {
      this.#remember(referenceKey, previousState);
    }
    const prev = this.#lastState.get(referenceKey);
    this.#remember(referenceKey, state);
    if (prev !== undefined && prev !== "merged" && state === "merged") {
      const task = this.#syncPr(referenceKey)
        .catch(() => undefined)
        .finally(() => {
          this.#activeTasks.delete(task);
        });
      this.#activeTasks.add(task);
    }
  }

  observePullRequest(observation: PullRequestStateObservation): void {
    this.observe(observation.reference.key, observation.state, observation.previousState);
  }

  reset(): void {
    this.#lastState.clear();
    this.#lastSyncedAt.clear();
  }

  async whenIdle(): Promise<void> {
    while (this.#activeTasks.size > 0) {
      await Promise.all([...this.#activeTasks]);
    }
  }

  #remember(referenceKey: string, state: CodeHostPullRequestState): void {
    if (this.#lastState.has(referenceKey)) {
      this.#lastState.delete(referenceKey);
    }
    this.#lastState.set(referenceKey, state);
    while (this.#lastState.size > this.#maxTrackedKeys) {
      const oldest = this.#lastState.keys().next().value;
      if (oldest === undefined) break;
      this.#lastState.delete(oldest);
    }
  }

  async #syncPr(referenceKey: string): Promise<void> {
    const repos = await this.deps.findLocalBaseReposForPr(referenceKey);
    for (const repo of repos) {
      const key = normalizeComparablePath(repo);
      if (this.#inflight.has(key)) continue;
      const last = this.#lastSyncedAt.get(key) ?? 0;
      if (this.#now() - last < this.#cooldownMs) continue;
      this.#inflight.add(key);
      try {
        const result = await this.deps.fastForwardDefaultBranch(repo);
        this.#lastSyncedAt.set(key, this.#now());
        this.deps.onEvent?.({ referenceKey, repo, result });
      } catch {
        this.#lastSyncedAt.set(key, this.#now());
        this.deps.onEvent?.({ referenceKey, repo, result: { status: "skipped", reason: "error" } });
      } finally {
        this.#inflight.delete(key);
      }
    }
  }
}

export interface StorePrMergedAutoSyncOptions {
  readonly store: OperationalStore;
  readonly isSessionActive?: (sessionId: string) => boolean;
  readonly fastForwardDefaultBranch?: (
    repoPath: string,
    hasRunningTaskInCheckout: (checkoutPath: string) => Promise<boolean>
  ) => Promise<AutoFastForwardResult>;
  readonly now?: () => number;
  readonly cooldownMs?: number;
  readonly onEvent?: (event: PrMergedAutoSyncEvent) => void;
}

export function createStorePrMergedAutoSync(options: StorePrMergedAutoSyncOptions): PrMergedAutoSync {
  const { store } = options;
  const hasRunningTaskInCheckout = async (checkoutPath: string): Promise<boolean> => {
    const checkout = await comparableRealPath(checkoutPath);
    if (!checkout) return false;
    const prefix = checkout.endsWith(sep) ? checkout : `${checkout}${sep}`;
    let sessions: readonly StoredSession[];
    try {
      sessions = store.listSessions();
    } catch {
      return false;
    }
    for (const session of sessions) {
      const descriptor = session.descriptor;
      if (descriptor.deletedAt !== undefined || descriptor.archived) continue;
      if (descriptor.remoteWorkspace !== undefined || descriptor.worktree?.remote !== undefined) continue;
      const running = options.isSessionActive?.(descriptor.id) === true
        || safeHasActiveBackgroundWork(store, descriptor.id);
      if (!running) continue;
      const workingDir = resolveLocalSessionWorkingDir(store, descriptor);
      if (!workingDir) continue;
      const normalized = await comparableRealPath(workingDir);
      if (normalized && (normalized === checkout || normalized.startsWith(prefix))) {
        return true;
      }
    }
    return false;
  };

  const fastForward = options.fastForwardDefaultBranch
    ?? ((repoPath: string, busyCheck: (checkoutPath: string) => Promise<boolean>) =>
      tryFastForwardDefaultBranchAfterMerge(repoPath, { hasRunningTaskInCheckout: busyCheck }));

  return new PrMergedAutoSync({
    findLocalBaseReposForPr: (referenceKey) => findLocalBaseReposForPr(store, referenceKey),
    fastForwardDefaultBranch: (repoPath) => fastForward(repoPath, hasRunningTaskInCheckout),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.cooldownMs === undefined ? {} : { cooldownMs: options.cooldownMs }),
    ...(options.onEvent === undefined ? {} : { onEvent: options.onEvent })
  });
}

export async function findLocalBaseReposForPr(
  store: OperationalStore,
  referenceKey: string
): Promise<readonly string[]> {
  let sessions: readonly StoredSession[];
  try {
    sessions = store.listSessions({ includeArchived: true });
  } catch {
    return [];
  }
  const reposByKey = new Map<string, string>();
  for (const session of sessions) {
    const descriptor = session.descriptor;
    if (descriptor.deletedAt !== undefined) continue;
    if (descriptor.remoteWorkspace !== undefined) continue;
    if (!sessionReferencesPullRequest(store, session, referenceKey)) continue;
    let target;
    try {
      target = store.getTarget(descriptor.targetId).descriptor;
    } catch {
      continue;
    }
    if (!target.trusted || target.remoteWorkspace !== undefined) continue;
    if (
      descriptor.worktree !== undefined
      && descriptor.worktree.remote === undefined
      && isAbsolute(descriptor.worktree.repositoryRoot)
    ) {
      await addExistingRepo(reposByKey, descriptor.worktree.repositoryRoot);
      continue;
    }
    const candidateDir = descriptor.worktree?.remote === undefined
      ? (descriptor.worktree?.path ?? target.workspaceRoot)
      : undefined;
    if (!candidateDir || !isAbsolute(candidateDir)) continue;
    if (!(await isExistingDirectory(candidateDir))) continue;
    const baseRepo = await resolveGitBaseRepo(candidateDir);
    if (baseRepo) {
      await addExistingRepo(reposByKey, baseRepo);
    }
  }
  return [...reposByKey.values()];
}

function sessionReferencesPullRequest(
  store: OperationalStore,
  session: StoredSession,
  referenceKey: string
): boolean {
  if (readSessionCodeHostReferences(store, session.descriptor.id).some(entry => entry.reference.key === referenceKey)) {
    return true;
  }
  try {
    return readSessionPullRequestAssociations(store, session).active.some(reference => reference.key === referenceKey);
  } catch {
    return false;
  }
}

function safeHasActiveBackgroundWork(store: OperationalStore, sessionId: string): boolean {
  try {
    return store.hasActiveSessionBackgroundTasks(sessionId)
      || store.listActiveSessionBackgroundTaskEvents(sessionId).length > 0;
  } catch {
    return false;
  }
}

function resolveLocalSessionWorkingDir(
  store: OperationalStore,
  descriptor: StoredSession["descriptor"]
): string | undefined {
  if (descriptor.worktree !== undefined && descriptor.worktree.remote === undefined && descriptor.worktree.state === "active") {
    return isAbsolute(descriptor.worktree.path) ? descriptor.worktree.path : undefined;
  }
  try {
    const target = store.getTarget(descriptor.targetId).descriptor;
    if (target.remoteWorkspace !== undefined || !isAbsolute(target.workspaceRoot)) return undefined;
    return target.workspaceRoot;
  } catch {
    return undefined;
  }
}

async function isExistingDirectory(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isDirectory();
  } catch {
    return false;
  }
}

async function addExistingRepo(repos: Map<string, string>, repoPath: string): Promise<void> {
  if (!(await isExistingDirectory(repoPath))) return;
  const key = await comparableRealPath(repoPath);
  if (key && !repos.has(key)) {
    repos.set(key, repoPath);
  }
}

async function comparableRealPath(targetPath: string): Promise<string | undefined> {
  try {
    const resolved = await realpath(targetPath).catch(() => resolve(targetPath));
    return normalizeComparablePath(resolved);
  } catch {
    return undefined;
  }
}

async function resolveGitBaseRepo(workingDir: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-c", "core.fsmonitor=false", "rev-parse", "--path-format=absolute", "--git-common-dir"],
      {
        cwd: workingDir,
        timeout: GIT_COMMON_DIR_TIMEOUT_MS,
        windowsHide: true,
        env: {
          ...process.env,
          LC_ALL: "C",
          GIT_TERMINAL_PROMPT: "0",
          GCM_INTERACTIVE: "Never",
          GIT_OPTIONAL_LOCKS: "0"
        }
      }
    );
    const commonDir = stdout.trim();
    if (!commonDir) return undefined;
    const candidate = basename(commonDir) === ".git" ? dirname(commonDir) : workingDir;
    return isAbsolute(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}
