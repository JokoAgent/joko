import { create } from "@bufbuild/protobuf";
import { TaskControlPeerMessageReceiptSchema, TaskControlPeerMessageSchema, type TaskControlPeerMessage } from "@joko/contracts";
import type { TaskMessageOrigin } from "@joko/core";
import type { ConnectionRecord, OperationalStore } from "@joko/store";

import { deviceInboundReplyBlockReason } from "./device-peer-owner.js";
import { historyScopeDigest, PeerHistoryAuthority } from "./history-operation-authority.js";
import { SessionHelperError } from "./session-helper-error.js";
import { peerReviews } from "./session-helper-peer-review.js";
import type { SessionHost } from "./session-host.js";
import { TaskControlError, type CaptureTaskControl, type PeerTaskOrigin } from "./task-control-peer.js";
import { activeTurn } from "./task-history-list.js";

const stale = () => new SessionHelperError("PRECONDITION_FAILED", "The original task or delivery grant changed.");
const reviews = peerReviews<string>(stale);
const digest = (message: string) => historyScopeDigest(["task-message.v1", message]);

/** Only this module can issue the one-shot handoff passed to SessionHost.
 * The remote sender is a display source, never a local queue editor. */
const admissions = new WeakMap<TaskMessageOrigin, { id: string; operation: string; message: string; check: () => void }>();
export function consumePeerMessage(source: TaskMessageOrigin, id: string, operation: string, message: string) {
  const grant = admissions.get(source);
  if (!grant || !admissions.delete(source) || grant.id !== id || grant.operation !== operation || grant.message !== message) throw stale();
  grant.check();
}

export async function receivePeerMessage(store: OperationalStore,
  host: Pick<SessionHost, "enqueueServiceInput" | "resume" | "isSessionActive"> & Partial<Pick<SessionHost, "wakeHibernatedWorktree">>,
  id: string, input: TaskControlPeerMessage, origin: PeerTaskOrigin, check: () => void) {
  const { route } = origin;
  if (!route || route.aborted) throw stale();
  const owner = new PeerHistoryAuthority(origin, input.ownerScope, () => { route.throwIfAborted(); check(); });
  owner.assertCurrent();
  const task = store.getSession(id).descriptor;
  const binding = () => {
    owner.assertCurrent();
    const current = store.getSession(id).descriptor;
    return historyScopeDigest([id, String(current.createdAt), current.backendId, String(current.binding.generation),
      current.targetId, String(store.getTarget(current.targetId).revision), String(store.getBackend(current.backendId).revision)]);
  };
  const request = historyScopeDigest([owner.id, id, input.senderSessionId, input.messageDigest, String(input.groupReplyUnavailable)]);
  if (input.action.case === "prepare" && input.action.value) {
    return { case: "messageToken" as const, value: reviews.remember(route, request, binding()) };
  }
  if (input.action.case !== "deliver") throw stale();
  const { token, message } = input.action.value;
  const proof = reviews.consume(route, request, token);
  if (digest(message) !== input.messageDigest) throw stale();
  const assertCurrent = () => { if (binding() !== proof) throw stale(); };
  assertCurrent();
  if (task.worktree?.state === "preserved") {
    if (!host.wakeHibernatedWorktree) throw stale();
    await host.wakeHibernatedWorktree(task, assertCurrent, origin.signal);
    assertCurrent();
  }
  const queued = !!activeTurn(store, id);
  const wasActive = host.isSessionActive(id);
  const last = store.findLatestVisibleUserMessageAt(id);
  const operationId = "peer-message-" + historyScopeDigest([request, token]);
  // This is a system handoff. No owner input or reverse authority transfers.
  const taskMessageOrigin: TaskMessageOrigin = Object.freeze({
    senderSessionId: input.senderSessionId, senderDeviceId: origin.controllerDeviceId, replyUnavailable: true,
    ...(input.groupReplyUnavailable && { groupReplyUnavailable: true as const })
  });
  admissions.set(taskMessageOrigin, { id, operation: operationId, message, check: assertCurrent });
  const admitted = host.enqueueServiceInput({
    operationId, sessionId: id, source: "system", taskMessageOrigin, onAdmitted: assertCurrent,
    prompt: { text: message, images: [], files: [], mentions: [], disposition: "prompt" }
  });
  try {
    owner.assertCurrent();
    if (!wasActive) await host.resume(id);
    owner.assertCurrent();
    if (admitted.value.sessionId !== id) throw stale();
  } catch {
    throw new SessionHelperError("REMOTE_RESULT_UNKNOWN", "Check the task before deciding whether to resend.");
  }
  return { case: "queuedMessage" as const, value: create(TaskControlPeerMessageReceiptSchema, {
    sessionId: id, queueItemId: admitted.value.queueItemId, title: task.title, backendId: task.backendId, queued, wasActive,
    ...(last !== undefined && { lastUserSendAtMs: BigInt(last) })
  }) };
}

export async function sendPeerMessage(store: OperationalStore, control: CaptureTaskControl, device: string, id: string,
  senderSessionId: string, message: string, connection: ConnectionRecord, check: () => void, signal?: AbortSignal) {
  const target = device + "::" + id;
  check();
  const creation = store.taskListCreation(senderSessionId);
  const groupReplyUnavailable = !!(creation?.groupAssistant || creation?.parent && store.taskListCreation(creation.parent)?.groupAssistant);
  const request = { ownerScope: historyScopeDigest([connection.id, senderSessionId, device]), senderSessionId,
    messageDigest: digest(message), groupReplyUnavailable };
  let dispatched = false;
  try {
    const peer = control(connection, device)?.message;
    if (!peer) throw new TaskControlError("REMOTE_UNSUPPORTED");
    const assertCurrent = () => { check(); peer.assertCurrent(); };
    assertCurrent();
    const token = await peer.prepare(id, create(TaskControlPeerMessageSchema, { ...request, action: { case: "prepare", value: true } }), signal);
    assertCurrent();
    dispatched = true;
    const result = await peer.deliver(id, create(TaskControlPeerMessageSchema, {
      ...request, action: { case: "deliver", value: { token, message } }
    }), signal);
    try { assertCurrent(); } catch { throw new TaskControlError("REMOTE_RESULT_UNKNOWN"); }
    if (result.sessionId !== id) throw new TaskControlError("REMOTE_RESULT_UNKNOWN");
    const block = deviceInboundReplyBlockReason(store, connection.deviceId, device);
    return {
      target_session_id: target, target_device_id: device, agent_kind: result.backendId, target_title: result.title,
      queued_message_id: result.queueItemId, wake_kind: result.queued ? "queued" : result.wasActive ? "already-active" : "resumed",
      target_last_user_send_at: result.lastUserSendAtMs === undefined ? null : new Date(Number(result.lastUserSendAtMs)).toISOString(),
      ...(block && { reply_access: block === "remote_control" ? "remote_control_off" : "controller_revoked" }),
      reply_access_note: "Delivered. This handoff does not authorize an automatic reply. Use get_chat_history on the destination task to read the result."
    };
  } catch (error) {
    if (!dispatched) check();
    const failure = error instanceof TaskControlError ? error
      : new TaskControlError(dispatched ? "REMOTE_RESULT_UNKNOWN" : "REMOTE_ACCESS_REVOKED");
    if (!dispatched && failure.code === "REMOTE_RESULT_UNKNOWN") {
      throw new SessionHelperError("REMOTE_UNSUPPORTED", "The task computer did not confirm delivery support. No message was sent.");
    }
    if (failure.code === "REMOTE_RESULT_UNKNOWN") throw new SessionHelperError("DELIVERY_UNKNOWN",
      "The message may already be queued. Check get_chat_history and do not automatically resend.", { target_session_id: target });
    throw new SessionHelperError(failure.code, failure.message + " No message was sent. Leave the result in the current task.");
  }
}
