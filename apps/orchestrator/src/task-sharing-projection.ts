import { create, fromBinary } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { toProtoWorkspaceLocation } from "./proto-mapper.js";
import type { TaskShareLease } from "./task-sharing-host-types.js";

export function minimizeSharedTaskSession(session: contract.Session, lease: TaskShareLease): contract.Session {
  if (session.sessionId !== lease.scope.sessionId) throw outsideTask();
  return create(contract.SessionSchema, {
    sessionId: session.sessionId, backendId: session.backendId, targetId: session.targetId, displayName: session.displayName,
    state: session.state, model: session.model, permissionMode: session.permissionMode, planMode: session.planMode,
    context: session.context, contextState: session.contextState, archived: session.archived, version: session.version,
    createdAt: session.createdAt, lastActivityAt: session.lastActivityAt, lastUserInputAt: session.lastUserInputAt,
    location: toProtoWorkspaceLocation(undefined), sideChatSourceAllowed: false, historyForkSourceAllowed: false, inboxSnoozeAllowed: false,
    nativeBinding: session.nativeBinding && { ...session.nativeBinding, opaqueReference: `shared:${lease.scope.shareId}` }
  });
}

export function sharedTaskInput(input: contract.InputContent): contract.InputContent {
  return create(contract.InputContentSchema, { parts: input.parts.filter(part =>
    part.content.case === "text" || part.content.case === "image" || part.content.case === "file"),
    pastedTextRanges: input.pastedTextRanges });
}

export function sharedTaskQueueItem(item: contract.QueueItem): contract.QueueItem {
  return create(contract.QueueItemSchema, { ...item, taskMessageOrigin: undefined, input: item.input && sharedTaskInput(item.input) });
}

export function sharedTaskQueueControl(control: contract.QueueControl): contract.QueueControl {
  return create(contract.QueueControlSchema, { ...control, pausedBy: undefined });
}

export function minimizeSharedTaskOperation(operation: contract.Operation, lease: TaskShareLease,
  publicQueueCount?: (control: contract.QueueControl) => bigint): contract.Operation {
  const payload = operation.result?.payload;
  if (!payload?.case) return operation;
  if ("sessionId" in payload.value && payload.value.sessionId !== lease.scope.sessionId) throw outsideTask();
  switch (payload.case) {
    case "session": return { ...operation, result: create(contract.OperationResultSchema, { payload: { case: payload.case, value: minimizeSharedTaskSession(payload.value, lease) } }) };
    case "queueControl": {
      const control = sharedTaskQueueControl(payload.value);
      control.queuedItemCount = publicQueueCount?.(control) ?? 0n;
      return { ...operation, result: create(contract.OperationResultSchema, { payload: { case: payload.case, value: control } }) };
    }
    case "queueItem": return { ...operation, result: create(contract.OperationResultSchema, { payload: { case: payload.case, value: sharedTaskQueueItem(payload.value) } }) };
    case "acknowledgement": case "run": case "interaction": return operation;
    default: throw outsideTask();
  }
}

export function sharedTaskOperationReceipt(bytes: Uint8Array, operationId: string, lease: TaskShareLease, scopedQueueCount?: true): contract.SubmitOperationResponse {
  const { operation } = fromBinary(contract.SubmitOperationResponseSchema, bytes);
  if (!operation || operation.operationId !== operationId) throw new ConnectError("The shared task receipt is invalid.", Code.DataLoss);
  return create(contract.SubmitOperationResponseSchema, { operation: minimizeSharedTaskOperation(operation, lease,
    scopedQueueCount ? control => control.queuedItemCount : undefined) });
}

function outsideTask(): ConnectError { return new ConnectError("The requested data is outside this shared task.", Code.PermissionDenied); }
