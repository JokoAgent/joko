import { SessionWorktreeState, sparseProfileUnavailable, type Session } from "@joko/contracts";
import type { MobileAutomationWorktreeProof } from "./mobile-automation-authoring";
import type { MobileNewTaskWorktree } from "./new-task-draft-store";
import type { MobileComposerDraft } from "./mobile-composer-document";

export interface MobileCheckoutReservation {
  readonly leaseId: string;
  readonly workspaceId: string;
  readonly sourceCommit: string;
}

export function mobileCheckoutRequiresDirectory(input: MobileComposerDraft, hasModelGroup: boolean): boolean {
  return hasModelGroup || input.mentions.length > 0 || input.text.trimStart().startsWith("/");
}

/** The form and the final preflight use the same rules. Offline drafts keep
 * their original choice until the task computer can verify it. */
export function mobileCheckoutProblem(proof: MobileAutomationWorktreeProof, selection: MobileNewTaskWorktree, requiresDirectory: boolean) {
  if (selection.onDemand && (!proof.onDemandAvailable || requiresDirectory)) return "onDemand";
  if (sparseProfileUnavailable(proof.sparseProfiles, selection.sparseProfile)) return "profile";
  if (proof.eligibility !== "eligible" || selection.sourceRef !== undefined && !proof.sources.some(row => row.ref === selection.sourceRef)) return "source";
  if (selection.refreshRemote && !proof.canRefreshRemote) return "refresh";
  return undefined;
}

function isReservation(value: unknown): value is MobileCheckoutReservation {
  if (!value || typeof value !== "object") return false;
  const { leaseId, workspaceId, sourceCommit } = value as Partial<MobileCheckoutReservation>;
  return [leaseId, workspaceId].every(id => typeof id === "string" && id.trim() && id.trim() === id
    && id.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(id))
    && typeof sourceCommit === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(sourceCommit);
}

export function normalizeMobileReservation(value: unknown): MobileCheckoutReservation {
  if (!isReservation(value) || Object.keys(value).some(key => !["leaseId", "workspaceId", "sourceCommit"].includes(key))) {
    throw new Error("The retained checkout reservation is invalid.");
  }
  return { leaseId: value.leaseId, workspaceId: value.workspaceId, sourceCommit: value.sourceCommit };
}

export function mobileCheckoutReservation(session: Session): MobileCheckoutReservation | undefined {
  const tree = session.worktree;
  if (!tree?.checkoutPending || tree.state !== SessionWorktreeState.ACTIVE || !isReservation(tree)) return;
  return { leaseId: tree.leaseId, workspaceId: tree.workspaceId, sourceCommit: tree.sourceCommit };
}

export function matchesMobileReservation(session: Session, original: MobileCheckoutReservation, pending = true): boolean {
  const tree = session.worktree;
  return !!tree && (!pending || tree.checkoutPending === true && tree.state === SessionWorktreeState.ACTIVE)
    && tree.leaseId === original.leaseId && tree.workspaceId === original.workspaceId && tree.sourceCommit === original.sourceCommit;
}
