export * from "./errors.js";
export { MAX_WORKTREE_NAME_LENGTH, validWorktreeName, matchesWorktreeName } from "./managed-branch.js";
export { cloneProjectRepository, assertEmptyCloneDirectory, ProjectCloneError, type ProjectCloneProgress,
  type ProjectCloneRequest, type ProjectCloneFailure, type ProjectClonePhase } from "./project-clone.js";
export * from "./credential-paths.js";
export type { ProjectSnapshotOperation, ProjectSnapshotPage, ProjectSnapshotItem } from "./project-snapshot.js";
export * from "./service.js";
export * from "./types.js";
export { reviewLocalMerge, type LocalMergePreview } from "./local-merge.js";
export { sameSparseProfile, validSparseSelection } from "./sparse-profiles.js";
export {
  readOriginDefaultBranch,
  readWorktreeBranchStatus,
  syncWorktreeBranch,
  tryFastForwardDefaultBranchAfterMerge,
  type AutoFastForwardResult,
  type WorktreeBranchStatus,
  type WorktreeBranchSyncResult
} from "./branch-sync.js";
export { acquireWorktreeSourceUse, releaseRetiredWorktreeSourceUse, withWorktreeSourceLock, type WorktreeSourceUse, type WorktreeSourceUseReceipt } from "./source-use.js";
export { captureTaskCopyRepository, restoreTaskCopyRepository, TaskCopyRepositoryRootError, type TaskCopyRepository } from "./copy-repository.js";
export * from "./auto-cleanup-policy.js";
export * from "./idle-cleanup.js";
export * from "./workspace-clutter.js";
export * from "./main-checkout.js";
export * from "./checkout-review.js";
export {
  ProvisionalWorktreePool,
  type PooledWorktreeEntry,
  type ProvisionalPoolReleaseOutcome,
  type ProvisionalWorktreePoolOptions
} from "./worktree-pool.js";
