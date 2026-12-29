import { create } from "@bufbuild/protobuf";
import { TaskControlPeerCreateSchema, TaskControlPeerCreatedSchema, TaskControlPeerMessageReceiptSchema, TaskControlPeerMessageSchema, TaskControlPeerQueueSteer,
  type TaskControlPeerMessage, type TaskControlPeerNewTask } from "@joko/contracts";
import type { PromptInput, TaskMessageOrigin } from "@joko/core";
import type { ConnectionRecord, OperationalStore } from "@joko/store";

import { deviceInboundReplyBlockReason } from "./device-peer-owner.js";
import { historyScopeDigest, PeerHistoryAuthority } from "./history-operation-authority.js";
import { SessionHelperError } from "./session-helper-error.js";
import { sendTaskHandoff, taskHandoffReceipt, type TaskDelivery } from "./session-helper-task-message.js";
import { peerReviews } from "./session-helper-peer-review.js";
import { peerCreationIdentity, reviewPeerCreation, type PeerCreationServices } from "./session-helper-peer-create.js";
import { baseResult, handoffBaseReceipt } from "./session-helper-worktree.js";
import type { EnqueueResult, SessionHost } from "./session-host.js";
import { captureTaskReply, supportsTaskReply, type issueTaskReply } from "./task-reply.js";
import { TaskControlError, type CaptureTaskControl, type PeerTaskOrigin } from "./task-control-peer.js";
import { activeTurn } from "./task-history-list.js";

const stale = () => new SessionHelperError("PRECONDITION_FAILED", "The original task or delivery grant changed.");
const reviews = peerReviews<{ task: string; turn?: string }>(stale);
const creations = peerReviews<ReturnType<typeof reviewPeerCreation>>(stale);
const digest = (message: string) => historyScopeDigest(["task-message.v1", message]);

/** Only this module can issue the one-shot handoff passed to SessionHost.
 * The remote sender is a display source, never a local queue editor. */
const admissions = new WeakMap<TaskMessageOrigin, { id: string; operation: string; message: string; check: () => void; owner?: string }>();
export function consumePeerMessage(source: TaskMessageOrigin, id: string, operation: string, message: string) {
  const grant = admissions.get(source);
  if (!grant || !admissions.delete(source) || grant.id !== id || grant.operation !== operation || grant.message !== message) throw stale();
  grant.check();
  return grant.owner;
}

export async function receivePeerMessage(store: OperationalStore,
  host: MessageHost & Partial<Pick<SessionHost, "wakeHibernatedWorktree">>,
  id: string, input: TaskControlPeerMessage, origin: PeerTaskOrigin, check: () => void,
  creation?: { task: TaskControlPeerNewTask; services: PeerCreationServices }) {
  const { route } = origin;
  if (!route || route.aborted) throw stale();
  const owner = new PeerHistoryAuthority(origin, input.ownerScope, () => { route.throwIfAborted(); check(); });
  owner.assertCurrent();
  const delivery = input.delivery.case;
  const strict = delivery === "strictSteer";
  if (delivery && (creation || !input.delivery.value || strict && input.requestReply)) throw stale();
  const binding = () => {
    owner.assertCurrent();
    const current = store.getSession(id).descriptor;
    const turn = delivery ? activeTurn(store, id)?.descriptor : undefined;
    if (strict && (turn?.state !== "running" || store.getQueueControl(id).paused || !host.isSessionActive(id))) {
      throw new SessionHelperError("NO_ACTIVE_TURN", "The destination has no active turn.");
    }
    if (strict && !store.getBackend(current.backendId).descriptor.capabilities.get("turn.steer")?.supported) {
      throw new SessionHelperError("UNSUPPORTED_CAPABILITY", "The destination does not support native steering.");
    }
    return { task: historyScopeDigest([id, String(current.createdAt), current.backendId, String(current.binding.generation),
      current.targetId, String(store.getTarget(current.targetId).revision), String(store.getBackend(current.backendId).revision)]),
      ...(turn && { turn: historyScopeDigest([turn.id, turn.activeAttemptId ?? ""]) }) };
  };
  const request = historyScopeDigest([owner.id, id, input.senderSessionId, input.messageDigest,
    String(input.groupReplyUnavailable), String(input.requestReply), delivery ?? "queue",
    ...(creation ? [peerCreationIdentity(input.ownerScope, creation.task).fingerprint] : [])]);
  if (input.action.case === "prepare" && input.action.value) {
    const value = creation
      ? creations.remember(route, request, reviewPeerCreation(store, creation.services, id, input.ownerScope, creation.task))
      : reviews.remember(route, request, binding());
    return input.requestReply && !input.groupReplyUnavailable && supportsTaskReply(store, origin)
      ? { case: "messageReplyToken" as const, value } : { case: "messageToken" as const, value };
  }
  if (input.action.case !== "deliver") throw stale();
  const { token, message } = input.action.value;
  const provision = creation ? creations.consume(route, request, token) : undefined;
  const proof = creation ? undefined : reviews.consume(route, request, token);
  if (digest(message) !== input.messageDigest) throw stale();
  const reply = input.requestReply && !input.groupReplyUnavailable
    ? captureTaskReply(store, origin, input.senderSessionId, input.action.value.replyToken) : undefined;
  const assertCurrent = provision ? await provision(message, owner.assertCurrent) : () => {
    const current = binding();
    if (current.task !== proof?.task) throw stale();
    if (strict && current.turn !== proof.turn) throw new SessionHelperError("NO_ACTIVE_TURN", "The original turn changed.");
  };
  assertCurrent();
  const task = store.getSession(id).descriptor;
  if (task.worktree?.state === "preserved") {
    if (!host.wakeHibernatedWorktree) throw stale();
    await host.wakeHibernatedWorktree(task, assertCurrent, origin.signal);
    assertCurrent();
  }
  const operationId = "peer-message-" + historyScopeDigest([request, token]);
  const value = await enqueuePairedMessage(store, host, id, operationId, message, {
    senderSessionId: input.senderSessionId, senderDeviceId: origin.controllerDeviceId, replyUnavailable: !reply,
    ...(input.groupReplyUnavailable && { groupReplyUnavailable: true as const })
  }, assertCurrent, owner.assertCurrent, reply, owner.id, delivery, delivery === "preferSteer" && binding().turn !== proof?.turn);
  if (!creation) return { case: "queuedMessage" as const, value };
  return { case: "created" as const, value: create(TaskControlPeerCreatedSchema, {
    admission: value, providerId: task.providerId ?? "", modelId: task.modelId ?? "",
    ...(task.effort && { effort: task.effort }), ...(task.worktree && { worktreePath: task.worktree.path }),
    ...(task.worktree && creation.task.worktreeSource.case && baseResult(task.worktree)),
    speed: task.fastMode === "ultrafast" ? { case: "ultrafast", value: true } : { case: "fastMode", value: task.fastMode }
  }) };
}

type MessageHost = Pick<SessionHost, "enqueueServiceInput" | "resume" | "isSessionActive"> & Partial<Pick<SessionHost, "steerTaskMessage">>;

async function enqueuePairedMessage(store: OperationalStore, host: MessageHost, id: string, operationId: string,
  message: string, source: TaskMessageOrigin, assertCurrent: () => void, check: () => void,
  reply?: (result: EnqueueResult) => void, owner?: string, delivery?: TaskDelivery, changedTurn = false) {
  assertCurrent();
  const task = store.getSession(id).descriptor;
  const turn = activeTurn(store, id);
  const wasActive = host.isSessionActive(id);
  const last = store.findLatestVisibleUserMessageAt(id);
  const taskMessageOrigin = Object.freeze(source);
  const prompt: PromptInput = { text: message, images: [], files: [], mentions: [], disposition: "prompt" };
  admissions.set(taskMessageOrigin, { id, operation: operationId, message, check: assertCurrent, ...(owner && { owner }) });
  const { admission, steerResult } = await sendTaskHandoff(host, {
    operationId, sessionId: id, source: "system", taskMessageOrigin, prompt,
    onAdmitted: (_store, result) => { assertCurrent(); reply?.(result); }
  }, assertCurrent, delivery, !!turn, changedTurn);
  const queued = !!turn && steerResult !== TaskControlPeerQueueSteer.STEERED;
  try {
    check();
    if (!wasActive) await host.resume(id);
    check();
    if (admission.sessionId !== id) throw stale();
  } catch {
    throw new SessionHelperError("REMOTE_RESULT_UNKNOWN", "Check the task before deciding whether to resend.");
  }
  return create(TaskControlPeerMessageReceiptSchema, {
    sessionId: id, queueItemId: admission.queueItemId, title: task.title, backendId: task.backendId, queued, wasActive, steerResult,
    replyAvailable: !!reply,
    ...(last !== undefined && { lastUserSendAtMs: BigInt(last) })
  });
}

export async function sendPeerMessage(store: OperationalStore, control: CaptureTaskControl, device: string, id: string,
  senderSessionId: string, message: string, connection: ConnectionRecord, check: () => void,
  host: MessageHost, assertReplyTarget: () => void, signal?: AbortSignal, task?: TaskControlPeerNewTask, mode?: TaskDelivery,
  groupSender = false) {
  const ownerScope = historyScopeDigest([connection.id, senderSessionId, device]);
  if (task) id = peerCreationIdentity(ownerScope, task).sessionId;
  const target = device + "::" + id;
  check();
  const creation = store.taskListCreation(senderSessionId);
  const groupReplyUnavailable = groupSender || !!(creation?.groupAssistant || creation?.parent && store.taskListCreation(creation.parent)?.groupAssistant);
  let ticket: ReturnType<typeof issueTaskReply>;
  let dispatched = false;
  try {
    const peer = control(connection, device)?.message;
    if (!peer || task && (!peer.prepareCreate || !peer.createTask)) throw new TaskControlError("REMOTE_UNSUPPORTED");
    const assertCurrent = () => { check(); peer.assertCurrent(); };
    assertCurrent();
    if (!groupReplyUnavailable && mode !== "strictSteer") {
      try {
        ticket = peer.issueReply?.(id, senderSessionId, assertReplyTarget, (text, operation, guard) =>
          enqueuePairedMessage(store, host, senderSessionId, operation, text,
            { senderSessionId: id, senderDeviceId: device, replyUnavailable: true }, guard, guard));
      } catch { /* Missing inbound authority must not expand the outbound grant. */ }
    }
    const request = { ownerScope, senderSessionId, ...(mode && { delivery: { case: mode, value: true } }),
      messageDigest: digest(message), groupReplyUnavailable, requestReply: !!ticket };
    const prepare = create(TaskControlPeerMessageSchema, { ...request, action: { case: "prepare", value: true } });
    const { token, replySupported } = task
      ? await peer.prepareCreate!(id, create(TaskControlPeerCreateSchema, { task, delivery: prepare }), signal)
      : await peer.prepare(id, prepare, signal);
    assertCurrent();
    if (!replySupported) { ticket?.retire(); ticket = undefined; }
    dispatched = true;
    const delivery = create(TaskControlPeerMessageSchema, {
      ...request, action: { case: "deliver", value: { token, message, ...(ticket && { replyToken: ticket.token }) } }
    });
    const created = task ? await peer.createTask!(id, create(TaskControlPeerCreateSchema, { task, delivery }), signal) : undefined;
    const result = task ? created?.admission : await peer.deliver(id, delivery, signal);
    try { assertCurrent(); } catch { throw new TaskControlError("REMOTE_RESULT_UNKNOWN"); }
    if (result?.sessionId !== id) throw new TaskControlError("REMOTE_RESULT_UNKNOWN");
    if (result.replyAvailable && ticket) {
      try { ticket.acknowledge(result.queueItemId); }
      catch { ticket.retire(); ticket = undefined; }
    } else { ticket?.retire(); ticket = undefined; }
    const block = deviceInboundReplyBlockReason(store, connection.deviceId, device);
    const reason = groupReplyUnavailable ? "Replies to the original group are unavailable."
      : block === "remote_control" ? "This computer has remote control turned off."
        : block === "controller_revoked" ? "This computer has not allowed the other computer to control it."
          : "This handoff has no authorized return route.";
    return {
      target_session_id: target, target_device_id: device, agent_kind: result.backendId, target_title: result.title,
      queued_message_id: result.queueItemId, wake_kind: created ? "created" : result.queued ? "queued" : result.wasActive ? "already-active" : "resumed",
      ...taskHandoffReceipt(result.steerResult),
      ...(created && { provider_device_id: "local", model: created.modelId, provider_id: created.providerId,
        ...(task?.selection.case === "groupId" && { model_group: task.selection.value }),
        fast_mode: created.speed.case === "ultrafast" ? "ultrafast" : created.speed.value, effort: created.effort,
        worktree_path: created.worktreePath ?? null, ...handoffBaseReceipt(created) }),
      target_last_user_send_at: result.lastUserSendAtMs === undefined ? null : new Date(Number(result.lastUserSendAtMs)).toISOString(),
      ...(ticket ? { reply_access: "one_reply" } : {
        ...(block && { reply_access: block === "remote_control" ? "remote_control_off" : "controller_revoked" }),
        ...(groupReplyUnavailable && { group_reply_unavailable: true }),
        reply_access_note: "Delivered. " + reason + " Use get_chat_history on the destination task to read the result."
      })
    };
  } catch (error) {
    ticket?.retire();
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
