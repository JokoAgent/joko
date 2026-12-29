import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import {
  TaskControlPeerExecutionStateSchema, TaskControlPeerQueueActionSchema, TaskControlPeerQueueResultSchema, TaskControlPeerQueueSteer,
  type TaskControlPeerQueueAction, type TaskControlPeerQueueResult
} from "@joko/contracts";
import { JokoError } from "@joko/core";
import { NotFoundError, type OperationalStore } from "@joko/store";
import { historyScopeDigest, PeerHistoryAuthority } from "./history-operation-authority.js";
import { SessionHelperError } from "./session-helper-error.js";
import { peerReviews } from "./session-helper-peer-review.js";
import type { SessionHost } from "./session-host.js";
import { TaskControlError, type CaptureTaskControl, type PeerTaskOrigin } from "./task-control-peer.js";
import { helperQueueStates, queueHeadBlock } from "./task-control-runtime.js";
import { activeTurn } from "./task-history-list.js";
import { taskServiceInputOrigin } from "./task-message-origin.js";

type QueueHost = Pick<SessionHost, "abort" | "enqueueServiceInput"> &
  Partial<Pick<SessionHost, "compactWithBinding" | "canRetryFailedQueueInput" | "manualRetryPrompt" | "requestQueueDrain" | "steerQueuedTaskMessage">>;
export type QueueAction = Exclude<TaskControlPeerQueueAction["action"], { case: undefined }>;
type Applied = TaskControlPeerQueueResult["applied"];
const stale = () => new SessionHelperError("PRECONDITION_FAILED", "The original queued input or its authority changed.");
const reviews = peerReviews<bigint>(stale);
const digest = (message: string) => historyScopeDigest(["task-queue-edit.v1", message]);

export async function sendQueueAction(peer: ReturnType<CaptureTaskControl>, id: string, senderSessionId: string,
  ownerScope: string, queueItemId: string, action: QueueAction, check: () => void, signal?: AbortSignal): Promise<Applied> {
  const send = peer.queueAction;
  if (!send) throw new TaskControlError("REMOTE_UNSUPPORTED");
  const invoke = async (change: QueueAction) => {
    check();
    const result = await send(id, create(TaskControlPeerQueueActionSchema, { senderSessionId, ownerScope, queueItemId, action: change }), signal);
    try { check(); }
    catch { throw new TaskControlError(change.case === "updateDigest" ? "REMOTE_ACCESS_REVOKED" : "REMOTE_RESULT_UNKNOWN"); }
    return result.applied;
  };
  if (action.case !== "update") return invoke(action);
  const token = await invoke({ case: "updateDigest", value: digest(action.value.message) });
  if (token.case !== "updateToken") throw new TaskControlError("REMOTE_UNSUPPORTED");
  return invoke({ case: "update", value: { ...action.value, token: token.value } });
}

export async function receiveQueueAction(store: OperationalStore, host: QueueHost, id: string, input: TaskControlPeerQueueAction,
  origin: PeerTaskOrigin, guard: () => void) {
  const route = origin.route;
  if (!route || route.aborted || !input.action.case) throw stale();
  const owner = new PeerHistoryAuthority(origin, input.ownerScope, () => { route.throwIfAborted(); guard(); });
  const applied = await applyQueueAction(store, host, id, input.senderSessionId, input.queueItemId, input.action,
    owner.assertCurrent, { route, device: origin.controllerDeviceId, id: owner.id });
  return create(TaskControlPeerQueueResultSchema, { applied });
}

export async function applyQueueAction(store: OperationalStore, host: QueueHost, id: string, sender: string,
  queueItemId: string, action: QueueAction, check: () => void,
  owner?: { route: AbortSignal; device: string; id: string }): Promise<Applied> {
  check();
  const task = store.getSession(id).descriptor;
  const backend = store.getBackend(task.backendId).descriptor;
  const traceId = "session-helper:queue:" + randomUUID();
  switch (action.case) {
    case "stopTurn": {
      if (!backend.capabilities.get("turn.abort")?.supported) {
        throw new SessionHelperError("UNSUPPORTED_CAPABILITY", "The target Backend does not advertise turn.abort.");
      }
      const active = activeTurn(store, id);
      if (!active) return { case: "stoppedGeneration", value: 0n };
      await host.abort(id, active.descriptor.id);
      return { case: "stoppedGeneration", value: BigInt(task.binding.generation) };
    }
    case "setPaused": {
      const current = store.getQueueControl(id);
      if (current.interactionLocked || current.resumeOnUserInput || current.pauseReason) throw stale();
      const unknown = store.listQueueItems({ sessionId: id, states: ["dispatch_unknown"], limit: 1 })[0];
      if (!action.value && unknown) {
        const queueBlock = queueHeadBlock(store, unknown);
        if (!queueBlock || !current.paused) throw stale();
        return { case: "execution", value: create(TaskControlPeerExecutionStateSchema, {
          executionPaused: current.executionPaused, queuePaused: true, queueBlock
        }) };
      }
      if (current.paused !== action.value || current.executionPaused !== action.value) {
        store.setQueuePaused({ sessionId: id, paused: action.value, executionPaused: action.value, expectedRevision: current.revision, traceId });
      }
      host.requestQueueDrain?.(id);
      check();
      const control = store.getQueueControl(id);
      const queueBlock = action.value ? undefined : queueHeadBlock(store, store.listQueueItems({ sessionId: id, states: helperQueueStates, limit: 1 })[0]);
      return { case: "execution", value: create(TaskControlPeerExecutionStateSchema, {
        executionPaused: control.executionPaused, queuePaused: control.paused, queueBlock
      }) };
    }
    case "compact": {
      if (!host.compactWithBinding || action.value && backend.adapterKind !== "pi") {
        throw new SessionHelperError("UNSUPPORTED_CAPABILITY", "Only Pi accepts custom compaction instructions.");
      }
      const receipt = await host.compactWithBinding(id, action.value || undefined, undefined, check).catch(error => {
        if (error instanceof JokoError && !error.publicError.stateMayHaveChanged) {
          throw new SessionHelperError("COMPACT_FAILED", "The Backend could not compact this task.");
        }
        throw error;
      });
      check();
      return { case: "compacted", value: receipt.outcome === "compacted" };
    }
    case "retry": {
      // Do not borrow the previous user's connection. Only a confirmed, undelivered
      // plain input can be handed to the task as a new system continuation.
      const latest = store.findLatestRunForSessionGeneration(id, task.binding.generation)?.descriptor;
      const source = latest && store.findQueueItemByRunId(id, latest.id);
      const control = store.getQueueControl(id);
      if (!latest || !source || source.error?.code === "WORKDIR_MISSING" || !host.canRetryFailedQueueInput?.(source)
        || !host.manualRetryPrompt || source.editLocked || control.paused || control.interactionLocked || activeTurn(store, id)
        || store.listQueueItems({ sessionId: id, states: ["accepted", "dispatching", "backend_accepted", "dispatch_unknown"], limit: 1 }).length
        || source.executionOverrides || source.body.images.length || source.body.files.length || source.body.mentions.length) {
        throw new SessionHelperError("RETRY_NOT_STARTED", "The original input cannot be safely retried.");
      }
      const prompt = host.manualRetryPrompt(latest, source);
      check();
      const retry = host.enqueueServiceInput({ sessionId: id, source: "system", prompt, parentRunId: latest.id,
        operationId: "task-queue-retry-" + randomUUID(), onAdmitted: (tx, admitted) => {
          check();
          tx.recordQueueRetryAdmission(source.id, admitted.runId, traceId);
        } });
      return { case: "retryQueueItemId", value: retry.value.queueItemId };
    }
  }
  let item;
  try { item = store.getQueueItem(queueItemId); }
  catch (error) {
    if (error instanceof NotFoundError) throw new SessionHelperError("QUEUED_MESSAGE_NOT_FOUND", "The original task queue item could not be found.");
    throw error;
  }
  if (item.sessionId !== id) throw new SessionHelperError("QUEUED_MESSAGE_NOT_FOUND", "The queued message belongs to a different task.");
  const origin = taskServiceInputOrigin(store, id, item.operationId);
  const body = store.getOperation(item.operationId).body;
  const sent = origin?.senderSessionId === sender && (owner
    ? origin.senderDeviceId === owner.device && !!body && typeof body === "object" && "pairedQueueOwner" in body && body.pairedQueueOwner === owner.id
    : !origin.senderDeviceId);
  const incoming = !owner && sender === id && (action.case === "move" || action.case === "hold" || action.case === "steer") && !!origin && !origin.senderPartnerId;
  if (!sent && !incoming) throw new SessionHelperError("NOT_AUTHORIZED", "Only an authorized task may change this queued message.");
  if (item.state !== "accepted") throw new SessionHelperError("MESSAGE_CONSUMING", "The message is being consumed or has already left the queue.");
  if (action.case === "steer") {
    if (item.held) throw new SessionHelperError("MESSAGE_HELD", "Resume the original queued message before steering.");
    if (!host.steerQueuedTaskMessage) return { case: "steer", value: TaskControlPeerQueueSteer.STEER_UNSUPPORTED };
    const outcome = await host.steerQueuedTaskMessage(item, check);
    if (outcome === "MESSAGE_CONSUMING") throw new SessionHelperError("MESSAGE_CONSUMING", "The original message has left the queue.");
    return { case: "steer", value: TaskControlPeerQueueSteer[outcome] };
  }
  if (item.editLocked || store.getQueueControl(id).interactionLocked || item.body.nativeSteerTarget) throw stale();
  const change = { queueItemId, expectedRevision: item.revision, traceId };
  if (action.case === "update" || action.case === "updateDigest") {
    if (owner) {
      const hash = action.case === "update" ? digest(action.value.message) : action.value;
      const request = historyScopeDigest([owner.id, id, sender, item.id, hash]);
      if (action.case === "updateDigest") return { case: "updateToken", value: reviews.remember(owner.route, request, item.revision) };
      if (reviews.consume(owner.route, request, action.value.token) !== item.revision) throw stale();
    }
    if (action.case !== "update") throw stale();
    check();
    store.editQueueItem({ ...change, body: { ...item.body, text: action.value.message } });
    return { case: "updated", value: true };
  }
  check();
  if (action.case === "hold") {
    if (item.disposition === "steer") throw stale();
    store.setQueueItemHold({ ...change, held: true });
    host.requestQueueDrain?.(id);
    return { case: "held", value: true };
  }
  if (action.case === "cancel") {
    store.cancelQueueItem(change);
    host.requestQueueDrain?.(id);
    return { case: "cancelled", value: true };
  }
  const position = store.reorderPendingQueueItem({ ...change, placement: { pendingPosition: action.value } });
  host.requestQueueDrain?.(id);
  return { case: "position", value: position };
}
