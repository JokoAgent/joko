import { Code, ConnectError } from "@connectrpc/connect";
import type { SetSessionRuntimeMutation } from "@joko/contracts";
import type { OperationalStore } from "@joko/store";
import { isExtensionTaskControlled } from "./extension-tasks.js";
import { isActiveIncomingPairedWorker } from "./paired-worker-execution.js";

/** Both the Lead tool and owner UI recheck this selection under the runtime lock. */
export function currentWorkerRuntimeSession(store: OperationalStore, target: {
  readonly goalId: string; readonly leadSessionId: string; readonly goalRevision: bigint;
  readonly workerId: string; readonly workerRevision: bigint; readonly sessionId: string; readonly sessionGeneration: bigint;
}) {
  const goal = store.findCollaborationGoal(target.goalId);
  const worker = store.findCollaborationWorker(target.workerId);
  const lead = store.findSession(target.leadSessionId)?.descriptor;
  const session = store.findSession(target.sessionId)?.descriptor;
  if (!goal || goal.status !== "active" || goal.revision !== target.goalRevision
    || !lead || lead.archived || lead.deletedAt !== undefined || goal.leadSessionId !== lead.id || goal.sessionGeneration !== lead.binding.generation
    || !worker || worker.goalId !== goal.id || worker.revision !== target.workerRevision
    || worker.runtimeReleased || ["archived", "stopping", "stopped", "provisioning", "dispatch_unknown"].includes(worker.status)
    || goal.backendId !== lead.backendId || goal.targetId !== lead.targetId
    || store.getBackend(lead.backendId).descriptor.instanceGeneration !== goal.backendInstanceGeneration
    || !session || session.archived || session.deletedAt !== undefined || worker.sessionId !== session.id
    || worker.backendId !== session.backendId || worker.targetId !== session.targetId
    || store.getBackend(session.backendId).descriptor.instanceGeneration !== worker.backendInstanceGeneration
    || worker.sessionGeneration !== session.binding.generation || BigInt(session.binding.generation) !== target.sessionGeneration
    || isActiveIncomingPairedWorker(store, session.id)) return undefined;
  return session;
}

export function assertWorkerRuntimeTarget(store: OperationalStore, change: SetSessionRuntimeMutation): void {
  const target = change.workerTarget;
  if (!target) return;
  if (!target.goalId || !target.leadSessionId || !target.workerId || !change.sessionId
    || !target.expectedGoalRevision?.value || !target.expectedWorkerRevision?.value || !target.expectedSessionGeneration
    || change.taskModelGroupSwitch || (change.taskModelGroup
      ? !change.taskModelGroup.groupId.trim() || change.taskModelGroup.hasImages
        || change.taskModelGroupSessionGeneration !== target.expectedSessionGeneration
        || change.backendId !== undefined || change.providerId !== undefined || change.modelId !== undefined
        || change.effort !== undefined || change.fastMode !== undefined || change.ultrafastMode !== undefined
      : change.taskModelGroupSessionGeneration !== 0n)) {
    throw new ConnectError("An explicit Worker runtime change requires the original team and task.", Code.InvalidArgument);
  }
  const session = currentWorkerRuntimeSession(store, {
    goalId: target.goalId, leadSessionId: target.leadSessionId, goalRevision: target.expectedGoalRevision.value,
    workerId: target.workerId, workerRevision: target.expectedWorkerRevision.value,
    sessionId: change.sessionId, sessionGeneration: target.expectedSessionGeneration
  });
  if (!session) {
    throw new ConnectError("The Worker or its team changed. Refresh the team before editing.", Code.FailedPrecondition);
  }
  if ((change.taskModelGroup || change.backendId !== undefined && change.backendId !== session.backendId)
    && isExtensionTaskControlled(store, target.leadSessionId)) {
    throw new ConnectError("A plugin team Worker cannot change its approved Backend or model group.", Code.PermissionDenied);
  }
}
