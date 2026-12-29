import { randomUUID } from "node:crypto";
import { create, toBinary } from "@bufbuild/protobuf";
import {
  ForwardTaskReplyRequestSchema, ForwardTaskReplyResponseSchema, TaskControlPeerFailure as Failure, TaskControlPeerQueueSteer as Steer,
  type ForwardTaskReplyRequest, type TaskControlPeerMessageReceipt
} from "@joko/contracts";
import type { TaskReplyForwarder } from "@joko/device-peer";
import { AuthorizationError, type ConnectionRecord, type OperationalStore } from "@joko/store";
import type { DevicePeerAuthority, DevicePeerOwner } from "./device-peer-owner.js";
import { historyScopeDigest } from "./history-operation-authority.js";
import { SessionHelperError } from "./session-helper-error.js";
import type { EnqueueResult } from "./session-host.js";
import type { PeerTaskOrigin } from "./task-control-peer.js";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const limit = 32 * 1024;
const ttl = 120_000;
const denied = () => new AuthorizationError("The original task reply is unavailable.");
const unavailable = () => new SessionHelperError("PERMISSION_DENIED", "The original reply is unavailable. Leave the result in this task.");
const digest = (text: string) => historyScopeDigest(["task-reply.v1", text]);

export function validTaskMessageReceipt(receipt: TaskControlPeerMessageReceipt, target: string, offeredReply: boolean,
  delivery?: "strictSteer" | "preferSteer") {
  const result = receipt.steerResult;
  if (delivery === undefined ? result !== undefined
    : result === Steer.STEERED ? !receipt.wasActive || receipt.queued
    : delivery === "strictSteer" || result === undefined || ![Steer.NO_ACTIVE_TURN, Steer.INPUT_BOUNDARY_BUSY,
      Steer.STEER_UNSUPPORTED, Steer.STEER_UNCERTAIN].includes(result) || result !== Steer.NO_ACTIVE_TURN && !receipt.queued) return false;
  const identifier = (s: string, max: number) => s.length > 0 && s.length <= max && s.trim() === s && !/[\u0000-\u001f\u007f]/u.test(s);
  return !receipt.$unknown?.length && receipt.sessionId === target && (offeredReply || !receipt.replyAvailable)
    && identifier(receipt.queueItemId, 512) && identifier(receipt.backendId, 256)
    && receipt.title.length <= 8192 && !receipt.title.includes("\0")
    && (receipt.lastUserSendAtMs === undefined || receipt.lastUserSendAtMs <= 8_640_000_000_000_000n);
}

export type AcceptTaskReply = (message: string, operationId: string, assertCurrent: () => void) => Promise<TaskControlPeerMessageReceipt>;

interface Ticket {
  readonly device: string;
  readonly generation: bigint;
  readonly sender: string;
  readonly target: string;
  readonly expires: number;
  readonly guard: () => void;
  readonly accept: AcceptTaskReply;
  queueId?: string;
  challenge?: { token: string; digest: string; actor: string };
}
const tickets = new WeakMap<DevicePeerOwner, Map<string, Ticket>>();

/** A control grant in one direction does not authorize the other. Retain
 * the exact two routes and relations only for this one recipient turn. */
export function issueTaskReply(owner: DevicePeerOwner, authority: DevicePeerAuthority, sender: string, target: string,
  assertTask: () => void, accept: AcceptTaskReply) {
  const { controllerDeviceId, controllerConnectionId, identity } = authority;
  if (!controllerConnectionId || !owner.hasActiveRelation(identity.targetDeviceId, controllerDeviceId)
    || !owner.hasExplicitInboundGrant(identity.targetDeviceId, controllerDeviceId)) return;
  const reverse = owner.captureBinding(identity.targetDeviceId, controllerDeviceId, []);
  // A relation synthesized from store defaults has no saved grant for this peer.
  if (reverse.identity.relationRevision === 0n) return;
  const guard = () => {
    authority.assertCurrent(["task_control"]);
    reverse.assertCurrent([]);
    if (owner.localDesktopRouteConnectionId(reverse.identity) !== controllerConnectionId) throw denied();
    assertTask();
  };
  guard();
  const open = tickets.get(owner) ?? new Map<string, Ticket>();
  if (open.size >= 128) return;
  tickets.set(owner, open);
  const token = randomUUID();
  const ticket: Ticket = { device: identity.targetDeviceId, generation: BigInt(identity.routeGeneration),
    sender, target, expires: Date.now() + ttl, guard, accept };
  open.set(token, ticket);
  const retire = () => open.delete(token);
  setTimeout(retire, ttl).unref();
  return { token, retire, acknowledge(queueId: string) {
    guard();
    if (open.get(token) !== ticket || ticket.expires <= Date.now() || ticket.queueId || !queueId) throw denied();
    ticket.queueId = queueId;
  } };
}

/** Only the authenticated agent on the initial route can redeem a ticket.
 * The first RPC has no message body. The second consumes the ticket before
 * queue admission and cannot issue a further return grant. */
export async function forwardTaskReply(owner: DevicePeerOwner, actor: ConnectionRecord, request: ForwardTaskReplyRequest,
  assertActor: () => void) {
  const { action, requestId, replyToken } = request;
  const open = tickets.get(owner);
  const ticket = open?.get(replyToken);
  if (!ticket || !open || !uuid.test(requestId) || request.$unknown?.length || request.routeGeneration !== ticket.generation
    || !ticket.queueId || ticket.queueId !== request.senderQueueItemId || ticket.device !== actor.deviceId
    || ticket.sender !== request.senderSessionId || ticket.target !== request.targetSessionId
    || toBinary(ForwardTaskReplyRequestSchema, request).byteLength > limit) throw denied();
  const check = () => {
    assertActor();
    if (Date.now() >= ticket.expires) throw denied();
    ticket.guard();
  };
  check();
  if (action.case === "messageDigest" && !ticket.challenge && /^[a-f0-9]{64}$/u.test(action.value)) {
    ticket.challenge = { token: randomUUID(), digest: action.value, actor: actor.id };
    return create(ForwardTaskReplyResponseSchema, { requestId, result: { case: "messageToken", value: ticket.challenge.token } });
  }
  const challenge = ticket.challenge;
  if (action.case !== "deliver" || !challenge || action.value.$unknown?.length || action.value.replyToken !== undefined
    || challenge.actor !== actor.id || challenge.token !== action.value.token || !open.delete(replyToken)) throw denied();
  const { message } = action.value;
  if (!message.trim() || message.includes("\0") || digest(message) !== challenge.digest) throw denied();
  try {
    const receipt = await ticket.accept(message, "peer-message-" + historyScopeDigest([replyToken, challenge.token]), check);
    check();
    if (!validTaskMessageReceipt(receipt, ticket.target, false)) throw denied();
    return create(ForwardTaskReplyResponseSchema, { requestId, result: { case: "queuedMessage", value: receipt } });
  } catch {
    return create(ForwardTaskReplyResponseSchema, { requestId, result: { case: "failure", value: Failure.RESULT_UNKNOWN } });
  }
}

interface Incoming {
  readonly device: string;
  readonly route: AbortSignal;
  readonly target: string;
  readonly token: string;
  readonly queue: EnqueueResult;
  readonly expires: number;
}
interface Channel {
  readonly serverId: string;
  readonly forward: TaskReplyForwarder;
  readonly incoming: Map<string, Incoming>;
}
const channels = new WeakMap<OperationalStore, Channel>();

export function bindTaskReply(store: OperationalStore, serverId: string, forward: TaskReplyForwarder) {
  const channel: Channel = { serverId, forward, incoming: new Map() };
  channels.set(store, channel);
  return () => {
    channel.incoming.clear();
    if (channels.get(store) === channel) channels.delete(store);
  };
}

export function supportsTaskReply(store: OperationalStore, origin: PeerTaskOrigin) {
  const channel = channels.get(store);
  return !!channel && !!origin.route && !origin.route.aborted && channel.serverId === origin.serverId && channel.incoming.size < 128;
}

export function captureTaskReply(store: OperationalStore, origin: PeerTaskOrigin, target: string, token?: string) {
  const channel = channels.get(store);
  const { route, controllerDeviceId: device } = origin;
  if (!token || !uuid.test(token) || !route || route.aborted || channel?.serverId !== origin.serverId
    || channel.incoming.size >= 128) return;
  return (queue: EnqueueResult) => {
    if (channels.get(store) !== channel || route.aborted || channel.incoming.size >= 128) throw denied();
    channel.incoming.set(queue.queueItemId, { device, route, target, token, queue, expires: Date.now() + ttl });
    setTimeout(() => channel.incoming.delete(queue.queueItemId), ttl).unref();
  };
}

export function taskReplyAddress(store: OperationalStore, queueId: string) {
  const entry = channels.get(store)?.incoming.get(queueId);
  if (entry && !entry.route.aborted && entry.expires > Date.now()) return entry.device + "::" + entry.target;
}

export function tryTaskReply(store: OperationalStore, input: { id: string; runId: string; attemptId: string },
  senderId: string, address: string, message: string, assertRoot: () => void, signal?: AbortSignal) {
  const channel = channels.get(store);
  const entry = channel?.incoming.get(input.id);
  if (!channel || !entry) return;
  if (entry.queue.sessionId !== senderId || input.runId !== entry.queue.runId || input.attemptId !== entry.queue.attemptId
    || taskReplyAddress(store, input.id) !== address) throw unavailable();
  const active = AbortSignal.any([entry.route, AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]);
  const check = () => {
    assertRoot();
    const item = store.getQueueItem(input.id), run = store.getRun(input.runId).descriptor;
    if (active.aborted || channel !== channels.get(store) || entry.expires <= Date.now() || item.sessionId !== senderId
      || item.runId !== input.runId || item.attemptId !== input.attemptId || run.source !== "system"
      || run.activeAttemptId !== input.attemptId || store.getAttempt(input.attemptId).descriptor.endedAt !== undefined
      || !["dispatching", "backend_accepted"].includes(item.state)) throw unavailable();
  };
  let dispatched = false;
  const forward = async (action: ForwardTaskReplyRequest["action"]) => {
    check();
    const request = create(ForwardTaskReplyRequestSchema, { requestId: randomUUID(), replyToken: entry.token, targetSessionId: entry.target,
      senderSessionId: senderId, senderQueueItemId: input.id, action });
    if (toBinary(ForwardTaskReplyRequestSchema, { ...request, routeGeneration: 1n << 62n }).length > limit) throw unavailable();
    if (action.case === "deliver") dispatched = true;
    const result = await channel.forward(request, active);
    check();
    if (result.$unknown?.length || result.requestId !== request.requestId) throw unavailable();
    return result.result;
  };
  return (async () => {
    try {
      check();
      if (!channel.incoming.delete(input.id)) throw unavailable();
      const prepared = await forward({ case: "messageDigest", value: digest(message) });
      if (prepared.case !== "messageToken" || !uuid.test(prepared.value)) throw unavailable();
      const result = await forward({ case: "deliver", value: { $typeName: "joko.v1.TaskControlPeerMessageBody", token: prepared.value, message } });
      if (result.case !== "queuedMessage" || !validTaskMessageReceipt(result.value, entry.target, false)) throw unavailable();
      return { target_session_id: address, target_device_id: entry.device,
        queued_message_id: result.value.queueItemId, wake_kind: result.value.queued ? "queued" : result.value.wasActive ? "already-active" : "resumed" };
    } catch {
      if (!dispatched) throw unavailable();
      throw new SessionHelperError("DELIVERY_UNKNOWN", "The reply may already be queued. Do not automatically resend.");
    }
  })();
}
