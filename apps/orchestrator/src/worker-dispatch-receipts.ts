import { ReplyAccessBlockReason } from "@joko/contracts";
import { TaskShareStore, isTargetDeleted, type OperationalStore } from "@joko/store";
import { deviceInboundReplyBlockReason, toProtoReplyAccessBlockReason } from "./device-peer-owner.js";
import type { BridgeToolCallContext } from "./mcp-router.js";
import { confirmedPairedDispatch } from "./paired-worker-controller.js";
import type { SessionHost } from "./session-host.js";

const scope = "collaboration.dispatch-receipts.v1";
interface Proof {
  readonly operationId: string;
  readonly kind: "create" | "send" | "paired-create" | "paired-send";
  readonly inputId: string;
  readonly attemptId: string;
  readonly goalId: string;
  readonly workerId: string;
  readonly workerSessionId: string;
  readonly deviceId?: string;
}

function destination(store: OperationalStore, proof: Proof, leadSessionId: string): { readonly label: string; readonly controllerDeviceId?: string } | undefined {
  const { operationId, workerId, workerSessionId, goalId } = proof;
  if (proof.kind === "paired-create" || proof.kind === "paired-send") {
    const worker = confirmedPairedDispatch(store, operationId, proof.kind === "paired-send");
    if (worker?.workerId === workerId && worker.sessionId === workerSessionId && worker.leadSessionId === leadSessionId
      && worker.goalId === goalId && proof.deviceId && worker.deviceId === proof.deviceId) {
      return { label: worker.label, controllerDeviceId: worker.controllerDeviceId };
    }
    return;
  }
  const worker = store.getCollaborationWorker(workerId);
  if (worker.goalId !== goalId || worker.sessionId !== workerSessionId || worker.status === "archived" || proof.deviceId) return;
  const session = store.getSession(workerSessionId).descriptor, target = store.getTarget(worker.targetId);
  if (session.archived || session.deletedAt !== undefined || session.targetId !== worker.targetId
    || !target.descriptor.trusted || isTargetDeleted(target)) return;
  const operation = store.getOperation(operationId);
  if (operation.status !== "completed") return;
  if (proof.kind === "create") {
    if (operation.kind === "create_collaboration_worker" && worker.createOperationId === operationId) return { label: worker.label };
    return;
  }
  const dispatch = store.findCollaborationDispatchByOperation(operationId);
  if (dispatch?.status !== "queued" || dispatch.workerId !== workerId || !dispatch.queueItemId
    || dispatch.goalId !== goalId || dispatch.callerLeadSessionId !== leadSessionId || operation.kind !== "service_send_input") return;
  const item = store.getQueueItem(dispatch.queueItemId);
  if (item.sessionId === workerSessionId && item.operationId === operationId
    && (item.backendAcceptedAt !== undefined || ["accepted", "dispatching", "backend_accepted", "completed"].includes(item.state))) return { label: worker.label };
}

// Only the bridge sees both the live device-owned Attempt and the typed
// effect. Imported events and tool text never provide either half of this link.
export function recordWorkerDispatch(store: OperationalStore, owner: Pick<SessionHost, "captureOwnerInputConnection"> | undefined,
  context: BridgeToolCallContext, effect: Omit<Proof, "inputId" | "attemptId">): void {
  const input = context.inputQueueItem;
  if (!owner || !input || !context.localProductScope || !context.effectIdentity || !effect.workerSessionId) return;
  const identity = context.effectIdentity;
  const actions = { create: "create_worker", send: "send_to_worker", "paired-create": "create_paired_worker", "paired-send": "manage_paired_worker" };
  if (!/^[a-f0-9]{64}$/u.test(identity) || (effect.operationId !== "collaboration-tool:" + actions[effect.kind] + ":" + identity
    && !(effect.kind === "create" && effect.operationId.startsWith("collaboration-tool:create_workers:" + identity + ":")
      && /^(?:[0-9]|1[0-9])$/u.test(effect.operationId.split(":").at(-1)!)))) return;
  try {
    context.assertCurrent?.();
    const caller = owner.captureOwnerInputConnection(context.sessionId, input);
    const proof: Proof = { ...effect, inputId: input.id, attemptId: input.attemptId };
    const lead = store.getSession(context.sessionId).descriptor;
    const goal = store.getCollaborationGoal(proof.goalId);
    if (lead.binding.generation !== context.generation || goal.leadSessionId !== lead.id || lead.targetId !== context.targetId
      || goal.sessionGeneration !== context.generation || goal.status !== "active"
      || new TaskShareStore(store).list().some(row => row.sessionId === lead.id)
      || !destination(store, proof, lead.id)) return;
    store.transaction(() => {
      caller.assertCurrent();
      if (store.findSetting("service", scope, effect.operationId)) return;
      const current = store.findSetting<Proof[]>("service", scope, input.runId)?.value ?? [];
      store.setSetting("service", scope, effect.operationId, input.runId);
      store.setSetting("service", scope, input.runId, [...current, proof]);
    });
  } catch {
    // Missing or retired evidence omits the shortcut. A successful assignment
    // must not turn into a retryable tool failure after the worker accepted it.
  }
}

export function readWorkerDispatches(store: OperationalStore, leadSessionId: string, generation: bigint | undefined,
  runIds: readonly string[], goalIds: ReadonlySet<string>) {
  if (!generation || !runIds.length || runIds.length > 100 || !goalIds.size) return [];
  const lead = store.getSession(leadSessionId).descriptor, target = store.getTarget(lead.targetId);
  if (lead.archived || lead.deletedAt !== undefined || generation !== BigInt(lead.binding.generation)
    || !target.descriptor.trusted || isTargetDeleted(target) || new TaskShareStore(store).list().some(row => row.sessionId === lead.id)) return [];
  return [...new Set(runIds)].flatMap(runId => {
    const proofs = store.findSetting<Proof[]>("service", scope, runId)?.value;
    if (!Array.isArray(proofs)) return [];
    const seen = new Set<string>();
    return proofs.flatMap((proof: Proof) => {
      try {
        if (!goalIds.has(proof.goalId) || seen.has(proof.workerId)
          || store.findSetting("service", scope, proof.operationId)?.value !== runId) return [];
        const goal = store.getCollaborationGoal(proof.goalId), queue = store.getQueueItem(proof.inputId);
        const run = store.getRun(runId).descriptor, attempt = store.getAttempt(proof.attemptId).descriptor;
        if (goal.leadSessionId !== leadSessionId || goal.sessionGeneration !== lead.binding.generation || goal.status === "archived"
          || queue.sessionId !== leadSessionId || queue.runId !== runId || queue.attemptId !== attempt.id
          || run.sessionId !== leadSessionId || run.source !== "user" || attempt.runId !== runId || attempt.generation !== lead.binding.generation) return [];
        const resolved = destination(store, proof, leadSessionId);
        if (!resolved) return [];
        const replyAccessBlock = proof.deviceId && resolved.controllerDeviceId
          ? toProtoReplyAccessBlockReason(deviceInboundReplyBlockReason(store, resolved.controllerDeviceId, proof.deviceId))
          : ReplyAccessBlockReason.UNSPECIFIED;
        seen.add(proof.workerId);
        return [{ leadSessionId, leadGeneration: generation, runId, attemptId: proof.attemptId, goalId: proof.goalId,
          workerId: proof.workerId, workerSessionId: proof.workerSessionId, label: resolved.label,
          ...(proof.deviceId ? { deviceId: proof.deviceId } : {}),
          replyAccessBlock, delivered: true }];
      } catch { return []; }
    });
  });
}
