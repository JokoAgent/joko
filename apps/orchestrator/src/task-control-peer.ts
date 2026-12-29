import { randomUUID } from "node:crypto";
import { create, equals, fromBinary, isMessage, toBinary } from "@bufbuild/protobuf";
import {
  taskControlLimits as limits, taskControlRequestLimit as requestLimit, projectPreviewRequestLimit as projectPreviewLimit,
  DevicePeerCapabilityKind, DevicePeerCommandSchema, DevicePeerEffectKind, DevicePeerHostedAgentResultSchema, HostedAgentPeerMethod,
  TaskControlPeerChangeSchema, TaskControlPeerFailure as Failure, TaskControlPeerQueueSteer, TaskControlPeerReceiptSchema, TaskControlPeerRequestSchema,
  type TaskControlPeerChange, type TaskControlPeerFork, type TaskControlPeerForkReceipt, type TaskControlPeerReceipt, type TaskControlPeerRequest,
  type TaskControlPeerRewind, type TaskControlPeerRewindPreview, type TaskControlPeerRewindReceipt, type TaskControlPeerRuntime,
  type TaskControlPeerDelete, type TaskControlPeerDeletePreview, type TaskControlPeerMessage, type TaskControlPeerMessageReceipt,
  type TaskControlPeerCreate, type TaskControlPeerCreated, type TaskControlPeerModelQuery, type TaskControlPeerModelPage,
  type TaskControlPeerProjectAction, type TaskControlPeerProjectPage, type TaskControlPeerProjectQuery,
  type TaskControlPeerQueueQuery, type TaskControlPeerQueuePage, type TaskControlPeerQueueAction, type TaskControlPeerQueueResult
} from "@joko/contracts";
import type { DevicePeerNativeAgentPort } from "@joko/device-peer";
import type { ConnectionRecord } from "@joko/store";
import type { DevicePeerOwner } from "./device-peer-owner.js";
import { validModelPage, validModelQuery, validNewTask } from "./task-control-models.js";
import { validHandoffReceipt } from "./session-helper-worktree.js";
import { validTaskStop } from "./task-turn-stop.js";
import { validProjectAction, validProjectResult } from "./task-control-projects.js";
import { validProjectPage, validProjectQuery } from "./session-helper-projects.js";
import { issueTaskReply, validTaskMessageReceipt, type AcceptTaskReply } from "./task-reply.js";
import { validQueueBlock, validRuntimePatch, validRuntimeReceipt, type RuntimeCommand } from "./task-control-runtime.js";
import { validQueuePage, validQueueQuery } from "./task-control-queue.js";

const required = ["task_control"] as const;
export type PeerTaskCommand = Exclude<TaskControlPeerRequest["change"], { case: undefined }>;
export type TaskChange = Exclude<PeerTaskCommand, { case: "fork" | "rewind" | "deleteTask" | "sendMessage" | "listModels" | "listProjects" | "projectAction" | "createTask" | "listQueue" | "queueAction" } | RuntimeCommand>;
export type OrganizerChange = Exclude<TaskChange, { case: "archived" | "complete" }>;
export type SnoozeChange = Exclude<OrganizerChange, { case: "pinned" }>;
export type TaskChangeResult = TaskControlPeerReceipt["result"];
export interface PeerTaskOrigin {
  readonly serverId: string;
  readonly controllerDeviceId: string;
  readonly signal: AbortSignal;
  readonly route?: AbortSignal;
}
export type ExecutePeerTaskChange = (sessionId: string, change: PeerTaskCommand, assertCurrent: () => void,
  origin?: PeerTaskOrigin) => Promise<TaskChangeResult>;
export type CaptureTaskControl = (connection: ConnectionRecord, deviceId: string) => {
  apply(id: string, change: TaskChange, signal?: AbortSignal): Promise<TaskControlPeerChange>;
  models?(query: TaskControlPeerModelQuery, signal?: AbortSignal): Promise<TaskControlPeerModelPage>;
  project?: {
    assertCurrent(): void;
    invoke(input: TaskControlPeerProjectAction, signal?: AbortSignal): Promise<TaskChangeResult>;
  };
  projects?(query: TaskControlPeerProjectQuery, signal?: AbortSignal): Promise<TaskControlPeerProjectPage>;
  assertRuntimeCurrent?(): void;
  runtime?(id: string, change: RuntimeCommand, signal?: AbortSignal): Promise<TaskControlPeerRuntime>;
  queue?(id: string, query: TaskControlPeerQueueQuery, signal?: AbortSignal): Promise<TaskControlPeerQueuePage>;
  queueAction?(id: string, change: TaskControlPeerQueueAction, signal?: AbortSignal): Promise<TaskControlPeerQueueResult>;
  fork?(id: string, input: TaskControlPeerFork, signal?: AbortSignal): Promise<TaskControlPeerForkReceipt>;
  message?: {
    assertCurrent(): void;
    issueReply?(sender: string, target: string, guard: () => void, accept: AcceptTaskReply): ReturnType<typeof issueTaskReply>;
    prepare(id: string, input: TaskControlPeerMessage, signal?: AbortSignal): Promise<{ token: string; replySupported: boolean }>;
    deliver(id: string, input: TaskControlPeerMessage, signal?: AbortSignal): Promise<TaskControlPeerMessageReceipt>;
    prepareCreate?(id: string, input: TaskControlPeerCreate, signal?: AbortSignal): Promise<{ token: string; replySupported: boolean }>;
    createTask?(id: string, input: TaskControlPeerCreate, signal?: AbortSignal): Promise<TaskControlPeerCreated>;
  };
  deletion?: {
    assertCurrent(): void;
    preview(id: string, input: TaskControlPeerDelete, signal?: AbortSignal): Promise<TaskControlPeerDeletePreview>;
    confirm(id: string, input: TaskControlPeerDelete, signal?: AbortSignal): Promise<string>;
  };
  rewind?: {
    assertCurrent(): void;
    preview(id: string, input: TaskControlPeerRewind, signal?: AbortSignal): Promise<TaskControlPeerRewindPreview>;
    confirm(id: string, input: TaskControlPeerRewind, signal?: AbortSignal): Promise<TaskControlPeerRewindReceipt>;
  };
};

const errors = {
  REMOTE_DISABLED: "The original device is not authorized to control that computer.",
  REMOTE_UNSUPPORTED: "That computer does not support task control on this route.",
  REMOTE_DEVICE_OFFLINE: "That computer is offline.",
  REMOTE_ACCESS_REVOKED: "The original control authorization or device route changed before dispatch.",
  REMOTE_RESULT_UNKNOWN: "The task may have changed. Check its current state before deciding whether to retry.",
  CONFLICT: "The task runtime changed. Read get_session_runtime again before retrying.",
  ROUTE_UNAVAILABLE: "That runtime selection is unavailable on the task computer.",
  REQUEST_CONFLICT: "This UUID belongs to a different fork request.",
  FORK_FAILED: "The original fork failed.",
  MODEL_UNAVAILABLE: "The selected model is unavailable on the task computer.",
  WORKTREE_UNAVAILABLE: "The requested checkout could not be created on the task computer.",
  FORK_UNSUPPORTED_HISTORY: "Choose a settled native message or an explicit handoff model.",
  TASK_BUSY: "The remote task still has active or queued work.",
  MESSAGE_HELD: "Release this message in the task queue before steering it.",
  MESSAGE_CONSUMING: "The original queued message is already being delivered.",
  QUEUED_MESSAGE_NOT_FOUND: "The original task queue item could not be found.",
  COMPACT_FAILED: "The task computer could not compact this task.",
  NO_ACTIVE_TURN: "The original turn is no longer active on the task computer.",
  DELIVERY_FAILED: "The original turn did not accept the message.",
  RETRY_NOT_STARTED: "The task computer could not safely retry the original input.",
  UNSUPPORTED_CAPABILITY: "The task computer does not support the requested operation.",
  CHECKPOINT_UNAVAILABLE: "The task computer could not confirm a complete workspace checkpoint.",
  REWIND_INCOMPLETE: "The original turn may have stopped. Inspect the remote task and files before retrying.",
  INVALID_ARGS: "The remote computer rejected the task parameters.",
  PERMISSION_DENIED: "The task is not available for remote control.",
  NOT_FOUND: "The remote task was not found.",
  PRECONDITION_FAILED: "The remote task is busy, changed, or managed by another workflow.",
  HOST_NOT_READY: "The remote task service is not ready."
} as const;
export class TaskControlError extends Error {
  constructor(readonly code: keyof typeof errors) { super(errors[code]); }
}

function failure(code: Failure) {
  switch (code) {
    case Failure.NOT_FOUND: return new TaskControlError("NOT_FOUND");
    case Failure.PERMISSION_DENIED: return new TaskControlError("PERMISSION_DENIED");
    case Failure.PRECONDITION_FAILED: return new TaskControlError("PRECONDITION_FAILED");
    case Failure.HOST_NOT_READY: return new TaskControlError("HOST_NOT_READY");
    case Failure.INVALID_ARGS: return new TaskControlError("INVALID_ARGS");
    case Failure.REQUEST_CONFLICT: return new TaskControlError("REQUEST_CONFLICT");
    case Failure.FORK_FAILED: return new TaskControlError("FORK_FAILED");
    case Failure.MODEL_UNAVAILABLE: return new TaskControlError("MODEL_UNAVAILABLE");
    case Failure.WORKTREE_UNAVAILABLE: return new TaskControlError("WORKTREE_UNAVAILABLE");
    case Failure.FORK_UNSUPPORTED_HISTORY: return new TaskControlError("FORK_UNSUPPORTED_HISTORY");
    case Failure.TASK_BUSY: return new TaskControlError("TASK_BUSY");
    case Failure.MESSAGE_HELD: return new TaskControlError("MESSAGE_HELD");
    case Failure.MESSAGE_CONSUMING: return new TaskControlError("MESSAGE_CONSUMING");
    case Failure.QUEUED_MESSAGE_NOT_FOUND: return new TaskControlError("QUEUED_MESSAGE_NOT_FOUND");
    case Failure.COMPACT_FAILED: return new TaskControlError("COMPACT_FAILED");
    case Failure.NO_ACTIVE_TURN: return new TaskControlError("NO_ACTIVE_TURN");
    case Failure.DELIVERY_FAILED: return new TaskControlError("DELIVERY_FAILED");
    case Failure.RETRY_NOT_STARTED: return new TaskControlError("RETRY_NOT_STARTED");
    case Failure.UNSUPPORTED_CAPABILITY: return new TaskControlError("UNSUPPORTED_CAPABILITY");
    case Failure.CHECKPOINT_UNAVAILABLE: return new TaskControlError("CHECKPOINT_UNAVAILABLE");
    case Failure.REWIND_INCOMPLETE: return new TaskControlError("REWIND_INCOMPLETE");
    case Failure.RUNTIME_CONFLICT: return new TaskControlError("CONFLICT");
    case Failure.ROUTE_UNAVAILABLE: return new TaskControlError("ROUTE_UNAVAILABLE");
    default: return new TaskControlError("REMOTE_RESULT_UNKNOWN");
  }
}

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const identifier = (s: string, max: number) => s.length > 0 && s.length <= max && s.trim() === s && !/[\u0000-\u001f\u007f]/u.test(s);
const localTask = (id: string) => identifier(id, 256) && !id.includes("::");

function validFork(input: TaskControlPeerFork): boolean {
  const { target } = input;
  return !input.$unknown?.length && uuid.test(input.forkId) && /^[a-f0-9]{64}$/u.test(input.ownerScope)
    && identifier(input.eventId, 512) && (!target || !target.$unknown?.length
      && ["pi", "codex", "claude-code", "acp"].includes(target.agentKind) && identifier(target.model, 512)
      && (target.providerId === undefined || identifier(target.providerId, 512))
      && (target.effort === undefined || identifier(target.effort, 64))
      && (target.speed.case !== "ultrafast" || target.speed.value));
}

function validRewind(input: TaskControlPeerRewind): boolean {
  return !input.$unknown?.length && /^[a-f0-9]{64}$/u.test(input.ownerScope) && identifier(input.eventId, 512)
    && input.restoreFiles !== undefined && (input.action.case === "preview" && input.action.value
      || input.action.case === "confirm" && uuid.test(input.action.value));
}

function validMessage(input: TaskControlPeerMessage) {
  const { action } = input;
  return !input.$unknown?.length && /^[a-f0-9]{64}$/u.test(input.ownerScope) && /^[a-f0-9]{64}$/u.test(input.messageDigest)
    && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(input.senderSessionId) && localTask(input.senderSessionId)
    && (!input.delivery.case || input.delivery.value)
    && !(input.requestReply && (input.groupReplyUnavailable || input.delivery.case === "strictSteer"))
    && (action.case === "prepare" && action.value || action.case === "deliver" && !action.value.$unknown?.length
      && uuid.test(action.value.token) && action.value.message.length <= requestLimit
      && (action.value.replyToken === undefined || input.requestReply && uuid.test(action.value.replyToken))
      && !!action.value.message.trim() && !action.value.message.includes("\0"));
}

function validQueueAction(input: TaskControlPeerQueueAction) {
  const { action, queueItemId } = input;
  if (input.$unknown?.length || !/^[a-f0-9]{64}$/u.test(input.ownerScope) || !localTask(input.senderSessionId)) return false;
  const selected = localTask(queueItemId);
  switch (action.case) {
    case "updateDigest": return selected && /^[a-f0-9]{64}$/u.test(action.value);
    case "update": return selected && !action.value.$unknown?.length && uuid.test(action.value.token)
      && !!action.value.message.trim() && action.value.message.length <= 262_144 && !action.value.message.includes("\0");
    case "cancel": case "hold": case "steer": return selected && action.value;
    case "move": return selected;
    case "setPaused": return !queueItemId;
    case "retry": case "stopTurn": return !queueItemId && action.value;
    case "compact": return !queueItemId && action.value.length <= 32_768 && !action.value.includes("\0");
    default: return false;
  }
}

function validQueueResult({ action }: TaskControlPeerQueueAction, { applied, $unknown }: TaskControlPeerQueueResult) {
  if ($unknown?.length) return false;
  switch (action.case) {
    case "updateDigest": return applied.case === "updateToken" && uuid.test(applied.value);
    case "update": return applied.case === "updated" && applied.value;
    case "cancel": return applied.case === "cancelled" && applied.value;
    case "hold": return applied.case === "held" && applied.value;
    case "steer": return applied.case === "steer" && [TaskControlPeerQueueSteer.STEERED, TaskControlPeerQueueSteer.NO_ACTIVE_TURN,
      TaskControlPeerQueueSteer.STEER_UNSUPPORTED, TaskControlPeerQueueSteer.INPUT_BOUNDARY_BUSY, TaskControlPeerQueueSteer.STEER_UNCERTAIN].includes(applied.value);
    case "move": return applied.case === "position" && applied.value <= action.value;
    case "setPaused": {
      if (applied.case !== "execution" || applied.value.$unknown?.length) return false;
      const { executionPaused, queuePaused, queueBlock } = applied.value;
      return action.value ? executionPaused && queuePaused && !queueBlock
        : (!queueBlock || validQueueBlock(queueBlock)) && (queuePaused ? queueBlock?.code === "DISPATCH_UNKNOWN" : !executionPaused);
    }
    case "retry": return applied.case === "retryQueueItemId" && localTask(applied.value);
    case "stopTurn": return applied.case === "stop" && validTaskStop(applied.value);
    case "compact": return applied.case === "compacted";
    default: return false;
  }
}

function validRequest(request: TaskControlPeerRequest): request is TaskControlPeerRequest & { change: PeerTaskCommand } {
  const { sessionId, change } = request;
  if (request.$unknown?.length || !uuid.test(request.requestId)) return false;
  if (change.case === "listModels") return !sessionId && validModelQuery(change.value);
  if (change.case === "projectAction") return !sessionId && validProjectAction(change.value);
  if (change.case === "listProjects") return !sessionId && validProjectQuery(change.value);
  return localTask(sessionId)
    && (change.case === "archived" || change.case === "pinned"
      || change.case === "createTask" && !change.value.$unknown?.length && !!change.value.delivery && validMessage(change.value.delivery)
        && !change.value.delivery.delivery.case && !!change.value.task && validNewTask(change.value.task)
      || change.case === "fork" && validFork(change.value)
      || change.case === "rewind" && validRewind(change.value)
      || change.case === "sendMessage" && validMessage(change.value)
      || change.case === "deleteTask" && !change.value.$unknown?.length && /^[a-f0-9]{64}$/u.test(change.value.ownerScope)
        && (change.value.action.case === "preview" && change.value.action.value
          || change.value.action.case === "confirm" && uuid.test(change.value.action.value))
      || change.case === "readRuntime" && change.value
      || change.case === "listQueue" && validQueueQuery(change.value)
      || change.case === "queueAction" && validQueueAction(change.value)
      || change.case === "setRuntime" && validRuntimePatch(change.value)
      || (change.case === "complete" || change.case === "snoozedIndefinitely" || change.case === "wake") && change.value
      || change.case === "snoozedUntilMs" && change.value > 0n && change.value <= 8_640_000_000_000_000n);
}

function validResult(request: TaskControlPeerRequest & { change: PeerTaskCommand }, result: TaskChangeResult): boolean {
  if (result.case === "failure") return true;
  if (request.change.case === "listModels") return result.case === "models" && validModelPage(request.change.value, result.value);
  if (request.change.case === "projectAction") return validProjectResult(request.change.value, result);
  if (request.change.case === "listProjects") return result.case === "projects" && validProjectPage(request.change.value, result.value);
  if (request.change.case === "listQueue") return result.case === "queue" && validQueuePage(request.sessionId, request.change.value, result.value);
  if (request.change.case === "queueAction") return result.case === "queueResult" && validQueueResult(request.change.value, result.value);
  if (request.change.case === "createTask") {
    const delivery = request.change.value.delivery!, task = request.change.value.task!;
    if (delivery.action.case === "prepare") return (result.case === "messageToken" || result.case === "messageReplyToken"
      && delivery.requestReply) && uuid.test(result.value);
    if (result.case !== "created" || result.value.$unknown?.length || !result.value.admission || delivery.action.case !== "deliver") return false;
    const { admission, providerId, modelId, worktreePath, speed, effort } = result.value;
    const route = task.selection.case === "direct" ? task.selection.value : undefined;
    return validTaskMessageReceipt(admission, request.sessionId, !!delivery.action.value.replyToken)
      && !admission.queued && admission.lastUserSendAtMs === undefined && identifier(providerId, 256) && identifier(modelId, 256)
      && (!route || route.backendId === admission.backendId && route.providerId === providerId && route.modelId === modelId)
      && (worktreePath === undefined ? !task.useWorktree : task.useWorktree && identifier(worktreePath, 4096))
      && validHandoffReceipt(task, result.value)
      && (task.effort === undefined || task.effort === effort)
      && (!task.speed.case || task.speed.case === speed.case && task.speed.value === speed.value)
      && (effort === undefined || identifier(effort, 64)) && (speed.case === "fastMode" || speed.case === "ultrafast" && speed.value);
  }
  if (request.change.case === "readRuntime" || request.change.case === "setRuntime") {
    return result.case === "runtime" && validRuntimeReceipt(request.sessionId, request.change, result.value);
  }
  if (request.change.case === "fork") return result.case === "forked" && !result.value.$unknown?.length
    && localTask(result.value.sessionId) && result.value.sessionId !== request.sessionId
    && result.value.historyHandoff === !!request.change.value.target;
  if (request.change.case === "deleteTask") {
    return request.change.value.action.case === "preview"
      ? result.case === "deletePreview" && !result.value.$unknown?.length && uuid.test(result.value.token)
        && result.value.title.length <= 8192 && !result.value.title.includes("\0")
      : result.case === "deletedSessionId" && result.value === request.sessionId;
  }
  if (request.change.case === "sendMessage") {
    if (request.change.value.action.case === "prepare") return (result.case === "messageToken"
      || result.case === "messageReplyToken" && request.change.value.requestReply) && uuid.test(result.value);
    return result.case === "queuedMessage" && validTaskMessageReceipt(result.value, request.sessionId,
      request.change.value.action.case === "deliver" && !!request.change.value.action.value.replyToken, request.change.value.delivery.case);
  }
  if (request.change.case === "rewind") {
    const action = request.change.value;
    if (action.action.case === "preview") return result.case === "rewindPreview" && !result.value.$unknown?.length
      && uuid.test(result.value.token) && result.value.title.length <= 8192 && !result.value.title.includes("\0")
      && result.value.emittedAtMs > 0n && result.value.emittedAtMs <= 8_640_000_000_000_000n
      && (!result.value.stop || action.stopIfRunning) && (result.value.fileCount !== undefined) === (!!action.restoreFiles && !result.value.stop);
    return result.case === "rewound" && !result.value.$unknown?.length && result.value.sessionId === request.sessionId
      && (!result.value.stopped || action.stopIfRunning) && (!!action.restoreFiles || result.value.filesRestored === 0);
  }
  return result.case === "changed" && confirmed(request.change, result.value);
}

function confirmed(request: TaskChange, result: TaskControlPeerChange): boolean {
  const applied = result.applied;
  if (request.case === "pinned") return !result.$unknown?.length && applied.case === "pinned" && applied.value === request.value
    && result.title === undefined && result.workingDirectory === "";
  if (result.$unknown?.length || (result.title?.length ?? 0) > 8192 || result.title?.includes("\0")
    || !result.workingDirectory || result.workingDirectory.includes("\0") || result.workingDirectory.length > 32768) return false;
  if (request.case !== "complete") return applied.case === request.case && applied.value === request.value;
  return applied.case === "archived" && applied.value
    || applied.case === "inboxHandledAtMs" && applied.value > 0n && applied.value <= 8_640_000_000_000_000n;
}

/** One captured grant and route for the entire batch. Never rediscover a
 * replacement route, even between two successful writes. */
export function createTaskControlCapture(peers: DevicePeerOwner): CaptureTaskControl {
  return (connection, deviceId) => {
    if (deviceId === connection.deviceId || !peers.hasActiveRelation(connection.deviceId, deviceId)) {
      throw new TaskControlError("REMOTE_DISABLED");
    }
    const target = peers.listForCapabilities(connection, []).find(peer => peer.targetDeviceId === deviceId);
    if (!target) throw new TaskControlError("REMOTE_DEVICE_OFFLINE");
    if (peers.isLocalDesktopRoute(target) || !target.capabilities.includes("task_control")) {
      throw new TaskControlError("REMOTE_UNSUPPORTED");
    }
    const authority = peers.capture(connection, target, required);
    const send = async (id: string, change: PeerTaskCommand, signal?: AbortSignal) => {
      const request = create(TaskControlPeerRequestSchema, { requestId: randomUUID(), sessionId: id, change });
      if (!validRequest(request)) throw new TaskControlError("INVALID_ARGS");
      const requestBytes = toBinary(TaskControlPeerRequestSchema, request);
      if (requestBytes.byteLength > limits(request).request) throw new TaskControlError("INVALID_ARGS");
      // Only the confirmed allocation may run Git. Keep the original route
      // and cancellation signal live for its one-hour bound and cleanup.
      const registering = change.case === "projectAction" && change.value.action.case === "registration"
        && change.value.action.value.phase.case === "confirm";
      const timeout = AbortSignal.timeout(registering ? 60 * 60_000 + 30_000 : 30_000);
      const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
      try { authority.assertCurrent(required); active.throwIfAborted(); }
      catch { throw new TaskControlError("REMOTE_ACCESS_REVOKED"); }
      try {
        const response = await peers.dispatch(authority, {
          requestId: request.requestId, capability: "task_control", effectKind: "side_effect", action: "invokeHostedAgent", signal: active,
          payload: create(DevicePeerCommandSchema, {
            capability: DevicePeerCapabilityKind.TASK_CONTROL, effect: DevicePeerEffectKind.SIDE_EFFECT,
            action: { case: "invokeHostedAgent", value: { method: HostedAgentPeerMethod.TASK_CONTROL, requestBytes } }
          })
        });
        active.throwIfAborted();
        authority.assertCurrent(required);
        if (response.outcome !== "completed" || response.requestId !== request.requestId) throw failure(Failure.RESULT_UNKNOWN);
        const payload = response.value as { case?: unknown; value?: unknown } | undefined;
        if (payload?.case !== "hostedAgent" || !isMessage(payload.value, DevicePeerHostedAgentResultSchema)
          || payload.value.responseBytes.byteLength > limits(request).response) throw failure(Failure.RESULT_UNKNOWN);
        const receipt = fromBinary(TaskControlPeerReceiptSchema, payload.value.responseBytes);
        if (receipt.$unknown?.length || !receipt.original || !validRequest(receipt.original)
          || !equals(TaskControlPeerRequestSchema, request, receipt.original)) throw failure(Failure.RESULT_UNKNOWN);
        if (receipt.result.case === "failure") throw failure(receipt.result.value);
        if (!validResult(request, receipt.result)) throw failure(Failure.RESULT_UNKNOWN);
        return receipt.result;
      } catch (error) {
        if (error instanceof TaskControlError) throw error;
        // After dispatch neither disconnect nor a malformed receipt proves rejection.
        throw failure(Failure.RESULT_UNKNOWN);
      }
    };
    const assertCurrent = () => {
      try { authority.assertCurrent(required); }
      catch { throw new TaskControlError("REMOTE_ACCESS_REVOKED"); }
    };
    return {
      project: {
        assertCurrent,
        invoke: (value, signal) => send("", { case: "projectAction", value }, signal)
      },
      async projects(value, signal) {
        const result = await send("", { case: "listProjects", value }, signal);
        if (result.case !== "projects") throw failure(Failure.RESULT_UNKNOWN);
        return result.value;
      },
      async models(value, signal) {
        const result = await send("", { case: "listModels", value }, signal);
        if (result.case !== "models") throw failure(Failure.RESULT_UNKNOWN);
        return result.value;
      },
      async apply(id, change, signal) {
        const result = await send(id, change, signal);
        if (result.case !== "changed") throw failure(Failure.RESULT_UNKNOWN);
        return result.value;
      },
      assertRuntimeCurrent: assertCurrent,
      async runtime(id, change, signal) {
        const result = await send(id, change, signal);
        if (result.case !== "runtime") throw failure(Failure.RESULT_UNKNOWN);
        return result.value;
      },
      async queue(id, value, signal) {
        const result = await send(id, { case: "listQueue", value }, signal);
        if (result.case !== "queue") throw failure(Failure.RESULT_UNKNOWN);
        return result.value;
      },
      async queueAction(id, value, signal) {
        const result = await send(id, { case: "queueAction", value }, signal);
        if (result.case !== "queueResult") throw failure(Failure.RESULT_UNKNOWN);
        return result.value;
      },
      async fork(id, value, signal) {
        const result = await send(id, { case: "fork", value }, signal);
        if (result.case !== "forked") throw failure(Failure.RESULT_UNKNOWN);
        return result.value;
      },
      message: {
        assertCurrent,
        issueReply(sender, target, guard, accept) { return issueTaskReply(peers, authority, sender, target, guard, accept); },
        async prepareCreate(id, value, signal) {
          if (value.delivery?.action.case !== "prepare") throw new TaskControlError("INVALID_ARGS");
          const result = await send(id, { case: "createTask", value }, signal);
          if (result.case !== "messageToken" && result.case !== "messageReplyToken") throw failure(Failure.RESULT_UNKNOWN);
          return { token: result.value, replySupported: result.case === "messageReplyToken" };
        },
        async createTask(id, value, signal) {
          if (value.delivery?.action.case !== "deliver") throw new TaskControlError("INVALID_ARGS");
          const result = await send(id, { case: "createTask", value }, signal);
          if (result.case !== "created") throw failure(Failure.RESULT_UNKNOWN);
          return result.value;
        },
        async prepare(id, value, signal) {
          if (value.action.case !== "prepare") throw new TaskControlError("INVALID_ARGS");
          const result = await send(id, { case: "sendMessage", value }, signal);
          if (result.case !== "messageToken" && result.case !== "messageReplyToken") throw failure(Failure.RESULT_UNKNOWN);
          return { token: result.value, replySupported: result.case === "messageReplyToken" };
        },
        async deliver(id, value, signal) {
          if (value.action.case !== "deliver") throw new TaskControlError("INVALID_ARGS");
          const result = await send(id, { case: "sendMessage", value }, signal);
          if (result.case !== "queuedMessage") throw failure(Failure.RESULT_UNKNOWN);
          return result.value;
        }
      },
      deletion: {
        assertCurrent,
        async preview(id, value, signal) {
          if (value.action.case !== "preview") throw new TaskControlError("INVALID_ARGS");
          const result = await send(id, { case: "deleteTask", value }, signal);
          if (result.case !== "deletePreview") throw failure(Failure.RESULT_UNKNOWN);
          return result.value;
        },
        async confirm(id, value, signal) {
          if (value.action.case !== "confirm") throw new TaskControlError("INVALID_ARGS");
          const result = await send(id, { case: "deleteTask", value }, signal);
          if (result.case !== "deletedSessionId") throw failure(Failure.RESULT_UNKNOWN);
          return result.value;
        }
      },
      rewind: {
        assertCurrent,
        async preview(id, value, signal) {
          if (value.action.case !== "preview") throw new TaskControlError("INVALID_ARGS");
          const result = await send(id, { case: "rewind", value }, signal);
          if (result.case !== "rewindPreview") throw failure(Failure.RESULT_UNKNOWN);
          return result.value;
        },
        async confirm(id, value, signal) {
          if (value.action.case !== "confirm") throw new TaskControlError("INVALID_ARGS");
          const result = await send(id, { case: "rewind", value }, signal);
          if (result.case !== "rewound") throw failure(Failure.RESULT_UNKNOWN);
          return result.value;
        }
      }
    };
  };
}

/** Only installed by the task owner. Generic native-agent and history ports
 * cannot interpret this command. The device identity comes from the route. */
export function withTaskControlPeerPort(base: DevicePeerNativeAgentPort, execute: ExecutePeerTaskChange,
  capture?: (controllerDeviceId: string) => () => void, controllerServerId?: string): DevicePeerNativeAgentPort {
  const lifetime = new AbortController();
  return {
    supportsHistoryRead: base.supportsHistoryRead, supportsExtensionSync: base.supportsExtensionSync,
    supportsCollaborationWorkers: base.supportsCollaborationWorkers, supportsProviderScriptRead: base.supportsProviderScriptRead,
    supportsProviderShareManage: base.supportsProviderShareManage,
    supportsProviderSettingsManage: base.supportsProviderSettingsManage,
    supportsTaskControl: true,
    async invoke(method, bytes, signal, principal) {
      if (method !== HostedAgentPeerMethod.TASK_CONTROL) return base.invoke(method, bytes, signal, principal);
      if (!principal.controllerDeviceId || !bytes.byteLength || bytes.byteLength > projectPreviewLimit) throw new TaskControlError("INVALID_ARGS");
      const current = capture?.(principal.controllerDeviceId);
      const assertCurrent = () => { lifetime.signal.throwIfAborted(); signal.throwIfAborted(); current?.(); };
      assertCurrent();
      const original = fromBinary(TaskControlPeerRequestSchema, bytes);
      if (bytes.byteLength > limits(original).request || !validRequest(original)) throw new TaskControlError("INVALID_ARGS");
      const result = await execute(original.sessionId, original.change, assertCurrent, controllerServerId ? {
        serverId: controllerServerId, controllerDeviceId: principal.controllerDeviceId, route: lifetime.signal,
        signal: AbortSignal.any([signal, lifetime.signal])
      } : undefined);
      assertCurrent();
      if (!validResult(original, result)) throw failure(Failure.RESULT_UNKNOWN);
      const receipt = toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, { original, result }));
      if (receipt.byteLength > limits(original).response) throw failure(Failure.RESULT_UNKNOWN);
      return receipt;
    },
    retire() { lifetime.abort(); return base.retire(); }
  };
}

export function appliedTaskChange(task: { title: string | null; working_dir: string }, applied: TaskControlPeerChange["applied"]) {
  return { case: "changed" as const, value: create(TaskControlPeerChangeSchema, {
    ...(applied.case !== "pinned" && { title: task.title ?? undefined, workingDirectory: task.working_dir }), applied
  }) };
}
