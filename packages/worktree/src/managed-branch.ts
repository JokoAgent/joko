export const MANAGED_BRANCH_PREFIX = "joko/ephemeral";
export const MAX_WORKTREE_NAME_LENGTH = 20;

/** A display hint only. The session hash, unique suffix and checkout path
 * are always assigned by the lease owner. */
export function validWorktreeName(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_WORKTREE_NAME_LENGTH
    && /^[a-z0-9]+(?:-[a-z0-9]+){0,5}$/u.test(value);
}

export function validLeaseBranch(branch: string): boolean {
  const match = /^joko\/ephemeral\/(?:(.{1,20})-)?[a-f0-9]{12}-[a-f0-9]{8}$/u.exec(branch);
  return !!match && (match[1] === undefined || validWorktreeName(match[1]));
}

export function matchesWorktreeName(branch: string, name: string): boolean {
  return validWorktreeName(name) && branch.startsWith(`${MANAGED_BRANCH_PREFIX}/${name}-`)
    && /^[a-f0-9]{12}-[a-f0-9]{8}$/u.test(branch.slice(MANAGED_BRANCH_PREFIX.length + name.length + 2));
}
