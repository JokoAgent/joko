export const WORKTREE_IDLE_DAYS_OPTIONS = [7, 14, 30] as const;

export type WorktreeIdleDaysOption = (typeof WORKTREE_IDLE_DAYS_OPTIONS)[number];

export interface WorktreeAutoCleanupPolicy {
  readonly enabled: boolean;
  readonly idleDays: WorktreeIdleDaysOption;
  readonly deleteMergedBranches: boolean;
  readonly customized: boolean;
}

export interface WorktreeAutoCleanupPolicyPatch {
  readonly enabled?: boolean;
  readonly idleDays?: number;
  readonly deleteMergedBranches?: boolean;
  readonly customized?: boolean;
}

export const DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY: WorktreeAutoCleanupPolicy = Object.freeze({
  enabled: false,
  idleDays: 14,
  deleteMergedBranches: true,
  customized: false
});

export function isValidWorktreeIdleDays(value: unknown): value is WorktreeIdleDaysOption {
  return value === 7 || value === 14 || value === 30;
}

export function normalizeWorktreeAutoCleanupPolicy(raw: unknown): WorktreeAutoCleanupPolicy {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY;
  }
  const record = raw as Readonly<Record<string, unknown>>;
  const hasEnabled = typeof record["enabled"] === "boolean";
  const hasValidIdleDays = isValidWorktreeIdleDays(record["idleDays"]);
  const hasDeleteMerged = typeof record["deleteMergedBranches"] === "boolean";

  const enabled = hasEnabled
    ? (record["enabled"] as boolean)
    : DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY.enabled;
  const idleDays: WorktreeIdleDaysOption = hasValidIdleDays
    ? (record["idleDays"] as WorktreeIdleDaysOption)
    : DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY.idleDays;
  const deleteMergedBranches = hasDeleteMerged
    ? (record["deleteMergedBranches"] as boolean)
    : DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY.deleteMergedBranches;
  const customized = typeof record["customized"] === "boolean"
    ? (record["customized"] as boolean)
    : (hasEnabled || hasValidIdleDays || hasDeleteMerged);

  return Object.freeze({
    enabled,
    idleDays,
    deleteMergedBranches,
    customized
  });
}

export function applyWorktreeAutoCleanupPolicyPatch(
  current: WorktreeAutoCleanupPolicy,
  patch: WorktreeAutoCleanupPolicyPatch
): WorktreeAutoCleanupPolicy {
  return Object.freeze({
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : current.enabled,
    idleDays: isValidWorktreeIdleDays(patch.idleDays) ? patch.idleDays : current.idleDays,
    deleteMergedBranches: typeof patch.deleteMergedBranches === "boolean"
      ? patch.deleteMergedBranches
      : current.deleteMergedBranches,
    customized: typeof patch.customized === "boolean" ? patch.customized : true
  });
}

export function shouldTriggerAutoCleanupAfterPolicyChange(
  previous: WorktreeAutoCleanupPolicy,
  next: WorktreeAutoCleanupPolicy
): boolean {
  if (!next.enabled) {
    return false;
  }
  return (
    !previous.enabled
    || next.idleDays < previous.idleDays
    || (!previous.deleteMergedBranches && next.deleteMergedBranches)
  );
}
