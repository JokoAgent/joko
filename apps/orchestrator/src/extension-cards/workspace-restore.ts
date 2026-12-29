import type { SessionDescriptor } from "@joko/core";
import { operationBodyHash, type OperationalStore } from "@joko/store";
import type { SessionHost } from "../session-host.js";
import type { SessionWorktreeCoordinator } from "../session-worktree-coordinator.js";
import { taskInboxRetention } from "../task-inbox-completion.js";

function checkoutIdentity(session: SessionDescriptor): string {
  return operationBodyHash({
    sessionId: session.id, createdAt: session.createdAt, targetId: session.targetId,
    backendId: session.backendId, binding: session.binding,
    lease: { ...session.worktree, state: "active", updatedAt: 0 }
  });
}

/** Only an existing task-owned hibernation lease is eligible. A plugin
 * cannot name a directory, branch or restore source in its markup. */
export function prepareCardWorkspaceRestore(
  session: SessionDescriptor, store: OperationalStore, worktrees: SessionWorktreeCoordinator, host: SessionHost, locale: string
) {
  if (session.archived || session.remoteWorkspace || !worktrees.isHibernated(session.id, session.worktree)) return;
  const targetRevision = store.getTarget(session.targetId).revision;
  const messagingBinding = taskInboxRetention(store, session).messagingBinding;
  const identity = checkoutIdentity(session);
  const assertCurrent = () => {
    const current = store.getSession(session.id);
    if (checkoutIdentity(current.descriptor) !== identity || store.getTarget(session.targetId).revision !== targetRevision
      || !host.isLocalWorktreeOwner(current, messagingBinding)) {
      throw new Error("The card's original task workspace is unavailable.");
    }
  };
  assertCurrent();
  return {
    label: locale === "zh-CN" ? "正在恢复工作区…" : "Restoring workspace…",
    assertCurrent,
    run: (guard: () => void, signal: AbortSignal) => host.wakeHibernatedWorktree(session, guard, signal)
  };
}
