import { randomUUID } from "node:crypto";

import { create } from "@bufbuild/protobuf";
import { TaskControlPeerForkSchema, TaskControlPeerForkReceiptSchema, type TaskControlPeerFork } from "@joko/contracts";
import { isInternalContinuation } from "@joko/core";
import { operationBodyHash, type ConnectionRecord, type OperationalStore } from "@joko/store";
import { z } from "zod";

import { SessionHelperError } from "./session-helper-error.js";
import { historyScopeDigest, PeerHistoryAuthority, type HistoryAuthority } from "./history-operation-authority.js";
import { TaskControlError, type CaptureTaskControl, type PeerTaskOrigin } from "./task-control-peer.js";
import { historyForkOperationId, serviceSessionIdForOperation, type SessionHost } from "./session-host.js";
import type { TaskHistoryContext } from "./task-history-list.js";

const key = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\u0000-\u001f\u007f]+$/u);
const anchor = {
  session_id: key(514).describe("Use an explicit task ID or deviceId::sessionId from an authorized computer."),
  message_client_id: key(512).describe("Use the id of a visible message returned by get_chat_history.")
};
export const rewindSessionInput = z.strictObject({
  ...anchor,
  stop_if_running: z.boolean().default(false).describe("Stop the original active turn before rewinding."),
  restore_files: z.boolean().default(true).describe("Restore captured workspace changes. Set false for dialogue only.")
});
export const rewindSessionSchema = z.toJSONSchema(rewindSessionInput, { target: "draft-7", io: "input" });
export type RewindInput = z.infer<typeof rewindSessionInput>;
const target = z.strictObject({
  agentKind: z.enum(["pi", "codex", "claude-code", "acp"]),
  model: key(512), providerId: key(512).nullable(),
  agentDeviceId: key(128).nullable().describe("null selects the task computer. Otherwise use the exact paired execution device ID."),
  effort: key(64).optional(), fastMode: z.union([z.boolean(), z.literal("ultrafast")]).optional()
});
const fork = z.strictObject({
  ...anchor,
  request_id: z.uuid().optional().describe("Keep this UUID for the same fork, including after a timeout."),
  check_result: z.boolean().optional().describe("Look up the original request without creating a task."),
  target: target.optional().describe("Only for an explicitly selected model. A bounded history handoff omits native reasoning and tool state.")
});
export const forkSessionSchema = z.toJSONSchema(fork, { target: "draft-7" });
export const forkSessionInput = fork.refine(args => !!args.request_id || (!args.target && !args.check_result));
type ForkInput = z.infer<typeof fork>;
type Target = z.infer<typeof target>;
type ForkHost = Pick<SessionHost, "mutate" | "deriveSession" | "forkVisibleHistory">;
type Receipt = { accepted: true; resultCase: "session"; entityId: string };

export function historyAnchor(store: OperationalStore, sessionId: string, eventId: string) {
  const session = store.getSession(sessionId).descriptor;
  const origin = store.findVisibleSessionMessageOrigin({ sessionId, eventId });
  const event = origin && store.findEvent(origin.eventId);
  if (!event || !origin || event.sessionId !== sessionId || event.targetId !== session.targetId
    || event.payload.type !== "message_complete" || event.payload.partnerPrivateOrigin || isInternalContinuation(event.payload)) {
    throw new SessionHelperError("NOT_FOUND", "Choose a visible message from this task.");
  }
  if (event.payload.inputDelivery === "steer") throw new SessionHelperError("PRECONDITION_FAILED", "Choose a message with a stable turn boundary.");
  return { session, event, message: event.payload, source: { sessionId, generation: session.binding.generation, ...origin } };
}

const adapters = { pi: "pi", codex: "codex", "claude-code": "claude-agent-sdk-stdio", acp: "plugin-acp" };

function resolveTarget(store: OperationalStore, history: TaskHistoryContext, choice: Target) {
  const candidates = store.listBackends().flatMap(({ descriptor: backend }) => {
    const remote = backend.adapterKind === "hosted" ? history.hostedSource?.(backend.id) : undefined;
    if (choice.agentDeviceId === null ? backend.adapterKind !== adapters[choice.agentKind]
      : remote?.kind !== "device" || remote.deviceId !== choice.agentDeviceId || remote.adapterKind !== adapters[choice.agentKind]) return [];
    return backend.models.filter(model => model.modelId === choice.model && (!choice.providerId || model.providerId === choice.providerId))
      .map(model => ({ backendId: backend.id, providerId: model.providerId, modelId: model.modelId,
        effort: choice.effort, fastMode: choice.fastMode ?? false, generation: backend.instanceGeneration }));
  });
  const [route] = candidates;
  if (!route || candidates.length !== 1) throw new SessionHelperError("MODEL_UNAVAILABLE", "Choose one available Backend, provider and model on the requested computer.");
  return route;
}

export async function forkPeerHistoryTask(control: CaptureTaskControl | undefined, deviceId: string, args: ForkInput,
  callerId: string, connection: ConnectionRecord, check: () => void, signal?: AbortSignal) {
  const requestId = args.request_id?.toLowerCase() ?? randomUUID();
  const target = args.target;
  if (target && target.agentDeviceId !== null) {
    throw new SessionHelperError("MODEL_UNAVAILABLE", "Choose a model on the task computer. A second device hop is unavailable.");
  }
  check();
  try {
    const peer = control?.(connection, deviceId);
    if (!peer?.fork) throw new TaskControlError("REMOTE_UNSUPPORTED");
    const input = create(TaskControlPeerForkSchema, {
      eventId: args.message_client_id, forkId: requestId, checkResult: args.check_result,
      ownerScope: historyScopeDigest([connection.id, callerId, deviceId]),
      ...(target && { target: {
        agentKind: target.agentKind, model: target.model, providerId: target.providerId ?? undefined, effort: target.effort,
        ...(target.fastMode === "ultrafast" ? { speed: { case: "ultrafast" as const, value: true } }
          : target.fastMode !== undefined ? { speed: { case: "fastMode" as const, value: target.fastMode } } : {})
      } })
    });
    check();
    const receipt = await peer.fork(args.session_id, input, signal);
    check();
    return { request_id: requestId, session_id: deviceId + "::" + receipt.sessionId,
      fork_outcome: receipt.historyHandoff ? "history-handoff" : "native" };
  } catch (error) {
    check();
    const failure = error instanceof TaskControlError ? error : new TaskControlError("REMOTE_RESULT_UNKNOWN");
    throw new SessionHelperError(failure.code, failure.message, { request_id: requestId });
  }
}

export async function receivePeerFork(store: OperationalStore, host: Partial<ForkHost>, history: TaskHistoryContext,
  sessionId: string, input: TaskControlPeerFork, origin: PeerTaskOrigin, check: () => void) {
  const target = input.target;
  const parsed = forkSessionInput.safeParse({ session_id: sessionId, message_client_id: input.eventId,
    request_id: input.forkId, check_result: input.checkResult,
    ...(target && { target: {
      agentKind: target.agentKind, model: target.model, providerId: target.providerId ?? null, agentDeviceId: null,
      ...(target.effort !== undefined && { effort: target.effort }),
      ...(target.speed.case && { fastMode: target.speed.case === "ultrafast" ? "ultrafast" : target.speed.value })
    } })
  });
  if (!parsed.success) throw new SessionHelperError("INVALID_ARGS", "Choose one original task and message.");
  const authority = new PeerHistoryAuthority(origin, input.ownerScope, check);
  const result = await forkHistoryTask(store, host, history, parsed.data, input.ownerScope, authority, check, origin.signal);
  return { case: "forked" as const, value: create(TaskControlPeerForkReceiptSchema, {
    sessionId: result.session_id, historyHandoff: result.fork_outcome === "history-handoff"
  }) };
}

export async function forkHistoryTask(store: OperationalStore, host: Partial<ForkHost>, history: TaskHistoryContext,
  args: ForkInput, callerId: string, connection: HistoryAuthority, check: () => void, signal?: AbortSignal) {
  if (!host.mutate || !host.deriveSession || !host.forkVisibleHistory) throw new SessionHelperError("HOST_NOT_READY", "History controls are unavailable.");
  const { deriveSession, forkVisibleHistory } = host;
  const requestId = args.request_id?.toLowerCase() ?? randomUUID();
  const peer = connection instanceof PeerHistoryAuthority ? connection : undefined;
  const operationId = peer ? peer.forkId(requestId) : "helper-fork-" + requestId, nestedId = historyForkOperationId(operationId);
  const sessionId = serviceSessionIdForOperation(nestedId);
  const body = { callerId, sessionId: args.session_id, eventId: args.message_client_id, target: args.target ?? null,
    ...(peer && { peerHistoryOwner: peer.id, childOperationId: nestedId }) };
  const details = { request_id: requestId };
  const result = () => ({ ...details, session_id: sessionId, fork_outcome: args.target ? "history-handoff" : "native" });
  check();
  // Never resolve the current model catalog or reconstruct the source for an existing request.
  const prior = store.findOperation<Receipt>(operationId);
  if (prior) {
    if (prior.connectionId !== (peer ? undefined : connection.id)) throw new SessionHelperError("PERMISSION_DENIED", "Use the original owner connection.");
    if (prior.kind !== "forkSession" || prior.bodyHash !== operationBodyHash(body)) {
      throw new SessionHelperError("REQUEST_CONFLICT", "The UUID belongs to a different fork request.", details);
    }
    if (prior.status === "failed") throw new SessionHelperError("FORK_FAILED", "The original fork failed.", details);
    if (prior.status !== "completed" || prior.response?.resultCase !== "session" || prior.response.entityId !== sessionId || !prior.response.accepted) {
      throw new SessionHelperError("RESULT_UNKNOWN", "Check this request again before attempting another fork.", details);
    }
    return result();
  }
  if (args.check_result) throw new SessionHelperError("NOT_FOUND", "No receipt exists for this fork.", details);
  const { source, session, event, message } = historyAnchor(store, args.session_id, args.message_client_id);
  const identity = message.nativeHistory?.identity;
  const entryId = message.role === "user" ? identity?.parentEntryId : identity?.entryId;
  const route = args.target && resolveTarget(store, history, args.target);
  if (!route && (!entryId || event.generation !== source.generation || event.backendId !== session.backendId
    || message.role === "assistant" && !store.findVisibleSessionMessageOrigin({ ...source, completedAssistantOnly: true }))) {
    throw new SessionHelperError("FORK_UNSUPPORTED_HISTORY", "Choose a settled native boundary or explicitly select a history handoff model.");
  }
  const assertCurrent = () => {
    check();
    if (args.target && route && operationBodyHash(resolveTarget(store, history, args.target)) !== operationBodyHash(route)) {
      throw new SessionHelperError("MODEL_UNAVAILABLE", "The selected model route changed.");
    }
  };
  const shared = { operationId: nestedId, requestOperationId: operationId, connection, signal, assertCurrent,
    title: (session.title || "Task").slice(0, 224) + " · Fork" };
  try {
    await host.mutate<Receipt>({
      operationId, connection, kind: "forkSession", body, precondition: assertCurrent,
      effect: async () => {
        const created = route ? await forkVisibleHistory.call(host, { ...shared, source, backendId: route.backendId,
          providerId: route.providerId, modelId: route.modelId, effort: route.effort, fastMode: route.fastMode })
          : await deriveSession.call(host, { ...shared, kind: "fork", entryId, sourceSessionId: source.sessionId,
            sourceMessage: { messageId: source.messageId, eventId: source.eventId }, messageFork: true, expectedGeneration: source.generation });
        if (created.value.sessionId !== sessionId) throw new SessionHelperError("RESULT_UNKNOWN", "Check the original fork receipt.", details);
      },
      commit: () => ({ accepted: true, resultCase: "session", entityId: sessionId })
    });
  } catch (error) {
    check();
    if (error instanceof SessionHelperError) throw error;
    if (store.findOperation(operationId)?.status === "failed") throw new SessionHelperError("FORK_FAILED", "The original task could not be forked.", details);
    throw new SessionHelperError("RESULT_UNKNOWN", "Use check_result with this UUID before attempting another fork.", details);
  }
  check();
  return result();
}
