import type { TaskControlPeerCreated, TaskControlPeerNewTask } from "@joko/contracts";
import type { SessionWorktreeBinding } from "@joko/core";
import { OperationPreviouslyFailedError } from "@joko/store";
import { SessionHelperError } from "./session-helper-error.js";

const safeRef = (ref: string) => !!ref && ref.length <= 1_024 && ref === ref.trim() && !ref.startsWith("-") && !/[\p{C}]/u.test(ref);

export function handoffBase(value: unknown, useWorktree: boolean) {
  if (value === undefined) return;
  if (!useWorktree || typeof value !== "string" || !safeRef(value.trim())) {
    throw new SessionHelperError("INVALID_ARGS", "Use base_ref only with use_worktree and a branch or commit.");
  }
  return value.trim();
}

export function validHandoffBase(task: TaskControlPeerNewTask) {
  const choice = task.worktreeSource;
  return choice.case === undefined || task.useWorktree && (choice.case === "baseRef" ? safeRef(choice.value) : choice.value);
}

export function validHandoffReceipt(task: TaskControlPeerNewTask, created: TaskControlPeerCreated) {
  const source = task.worktreeSource;
  const { worktreeBaseRef: ref, worktreeBaseFetched: fetched } = created;
  if (!source.case) return ref === undefined && fetched === undefined;
  if (!ref || !safeRef(ref)) return false;
  // Only an implicit preference can retain a local branch while reporting
  // whether its upstream was refreshed. Explicit local bases never fetch.
  if (source.case === "preferredBase" && ref.startsWith("refs/heads/")) return true;
  if (ref.startsWith("refs/remotes/") !== (fetched !== undefined)) return false;
  return source.case === "preferredBase" || [source.value, "refs/heads/" + source.value, "refs/remotes/" + source.value].includes(ref);
}

export function baseResult(binding: SessionWorktreeBinding) {
  return { worktreeBaseRef: binding.sourceRef,
    ...(binding.sourceRemote !== undefined && { worktreeBaseFetched: binding.sourceRefreshed }) };
}

export function handoffBaseReceipt({ worktreeBaseRef, worktreeBaseFetched }: {
  worktreeBaseRef?: string | undefined; worktreeBaseFetched?: boolean | undefined;
}) {
  if (!worktreeBaseRef) return {};
  return { worktree_base_ref: worktreeBaseRef, ...(worktreeBaseFetched === false && {
    worktree_base_fetched: false,
    worktree_warning: "The remote could not be refreshed. The worktree uses the task computer's local copy of this branch, which may be behind."
  }) };
}

export function worktreeFailed(error: unknown) {
  if (!(error instanceof OperationPreviouslyFailedError)) return false;
  const failure = error.storedError;
  return !!failure && typeof failure === "object" && "code" in failure && failure.code === "WORKTREE_UNAVAILABLE"
    && "phase" in failure && (failure.phase === "worktree" || failure.phase === "capability");
}
