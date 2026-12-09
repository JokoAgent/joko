import { realpath } from "node:fs/promises";
import { sep } from "node:path";

import { WorktreeServiceError } from "./errors.js";
import {
  defaultExecGit,
  estimateDirectoryDiskBytes,
  GIT_LISTING_MAX_BUFFER_BYTES,
  isJokoManagedBranch,
  listPorcelainWorktrees,
  mapWithConcurrency,
  normalizeComparablePath,
  resolveMainRepoRoot,
  resolvePhysicalOrMissingPath,
  type DirectoryDiskEstimate,
  type GitExecFn,
  type InspectLiveProtectionFn,
  type IsManagedWorktreePathFn
} from "./idle-cleanup.js";

export type WorkspaceClutterTier = "healthy" | "suggest" | "urgent";

export type WorkspaceClutterCounts =
  | {
      readonly localBranches: number;
      readonly managedBranches: number;
      readonly idleWorktrees: number;
      readonly failedCleanup: number;
    }
  | {
      readonly localBranchCount: number;
      readonly managedBranchCount: number;
      readonly idleWorktreeCount: number;
      readonly failedCleanupCount: number;
    };

export function computeWorkspaceClutterTier(counts: WorkspaceClutterCounts): WorkspaceClutterTier {
  const localBranches = "localBranches" in counts ? counts.localBranches : counts.localBranchCount;
  const managedBranches = "managedBranches" in counts ? counts.managedBranches : counts.managedBranchCount;
  const idleWorktrees = "idleWorktrees" in counts ? counts.idleWorktrees : counts.idleWorktreeCount;
  const failedCleanup = "failedCleanup" in counts ? counts.failedCleanup : counts.failedCleanupCount;

  if (
    localBranches >= 20
    || managedBranches >= 12
    || idleWorktrees >= 5
    || failedCleanup >= 1
  ) {
    return "urgent";
  }

  if (
    localBranches >= 8
    || managedBranches >= 5
    || idleWorktrees >= 2
  ) {
    return "suggest";
  }

  return "healthy";
}

export interface WorkspaceClutterSummary {
  readonly mainRepoRoot: string;
  readonly localBranchCount: number;
  readonly managedBranchCount: number;
  readonly worktreeCount: number;
  readonly idleWorktreeCount: number;
  readonly activeWorktreeCount: number;
  readonly failedCleanupCount: number;
  readonly estimatedIdleBytes: number;
  readonly estimatedIdleApproximate: boolean;
  readonly protectedWorktreePaths: readonly string[];
  readonly tier: WorkspaceClutterTier;
}

export interface ReadWorkspaceClutterOptions {
  readonly isManagedWorktreePath?: IsManagedWorktreePathFn;
  readonly inspectLiveProtection?: InspectLiveProtectionFn;
  readonly activeWorktreePaths?:
    | readonly string[]
    | (() => Promise<readonly string[]> | readonly string[]);
  readonly failedCleanupPaths?:
    | readonly string[]
    | (() => Promise<readonly string[]> | readonly string[]);
  readonly skipDiskEstimate?: boolean;
  readonly estimateDiskBytes?: (wtPath: string) => Promise<DirectoryDiskEstimate | null>;
  readonly execGit?: GitExecFn;
  readonly realpath?: (p: string) => Promise<string>;
  readonly signal?: AbortSignal;
}

const MAX_PROTECTED_PATHS_IN_SUMMARY = 100;
const MAX_IDLE_SIZE_PROBES = 20;
const IDLE_SIZE_PROBE_CONCURRENCY = 4;

async function resolvePathListOption(
  source:
    | readonly string[]
    | (() => Promise<readonly string[]> | readonly string[])
    | undefined
): Promise<readonly string[]> {
  if (source === undefined) {
    return [];
  }
  if (typeof source === "function") {
    return await source();
  }
  return source;
}

export async function readWorkspaceClutterSummary(
  mainRepoRoot: string,
  options?: ReadWorkspaceClutterOptions
): Promise<WorkspaceClutterSummary> {
  const exec = options?.execGit ?? defaultExecGit;
  const realpathFn = options?.realpath ?? realpath;

  const physicalMainRepo = await resolveMainRepoRoot(mainRepoRoot, {
    execGit: exec,
    realpath: realpathFn,
    signal: options?.signal
  });

  if (physicalMainRepo === null) {
    throw new WorktreeServiceError(
      "NOT_GIT_REPOSITORY",
      "Workspace clutter summary requires a non-bare Git repository."
    );
  }

  const [branchesRes, linkedWorktrees, activePathsRaw, failedPathsRaw] = await Promise.all([
    exec(
      physicalMainRepo,
      ["for-each-ref", "--format=%(refname:short)", "refs/heads"],
      {
        readOnly: true,
        timeoutMs: 5_000,
        maxBuffer: GIT_LISTING_MAX_BUFFER_BYTES,
        signal: options?.signal
      }
    ),
    listPorcelainWorktrees(physicalMainRepo, {
      execGit: exec,
      realpath: realpathFn,
      signal: options?.signal
    }),
    resolvePathListOption(options?.activeWorktreePaths),
    resolvePathListOption(options?.failedCleanupPaths)
  ]);

  const branchNames = branchesRes.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const localBranchCount = branchNames.length;
  const managedBranchCount = branchNames.filter(isJokoManagedBranch).length;

  const activeKeys = await mapWithConcurrency(
    [...new Set(activePathsRaw.filter(Boolean))],
    16,
    async (rawPath) => normalizeComparablePath(await resolvePhysicalOrMissingPath(rawPath, realpathFn))
  );

  const activeFlags = await mapWithConcurrency(
    linkedWorktrees,
    8,
    async (wt): Promise<boolean> => {
      const matchedByPath = activeKeys.some(
        (activeKey) => activeKey === wt.comparableKey || activeKey.startsWith(`${wt.comparableKey}${sep}`)
      );
      if (matchedByPath) {
        return true;
      }
      if (options?.inspectLiveProtection !== undefined) {
        try {
          const live = await options.inspectLiveProtection(wt.physicalPath);
          return live.protectedReason === "running-session" || live.protectedReason === "active-session";
        } catch {
          return true;
        }
      }
      return false;
    }
  );

  const protectedWorktreePaths: string[] = [];
  const idleWorktreeDirs: string[] = [];
  let activeWorktreeCount = 0;

  for (let i = 0; i < linkedWorktrees.length; i += 1) {
    const wt = linkedWorktrees[i];
    if (wt === undefined) {
      continue;
    }
    if (activeFlags[i] === true) {
      activeWorktreeCount += 1;
      if (protectedWorktreePaths.length < MAX_PROTECTED_PATHS_IN_SUMMARY) {
        protectedWorktreePaths.push(wt.physicalPath);
      }
    } else if (wt.pathExists && wt.isDirectory && !wt.isSymbolicLink) {
      idleWorktreeDirs.push(wt.physicalPath);
    }
  }

  const worktreeCount = linkedWorktrees.length;
  const idleWorktreeCount = Math.max(0, worktreeCount - activeWorktreeCount);

  let estimatedIdleBytes = 0;
  let estimatedIdleApproximate = idleWorktreeDirs.length > MAX_IDLE_SIZE_PROBES;

  if (!options?.skipDiskEstimate && idleWorktreeDirs.length > 0) {
    const estimateFn = options?.estimateDiskBytes ?? estimateDirectoryDiskBytes;
    const probeSlice = idleWorktreeDirs.slice(0, MAX_IDLE_SIZE_PROBES);
    const estimates = await mapWithConcurrency(
      probeSlice,
      IDLE_SIZE_PROBE_CONCURRENCY,
      async (dirPath) => estimateFn(dirPath).catch(() => null)
    );
    for (const est of estimates) {
      if (est !== null) {
        estimatedIdleBytes += est.bytes;
        if (est.approximate) {
          estimatedIdleApproximate = true;
        }
      }
    }
  }

  const linkedKeySet = new Set(linkedWorktrees.map((wt) => wt.comparableKey));
  const failedKeys = new Set<string>();
  for (const rawFailed of failedPathsRaw) {
    if (!rawFailed) {
      continue;
    }
    const physicalFailed = await resolvePhysicalOrMissingPath(rawFailed, realpathFn);
    const key = normalizeComparablePath(physicalFailed);
    if (
      linkedKeySet.has(key)
      || (options?.isManagedWorktreePath === undefined)
      || options.isManagedWorktreePath(physicalFailed, null)
    ) {
      failedKeys.add(key);
    }
  }
  const failedCleanupCount = failedKeys.size;

  const tier: WorkspaceClutterTier =
    activeWorktreeCount > MAX_PROTECTED_PATHS_IN_SUMMARY
      ? "healthy"
      : computeWorkspaceClutterTier({
          localBranches: localBranchCount,
          managedBranches: managedBranchCount,
          idleWorktrees: idleWorktreeCount,
          failedCleanup: failedCleanupCount
        });

  return Object.freeze({
    mainRepoRoot: physicalMainRepo,
    localBranchCount,
    managedBranchCount,
    worktreeCount,
    idleWorktreeCount,
    activeWorktreeCount,
    failedCleanupCount,
    estimatedIdleBytes,
    estimatedIdleApproximate,
    protectedWorktreePaths: Object.freeze(protectedWorktreePaths),
    tier
  });
}
