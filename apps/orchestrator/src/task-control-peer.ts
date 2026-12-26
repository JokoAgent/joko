import { randomUUID } from "node:crypto";
import { create, equals, fromBinary, isMessage, toBinary } from "@bufbuild/protobuf";
import {
  DevicePeerCapabilityKind, DevicePeerCommandSchema, DevicePeerEffectKind, DevicePeerHostedAgentResultSchema, HostedAgentPeerMethod,
  TaskControlPeerChangeSchema, TaskControlPeerFailure as Failure, TaskControlPeerReceiptSchema, TaskControlPeerRequestSchema,
  type TaskControlPeerChange, type TaskControlPeerReceipt, type TaskControlPeerRequest
} from "@joko/contracts";
import type { DevicePeerNativeAgentPort } from "@joko/device-peer";
import type { ConnectionRecord } from "@joko/store";
import type { DevicePeerOwner } from "./device-peer-owner.js";

const required = ["task_control"] as const;
const requestLimit = 32 * 1024, responseLimit = 256 * 1024;
export type TaskChange = Exclude<TaskControlPeerRequest["change"], { case: undefined }>;
export type OrganizerChange = Exclude<TaskChange, { case: "archived" | "complete" }>;
export type SnoozeChange = Exclude<OrganizerChange, { case: "pinned" }>;
export type TaskChangeResult = TaskControlPeerReceipt["result"];
export type ExecutePeerTaskChange = (sessionId: string, change: TaskChange, assertCurrent: () => void) => Promise<TaskChangeResult>;
export type CaptureTaskControl = (connection: ConnectionRecord, deviceId: string) => {
  apply(id: string, change: TaskChange, signal?: AbortSignal): Promise<TaskControlPeerChange>;
};

const errors = {
  REMOTE_DISABLED: "The original device is not authorized to control that computer.",
  REMOTE_UNSUPPORTED: "That computer does not support task control on this route.",
  REMOTE_DEVICE_OFFLINE: "That computer is offline.",
  REMOTE_ACCESS_REVOKED: "The original control authorization or device route changed before dispatch.",
  REMOTE_RESULT_UNKNOWN: "The task may have changed. Check its current state before deciding whether to retry.",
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
    default: return new TaskControlError("REMOTE_RESULT_UNKNOWN");
  }
}

function validRequest(request: TaskControlPeerRequest): request is TaskControlPeerRequest & { change: TaskChange } {
  const { sessionId, change } = request;
  return !request.$unknown?.length && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(request.requestId)
    && sessionId.length > 0 && sessionId.length <= 256 && sessionId.trim() === sessionId && !/::|[\u0000-\u001f\u007f]/u.test(sessionId)
    && (change.case === "archived" || change.case === "pinned"
      || (change.case === "complete" || change.case === "snoozedIndefinitely" || change.case === "wake") && change.value
      || change.case === "snoozedUntilMs" && change.value > 0n && change.value <= 8_640_000_000_000_000n);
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
    return {
      async apply(id, change, signal) {
        const request = create(TaskControlPeerRequestSchema, { requestId: randomUUID(), sessionId: id, change });
        if (!validRequest(request)) throw new TaskControlError("INVALID_ARGS");
        const requestBytes = toBinary(TaskControlPeerRequestSchema, request);
        const timeout = AbortSignal.timeout(30_000);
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
            || payload.value.responseBytes.byteLength > responseLimit) throw failure(Failure.RESULT_UNKNOWN);
          const receipt = fromBinary(TaskControlPeerReceiptSchema, payload.value.responseBytes);
          if (receipt.$unknown?.length || !receipt.original || !validRequest(receipt.original)
            || !equals(TaskControlPeerRequestSchema, request, receipt.original)) throw failure(Failure.RESULT_UNKNOWN);
          if (receipt.result.case === "failure") throw failure(receipt.result.value);
          if (receipt.result.case !== "changed" || !confirmed(change, receipt.result.value)) throw failure(Failure.RESULT_UNKNOWN);
          return receipt.result.value;
        } catch (error) {
          if (error instanceof TaskControlError) throw error;
          // After dispatch neither disconnect nor a malformed receipt proves rejection.
          throw failure(Failure.RESULT_UNKNOWN);
        }
      }
    };
  };
}

/** Only installed by the task owner. Generic native-agent and history ports
 * cannot interpret this command. The device identity comes from the route. */
export function withTaskControlPeerPort(base: DevicePeerNativeAgentPort, execute: ExecutePeerTaskChange,
  capture?: (controllerDeviceId: string) => () => void): DevicePeerNativeAgentPort {
  const lifetime = new AbortController();
  return {
    supportsHistoryRead: base.supportsHistoryRead, supportsExtensionSync: base.supportsExtensionSync,
    supportsCollaborationWorkers: base.supportsCollaborationWorkers, supportsProviderScriptRead: base.supportsProviderScriptRead,
    supportsTaskControl: true,
    async invoke(method, bytes, signal, principal) {
      if (method !== HostedAgentPeerMethod.TASK_CONTROL) return base.invoke(method, bytes, signal, principal);
      if (!principal.controllerDeviceId || !bytes.byteLength || bytes.byteLength > requestLimit) throw new TaskControlError("INVALID_ARGS");
      const current = capture?.(principal.controllerDeviceId);
      const assertCurrent = () => { lifetime.signal.throwIfAborted(); signal.throwIfAborted(); current?.(); };
      assertCurrent();
      const original = fromBinary(TaskControlPeerRequestSchema, bytes);
      if (!validRequest(original)) throw new TaskControlError("INVALID_ARGS");
      const result = await execute(original.sessionId, original.change, assertCurrent);
      assertCurrent();
      if (result.case === "changed" && !confirmed(original.change, result.value)) throw failure(Failure.RESULT_UNKNOWN);
      const receipt = toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, { original, result }));
      if (receipt.byteLength > responseLimit) throw failure(Failure.RESULT_UNKNOWN);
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
